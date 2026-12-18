import { useCallback, useEffect, useRef, useState } from 'react'
import {
  isExportJobActive,
  type ExportJobFormat, type ExportJobView,
} from '@colanwrite/shared/exportJobs'
import { isExportJobAuthError, type ExportJobClient } from '../../api/exportJobs.ts'

export interface UseExportJobsOptions {
  /** 已绑定资源与创建者凭证的客户端；无凭证时为 null */
  client: ExportJobClient | null
  /** 本页创建的任务完成后自动下载，由页面负责保存 Blob 并提示 */
  onDownloaded: (job: ExportJobView, blob: Blob) => void
  onAuthError?: (message: string) => void
  onJobError?: (job: ExportJobView, message: string) => void
  /** 进行中任务轮询间隔（毫秒），默认 1000 */
  pollMs?: number
}

export interface UseExportJobsResult {
  jobs: ExportJobView[]
  hasActiveJob: boolean
  downloadingId: string | null
  startJob: (format: ExportJobFormat) => Promise<ExportJobView>
  downloadJob: (job: ExportJobView) => Promise<void>
}

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message) return error.message
  return String(error)
}

function upsertJob(list: readonly ExportJobView[], job: ExportJobView): ExportJobView[] {
  const index = list.findIndex((item) => item.id === job.id)
  if (index < 0) return [job, ...list]
  const next = [...list]
  next[index] = job
  return next
}

/**
 * 后台导出任务订阅：挂载时拉取服务器任务列表；有 queued/running 任务时每秒轮询状态；
 * 本页通过 startJob 创建的任务完成后自动下载一次（已存在/重启恢复的任务只提供手动下载）。
 */
export function useExportJobs(options: UseExportJobsOptions): UseExportJobsResult {
  const { client, pollMs = 1000 } = options
  const optionsRef = useRef(options)
  optionsRef.current = options
  const mountedRef = useRef(false)
  const autoDownloadIds = useRef<Set<string>>(new Set())
  const pollBusyRef = useRef(false)
  const pollEpochRef = useRef(0)
  const [jobs, setJobs] = useState<ExportJobView[]>([])
  const [downloadingId, setDownloadingId] = useState<string | null>(null)
  const [pollBlocked, setPollBlocked] = useState(false)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      pollEpochRef.current += 1
    }
  }, [])

  const downloadJob = useCallback(async (job: ExportJobView): Promise<void> => {
    const currentClient = optionsRef.current.client
    if (!currentClient) return
    setDownloadingId(job.id)
    try {
      const blob = await currentClient.download(job.id)
      if (!mountedRef.current) return
      optionsRef.current.onDownloaded(job, blob)
    } catch (error) {
      if (!mountedRef.current) return
      if (isExportJobAuthError(error)) {
        optionsRef.current.onAuthError?.(errorMessage(error))
      } else {
        optionsRef.current.onJobError?.(job, errorMessage(error))
      }
    } finally {
      if (mountedRef.current) setDownloadingId((prev) => (prev === job.id ? null : prev))
    }
  }, [])

  const settleAutoJob = useCallback((job: ExportJobView): void => {
    if (!autoDownloadIds.current.has(job.id)) return
    if (job.status === 'succeeded') {
      autoDownloadIds.current.delete(job.id)
      void downloadJob(job)
    } else if (job.status === 'failed') {
      autoDownloadIds.current.delete(job.id)
      optionsRef.current.onJobError?.(job, job.error ?? '后台导出任务生成失败')
    }
  }, [downloadJob])

  const startJob = useCallback(async (format: ExportJobFormat): Promise<ExportJobView> => {
    const currentClient = optionsRef.current.client
    if (!currentClient) throw new Error('需要创建者管理权限才能创建后台导出任务')
    const job = await currentClient.create(format)
    if (mountedRef.current) {
      autoDownloadIds.current.add(job.id)
      setJobs((prev) => upsertJob(prev, job))
      settleAutoJob(job)
    }
    return job
  }, [settleAutoJob])

  // 切换资源/凭证时重置列表、轮询状态与自动下载集合
  useEffect(() => {
    setPollBlocked(false)
    pollEpochRef.current += 1
    autoDownloadIds.current.clear()
    setJobs([])
    if (!client) return
    const controller = new AbortController()
    let active = true
    const epoch = pollEpochRef.current
    client.list(controller.signal).then((list) => {
      if (!active || pollEpochRef.current !== epoch) return
      setJobs(list)
    }).catch((error: unknown) => {
      if (!active || controller.signal.aborted || pollEpochRef.current !== epoch) return
      if (isExportJobAuthError(error)) {
        optionsRef.current.onAuthError?.(errorMessage(error))
        setPollBlocked(true)
      }
    })
    return () => {
      active = false
      controller.abort()
    }
  }, [client])

  const activeIds = jobs
    .filter((job) => isExportJobActive(job.status))
    .map((job) => job.id)
    .sort()
  const activeKey = activeIds.join(',')

  useEffect(() => {
    if (!client || !activeKey || pollBlocked) return
    const ids = activeKey.split(',')
    let disposed = false
    const epoch = pollEpochRef.current
    const tick = async (): Promise<void> => {
      if (disposed || pollBusyRef.current) return
      pollBusyRef.current = true
      try {
        let authError: unknown = null
        for (const id of ids) {
          if (disposed || pollEpochRef.current !== epoch) return
          try {
            const job = await client.get(id)
            if (disposed || pollEpochRef.current !== epoch) return
            setJobs((prev) => upsertJob(prev, job))
            if (!isExportJobActive(job.status)) settleAutoJob(job)
          } catch (error) {
            if (isExportJobAuthError(error)) {
              authError = error
              break
            }
            // 瞬时网络错误保留轮询，下一次继续重试
          }
        }
        if (authError && !disposed && pollEpochRef.current === epoch) {
          optionsRef.current.onAuthError?.(errorMessage(authError))
          setPollBlocked(true)
        }
      } finally {
        pollBusyRef.current = false
      }
    }
    const timer = setInterval(() => { void tick() }, Math.max(200, pollMs))
    return () => {
      disposed = true
      clearInterval(timer)
    }
  }, [client, activeKey, pollMs, pollBlocked, settleAutoJob])

  const hasActiveJob = activeKey.length > 0
  return { jobs, hasActiveJob, downloadingId, startJob, downloadJob }
}

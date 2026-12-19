import { useCallback, useEffect, useRef, useState } from 'react'
import {
  isExportJobActive,
  type ExportJobFormat, type ExportJobStatus, type ExportJobView,
} from '@colanwrite/shared/exportJobs'
import { ExportJobApiError, isExportJobAuthError, type ExportJobClient } from '../../api/exportJobs.ts'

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
  listLoading: boolean
  listError: string | null
  refreshJobs: () => Promise<void>
  startJob: (format: ExportJobFormat) => Promise<ExportJobView>
  downloadJob: (job: ExportJobView) => Promise<void>
}

function errorMessage(error: unknown): string {
  if (error instanceof ExportJobApiError) return error.message
  if (error instanceof Error) {
    if (error.name === 'AbortError' || /aborted|timed? ?out/i.test(error.message)) {
      return '请求超时，请检查网络连接后重试'
    }
    if (/Failed to fetch|NetworkError|Load failed/i.test(error.message)) {
      return '网络连接失败，请检查服务地址与网络后重试'
    }
    if (error.message) return error.message
  }
  return String(error)
}

function statusRank(status: ExportJobStatus): number {
  if (status === 'succeeded' || status === 'failed') return 2
  if (status === 'running') return 1
  return 0
}

function upsertJob(list: readonly ExportJobView[], job: ExportJobView): ExportJobView[] {
  const index = list.findIndex((item) => item.id === job.id)
  if (index < 0) return [job, ...list]
  const next = [...list]
  next[index] = job
  return next
}

/**
 * 合并服务端列表与本地已乐观写入的任务：
 * - 列表请求发出后才创建的本地任务不能被旧列表快照覆盖/丢弃；
 * - 同一任务若本地已进入更靠后的状态（如 succeeded），优先保留本地更新。
 */
export function mergeExportJobLists(
  local: readonly ExportJobView[],
  server: readonly ExportJobView[],
): ExportJobView[] {
  const map = new Map<string, ExportJobView>()
  for (const job of server) map.set(job.id, job)
  for (const job of local) {
    const existing = map.get(job.id)
    if (!existing || statusRank(job.status) > statusRank(existing.status)) map.set(job.id, job)
  }
  return [...map.values()].sort((a, b) => b.createdAt - a.createdAt)
}

/**
 * 后台导出任务订阅：挂载/刷新/重新聚焦时拉取服务器任务列表；有 queued/running 任务时每秒轮询状态；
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
  const listEpochRef = useRef(0)
  const listAbortRef = useRef<AbortController | null>(null)
  const pollFailuresRef = useRef(0)
  const [jobs, setJobs] = useState<ExportJobView[]>([])
  const [downloadingId, setDownloadingId] = useState<string | null>(null)
  const [pollBlocked, setPollBlocked] = useState(false)
  const [listLoading, setListLoading] = useState(false)
  const [listError, setListError] = useState<string | null>(null)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      pollEpochRef.current += 1
      listEpochRef.current += 1
      listAbortRef.current?.abort()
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

  const refreshJobs = useCallback(async (): Promise<void> => {
    const currentClient = optionsRef.current.client
    if (!currentClient) return
    listAbortRef.current?.abort()
    const controller = new AbortController()
    listAbortRef.current = controller
    const epoch = ++listEpochRef.current
    setListLoading(true)
    try {
      const list = await currentClient.list(controller.signal)
      if (!mountedRef.current || controller.signal.aborted || listEpochRef.current !== epoch) return
      setJobs((prev) => mergeExportJobLists(prev, list))
      setListError(null)
      setPollBlocked(false)
      pollFailuresRef.current = 0
    } catch (error) {
      if (!mountedRef.current || controller.signal.aborted || listEpochRef.current !== epoch) return
      if (isExportJobAuthError(error)) {
        optionsRef.current.onAuthError?.(errorMessage(error))
        setPollBlocked(true)
      } else {
        setListError(errorMessage(error))
      }
    } finally {
      if (mountedRef.current && listEpochRef.current === epoch) setListLoading(false)
    }
  }, [])

  // 切换资源/凭证时重置列表、轮询状态与自动下载集合
  useEffect(() => {
    setPollBlocked(false)
    setListError(null)
    setListLoading(false)
    pollFailuresRef.current = 0
    pollEpochRef.current += 1
    listEpochRef.current += 1
    autoDownloadIds.current.clear()
    setJobs([])
    if (!client) return
    void refreshJobs()
    const onVisible = (): void => { if (!document.hidden) void refreshJobs() }
    document.addEventListener('visibilitychange', onVisible)
    window.addEventListener('focus', onVisible)
    return () => {
      document.removeEventListener('visibilitychange', onVisible)
      window.removeEventListener('focus', onVisible)
      listEpochRef.current += 1
      listAbortRef.current?.abort()
    }
  }, [client, refreshJobs])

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
        let failedThisTick = false
        for (const id of ids) {
          if (disposed || pollEpochRef.current !== epoch) return
          try {
            const job = await client.get(id)
            if (disposed || pollEpochRef.current !== epoch) return
            pollFailuresRef.current = 0
            setJobs((prev) => upsertJob(prev, job))
            if (!isExportJobActive(job.status)) settleAutoJob(job)
          } catch (error) {
            if (isExportJobAuthError(error)) {
              authError = error
              break
            }
            if (error instanceof ExportJobApiError && (error.status === 404 || error.status === 410)) {
              // 任务已不存在/被清理：从列表移除，避免永远显示“正在生成”。
              autoDownloadIds.current.delete(id)
              setJobs((prev) => prev.filter((item) => item.id !== id))
              setListError('有后台导出任务已不存在或已过期，已从列表移除。')
              continue
            }
            failedThisTick = true
          }
        }
        if (authError && !disposed && pollEpochRef.current === epoch) {
          optionsRef.current.onAuthError?.(errorMessage(authError))
          setPollBlocked(true)
        } else if (failedThisTick && !disposed && pollEpochRef.current === epoch) {
          pollFailuresRef.current += 1
          if (pollFailuresRef.current >= 3) {
            setListError('后台任务状态刷新失败，请检查网络后点击“刷新任务”。')
            setPollBlocked(true)
          }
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
  return {
    jobs, hasActiveJob, downloadingId, listLoading, listError, refreshJobs, startJob, downloadJob,
  }
}

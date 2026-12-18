/** 选课结束后一键归档 helper 的单元测试（manifest 字段、ZIP 条目、字节保留、错误边界）。 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { EnrollAdminState, EnrollCourseState, EnrollSystem } from '@colanwrite/shared/enroll'
import {
  ENROLL_ARCHIVE_MANIFEST_NAME,
  ENROLL_ARCHIVE_SCHEMA,
  ENROLL_ARCHIVE_VERSION,
  EnrollArchiveError,
  buildEnrollArchive,
  buildEnrollArchiveManifest,
  enrollArchiveEntryNames,
  enrollArchiveFileName,
  type EnrollArchiveManifest,
  type EnrollArchiveSources,
} from '../src/ui/export/enrollArchive.ts'
import { readZipEntries } from '../../server/test/xlsxZipReader.ts'

// 与 bulkExport.test.ts 一致：用本地日期构造，期望日期戳 YYYYMMDD。
const DATE = new Date(2026, 11, 18)

const T = {
  created: Date.UTC(2026, 11, 1, 1, 2, 3),
  updated: Date.UTC(2026, 11, 2, 2, 3, 4),
  startAt: Date.UTC(2026, 11, 3, 3, 4, 5),
  startedAt: Date.UTC(2026, 11, 3, 3, 4, 5),
  closeAt: Date.UTC(2026, 11, 10, 4, 5, 6),
  closedAt: Date.UTC(2026, 11, 10, 4, 5, 6),
  stateUpdated: Date.UTC(2026, 11, 10, 4, 5, 7),
  courseUpdated: Date.UTC(2026, 11, 9, 5, 6, 7),
}

const STUDENT_A = '20260001'
const STUDENT_B = '20260002'

function makeState(overrides: Partial<EnrollAdminState> = {}): EnrollAdminState {
  const system: EnrollSystem = {
    id: 'ABC234',
    title: '期末选课',
    createdAt: T.created,
    updatedAt: T.updated,
    phase: 'closed',
    startAt: T.startAt,
    startedAt: T.startedAt,
    closeAt: T.closeAt,
    closedAt: T.closedAt,
    studentIdPattern: '^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$',
    studentIdHint: '',
    allowlistEnabled: true,
  }
  const courses: EnrollCourseState[] = [
    { id: 'cs101', title: '数据结构', capacity: 30, used: 2, remaining: 28, version: 3, roster: [STUDENT_A, STUDENT_B], updatedAt: T.courseUpdated },
    { id: 'cs102', title: '算法设计', capacity: 10, used: 0, remaining: 10, version: 1, roster: [], updatedAt: T.courseUpdated },
  ]
  return {
    system,
    version: 7,
    updatedAt: T.stateUpdated,
    courses,
    allowedStudentIds: [STUDENT_A, STUDENT_B],
    ...overrides,
  }
}

function xlsxBytes(): Uint8Array {
  // 非 UTF-8 文本的任意字节，只用于验证原样保留（不需要是真实 xlsx）。
  return Uint8Array.from([0x50, 0x4b, 0x03, 0x04, 0x00, 0xff, 0x10, 0x80, 0x7f, 0x01, 0x02])
}

function csvBytes(): Uint8Array {
  return new TextEncoder().encode(`\uFEFF系统短码,系统标题,课程ID,课程名称,容量,已选人数,剩余名额,学号\r\nABC234,期末选课,cs101,数据结构,30,2,28,${STUDENT_A}\r\n`)
}

function xlsxBlob(): Blob {
  return new Blob([xlsxBytes() as unknown as BlobPart], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' })
}

function csvBlob(): Blob {
  return new Blob([csvBytes() as unknown as BlobPart], { type: 'text/csv;charset=utf-8' })
}

test('manifest：schema/version、时间、版本、课程摘要与 files 字段稳定，且不含学生学号', () => {
  const manifest = buildEnrollArchiveManifest(makeState(), DATE)
  assert.equal(manifest.schema, ENROLL_ARCHIVE_SCHEMA)
  assert.equal(manifest.schema, 'colanwrite.enroll-archive')
  assert.equal(manifest.version, ENROLL_ARCHIVE_VERSION)
  assert.equal(manifest.version, 1)
  assert.equal(manifest.generatedAt, DATE.toISOString())
  assert.equal(manifest.systemId, 'ABC234')
  assert.equal(manifest.title, '期末选课')
  assert.equal(manifest.phase, 'closed')
  assert.equal(manifest.createdAt, new Date(T.created).toISOString())
  assert.equal(manifest.updatedAt, new Date(T.updated).toISOString())
  assert.equal(manifest.startAt, new Date(T.startAt).toISOString())
  assert.equal(manifest.startedAt, new Date(T.startedAt).toISOString())
  assert.equal(manifest.closeAt, new Date(T.closeAt).toISOString())
  assert.equal(manifest.closedAt, new Date(T.closedAt).toISOString())
  assert.equal(manifest.stateVersion, 7)
  assert.equal(manifest.stateUpdatedAt, new Date(T.stateUpdated).toISOString())
  assert.equal(manifest.courseCount, 2)
  assert.equal(manifest.enrolledCount, 2)
  assert.deepEqual(manifest.courses, [
    { id: 'cs101', title: '数据结构', capacity: 30, used: 2, remaining: 28, version: 3, updatedAt: new Date(T.courseUpdated).toISOString() },
    { id: 'cs102', title: '算法设计', capacity: 10, used: 0, remaining: 10, version: 1, updatedAt: new Date(T.courseUpdated).toISOString() },
  ])
  assert.deepEqual(manifest.files, {
    xlsx: '期末选课-ABC234-20261218.xlsx',
    csv: '期末选课-ABC234-20261218.csv',
    manifest: 'manifest.json',
  })
  assert.deepEqual(Object.keys(manifest).sort(), [
    'closeAt', 'closedAt', 'courseCount', 'courses', 'createdAt', 'enrolledCount', 'files', 'generatedAt',
    'phase', 'schema', 'startAt', 'startedAt', 'stateUpdatedAt', 'stateVersion', 'systemId', 'title',
    'updatedAt', 'version',
  ])
  assert.deepEqual(Object.keys(manifest.courses[0]!).sort(), ['capacity', 'id', 'remaining', 'title', 'updatedAt', 'used', 'version'])

  // manifest 是 JSON 可往返的稳定结构，不能带出学号（roster / 允许名单都不能出现）
  const text = JSON.stringify(manifest)
  assert.doesNotMatch(text, /2026000[12]/)
  assert.ok(!text.includes('roster'))
  assert.ok(!text.includes('allowedStudentIds'))
  assert.ok(!text.includes('studentIdPattern'))
  assert.deepEqual(JSON.parse(text), manifest)
})

test('manifest：缺失/非法时间转 null，不因空时间抛错', () => {
  const state = makeState()
  state.system = { ...state.system, startAt: null, startedAt: null, closeAt: null, closedAt: null }
  state.updatedAt = Number.NaN
  state.courses[0] = { ...state.courses[0]!, updatedAt: Number.NaN }
  const manifest = buildEnrollArchiveManifest(state, DATE)
  assert.equal(manifest.startAt, null)
  assert.equal(manifest.startedAt, null)
  assert.equal(manifest.closeAt, null)
  assert.equal(manifest.closedAt, null)
  assert.equal(manifest.stateUpdatedAt, null)
  assert.equal(manifest.courses[0]!.updatedAt, null)
  assert.equal(manifest.createdAt, new Date(T.created).toISOString())
  assert.deepEqual(JSON.parse(JSON.stringify(manifest)), manifest)
})

test('一键归档：ZIP 含 xlsx/csv/manifest 三个条目，字节原样保留且中文名带 UTF-8 标志', async () => {
  const result = await buildEnrollArchive(makeState(), { xlsx: xlsxBlob(), csv: csvBlob() }, { date: DATE })
  assert.equal(result.fileName, '选课归档-期末选课-ABC234-20261218.zip')
  assert.equal(result.blob.type, 'application/zip')
  assert.deepEqual(result.entries, {
    xlsx: '期末选课-ABC234-20261218.xlsx',
    csv: '期末选课-ABC234-20261218.csv',
    manifest: ENROLL_ARCHIVE_MANIFEST_NAME,
  })
  assert.deepEqual(result.manifest, buildEnrollArchiveManifest(makeState(), DATE))

  const parsed = readZipEntries(new Uint8Array(await result.blob.arrayBuffer()))
  assert.deepEqual([...parsed.keys()], [
    '期末选课-ABC234-20261218.xlsx',
    '期末选课-ABC234-20261218.csv',
    'manifest.json',
  ])
  const xlsxEntry = parsed.get('期末选课-ABC234-20261218.xlsx')!
  const csvEntry = parsed.get('期末选课-ABC234-20261218.csv')!
  const manifestEntry = parsed.get('manifest.json')!
  for (const entry of [xlsxEntry, csvEntry, manifestEntry]) assert.equal(entry.method, 0, '外层 ZIP 条目应为 STORED')
  assert.equal(xlsxEntry.flags, 0x0800, '中文 xlsx 条目名应设 UTF-8 标志')
  assert.equal(csvEntry.flags, 0x0800, '中文 csv 条目名应设 UTF-8 标志')
  assert.equal(manifestEntry.flags, 0, 'ASCII 的 manifest.json 不应设 UTF-8 标志')

  assert.deepEqual(xlsxEntry.data, xlsxBytes(), 'xlsx 字节应原样保留')
  assert.deepEqual(csvEntry.data, csvBytes(), 'csv 字节应原样保留（含 BOM）')
  const manifestText = new TextDecoder().decode(manifestEntry.data)
  assert.equal(manifestText, result.manifestText)
  assert.ok(manifestText.endsWith('\n'))
  assert.equal(manifestText.charCodeAt(0), 0x7b, 'manifest 应为不带 BOM 的 JSON（首字符 {）')
  const parsedManifest = JSON.parse(manifestText) as EnrollArchiveManifest
  assert.deepEqual(parsedManifest, result.manifest)
  assert.equal(parsedManifest.generatedAt, DATE.toISOString())
  assert.ok(!manifestText.includes(STUDENT_A) && !manifestText.includes(STUDENT_B), 'manifest 不能包含学号')
  assert.ok(!manifestText.includes('roster'))
})

test('一键归档：仅已结束系统可归档，pending/open 阶段被拒绝', async () => {
  for (const phase of ['pending', 'open'] as const) {
    const state = makeState()
    state.system = { ...state.system, phase }
    await assert.rejects(
      buildEnrollArchive(state, { xlsx: xlsxBlob(), csv: csvBlob() }, { date: DATE }),
      (error: unknown) => {
        assert.ok(error instanceof EnrollArchiveError)
        assert.equal(error.code, 'NOT_CLOSED')
        assert.match(error.message, /已结束/)
        return true
      },
    )
  }
})

test('一键归档：xlsx/csv 缺失或为空时不产生归档，错误信息可读', async () => {
  const cases: Array<{
    label: string
    sources: EnrollArchiveSources
    code: 'EMPTY_XLSX' | 'EMPTY_CSV'
    message: RegExp
  }> = [
    { label: '空 xlsx', sources: { xlsx: new Blob([]), csv: csvBlob() }, code: 'EMPTY_XLSX', message: /Excel.*为空/ },
    { label: '空 csv', sources: { xlsx: xlsxBlob(), csv: new Blob([]) }, code: 'EMPTY_CSV', message: /CSV.*为空/ },
    { label: '缺少 xlsx', sources: { csv: csvBlob() } as unknown as EnrollArchiveSources, code: 'EMPTY_XLSX', message: /缺少 Excel/ },
    { label: '缺少 csv', sources: { xlsx: xlsxBlob() } as unknown as EnrollArchiveSources, code: 'EMPTY_CSV', message: /缺少 CSV/ },
  ]
  for (const entry of cases) {
    await assert.rejects(
      buildEnrollArchive(makeState(), entry.sources, { date: DATE }),
      (error: unknown) => {
        assert.ok(error instanceof EnrollArchiveError, entry.label)
        assert.equal(error.code, entry.code, entry.label)
        assert.match(error.message, entry.message, entry.label)
        return true
      },
    )
  }

  // 状态数据不完整（缺失 system/courses）同样是可读的 EnrollArchiveError
  await assert.rejects(
    buildEnrollArchive({} as EnrollAdminState, { xlsx: xlsxBlob(), csv: csvBlob() }, { date: DATE }),
    (error: unknown) => {
      assert.ok(error instanceof EnrollArchiveError)
      assert.equal(error.code, 'INVALID_STATE')
      assert.match(error.message, /不完整/)
      return true
    },
  )
})

test('一键归档：归档名/条目名沿用 buildFileName 清理规则并带日期，空标题也能生成', async () => {
  const weird = { id: 'ABC234', title: '期末/选课:一' }
  assert.equal(enrollArchiveFileName(weird, DATE), '选课归档-期末-选课-一-ABC234-20261218.zip')
  assert.deepEqual(enrollArchiveEntryNames(weird, DATE), {
    xlsx: '期末-选课-一-ABC234-20261218.xlsx',
    csv: '期末-选课-一-ABC234-20261218.csv',
    manifest: 'manifest.json',
  })
  assert.equal(enrollArchiveFileName({ id: 'ABC234', title: '' }, DATE), '选课归档-ABC234-20261218.zip')
  assert.deepEqual(enrollArchiveEntryNames({ id: 'ABC234', title: '' }, DATE), {
    xlsx: 'ABC234-20261218.xlsx',
    csv: 'ABC234-20261218.csv',
    manifest: 'manifest.json',
  })
  // 日期取自归档生成时间，换一天后缀随之变化
  const yearEnd = new Date(2026, 11, 31)
  assert.equal(enrollArchiveFileName(weird, yearEnd), '选课归档-期末-选课-一-ABC234-20261231.zip')
  assert.ok(enrollArchiveEntryNames(weird, yearEnd).xlsx.endsWith('-20261231.xlsx'))

  const state = makeState({ courses: [] })
  state.system = { ...state.system, title: '期末/选课:一' }
  const result = await buildEnrollArchive(state, { xlsx: xlsxBlob(), csv: csvBlob() }, { date: DATE })
  assert.equal(result.fileName, '选课归档-期末-选课-一-ABC234-20261218.zip')
  assert.ok(result.entries.xlsx.startsWith('期末-选课-一-') && !result.entries.xlsx.includes('/'))
})

test('一键归档：已结束但无课程的快照仍生成 3 个条目，课程/已选统计为 0', async () => {
  const state = makeState({ courses: [] })
  const result = await buildEnrollArchive(state, { xlsx: xlsxBlob(), csv: csvBlob() }, { date: DATE })
  assert.equal(result.manifest.courseCount, 0)
  assert.equal(result.manifest.enrolledCount, 0)
  assert.deepEqual(result.manifest.courses, [])
  const parsed = readZipEntries(new Uint8Array(await result.blob.arrayBuffer()))
  assert.equal(parsed.size, 3)
  assert.ok(parsed.has('manifest.json'))
})

import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  bulkArchiveEntryName,
  bulkArchiveFileName,
  exportOwnedFeaturesCsvZip,
  exportOwnedFeaturesZip,
  findLargeBulkExports,
  shouldConfirmLargeExport,
  type BulkExportProgress,
} from '../src/ui/export/bulkExport.ts'
import { readZipEntries } from '../../server/test/xlsxZipReader.ts'
import type { OwnedFeature } from '@colanwrite/shared/ownedFeatures'

const DATE = new Date(2026, 11, 18)

function item(id: string, title: string, token = `owner-token-${id}`): OwnedFeature {
  return { id, title, token, createdAt: 1 }
}

function blobText(text: string): Blob {
  return new Blob([new TextEncoder().encode(text)], {
    type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  })
}

function csvBlob(text: string): Blob {
  return new Blob([new TextEncoder().encode(`\uFEFF${text}`)], { type: 'text/csv;charset=utf-8' })
}

test('批量导出：归档名与条目名沿用文件名规则并清理非法字符', () => {
  assert.equal(bulkArchiveFileName('enroll', DATE), '选课系统-ZIP-20261218.zip')
  assert.equal(bulkArchiveFileName('collect', DATE), '收集表-ZIP-20261218.zip')
  assert.equal(
    bulkArchiveEntryName({ id: 'ABC234', title: '期末/选课:一' }, DATE),
    '期末-选课-一-ABC234-20261218.xlsx',
  )
  assert.equal(bulkArchiveEntryName({ id: 'ABC234', title: '' }, DATE), 'ABC234-20261218.xlsx')
})

test('批量导出：顺序导出全部条目并打包 ZIP，中文条目名带 UTF-8 标志且保留原字节', async () => {
  const items = [item('A1B2C3', '数据结构'), item('D4E5F6', '算法设计')]
  const payloads = new Map(items.map((entry, index) => [entry.id, `xlsx-${index}`]))
  const progress: BulkExportProgress[] = []
  const result = await exportOwnedFeaturesZip('enroll', items, async (entry) => blobText(payloads.get(entry.id)!), {
    date: DATE,
    onProgress: (event) => progress.push(event),
  })
  assert.equal(result.fileName, '选课系统-ZIP-20261218.zip')
  assert.deepEqual(result.failures, [])
  assert.equal(result.blob?.type, 'application/zip')
  assert.deepEqual(progress.map((event) => [event.index, event.total, event.item.id]), [
    [1, 2, 'A1B2C3'],
    [2, 2, 'D4E5F6'],
  ])
  assert.deepEqual(result.entries.map((entry) => entry.name), [
    '数据结构-A1B2C3-20261218.xlsx',
    '算法设计-D4E5F6-20261218.xlsx',
  ])
  assert.ok(result.entries.every((entry) => entry.bytes > 0))

  const parsed = readZipEntries(new Uint8Array(await result.blob!.arrayBuffer()))
  assert.equal(parsed.size, 2)
  for (const entry of result.entries) {
    const zipped = parsed.get(entry.name)
    assert.ok(zipped, `缺少条目 ${entry.name}`)
    assert.equal(zipped.method, 0, '外层归档只存储已压缩的 xlsx，不做二次压缩')
    assert.equal(zipped.flags, 0x0800, '非 ASCII 条目名应设置 UTF-8 标志')
    assert.equal(new TextDecoder().decode(zipped.data), payloads.get(entry.id))
  }
})

test('批量导出：单条失败不阻断其余条目，失败原因交由调用方格式化', async () => {
  const items = [item('A1B2C3', '失败项'), item('D4E5F6', '成功项')]
  const result = await exportOwnedFeaturesZip('collect', items, async (entry) => {
    if (entry.id === 'A1B2C3') throw new Error('服务暂时不可用')
    return blobText('ok')
  }, {
    date: DATE,
    errorMessage: (error) => `自定义：${error instanceof Error ? error.message : String(error)}`,
  })
  assert.equal(result.fileName, '收集表-ZIP-20261218.zip')
  assert.deepEqual(result.entries.map((entry) => entry.id), ['D4E5F6'])
  assert.deepEqual(result.failures, [{ id: 'A1B2C3', title: '失败项', message: '自定义：服务暂时不可用' }])
  const parsed = readZipEntries(new Uint8Array(await result.blob!.arrayBuffer()))
  assert.deepEqual([...parsed.keys()], ['成功项-D4E5F6-20261218.xlsx'])
})

test('批量导出：全部失败或空内容时不产生归档，重名条目自动避开', async () => {
  const failed = await exportOwnedFeaturesZip('enroll', [item('A1B2C3', '甲'), item('D4E5F6', '乙')], async () => {
    throw new Error('401')
  }, { date: DATE })
  assert.equal(failed.blob, null)
  assert.equal(failed.entries.length, 0)
  assert.equal(failed.failures.length, 2)
  assert.equal(failed.failures[0]!.message, '401')

  const empty = await exportOwnedFeaturesZip('enroll', [item('A1B2C3', '甲')], async () => new Blob([]), { date: DATE })
  assert.equal(empty.blob, null)
  assert.equal(empty.failures[0]!.message, '导出内容为空')

  // 正常路径下 id 唯一；这里验证防御性去重，避免同名前缀覆盖已有条目
  const duplicated = await exportOwnedFeaturesZip('enroll', [
    item('A1B2C3', '同名'),
    item('A1B2C3', '同名'),
  ], async () => blobText('same'), { date: DATE })
  assert.deepEqual(duplicated.entries.map((entry) => entry.name), [
    '同名-A1B2C3-20261218.xlsx',
    '同名-A1B2C3-20261218-2.xlsx',
  ])
  const parsed = readZipEntries(new Uint8Array(await duplicated.blob!.arrayBuffer()))
  assert.equal(parsed.size, 2)
})

test('批量 CSV 导出：归档名/条目名带 CSV 标识，沿用文件名清理规则', () => {
  assert.equal(bulkArchiveFileName('enroll', DATE, 'csv'), '选课系统-CSV-ZIP-20261218.zip')
  assert.equal(bulkArchiveFileName('collect', DATE, 'csv'), '收集表-CSV-ZIP-20261218.zip')
  assert.equal(
    bulkArchiveEntryName({ id: 'ABC234', title: '期末/选课:一' }, DATE, 'csv'),
    '期末-选课-一-ABC234-20261218.csv',
  )
  assert.equal(bulkArchiveEntryName({ id: 'ABC234', title: '' }, DATE, 'csv'), 'ABC234-20261218.csv')
  // 不传 format 时保持原 xlsx 行为（原 API 向后兼容）
  assert.equal(bulkArchiveFileName('enroll', DATE), '选课系统-ZIP-20261218.zip')
  assert.equal(bulkArchiveEntryName({ id: 'ABC234', title: '期末' }, DATE), '期末-ABC234-20261218.xlsx')
})

test('批量 CSV 导出：逐项用各自 owner token 调用 loader，ZIP 内为 .csv 且中文名带 UTF-8 标志', async () => {
  const items = [
    item('A1B2C3', '数据结构', 'token-a'),
    item('D4E5F6', '算法设计', 'token-d'),
    item('E7F8G9', 'Data', 'token-e'),
  ]
  const payloads = new Map(items.map((entry, index) => [entry.id, `系统短码,系统标题\r\n${entry.id},csv-${index}\r\n`]))
  const calls: Array<{ id: string; token: string }> = []
  const progress: BulkExportProgress[] = []
  let inFlight = 0
  let maxInFlight = 0
  const result = await exportOwnedFeaturesCsvZip('enroll', items, async (entry) => {
    calls.push({ id: entry.id, token: entry.token })
    inFlight += 1
    maxInFlight = Math.max(maxInFlight, inFlight)
    await new Promise((resolve) => setTimeout(resolve, 0))
    inFlight -= 1
    return csvBlob(payloads.get(entry.id)!)
  }, { date: DATE, onProgress: (event) => progress.push(event) })

  assert.deepEqual(calls, [
    { id: 'A1B2C3', token: 'token-a' },
    { id: 'D4E5F6', token: 'token-d' },
    { id: 'E7F8G9', token: 'token-e' },
  ])
  assert.equal(maxInFlight, 1, '条目应逐个顺序导出，且每个 loader 只拿到当前条目的 owner token')
  assert.equal(result.fileName, '选课系统-CSV-ZIP-20261218.zip')
  assert.equal(result.blob?.type, 'application/zip')
  assert.deepEqual(result.failures, [])
  assert.deepEqual(progress.map((event) => [event.index, event.total, event.item.id]), [
    [1, 3, 'A1B2C3'],
    [2, 3, 'D4E5F6'],
    [3, 3, 'E7F8G9'],
  ])
  assert.deepEqual(result.entries.map((entry) => entry.name), [
    '数据结构-A1B2C3-20261218.csv',
    '算法设计-D4E5F6-20261218.csv',
    'Data-E7F8G9-20261218.csv',
  ])
  assert.deepEqual(
    result.entries.map((entry) => entry.bytes),
    items.map((entry) => new TextEncoder().encode(`\uFEFF${payloads.get(entry.id)!}`).length),
  )

  const parsed = readZipEntries(new Uint8Array(await result.blob!.arrayBuffer()))
  assert.deepEqual([...parsed.keys()], result.entries.map((entry) => entry.name))
  for (const entry of result.entries) {
    const zipped = parsed.get(entry.name)
    assert.ok(zipped, `缺少条目 ${entry.name}`)
    assert.equal(zipped.method, 0, 'CSV 条目原样写入外层 ZIP，不做二次压缩')
    assert.equal(zipped.flags, entry.id === 'E7F8G9' ? 0 : 0x0800, '中文条目名应设置 UTF-8 标志（ASCII 名保持 0）')
    assert.deepEqual([zipped.data[0], zipped.data[1], zipped.data[2]], [0xef, 0xbb, 0xbf], 'CSV 的 UTF-8 BOM 应原样保留')
    assert.equal(
      new TextDecoder('utf-8', { ignoreBOM: true }).decode(zipped.data),
      `\uFEFF${payloads.get(entry.id)!}`,
    )
  }
})

test('批量 CSV 导出：单条失败不阻断其余条目，失败原因交由调用方格式化', async () => {
  const items = [item('A1B2C3', '失败项', 'token-a'), item('D4E5F6', '成功项', 'token-d')]
  const calls: string[] = []
  const result = await exportOwnedFeaturesCsvZip('collect', items, async (entry) => {
    calls.push(`${entry.id}:${entry.token}`)
    if (entry.id === 'A1B2C3') throw new Error('403 凭证失效')
    return csvBlob('记录ID,提交时间,填写者\r\nRESP1,2026-12-18 10:00:00,甲\r\n')
  }, {
    date: DATE,
    errorMessage: (error) => `自定义：${error instanceof Error ? error.message : String(error)}`,
  })
  assert.deepEqual(calls, ['A1B2C3:token-a', 'D4E5F6:token-d'])
  assert.equal(result.fileName, '收集表-CSV-ZIP-20261218.zip')
  assert.deepEqual(result.entries.map((entry) => [entry.id, entry.name]), [
    ['D4E5F6', '成功项-D4E5F6-20261218.csv'],
  ])
  assert.deepEqual(result.failures, [{ id: 'A1B2C3', title: '失败项', message: '自定义：403 凭证失效' }])
  const parsed = readZipEntries(new Uint8Array(await result.blob!.arrayBuffer()))
  assert.deepEqual([...parsed.keys()], ['成功项-D4E5F6-20261218.csv'])
})

test('批量 CSV 导出：全部失败或空内容时不产生归档，重名条目自动避开', async () => {
  const failed = await exportOwnedFeaturesCsvZip('enroll', [item('A1B2C3', '甲'), item('D4E5F6', '乙')], async () => {
    throw new Error('401')
  }, { date: DATE })
  assert.equal(failed.fileName, '选课系统-CSV-ZIP-20261218.zip')
  assert.equal(failed.blob, null)
  assert.equal(failed.entries.length, 0)
  assert.equal(failed.failures.length, 2)
  assert.equal(failed.failures[0]!.message, '401')

  const empty = await exportOwnedFeaturesCsvZip('collect', [item('A1B2C3', '甲')], async () => new Blob([]), { date: DATE })
  assert.equal(empty.fileName, '收集表-CSV-ZIP-20261218.zip')
  assert.equal(empty.blob, null)
  assert.equal(empty.failures[0]!.message, '导出内容为空')

  const duplicated = await exportOwnedFeaturesCsvZip('enroll', [
    item('A1B2C3', '同名'),
    item('A1B2C3', '同名'),
  ], async () => csvBlob('same'), { date: DATE })
  assert.deepEqual(duplicated.entries.map((entry) => entry.name), [
    '同名-A1B2C3-20261218.csv',
    '同名-A1B2C3-20261218-2.csv',
  ])
  assert.equal(readZipEntries(new Uint8Array(await duplicated.blob!.arrayBuffer())).size, 2)
})

test('批量 CSV 导出：大规模确认阈值与单资源一致（选课 2000 条、收集表 5000 行）', async () => {
  assert.equal(shouldConfirmLargeExport('enroll', 1999), false)
  assert.equal(shouldConfirmLargeExport('enroll', 2000), true)
  assert.equal(shouldConfirmLargeExport('collect', 4999), false)
  assert.equal(shouldConfirmLargeExport('collect', 5000), true)

  const items = [item('A1B2C3', '小'), item('D4E5F6', '大'), item('G7H8I9', '预检失败')]
  const counts: Record<string, number> = { A1B2C3: 100, D4E5F6: 2500 }
  const seen: BulkExportProgress[] = []
  const large = await findLargeBulkExports('enroll', items, async (entry) => {
    if (entry.id === 'G7H8I9') throw new Error('403')
    return counts[entry.id] ?? 0
  }, (event) => seen.push(event))
  assert.deepEqual(large.map((entry) => [entry.item.id, entry.count]), [['D4E5F6', 2500]])
  assert.deepEqual(seen.map((event) => [event.index, event.total, event.item.id]), [
    [1, 3, 'A1B2C3'],
    [2, 3, 'D4E5F6'],
    [3, 3, 'G7H8I9'],
  ])

  const largeCollect = await findLargeBulkExports('collect', [
    item('A1B2C3', '未达阈值'),
    item('D4E5F6', '达到阈值'),
  ], async (entry) => (entry.id === 'D4E5F6' ? 5000 : 4999))
  assert.deepEqual(largeCollect.map((entry) => [entry.item.id, entry.count]), [['D4E5F6', 5000]])

  // 直接经 options.format 走 CSV 归档，验证泛化后的旧入口同样可用
  const viaOptions = await exportOwnedFeaturesZip('enroll', [item('ABC234', '甲')], async () => csvBlob('a'), {
    date: DATE,
    format: 'csv',
  })
  assert.equal(viaOptions.fileName, '选课系统-CSV-ZIP-20261218.zip')
  assert.deepEqual(viaOptions.entries.map((entry) => entry.name), ['甲-ABC234-20261218.csv'])
})

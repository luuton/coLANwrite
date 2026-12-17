import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  bulkArchiveEntryName,
  bulkArchiveFileName,
  exportOwnedFeaturesZip,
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

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { unzipSync } from 'fflate'
import * as Y from 'yjs'
import {
  createEmptyWorkbook, deleteColumns, deleteRows, getSheetInfo, insertColumns, insertRows,
  listOptions, readCell, readSheetEntries, readSheetRules, replaceSheets, setCell,
  setSheetRule, writeSheetRange, type SheetEntry,
} from '@colanwrite/shared/sheet'
import {
  calculateSheet, entryText, parseCellInput, parseSheetPaste,
} from '../src/ui/Sheet/calculation.ts'
import { buildWorkbookXlsx, buildWorkbookXlsxAsync, sheetExportRows } from '../src/ui/Sheet/xlsxIo.ts'

test('公式遵守运算优先级，可嵌套并按数值统计反向范围', () => {
  const values = parseSheetPaste(
    '1\t=SuM(A5:A1, 2, A1*3)\t=-(B1 + 2)*3/2 + 1e2\r\n' +
    '4\t=average(A1:A5)\t=COUNT(A1:A5)\r\n' +
    'TRUE\t=MAX(A1:A5)\t=MIN(B1,B2,A3:A4)\r\n' +
    '标签\t=A4\t=A5+1\r\n\t=A5\t=SUM(A1: B2, MIN(A1:A2))\r\n'
  )
  assert.deepEqual(calculateSheet(values), [
    [1, 10, 82.0], [4, 2.5, 2], [true, 4, 2.5], ['标签', '标签', 1], [null, 0, 18.5],
  ])
})

test('循环引用、解析错误、越界和计算上限均有明确结果，其他单元格仍可使用', () => {
  const formulas = [
    '=B1', '=A1', '=SUM(A1:B1)', '=D1', '=1/0', '=E1+2', '=A2', '=A0',
    '=SUM(B1:BOGUS3)', '=UNKNOWN(1)', '=2+3)', '=1e999', '=1+2', '=M1+1',
    '=' + '('.repeat(100) + '1' + ')'.repeat(100), '=' + '1+'.repeat(1024) + '1',
    '文本', '=Q1+1', '=AVERAGE(Q1)', '=globalThis.alert(1)',
  ]
  assert.deepEqual(calculateSheet([formulas.map(v => parseCellInput(v))])[0], [
    '#CYCLE!', '#CYCLE!', '#CYCLE!', '#CYCLE!', '#DIV/0!', '#DIV/0!', '#REF!', '#REF!',
    '#REF!', '#NAME?', '#ERROR!', '#NUM!', 3, 4, '#LIMIT!', '#LIMIT!',
    '文本', '#VALUE!', '#DIV/0!', '#ERROR!',
  ])
})

test('公式和等号文本能够区分，旧表和 Excel 导入的文本不参与求值', () => {
  const doc = new Y.Doc()
  const [sheet] = replaceSheets(doc, [{ rows: [['=2+2', '00123', true]] }])
  assert.ok(sheet)
  setCell(doc, sheet.id, 0, 3, '=3+3')
  writeSheetRange(doc, sheet.id, 1, 0, parseSheetPaste("=2+2\t'=2+2\t''文本\t00123"))
  assert.deepEqual(sheetExportRows(doc, sheet.id), [
    ['=2+2', '00123', true, '=3+3'], [4, '=2+2', "'文本", '00123'],
  ])
  const entries = readSheetEntries(doc, sheet.id)
  assert.equal(entryText(entries[0]![0]!), "'=2+2")
  assert.equal(entryText(entries[1]![0]!), '=2+2')
  assert.equal(entryText(entries[1]![2]!), "''文本")
  doc.destroy()
})

test('跨端同步公式、源数据和下拉规则，重算不产生额外 Yjs 更新', () => {
  const source = new Y.Doc()
  const peer = new Y.Doc()
  const { id } = createEmptyWorkbook(source)
  writeSheetRange(source, id, 0, 0, parseSheetPaste('=B1*2\t=SUM(B2:B3)\n\t3\n\t4'))
  const rule = { start: 0, end: 2, options: ['通过', '退回'] }
  setSheetRule(source, id, 2, rule)
  Y.applyUpdate(peer, Y.encodeStateAsUpdate(source))
  assert.deepEqual(readSheetRules(peer, id).get(2), rule)
  assert.equal(sheetExportRows(peer, id)[0]![0], 14)
  assert.throws(() => setCell(peer, id, 0, 2, '未知'), /C1/)
  writeSheetRange(peer, id, 1, 1, [[10, '通过']])
  Y.applyUpdate(source, Y.encodeStateAsUpdate(peer, Y.encodeStateVector(source)))
  const before = Y.encodeStateAsUpdate(source)
  assert.deepEqual(sheetExportRows(source, id), [[28, 14, null], [null, 10, '通过'], [null, 4, null]])
  assert.deepEqual(sheetExportRows(source, id), sheetExportRows(peer, id))
  assert.deepEqual(Y.encodeStateAsUpdate(source), before)
  assert.equal(readCell(source, id, 0, 1), '=SUM(B2:B3)')
  peer.destroy()
  source.destroy()
})

test('粘贴预检先于写入和扩表，非法选项不会部分落地', () => {
  const doc = new Y.Doc()
  const { id } = createEmptyWorkbook(doc)
  const rule = { start: 1, end: 3, options: [' 1.0 ', 'true', '=选项', '1.0'] }
  setSheetRule(doc, id, 1, rule)
  const normalized = readSheetRules(doc, id).get(1)
  assert.deepEqual(listOptions(normalized, 1), ['1.0', 'true', '=选项'])
  assert.equal(listOptions(normalized, 4), undefined)
  const parse = (text: string) => parseSheetPaste(text, (r, c) => c === 1 && !!listOptions(normalized, r))
  const original = getSheetInfo(doc, id)
  let updates = 0
  doc.on('update', () => updates++)
  assert.throws(() => writeSheetRange(doc, id, 0, 0, parse('a\t'.repeat(30) + '\n2\t错误')), /B2/)
  assert.throws(() => writeSheetRange(doc, id, 1, 1, [[{ formula: '=1' }]]), /B2/)
  assert.throws(() => writeSheetRange(doc, id, 1999, 0, [[1], [2]]), /行索引/)
  assert.throws(() => parseSheetPaste('x\t'.repeat(100)), /粘贴列数/)
  assert.throws(() => parseSheetPaste('x\n'.repeat(2001)), /粘贴行数/)
  assert.equal(updates, 0)
  assert.deepEqual(getSheetInfo(doc, id), original)
  writeSheetRange(doc, id, 0, 0, parse('序号\t项目\n1\t1.0\n2\ttrue\n3\t=选项'))
  assert.equal(updates, 1)
  assert.deepEqual(sheetExportRows(doc, id), [['序号', '项目'], [1, '1.0'], [2, 'true'], [3, '=选项']])
  setCell(doc, id, 2, 1, null)
  assert.equal(readCell(doc, id, 2, 1), null)
  doc.destroy()
})

test('修改规则先检查原值，移除规则保留已有内容', () => {
  const doc = new Y.Doc()
  const { id } = createEmptyWorkbook(doc)
  setCell(doc, id, 1, 1, '通过')
  const rule = { start: 1, end: 1, options: ['通过', '退回'] }
  setSheetRule(doc, id, 1, rule)
  for (const options of [['退回'], [], ['a,b'], [' '], ['a'.repeat(256)]]) {
    assert.throws(() => setSheetRule(doc, id, 1, { ...rule, options }), /B2|选项/)
  }
  assert.throws(() => setSheetRule(doc, id, 1, { ...rule, end: 0 }), /起止行/)
  assert.deepEqual(readSheetRules(doc, id).get(1), rule)
  setSheetRule(doc, id, 1, null)
  assert.equal(readSheetRules(doc, id).size, 0)
  assert.equal(readCell(doc, id, 1, 1), '通过')
  setCell(doc, id, 1, 1, '已完成')
  doc.destroy()
})

test('插删行列同步调整规则、单点和区间引用，删除引用目标返回 #REF!', () => {
  const doc = new Y.Doc()
  const { id } = createEmptyWorkbook(doc)
  const data: SheetEntry[][] = [
    [1, { formula: '=SUM(A3:A1)+1E2' }, { formula: '=A2' }, '=A2'], [2], [3],
  ]
  writeSheetRange(doc, id, 0, 0, data)
  const rule = { start: 0, end: 2, options: ['通过'] }
  setSheetRule(doc, id, 4, rule)
  insertRows(doc, id, 1, 2)
  insertColumns(doc, id, 0)
  assert.equal(readCell(doc, id, 0, 2), '=SUM(B5:B1)+1E2')
  assert.equal(readCell(doc, id, 0, 3), '=B4')
  assert.equal(readCell(doc, id, 0, 4), '=A2')
  assert.deepEqual(readSheetRules(doc, id).get(5), { ...rule, end: 4 })
  deleteRows(doc, id, 1, 3)
  deleteColumns(doc, id, 0)
  assert.equal(readCell(doc, id, 0, 1), '=SUM(A2:A1)+1E2')
  assert.deepEqual(sheetExportRows(doc, id)[0], [1, 104, '#REF!', '=A2'])
  assert.deepEqual(readSheetRules(doc, id).get(4), { ...rule, end: 1 })
  deleteColumns(doc, id, 4)
  assert.equal(readSheetRules(doc, id).size, 0)
  deleteColumns(doc, id, 0)
  assert.equal(sheetExportRows(doc, id)[0]![0], '#REF!')
  doc.destroy()
})

test('Excel 导出保留重算值和空白区下拉验证，公式文本不写成可执行表达式', async () => {
  const doc = new Y.Doc()
  const { id } = createEmptyWorkbook(doc)
  writeSheetRange(doc, id, 0, 0, parseSheetPaste("=Z200+42\t'=SUM(A1)"))
  setSheetRule(doc, id, 3, { start: 1, end: 9, options: ['通过', '待定'] })
  for (const bytes of [buildWorkbookXlsx(doc), await buildWorkbookXlsxAsync(doc)]) {
    const xml = new TextDecoder().decode(unzipSync(bytes)['xl/worksheets/sheet1.xml'])
    assert.match(xml, /<v>42<\/v>/)
    assert.match(xml, />=SUM\(A1\)<\/t>/)
    assert.match(xml, /sqref="D2:D10"/)
    assert.match(xml, /<formula1>.*通过,待定.*<\/formula1>/)
    assert.doesNotMatch(xml, /<f[ >]|=Z200/)
  }
  doc.destroy()
})

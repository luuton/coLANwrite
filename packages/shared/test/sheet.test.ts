import assert from 'node:assert/strict'
import { test } from 'node:test'
import * as Y from 'yjs'
import {
  SHEET_DEFAULT_COLS,
  SHEET_DEFAULT_ROWS,
  SHEET_MAX_CELLS,
  SHEET_MAX_CELL_TEXT_LENGTH,
  SHEET_MAX_COLS,
  SHEET_MAX_ROWS,
  SHEET_MAX_SHEETS,
  addSheet,
  appendColumns,
  appendRows,
  appendSheets,
  countNonEmptyCells,
  createEmptyWorkbook,
  deleteColumns,
  deleteRows,
  deleteSheet,
  ensureDefaultSheet,
  ensureSheetSize,
  getSheetInfo,
  getSheetMap,
  getSheetsArray,
  insertColumns,
  insertRows,
  isSheetCell,
  listSheets,
  normalizeSheetCell,
  readCell,
  readSheetGrid,
  readSheetSnapshot,
  renameSheet,
  replaceSheets,
  sanitizeSheetName,
  setCell,
  sheetColumnIndex,
  sheetColumnName,
  uniqueSheetName,
  type SheetImportInput,
} from '../src/sheet.ts'

test('默认工作簿与工作表信息：200×26、单表、可重复 ensure', () => {
  const doc = new Y.Doc()
  const info = createEmptyWorkbook(doc, ' 数据/表 ')
  assert.equal(info.name, '数据表')
  assert.equal(info.rowCount, SHEET_DEFAULT_ROWS)
  assert.equal(info.colCount, SHEET_DEFAULT_COLS)
  assert.ok(info.id.length > 0)
  assert.deepEqual(listSheets(doc), [info])
  assert.equal(getSheetsArray(doc).length, 1)
  assert.equal(getSheetInfo(doc, info.id)?.name, '数据表')
  assert.equal(getSheetInfo(doc, 'missing'), null)
  assert.ok(getSheetMap(doc, info.id) instanceof Y.Map)

  const again = ensureDefaultSheet(doc, '另一个')
  assert.equal(again.id, info.id)
  assert.equal(listSheets(doc).length, 1)
})

test('工作表名清洗与去重：控制字符、非法字符、引号、截断与回退', () => {
  assert.equal(sanitizeSheetName(" '季度/报:表*' "), '季度报表')
  assert.equal(sanitizeSheetName('a\u0001b\tc\\d/e?f*g[h]i:j'), 'abcdefghij')
  assert.equal(sanitizeSheetName('   '), 'Sheet')
  assert.equal(sanitizeSheetName('///', '数据'), '数据')
  assert.equal(sanitizeSheetName('字'.repeat(40)).length, 31)
  assert.equal(sanitizeSheetName('abc'), 'abc')
  assert.equal(sanitizeSheetName("a'b"), "a'b")

  assert.equal(uniqueSheetName('数据', ['数据', '数据 (2)']), '数据 (3)')
  assert.equal(uniqueSheetName('数据', ['数据 (2)']), '数据')
  assert.equal(uniqueSheetName('DATA', ['data']), 'DATA (2)')
  assert.equal(uniqueSheetName('', ['Sheet']), 'Sheet (2)')

  const longBase = '长'.repeat(31)
  const uniqueLong = uniqueSheetName(longBase, [longBase])
  assert.equal(uniqueLong.length, 31)
  assert.notEqual(uniqueLong, longBase)
  assert.ok(uniqueLong.endsWith(' (2)'))
})

test('列名与列索引互转', () => {
  assert.equal(sheetColumnName(0), 'A')
  assert.equal(sheetColumnName(25), 'Z')
  assert.equal(sheetColumnName(26), 'AA')
  assert.equal(sheetColumnName(702), 'AAA')
  assert.equal(sheetColumnIndex('A'), 0)
  assert.equal(sheetColumnIndex('z'), 25)
  assert.equal(sheetColumnIndex('AA'), 26)
  assert.equal(sheetColumnIndex('aaa'), 702)
  assert.throws(() => sheetColumnName(-1), /列索引不合法/)
  assert.throws(() => sheetColumnName(1.5), /列索引不合法/)
  assert.throws(() => sheetColumnIndex('A1'), /列名不合法/)
  assert.throws(() => sheetColumnIndex(''), /列名不合法/)
})

test('单元格归一化：仅保留有限数值/布尔/截断字符串，公式文本原样保留', () => {
  assert.equal(normalizeSheetCell(null), null)
  assert.equal(normalizeSheetCell(undefined), null)
  assert.equal(normalizeSheetCell({ a: 1 }), null)
  assert.equal(normalizeSheetCell([1]), null)
  assert.equal(normalizeSheetCell(NaN), null)
  assert.equal(normalizeSheetCell(Infinity), null)
  assert.equal(normalizeSheetCell(-Infinity), null)
  assert.equal(normalizeSheetCell(() => 1), null)
  assert.equal(normalizeSheetCell(42), 42)
  assert.equal(Object.is(normalizeSheetCell(-0), 0), true)
  assert.equal(normalizeSheetCell(true), true)
  assert.equal(normalizeSheetCell(false), false)
  assert.equal(normalizeSheetCell('=SUM(A1:A2)'), '=SUM(A1:A2)')
  assert.equal(normalizeSheetCell('a\u0001b'), 'ab')

  const longText = normalizeSheetCell('x'.repeat(SHEET_MAX_CELL_TEXT_LENGTH + 10))
  assert.equal(typeof longText, 'string')
  assert.equal((longText as string).length, SHEET_MAX_CELL_TEXT_LENGTH)

  // 代理对不能被截断成非法 Unicode
  const surrogate = normalizeSheetCell('a'.repeat(SHEET_MAX_CELL_TEXT_LENGTH - 1) + '😀')
  assert.equal(surrogate, 'a'.repeat(SHEET_MAX_CELL_TEXT_LENGTH - 1))

  assert.equal(isSheetCell(null), true)
  assert.equal(isSheetCell('x'), true)
  assert.equal(isSheetCell(1), true)
  assert.equal(isSheetCell(false), true)
  assert.equal(isSheetCell(NaN), false)
  assert.equal(isSheetCell({}), false)
})

test('setCell 读写、快照与扩展；非法坐标与非法值', () => {
  const doc = new Y.Doc()
  const info = createEmptyWorkbook(doc)
  assert.equal(readCell(doc, info.id, 0, 0), null)
  assert.deepEqual(readSheetSnapshot(doc, info.id), [])
  const emptyGrid = readSheetGrid(doc, info.id)
  assert.equal(emptyGrid.length, SHEET_DEFAULT_ROWS)
  assert.equal(emptyGrid[0]!.length, SHEET_DEFAULT_COLS)
  assert.equal(emptyGrid[0]![0], null)

  assert.equal(setCell(doc, info.id, 0, 0, 'A1'), 'A1')
  assert.equal(setCell(doc, info.id, 0, 1, 123), 123)
  assert.equal(setCell(doc, info.id, 0, 2, true), true)
  assert.equal(setCell(doc, info.id, 1, 0, '=SUM(A1:A2)'), '=SUM(A1:A2)')

  assert.equal(readCell(doc, info.id, 0, 0), 'A1')
  assert.equal(readCell(doc, info.id, 0, 1), 123)
  assert.equal(readCell(doc, info.id, 0, 2), true)
  assert.equal(readCell(doc, info.id, 1, 0), '=SUM(A1:A2)')
  assert.deepEqual(readSheetSnapshot(doc, info.id), [
    ['A1', 123, true],
    ['=SUM(A1:A2)', null, null],
  ])

  // null/undefined 删除已有单元格；非法值归一化为 null 不写入
  assert.equal(setCell(doc, info.id, 0, 0, undefined), null)
  assert.equal(readCell(doc, info.id, 0, 0), null)
  assert.equal(setCell(doc, info.id, 0, 0, { bad: 1 }), null)
  assert.equal(setCell(doc, info.id, 0, 0, NaN), null)
  assert.equal(setCell(doc, info.id, 0, 0, [1, 2]), null)
  assert.equal(countNonEmptyCells(doc), 3)

  // 超出默认尺寸时按坐标扩展
  assert.equal(setCell(doc, info.id, 250, 30, '远端'), '远端')
  const expanded = getSheetInfo(doc, info.id)!
  assert.equal(expanded.rowCount, 251)
  assert.equal(expanded.colCount, 31)
  assert.equal(readCell(doc, info.id, 250, 30), '远端')
  assert.equal(readCell(doc, info.id, 251, 30), null)

  assert.throws(() => setCell(doc, info.id, SHEET_MAX_ROWS, 0, 'x'), /行索引超出上限/)
  assert.throws(() => setCell(doc, info.id, 0, SHEET_MAX_COLS, 'x'), /列索引超出上限/)
  assert.throws(() => setCell(doc, info.id, -1, 0, 'x'), /行索引不合法/)
  assert.throws(() => setCell(doc, info.id, 0, -1, 'x'), /列索引不合法/)
  assert.throws(() => setCell(doc, info.id, 1.5, 0, 'x'), /行索引不合法/)
  assert.throws(() => setCell(doc, 'missing', 0, 0, 'x'), /工作表不存在/)
})

test('ensureSheetSize 只扩展不缩小，且受上限约束', () => {
  const doc = new Y.Doc()
  const info = createEmptyWorkbook(doc)
  const grown = ensureSheetSize(doc, info.id, 300, 40)
  assert.equal(grown.rowCount, 300)
  assert.equal(grown.colCount, 40)
  const same = ensureSheetSize(doc, info.id, 10, 10)
  assert.equal(same.rowCount, 300)
  assert.equal(same.colCount, 40)
  assert.throws(() => ensureSheetSize(doc, info.id, SHEET_MAX_ROWS + 1, 26), /行数需在/)
  assert.throws(() => ensureSheetSize(doc, info.id, 200, SHEET_MAX_COLS + 1), /列数需在/)
  assert.throws(() => ensureSheetSize(doc, 'missing', 1, 1), /工作表不存在/)
})

test('工作表新增、重命名、删除与数量上限', () => {
  const doc = new Y.Doc()
  const first = createEmptyWorkbook(doc, '数据')
  const second = addSheet(doc, '数据')
  assert.equal(second.name, '数据 (2)')
  assert.notEqual(second.id, first.id)
  assert.deepEqual(listSheets(doc).map((s) => s.name), ['数据', '数据 (2)'])

  const blank = addSheet(doc, '   ')
  assert.equal(blank.name, 'Sheet')
  assert.equal(renameSheet(doc, blank.id, ' 新/名 ').name, '新名')
  assert.equal(renameSheet(doc, blank.id, '数据').name, '数据 (3)')
  assert.equal(renameSheet(doc, blank.id, '///').name, 'Sheet')
  assert.throws(() => renameSheet(doc, 'missing', 'x'), /工作表不存在/)

  deleteSheet(doc, second.id)
  assert.deepEqual(listSheets(doc).map((s) => s.id), [first.id, blank.id])
  deleteSheet(doc, blank.id)
  assert.throws(() => deleteSheet(doc, first.id), /至少保留一个工作表/)
  assert.throws(() => deleteSheet(doc, 'missing'), /至少保留一个工作表/)

  const maxDoc = new Y.Doc()
  createEmptyWorkbook(maxDoc)
  for (let i = 0; i < SHEET_MAX_SHEETS - 1; i++) addSheet(maxDoc, `S${i}`)
  const all = listSheets(maxDoc)
  assert.equal(all.length, SHEET_MAX_SHEETS)
  assert.equal(new Set(all.map((s) => s.id)).size, SHEET_MAX_SHEETS)
  assert.throws(() => addSheet(maxDoc, 'X'), /工作表数量不能超过/)
})

test('行插入、追加、删除：数据随行移动并遵守行列上限', () => {
  const doc = new Y.Doc()
  const info = createEmptyWorkbook(doc)
  setCell(doc, info.id, 0, 0, 'row0')
  setCell(doc, info.id, 1, 0, 'row1')

  const inserted = insertRows(doc, info.id, 1, 2)
  assert.equal(inserted.rowCount, 202)
  assert.equal(readCell(doc, info.id, 0, 0), 'row0')
  assert.equal(readCell(doc, info.id, 1, 0), null)
  assert.equal(readCell(doc, info.id, 2, 0), null)
  assert.equal(readCell(doc, info.id, 3, 0), 'row1')

  const deleted = deleteRows(doc, info.id, 1, 2)
  assert.equal(deleted.rowCount, 200)
  assert.equal(readCell(doc, info.id, 1, 0), 'row1')

  assert.equal(appendRows(doc, info.id, 5).rowCount, 205)
  assert.throws(() => insertRows(doc, info.id, 206, 1), /插入行位置不合法/)
  assert.throws(() => insertRows(doc, info.id, 0, 0), /插入行数必须为正整数/)
  assert.throws(() => deleteRows(doc, info.id, 0, 0), /删除行数必须为正整数/)
  assert.throws(() => deleteRows(doc, info.id, 205, 1), /删除行位置不合法/)
  assert.throws(() => deleteRows(doc, info.id, 204, 2), /删除行范围超出/)

  const grown = appendRows(doc, info.id, SHEET_MAX_ROWS - 205)
  assert.equal(grown.rowCount, SHEET_MAX_ROWS)
  assert.throws(() => appendRows(doc, info.id, 1), /行数不能超过/)
  assert.throws(() => insertRows(doc, info.id, 0, 1), /行数不能超过/)

  const oneDoc = new Y.Doc()
  const oneInfo = createEmptyWorkbook(oneDoc)
  const left = deleteRows(oneDoc, oneInfo.id, 0, SHEET_DEFAULT_ROWS - 1)
  assert.equal(left.rowCount, 1)
  assert.throws(() => deleteRows(oneDoc, oneInfo.id, 0, 1), /至少保留一行/)
})

test('列插入、追加、删除：单元格随列移动且保持形状一致', () => {
  const doc = new Y.Doc()
  const info = createEmptyWorkbook(doc)
  setCell(doc, info.id, 0, 0, 'A')
  setCell(doc, info.id, 0, 1, 'B')
  setCell(doc, info.id, 0, 2, 'C')
  setCell(doc, info.id, 5, 0, 'X')

  const inserted = insertColumns(doc, info.id, 1, 1)
  assert.equal(inserted.colCount, 27)
  assert.equal(readCell(doc, info.id, 0, 0), 'A')
  assert.equal(readCell(doc, info.id, 0, 1), null)
  assert.equal(readCell(doc, info.id, 0, 2), 'B')
  assert.equal(readCell(doc, info.id, 0, 3), 'C')
  assert.equal(readCell(doc, info.id, 5, 0), 'X')
  assert.equal(readCell(doc, info.id, 5, 1), null)

  const deleted = deleteColumns(doc, info.id, 1, 1)
  assert.equal(deleted.colCount, 26)
  assert.equal(readCell(doc, info.id, 0, 0), 'A')
  assert.equal(readCell(doc, info.id, 0, 1), 'B')
  assert.equal(readCell(doc, info.id, 0, 2), 'C')
  assert.equal(readCell(doc, info.id, 5, 0), 'X')

  assert.equal(appendColumns(doc, info.id, 2).colCount, 28)
  assert.equal(setCell(doc, info.id, 0, 27, 'new'), 'new')
  assert.equal(readCell(doc, info.id, 0, 27), 'new')

  assert.throws(() => insertColumns(doc, info.id, 29, 1), /插入列位置不合法/)
  assert.throws(() => insertColumns(doc, info.id, 0, 0), /插入列数必须为正整数/)
  assert.throws(() => deleteColumns(doc, info.id, 0, 0), /删除列数必须为正整数/)
  assert.throws(() => deleteColumns(doc, info.id, 28, 1), /删除列位置不合法/)
  assert.throws(() => deleteColumns(doc, info.id, 27, 2), /删除列范围超出/)

  const grown = appendColumns(doc, info.id, SHEET_MAX_COLS - 28)
  assert.equal(grown.colCount, SHEET_MAX_COLS)
  assert.throws(() => appendColumns(doc, info.id, 1), /列数不能超过/)
  assert.throws(() => insertColumns(doc, info.id, 0, 1), /列数不能超过/)

  const oneDoc = new Y.Doc()
  const oneInfo = createEmptyWorkbook(oneDoc)
  setCell(oneDoc, oneInfo.id, 0, SHEET_DEFAULT_COLS - 1, 'last')
  const left = deleteColumns(oneDoc, oneInfo.id, 0, SHEET_DEFAULT_COLS - 1)
  assert.equal(left.colCount, 1)
  assert.equal(readCell(oneDoc, oneInfo.id, 0, 0), 'last')
  assert.throws(() => deleteColumns(oneDoc, oneInfo.id, 0, 1), /至少保留一列/)
})

test('导入替换工作表：清洗去重、保留标量、替换旧表', () => {
  const doc = new Y.Doc()
  const oldInfo = createEmptyWorkbook(doc, '旧表')
  setCell(doc, oldInfo.id, 0, 0, 'old')

  const replaced = replaceSheets(doc, [
    { name: " '季度/报:表*' ", rows: [['姓名', 1], ['=SUM(A1:B1)', true], [null, undefined]] },
    { rows: [] },
  ])
  assert.equal(replaced.length, 2)
  assert.equal(replaced[0]!.name, '季度报表')
  assert.equal(replaced[1]!.name, 'Sheet')
  assert.equal(replaced[0]!.rowCount, SHEET_DEFAULT_ROWS)
  assert.equal(replaced[0]!.colCount, SHEET_DEFAULT_COLS)
  assert.deepEqual(listSheets(doc).map((s) => s.name), ['季度报表', 'Sheet'])
  assert.equal(getSheetInfo(doc, oldInfo.id), null)

  const sheetId = replaced[0]!.id
  assert.equal(readCell(doc, sheetId, 0, 0), '姓名')
  assert.equal(readCell(doc, sheetId, 0, 1), 1)
  assert.equal(readCell(doc, sheetId, 1, 0), '=SUM(A1:B1)')
  assert.equal(readCell(doc, sheetId, 1, 1), true)
  assert.deepEqual(readSheetSnapshot(doc, sheetId), [
    ['姓名', 1],
    ['=SUM(A1:B1)', true],
  ])
  assert.deepEqual(readSheetSnapshot(doc, replaced[1]!.id), [])
  assert.equal(countNonEmptyCells(doc), 4)
})

test('导入追加工作表：与现有表名和本批次内去重、保留旧数据', () => {
  const doc = new Y.Doc()
  const baseInfo = createEmptyWorkbook(doc, '数据')
  addSheet(doc, 'Sheet')
  setCell(doc, baseInfo.id, 0, 0, 'keep')

  const result = appendSheets(doc, [
    { name: '数据', rows: [['追加']] },
    { name: '', rows: [[2]] },
  ])
  assert.equal(result.length, 4)
  assert.deepEqual(result.map((s) => s.name), ['数据', 'Sheet', '数据 (2)', 'Sheet (2)'])
  assert.equal(new Set(result.map((s) => s.id)).size, 4)
  assert.equal(readCell(doc, result[0]!.id, 0, 0), 'keep')
  assert.equal(readCell(doc, result[2]!.id, 0, 0), '追加')
  assert.equal(readCell(doc, result[3]!.id, 0, 0), 2)

  const fresh = new Y.Doc()
  const ensured = appendSheets(fresh, [])
  assert.equal(ensured.length, 1)
  assert.equal(ensured[0]!.rowCount, SHEET_DEFAULT_ROWS)
  assert.equal(ensured[0]!.colCount, SHEET_DEFAULT_COLS)
})

test('导入上限与非法输入：单表行列、工作表数、非空单元格总数', () => {
  const doc = new Y.Doc()
  assert.throws(() => replaceSheets(doc, []), /至少需要一个工作表/)
  const tooManySheets: SheetImportInput[] = Array.from({ length: SHEET_MAX_SHEETS + 1 }, (_, i) => ({
    name: `s${i}`,
    rows: [],
  }))
  assert.throws(() => replaceSheets(doc, tooManySheets), /工作表数量不能超过/)
  assert.throws(
    () => replaceSheets(doc, [{ name: 'x', rows: new Array(SHEET_MAX_ROWS + 1).fill([]) }]),
    /单个工作表行数不能超过/
  )
  assert.throws(
    () => replaceSheets(doc, [{ name: 'x', rows: [new Array(SHEET_MAX_COLS + 1).fill(1)] }]),
    /单个工作表列数不能超过/
  )
  const badRows = 'bad' as unknown as ReadonlyArray<ReadonlyArray<unknown>>
  assert.throws(() => replaceSheets(doc, [{ name: 'x', rows: badRows }]), /格式不正确/)
  assert.equal(listSheets(doc).length, 0)

  const limitDoc = new Y.Doc()
  const fullRows = Array.from({ length: 1000 }, () => new Array<unknown>(20).fill('x'))
  const infos = replaceSheets(limitDoc, [{ name: '满', rows: fullRows }])
  const bigId = infos[0]!.id
  assert.equal(countNonEmptyCells(limitDoc), SHEET_MAX_CELLS)
  assert.equal(readCell(limitDoc, bigId, 999, 19), 'x')

  // 已有非空单元格改值不增加计数
  assert.equal(setCell(limitDoc, bigId, 0, 0, '替换'), '替换')
  assert.equal(countNonEmptyCells(limitDoc), SHEET_MAX_CELLS)
  // 新增非空单元格超限
  assert.throws(() => setCell(limitDoc, bigId, 0, 25, '超限'), /非空单元格数量不能超过/)
  // 删除后再补回允许
  assert.equal(setCell(limitDoc, bigId, 0, 0, null), null)
  assert.equal(countNonEmptyCells(limitDoc), SHEET_MAX_CELLS - 1)
  assert.equal(setCell(limitDoc, bigId, 0, 25, '补回'), '补回')
  assert.equal(countNonEmptyCells(limitDoc), SHEET_MAX_CELLS)

  // 替换超限失败时保留旧状态
  const overRows = Array.from({ length: 1000 }, () => new Array<unknown>(21).fill('y'))
  assert.throws(() => replaceSheets(limitDoc, [{ name: '超', rows: overRows }]), /非空单元格数量不能超过/)
  assert.equal(listSheets(limitDoc).length, 1)
  assert.equal(getSheetInfo(limitDoc, bigId)?.name, '满')

  // 追加超限失败时保留旧状态
  assert.throws(() => appendSheets(limitDoc, [{ name: '加', rows: [['z']] }]), /非空单元格数量不能超过/)
  assert.equal(listSheets(limitDoc).length, 1)
  const appendTooMany: SheetImportInput[] = Array.from({ length: SHEET_MAX_SHEETS }, (_, i) => ({
    name: `p${i}`,
    rows: [],
  }))
  assert.throws(() => appendSheets(limitDoc, appendTooMany), /工作表数量不能超过/)
  assert.equal(listSheets(limitDoc).length, 1)
})

test('并发：不同单元格/不同行/不同工作表合并后都保留', () => {
  const base = new Y.Doc()
  const sheetA = createEmptyWorkbook(base, '表A')
  const sheetB = addSheet(base, '表B')
  setCell(base, sheetA.id, 0, 0, 'init')
  const init = Y.encodeStateAsUpdate(base)

  const d1 = new Y.Doc()
  const d2 = new Y.Doc()
  Y.applyUpdate(d1, init)
  Y.applyUpdate(d2, init)

  // 同一行不同列、不同行、不同工作表
  setCell(d1, sheetA.id, 0, 1, 'd1-col1')
  setCell(d1, sheetA.id, 3, 0, 'd1-row3')
  setCell(d1, sheetB.id, 1, 0, 'd1-B')
  setCell(d2, sheetA.id, 0, 2, 'd2-col2')
  setCell(d2, sheetA.id, 4, 0, 'd2-row4')
  setCell(d2, sheetB.id, 0, 0, 'd2-B')

  const u1 = Y.encodeStateAsUpdate(d1)
  const u2 = Y.encodeStateAsUpdate(d2)
  Y.applyUpdate(d1, u2)
  Y.applyUpdate(d2, u1)

  for (const doc of [d1, d2]) {
    assert.equal(readCell(doc, sheetA.id, 0, 0), 'init')
    assert.equal(readCell(doc, sheetA.id, 0, 1), 'd1-col1')
    assert.equal(readCell(doc, sheetA.id, 0, 2), 'd2-col2')
    assert.equal(readCell(doc, sheetA.id, 3, 0), 'd1-row3')
    assert.equal(readCell(doc, sheetA.id, 4, 0), 'd2-row4')
    assert.equal(readCell(doc, sheetB.id, 0, 0), 'd2-B')
    assert.equal(readCell(doc, sheetB.id, 1, 0), 'd1-B')
  }
  assert.deepEqual(readSheetSnapshot(d1, sheetA.id), readSheetSnapshot(d2, sheetA.id))
})

test('并发：修改同一单元格确定收敛', () => {
  const base = new Y.Doc()
  const info = createEmptyWorkbook(base, 'S')
  setCell(base, info.id, 0, 0, 'base')
  const init = Y.encodeStateAsUpdate(base)

  const d1 = new Y.Doc()
  const d2 = new Y.Doc()
  Y.applyUpdate(d1, init)
  Y.applyUpdate(d2, init)

  setCell(d1, info.id, 0, 0, 'left')
  setCell(d2, info.id, 0, 0, 'right')

  const u1 = Y.encodeStateAsUpdate(d1)
  const u2 = Y.encodeStateAsUpdate(d2)
  Y.applyUpdate(d1, u2)
  Y.applyUpdate(d2, u1)

  const value1 = readCell(d1, info.id, 0, 0)
  const value2 = readCell(d2, info.id, 0, 0)
  assert.equal(value1, value2)
  assert.ok(value1 === 'left' || value1 === 'right')
  assert.deepEqual(readSheetSnapshot(d1, info.id), readSheetSnapshot(d2, info.id))
})

test('并发：新增工作表 id 不冲突、无重复漏项，且后续写入可合并', () => {
  const base = new Y.Doc()
  createEmptyWorkbook(base, '初始')
  const init = Y.encodeStateAsUpdate(base)

  const d1 = new Y.Doc()
  const d2 = new Y.Doc()
  Y.applyUpdate(d1, init)
  Y.applyUpdate(d2, init)

  const left = addSheet(d1, '左')
  const right = addSheet(d2, '右')
  assert.notEqual(left.id, right.id)

  const u1 = Y.encodeStateAsUpdate(d1)
  const u2 = Y.encodeStateAsUpdate(d2)
  Y.applyUpdate(d1, u2)
  Y.applyUpdate(d2, u1)

  const list1 = listSheets(d1)
  const list2 = listSheets(d2)
  assert.equal(list1.length, 3)
  assert.equal(list2.length, 3)
  const ids = new Set(list1.map((s) => s.id))
  assert.equal(ids.size, 3)
  assert.ok(ids.has(left.id))
  assert.ok(ids.has(right.id))
  assert.ok(list1.some((s) => s.name === '左'))
  assert.ok(list1.some((s) => s.name === '右'))
  assert.deepEqual(list1.map((s) => s.id).sort(), list2.map((s) => s.id).sort())

  setCell(d1, left.id, 0, 0, 'A-cell')
  Y.applyUpdate(d2, Y.encodeStateAsUpdate(d1))
  assert.equal(readCell(d2, left.id, 0, 0), 'A-cell')

  // 并发使用相同名称时 id 仍唯一、数量不丢
  const sameBase = new Y.Doc()
  createEmptyWorkbook(sameBase, '初始')
  const sameInit = Y.encodeStateAsUpdate(sameBase)
  const e1 = new Y.Doc()
  const e2 = new Y.Doc()
  Y.applyUpdate(e1, sameInit)
  Y.applyUpdate(e2, sameInit)
  const s1 = addSheet(e1, '同名')
  const s2 = addSheet(e2, '同名')
  const ev1 = Y.encodeStateAsUpdate(e1)
  const ev2 = Y.encodeStateAsUpdate(e2)
  Y.applyUpdate(e1, ev2)
  Y.applyUpdate(e2, ev1)
  const merged = listSheets(e1)
  assert.equal(merged.length, 3)
  const mergedIds = new Set(merged.map((s) => s.id))
  assert.equal(mergedIds.size, 3)
  assert.ok(mergedIds.has(s1.id))
  assert.ok(mergedIds.has(s2.id))
})

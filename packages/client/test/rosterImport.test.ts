import assert from 'node:assert/strict'
import { test } from 'node:test'
import { DEFAULT_STUDENT_ID_PATTERN, MAX_ENROLL_ALLOWLIST } from '@colanwrite/shared/enroll'
import { parseRosterRows, readRosterFile } from '../src/ui/Enroll/parseRoster.ts'

test('导入允许名单只保留学号，支持前导零、表头别名、空行与去重', async () => {
  const file = new File(['\uFEFF姓名,Student ID\r\n"测试,甲",0012\r\n乙,0012\r\n\r\n丙,0013'], '班级.CSV')
  const result = parseRosterRows(await readRosterFile(file), '[0-9]{4}')
  assert.deepEqual(result, { ids: ['0012', '0013'], numeric: 0, duplicates: 1 })
  assert.equal(parseRosterRows([['学号'], [2026001]], DEFAULT_STUDENT_ID_PATTERN).numeric, 1)
})

test('学号缺失、格式错误、超限、不安全数字或文件无效时拒绝整批替换', async () => {
  for (const rows of [
    [], [['姓名'], ['李']], [['学号', 'ID'], ['乙', '甲']], [['学号'], ['']],
    [['学号', '姓名'], [null, '甲']], [['学号'], ['A123'], ['=1+1']],
    [['学号'], [1234567890123456]], [['学号'], [1.7]], [['学号'], ['A,B']],
    [['学号'], ...Array.from({ length: MAX_ENROLL_ALLOWLIST + 1 }, (_, n) => [String(n)])],
  ]) assert.throws(() => parseRosterRows(rows, DEFAULT_STUDENT_ID_PATTERN))
  assert.throws(() => parseRosterRows([['学号'], ['001']], '[0-9]{4}'), /第 2 行/)
  await assert.rejects(readRosterFile(new File(['A'], 'old.xls')), /xlsx/)
  await assert.rejects(readRosterFile(new File([new Uint8Array(1024 * 1024 + 1)], 'big.csv')), /1 MB/)
})

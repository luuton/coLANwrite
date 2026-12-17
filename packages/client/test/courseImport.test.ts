import assert from 'node:assert/strict'
import { test } from 'node:test'
import { MAX_COURSES, MAX_COURSE_CAPACITY, MAX_ENROLL_TITLE_LENGTH } from '@colanwrite/shared/enroll'
import {
  MAX_COURSE_CSV_BYTES,
  MAX_COURSE_XLSX_BYTES,
  parseCourseCsv,
  parseCourseRows,
  parseCsvRows,
  readCourseImportFile,
} from '../src/ui/Enroll/courseImport.ts'

test('parseCsvRows：BOM、CRLF/LF/CR、引号字段与空白行', () => {
  const csv = '﻿课程编号,课程标题,容量\r\ncs101,"分布式,系统",30\r\n"cs102","含 ""引号""\n与换行",5\r\n\r\ncs103,数据库,10\r'
  assert.deepEqual(parseCsvRows(csv), [
    ['课程编号', '课程标题', '容量'],
    ['cs101', '分布式,系统', '30'],
    ['cs102', '含 "引号"\n与换行', '5'],
    [''],
    ['cs103', '数据库', '10'],
  ])

  // 末尾行尾符不会产生多余空行
  assert.deepEqual(parseCsvRows('a,b\n'), [['a', 'b']])
  assert.deepEqual(parseCsvRows('a,b\r\n'), [['a', 'b']])
  assert.deepEqual(parseCsvRows(''), [])
  assert.deepEqual(parseCsvRows('a,'), [['a', '']])
  assert.deepEqual(parseCsvRows('""'), [['']])

  // 宽容处理畸形引号，不抛异常
  assert.deepEqual(parseCsvRows('a"b,"c"d,x'), [['a"b', 'cd', 'x']])
  assert.deepEqual(parseCsvRows('"unclosed,field'), [['unclosed,field']])
  // 引号内的 CRLF 保持原样
  assert.deepEqual(parseCsvRows('"a\r\nb"\r\nc'), [['a\r\nb'], ['c']])
})

test('课程 CSV：支持中英文表头别名、修剪空白、跳过空白行并保留真实行号', () => {
  const csv = ' 课程ID , 课程名称 ,capacity\r\n  cs101 ,  分布式系统  , 30 \r\n\r\n,,,\r\ncs-102,数据库原理,1000\r\n'
  const result = parseCourseCsv(csv)
  assert.deepEqual(result.errors, [])
  assert.deepEqual(result.courses, [
    { id: 'cs101', title: '分布式系统', capacity: 30 },
    { id: 'cs-102', title: '数据库原理', capacity: 1000 },
  ])
  assert.deepEqual(result.courseRows, [2, 5])
  assert.equal(result.rawRowCount, 2)

  // 英文别名与引号标题（含逗号、换行、转义引号）
  const eng = parseCourseCsv('id,title,capacity\n\ncs1,"线,程 ""A""\n第二行",3\nbad id,T2,4\n')
  assert.equal(eng.rawRowCount, 2)
  assert.deepEqual(eng.courses, [{ id: 'cs1', title: '线,程 "A"\n第二行', capacity: 3 }])
  assert.deepEqual(eng.courseRows, [3])
  assert.equal(eng.errors.length, 1)
  assert.equal(eng.errors[0]?.row, 4)
  assert.equal(eng.errors[0]?.field, 'id')

  // 前导空白行：表头位于第 2 行，数据位于第 3 行
  const leading = parseCourseCsv('\n课程编号,课程标题,容量\ncs1,T,3\n')
  assert.deepEqual(leading.errors, [])
  assert.deepEqual(leading.courseRows, [3])

  // 表头尾部多余空列被忽略
  const trailing = parseCourseCsv('id,title,capacity,\ncs1,T,3\n')
  assert.deepEqual(trailing.errors, [])
  assert.deepEqual(trailing.courses, [{ id: 'cs1', title: 'T', capacity: 3 }])
})

test('表头校验：缺失列、重复列、未知列、空列名、文件为空与原型污染键', () => {
  const missing = parseCourseCsv('课程编号,课程标题\ncs1,T\n')
  assert.equal(missing.courses.length, 0)
  assert.ok(missing.errors.some((error) => error.row === 1 && error.message.includes('缺少必需表头列「容量」')))

  const empty = parseCourseCsv('')
  assert.equal(empty.courses.length, 0)
  assert.equal(empty.errors[0]?.row, 0)
  assert.match(empty.errors[0]?.message ?? '', /缺少表头行/)

  const partial = parseCourseCsv('title,id\nT,cs1\n')
  assert.ok(partial.errors.some((error) => error.message.includes('缺少必需表头列「容量」')))

  const duplicate = parseCourseCsv('id,课程编号,title,容量\ncs1,cs2,T,3\n')
  assert.equal(duplicate.courses.length, 0)
  assert.ok(duplicate.errors.some((error) => error.message.includes('「课程编号」列重复')))

  const unknown = parseCourseCsv('id,title,capacity,__proto__\ncs1,T,3,x\n')
  assert.equal(unknown.courses.length, 0)
  assert.ok(unknown.errors.some((error) => error.message.includes('无法识别的表头列「__proto__」')))

  const ctor = parseCourseCsv('id,title,capacity,constructor\ncs1,T,3,x\n')
  assert.equal(ctor.courses.length, 0)
  assert.ok(ctor.errors.some((error) => error.message.includes('无法识别的表头列「constructor」')))

  const gap = parseCourseCsv('id,,title,capacity\ncs1,x,T,3\n')
  assert.equal(gap.courses.length, 0)
  assert.ok(gap.errors.some((error) => error.message.includes('表头第 2 列为空')))

  const onlyHeader = parseCourseCsv('id,title,capacity\n\n ')
  assert.equal(onlyHeader.courses.length, 0)
  assert.ok(onlyHeader.errors.some((error) => error.row === 0 && error.message.includes('没有可导入的课程数据行')))
})

test('逐行校验：多行多字段错误全部收集，不因首个错误中断', () => {
  const longTitle = 'a'.repeat(MAX_ENROLL_TITLE_LENGTH + 1)
  const csv = [
    '课程编号,课程标题,容量',
    'CS101,合法标题,10',
    'cs102,,10',
    `cs103,${longTitle},10`,
    'cs104,合法,0',
    'cs105,合法,1001',
    'cs106,合法,30.5',
    'cs107,合法,1e2',
    'cs108,合法,NaN',
    'cs109,合法,Infinity',
    'cs110,合法,00030',
    ',缺少编号,10',
    'cs111,合法,',
    'cs112,合法, 30 ',
    'cs113,标题,10,多余',
  ].join('\r\n')
  const result = parseCourseCsv(csv)

  assert.equal(result.rawRowCount, 14)
  assert.deepEqual(result.courses, [
    { id: 'cs110', title: '合法', capacity: 30 },
    { id: 'cs112', title: '合法', capacity: 30 },
  ])
  assert.deepEqual(result.courseRows, [11, 14])
  assert.equal(result.errors.length, 12)

  const byRow = (row: number) => result.errors.filter((error) => error.row === row)
  assert.equal(byRow(2)[0]?.field, 'id')
  assert.match(byRow(2)[0]?.message ?? '', /格式不正确/)
  assert.equal(byRow(3)[0]?.field, 'title')
  assert.match(byRow(3)[0]?.message ?? '', /缺少课程标题/)
  assert.equal(byRow(4)[0]?.field, 'title')
  assert.match(byRow(4)[0]?.message ?? '', new RegExp(`最多 ${MAX_ENROLL_TITLE_LENGTH} 个字符`))
  for (const row of [5, 6, 7, 8, 9, 10]) {
    assert.equal(byRow(row)[0]?.field, 'capacity', `第 ${row} 行应报告容量错误`)
    assert.match(byRow(row)[0]?.message ?? '', new RegExp(`1-${MAX_COURSE_CAPACITY}`))
  }
  assert.equal(byRow(12)[0]?.field, 'id')
  assert.match(byRow(12)[0]?.message ?? '', /缺少课程编号/)
  assert.equal(byRow(13)[0]?.field, 'capacity')
  assert.match(byRow(13)[0]?.message ?? '', /缺少容量/)
  assert.match(byRow(15)[0]?.message ?? '', /表头之外还有内容/)
})

test('重复课程编号、系统已有课程与课程数量上限', () => {
  const csv = 'id,title,capacity\ncs1,一,10\ncs2,二,10\ncs1,重复,20\ncs3,三,10\ncs2,又重复,30\n'
  const result = parseCourseCsv(csv)
  assert.deepEqual(result.courses.map((course) => course.id), ['cs1', 'cs2', 'cs3'])
  assert.deepEqual(result.courseRows, [2, 3, 5])
  assert.equal(result.errors.length, 2)
  assert.equal(result.errors[0]?.row, 4)
  assert.match(result.errors[0]?.message ?? '', /首次出现在第 2 行/)
  assert.equal(result.errors[1]?.row, 6)
  assert.match(result.errors[1]?.message ?? '', /首次出现在第 3 行/)

  const existing = parseCourseCsv('id,title,capacity\ncs1,新标题,10\ncs2,二,10\n', {
    existingCourseIds: ['cs1'],
  })
  assert.deepEqual(existing.courses, [{ id: 'cs2', title: '二', capacity: 10 }])
  assert.equal(existing.errors.length, 1)
  assert.equal(existing.errors[0]?.row, 2)
  assert.match(existing.errors[0]?.message ?? '', /已存在于当前选课系统/)

  // 达到上限时报告溢出，并将 courses 限制在可导入数量内
  const limited = parseCourseCsv('id,title,capacity\nc1,a,1\nc2,b,2\nc3,c,3\n', {
    existingCourseCount: 1,
    maxCourses: 3,
  })
  assert.deepEqual(limited.courses.map((course) => course.id), ['c1', 'c2'])
  assert.equal(limited.rawRowCount, 3)
  assert.equal(limited.errors[0]?.row, 4)
  assert.match(limited.errors[0]?.message ?? '', /超出 1 行/)

  // existingCourseCount 省略时从 existingCourseIds 推断
  const atLimit = parseCourseCsv('id,title,capacity\nc1,a,1\n', {
    maxCourses: 1,
    existingCourseIds: ['old'],
  })
  assert.equal(atLimit.courses.length, 0)
  assert.equal(atLimit.errors[0]?.row, 2)
  assert.match(atLimit.errors[0]?.message ?? '', /达到上限 1 门/)

  // maxCourses 不能突破系统常量 MAX_COURSES，超出行报告溢出
  const lines = Array.from({ length: MAX_COURSES + 1 }, (_, index) => `c${index},课程${index},1`)
  const clamped = parseCourseCsv(`id,title,capacity\n${lines.join('\n')}\n`, { maxCourses: 500 })
  assert.equal(clamped.courses.length, MAX_COURSES)
  assert.equal(clamped.rawRowCount, MAX_COURSES + 1)
  assert.equal(clamped.errors.length, 1)
  assert.equal(clamped.errors[0]?.row, MAX_COURSES + 2)
  assert.match(clamped.errors[0]?.message ?? '', /超出 1 行/)
})

test('parseCourseRows：兼容 xlsx 单元格类型、空白行与行号', () => {
  const rows: unknown[][] = [
    [null, null],
    ['课程编号', '课程标题', '容量'],
    ['cs101', '分布式系统', 30],
    [null, null, null],
    ['cs102', '数据库', '5'],
    [103, '数字编号', 15],
    ['cs104', '坏容量', 30.5],
    ['cs105', null, 10],
    ['cs106', '超长', 10, '额外'],
    ['cs107', '布尔容量', true],
    ['cs108', '文本容量', '30'],
  ]
  const result = parseCourseRows(rows)
  assert.equal(result.rawRowCount, 8)
  assert.deepEqual(result.courses, [
    { id: 'cs101', title: '分布式系统', capacity: 30 },
    { id: 'cs102', title: '数据库', capacity: 5 },
    { id: '103', title: '数字编号', capacity: 15 },
    { id: 'cs108', title: '文本容量', capacity: 30 },
  ])
  assert.deepEqual(result.courseRows, [3, 5, 6, 11])

  const errorRows = result.errors.map((error) => error.row)
  assert.deepEqual(errorRows, [7, 8, 9, 10])
  assert.match(result.errors[0]?.message ?? '', /容量「30\.5」/)
  assert.match(result.errors[1]?.message ?? '', /缺少课程标题/)
  assert.match(result.errors[2]?.message ?? '', /表头之外还有内容/)
  assert.match(result.errors[3]?.message ?? '', /容量「true」/)

  // 非数组行按空行处理，空表缺少表头
  assert.ok(parseCourseRows([null as unknown as unknown[]] as unknown as unknown[][]).errors[0]?.message.includes('缺少表头行'))
})

test('readCourseImportFile：CSV 本地读取、编码与大小/类型守卫', async () => {
  const okFile = new File(['课程编号,课程标题,容量\ncs1,分布式,30\n'], 'courses.csv')
  const parsed = await readCourseImportFile(okFile, { existingCourseIds: [] })
  assert.deepEqual(parsed.errors, [])
  assert.deepEqual(parsed.courses, [{ id: 'cs1', title: '分布式', capacity: 30 }])

  // 文件字节以 UTF-8 BOM 开头
  const bomBytes = new Uint8Array([
    0xEF, 0xBB, 0xBF,
    ...new TextEncoder().encode('id,title,capacity\ncs2,T,5\n'),
  ])
  const bomParsed = await readCourseImportFile(new File([bomBytes], 'BOM.CSV'))
  assert.deepEqual(bomParsed.errors, [])
  assert.deepEqual(bomParsed.courses, [{ id: 'cs2', title: 'T', capacity: 5 }])

  await assert.rejects(readCourseImportFile(new File([], 'empty.csv')), /文件为空/)

  // 文件体积守卫
  const oversizeCsv = new File([new Uint8Array(MAX_COURSE_CSV_BYTES + 1)], 'big.csv')
  await assert.rejects(readCourseImportFile(oversizeCsv), /超过 1 MB/)

  // 解析器自身也按 UTF-8 字节数拒绝超限文本（避免中文文本字符数小于字节数时绕过）
  const asciiOver = parseCourseCsv('a'.repeat(MAX_COURSE_CSV_BYTES + 1))
  assert.equal(asciiOver.errors[0]?.row, 0)
  assert.match(asciiOver.errors[0]?.message ?? '', /超过 1 MB/)
  const chineseOverBytesText = '中'.repeat(Math.floor(MAX_COURSE_CSV_BYTES / 3) + 1)
  assert.ok(chineseOverBytesText.length < MAX_COURSE_CSV_BYTES)
  assert.match(parseCourseCsv(chineseOverBytesText).errors[0]?.message ?? '', /超过 1 MB/)

  // 旧版 .xls / 带宏 .xlsm / 其他类型直接拒绝
  await assert.rejects(readCourseImportFile(new File(['x'], 'legacy.xls')), /暂不支持旧版 \.xls/)
  await assert.rejects(readCourseImportFile(new File(['x'], 'macro.XLSM')), /暂不支持 \.xlsm/)
  await assert.rejects(readCourseImportFile(new File(['x'], 'data.txt')), /仅支持 \.csv 或 \.xlsx/)

  // .xlsx 复用 5 MB 上限与安全 ZIP 预检（在解析库加载前拒绝）
  await assert.rejects(readCourseImportFile(new File([], 'empty.xlsx')), /文件为空/)
  await assert.rejects(
    readCourseImportFile(new File([new Uint8Array(MAX_COURSE_XLSX_BYTES + 1)], 'big.xlsx')),
    /超过 5 MB/,
  )
  await assert.rejects(
    readCourseImportFile(new File(['not a zip'], 'broken.xlsx')),
    /有效的 Excel 工作簿|损坏/,
  )
})

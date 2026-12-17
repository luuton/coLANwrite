import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { hashPassword } from '@colanwrite/shared/roomAuth'
import {
  DEFAULT_STUDENT_ID_PATTERN, MAX_STUDENT_ID_HINT_LENGTH, MAX_STUDENT_ID_PATTERN_LENGTH,
  STUDENT_ID_PATTERN_PRESETS, normalizeStudentIdCandidate, normalizeStudentIdHint,
  studentIdRuleErrorText, testStudentIdPattern, validateStudentIdPattern,
} from '@colanwrite/shared/enroll'
import type { EnrollIdentityVerifier } from '../src/enroll.ts'
import { EnrollService, EnrollValidationError } from '../src/enroll.ts'

const OWNER_HASH = await hashPassword('a'.repeat(64))
let seq = 0
function nonce(): string {
  seq += 1
  return `rule_nonce_${seq}_${Math.random().toString(36).slice(2, 8)}`
}

test('学生标识规则基础函数：整串匹配、预设、长度/语法/嵌套量词校验', () => {
  for (const preset of STUDENT_ID_PATTERN_PRESETS) {
    const validated = validateStudentIdPattern(preset.pattern)
    assert.equal(validated.ok, true, `${preset.id} 预设必须有效：${JSON.stringify(validated)}`)
    if (validated.ok) {
      assert.equal(testStudentIdPattern(preset.pattern, preset.example), true, `${preset.id} 示例应匹配`)
    }
  }
  assert.equal(validateStudentIdPattern(DEFAULT_STUDENT_ID_PATTERN).ok, true)
  assert.equal(testStudentIdPattern('^\\d{6,10}$', '2026001'), true)
  assert.equal(testStudentIdPattern('^\\d{6,10}$', ' 2026001 '), true, '候选值会先去首尾空白')
  assert.equal(testStudentIdPattern('^\\d{6,10}$', '2026001x'), false, '必须整串匹配')
  assert.equal(testStudentIdPattern('\\d{4}', '12345'), false, '未加锚点也按整串匹配')
  assert.equal(testStudentIdPattern('^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\\.[A-Za-z]{2,}$', 'a@b.com'), true)
  assert.equal(testStudentIdPattern('^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\\.[A-Za-z]{2,}$', 'a@b'), false)

  assert.equal(validateStudentIdPattern('').ok, false)
  assert.equal(validateStudentIdPattern('   ').ok, false)
  assert.equal(validateStudentIdPattern('(').ok, false)
  assert.equal(validateStudentIdPattern('[').ok, false)
  assert.equal(validateStudentIdPattern('a'.repeat(MAX_STUDENT_ID_PATTERN_LENGTH + 1)).ok, false)
  assert.equal(validateStudentIdPattern('a\nb').ok, false)
  assert.equal(validateStudentIdPattern('(a+)+').ok, false, '嵌套量词应拒绝')
  assert.equal(validateStudentIdPattern('(?:a+)+').ok, false, '非捕获分组嵌套量词也应拒绝')
  assert.equal(validateStudentIdPattern('(\\w*)*').ok, false)
  assert.equal(validateStudentIdPattern('(a|aa)+').ok, false, '分支重复匹配应保守拒绝')
  assert.equal(validateStudentIdPattern('(a?)*').ok, false, '可选量词嵌套应拒绝')
  assert.equal(validateStudentIdPattern('((a|ab))*').ok, false, '嵌套分组内分支应向上传播并拒绝')
  assert.equal(validateStudentIdPattern('(a{1,20})+').ok, false, '有界量词嵌套也应拒绝')
  assert.equal(validateStudentIdPattern('(a)\\1').ok, false, '反向引用应拒绝')
  assert.equal(validateStudentIdPattern('(?<x>a)\\k<x>').ok, false, '命名反向引用应拒绝')
  assert.equal(validateStudentIdPattern('(?<=a)b').ok, false, '后行断言应拒绝')
  assert.equal(validateStudentIdPattern('(?<!a)b').ok, false, '负向后行断言应拒绝')
  assert.equal(validateStudentIdPattern('\\p{L}+').ok, false, 'Unicode 属性转义应拒绝')
  assert.equal(validateStudentIdPattern('\\P{L}+').ok, false, 'Unicode 属性否定转义应拒绝')
  assert.equal(validateStudentIdPattern('a{100000}').ok, false, '过大重复次数应拒绝')
  assert.equal(validateStudentIdPattern('a{0,257}').ok, false, '有界量词上限应拒绝')
  assert.equal(validateStudentIdPattern('a{5,2}').ok, false, '最小值大于最大值应拒绝')
  assert.equal(validateStudentIdPattern('a{1,2}{3,4}').ok, false, '连续量词应拒绝')
  assert.equal(validateStudentIdPattern('a**').ok, false, '连续量词应拒绝')
  const backref = validateStudentIdPattern('(a)\\1')
  if (!backref.ok) assert.match(backref.error, /反向引用/)
  const lookbehind = validateStudentIdPattern('(?<=a)b')
  if (!lookbehind.ok) assert.match(lookbehind.error, /后行断言/)
  const unicodeProp = validateStudentIdPattern('\\p{L}+')
  if (!unicodeProp.ok) assert.match(unicodeProp.error, /Unicode/)
  const hugeRepeat = validateStudentIdPattern('a{100000}')
  if (!hugeRepeat.ok) assert.match(hugeRepeat.error, /量词/)
  const nested = validateStudentIdPattern('(a+)+')
  if (!nested.ok) assert.match(nested.error, /嵌套量词/)
  assert.equal(validateStudentIdPattern('^(?:ab)+$').ok, true, '普通非捕获分组 + 重复不使用量词嵌套，允许')
  assert.equal(validateStudentIdPattern('^\\d{6,10}$').ok, true)
  assert.equal(validateStudentIdPattern('^(?:ab|cd)$').ok, true, '未重复的分支分组允许')
  assert.equal(validateStudentIdPattern('^a|b$').ok, true, '顶层分支允许')
  assert.equal(validateStudentIdPattern('a{1,20}').ok, true, '范围内有界量词允许')
  assert.equal(validateStudentIdPattern('a{0,256}').ok, true, '上限边界允许')
  assert.equal(validateStudentIdPattern('a+?').ok, true, '惰性量词允许')
  assert.equal(validateStudentIdPattern('^[A-Za-z][\\w.-]{0,63}$').ok, true, '转义与字符类组合允许')

  assert.equal(normalizeStudentIdCandidate('  '), null)
  assert.equal(normalizeStudentIdCandidate('x'.repeat(65)), null)
  assert.equal(normalizeStudentIdCandidate('x'.repeat(64))?.length, 64)
  assert.equal(normalizeStudentIdCandidate('a\u0000b'), null)
  assert.equal(normalizeStudentIdHint(undefined), '')
  assert.equal(normalizeStudentIdHint('  请输入 10 位学号  '), '请输入 10 位学号')
  assert.equal(normalizeStudentIdHint('x'.repeat(MAX_STUDENT_ID_HINT_LENGTH + 1)), null)
  assert.match(studentIdRuleErrorText('请输入 10 位数字学号'), /请输入 10 位数字学号/)
  assert.match(studentIdRuleErrorText(''), /学号格式不正确/)
})

test('选课规则：默认回退、校验/保存/广播、识别与选课按系统规则生效，旧名单仍可退课', async (t) => {
  const service = new EnrollService({ now: () => 1_700_000_000_000 })
  const sys = service.createSystem({ title: '正则规则测试', courses: [
    { id: 'c1', title: '课一', capacity: 5 },
    { id: 'c2', title: '课二', capacity: 5 },
  ] }, OWNER_HASH)
  assert.equal(sys.studentIdPattern, DEFAULT_STUDENT_ID_PATTERN)
  assert.equal(sys.studentIdHint, '')
  await service.startSystem(sys.id)
  const versionBefore = service.publicSnapshot(sys.id)!.version

  for (const bad of [
    {}, { pattern: '' }, { pattern: '(' }, { pattern: '(a+)+' }, { pattern: 123 },
    { pattern: 'a'.repeat(MAX_STUDENT_ID_PATTERN_LENGTH + 1) },
    { pattern: '^\\d+$', hint: 'x'.repeat(MAX_STUDENT_ID_HINT_LENGTH + 1) },
    { pattern: '^\\d+$', hint: 123 },
  ]) {
    await assert.rejects(() => service.setStudentIdRule(sys.id, bad), EnrollValidationError, JSON.stringify(bad))
  }
  assert.equal(service.publicSnapshot(sys.id)!.version, versionBefore, '非法规则不应改动状态')

  const events: string[] = []
  const unsub = service.subscribe((systemId) => events.push(systemId))
  t.after(unsub)

  const digits = await service.setStudentIdRule(sys.id, { pattern: '^\\d{6,10}$', hint: '请输入 6-10 位数字学号' })
  assert.equal(digits.studentIdPattern, '^\\d{6,10}$')
  assert.equal(digits.studentIdHint, '请输入 6-10 位数字学号')
  assert.equal(events.length, 1)
  assert.equal(service.publicSnapshot(sys.id)!.version, versionBefore + 1)
  // 相同内容幂等，不重复广播
  await service.setStudentIdRule(sys.id, { pattern: '^\\d{6,10}$', hint: '请输入 6-10 位数字学号' })
  assert.equal(events.length, 1)
  // 只改 pattern 不传 hint 时保留已有提示
  const changed = await service.setStudentIdRule(sys.id, { pattern: '^\\d{6,12}$' })
  assert.equal(changed.studentIdPattern, '^\\d{6,12}$')
  assert.equal(changed.studentIdHint, '请输入 6-10 位数字学号')
  assert.equal(events.length, 2)
  await service.setStudentIdRule(sys.id, { pattern: '^\\d{6,10}$', hint: '请输入 6-10 位数字学号' })
  assert.equal(events.length, 3)

  const oldId = await service.identify(sys.id, { studentId: 'S001' })
  assert.equal(oldId.ok, false)
  if (!oldId.ok) {
    assert.equal(oldId.reason, 'INVALID')
    assert.match(oldId.error, /请输入 6-10 位数字学号/)
  }
  const matched = await service.identify(sys.id, { studentId: ' 2026001 ', displayName: '张三' })
  assert.equal(matched.ok, true)
  if (!matched.ok) throw new Error('identify failed')
  assert.equal(matched.identity.studentId, '2026001')
  const state = service.publicSnapshot(sys.id, matched.identity)!
  assert.equal(state.system.studentIdPattern, '^\\d{6,10}$')
  assert.equal(state.system.studentIdHint, '请输入 6-10 位数字学号')
  assert.equal(state.viewer?.studentId, '2026001')

  const enrolled = await service.enroll(sys.id, { courseId: 'c1', studentId: '2026001', nonce: nonce() })
  assert.equal(enrolled.ok, true)
  const notMatching = await service.enroll(sys.id, { courseId: 'c2', studentId: 'S001', nonce: nonce() })
  assert.equal(notMatching.ok, false)
  assert.equal(notMatching.reason, 'INVALID')

  // 改规则后：已选学生仍可退课，但不能用旧学号选新课；新规则学生可正常选课
  await service.setStudentIdRule(sys.id, { pattern: '^[A-Z]{3}\\d{3}$', hint: '请输入 3 位大写字母 + 3 位数字' })
  const oldDrop = await service.drop(sys.id, { courseId: 'c1', studentId: '2026001', nonce: nonce() })
  assert.equal(oldDrop.ok, true, '规则变更不应把已选学生困在名单里')
  const oldEnrollAgain = await service.enroll(sys.id, { courseId: 'c1', studentId: '2026001', nonce: nonce() })
  assert.equal(oldEnrollAgain.ok, false)
  assert.equal(oldEnrollAgain.reason, 'INVALID')
  const newId = await service.identify(sys.id, { studentId: 'ABC123' })
  assert.equal(newId.ok, true)
  if (!newId.ok) throw new Error('identify failed')
  const newEnroll = await service.enroll(sys.id, { courseId: 'c1', studentId: 'ABC123', nonce: nonce() })
  assert.equal(newEnroll.ok, true)
  assert.deepEqual(service.adminSnapshot(sys.id)!.courses[0]!.roster, ['ABC123'])
  service.close()
})

test('选课规则持久化与旧数据兼容：重启后规则保留；v2 缺失字段回退默认规则', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'colanwrite-enroll-rule-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'enroll.json')
  const fixedNow = 1_700_000_000_000
  const first = new EnrollService({ file, now: () => fixedNow })
  const sys = first.createSystem({ title: '持久化规则', courses: [{ id: 'c1', title: '课', capacity: 2 }] }, OWNER_HASH)
  await first.setStudentIdRule(sys.id, { pattern: '^\\d{8}$', hint: '8 位数字学号' })
  await first.startSystem(sys.id)
  const enrolled = await first.enroll(sys.id, { courseId: 'c1', studentId: '20260001', nonce: nonce() })
  assert.equal(enrolled.ok, true)
  first.close()

  const saved = JSON.parse(readFileSync(file, 'utf8')) as {
    version: number
    systems: Array<{ studentIdPattern: string; studentIdHint: string; courses: Array<{ roster: string[] }> }>
  }
  assert.equal(saved.version, 2)
  assert.equal(saved.systems[0]!.studentIdPattern, '^\\d{8}$')
  assert.equal(saved.systems[0]!.studentIdHint, '8 位数字学号')
  assert.deepEqual(saved.systems[0]!.courses[0]!.roster, ['20260001'])

  const second = new EnrollService({ file, now: () => fixedNow })
  const loaded = second.getSystem(sys.id)!
  assert.equal(loaded.studentIdPattern, '^\\d{8}$')
  assert.equal(loaded.studentIdHint, '8 位数字学号')
  assert.equal(loaded.phase, 'open')
  assert.equal((await second.identify(sys.id, { studentId: '12345678' })).ok, true)
  assert.equal((await second.identify(sys.id, { studentId: 'S001' })).ok, false)
  assert.equal(second.adminSnapshot(sys.id)!.courses[0]!.roster[0], '20260001')
  second.close()

  // 旧版 v2：省略 studentIdPattern/studentIdHint 也能加载（默认规则 + 空提示）
  const legacyFile = join(dir, 'legacy.json')
  writeFileSync(legacyFile, JSON.stringify({
    version: 2,
    systems: [{
      id: 'ABCDEF',
      title: '旧规则记录',
      ownerHash: OWNER_HASH,
      createdAt: fixedNow,
      updatedAt: fixedNow,
      stateVersion: 0,
      phase: 'open',
      startAt: null,
      startedAt: fixedNow,
      closedAt: null,
      courses: [],
    }],
    nonces: [],
  }), 'utf8')
  const legacy = new EnrollService({ file: legacyFile, now: () => fixedNow })
  assert.equal(legacy.adminList().length, 1)
  const legacySystem = legacy.getSystem('ABCDEF')!
  assert.equal(legacySystem.studentIdPattern, DEFAULT_STUDENT_ID_PATTERN)
  assert.equal(legacySystem.studentIdHint, '')
  assert.equal((await legacy.identify('ABCDEF', { studentId: 'S001' })).ok, true)
  legacy.close()
})

test('自定义 verifier 返回的学生标识也必须符合系统规则', async () => {
  const verifier: EnrollIdentityVerifier = {
    name: 'campus-sso',
    provisional: false,
    async verify() {
      return { ok: true, studentId: '2026001', provider: 'campus-sso', provisional: false }
    },
  }
  const service = new EnrollService({ identityVerifier: verifier })
  const sys = service.createSystem({ title: '外部认证规则' }, OWNER_HASH)
  await service.setStudentIdRule(sys.id, { pattern: '^[A-Z]{4}$', hint: '4 位大写字母' })
  // 输入先按规则校验；通过后 verifier 返回 2026001 不符合规则，拒绝签发身份
  const result = await service.identify(sys.id, { studentId: 'ABCD' })
  assert.equal(result.ok, false)
  if (result.ok) throw new Error('should reject')
  assert.equal(result.reason, 'INVALID')
  assert.match(result.error, /校验规则/)
  service.close()
})

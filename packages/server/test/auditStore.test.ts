import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  AuditStore,
  deriveAuditKind,
  hideAuditFields,
  parseAuditQueryParams,
  sanitizeAuditFields,
} from '../src/audit-store.ts'
import {
  Logger,
  subscribeAuditLog,
  type AuditLogEvent,
} from '../src/logger.ts'

function tempDir(t: { after: (fn: () => void) => void }, prefix = 'colanwrite-audit-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  t.after(() => { rmSync(dir, { recursive: true, force: true }) })
  return dir
}

function readJsonLines(file: string): any[] {
  return readFileSync(file, 'utf8')
    .split(/\r?\n/)
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line))
}

test('sanitizeAuditFields 与 deriveAuditKind：下游再次脱敏并推导分类', () => {
  const fields = sanitizeAuditFields({
    room: 'ABC234',
    hasPassword: true,
    password: 'plain',
    ownerToken: 'owner-secret',
    studentId: '20260001',
    roster: ['20260002'],
    nested: { token: 'nested-secret', studentId: '20260003', keep: 'ok' },
    long: 'x'.repeat(900),
  })
  assert.equal(fields['room'], 'ABC234')
  assert.equal(fields['hasPassword'], true)
  assert.equal(fields['password'], '[redacted]')
  assert.equal(fields['ownerToken'], '[redacted]')
  assert.equal(fields['studentId'], '[redacted]')
  assert.equal(fields['roster'], '[redacted]')
  assert.deepEqual(fields['nested'], { token: '[redacted]', studentId: '[redacted]', keep: 'ok' })
  assert.equal(String(fields['long']).length, 501)

  assert.equal(deriveAuditKind('room-created', { room: 'ABC234' }), 'room')
  assert.equal(deriveAuditKind('collect-response', { form: 'FRM234' }), 'collect')
  assert.equal(deriveAuditKind('enroll-system-created', { system: 'ENR234' }), 'enroll')
  assert.equal(deriveAuditKind('owner-auth-failed', { kind: 'enroll', id: 'ENR234' }), 'enroll')
  assert.equal(deriveAuditKind('admin-auth-failed', { ip: '127.0.0.1' }), 'system')

  const hidden = hideAuditFields([
    { seq: 1, ts: '2026-01-01T00:00:00.000Z', level: 'info', event: 'enroll-system-created', kind: 'enroll', fields: { system: 'ENR234', ip: '127.0.0.1', actor: 'owner' } },
  ], ['ip'])
  assert.deepEqual(hidden[0]!.fields, { system: 'ENR234', actor: 'owner' })
})

test('parseAuditQueryParams：校验参数、limit 上限与别名', () => {
  const defaults = parseAuditQueryParams(new URLSearchParams(''))
  assert.equal(defaults.ok, true)
  if (defaults.ok) assert.equal(defaults.query.limit, 100)

  const clamped = parseAuditQueryParams(new URLSearchParams('limit=9999&kind=ENROLL&level=WARN&system=enr-234&event=enroll-system-started'))
  assert.equal(clamped.ok, true)
  if (clamped.ok) {
    assert.equal(clamped.query.limit, 200)
    assert.equal(clamped.query.kind, 'enroll')
    assert.equal(clamped.query.level, 'warn')
    assert.equal(clamped.query.system, 'ENR234')
    assert.equal(clamped.query.event, 'enroll-system-started')
  }
  const cursor = parseAuditQueryParams(new URLSearchParams('cursor=42'))
  assert.equal(cursor.ok, true)
  if (cursor.ok) assert.equal(cursor.query.beforeSeq, 42)

  for (const raw of [
    'limit=abc',
    'limit=0',
    'beforeSeq=abc',
    'beforeSeq=0',
    'cursor=-1',
    'kind=other',
    'level=debug',
    'event=bad event',
    'system=??',
    'form=12',
    'room=not-a-code',
  ]) {
    assert.equal(parseAuditQueryParams(new URLSearchParams(raw)).ok, false, raw)
  }
})

test('记录/重启恢复/过滤分页：seq 单调、文件 NDJSON、重启后继续递增', (t) => {
  const dir = tempDir(t)
  const file = join(dir, 'audit.jsonl')
  const baseTs = Date.parse('2026-03-01T00:00:00.000Z')
  const ts = (offset: number): string => new Date(baseTs + offset * 1000).toISOString()

  const first = new AuditStore({ file })
  const records: Array<{ level: 'info' | 'warn'; event: string; fields: Record<string, unknown> }> = [
    { level: 'info', event: 'room-created', fields: { room: 'ROOM23', kind: 'doc', ip: '127.0.0.1', hasPassword: true } },
    { level: 'info', event: 'collect-form-created', fields: { form: 'FORM23', columns: 3, ip: '127.0.0.1' } },
    { level: 'info', event: 'enroll-system-created', fields: { system: 'ENR234', ip: '127.0.0.1' } },
    { level: 'info', event: 'enroll-system-started', fields: { system: 'ENR234', actor: 'owner', ip: '127.0.0.1' } },
    { level: 'info', event: 'enroll-course-added', fields: { system: 'ENR235', course: 'cs101', ip: '127.0.0.1' } },
    { level: 'warn', event: 'enroll-identify-failed', fields: { system: 'ENR234', reason: 'INVALID', ip: '127.0.0.1' } },
    { level: 'warn', event: 'owner-auth-failed', fields: { kind: 'enroll', id: 'ENR234', ip: '127.0.0.1' } },
    { level: 'warn', event: 'admin-auth-failed', fields: { ip: '127.0.0.1' } },
  ]
  records.forEach((item, index) => {
    const entry = first.record({ ts: ts(index), level: item.level, scope: 'app.audit', event: item.event, fields: item.fields })
    assert.equal(entry?.seq, index + 1)
  })
  assert.equal(first.size(), 8)
  assert.equal(readJsonLines(file).length, 8)

  const systemPage = first.query({ system: 'ENR234' })
  assert.deepEqual(systemPage.entries.map((entry) => entry.event), [
    'enroll-identify-failed', 'enroll-system-started', 'enroll-system-created',
  ])
  assert.equal(systemPage.total, 3)
  assert.equal(systemPage.nextBeforeSeq, null)
  // owner-auth-failed 没有 system 字段，不得混入系统过滤结果
  assert.equal(systemPage.entries.some((entry) => entry.event === 'owner-auth-failed'), false)

  assert.deepEqual(first.query({ room: 'ROOM23' }).entries.map((e) => e.event), ['room-created'])
  assert.deepEqual(first.query({ form: 'FORM23' }).entries.map((e) => e.event), ['collect-form-created'])
  assert.deepEqual(first.query({ kind: 'room' }).entries.map((e) => e.event), ['room-created'])
  assert.deepEqual(first.query({ kind: 'system' }).entries.map((e) => e.event), ['admin-auth-failed'])
  assert.deepEqual(first.query({ level: 'warn' }).entries.map((e) => e.seq), [8, 7, 6])
  assert.deepEqual(first.query({ event: 'enroll-course-added' }).entries.map((e) => e.seq), [5])

  const page1 = first.query({ system: 'ENR234', limit: 2 })
  assert.deepEqual(page1.entries.map((e) => e.seq), [6, 4])
  assert.equal(page1.nextBeforeSeq, 4)
  assert.equal(page1.total, 3)
  const page2 = first.query({ system: 'ENR234', beforeSeq: page1.nextBeforeSeq!, limit: 2 })
  assert.deepEqual(page2.entries.map((e) => e.seq), [3])
  assert.equal(page2.nextBeforeSeq, null)
  assert.equal(page2.total, 3)
  const viaCursor = first.query({ system: 'ENR234', cursor: 4, limit: 2 })
  assert.deepEqual(viaCursor.entries.map((e) => e.seq), [3])

  first.close()
  const second = new AuditStore({ file })
  assert.equal(second.size(), 8)
  assert.deepEqual(second.query({ system: 'ENR234' }).entries.map((e) => e.seq), [6, 4, 3])
  const next = second.record({
    ts: ts(9), level: 'info', scope: 'app.audit', event: 'enroll-exported',
    fields: { system: 'ENR234', actor: 'owner', format: 'csv', bytes: 123, ip: '127.0.0.1' },
  })
  assert.equal(next?.seq, 9)
  assert.equal(readJsonLines(file).length, 9)
  assert.equal(readJsonLines(file).at(-1).seq, 9)
  second.close()
})

test('普通日志只输出 error 时，审计仍收到脱敏的 info 和 warn 事件', () => {
  const lines: string[] = []
  const log = new Logger({ level: 'error', write: line => lines.push(line) })
  const seen: AuditLogEvent[] = []
  const off = subscribeAuditLog(event => seen.push(event))
  try {
    const audit = log.child('audit')
    audit.info('collect-response', { token: 'private' })
    audit.warn('enroll-identify-failed')
    audit.debug('debug-event')
    log.child('api').info('ordinary')
    log.error('visible')
    assert.deepEqual(seen.map(item => item.event), ['collect-response', 'enroll-identify-failed'])
    assert.equal(seen[0]!.fields['token'], '[redacted]')
    assert.equal(lines.length, 1)
    assert.match(lines[0]!, /visible/)
  } finally { off() }
})

test('attach 捕获 app.audit 事件但不捕获其他 scope/debug，且订阅异常不影响日志', () => {
  const dir = tempDirSafe()
  try {
    const store = new AuditStore({ file: join(dir, 'audit.jsonl') })
    const detach = store.attach()
    const output: string[] = []
    const custom = new Logger({
      level: 'debug',
      now: () => new Date('2026-04-01T00:00:00.000Z'),
      write: (line) => { output.push(line) },
    })
    try {
      custom.child('audit').info('room-created', {
        room: 'ROOM23', hasPassword: true, password: 'secret', studentId: '20260001',
      })
      custom.child('audit').warn('enroll-identify-failed', { system: 'ENR234', ip: '127.0.0.1' })
      custom.child('audit').debug('room-debug-event', { room: 'ROOM23' })
      custom.child('api').info('not-audit-event', { room: 'ROOM23' })
      custom.child('audit-store').warn('audit-persist-failed', { error: 'disk' })
      custom.child('audit').error('audit-test-error', {})
    } finally {
      detach()
    }
    assert.equal(store.size(), 3)
    assert.deepEqual(store.query().entries.map((e) => e.event), [
      'audit-test-error', 'enroll-identify-failed', 'room-created',
    ])
    const created = store.query({ event: 'room-created' }).entries[0]!
    assert.equal(created.fields['hasPassword'], true)
    assert.equal(created.fields['password'], '[redacted]')
    assert.equal(created.fields['studentId'], '[redacted]')
    assert.equal(output.some((line) => line.includes('room-created')), true)

    // 取消订阅后不再记录
    custom.child('audit').info('after-detach', {})
    assert.equal(store.size(), 3)

    const seen: AuditLogEvent[] = []
    const off = subscribeAuditLog((event) => { seen.push(event) })
    const offThrow = subscribeAuditLog(() => { throw new Error('listener boom') })
    try {
      const before = output.length
      custom.child('audit').warn('listener-isolation', { token: 'secret' })
      assert.equal(output.length, before + 1)
      assert.equal(seen.length, 1)
      assert.equal(seen[0]!.scope, 'app.audit')
      assert.equal(seen[0]!.level, 'warn')
      assert.equal(seen[0]!.fields['token'], '[redacted]')
    } finally {
      off()
      offThrow()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

function tempDirSafe(): string {
  return mkdtempSync(join(tmpdir(), 'colanwrite-audit-'))
}

test('坏行与不完整尾部容忍：启动不失败、保留有效记录、追加后可恢复', (t) => {
  const dir = tempDir(t)
  const file = join(dir, 'audit.jsonl')
  const valid1 = JSON.stringify({
    seq: 1, ts: '2026-01-01T00:00:00.000Z', level: 'info', event: 'room-created', kind: 'room',
    fields: { room: 'ROOM23' },
  })
  const invalidSeq = JSON.stringify({
    seq: 0, ts: '2026-01-01T00:00:00.000Z', level: 'info', event: 'room-created', kind: 'room', fields: {},
  })
  const valid2 = JSON.stringify({
    seq: 2, ts: '2026-01-01T00:00:01.000Z', level: 'warn', event: 'enroll-identify-failed', kind: 'enroll',
    fields: { system: 'ENR234', reason: 'INVALID' },
  })
  const incompleteTail = '{"seq":3,"ts":"2026-01-01T00:00:02.000Z","level":"info","event":"enroll-system-started"'
  writeFileSync(file, [valid1, '{broken json', invalidSeq, valid2, incompleteTail].join('\n'), 'utf8')

  const store = new AuditStore({ file })
  assert.equal(store.size(), 2)
  assert.deepEqual(store.query().entries.map((e) => e.seq), [2, 1])
  const next = store.record({
    ts: '2026-01-01T00:00:03.000Z', level: 'info', scope: 'app.audit',
    event: 'enroll-system-started', fields: { system: 'ENR234' },
  })
  assert.equal(next?.seq, 3)
  assert.equal(store.size(), 3)
  store.close()

  const reloaded = new AuditStore({ file })
  assert.equal(reloaded.size(), 3)
  assert.deepEqual(reloaded.query().entries.map((e) => e.seq), [3, 2, 1])
  assert.equal(readJsonLines(file).length, 3)
  reloaded.close()
})

test('条数上限、追加阈值压实与文件大小阈值压实', (t) => {
  const dir = tempDir(t)
  const file = join(dir, 'audit.jsonl')
  const store = new AuditStore({
    file,
    maxEntries: 5,
    compactAfterEntries: 7,
    maxFileBytes: 10_000_000,
  })
  for (let index = 1; index <= 12; index++) {
    store.record({
      ts: new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString(),
      level: 'info',
      scope: 'app.audit',
      event: 'room-created',
      fields: { room: `ROOM${String(index).padStart(2, '0')}`, ip: '127.0.0.1' },
    })
  }
  assert.equal(store.size(), 5)
  assert.deepEqual(store.query().entries.map((e) => e.seq), [12, 11, 10, 9, 8])
  const linesBefore = readJsonLines(file)
  assert.equal(linesBefore.at(-1).seq, 12)
  assert.equal(linesBefore.some((line) => line.seq === 1), false)
  assert.ok(linesBefore.length <= 7, `压实后文件行数应受控，实际 ${linesBefore.length}`)

  assert.equal(store.compact(), true)
  const compacted = readJsonLines(file)
  assert.deepEqual(compacted.map((line) => line.seq), [8, 9, 10, 11, 12])
  store.close()

  const file2 = join(dir, 'audit-small.jsonl')
  const small = new AuditStore({
    file: file2,
    maxEntries: 5,
    compactAfterEntries: 10_000,
    maxFileBytes: 200,
  })
  for (let index = 1; index <= 8; index++) {
    small.record({
      ts: new Date(Date.UTC(2026, 0, 2, 0, 0, index)).toISOString(),
      level: 'info',
      scope: 'app.audit',
      event: 'enroll-identify-failed',
      fields: { system: 'ENR234', reason: 'X'.repeat(80), ip: '127.0.0.1' },
    })
  }
  assert.equal(small.size(), 5)
  const smallFile = readJsonLines(file2)
  assert.equal(smallFile.at(-1).seq, 8)
  assert.deepEqual(smallFile.map((line) => line.seq), [4, 5, 6, 7, 8])
  small.close()
})

test('auditFile 为 null 时仅保留内存，不写文件', (t) => {
  const dir = tempDir(t)
  const store = new AuditStore({ file: null, maxEntries: 10 })
  for (let index = 1; index <= 3; index++) {
    assert.notEqual(store.record({
      ts: new Date(Date.UTC(2026, 0, 3, 0, 0, index)).toISOString(),
      level: 'info',
      scope: 'app.audit',
      event: 'room-created',
      fields: { room: 'ROOM23' },
    }), null)
  }
  assert.equal(store.size(), 3)
  assert.equal(store.query().entries.length, 3)
  assert.equal(store.compact(), true)
  assert.deepEqual(readdirSync(dir), [])
  store.close()
  assert.equal(store.query().entries.length, 3)
})

test('持久化写入/压实失败仅降级，不影响内存查询与调用方', (t) => {
  const dir = tempDir(t)
  const blocker = join(dir, 'not-a-directory')
  writeFileSync(blocker, 'occupied', 'utf8')
  const file = join(blocker, 'audit.jsonl')
  const store = new AuditStore({ file, maxEntries: 5 })
  const entry = store.record({
    ts: '2026-01-01T00:00:00.000Z',
    level: 'info',
    scope: 'app.audit',
    event: 'enroll-system-created',
    fields: { system: 'ENR234', ip: '127.0.0.1' },
  })
  assert.equal(entry?.seq, 1)
  assert.equal(store.size(), 1)
  assert.deepEqual(store.query({ system: 'ENR234' }).entries.map((e) => e.event), ['enroll-system-created'])
  assert.equal(store.compact(), false)
  assert.notEqual(store.record({
    ts: '2026-01-01T00:00:01.000Z',
    level: 'warn',
    scope: 'app.audit',
    event: 'enroll-identify-failed',
    fields: { system: 'ENR234', reason: 'INVALID' },
  }), null)
  assert.equal(store.size(), 2)
  store.close()
})

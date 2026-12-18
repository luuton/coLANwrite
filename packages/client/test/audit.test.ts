import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  AuditApiError,
  fetchAdminAudit,
  fetchEnrollAudit,
  type AuditEntry,
} from '../src/api/audit.ts'
import {
  filterAuditEntries,
  formatAuditFieldsSummary,
  formatAuditTime,
} from '../src/ui/audit.ts'

function makeEntry(overrides: Partial<AuditEntry> = {}): AuditEntry {
  return {
    seq: 1,
    ts: '2026-05-01T08:00:00.000Z',
    level: 'info',
    event: 'room-created',
    kind: 'room',
    fields: { room: 'ROOM23', actor: 'owner' },
    ...overrides,
  }
}

test('filterAuditEntries：按分类、事件关键字、短码、级别与中英文标签筛选', () => {
  const entries: AuditEntry[] = [
    makeEntry({ seq: 3, event: 'room-created', kind: 'room', fields: { room: 'ROOM23' } }),
    makeEntry({ seq: 2, event: 'enroll-system-started', kind: 'enroll', fields: { system: 'ENR234', actor: 'owner' } }),
    makeEntry({ seq: 1, event: 'collect-response', kind: 'collect', level: 'warn', fields: { form: 'FORM23', reason: 'INVALID' } }),
  ]

  assert.equal(filterAuditEntries(entries).length, 3)
  assert.equal(filterAuditEntries(entries, { kind: 'all' }).length, 3)
  assert.deepEqual(filterAuditEntries(entries, { kind: 'room' }).map((e) => e.seq), [3])
  assert.deepEqual(filterAuditEntries(entries, { kind: 'enroll' }).map((e) => e.seq), [2])

  assert.deepEqual(filterAuditEntries(entries, { query: 'STARTED' }).map((e) => e.seq), [2])
  assert.deepEqual(filterAuditEntries(entries, { query: 'enr234' }).map((e) => e.seq), [2])
  assert.deepEqual(filterAuditEntries(entries, { query: 'form23' }).map((e) => e.seq), [1])
  assert.deepEqual(filterAuditEntries(entries, { query: 'warn' }).map((e) => e.seq), [1])
  assert.deepEqual(filterAuditEntries(entries, { query: '选课' }).map((e) => e.seq), [2])
  assert.deepEqual(filterAuditEntries(entries, { query: 'inval' }).map((e) => e.seq), [1])
  assert.deepEqual(filterAuditEntries(entries, { kind: 'enroll', query: 'room' }), [])
  assert.deepEqual(filterAuditEntries(entries, { query: '   ' }).length, 3)

  // 脱敏值不参与关键字命中，避免通过搜索确认敏感字段内容
  const masked = makeEntry({
    seq: 4,
    fields: { token: 'secret-value', studentId: '20260001' },
  })
  assert.deepEqual(filterAuditEntries([masked], { query: 'secret-value' }), [])
  assert.deepEqual(filterAuditEntries([masked], { query: '20260001' }), [])
})

test('formatAuditFieldsSummary：展示关键字段并防御性隐藏敏感键、截断长文本', () => {
  const summary = formatAuditFieldsSummary(makeEntry({
    fields: {
      system: 'ENR234',
      actor: 'owner',
      hasPassword: true,
      ownerToken: 'raw-token',
      studentId: '20260001',
      roster: ['20260002'],
      nested: { token: 'inner', keep: 'ok' },
      long: 'x'.repeat(300),
    },
  }))
  assert.ok(summary.includes('system=ENR234'))
  assert.ok(summary.includes('actor=owner'))
  assert.ok(summary.includes('hasPassword=true'))
  assert.ok(summary.includes('ownerToken=[redacted]'))
  assert.ok(summary.includes('studentId=[redacted]'))
  assert.ok(summary.includes('roster=[redacted]'))
  assert.ok(summary.includes('nested={"token":"[redacted]","keep":"ok"}'))
  assert.equal(summary.includes('raw-token'), false)
  assert.equal(summary.includes('20260001'), false)
  assert.equal(summary.includes('inner'), false)
  assert.ok(summary.includes('…'))
  assert.equal(formatAuditFieldsSummary(makeEntry({ fields: {} })), '—')
})

test('formatAuditTime：格式化本地时间并容忍异常值', () => {
  const formatted = formatAuditTime('2026-05-01T08:00:00.000Z')
  assert.match(formatted, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/)
  assert.equal(formatAuditTime('not-a-timestamp'), 'not-a-timestamp')
  assert.equal(formatAuditTime(''), '—')
})

test('fetchAdminAudit / fetchEnrollAudit：请求路径、鉴权头、分页参数与错误状态', async (t) => {
  const mocked = t.mock.method(globalThis, 'fetch')
  const sample = makeEntry({ seq: 9, event: 'enroll-system-started', kind: 'enroll', fields: { system: 'ENR234' } })

  mocked.mock.mockImplementationOnce(async () => Response.json({
    entries: [sample],
    nextBeforeSeq: 9,
    total: 12,
  }))
  const adminResult = await fetchAdminAudit('admin-token', {
    kind: 'enroll',
    system: 'ENR234',
    event: 'enroll-system-started',
    level: 'info',
    limit: 200,
    beforeSeq: 15,
  })
  assert.deepEqual(adminResult.entries.map((entry) => entry.seq), [9])
  assert.equal(adminResult.nextBeforeSeq, 9)
  assert.equal(adminResult.total, 12)
  const [adminUrl, adminInit] = mocked.mock.calls[0]!.arguments
  const parsedAdmin = new URL(String(adminUrl), 'http://localhost')
  assert.equal(parsedAdmin.pathname, '/api/admin/audit')
  assert.equal(parsedAdmin.searchParams.get('kind'), 'enroll')
  assert.equal(parsedAdmin.searchParams.get('system'), 'ENR234')
  assert.equal(parsedAdmin.searchParams.get('event'), 'enroll-system-started')
  assert.equal(parsedAdmin.searchParams.get('level'), 'info')
  assert.equal(parsedAdmin.searchParams.get('limit'), '200')
  assert.equal(parsedAdmin.searchParams.get('beforeSeq'), '15')
  assert.equal(new Headers(adminInit?.headers).get('authorization'), 'Bearer admin-token')
  assert.equal(adminInit?.cache, 'no-store')

  mocked.mock.mockImplementationOnce(async () => Response.json({
    entries: [], nextBeforeSeq: null, total: 0,
  }))
  await fetchEnrollAudit('ENR234', 'owner-token')
  const [ownerUrl, ownerInit] = mocked.mock.calls[1]!.arguments
  const parsedOwner = new URL(String(ownerUrl), 'http://localhost')
  assert.equal(parsedOwner.pathname, '/api/enroll/systems/ENR234/audit')
  assert.equal(parsedOwner.search, '')
  assert.equal(new Headers(ownerInit?.headers).get('authorization'), 'Bearer owner-token')
  assert.equal(ownerInit?.cache, 'no-store')

  mocked.mock.mockImplementationOnce(async () => Response.json({ error: '管理权限无效' }, { status: 403 }))
  await assert.rejects(
    () => fetchAdminAudit('bad-token'),
    (error: unknown) => {
      assert.ok(error instanceof AuditApiError)
      assert.equal(error.status, 403)
      assert.equal(error.message, '管理权限无效')
      return true
    },
  )

  mocked.mock.mockImplementationOnce(async () => Response.json({ entries: 'broken' }))
  await assert.rejects(() => fetchAdminAudit('token'), (error: unknown) => {
    assert.ok(error instanceof AuditApiError)
    assert.equal(error.status, 200)
    return true
  })

  mocked.mock.mockImplementationOnce(async () => { throw new TypeError('offline') })
  await assert.rejects(() => fetchEnrollAudit('ENR234', 'owner-token'), (error: unknown) => {
    assert.ok(error instanceof AuditApiError)
    assert.equal(error.status, 0)
    return true
  })
})

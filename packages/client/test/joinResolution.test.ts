import assert from 'node:assert/strict'
import { test } from 'node:test'
import { resolveJoinCode } from '../src/api/rooms.ts'

test('统一入房预检解析文档房间、收集表与选课系统', async (t) => {
  const request = t.mock.method(globalThis, 'fetch')
  const cases = [
    [{ kind: 'room', code: 'ABC234', title: '文档房', roomKind: 'doc', hasPassword: false, closed: false },
      { kind: 'room', code: 'ABC234', title: '文档房', roomKind: 'doc', hasPassword: false, closed: false }],
    [{ kind: 'room', code: 'ABC235', title: '口令房', roomKind: 'doc', hasPassword: true, closed: true },
      { kind: 'room', code: 'ABC235', title: '口令房', roomKind: 'doc', hasPassword: true, closed: true }],
    [{ kind: 'room', code: 'JKL234', title: '表格房', roomKind: 'sheet', hasPassword: false, closed: false },
      { kind: 'room', code: 'JKL234', title: '表格房', roomKind: 'sheet', hasPassword: false, closed: false }],
    // 旧服务端缺少 roomKind 时按普通文档房间处理
    [{ kind: 'room', code: 'LMN234', title: '旧文档房', hasPassword: false, closed: false },
      { kind: 'room', code: 'LMN234', title: '旧文档房', roomKind: 'doc', hasPassword: false, closed: false }],
    [{ kind: 'collect', code: 'DEF234', title: '收集表' },
      { kind: 'collect', code: 'DEF234', title: '收集表' }],
    [{ kind: 'enroll', code: 'GHJ234', title: '选课系统' },
      { kind: 'enroll', code: 'GHJ234', title: '选课系统' }],
  ] as const
  for (const [body, expected] of cases) {
    request.mock.mockImplementationOnce(async () => Response.json(body))
    assert.deepEqual(await resolveJoinCode(body.code), expected)
  }
  const [url, init] = request.mock.calls[0]!.arguments
  assert.equal(new URL(String(url)).pathname, '/api/join/ABC234')
  assert.equal(init?.cache, 'no-store')
  assert.ok(init?.signal instanceof AbortSignal)
})

test('统一入房预检把 404/400 视为短码不存在，网络异常和超时视为暂不可用', async (t) => {
  const request = t.mock.method(globalThis, 'fetch')
  request.mock.mockImplementationOnce(async () => Response.json({ error: 'not found' }, { status: 404 }))
  assert.deepEqual(await resolveJoinCode('ABC234'), { kind: 'missing' })
  request.mock.mockImplementationOnce(async () => Response.json({ error: 'bad' }, { status: 400 }))
  assert.deepEqual(await resolveJoinCode('BAD'), { kind: 'missing' })
  request.mock.mockImplementationOnce(async () => Response.json({ error: 'down' }, { status: 503 }))
  assert.deepEqual(await resolveJoinCode('ABC234'), { kind: 'unavailable' })
  request.mock.mockImplementationOnce(async () => { throw new TypeError('offline') })
  assert.deepEqual(await resolveJoinCode('ABC234'), { kind: 'unavailable' })

  t.mock.timers.enable({ apis: ['setTimeout'] })
  request.mock.mockImplementationOnce((_url, init) => new Promise<Response>((_, reject) => {
    init?.signal?.addEventListener('abort', () => reject(init.signal?.reason))
  }))
  const pending = resolveJoinCode('ABC234')
  t.mock.timers.tick(3000)
  assert.deepEqual(await pending, { kind: 'unavailable' })
})

test('统一入房预检拒绝缺少必要字段或未知类型的 200 响应', async (t) => {
  const request = t.mock.method(globalThis, 'fetch')
  request.mock.mockImplementationOnce(async () => Response.json({ kind: 'room', code: 'ABC234' }))
  assert.deepEqual(await resolveJoinCode('ABC234'), { kind: 'unavailable' })
  request.mock.mockImplementationOnce(async () => Response.json({ kind: 'other', code: 'ABC234', title: 'x' }))
  assert.deepEqual(await resolveJoinCode('ABC234'), { kind: 'unavailable' })
  request.mock.mockImplementationOnce(async () => new Response('not json'))
  assert.deepEqual(await resolveJoinCode('ABC234'), { kind: 'unavailable' })
})

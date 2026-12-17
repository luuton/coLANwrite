import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import * as Y from 'yjs'
import {
  DEFAULT_WEBDAV_PATH, WEBDAV_CONFIG_KEY, WebDavError,
  basicAuthorization, backupDocument, clearWebDavConfig, loadWebDavConfig,
  normalizeWebDavConfig, resolveWebDavTarget, restoreDocument, saveWebDavConfig,
  type WebDavConfig, type WebDavFetch, type WebDavStorage,
} from '../src/storage/webdav.ts'

function makeDoc(text: string): Y.Doc {
  const doc = new Y.Doc()
  doc.getText('content').insert(0, text)
  return doc
}

function textOf(doc: Y.Doc): string {
  return doc.getText('content').toString()
}

function memoryStorage(): WebDavStorage & { map: Map<string, string> } {
  const map = new Map<string, string>()
  return {
    map,
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => { map.set(key, value) },
    removeItem: (key) => { map.delete(key) },
  }
}

function isWebDavError(kind: string, status?: number): (error: unknown) => boolean {
  return (error) => {
    assert.ok(error instanceof WebDavError, '应抛出 WebDavError')
    assert.equal(error.kind, kind)
    if (status !== undefined) assert.equal(error.status, status)
    return true
  }
}

function fakeFetch(handler: (call: { url: string; init: RequestInit }) => Response | Promise<Response>): {
  calls: Array<{ url: string; init: RequestInit }>
  fetchImpl: WebDavFetch
} {
  const calls: Array<{ url: string; init: RequestInit }> = []
  return {
    calls,
    fetchImpl: async (input, init = {}) => {
      const call = { url: String(input), init }
      calls.push(call)
      return handler(call)
    },
  }
}

function headersOf(init: RequestInit): Record<string, string> {
  return (init.headers ?? {}) as Record<string, string>
}

test('配置校验：规范化目录地址、保留密码原样并拒绝危险输入', () => {
  const config = normalizeWebDavConfig({
    url: '  https://dav.example.com/remote.php/dav/files/alice  ',
    username: '  alice  ',
    password: '  p@ss  ',
    path: '',
    alsoJson: true,
  }, { room: 'ABC234' })
  assert.equal(config.url, 'https://dav.example.com/remote.php/dav/files/alice/')
  assert.equal(config.username, 'alice')
  assert.equal(config.password, '  p@ss  ')
  assert.equal(config.path, DEFAULT_WEBDAV_PATH)
  assert.equal(config.alsoJson, true)

  assert.throws(
    () => normalizeWebDavConfig({ url: 'ftp://dav.example.com/' }),
    isWebDavError('config'),
  )
  assert.throws(
    () => normalizeWebDavConfig({ url: 'https://alice:secret@dav.example.com/' }),
    isWebDavError('config'),
  )
  assert.throws(
    () => normalizeWebDavConfig({ url: 'https://dav.example.com/dav/?token=1' }),
    isWebDavError('config'),
  )
  assert.throws(
    () => normalizeWebDavConfig({ url: 'https://dav.example.com/dav/', path: 'backup/../secret.yjs' }),
    isWebDavError('config'),
  )
  assert.throws(
    () => normalizeWebDavConfig({ url: 'https://dav.example.com/dav/', path: 'bad\u0000name.yjs' }),
    isWebDavError('config'),
  )
  // HTTPS 页面请求 http WebDAV 会被浏览器按混合内容拦截
  assert.throws(
    () => normalizeWebDavConfig({ url: 'http://192.168.1.10:8080/dav/' }, { isSecurePage: true }),
    isWebDavError('config'),
  )
  // 本机 http 页面或测试环境可连接 http WebDAV
  assert.equal(
    normalizeWebDavConfig({ url: 'http://127.0.0.1:8080/dav' }).url,
    'http://127.0.0.1:8080/dav/',
  )
})

test('目标路径：保留目录地址前缀，展开 {room}，自动生成 JSON 配套文件名', () => {
  const target = resolveWebDavTarget({
    url: 'https://dav.example.com/remote.php/dav/files/alice/',
    path: 'backup/{room}.yjs',
  }, 'ABC234')
  assert.equal(target.yjsUrl, 'https://dav.example.com/remote.php/dav/files/alice/backup/ABC234.yjs')
  assert.equal(target.jsonUrl, 'https://dav.example.com/remote.php/dav/files/alice/backup/ABC234.json')
  assert.equal(target.relativePath, 'backup/ABC234.yjs')
  assert.equal(target.jsonRelativePath, 'backup/ABC234.json')

  const directory = resolveWebDavTarget({ url: 'https://dav.example.com/dav/', path: '备份/' }, 'ABC234')
  assert.equal(directory.yjsUrl, 'https://dav.example.com/dav/%E5%A4%87%E4%BB%BD/ABC234.yjs')
  assert.equal(directory.jsonUrl, 'https://dav.example.com/dav/%E5%A4%87%E4%BB%BD/ABC234.json')
  assert.equal(directory.relativePath, '备份/ABC234.yjs')

  const noExt = resolveWebDavTarget({ url: 'https://dav.example.com/dav/', path: 'draft-{room}' }, 'ABC234')
  assert.equal(noExt.relativePath, 'draft-ABC234')
  assert.equal(noExt.jsonRelativePath, 'draft-ABC234.json')

  const unicode = resolveWebDavTarget({ url: 'https://dav.example.com/a%20b/', path: '{room} 文档.yjs' }, 'ABC234')
  assert.equal(unicode.yjsUrl, 'https://dav.example.com/a%20b/ABC234%20%E6%96%87%E6%A1%A3.yjs')
})

test('Basic 认证按 UTF-8 编码，空凭据不发送 Authorization', () => {
  const header = basicAuthorization('alice', '秘密 token')
  assert.ok(header?.startsWith('Basic '))
  const decoded = new TextDecoder().decode(
    Uint8Array.from(atob(header!.slice(6)), (char) => char.charCodeAt(0)),
  )
  assert.equal(decoded, 'alice:秘密 token')
  assert.equal(basicAuthorization('', ''), null)
  assert.equal(
    new TextDecoder().decode(
      Uint8Array.from(atob(basicAuthorization('', 'token')!.slice(6)), (char) => char.charCodeAt(0)),
    ),
    ':token',
  )
})

test('凭据只写入 localStorage 并可读回、清除；损坏内容与不可写存储有明确结果', () => {
  const storage = memoryStorage()
  const saved = saveWebDavConfig({
    url: 'https://dav.example.com/dav/',
    username: 'alice',
    password: 'secret-token',
    path: 'backup/{room}.yjs',
    alsoJson: true,
  }, storage)
  assert.deepEqual(saved, {
    url: 'https://dav.example.com/dav/',
    username: 'alice',
    password: 'secret-token',
    path: 'backup/{room}.yjs',
    alsoJson: true,
  })
  const raw = storage.map.get(WEBDAV_CONFIG_KEY)
  assert.ok(raw)
  assert.deepEqual(JSON.parse(raw), saved)
  assert.deepEqual(loadWebDavConfig(storage), saved)

  storage.map.set(WEBDAV_CONFIG_KEY, '{bad json')
  assert.equal(loadWebDavConfig(storage), null)
  storage.map.set(WEBDAV_CONFIG_KEY, JSON.stringify({ url: 'ftp://bad', username: 'a', password: 'b' }))
  assert.equal(loadWebDavConfig(storage), null)

  clearWebDavConfig(storage)
  assert.equal(loadWebDavConfig(storage), null)

  const failing: WebDavStorage = {
    getItem: () => null,
    setItem: () => { throw new Error('QuotaExceededError') },
    removeItem: () => { throw new Error('SecurityError') },
  }
  assert.throws(
    () => saveWebDavConfig({ url: 'https://dav.example.com/dav/' }, failing),
    isWebDavError('storage'),
  )
  assert.throws(() => clearWebDavConfig(failing), isWebDavError('storage'))
})

test('备份：PUT 原始 Yjs 快照并可附带可读 JSON 副本，凭据只进 Authorization', async () => {
  const doc = makeDoc('云端草稿')
  const config = normalizeWebDavConfig({
    url: 'https://dav.example.com/remote.php/dav/files/alice/',
    username: 'alice',
    password: '秘密令牌',
    path: 'backup/{room}.yjs',
    alsoJson: true,
  }, { room: 'ABC234' })
  const expected = Y.encodeStateAsUpdate(doc)
  const { calls, fetchImpl } = fakeFetch(() => new Response(null, { status: 201 }))
  let tick = 1000
  const now = () => (tick += 10)
  const result = await backupDocument({
    config,
    room: 'ABC234',
    doc,
    jsonContent: { type: 'doc', content: [{ type: 'paragraph' }] },
    fetchImpl,
    now,
  })

  assert.equal(calls.length, 2)
  const [yjsCall, jsonCall] = calls
  assert.equal(yjsCall!.init.method, 'PUT')
  assert.equal(yjsCall!.url, 'https://dav.example.com/remote.php/dav/files/alice/backup/ABC234.yjs')
  assert.equal(headersOf(yjsCall!.init).Authorization, basicAuthorization('alice', '秘密令牌'))
  assert.equal(headersOf(yjsCall!.init)['Content-Type'], 'application/octet-stream')
  assert.ok(yjsCall!.init.body instanceof Uint8Array)
  assert.deepEqual(Array.from(yjsCall!.init.body), Array.from(expected))

  assert.equal(jsonCall!.init.method, 'PUT')
  assert.equal(jsonCall!.url, 'https://dav.example.com/remote.php/dav/files/alice/backup/ABC234.json')
  assert.equal(headersOf(jsonCall!.init).Authorization, basicAuthorization('alice', '秘密令牌'))
  assert.equal(headersOf(jsonCall!.init)['Content-Type'], 'application/json; charset=utf-8')
  assert.ok(jsonCall!.init.body instanceof Uint8Array)
  const jsonText = new TextDecoder().decode(jsonCall!.init.body)
  const payload = JSON.parse(jsonText) as { room: string; format: string; content: unknown; savedAt: string }
  assert.equal(payload.room, 'ABC234')
  assert.equal(payload.format, 'tiptap-json')
  assert.deepEqual(payload.content, { type: 'doc', content: [{ type: 'paragraph' }] })
  assert.ok(!Number.isNaN(Date.parse(payload.savedAt)))
  assert.ok(jsonText.includes('\n'), 'JSON 副本应格式化便于查看')

  // 密码只出现在 Authorization 头，不出现在 URL 或提示路径中
  for (const call of calls) assert.ok(!call.url.includes(encodeURIComponent('秘密令牌')))

  assert.equal(result.relativePath, 'backup/ABC234.yjs')
  assert.equal(result.bytes, expected.byteLength)
  assert.equal(result.jsonRelativePath, 'backup/ABC234.json')
  assert.equal(result.jsonUrl, jsonCall!.url)
  assert.equal(result.jsonBytes, (jsonCall!.init.body as Uint8Array).byteLength)
  assert.equal(result.jsonError, null)
  assert.equal(result.elapsedMs, 30, 'elapsedMs 按注入时钟计算')
})

test('备份：不勾选 JSON 时只发一次 PUT；JSON 失败不推翻已成功的主备份', async () => {
  const config = normalizeWebDavConfig({
    url: 'https://dav.example.com/dav/',
    username: 'alice',
    password: 'secret',
    alsoJson: false,
  })
  const doc = makeDoc('主备份')
  const onlyYjs = fakeFetch(() => new Response(null, { status: 204 }))
  const result = await backupDocument({ config, room: 'ABC234', doc, fetchImpl: onlyYjs.fetchImpl })
  assert.equal(onlyYjs.calls.length, 1)
  assert.equal(onlyYjs.calls[0]!.url, 'https://dav.example.com/dav/colanwrite-ABC234.yjs')
  assert.equal(result.jsonBytes, null)
  assert.equal(result.jsonRelativePath, null)
  assert.equal(result.jsonError, null)

  const withJson = fakeFetch((call) =>
    call.url.endsWith('.json')
      ? new Response(null, { status: 403 })
      : new Response(null, { status: 201 }))
  const partial = await backupDocument({
    config: { ...config, alsoJson: true },
    room: 'ABC234',
    doc,
    jsonContent: { type: 'doc' },
    fetchImpl: withJson.fetchImpl,
  })
  assert.equal(withJson.calls.length, 2)
  assert.ok(partial.bytes > 0)
  assert.equal(partial.jsonUrl, null)
  assert.equal(partial.jsonBytes, null)
  assert.match(partial.jsonError ?? '', /403/)
})

test('错误分类：网络/CORS、401、404、409、405 给出不同提示', async () => {
  const config = normalizeWebDavConfig({
    url: 'https://dav.example.com/dav/',
    username: 'alice',
    password: 'secret',
  })
  const doc = makeDoc('x')

  await assert.rejects(
    () => restoreDocument({
      config, room: 'ABC234', doc,
      pageOrigin: 'https://app.example.test',
      fetchImpl: async () => { throw new TypeError('Failed to fetch') },
    }),
    (error: unknown) => {
      assert.ok(error instanceof WebDavError)
      assert.equal(error.kind, 'network')
      assert.match(error.message, /CORS/)
      assert.ok(error.message.includes('Access-Control-Allow-Origin: https://app.example.test'))
      assert.match(error.message, /PUT, GET, OPTIONS/)
      assert.match(error.message, /Authorization, Content-Type/)
      assert.ok(!error.message.includes('secret'))
      return true
    },
  )

  await assert.rejects(
    () => restoreDocument({
      config, room: 'ABC234', doc,
      fetchImpl: async () => new Response(null, { status: 401 }),
    }),
    (error: unknown) => {
      assert.ok(error instanceof WebDavError)
      assert.equal(error.kind, 'auth')
      assert.equal(error.status, 401)
      assert.match(error.message, /401/)
      return true
    },
  )

  await assert.rejects(
    () => restoreDocument({
      config, room: 'ABC234', doc,
      fetchImpl: async () => new Response(null, { status: 404 }),
    }),
    isWebDavError('not-found', 404),
  )

  await assert.rejects(
    () => backupDocument({
      config, room: 'ABC234', doc,
      fetchImpl: async () => new Response(null, { status: 409 }),
    }),
    isWebDavError('conflict', 409),
  )

  await assert.rejects(
    () => backupDocument({
      config, room: 'ABC234', doc,
      fetchImpl: async () => new Response(null, { status: 405 }),
    }),
    isWebDavError('method', 405),
  )
})

test('请求超时返回 timeout 错误，且不误报成 CORS', async () => {
  const config = normalizeWebDavConfig({ url: 'https://dav.example.com/dav/' })
  const doc = makeDoc('x')
  const fetchImpl: WebDavFetch = (_input, init) => new Promise((_resolve, reject) => {
    init?.signal?.addEventListener('abort', () => {
      reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
    })
  })
  await assert.rejects(
    () => restoreDocument({ config, room: 'ABC234', doc, timeoutMs: 10, fetchImpl }),
    (error: unknown) => {
      assert.ok(error instanceof WebDavError)
      assert.equal(error.kind, 'timeout')
      assert.match(error.message, /超时/)
      assert.doesNotMatch(error.message, /CORS/)
      return true
    },
  )
})

test('恢复：GET 远端快照并按 CRDT 合并，不覆盖本地已有内容', async () => {
  const remote = makeDoc('远端内容')
  const snapshot = Y.encodeStateAsUpdate(remote)
  const local = makeDoc('本地内容')
  const config = normalizeWebDavConfig({
    url: 'https://dav.example.com/dav/',
    username: 'alice',
    password: 'secret',
    path: 'backup/{room}.yjs',
  })
  const requested: { url?: string; method?: string; auth?: string | undefined } = {}
  const origins: unknown[] = []
  local.on('update', (_update, origin) => { origins.push(origin) })

  const result = await restoreDocument({
    config,
    room: 'ABC234',
    doc: local,
    fetchImpl: async (input, init = {}) => {
      requested.url = String(input)
      requested.method = init.method ?? 'GET'
      requested.auth = headersOf(init).Authorization
      return new Response(snapshot.slice(), {
        status: 200,
        headers: { 'Last-Modified': 'Mon, 15 Dec 2026 00:00:00 GMT' },
      })
    },
  })

  assert.equal(requested.url, 'https://dav.example.com/dav/backup/ABC234.yjs')
  assert.equal(requested.method, 'GET')
  assert.equal(requested.auth, basicAuthorization('alice', 'secret'))
  assert.equal(result.relativePath, 'backup/ABC234.yjs')
  assert.equal(result.bytes, snapshot.byteLength)
  assert.equal(result.lastModified, 'Mon, 15 Dec 2026 00:00:00 GMT')
  assert.ok(result.elapsedMs >= 0)

  const merged = textOf(local)
  assert.ok(merged.includes('本地内容'), '合并不能删除本地已有内容')
  assert.ok(merged.includes('远端内容'), '应合并远端快照内容')
  assert.ok(origins.includes('remote'), '恢复应被标记为远端更新，避免计入本地发送流量')
})

test('恢复：空文件、损坏快照与截断数据都拒绝并且不修改当前文档', async () => {
  const config = normalizeWebDavConfig({ url: 'https://dav.example.com/dav/' })
  for (const body of [
    new Uint8Array(0),
    new TextEncoder().encode('not a yjs update'),
    Y.encodeStateAsUpdate(makeDoc('很长的远端内容'.repeat(20))).slice(0, 12),
  ]) {
    const target = makeDoc('必须保留的原内容')
    const before = textOf(target)
    await assert.rejects(
      () => restoreDocument({
        config,
        room: 'ABC234',
        doc: target,
        fetchImpl: async () => new Response(body.slice(), { status: 200 }),
      }),
      (error: unknown) => {
        assert.ok(error instanceof WebDavError)
        assert.equal(error.kind, 'invalid-payload')
        assert.match(error.message, /未修改当前文档/)
        return true
      },
    )
    assert.equal(textOf(target), before, '损坏数据不能留下半截修改')
  }
})

test('真实 HTTP WebDAV 往返：上传 PUT 后另一文档 GET 合并，并写入 JSON 副本', async () => {
  const stored = new Map<string, Uint8Array>()
  const expectedAuth = `Basic ${Buffer.from('alice:secret').toString('base64')}`
  const server = createServer(async (req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*')
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'PUT, GET, OPTIONS',
        'Access-Control-Allow-Headers': 'Authorization, Content-Type',
      })
      res.end()
      return
    }
    if (req.headers.authorization !== expectedAuth) {
      res.writeHead(401)
      res.end()
      return
    }
    const path = req.url ?? '/'
    if (req.method === 'PUT') {
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(Buffer.from(chunk as Uint8Array))
      stored.set(path, Buffer.concat(chunks))
      res.writeHead(201)
      res.end()
      return
    }
    if (req.method === 'GET') {
      const data = stored.get(path)
      if (!data) {
        res.writeHead(404)
        res.end()
        return
      }
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Last-Modified': 'Mon, 15 Dec 2026 00:00:00 GMT',
      })
      res.end(data)
      return
    }
    res.writeHead(405)
    res.end()
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as AddressInfo).port
  try {
    const config = normalizeWebDavConfig({
      url: `http://127.0.0.1:${port}/dav/`,
      username: 'alice',
      password: 'secret',
      path: 'roundtrip/{room}.yjs',
      alsoJson: true,
    })
    const source = makeDoc('真实 HTTP 备份内容')
    const backup = await backupDocument({
      config,
      room: 'ABC234',
      doc: source,
      jsonContent: { type: 'doc', content: [{ type: 'paragraph' }] },
      timeoutMs: 5000,
    })
    assert.equal(backup.bytes, Y.encodeStateAsUpdate(source).byteLength)
    assert.equal(
      backup.relativePath,
      'roundtrip/ABC234.yjs',
    )
    assert.equal(stored.get('/dav/roundtrip/ABC234.yjs')?.byteLength, backup.bytes)
    assert.equal(backup.jsonBytes, stored.get('/dav/roundtrip/ABC234.json')?.byteLength)

    const target = makeDoc('本地内容')
    const restore = await restoreDocument({ config, room: 'ABC234', doc: target, timeoutMs: 5000 })
    assert.equal(restore.bytes, backup.bytes)
    assert.equal(restore.lastModified, 'Mon, 15 Dec 2026 00:00:00 GMT')
    assert.ok(textOf(target).includes('本地内容'))
    assert.ok(textOf(target).includes('真实 HTTP 备份内容'))
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})

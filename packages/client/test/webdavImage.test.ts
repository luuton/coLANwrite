import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import {
  MAX_WEBDAV_IMAGE_BYTES, WEBDAV_CONFIG_KEY, WEBDAV_IMAGE_FOLDER, WebDavError,
  basicAuthorization, composeWebDavImageUrl, loadWebDavConfig, normalizeImagePublicBase,
  normalizeWebDavConfig, resolveImageUpload, saveWebDavConfig, uploadWebDavImage,
  type WebDavConfig, type WebDavFetch, type WebDavStorage,
} from '../src/storage/webdav.ts'

function memoryStorage(): WebDavStorage & { map: Map<string, string> } {
  const map = new Map<string, string>()
  return {
    map,
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => { map.set(key, value) },
    removeItem: (key) => { map.delete(key) },
  }
}

function makeConfig(extra: Partial<WebDavConfig> = {}): WebDavConfig {
  return normalizeWebDavConfig({
    url: 'https://dav.example.com/dav/',
    username: 'alice',
    password: 'secret',
    ...extra,
  })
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

function isWebDavError(kind: string, status?: number): (error: unknown) => boolean {
  return (error) => {
    assert.ok(error instanceof WebDavError, '应抛出 WebDavError')
    assert.equal(error.kind, kind)
    if (status !== undefined) assert.equal(error.status, status)
    return true
  }
}

function pngBlob(bytes = 4, type = 'image/png'): Blob {
  return new Blob([new Uint8Array(bytes).fill(7)], { type })
}

test('图片公共访问前缀：规范化、可选字段兼容旧配置结构', () => {
  const storage = memoryStorage()
  const saved = saveWebDavConfig({
    url: 'https://dav.example.com/dav/',
    username: 'alice',
    password: 'secret',
    path: 'backup/{room}.yjs',
    alsoJson: true,
  }, storage)
  assert.equal('imagePublicBase' in saved, false, '未填写时不应新增字段，保持旧配置形状')
  assert.deepEqual(saved, {
    url: 'https://dav.example.com/dav/',
    username: 'alice',
    password: 'secret',
    path: 'backup/{room}.yjs',
    alsoJson: true,
  })

  // 旧版本 localStorage 内容（没有 imagePublicBase）仍可读取
  const oldRaw = JSON.stringify({
    url: 'https://dav.example.com/dav/',
    username: 'alice',
    password: 'secret',
    path: 'backup/{room}.yjs',
    alsoJson: false,
  })
  storage.map.set(WEBDAV_CONFIG_KEY, oldRaw)
  const loadedOld = loadWebDavConfig(storage)
  assert.ok(loadedOld)
  assert.equal('imagePublicBase' in loadedOld, false)
  assert.equal(loadedOld.url, 'https://dav.example.com/dav/')

  const withBase = normalizeWebDavConfig({
    url: 'https://dav.example.com/dav/',
    username: 'alice',
    password: 'secret',
    imagePublicBase: '  https://img.example.com/images/  ',
  })
  assert.equal(withBase.imagePublicBase, 'https://img.example.com/images')
  assert.equal(normalizeImagePublicBase('https://img.example.com/'), 'https://img.example.com')

  storage.map.set(WEBDAV_CONFIG_KEY, JSON.stringify({
    url: 'https://dav.example.com/dav/',
    username: 'alice',
    password: 'secret',
    imagePublicBase: 'http://img.example.com/files/',
  }))
  const loaded = loadWebDavConfig(storage)
  assert.equal(loaded?.imagePublicBase, 'http://img.example.com/files')

  // 空白字符串视为未配置
  assert.equal('imagePublicBase' in normalizeWebDavConfig({
    url: 'https://dav.example.com/dav/',
    imagePublicBase: '   ',
  }), false)

  for (const bad of [
    'ftp://img.example.com/images',
    'https://user:pw@img.example.com/images',
    'https://img.example.com/images?token=1',
    'https://img.example.com/images#x',
    'not a url',
  ]) {
    assert.throws(
      () => normalizeImagePublicBase(bad),
      isWebDavError('config'),
      `应拒绝：${bad}`,
    )
  }
  // 无效的已保存前缀按损坏配置处理，返回 null
  storage.map.set(WEBDAV_CONFIG_KEY, JSON.stringify({
    url: 'https://dav.example.com/dav/',
    username: 'alice',
    password: 'secret',
    imagePublicBase: 'javascript:alert(1)',
  }))
  assert.equal(loadWebDavConfig(storage), null)
})

test('composeWebDavImageUrl：拼接前缀并逐段编码，拒绝危险路径与协议', () => {
  assert.equal(
    composeWebDavImageUrl('https://img.example.com/images/', 'colanwrite-images/ABC234/a b.png'),
    'https://img.example.com/images/colanwrite-images/ABC234/a%20b.png',
  )
  assert.equal(
    composeWebDavImageUrl('https://img.example.com', 'colanwrite-images/房间/图.png'),
    'https://img.example.com/colanwrite-images/%E6%88%BF%E9%97%B4/%E5%9B%BE.png',
  )
  assert.throws(() => composeWebDavImageUrl('https://img.example.com/', '../secret.png'), isWebDavError('config'))
  assert.throws(() => composeWebDavImageUrl('https://img.example.com/', 'a/../b.png'), isWebDavError('config'))
  assert.throws(() => composeWebDavImageUrl('https://img.example.com/', 'a\u0000b.png'), isWebDavError('config'))
  assert.throws(() => composeWebDavImageUrl('ftp://img.example.com/', 'a.png'), isWebDavError('config'))
  assert.throws(() => composeWebDavImageUrl('https://img.example.com/', ''), isWebDavError('config'))
})

test('resolveImageUpload：按 MIME 白名单推导扩展名，生成唯一路径并清洗文件名', () => {
  const config = makeConfig({ imagePublicBase: 'https://img.example.com/images/' })
  const resolve = (over: Partial<Parameters<typeof resolveImageUpload>[0]> = {}) =>
    resolveImageUpload({
      config,
      file: { size: 4, type: 'image/png' },
      filename: '采样 曲线.png',
      room: 'ABC234',
      now: () => 1766361600000,
      random: () => 'a1b2c3d4',
      ...over,
    })

  const first = resolve()
  assert.equal(
    first.relativePath,
    `${WEBDAV_IMAGE_FOLDER}/ABC234/1766361600000-a1b2c3d4-采样-曲线.png`,
  )
  assert.equal(first.contentType, 'image/png')
  assert.equal(first.bytes, 4)
  assert.equal(first.uploadedAt, 1766361600000)
  assert.equal(first.usesPublicBase, true)
  assert.equal(
    first.url,
    'https://img.example.com/images/colanwrite-images/ABC234/1766361600000-a1b2c3d4-%E9%87%87%E6%A0%B7-%E6%9B%B2%E7%BA%BF.png',
  )
  assert.equal(
    first.fileUrl,
    'https://dav.example.com/dav/colanwrite-images/ABC234/1766361600000-a1b2c3d4-%E9%87%87%E6%A0%B7-%E6%9B%B2%E7%BA%BF.png',
  )

  // 同一时间戳下随机段不同则路径不同
  const second = resolve({ random: () => 'ffff0000' })
  assert.notEqual(second.relativePath, first.relativePath)

  // 扩展名只由 MIME 决定，忽略原文件名的欺骗扩展名
  const jpeg = resolve({ file: { size: 4, type: 'image/jpeg; charset=binary' }, filename: 'evil.html' })
  assert.match(jpeg.relativePath, /-evil\.jpg$/)
  assert.equal(jpeg.contentType, 'image/jpeg')
  assert.match(resolve({ file: { size: 4, type: 'image/webp' } }).relativePath, /\.webp$/)
  assert.match(resolve({ file: { size: 4, type: 'image/gif' } }).relativePath, /\.gif$/)

  // 房间号与文件名清洗：去掉路径分隔符、控制字符、.. 等
  const unsafe = resolve({ room: '../..\\evil', filename: '../../\u0000a<b>:c?.png' })
  assert.equal(unsafe.relativePath.split('/').length, 3)
  assert.ok(!unsafe.relativePath.includes('..'), '路径不能包含 ..')
  assert.ok(!unsafe.relativePath.includes('\u0000'))
  assert.ok(!unsafe.relativePath.includes('<'))
  assert.ok(!unsafe.url.includes('..'))

  // 没有房间号时归入 docs
  const noRoom = resolve({ room: undefined })
  assert.equal(noRoom.relativePath.split('/')[1], 'docs')

  // 空文件名有兜底 stem
  const emptyName = resolve({ filename: '   ' })
  assert.match(emptyName.relativePath, /-image\.png$/)
})

test('resolveImageUpload：未配置公共前缀时使用 WebDAV 文件地址，可显式覆盖/关闭', () => {
  const plain = makeConfig()
  const baseOptions = {
    file: { size: 4, type: 'image/png' },
    filename: 'a.png',
    room: 'ABC234',
    now: () => 1000,
    random: () => 'deadbeef',
  }
  const withoutPrefix = resolveImageUpload({ config: plain, ...baseOptions })
  assert.equal(withoutPrefix.usesPublicBase, false)
  assert.equal(withoutPrefix.url, withoutPrefix.fileUrl)
  assert.equal(
    withoutPrefix.url,
    'https://dav.example.com/dav/colanwrite-images/ABC234/1000-deadbeef-a.png',
  )

  const forImages = makeConfig({ imagePublicBase: 'https://img.example.com/images/' })
  const configured = resolveImageUpload({ config: forImages, ...baseOptions })
  assert.equal(configured.usesPublicBase, true)
  assert.equal(
    configured.url,
    'https://img.example.com/images/colanwrite-images/ABC234/1000-deadbeef-a.png',
  )

  // publicUrlBase 覆盖 config，传 null 显式关闭
  const overridden = resolveImageUpload({
    config: forImages,
    ...baseOptions,
    publicUrlBase: 'https://cdn.example.com/assets/',
  })
  assert.equal(overridden.url, 'https://cdn.example.com/assets/colanwrite-images/ABC234/1000-deadbeef-a.png')
  const disabled = resolveImageUpload({ config: forImages, ...baseOptions, publicUrlBase: null })
  assert.equal(disabled.usesPublicBase, false)
  assert.equal(disabled.url, disabled.fileUrl)
  assert.throws(
    () => resolveImageUpload({ config: forImages, ...baseOptions, publicUrlBase: 'javascript:alert(1)' }),
    isWebDavError('config'),
  )
})

test('resolveImageUpload：拒绝空文件、超限文件与非白名单 MIME（含 SVG/HTML）', () => {
  const config = makeConfig()
  const base = { config, filename: 'a.png', now: () => 1, random: () => 'r' }
  assert.throws(
    () => resolveImageUpload({ ...base, file: { size: 0, type: 'image/png' } }),
    (error: unknown) => {
      assert.ok(error instanceof WebDavError)
      assert.equal(error.kind, 'invalid-payload')
      assert.match(error.message, /空/)
      return true
    },
  )
  assert.throws(
    () => resolveImageUpload({ ...base, file: { size: MAX_WEBDAV_IMAGE_BYTES + 1, type: 'image/png' } }),
    (error: unknown) => {
      assert.ok(error instanceof WebDavError)
      assert.equal(error.kind, 'invalid-payload')
      assert.match(error.message, /5 MB/)
      return true
    },
  )
  // 恰好等于上限允许
  const atLimit = resolveImageUpload({
    ...base,
    file: { size: MAX_WEBDAV_IMAGE_BYTES, type: 'image/png' },
  })
  assert.equal(atLimit.bytes, MAX_WEBDAV_IMAGE_BYTES)

  for (const type of [
    'image/svg+xml',
    'text/html',
    'application/octet-stream',
    'image/bmp',
    '',
  ]) {
    assert.throws(
      () => resolveImageUpload({ ...base, file: { size: 10, type } }),
      (error: unknown) => {
        assert.ok(error instanceof WebDavError)
        assert.equal(error.kind, 'invalid-payload')
        assert.match(error.message, /PNG/)
        return true
      },
      `应拒绝 MIME：${type || '(空)'}`,
    )
  }
})

test('uploadWebDavImage：PUT 文件内容、Content-Type 与 Basic 认证，返回文档链接', async () => {
  const config = makeConfig({
    username: 'alice',
    password: '秘密令牌',
    imagePublicBase: 'https://img.example.com/images/',
  })
  const file = pngBlob(6)
  const { calls, fetchImpl } = fakeFetch(() => new Response(null, { status: 201 }))

  const result = await uploadWebDavImage({
    config,
    file,
    filename: 'chart.png',
    room: 'ABC234',
    fetchImpl,
    now: () => 123456,
    random: () => 'abcd1234',
    pageOrigin: 'https://app.example.test',
  })

  assert.equal(calls.length, 1)
  const call = calls[0]!
  assert.equal(call.init.method, 'PUT')
  assert.equal(
    call.url,
    'https://dav.example.com/dav/colanwrite-images/ABC234/123456-abcd1234-chart.png',
  )
  assert.equal(headersOf(call.init).Authorization, basicAuthorization('alice', '秘密令牌'))
  assert.equal(headersOf(call.init)['Content-Type'], 'image/png')
  assert.equal(call.init.body, file)
  assert.equal(call.init.mode, 'cors')
  assert.equal(call.init.credentials, 'omit')
  assert.ok(!call.url.includes('secret'))
  assert.ok(!call.url.includes(encodeURIComponent('秘密令牌')))

  assert.equal(result.relativePath, 'colanwrite-images/ABC234/123456-abcd1234-chart.png')
  assert.equal(result.bytes, 6)
  assert.equal(result.uploadedAt, 123456)
  assert.equal(result.usesPublicBase, true)
  assert.equal(result.url, 'https://img.example.com/images/colanwrite-images/ABC234/123456-abcd1234-chart.png')

  // 未配置公共前缀时文档链接就是 WebDAV 文件地址；无凭据时不发送 Authorization
  const anonymous = makeConfig({ username: '', password: '' })
  const anon = fakeFetch(() => new Response(null, { status: 201 }))
  const anonResult = await uploadWebDavImage({
    config: anonymous,
    file,
    filename: 'chart.png',
    room: 'ABC234',
    fetchImpl: anon.fetchImpl,
    now: () => 123456,
    random: () => 'abcd1234',
  })
  assert.equal(headersOf(anon.calls[0]!.init).Authorization, undefined)
  assert.equal(anonResult.usesPublicBase, false)
  assert.equal(anonResult.url, anonResult.fileUrl)
  assert.equal(anonResult.url, anon.calls[0]!.url)
})

test('uploadWebDavImage：校验失败时不发请求；401/409/网络/超时映射为明确错误', async () => {
  const config = makeConfig()
  const { calls, fetchImpl } = fakeFetch(() => new Response(null, { status: 201 }))

  await assert.rejects(
    () => uploadWebDavImage({
      config,
      file: new Blob(['<svg/>'], { type: 'image/svg+xml' }),
      filename: 'x.svg',
      fetchImpl,
    }),
    isWebDavError('invalid-payload'),
  )
  assert.equal(calls.length, 0, '文件校验失败不应发起网络请求')

  const file = pngBlob()
  await assert.rejects(
    () => uploadWebDavImage({
      config,
      file,
      filename: 'a.png',
      fetchImpl: async () => new Response(null, { status: 401 }),
    }),
    (error: unknown) => {
      assert.ok(error instanceof WebDavError)
      assert.equal(error.kind, 'auth')
      assert.equal(error.status, 401)
      assert.match(error.message, /登录失败/)
      return true
    },
  )

  await assert.rejects(
    () => uploadWebDavImage({
      config,
      file,
      filename: 'a.png',
      fetchImpl: async () => new Response(null, { status: 409 }),
    }),
    (error: unknown) => {
      assert.ok(error instanceof WebDavError)
      assert.equal(error.kind, 'conflict')
      assert.equal(error.status, 409)
      assert.match(error.message, /文件夹/)
      return true
    },
  )

  await assert.rejects(
    () => uploadWebDavImage({
      config,
      file,
      filename: 'a.png',
      pageOrigin: 'https://app.example.test',
      fetchImpl: async () => { throw new TypeError('Failed to fetch') },
    }),
    (error: unknown) => {
      assert.ok(error instanceof WebDavError)
      assert.equal(error.kind, 'network')
      assert.match(error.message, /跨域/)
      assert.ok(error.message.includes('https://app.example.test'))
      assert.ok(!error.message.includes('secret'))
      return true
    },
  )

  const hanging: WebDavFetch = (_input, init) => new Promise((_resolve, reject) => {
    init?.signal?.addEventListener('abort', () => {
      reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
    })
  })
  await assert.rejects(
    () => uploadWebDavImage({ config, file, filename: 'a.png', timeoutMs: 10, fetchImpl: hanging }),
    (error: unknown) => {
      assert.ok(error instanceof WebDavError)
      assert.equal(error.kind, 'timeout')
      assert.match(error.message, /超时/)
      return true
    },
  )
})

test('真实 HTTP WebDAV 图片上传往返：PUT 后可按匿名读取地址 GET 回来', async () => {
  const stored = new Map<string, Buffer>()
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
    const path = req.url ?? '/'
    if (req.method === 'PUT') {
      if (req.headers.authorization !== expectedAuth) {
        res.writeHead(401)
        res.end()
        return
      }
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
      res.writeHead(200, { 'Content-Type': 'image/png' })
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
    })
    const bytes = Uint8Array.from([137, 80, 78, 71, 1, 2, 3])
    const file = new Blob([bytes], { type: 'image/png' })
    const result = await uploadWebDavImage({
      config,
      file,
      filename: 'roundtrip.png',
      room: 'ABC234',
      timeoutMs: 5000,
    })
    assert.equal(result.bytes, bytes.byteLength)
    assert.equal(result.usesPublicBase, false)
    assert.match(result.relativePath, /^colanwrite-images\/ABC234\/\d+-[a-z0-9]+-roundtrip\.png$/)

    const path = new URL(result.fileUrl).pathname
    assert.deepEqual(Array.from(stored.get(path) ?? []), Array.from(bytes))

    const res = await fetch(result.url)
    assert.equal(res.status, 200)
    assert.deepEqual(Array.from(new Uint8Array(await res.arrayBuffer())), Array.from(bytes))
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { isValidCollectClientToken, type CollectSubmitRequest } from '@colanwrite/shared/collect'
import { createFormSubmitter } from '../src/api/forms.ts'

test('收集表提交超时后重试复用令牌，成功后再填同样的内容使用新令牌', async (t) => {
  const requests: CollectSubmitRequest[] = []
  const receipt = { ok: true, responseId: 'row-1', createdAt: 123 }
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    requests.push(JSON.parse(init.body as string))
    if (requests.length === 1) throw new DOMException('请求超时', 'AbortError')
    return Response.json(receipt, { status: 201 })
  })
  const submit = createFormSubmitter()
  await assert.rejects(submit('ABC234', { c1: '甲', c2: '1' }, ' 小王 '), { name: 'AbortError' })
  assert.deepEqual(await submit('ABC234', { c2: '1', c1: '甲' }, '小王'), receipt)
  await submit('ABC234', { c1: '甲', c2: '1' }, '小王')
  assert.equal(requests.length, 3)
  for (const request of requests) assert.ok(isValidCollectClientToken(request.clientToken))
  assert.deepEqual(requests[1], requests[0])
  assert.notEqual(requests[2]!.clientToken, requests[0]!.clientToken)
})

test('收集表提交失败后修改答案、填写人或表单会换令牌，原样重试保留最近一次令牌', async (t) => {
  const tokens: string[] = []
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    tokens.push(JSON.parse(init.body as string).clientToken)
    return Response.json({ error: '保存失败' }, { status: 503 })
  })
  const submit = createFormSubmitter()
  await assert.rejects(submit('ABC234', { c1: '甲' }, '小王'), /保存失败/)
  await assert.rejects(submit('ABC234', { c1: '乙' }, '小王'), /保存失败/)
  await assert.rejects(submit('ABC234', { c1: '乙' }, '小李'), /保存失败/)
  await assert.rejects(submit('DEF567', { c1: '乙' }, '小李'), /保存失败/)
  await assert.rejects(submit('DEF567', { c1: '乙' }, '小李'), /保存失败/)
  assert.equal(new Set(tokens.slice(0, 4)).size, 4)
  assert.equal(tokens[4], tokens[3])
})

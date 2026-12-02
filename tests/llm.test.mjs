/**
 * 模型调用的单元测试。
 *
 * 2026-12-02 的故障：播报一直记「模型返回空内容」。原因是消息内容按字符串发送，
 * 宿主适配器只认内容块，模型收到的是空输入。这里锁住调用参数与空结果诊断。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createLlmClient, listModelProviders, probeLlm } from '../lib/test/llm.js'

/** 假模型服务：记录调用参数，按给定顺序吐块。 */
function fakeService(chunks) {
  const calls = []
  return {
    calls,
    stream(options) {
      calls.push(options)
      return (async function* () { for (const chunk of chunks) yield chunk })()
    },
  }
}

test('消息按内容块发送，正文由 text-delta 拼接', async () => {
  const service = fakeService([
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text: '你好' },
    { type: 'text-delta', index: 0, text: '，世界' },
    { type: 'finish', reason: 'stop' },
  ])
  const text = await createLlmClient(service, {
    provider: 'workbuddy', model: 'hy4flash-free', reasoningEffort: 'low',
  }).complete('提示词')

  assert.equal(text, '你好，世界')
  const sent = service.calls[0]
  assert.deepEqual(sent.messages, [{
    role: 'user', content: [{ type: 'text', text: '提示词' }], source: { kind: 'user' },
  }], '宿主只认内容块；字符串会被丢弃')
  assert.equal(sent.provider, 'workbuddy')
  assert.equal(sent.model, 'hy4flash-free')
  assert.equal(sent.reasoningEffort, 'low')
})

test('推理过程的文本不算正文', async () => {
  const service = fakeService([
    { type: 'reasoning-delta', index: 0, text: '先想想' },
    { type: 'text-delta', index: 0, text: '结论' },
    { type: 'finish', reason: 'stop' },
  ])
  assert.equal(await createLlmClient(service, {}).complete('x'), '结论')
})

test('试调模型返回正文与流块摘要', async () => {
  const service = fakeService([
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text: '可用' },
    { type: 'finish', reason: 'stop' },
  ])
  const result = await probeLlm(service, { provider: 'workbuddy', model: 'hy4flash-free' })
  assert.equal(result.ok, true)
  assert.equal(result.text, '可用')
  assert.deepEqual(result.chunks.map(c => c.type), ['block-start', 'text-delta', 'finish'])
})

test('试调遇到空流时把收到的块数带出来', async () => {
  const result = await probeLlm(fakeService([]), {})
  assert.equal(result.ok, false)
  assert.match(result.error, /模型返回空内容（finish: 无，收到 0 块）/)
  assert.deepEqual(result.chunks, [])
})

test('试调把异常原因原样带回', async () => {
  const broken = { stream() { throw new Error('provider route missing') } }
  const result = await probeLlm(broken, {})
  assert.equal(result.ok, false)
  assert.match(result.error, /provider route missing/)
})

test('模型目录带上各模型声明的思考强度', async () => {
  const service = {
    listProviders() { return [{ id: 'workbuddy', name: 'WorkBuddy' }] },
    listModels() { return [{ id: 'hy4flash-free', name: 'Hy4 flash' }] },
    resolveModelInfo(_provider, id) {
      return { provider: 'workbuddy', id, name: 'Hy4 flash', reasoning: { efforts: [{ id: 'high', name: 'High' }], defaultEffort: 'high' } }
    },
    stream() { throw new Error('这个用例不调模型') },
  }
  const [catalog] = await listModelProviders(service)
  assert.deepEqual(catalog.models[0].efforts, ['high'])
  assert.equal(catalog.models[0].defaultEffort, 'high')
})

test('思考强度不被模型接受时去掉强度重试一次', async () => {
  const calls = []
  const service = {
    stream(options) {
      calls.push(options)
      const chunks = options.reasoningEffort === undefined
        ? [{ type: 'text-delta', index: 0, text: '可用' }, { type: 'finish', reason: { kind: 'stop' } }]
        : [{
          type: 'finish',
          reason: {
            kind: 'error',
            failure: { message: 'provider "workbuddy" model "hy4flash-free" does not support reasoning effort "low"', code: 'UNSUPPORTED_REASONING_EFFORT' },
          },
        }]
      return (async function* () { for (const chunk of chunks) yield chunk })()
    },
  }
  const text = await createLlmClient(service, { provider: 'workbuddy', model: 'hy4flash-free', reasoningEffort: 'low' }).complete('x')
  assert.equal(text, '可用')
  assert.equal(calls.length, 2, '第一次带强度失败后要去掉强度重试')
  assert.equal(calls[1].reasoningEffort, undefined)
})

test('模型没输出正文时抛出带 finish 原因的错误', async () => {
  await assert.rejects(
    () => createLlmClient(fakeService([{ type: 'finish', reason: 'length' }]), {}).complete('x'),
    /模型返回空内容（finish: length，收到 1 块）/,
  )
  await assert.rejects(
    () => createLlmClient(fakeService([{ type: 'usage', usage: {} }]), {}).complete('x'),
    /模型返回空内容（finish: 无，收到 1 块）/,
  )
})

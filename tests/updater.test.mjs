/**
 * 更新执行器的单元测试。
 *
 * 只测外部可观察行为：喂一个假的市场接口，断言执行器给出的结果与判定。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { updateOne, statusOf, describeWait } from '../lib/test/app/updater.js'
import { appendEntry, createMemoryStore } from '../lib/test/domain/history.js'

const item = { name: 'pkg', source: 'npm', installed: '1.0.0', target: '1.1.0', held: false, heldUntil: null }

test('成功更新返回新版本号', async () => {
  const api = {
    start: async () => ({ operationId: 'op1', state: 'queued' }),
    poll: async () => ({ state: 'succeeded', installedVersion: '1.1.0' }),
  }
  const out = await updateOne(api, item, { pollIntervalMs: 1 })
  assert.equal(out.result, 'succeeded')
  assert.equal(out.to, '1.1.0')
  assert.equal(out.from, '1.0.0')
})

test('操作失败时带回失败码', async () => {
  const api = {
    start: async () => ({ operationId: 'op1', state: 'queued' }),
    poll: async () => ({ state: 'failed', failure: { code: 'bundle-in-use', message: '插件正在使用' } }),
  }
  const out = await updateOne(api, item, { pollIntervalMs: 1 })
  assert.equal(out.result, 'failed')
  assert.equal(out.failure.code, 'bundle-in-use')
})

test('市场拒绝触发时直接记为失败，不轮询', async () => {
  let polled = false
  const api = {
    start: async () => ({ operationId: null, state: 'rejected', failure: { code: 'UPDATE_REJECTED', message: '不接受' } }),
    poll: async () => { polled = true; return { state: 'succeeded' } },
  }
  const out = await updateOne(api, item, { pollIntervalMs: 1 })
  assert.equal(out.result, 'failed')
  assert.equal(polled, false)
})

test('无需动作时记为 skipped', async () => {
  const api = {
    start: async () => ({ operationId: null, state: 'skipped' }),
    poll: async () => ({ state: 'succeeded' }),
  }
  const out = await updateOne(api, item, { pollIntervalMs: 1 })
  assert.equal(out.result, 'skipped')
})

test('超时记为 UPDATE_TIMEOUT', async () => {
  const api = {
    start: async () => ({ operationId: 'op1', state: 'queued' }),
    poll: async () => ({ state: 'running' }),
  }
  const out = await updateOne(api, item, { pollIntervalMs: 1, timeoutMs: 20 })
  assert.equal(out.result, 'failed')
  assert.equal(out.failure.code, 'UPDATE_TIMEOUT')
})

test('市场把请求排进 drain 队列时记为排队，不空等到超时', async () => {
  let polled = false
  const api = {
    start: async () => ({ operationId: 'op1', state: 'queued', wait: { reason: 'agents', activeCount: 2 } }),
    poll: async () => { polled = true; return { state: 'running' } },
  }
  const out = await updateOne(api, item, { pollIntervalMs: 1, timeoutMs: 20 })
  assert.equal(out.result, 'deferred')
  assert.equal(polled, false)
  assert.match(out.note, /2 个会话/)
  assert.equal(out.operationId, 'op1')
})

test('轮询中才出现的排队同样记为排队', async () => {
  const api = {
    start: async () => ({ operationId: 'op1', state: 'queued' }),
    poll: async () => ({ state: 'queued', wait: { reason: 'agents', activeCount: 1 } }),
  }
  const out = await updateOne(api, item, { pollIntervalMs: 1, timeoutMs: 50 })
  assert.equal(out.result, 'deferred')
  assert.match(out.note, /1 个会话/)
})

test('排队说明把等待原因翻译成人话', () => {
  assert.match(describeWait({ reason: 'agents', activeCount: 3 }), /3 个会话正在运行/)
  assert.match(describeWait({ reason: 'agents', activeCount: 0 }), /有会话正在运行/)
  assert.match(describeWait({ reason: 'lock', activeCount: 0 }), /lock/)
})

const failed = (failure) => ({ name: 'pkg', from: '1.0.0', to: '1.1.0', result: 'failed', finishedAt: '', failure })

test('bundle-in-use 判定为需要重启', () => {
  assert.equal(statusOf(failed({ code: 'bundle-in-use', message: '' })), 'restart-required')
  assert.equal(statusOf(failed({ code: 'UPDATE_TIMEOUT', message: '' })), 'permanent')
  assert.equal(statusOf(failed(undefined)), 'permanent')
})

test('市场忙判定为可重试', () => {
  assert.equal(statusOf(failed({ code: 'OPERATION_BUSY', message: '' })), 'retryable')
  assert.equal(statusOf(failed({ code: 'bundle-in-use', message: '' })), 'restart-required')
  assert.equal(statusOf(failed({ code: 'X', message: '', retryable: true })), 'retryable')
})

test('历史记录按时间倒序追加并受限', async () => {
  const store = createMemoryStore()
  const entry = (name, at) => ({ name, from: '1', to: '2', result: 'succeeded', finishedAt: at, trigger: 'auto' })
  await appendEntry(store, entry('a', '2026-11-30T10:00:00Z'))
  await appendEntry(store, entry('b', '2026-11-30T11:00:00Z'))
  const entries = await store.load()
  assert.equal(entries[0].name, 'b')
  assert.equal(entries[1].name, 'a')
})

test('历史记录超过上限时丢弃最旧的', async () => {
  const store = createMemoryStore()
  for (let i = 0; i < 5; i += 1) {
    await appendEntry(store, { name: 'p' + i, from: '1', to: '2', result: 'succeeded', finishedAt: '', trigger: 'auto' }, 3)
  }
  const entries = await store.load()
  assert.equal(entries.length, 3)
  assert.equal(entries[0].name, 'p4')
})

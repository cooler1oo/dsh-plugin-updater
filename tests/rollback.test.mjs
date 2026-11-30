/** 回退的单元测试：只断言外部可观察的行为。 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { shouldAutoRollback, rollbackOne, maybeRollbackAfterUpdate } from '../lib/test/rollback.js'

test('自动回退需要三个条件同时成立', () => {
  assert.equal(shouldAutoRollback({ configAllows: true, broken: true, justUpdated: true }), true)
  assert.equal(shouldAutoRollback({ configAllows: false, broken: true, justUpdated: true }), false)
  assert.equal(shouldAutoRollback({ configAllows: true, broken: false, justUpdated: true }), false)
  assert.equal(shouldAutoRollback({ configAllows: true, broken: true, justUpdated: false }), false)
})

test('手动回退成功', async () => {
  const api = { rollback: async () => ({ ok: true }), isBroken: async () => false }
  const out = await rollbackOne(api, 'pkg', 'manual')
  assert.equal(out.result, 'succeeded')
  assert.equal(out.trigger, 'manual')
})

test('回退失败带回原因', async () => {
  const api = { rollback: async () => ({ ok: false, message: '没有上一版本' }), isBroken: async () => false }
  const out = await rollbackOne(api, 'pkg', 'manual')
  assert.equal(out.result, 'failed')
  assert.match(out.message, /上一版本/)
})

test('回退接口抛错时记为失败而不是崩溃', async () => {
  const api = { rollback: async () => { throw new Error('网络中断') }, isBroken: async () => false }
  const out = await rollbackOne(api, 'pkg', 'manual')
  assert.equal(out.result, 'failed')
  assert.match(out.message, /网络中断/)
})

test('插件未损坏时不自动回退', async () => {
  const api = { rollback: async () => ({ ok: true }), isBroken: async () => false }
  const out = await maybeRollbackAfterUpdate(api, 'pkg', { code: 'X', message: '' }, true)
  assert.equal(out, null)
})

test('插件损坏且配置允许时自动回退', async () => {
  const api = { rollback: async () => ({ ok: true }), isBroken: async () => true }
  const out = await maybeRollbackAfterUpdate(api, 'pkg', { code: 'X', message: '' }, true)
  assert.equal(out.trigger, 'auto')
  assert.equal(out.result, 'succeeded')
})

test('配置关闭自动回退时不动手', async () => {
  const api = { rollback: async () => ({ ok: true }), isBroken: async () => true }
  const out = await maybeRollbackAfterUpdate(api, 'pkg', { code: 'X', message: '' }, false)
  assert.equal(out, null)
})

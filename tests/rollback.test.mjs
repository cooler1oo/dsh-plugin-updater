/** 回退的单元测试：只断言外部可观察的行为。 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { shouldAutoRollback, rollbackOne, maybeRollbackAfterUpdate, createRollbackController } from '../lib/test/rollback.js'
import { createHistoryRepository, createMemoryStore } from '../lib/test/history.js'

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

test('createRollbackController: 市场回退成功时给原记录打标并追加回退记录', async () => {
  const repo = createHistoryRepository(createMemoryStore([
    { name: 'pkg-a', from: '1.0.0', to: '2.0.0', operationId: 'op-1', result: 'succeeded', trigger: 'auto', status: 'succeeded', finishedAt: '2026-12-01T10:00:00.000Z' },
  ]))
  await repo.load()
  const calls = []
  const ctrl = createRollbackController({
    market: { rollback: async (id) => { calls.push('market:' + id); return { ok: true } } },
    pnpm: { install: async () => { calls.push('pnpm'); return { ok: true, detail: '' } } },
    history: repo,
  })
  const res = await ctrl.rollbackManual('pkg-a')
  assert.equal(res.ok, true)
  assert.deepEqual(calls, ['market:op-1'])
  assert.equal(repo.entries.length, 2)
  assert.equal(repo.entries[0].note, '回退')
  assert.equal(repo.entries[0].to, '1.0.0')
  assert.ok(repo.entries[1].rolledBackAt !== undefined)
})

test('createRollbackController: 最新成功记录为直装（无 operationId）时不误借更早的市场操作 id', async () => {
  const repo = createHistoryRepository(createMemoryStore([
    { name: 'pkg-a', from: '2.0.0', to: '3.0.0', result: 'succeeded', trigger: 'manual', status: 'succeeded', finishedAt: '2026-12-01T12:00:00.000Z' },
    { name: 'pkg-a', from: '1.0.0', to: '2.0.0', operationId: 'op-old', result: 'succeeded', trigger: 'auto', status: 'succeeded', finishedAt: '2026-12-01T08:00:00.000Z' },
  ]))
  await repo.load()
  const calls = []
  const ctrl = createRollbackController({
    market: { rollback: async (id) => { calls.push('market:' + id); return { ok: true } } },
    pnpm: { install: async (name, ver) => { calls.push(`pnpm:${name}@${ver}`); return { ok: true, detail: 'ok' } } },
    history: repo,
  })
  const res = await ctrl.rollbackManual('pkg-a')
  assert.equal(res.ok, true)
  assert.deepEqual(calls, ['pnpm:pkg-a@2.0.0'])
})

test('createRollbackController: 市场拒绝回退时自动转直装兜底', async () => {
  const repo = createHistoryRepository(createMemoryStore([
    { name: 'pkg-a', from: '1.0.0', to: '2.0.0', operationId: 'op-1', result: 'succeeded', trigger: 'auto', status: 'succeeded', finishedAt: '2026-12-01T10:00:00.000Z' },
  ]))
  await repo.load()
  const calls = []
  const ctrl = createRollbackController({
    market: { rollback: async () => { calls.push('market'); return { ok: false, message: '过期' } } },
    pnpm: { install: async (n, v) => { calls.push(`pnpm:${n}@${v}`); return { ok: true, detail: 'ok' } } },
    history: repo,
  })
  const res = await ctrl.rollbackManual('pkg-a', '1.0.0')
  assert.equal(res.ok, true)
  assert.deepEqual(calls, ['market', 'pnpm:pkg-a@1.0.0'])
})

/** 回退的单元测试：只断言外部可观察的行为。 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { shouldAutoRollback } from '../lib/test/domain/rollback.js'
import { createRollbackController, executeRollbackChannel } from '../lib/test/app/rollback.js'
import { createHistoryRepository, createMemoryStore } from '../lib/test/domain/history.js'
import { createRunUpdate } from '../lib/test/app/update-flow.js'
import { UpdaterState } from '../lib/test/domain/state.js'
import { DEFAULT_CONFIG } from '../lib/test/shared/config.js'

test('自动回退需要三个条件同时成立', () => {
  assert.equal(shouldAutoRollback({ configAllows: true, broken: true, justUpdated: true }), true)
  assert.equal(shouldAutoRollback({ configAllows: false, broken: true, justUpdated: true }), false)
  assert.equal(shouldAutoRollback({ configAllows: true, broken: false, justUpdated: true }), false)
  assert.equal(shouldAutoRollback({ configAllows: true, broken: true, justUpdated: false }), false)
})

test('手动回退成功', async () => {
  const repo = createHistoryRepository(createMemoryStore([
    { name: 'pkg', from: '1.0.0', to: '1.1.0', operationId: 'op-1', result: 'succeeded', trigger: 'auto', status: 'succeeded', finishedAt: '2026-12-01T10:00:00.000Z' },
  ]))
  await repo.load()
  const ctrl = createRollbackController({
    market: { rollback: async () => ({ ok: true }), isBroken: async () => false },
    pnpm: { install: async () => ({ ok: true, detail: 'ok' }) },
    history: repo,
  })
  const out = await ctrl.rollbackManual('pkg')
  assert.equal(out.ok, true)
  assert.equal(repo.entries[0].trigger, 'manual')
})

test('回退失败带回原因', async () => {
  const repo = createHistoryRepository(createMemoryStore([
    { name: 'pkg', from: '1.0.0', to: '1.1.0', operationId: 'op-1', result: 'succeeded', trigger: 'auto', status: 'succeeded', finishedAt: '2026-12-01T10:00:00.000Z' },
  ]))
  await repo.load()
  const ctrl = createRollbackController({
    market: { rollback: async () => ({ ok: false, message: '没有上一版本' }), isBroken: async () => false },
    pnpm: { install: async () => ({ ok: false, detail: '直装失败' }) },
    history: repo,
  })
  const out = await ctrl.rollbackManual('pkg')
  assert.equal(out.ok, false)
  assert.match(out.message ?? '', /上一版本/)
})

test('回退接口抛错时记为失败而不是崩溃', async () => {
  const repo = createHistoryRepository(createMemoryStore([]))
  await repo.load()
  const ctrl = createRollbackController({
    market: { rollback: async () => { throw new Error('网络中断') }, isBroken: async () => true },
    pnpm: { install: async () => ({ ok: false, detail: 'fail' }) },
    history: repo,
  })
  const out = await ctrl.maybeAutoRollback({
    name: 'pkg',
    fromVersion: '1.0.0',
    failure: { code: 'X', message: '' },
    operationId: 'op-1',
    configAllows: true,
  })
  assert.equal(out?.result, 'failed')
  assert.match(out?.message ?? '', /网络中断/)
})

test('手动回退接口抛错时返回失败且不降级调用 pnpm 直装', async () => {
  const repo = createHistoryRepository(createMemoryStore([
    { name: 'pkg', from: '1.0.0', to: '1.1.0', operationId: 'op-1', result: 'succeeded', trigger: 'auto', status: 'succeeded', finishedAt: '2026-12-01T10:00:00.000Z' },
  ]))
  await repo.load()
  let pnpmCalls = 0
  const ctrl = createRollbackController({
    market: { rollback: async () => { throw new Error('网络中断') }, isBroken: async () => false },
    pnpm: { install: async () => { pnpmCalls += 1; return { ok: true, detail: 'ok' } } },
    history: repo,
  })
  const out = await ctrl.rollbackManual('pkg')
  assert.equal(out.ok, false)
  assert.match(out.message ?? '', /网络中断/)
  assert.equal(pnpmCalls, 0, 'market.rollback 抛错时严禁自动降级调用 pnpm.install')
})

test('插件未损坏时不自动回退', async () => {
  const repo = createHistoryRepository(createMemoryStore([]))
  await repo.load()
  const ctrl = createRollbackController({
    market: { rollback: async () => ({ ok: true }), isBroken: async () => false },
    pnpm: { install: async () => ({ ok: true, detail: 'ok' }) },
    history: repo,
  })
  const out = await ctrl.maybeAutoRollback({
    name: 'pkg',
    fromVersion: '1.0.0',
    failure: { code: 'X', message: '' },
    operationId: 'op-1',
    configAllows: true,
  })
  assert.equal(out, null)
})

test('插件损坏且配置允许时自动回退', async () => {
  const repo = createHistoryRepository(createMemoryStore([]))
  await repo.load()
  const ctrl = createRollbackController({
    market: { rollback: async () => ({ ok: true }), isBroken: async () => true },
    pnpm: { install: async () => ({ ok: true, detail: 'ok' }) },
    history: repo,
  })
  const out = await ctrl.maybeAutoRollback({
    name: 'pkg',
    fromVersion: '1.0.0',
    failure: { code: 'X', message: '' },
    operationId: 'op-1',
    configAllows: true,
  })
  assert.equal(out?.trigger, 'auto')
  assert.equal(out?.result, 'succeeded')
})

test('配置关闭自动回退时不动手', async () => {
  const repo = createHistoryRepository(createMemoryStore([]))
  await repo.load()
  const ctrl = createRollbackController({
    market: { rollback: async () => ({ ok: true }), isBroken: async () => true },
    pnpm: { install: async () => ({ ok: true, detail: 'ok' }) },
    history: repo,
  })
  const out = await ctrl.maybeAutoRollback({
    name: 'pkg',
    fromVersion: '1.0.0',
    failure: { code: 'X', message: '' },
    operationId: 'op-1',
    configAllows: false,
  })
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

test('createRollbackController: rollbackManual 按 finishedAt 显式倒序、排除回退记录并遵循 7 天窗口', async () => {
  const fixedNow = () => new Date('2026-12-02T12:00:00.000Z')
  // 故意乱序存放：旧记录在前、新记录在后，且夹杂「回退，重启 DSH 后生效」记录
  const repo = createHistoryRepository(createMemoryStore([
    { name: 'pkg-a', from: '0.8.0', to: '0.9.0', result: 'succeeded', trigger: 'auto', status: 'succeeded', finishedAt: '2026-10-10T10:00:00.000Z' },
    { name: 'pkg-a', from: '2.0.0', to: '1.0.0', result: 'succeeded', trigger: 'manual', status: 'restart-required', note: '回退，重启 DSH 后生效', finishedAt: '2026-12-02T10:00:00.000Z' },
    { name: 'pkg-a', from: '1.0.0', to: '2.0.0', operationId: 'op-new', result: 'succeeded', trigger: 'auto', status: 'succeeded', finishedAt: '2026-12-01T10:00:00.000Z' },
  ]))
  await repo.load()
  const calls = []
  const ctrl = createRollbackController({
    market: { rollback: async (id) => { calls.push('market:' + id); return { ok: true } } },
    pnpm: { install: async (n, v) => { calls.push('pnpm:' + n + '@' + v); return { ok: true, detail: 'ok' } } },
    history: repo,
    now: fixedNow,
  })

  // 超出 7 天窗口且 7 天内存在更近记录：拒绝回退到 0.8.0
  const expiredRes = await ctrl.rollbackManual('pkg-a', '0.8.0')
  assert.equal(expiredRes.ok, false)

  // 不指定版本时按 finishedAt 倒序命中最新合法记录（1.0.0，op-new），而非数组第 0 项或回退记录
  const latestRes = await ctrl.rollbackManual('pkg-a')
  assert.equal(latestRes.ok, true)
  assert.deepEqual(calls, ['market:op-new'])
})

test('executeRollbackChannel 返回所走通道 via（market / direct）', async () => {
  const viaMarket = await executeRollbackChannel(
    { market: { rollback: async () => ({ ok: true }) }, pnpm: { install: async () => ({ ok: true, detail: '' }) } },
    'pkg-a', '1.0.0', 'op-1',
  )
  assert.equal(viaMarket.ok, true)
  assert.equal(viaMarket.via, 'market')

  const viaDirectFallback = await executeRollbackChannel(
    { market: { rollback: async () => ({ ok: false, message: '过期' }) }, pnpm: { install: async () => ({ ok: true, detail: 'ok' }) } },
    'pkg-a', '1.0.0', 'op-1',
  )
  assert.equal(viaDirectFallback.ok, true)
  assert.equal(viaDirectFallback.via, 'direct')

  const viaDirectOnly = await executeRollbackChannel(
    { market: { rollback: async () => ({ ok: true }) }, pnpm: { install: async () => ({ ok: true, detail: 'ok' }) } },
    'pkg-a', '1.0.0', undefined,
  )
  assert.equal(viaDirectOnly.ok, true)
  assert.equal(viaDirectOnly.via, 'direct')
})

test('createRollbackController: 直装回退写「回退，重启 DSH 后生效」+ restart-required 并登记 manual 重启待办', async () => {
  const repo = createHistoryRepository(createMemoryStore([
    { name: 'pkg-a', from: '1.0.0', to: '2.0.0', operationId: 'op-1', result: 'succeeded', trigger: 'auto', status: 'succeeded', finishedAt: '2026-12-01T10:00:00.000Z' },
  ]))
  await repo.load()
  const registered = []
  const ctrl = createRollbackController({
    market: { rollback: async () => ({ ok: false, message: '过期' }) },
    pnpm: { install: async () => ({ ok: true, detail: 'ok' }) },
    history: repo,
    deferred: {
      register: async (input) => { registered.push(input); return null },
    },
    now: () => new Date('2026-12-02T10:00:00.000Z'),
  })

  const res = await ctrl.rollbackManual('pkg-a', '1.0.0')
  assert.equal(res.ok, true)
  assert.match(res.message ?? '', /重启 DSH 后生效/)
  assert.equal(repo.entries[0].note, '回退，重启 DSH 后生效')
  assert.equal(repo.entries[0].status, 'restart-required')
  assert.equal(repo.entries[0].needsRestart, true)
  assert.deepEqual(registered, [{ name: 'pkg-a', target: '1.0.0', source: 'restart', mode: 'manual' }])
})

test('createRollbackController: 市场回退成功不登记重启待办，也不附加重启提示', async () => {
  const repo = createHistoryRepository(createMemoryStore([
    { name: 'pkg-a', from: '1.0.0', to: '2.0.0', operationId: 'op-1', result: 'succeeded', trigger: 'auto', status: 'succeeded', finishedAt: '2026-12-01T10:00:00.000Z' },
  ]))
  await repo.load()
  const registered = []
  const ctrl = createRollbackController({
    market: { rollback: async () => ({ ok: true }) },
    pnpm: { install: async () => ({ ok: true, detail: 'ok' }) },
    history: repo,
    deferred: {
      register: async (input) => { registered.push(input); return null },
    },
    now: () => new Date('2026-12-02T10:00:00.000Z'),
  })

  const res = await ctrl.rollbackManual('pkg-a', '1.0.0')
  assert.equal(res.ok, true)
  assert.doesNotMatch(res.message ?? '', /重启 DSH 后生效/)
  assert.equal(repo.entries[0].note, '回退')
  assert.equal(repo.entries[0].status, 'succeeded')
  assert.deepEqual(registered, [])
})

test('createRunUpdate: 异常自动回退通过注入的 RollbackController.maybeAutoRollback 统一执行', async () => {
  const state = new UpdaterState({ ...DEFAULT_CONFIG, autoRollback: true, preferDirect: false })
  state.setSnapshot({
    checkedAt: '2026-12-02T00:00:00.000Z',
    total: 1,
    items: [{ name: 'pkg-z', source: 'npm', installed: '1.0.0', target: '2.0.0', held: false, heldUntil: null }],
  })
  const autoCalls = []
  const historyList = []
  const runUpdate = createRunUpdate({
    state,
    market: {
      detect: async () => state.snapshot,
      update: async () => ({
        name: 'pkg-z', operationId: 'op-z', from: '1.0.0', to: '2.0.0', result: 'failed',
        finishedAt: '2026-12-02T00:00:01.000Z',
        failure: { code: 'UPDATE_FAILED', message: 'boom' },
      }),
      operationState: async () => null,
      installedVersions: async () => ({}),
      waitReady: async () => true,
      rollback: async () => { throw new Error('应由注入的 rollback 控制器接管') },
      isBroken: async () => { throw new Error('应由注入的 rollback 控制器接管') },
    },
    pnpm: { install: async () => ({ ok: false, detail: 'fail' }) },
    profile: {
      workspaceFile: () => null,
      profileDirs: () => [],
      readBundles: () => null,
      readDependency: () => '1.0.0',
      hasPackage: () => true,
      restoreBundles: () => false,
      enablePlugin: async () => ({ ok: true }),
      disablePlugin: async () => ({ ok: true }),
      hostActions: () => { throw new Error('unused') },
    },
    history: {
      load: async () => historyList,
      append: async (e) => { historyList.unshift(e); return historyList },
      replace: async () => undefined,
    },
    deferred: {
      register: async () => null,
      drain: async () => null,
      drop: async () => undefined,
    },
    rollback: {
      maybeAutoRollback: async (input) => {
        autoCalls.push(input)
        return { name: input.name, trigger: 'auto', result: 'succeeded', finishedAt: '2026-12-02T00:00:02.000Z' }
      },
    },
    log: () => undefined,
  })

  const res = await runUpdate('pkg-z', 'auto')
  assert.equal(res.ok, false)
  assert.equal(autoCalls.length, 1)
  assert.equal(autoCalls[0].name, 'pkg-z')
  assert.equal(autoCalls[0].fromVersion, '1.0.0')
  assert.equal(autoCalls[0].operationId, 'op-z')
  assert.equal(autoCalls[0].configAllows, true)
  assert.match(res.note ?? '', /已自动回退到 1.0.0/)
})

/**
 * 更新编排的单元测试。
 *
 * 四类外部依赖（market / pnpm / profile / history）全部用内存桩替代，
 * 只断言编排做出的决定：走哪条路、何时排队、写什么历史。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { UpdaterState } from '../lib/test/state.js'
import { DEFAULT_CONFIG } from '../lib/test/config.js'
import { createRunUpdate, STALE_PENDING_MS } from '../lib/test/update-flow.js'
import { createDeferredQueue } from '../lib/test/deferred.js'

const ITEM = { name: 'dsh-pet', source: 'npm', installed: '1.0.0', target: '1.1.0', held: false, heldUntil: null }

function outcome(result, extra = {}) {
  return { name: 'dsh-pet', from: '1.0.0', to: '1.1.0', result, finishedAt: new Date().toISOString(), ...extra }
}

function setup(overrides = {}) {
  const state = new UpdaterState(DEFAULT_CONFIG)
  state.setSnapshot({ checkedAt: new Date().toISOString(), items: [{ ...ITEM }], total: 1 })
  const calls = { pnpm: [], restore: [], scheduled: [], workspace: 0, updates: 0 }
  const log = []
  const box = { current: null }
  const historyEntries = []
  const adapters = {
    market: {
      detect: async () => state.snapshot,
      update: async () => { calls.updates += 1; return outcome('succeeded') },
      operationState: async () => null,
      installedVersions: async () => ({}),
      waitReady: async () => true,
      rollback: async () => ({ ok: true }),
    },
    pnpm: {
      install: async (name, target) => { calls.pnpm.push([name, target]); return { ok: true, detail: 'stub' } },
    },
    profile: {
      workspaceFile: () => { calls.workspace += 1; return null },
      profileDirs: () => [],
      readBundles: () => null,
      restoreBundles: (expected, skip) => { calls.restore.push([expected, skip]); return true },
      enablePlugin: async () => {},
      disablePlugin: async () => {},
      hostActions: () => ({}),
    },
    history: {
      load: async () => historyEntries,
      append: async (entry) => { historyEntries.unshift(entry); return [...historyEntries] },
    },
  }
  Object.assign(adapters.market, overrides.market ?? {})
  Object.assign(adapters.pnpm, overrides.pnpm ?? {})
  Object.assign(adapters.profile, overrides.profile ?? {})
  Object.assign(adapters.history, overrides.history ?? {})
  const deferred = createDeferredQueue({
    drain: {
      read: () => box.current,
      write: (pending) => { box.current = pending },
      clear: () => { box.current = null },
    },
    restart: { register: async (name, target) => { calls.scheduled.push([name, target]); return null } },
  })
  const runUpdate = createRunUpdate({
    state,
    ...adapters,
    deferred,
    log: (message) => log.push(message),
  })
  return { state, runUpdate, calls, log, historyEntries, box }
}

test('市场更新成功：写历史、移出快照、不碰 pnpm', async () => {
  const { state, runUpdate, calls, historyEntries } = setup()
  const result = await runUpdate('dsh-pet')
  assert.equal(result.ok, true)
  assert.equal(calls.pnpm.length, 0)
  assert.equal(historyEntries.length, 1)
  assert.equal(historyEntries[0].trigger, 'manual')
  assert.equal(historyEntries[0].result, 'succeeded')
  assert.equal(state.history.length, 1)
  assert.deepEqual(state.snapshot.items, [])
})

test('市场排队：记录操作 id 并停住本轮，不写历史', async () => {
  const { runUpdate, box, historyEntries } = setup({
    market: { update: async () => outcome('deferred', { operationId: 'op1', note: '等会话空闲' }) },
  })
  const result = await runUpdate('dsh-pet', 'auto')
  assert.equal(result.halted, true)
  assert.equal(box.current.name, 'dsh-pet')
  assert.equal(box.current.operationId, 'op1')
  assert.equal(Number.isFinite(Date.parse(box.current.since)), true)
  assert.equal(historyEntries.length, 0)
})

test('市场失败时 pnpm 直装兜底，历史记为成功', async () => {
  const { runUpdate, calls, historyEntries } = setup({
    market: { update: async () => outcome('failed', { failure: { code: 'UPDATE_FAILED', message: '市场通道失败' } }) },
  })
  const result = await runUpdate('dsh-pet')
  assert.equal(result.ok, true)
  assert.match(result.message, /pnpm/)
  assert.deepEqual(calls.pnpm, [['dsh-pet', '1.1.0']])
  assert.equal(historyEntries[0].result, 'succeeded')
  assert.match(historyEntries[0].note, /pnpm/)
})

test('市场说没装时不走 pnpm 直装，只补回 bundles', async () => {
  const { runUpdate, calls, historyEntries } = setup({
    market: { update: async () => outcome('failed', { failure: { code: 'NOT_INSTALLED', message: '插件目录不存在' } }) },
    profile: { readBundles: () => ['dsh-pet'] },
  })
  const result = await runUpdate('dsh-pet')
  assert.equal(result.ok, false)
  assert.equal(calls.pnpm.length, 0)
  assert.deepEqual(calls.restore, [[['dsh-pet'], undefined]])
  assert.equal(historyEntries[0].result, 'failed')
})

test('bundle-in-use：排重启队列、保留停用状态、停住本轮', async () => {
  const { runUpdate, calls, historyEntries } = setup({
    market: { update: async () => outcome('failed', { failure: { code: 'bundle-in-use', message: '插件正在使用' } }) },
    pnpm: { install: async () => ({ ok: false, detail: 'locked' }) },
    profile: { readBundles: () => ['dsh-pet'] },
  })
  const result = await runUpdate('dsh-pet')
  assert.equal(result.halted, true)
  assert.deepEqual(calls.scheduled, [['dsh-pet', '1.1.0']])
  assert.deepEqual(calls.restore, [[['dsh-pet'], 'dsh-pet']])
  assert.equal(historyEntries[0].result, 'failed')
})

test('市场忙：不排重启，halted 让整轮停下', async () => {
  const { runUpdate } = setup({
    market: { update: async () => outcome('failed', { failure: { code: 'OPERATION_BUSY', message: '市场忙' } }) },
    pnpm: { install: async () => ({ ok: false, detail: 'locked' }) },
  })
  const result = await runUpdate('dsh-pet')
  assert.equal(result.halted, true)
})

test('新鲜排队登记：直接拦下，不再打市场', async () => {
  const { runUpdate, calls, box } = setup()
  box.current = { name: 'other', operationId: 'op9', from: '1', to: '2', note: '排队中', since: new Date().toISOString() }
  const result = await runUpdate('dsh-pet')
  assert.equal(result.ok, false)
  assert.equal(result.halted, true)
  assert.equal(calls.updates, 0)
})

test('过期排队登记：清掉后继续更新', async () => {
  const { runUpdate, calls, box, log } = setup()
  box.current = {
    name: 'other', operationId: 'op9', from: '1', to: '2', note: '排队中',
    since: new Date(Date.now() - STALE_PENDING_MS - 1000).toISOString(),
  }
  const result = await runUpdate('dsh-pet')
  assert.equal(result.ok, true)
  assert.equal(box.current, null)
  assert.equal(calls.updates, 1)
  assert.ok(log.some((line) => line.includes('过期')))
})

test('暂缓版本：找不到 profile 文件时记日志但不阻断', async () => {
  const { state, runUpdate, calls, log } = setup()
  state.setSnapshot({ checkedAt: new Date().toISOString(), items: [{ ...ITEM, held: true }], total: 1 })
  const result = await runUpdate('dsh-pet')
  assert.equal(result.ok, true)
  assert.equal(calls.workspace, 1)
  assert.ok(log.some((line) => line.includes('豁免跳过')))
})

test('成功路径也会补回被市场摘掉的 bundles', async () => {
  const { runUpdate, calls, log } = setup({ profile: { readBundles: () => ['dsh-pet'] } })
  await runUpdate('dsh-pet')
  assert.deepEqual(calls.restore, [[['dsh-pet'], undefined]])
  assert.ok(log.some((line) => line.includes('补回')))
})

test('不在快照里的插件直接拒绝', async () => {
  const { runUpdate } = setup()
  const result = await runUpdate('ghost')
  assert.equal(result.ok, false)
})

test('history 适配器收到当前触发来源', async () => {
  const { runUpdate, historyEntries } = setup()
  await runUpdate('dsh-pet', 'auto')
  assert.equal(historyEntries[0].trigger, 'auto')
})
test('成功：outcome 带状态、已装版本、耗时与触发来源', async () => {
  const { runUpdate, historyEntries } = setup()
  const result = await runUpdate('dsh-pet', 'restart-resume')
  assert.equal(result.ok, true)
  assert.equal(result.status, 'succeeded')
  assert.equal(result.failureCode, undefined)
  assert.equal(result.needsRestart, false)
  assert.equal(result.installedVersion, '1.1.0')
  assert.equal(typeof result.durationMs, 'number')
  assert.equal(result.trigger, 'restart-resume')
  // 控制台历史与播报读同一条记录：字段名与值完全一致。
  assert.equal(historyEntries[0].status, result.status)
  assert.equal(historyEntries[0].installedVersion, result.installedVersion)
  assert.equal(historyEntries[0].durationMs, result.durationMs)
})

test('可重试失败：状态为 retryable，带失败码并停住本轮', async () => {
  const { runUpdate, historyEntries } = setup({
    market: { update: async () => outcome('failed', { failure: { code: 'OPERATION_BUSY', message: '市场忙' } }) },
    pnpm: { install: async () => ({ ok: false, detail: 'locked' }) },
  })
  const result = await runUpdate('dsh-pet')
  assert.equal(result.ok, false)
  assert.equal(result.status, 'retryable')
  assert.equal(result.failureCode, 'OPERATION_BUSY')
  assert.equal(result.needsRestart, false)
  assert.equal(result.installedVersion, '1.0.0')
  assert.equal(result.halted, true)
  assert.equal(historyEntries[0].status, 'retryable')
  assert.equal(historyEntries[0].failureCode, 'OPERATION_BUSY')
})

test('需重启：bundle-in-use 记为 restart-required 并排进重启队列', async () => {
  const { runUpdate, calls, historyEntries } = setup({
    market: { update: async () => outcome('failed', { failure: { code: 'bundle-in-use', message: '插件正在使用' } }) },
    pnpm: { install: async () => ({ ok: false, detail: 'locked' }) },
  })
  const result = await runUpdate('dsh-pet', 'auto')
  assert.equal(result.ok, false)
  assert.equal(result.status, 'restart-required')
  assert.equal(result.needsRestart, true)
  assert.equal(result.failureCode, 'bundle-in-use')
  assert.equal(result.halted, true)
  assert.deepEqual(calls.scheduled, [['dsh-pet', '1.1.0']])
  assert.equal(historyEntries[0].status, 'restart-required')
  assert.equal(historyEntries[0].needsRestart, true)
})

test('永久失败：状态为 permanent，不停整轮', async () => {
  const { runUpdate, historyEntries } = setup({
    market: { update: async () => outcome('failed', { failure: { code: 'UPDATE_FAILED', message: '包装不上' } }) },
    pnpm: { install: async () => ({ ok: false, detail: 'locked' }) },
  })
  const result = await runUpdate('dsh-pet', 'auto')
  assert.equal(result.ok, false)
  assert.equal(result.status, 'permanent')
  assert.equal(result.failureCode, 'UPDATE_FAILED')
  assert.equal(result.needsRestart, false)
  assert.equal(result.installedVersion, '1.0.0')
  assert.equal(result.halted, false)
  assert.equal(historyEntries[0].status, 'permanent')
})

test('需重装：NOT_INSTALLED 走 pnpm 重装，成功后历史记为成功', async () => {
  const reinstalled = []
  const { runUpdate, calls, historyEntries } = setup({
    market: { update: async () => outcome('failed', { failure: { code: 'NOT_INSTALLED', message: '插件目录不存在' } }) },
    pnpm: { reinstall: async (name, target) => { reinstalled.push([name, target]); return { ok: true, detail: 'stub' } } },
  })
  const result = await runUpdate('dsh-pet')
  assert.deepEqual(reinstalled, [['dsh-pet', '1.1.0']])
  assert.equal(calls.pnpm.length, 0, '重装不该再走普通直装')
  assert.equal(result.ok, true)
  assert.match(result.message, /重装/)
  assert.equal(historyEntries[0].result, 'succeeded')
})

test('需重装：重装失败记为 reinstall-required，不是永久失败', async () => {
  const { runUpdate, historyEntries } = setup({
    market: { update: async () => outcome('failed', { failure: { code: 'NOT_INSTALLED', message: '插件目录不存在' } }) },
    pnpm: { reinstall: async () => ({ ok: false, detail: 'store 里也没有这个版本' }) },
  })
  const result = await runUpdate('dsh-pet')
  assert.equal(result.ok, false)
  assert.equal(result.status, 'reinstall-required')
  assert.equal(result.failureCode, 'NOT_INSTALLED')
  assert.equal(result.needsRestart, false)
  assert.equal(historyEntries[0].status, 'reinstall-required')
})



/**
 * UpdateScheduler 与 PolicyRepository 集成测试。
 *
 * 覆盖：
 * 1. tick 与 updateAll 跳过 manualOnly / skipVersion 插件且不写入刷屏历史；
 * 2. maybeAutoRestartAfterBatch 排除被策略跳过的插件，避免卡死 pending；
 * 3. refresh / tick 检测出更高版本时自动失效 skipVersion 并落盘；
 * 4. 单条手动 update 可突破策略限制，成功后自动清除 skipVersion 并保留 manualOnly。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { UpdaterState } from '../lib/test/domain/state.js'
import { createMemoryPolicyStore, createPolicyRepository } from '../lib/test/domain/policy.js'
import { DEFAULT_CONFIG } from '../lib/test/shared/config.js'
import { createUpdateScheduler } from '../lib/test/app/scheduler.js'

const ITEM_A = { name: 'pkg-a', source: 'npm', installed: '1.0.0', target: '1.1.0', held: false, heldUntil: null }
const ITEM_B = { name: 'pkg-b', source: 'npm', installed: '2.0.0', target: '2.1.0', held: false, heldUntil: null }
const ITEM_C = { name: 'pkg-c', source: 'npm', installed: '3.0.0', target: '3.1.0', held: false, heldUntil: null }

async function makeHarness({ items = [ITEM_A, ITEM_B, ITEM_C], initialPolicies = {}, config = {}, restartState = null, runUpdate } = {}) {
  const state = new UpdaterState({ ...DEFAULT_CONFIG, autoUpdate: true, allowRestart: true, ...config })
  state.setSnapshot({ checkedAt: '2026-12-02T01:00:00.000Z', total: items.length, items })

  const policyRepo = createPolicyRepository(createMemoryPolicyStore(initialPolicies))
  await policyRepo.load()

  const calls = { runUpdate: [], advanceRestart: [], historyAppends: 0 }
  let currentRestart = restartState

  const scheduler = createUpdateScheduler({
    state,
    market: {
      detect: async () => ({
        checkedAt: '2026-12-02T02:00:00.000Z',
        total: state.snapshot.items.length,
        items: [...state.snapshot.items],
      }),
    },
    history: {
      get entries() { return [] },
      pruneIfDue: async () => 0,
      markEffective: async () => false,
      lastAttemptAt: () => null,
    },
    policies: policyRepo,
    coordinator: {
      settleDrain: async () => false,
      advanceRestart: async (waitForReady) => { calls.advanceRestart.push(waitForReady) },
      forceRestart: async () => currentRestart,
      dismissRestart: async () => false,
      restartPending: async () => currentRestart,
    },
    runUpdate: runUpdate ?? (async (name, trigger) => {
      calls.runUpdate.push([name, trigger])
      const target = state.snapshot.items.find(i => i.name === name)?.target ?? ''
      state.setSnapshot({ ...state.snapshot, items: state.snapshot.items.filter(i => i.name !== name) })
      return {
        ok: true,
        name,
        from: '1.0.0',
        to: target,
        installedVersion: target,
        result: 'succeeded',
        status: 'succeeded',
        trigger,
        finishedAt: '2026-12-02T02:00:00.000Z',
      }
    }),
    bootStartedAt: () => '2026-12-02T00:00:00.000Z',
    now: () => new Date(2026, 11, 2, 12, 0, 0).getTime(),
    log: () => {},
    onError: () => {},
  })

  return {
    state,
    policyRepo,
    scheduler,
    calls,
    setRestartState: (next) => { currentRestart = next },
  }
}

test('tick 与 updateAll 均跳过 manualOnly 与命中 skipVersion 的插件，不调用 runUpdate', async () => {
  const h1 = await makeHarness({
    initialPolicies: {
      'pkg-a': { manualOnly: true },
      'pkg-b': { skipVersion: '2.1.0' },
    },
  })
  await h1.scheduler.tick()
  assert.deepEqual(h1.calls.runUpdate, [['pkg-c', 'auto']])
  assert.deepEqual(h1.state.snapshot.items.map(i => i.name), ['pkg-a', 'pkg-b'])

  const h2 = await makeHarness({
    initialPolicies: {
      'pkg-a': { manualOnly: true },
      'pkg-b': { skipVersion: '2.1.0' },
    },
  })
  const res = await h2.scheduler.updateAll()
  assert.deepEqual(res, { ok: true, done: 1 })
  assert.deepEqual(h2.calls.runUpdate, [['pkg-c', 'manual']])
})

test('maybeAutoRestartAfterBatch 排除被策略跳过的插件，不卡在 pending', async () => {
  const h = await makeHarness({
    items: [ITEM_A, ITEM_B, ITEM_C],
    initialPolicies: {
      'pkg-a': { manualOnly: true },
      'pkg-b': { skipVersion: '2.1.0' },
    },
    restartState: {
      phase: 'pending',
      packageName: 'pkg-c',
      target: '3.1.0',
      source: 'restart',
      mode: 'auto',
      since: '2026-12-02T01:30:00.000Z',
      attempts: 0,
      updatedAt: '2026-12-02T01:30:00.000Z',
    },
  })

  await h.scheduler.tick()
  assert.deepEqual(h.calls.runUpdate, [['pkg-c', 'auto']])
  assert.deepEqual(h.calls.advanceRestart, [false])
})

test('detect 刷新快照后自动对账：发现高于 skipVersion 的新版本时自动清除并放行', async () => {
  const h = await makeHarness({
    items: [{ ...ITEM_B, target: '2.1.1' }],
    initialPolicies: {
      'pkg-b': { skipVersion: '2.1.0' },
    },
  })

  await h.scheduler.refresh()
  assert.equal(h.policyRepo.get('pkg-b'), undefined)

  // 同样在 tick 路径：先跳过 2.1.0，再出现 2.1.1 时自动清除并执行自动更新
  const h2 = await makeHarness({
    items: [{ ...ITEM_B, target: '2.1.1' }],
    initialPolicies: {
      'pkg-b': { skipVersion: '2.1.0' },
    },
  })
  await h2.scheduler.tick()
  assert.equal(h2.policyRepo.get('pkg-b'), undefined)
  assert.deepEqual(h2.calls.runUpdate, [['pkg-b', 'auto']])
})

test('单条手动 update 可突破 manualOnly/skipVersion，且成功或 restart-required 后清除 skipVersion 保留 manualOnly', async () => {
  const h = await makeHarness({
    items: [ITEM_A, ITEM_B],
    initialPolicies: {
      'pkg-a': { manualOnly: true, skipVersion: '1.1.0' },
      'pkg-b': { skipVersion: '2.1.0' },
    },
    runUpdate: async (name, trigger) => {
      const target = name === 'pkg-a' ? '1.1.0' : '2.1.0'
      const status = name === 'pkg-a' ? 'succeeded' : 'restart-required'
      return {
        ok: true,
        name,
        from: '1.0.0',
        to: target,
        installedVersion: target,
        result: 'succeeded',
        status,
        trigger,
        finishedAt: '2026-12-02T02:00:00.000Z',
      }
    },
  })

  const r1 = await h.scheduler.update('pkg-a')
  assert.equal(r1.ok, true)
  assert.deepEqual(h.policyRepo.get('pkg-a'), { manualOnly: true })

  const r2 = await h.scheduler.update('pkg-b')
  assert.equal(r2.ok, true)
  assert.equal(h.policyRepo.get('pkg-b'), undefined)
})

test('大版本护栏：tick、updateAll 与 maybeAutoRestartAfterBatch 均跳过未放行的大版本升级', async () => {
  const majorItem = { name: 'pkg-major', source: 'npm', installed: '1.2.0', target: '2.0.0', held: false, heldUntil: null }
  const h1 = await makeHarness({
    items: [ITEM_A, majorItem],
    restartState: {
      phase: 'pending',
      packageName: 'pkg-a',
      target: '1.1.0',
      source: 'restart',
      mode: 'auto',
      since: '2026-12-02T01:30:00.000Z',
      attempts: 0,
      updatedAt: '2026-12-02T01:30:00.000Z',
    },
  })
  await h1.scheduler.tick()
  assert.deepEqual(h1.calls.runUpdate, [['pkg-a', 'auto']])
  assert.deepEqual(h1.state.snapshot.items.map(i => i.name), ['pkg-major'])
  // 未放行大版本不得阻挡自动重启收口
  assert.deepEqual(h1.calls.advanceRestart, [false])

  const h2 = await makeHarness({ items: [ITEM_A, majorItem] })
  const res = await h2.scheduler.updateAll()
  assert.deepEqual(res, { ok: true, done: 1 })
  assert.deepEqual(h2.calls.runUpdate, [['pkg-a', 'manual']])
})

test('大版本护栏：单条 update 未确认返回 requiresMajorConfirm；确认后先落盘放行，失败重试免重复确认，成功后自动清理', async () => {
  const majorItem = { name: 'pkg-major', source: 'npm', installed: '1.2.0', target: '2.0.0', held: false, heldUntil: null }
  let shouldFail = true
  let approvedBeforeRun = null

  const h = await makeHarness({
    items: [majorItem],
    runUpdate: async (name, trigger) => {
      h.calls.runUpdate.push([name, trigger])
      approvedBeforeRun = h.policyRepo.get(name)?.approvedMajorVersion ?? null
      if (shouldFail) {
        return {
          ok: false,
          name,
          from: '1.2.0',
          to: '2.0.0',
          result: 'failed',
          status: 'retryable',
          trigger,
          message: '网络超时',
          finishedAt: '2026-12-02T02:00:00.000Z',
        }
      }
      h.state.setSnapshot({ ...h.state.snapshot, items: [] })
      return {
        ok: true,
        name,
        from: '1.2.0',
        to: '2.0.0',
        installedVersion: '2.0.0',
        result: 'succeeded',
        status: 'succeeded',
        trigger,
        finishedAt: '2026-12-02T02:01:00.000Z',
      }
    },
  })

  // 1. 未传 confirmMajor -> 拦截且不调用 runUpdate
  const blocked = await h.scheduler.update('pkg-major')
  assert.equal(blocked.ok, false)
  assert.equal(blocked.requiresMajorConfirm, true)
  assert.ok(typeof blocked.message === 'string' && blocked.message.length > 0)
  assert.deepEqual(h.calls.runUpdate, [])

  // 2. 传 confirmMajor: true -> 先落盘 approveMajor 再执行 runUpdate；网络失败后仍保留放行记录
  const firstTry = await h.scheduler.update('pkg-major', { confirmMajor: true })
  assert.equal(approvedBeforeRun, 2, '必须在调用 runUpdate 之前落盘 approvedMajorVersion')
  assert.equal(firstTry.ok, false)
  assert.deepEqual(h.policyRepo.get('pkg-major'), { approvedMajorVersion: 2 })

  // 3. 重试同一大版本无需再传 confirmMajor；成功后自动清理 approvedMajorVersion
  shouldFail = false
  const retry = await h.scheduler.update('pkg-major')
  assert.equal(retry.ok, true)
  assert.equal(h.policyRepo.get('pkg-major'), undefined)
  assert.deepEqual(h.calls.runUpdate, [['pkg-major', 'manual'], ['pkg-major', 'manual']])
})

test('大版本护栏：已放行 2 但新出现 3.0.0 时重新拦截；manualOnly 遇大版本同样需要二次确认', async () => {
  const major3 = { name: 'pkg-bump', source: 'npm', installed: '1.0.0', target: '3.0.0', held: false, heldUntil: null }
  const manualMajor = { name: 'pkg-manual', source: 'npm', installed: '1.0.0', target: '2.0.0', held: false, heldUntil: null }

  const h = await makeHarness({
    items: [major3, manualMajor],
    initialPolicies: {
      'pkg-bump': { approvedMajorVersion: 2 },
      'pkg-manual': { manualOnly: true },
    },
  })

  // 已放行 2 但目标为 3.0.0 -> 重新拦截
  const rBump = await h.scheduler.update('pkg-bump')
  assert.equal(rBump.ok, false)
  assert.equal(rBump.requiresMajorConfirm, true)

  // manualOnly 插件遇未放行大版本 -> 仍须二次确认
  const rManualBlocked = await h.scheduler.update('pkg-manual')
  assert.equal(rManualBlocked.ok, false)
  assert.equal(rManualBlocked.requiresMajorConfirm, true)
  assert.deepEqual(h.calls.runUpdate, [])

  // 确认后更新成功 -> 清理 approvedMajorVersion 但保留 manualOnly
  const rManualOk = await h.scheduler.update('pkg-manual', { confirmMajor: true })
  assert.equal(rManualOk.ok, true)
  assert.deepEqual(h.policyRepo.get('pkg-manual'), { manualOnly: true })
  assert.deepEqual(h.calls.runUpdate, [['pkg-manual', 'manual']])
})

test('策略清理边界：直装失败 restart-required 或市场 deferred 排队时保留 approvedMajorVersion 与 skipVersion，仅 result=succeeded 清理', async () => {
  const lockedMajor = { name: 'pkg-lock', source: 'npm', installed: '1.0.0', target: '2.0.0', held: false, heldUntil: null }
  const queuedMajor = { name: 'pkg-queue', source: 'npm', installed: '1.0.0', target: '2.0.0', held: false, heldUntil: null }
  let mode = 'lock-fail'

  const h = await makeHarness({
    items: [lockedMajor, queuedMajor],
    initialPolicies: {
      'pkg-lock': { manualOnly: true, skipVersion: '2.0.0', approvedMajorVersion: 2 },
      'pkg-queue': { skipVersion: '2.0.0', approvedMajorVersion: 2 },
    },
    runUpdate: async (name, trigger) => {
      if (mode === 'lock-fail') {
        return {
          ok: false,
          halted: true,
          name,
          from: '1.0.0',
          to: '2.0.0',
          result: 'failed',
          status: 'restart-required',
          trigger,
          message: '文件被占用，需重启后补装',
          finishedAt: '2026-12-02T02:00:00.000Z',
        }
      }
      if (mode === 'deferred') {
        return {
          ok: true,
          halted: true,
          name,
          from: '1.0.0',
          to: '2.0.0',
          result: 'deferred',
          status: 'deferred',
          trigger,
          message: '已排入市场队列',
          finishedAt: '2026-12-02T02:01:00.000Z',
        }
      }
      return {
        ok: true,
        name,
        from: '1.0.0',
        to: '2.0.0',
        installedVersion: '2.0.0',
        result: 'succeeded',
        status: 'restart-required',
        trigger,
        finishedAt: '2026-12-02T02:02:00.000Z',
      }
    },
  })

  // 1. 直装遇文件占用失败（result: 'failed', status: 'restart-required'）-> 不得误清
  const lockRes = await h.scheduler.update('pkg-lock')
  assert.equal(lockRes.ok, false)
  assert.deepEqual(h.policyRepo.get('pkg-lock'), {
    manualOnly: true,
    skipVersion: '2.0.0',
    approvedMajorVersion: 2,
  })

  // 2. 市场排队（result: 'deferred', ok: true）-> 不得误清
  mode = 'deferred'
  const queueRes = await h.scheduler.update('pkg-queue')
  assert.equal(queueRes.ok, true)
  assert.deepEqual(h.policyRepo.get('pkg-queue'), {
    skipVersion: '2.0.0',
    approvedMajorVersion: 2,
  })

  // 3. 真正装上（result: 'succeeded'，即便 status 为 restart-required）-> 清理 skipVersion 与 approvedMajorVersion，保留 manualOnly
  mode = 'succeeded'
  const okLock = await h.scheduler.update('pkg-lock')
  assert.equal(okLock.ok, true)
  assert.deepEqual(h.policyRepo.get('pkg-lock'), { manualOnly: true })

  const okQueue = await h.scheduler.update('pkg-queue')
  assert.equal(okQueue.ok, true)
  assert.equal(h.policyRepo.get('pkg-queue'), undefined)
})

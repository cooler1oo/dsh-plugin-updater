/**
 * UpdateScheduler 深模块单元测试。
 *
 * 覆盖串行互斥、手动/自动解耦、分阶段跨重启无条件收尾、活动时段与 30 分钟冷却期、
 * 一键重启与忽略待办。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { UpdaterState } from '../lib/test/domain/state.js'
import { DEFAULT_CONFIG } from '../lib/test/shared/config.js'
import { createUpdateScheduler } from '../lib/test/app/scheduler.js'

const ITEM_A = { name: 'pkg-a', source: 'npm', installed: '1.0.0', target: '1.1.0', held: false, heldUntil: null }
const ITEM_B = { name: 'pkg-b', source: 'npm', installed: '2.0.0', target: '2.1.0', held: false, heldUntil: null }

function makeScheduler(overrides = {}) {
  const state = new UpdaterState({ ...DEFAULT_CONFIG, ...(overrides.config ?? {}) })
  if (overrides.items !== undefined) {
    state.setSnapshot({ checkedAt: '2026-12-02T01:00:00.000Z', total: overrides.items.length, items: overrides.items })
  }
  const calls = {
    detect: 0,
    runUpdate: [],
    settleDrain: 0,
    advanceRestart: [],
    forceRestart: 0,
    dismissRestart: 0,
    pruneIfDue: 0,
    markEffective: 0,
    logs: [],
    errors: [],
  }
  let restartState = overrides.restartState ?? null
  const attemptMap = new Map(overrides.attempts ?? [])
  const historyEntries = overrides.historyEntries ?? []

  const scheduler = createUpdateScheduler({
    state,
    market: {
      detect: overrides.detect ?? (async () => {
        calls.detect += 1
        return { checkedAt: '2026-12-02T02:00:00.000Z', total: state.snapshot.items.length, items: [...state.snapshot.items] }
      }),
    },
    history: {
      get entries() { return historyEntries },
      pruneIfDue: async () => { calls.pruneIfDue += 1; return 0 },
      markEffective: async () => { calls.markEffective += 1; return false },
      lastAttemptAt: (name, target) => attemptMap.get(`${name}@${target}`) ?? null,
    },
    coordinator: {
      settleDrain: async () => { calls.settleDrain += 1; return false },
      advanceRestart: async (waitForReady) => { calls.advanceRestart.push(waitForReady) },
      forceRestart: overrides.forceRestart ?? (async () => {
        calls.forceRestart += 1
        if (restartState === null) return null
        return { ...restartState, phase: 'relaunching' }
      }),
      dismissRestart: overrides.dismissRestart ?? (async () => {
        calls.dismissRestart += 1
        if (restartState === null) return false
        restartState = null
        return true
      }),
      restartPending: async () => restartState,
    },
    runUpdate: overrides.runUpdate ?? (async (name, trigger) => {
      calls.runUpdate.push([name, trigger])
      state.setSnapshot({ ...state.snapshot, items: state.snapshot.items.filter(i => i.name !== name) })
      return { ok: true, name, from: '1.0.0', to: '1.1.0', result: 'succeeded', status: 'succeeded', trigger, finishedAt: '2026-12-02T02:00:00.000Z' }
    }),
    bootStartedAt: () => '2026-12-02T00:00:00.000Z',
    now: overrides.now ?? (() => new Date(2026, 11, 2, 12, 0, 0).getTime()),
    log: (m) => calls.logs.push(m),
    onError: (where, err) => calls.errors.push([where, err]),
  })

  return {
    state,
    scheduler,
    calls,
    setRestartState: (next) => { restartState = next },
  }
}

test('串行互斥：手动 update 进行中时，再次 update / updateAll 返回友好提示，后台 tick 静默跳过', async () => {
  let releaseFirst
  const firstEntered = new Promise(resolve => { releaseFirst = resolve })
  let finishFirst
  const firstDone = new Promise(resolve => { finishFirst = resolve })

  const { scheduler, calls } = makeScheduler({
    items: [ITEM_A, ITEM_B],
    runUpdate: async (name, trigger) => {
      calls.runUpdate.push([name, trigger])
      if (calls.runUpdate.length === 1) {
        releaseFirst()
        await firstDone
      }
      return { ok: true, name, from: '1.0.0', to: '1.1.0', result: 'succeeded', status: 'succeeded', trigger, finishedAt: '2026-12-02T02:00:00.000Z' }
    },
  })

  const p1 = scheduler.update('pkg-a')
  await firstEntered

  const busyUpdate = await scheduler.update('pkg-b')
  assert.equal(busyUpdate.ok, false)
  assert.equal(busyUpdate.message, '当前正在执行更新，请稍候')

  const busyAll = await scheduler.updateAll()
  assert.equal(busyAll.ok, false)
  assert.equal(busyAll.done, 0)
  assert.equal(busyAll.message, '当前正在执行更新，请稍候')

  // dismissRestart 同样受互斥锁保护，撞锁返回友好提示且不调用 coordinator
  const busyDismiss = await scheduler.dismissRestart()
  assert.equal(busyDismiss.ok, false)
  assert.equal(busyDismiss.message, '当前正在执行更新，请稍候')
  assert.equal(calls.dismissRestart, 0)

  // 后台 tick 撞锁应静默跳过，不触发 detect
  await scheduler.tick()
  assert.equal(calls.detect, 0)

  finishFirst()
  const r1 = await p1
  assert.equal(r1.ok, true)
  assert.deepEqual(calls.runUpdate, [['pkg-a', 'manual']])
})

test('手动与自动解耦：手动 update 与 updateAll 结束后不自动触发重启', async () => {
  const { scheduler, calls } = makeScheduler({
    items: [ITEM_A, ITEM_B],
    config: { allowRestart: true, autoUpdate: true },
    restartState: {
      phase: 'pending',
      packageName: 'pkg-a',
      target: '1.1.0',
      source: 'restart',
      mode: 'manual',
      since: '2026-12-02T01:00:00.000Z',
      attempts: 0,
      updatedAt: '2026-12-02T01:00:00.000Z',
    },
  })

  const r1 = await scheduler.update('pkg-a')
  assert.equal(r1.ok, true)
  assert.equal(calls.advanceRestart.length, 0)

  const r2 = await scheduler.updateAll()
  assert.equal(r2.ok, true)
  assert.equal(r2.done, 1)
  assert.equal(calls.advanceRestart.length, 0)
})

test('分阶段重启推进：已跨重启的收尾阶段无条件推进，不受 activeWindow / autoUpdate / allowRestart 阻挡', async () => {
  for (const phase of ['stopping', 'relaunching', 'updating', 'reenabling']) {
    const { scheduler, calls } = makeScheduler({
      config: { activeWindow: '08:00-23:00', autoUpdate: false, allowRestart: false },
      // 凌晨 03:00，落在活动时段外
      now: () => new Date(2026, 11, 2, 3, 0, 0).getTime(),
      restartState: {
        phase,
        packageName: 'pkg-a',
        target: '1.1.0',
        source: 'restart',
        mode: 'manual',
        since: '2026-12-02T01:00:00.000Z',
        attempts: 0,
        updatedAt: '2026-12-02T01:00:00.000Z',
      },
    })

    await scheduler.tick()
    assert.equal(calls.pruneIfDue, 1, `${phase} 应先清理历史`)
    assert.equal(calls.markEffective, 1, `${phase} 应先做重启改口`)
    assert.deepEqual(calls.advanceRestart, [false], `${phase} 必须无条件推进收尾`)
    assert.equal(calls.detect, 0, '活动时段外不进入新检测')
  }
})

test('活动时段外不触发 pending 重启，也不执行检测与自动更新', async () => {
  const { scheduler, calls } = makeScheduler({
    items: [ITEM_A],
    config: { activeWindow: '08:00-23:00', autoUpdate: true, allowRestart: true },
    now: () => new Date(2026, 11, 2, 3, 0, 0).getTime(),
    restartState: {
      phase: 'pending',
      packageName: 'pkg-a',
      target: '1.1.0',
      source: 'restart',
      mode: 'auto',
      since: '2026-12-02T01:00:00.000Z',
      attempts: 0,
      updatedAt: '2026-12-02T01:00:00.000Z',
    },
  })

  await scheduler.tick()
  assert.equal(calls.pruneIfDue, 1)
  assert.equal(calls.markEffective, 1)
  assert.equal(calls.advanceRestart.length, 0)
  assert.equal(calls.detect, 0)
  assert.equal(calls.runUpdate.length, 0)
})

test('后台 tick 自动更新跳过 30 分钟冷却期内项目，整批装完后仅推进 mode=auto 的 pending 重启', async () => {
  const nowMs = new Date(2026, 11, 2, 12, 0, 0).getTime()
  const { scheduler, calls } = makeScheduler({
    items: [ITEM_A, ITEM_B],
    config: { activeWindow: '08:00-23:00', autoUpdate: true, allowRestart: true },
    now: () => nowMs,
    // pkg-b 在 10 分钟前刚尝试过，处于 30 分钟冷静期内
    attempts: [['pkg-b@2.1.0', nowMs - 10 * 60_000]],
    restartState: {
      phase: 'pending',
      packageName: 'pkg-a',
      target: '1.1.0',
      source: 'restart',
      mode: 'auto',
      since: '2026-12-02T01:00:00.000Z',
      attempts: 0,
      updatedAt: '2026-12-02T01:00:00.000Z',
    },
  })

  await scheduler.tick()
  // pkg-a 被自动更新，pkg-b 在冷静期内跳过
  assert.deepEqual(calls.runUpdate, [['pkg-a', 'auto']])
  // pkg-a 已从快照移出，pkg-b 处于冷静期不算阻塞项，因此触发自动重启
  assert.deepEqual(calls.advanceRestart, [false])
})

test('后台 tick 结束后，若待重启模式为 manual 或存在未冷却阻塞项，不自动重启', async () => {
  const nowMs = new Date(2026, 11, 2, 12, 0, 0).getTime()

  // 场景 1：mode === 'manual'
  const manualCase = makeScheduler({
    items: [],
    config: { activeWindow: '08:00-23:00', autoUpdate: true, allowRestart: true },
    now: () => nowMs,
    restartState: {
      phase: 'pending',
      packageName: 'pkg-a',
      target: '1.1.0',
      source: 'restart',
      mode: 'manual',
      since: '2026-12-02T01:00:00.000Z',
      attempts: 0,
      updatedAt: '2026-12-02T01:00:00.000Z',
    },
  })
  await manualCase.scheduler.tick()
  assert.equal(manualCase.calls.advanceRestart.length, 0)

  // 场景 2：mode === 'auto' 但仍有未冷却的阻塞项（例如第一项 halted 导致第二项未执行）
  const blockedCase = makeScheduler({
    items: [ITEM_A, ITEM_B],
    config: { activeWindow: '08:00-23:00', autoUpdate: true, allowRestart: true },
    now: () => nowMs,
    restartState: {
      phase: 'pending',
      packageName: 'pkg-a',
      target: '1.1.0',
      source: 'restart',
      mode: 'auto',
      since: '2026-12-02T01:00:00.000Z',
      attempts: 0,
      updatedAt: '2026-12-02T01:00:00.000Z',
    },
    runUpdate: async (name, trigger) => ({
      ok: false, halted: true, name, from: '1.0.0', to: '1.1.0',
      result: 'failed', status: 'retryable', trigger, finishedAt: '2026-12-02T02:00:00.000Z',
    }),
  })
  await blockedCase.scheduler.tick()
  assert.equal(blockedCase.calls.advanceRestart.length, 0)
})

test('refresh、restartNow 与 dismissRestart 行为完整', async () => {
  const { state, scheduler, calls, setRestartState } = makeScheduler({
    items: [ITEM_A],
    restartState: {
      phase: 'pending',
      packageName: 'pkg-a',
      target: '1.1.0',
      source: 'restart',
      mode: 'manual',
      since: '2026-12-02T01:00:00.000Z',
      attempts: 0,
      updatedAt: '2026-12-02T01:00:00.000Z',
    },
  })

  const snap = await scheduler.refresh()
  assert.equal(calls.detect, 1)
  assert.equal(state.snapshot.checkedAt, snap.checkedAt)

  const restarted = await scheduler.restartNow()
  assert.equal(restarted.ok, true)
  assert.equal(calls.forceRestart, 1)

  const dismissed = await scheduler.dismissRestart()
  assert.equal(dismissed.ok, true)
  assert.equal(calls.dismissRestart, 1)

  // 清空后再调 restartNow / dismissRestart 返回 ok: false
  setRestartState(null)
  assert.equal((await scheduler.restartNow()).ok, false)
  assert.equal((await scheduler.dismissRestart()).ok, false)
})

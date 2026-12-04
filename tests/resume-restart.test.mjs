/**
 * 排队（延迟更新）深协调器（createDeferredCoordinator）的单元测试。
 *
 * 覆盖重启推进、会话等待、跨重启续做、孤儿记录认领去重与 drain 收尾结算。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { DEFAULT_CONFIG } from '../lib/test/shared/config.js'
import { UpdaterState } from '../lib/test/domain/state.js'
import { createHistoryRepository, createMemoryStore as createHistoryMemStore, RESTART_NOTE } from '../lib/test/domain/history.js'
import { createMemoryStore, schedule } from '../lib/test/domain/restart-machine.js'
import { createDeferredCoordinator } from '../lib/test/app/deferred-coordinator.js'

const BOOT = '2026-12-02T03:00:00.000Z'

async function makeEnv(overrides = {}) {
  const pendingStore = createMemoryStore()
  const restartStore = createMemoryStore()
  const seen = []
  const boot = { value: 'boot-A' }
  const state = new UpdaterState({ ...DEFAULT_CONFIG, allowRestart: true, ...(overrides.config ?? {}) })
  if (overrides.inSnapshot) {
    state.setSnapshot({
      checkedAt: BOOT, total: 1,
      items: [{ name: 'pkg-a', source: 'npm', installed: '1.0.0', target: '2.0.0', held: false, heldUntil: null }],
    })
  }
  const history = createHistoryRepository(createHistoryMemStore(overrides.history ?? []))
  await history.load()

  const coordinator = createDeferredCoordinator({
    adapters: {
      market: {
        detect: async () => { seen.push('detect'); return state.snapshot },
        update: async () => ({ name: 'pkg-a', from: '1.0.0', to: '2.0.0', result: 'succeeded', finishedAt: BOOT }),
        operationState: async () => overrides.opState ?? null,
        installedVersions: async () => overrides.installed ?? null,
        waitReady: async () => { seen.push('waitReady'); return true },
        rollback: async () => ({ ok: true }),
      },
      pnpm: {
        install: async (n, v) => { seen.push(`repair:${n}@${v}`); return { ok: true, detail: 'ok' } },
      },
      profile: {
        workspaceFile: () => null,
        profileDirs: () => [],
        readBundles: () => null,
        readDependency: () => null,
        hasPackage: () => false,
        restoreBundles: () => false,
        enablePlugin: async (name) => { seen.push('enable:' + name); return { ok: true } },
        disablePlugin: async () => ({ ok: true }),
        hostActions: () => {
          seen.push('hostActions')
          return {
            currentBoot: async () => boot.value,
            hasActiveSessions: async () => overrides.sessions === true,
            stopHost: async () => { seen.push('stop') },
            relaunchHost: async () => { seen.push('relaunch') },
            runUpdate: async () => ({ ok: true }),
            enablePlugin: async (name) => { seen.push('enable:' + name); return { ok: true } },
          }
        },
      },
    },
    history,
    state,
    stores: { pending: pendingStore, restart: restartStore },
    runUpdate: async (name, trigger) => {
      seen.push(`runUpdate:${name}:${trigger}`)
      return { name, from: '1.0.0', to: '2.0.0', result: 'succeeded', trigger, status: 'succeeded', finishedAt: BOOT, ok: true }
    },
    bootStartedAt: () => BOOT,
    log: (msg) => { seen.push('log:' + msg) },
  })
  return { coordinator, pendingStore, restartStore, history, state, boot, seen }
}

test('有待办且无会话：触发一次即执行 停止 → 拉起，停在 relaunching', async () => {
  const { coordinator, restartStore, seen } = await makeEnv()
  await schedule(restartStore, 'pkg-a', '2.0.0')
  await coordinator.advanceRestart(false)
  assert.ok(seen.includes('stop'))
  assert.ok(seen.includes('relaunch'))
  assert.equal((await restartStore.load()).phase, 'relaunching')
})

test('有会话正在运行：停在 pending，不动宿主', async () => {
  const { coordinator, restartStore, seen } = await makeEnv({ sessions: true })
  await schedule(restartStore, 'pkg-a', '2.0.0')
  await coordinator.advanceRestart(false)
  assert.equal(seen.includes('stop'), false)
  assert.equal((await restartStore.load()).phase, 'pending')
})

test('配置禁止自动重启：保留待办，不执行停宿主', async () => {
  const { coordinator, restartStore, seen } = await makeEnv({ config: { allowRestart: false } })
  await schedule(restartStore, 'pkg-a', '2.0.0')
  await coordinator.advanceRestart(false)
  assert.equal(seen.includes('stop'), false)
  assert.equal((await restartStore.load()).phase, 'pending')
})

test('重启后 bootId 变化：自动续做并重新启用，清空待办', async () => {
  const { coordinator, restartStore, boot, seen } = await makeEnv({ installed: { 'pkg-a': '2.0.0' } })
  await schedule(restartStore, 'pkg-a', '2.0.0')
  await coordinator.advanceRestart(false)
  boot.value = 'boot-B'
  await coordinator.advanceRestart(true)
  assert.ok(seen.includes('waitReady'))
  assert.ok(seen.includes('enable:pkg-a'))
  assert.equal(await restartStore.load(), null)
})

test('历史里留有本进程刚直装的孤儿「重启后生效」记录：自动认领并去重', async () => {
  const { coordinator, restartStore, seen } = await makeEnv({
    history: [{
      name: 'pkg-a', from: '1.0.0', to: '2.0.0', result: 'succeeded',
      note: `已覆盖安装，${RESTART_NOTE}`, needsRestart: true,
      trigger: 'manual', status: 'restart-required', finishedAt: '2026-12-02T03:05:00.000Z',
    }],
  })
  await coordinator.advanceRestart(false)
  assert.ok(seen.includes('stop'))
  assert.equal((await restartStore.load()).packageName, 'pkg-a')
  // 清空待办后再次推进，不会重复认领同一条孤儿记录
  await restartStore.clear()
  seen.length = 0
  await coordinator.advanceRestart(false)
  assert.equal(seen.includes('stop'), false)
})

test('restartPending：没有待办时返回 null', async () => {
  const { coordinator } = await makeEnv()
  assert.equal(await coordinator.restartPending(), null)
})

test('restartPending：待办因等会话卡在 pending 时仍返回它（自动更新必须让路）', async () => {
  const { coordinator, restartStore } = await makeEnv({ sessions: true })
  await schedule(restartStore, 'pkg-a', '2.0.0')
  await coordinator.advanceRestart(false)
  const pending = await coordinator.restartPending()
  assert.equal(pending.packageName, 'pkg-a')
  assert.equal(pending.target, '2.0.0')
  assert.equal(pending.phase, 'pending')
})

test('settleDrain：市场已完成排队操作时补写成功历史并清空待办', async () => {
  const { coordinator, pendingStore, history } = await makeEnv({
    installed: { 'pkg-b': '3.0.0' },
    opState: { state: 'succeeded', installedVersion: '3.0.0' },
  })
  await coordinator.queue.register({
    name: 'pkg-b', target: '3.0.0', source: 'drain', operationId: 'op-7', from: '2.0.0', note: '排队',
  })
  const settled = await coordinator.settleDrain()
  assert.equal(settled, true)
  assert.equal(await pendingStore.load(), null)
  assert.equal(history.entries[0].name, 'pkg-b')
  assert.equal(history.entries[0].result, 'succeeded')
})

test('manual 模式待办在 advanceRestart 中不会自动停宿主', async () => {
  const { coordinator, restartStore, seen } = await makeEnv({ config: { allowRestart: true } })
  await coordinator.queue.register({ name: 'pkg-a', target: '2.0.0', source: 'restart', mode: 'manual' })
  await coordinator.advanceRestart(false)
  assert.equal(seen.includes('stop'), false)
  const saved = await restartStore.load()
  assert.equal(saved.phase, 'pending')
  assert.equal(saved.mode, 'manual')
})

test('forceRestart 绕过 allowRestart=false 与活跃会话限制，重启后无条件收尾并启用整批插件', async () => {
  const { coordinator, restartStore, boot, seen } = await makeEnv({
    config: { allowRestart: false },
    sessions: true,
    installed: { 'pkg-a': '2.0.0', 'pkg-b': '3.0.0' },
  })
  await coordinator.queue.register({ name: 'pkg-a', target: '2.0.0', source: 'restart', mode: 'manual' })
  await coordinator.queue.register({ name: 'pkg-b', target: '3.0.0', source: 'restart', mode: 'manual' })

  const afterForce = await coordinator.forceRestart()
  assert.equal(afterForce.phase, 'relaunching')
  assert.ok(seen.includes('stop'))
  assert.ok(seen.includes('relaunch'))

  // 重启后即便 allowRestart=false 且原模式为 manual，仍无条件收敛并启用全部插件
  boot.value = 'boot-B'
  await coordinator.advanceRestart(true)
  assert.ok(seen.includes('enable:pkg-a'))
  assert.ok(seen.includes('enable:pkg-b'))
  assert.equal(await restartStore.load(), null)
})

test('forceRestart 支持从 failed 态重试推进', async () => {
  const { coordinator, restartStore, seen } = await makeEnv({ config: { allowRestart: false }, sessions: true })
  await restartStore.save({
    phase: 'failed',
    packageName: 'pkg-a',
    target: '2.0.0',
    source: 'restart',
    mode: 'manual',
    items: [{ packageName: 'pkg-a', target: '2.0.0' }],
    since: BOOT,
    attempts: 1,
    updatedAt: BOOT,
    failure: { code: 'STOP_FAILED', message: '上次停止失败' },
  })

  const retried = await coordinator.forceRestart()
  assert.equal(retried.phase, 'relaunching')
  assert.equal(retried.failure, undefined)
  assert.ok(seen.includes('stop'))
  assert.ok(seen.includes('relaunch'))
})

test('dismissRestart 清除失败或待重启待办，空时返回 false', async () => {
  const { coordinator, restartStore } = await makeEnv()
  assert.equal(await coordinator.dismissRestart(), false)

  await schedule(restartStore, 'pkg-a', '2.0.0', 'manual')
  assert.equal(await coordinator.dismissRestart(), true)
  assert.equal(await restartStore.load(), null)

  await restartStore.save({
    phase: 'failed',
    packageName: 'pkg-a',
    target: '2.0.0',
    source: 'restart',
    mode: 'manual',
    since: BOOT,
    attempts: 1,
    updatedAt: BOOT,
    failure: { code: 'STOP_FAILED', message: '停止失败' },
  })
  assert.equal(await coordinator.dismissRestart(), true)
  assert.equal(await restartStore.load(), null)
})

test('dismissRestart 保护重启进行中阶段：stopping/relaunching/updating/reenabling 不可被误清', async () => {
  for (const phase of ['stopping', 'relaunching', 'updating', 'reenabling']) {
    const { coordinator, restartStore } = await makeEnv()
    await restartStore.save({
      phase,
      packageName: 'pkg-a',
      target: '2.0.0',
      source: 'restart',
      mode: 'auto',
      bootBefore: 'boot-A',
      since: BOOT,
      attempts: 0,
      updatedAt: BOOT,
    })
    assert.equal(await coordinator.dismissRestart(), false, `${phase} 阶段不得允许清除`)
    assert.equal((await restartStore.load())?.phase, phase, `${phase} 阶段待办必须保留`)
  }
})

test('旧版单包重启文件处于 relaunching 且 allowRestart=false 时重启后仍无条件收敛', async () => {
  const { coordinator, restartStore, boot, seen } = await makeEnv({
    config: { allowRestart: false },
    installed: { 'pkg-a': '2.0.0' },
  })
  await restartStore.save({
    phase: 'relaunching',
    packageName: 'pkg-a',
    target: '2.0.0',
    source: 'restart',
    bootBefore: 'boot-A',
    since: BOOT,
    attempts: 0,
    updatedAt: BOOT,
  })

  boot.value = 'boot-B'
  await coordinator.advanceRestart(true)
  assert.ok(seen.includes('enable:pkg-a'))
  assert.equal(await restartStore.load(), null)
})

import { createMemoryPolicyStore, createPolicyRepository } from '../lib/test/domain/policy.js'

test('advanceRestart 跨重启收尾成功后通过 onUpdateSucceeded 清理 approvedMajorVersion 与 skipVersion 并保留 manualOnly', async () => {
  const policyRepo = createPolicyRepository(createMemoryPolicyStore({
    'pkg-a': { manualOnly: true, skipVersion: '2.0.0', approvedMajorVersion: 2 },
    'pkg-b': { skipVersion: '3.0.0', approvedMajorVersion: 3 },
  }))
  await policyRepo.load()

  const pendingStore = createMemoryStore()
  const restartStore = createMemoryStore()
  const boot = { value: 'boot-A' }
  const state = new UpdaterState({ ...DEFAULT_CONFIG, allowRestart: true })
  const history = createHistoryRepository(createHistoryMemStore([]))
  await history.load()

  const coordinator = createDeferredCoordinator({
    adapters: {
      market: {
        detect: async () => state.snapshot,
        operationState: async () => null,
        installedVersions: async () => ({ 'pkg-a': '2.0.0', 'pkg-b': '3.0.0' }),
        waitReady: async () => true,
      },
      pnpm: {
        install: async () => ({ ok: true, detail: 'ok' }),
      },
      profile: {
        readDependency: () => null,
        hasPackage: () => false,
        enablePlugin: async () => ({ ok: true }),
        hostActions: () => ({
          currentBoot: async () => boot.value,
          hasActiveSessions: async () => false,
          stopHost: async () => {},
          relaunchHost: async () => {},
          runUpdate: async () => ({ ok: true }),
          enablePlugin: async () => ({ ok: true }),
        }),
      },
    },
    history,
    state,
    stores: { pending: pendingStore, restart: restartStore },
    runUpdate: async () => ({ ok: true }),
    onUpdateSucceeded: policyRepo.onUpdateSucceeded,
    bootStartedAt: () => BOOT,
    log: () => {},
  })

  await schedule(restartStore, 'pkg-a', '2.0.0')
  await schedule(restartStore, 'pkg-b', '3.0.0')

  // 重启前进入 relaunching：尚未收敛，不得提前清理策略
  await coordinator.advanceRestart(false)
  assert.equal((await restartStore.load()).phase, 'relaunching')
  assert.deepEqual(policyRepo.get('pkg-a'), { manualOnly: true, skipVersion: '2.0.0', approvedMajorVersion: 2 })
  assert.deepEqual(policyRepo.get('pkg-b'), { skipVersion: '3.0.0', approvedMajorVersion: 3 })

  // 重启后收敛成功：自动清理两个插件的 approvedMajorVersion 与 skipVersion，保留 manualOnly
  boot.value = 'boot-B'
  await coordinator.advanceRestart(true)
  assert.equal(await restartStore.load(), null)
  assert.deepEqual(policyRepo.get('pkg-a'), { manualOnly: true })
  assert.equal(policyRepo.get('pkg-b'), undefined)
})

test('settleDrain 市场排队成功收尾后通过 onUpdateSucceeded 清理策略；失败时不误清', async () => {
  const policyRepo = createPolicyRepository(createMemoryPolicyStore({
    'pkg-ok': { manualOnly: true, skipVersion: '2.0.0', approvedMajorVersion: 2 },
    'pkg-fail': { skipVersion: '2.0.0', approvedMajorVersion: 2 },
  }))
  await policyRepo.load()

  const pendingStore = createMemoryStore()
  const restartStore = createMemoryStore()
  const state = new UpdaterState({ ...DEFAULT_CONFIG, allowRestart: true })
  const history = createHistoryRepository(createHistoryMemStore([]))
  await history.load()

  let currentInstalled = { 'pkg-ok': '2.0.0' }
  let currentOp = { state: 'succeeded', installedVersion: '2.0.0' }

  const coordinator = createDeferredCoordinator({
    adapters: {
      market: {
        detect: async () => state.snapshot,
        operationState: async () => currentOp,
        installedVersions: async () => currentInstalled,
        waitReady: async () => true,
      },
      pnpm: {
        install: async () => ({ ok: true, detail: 'ok' }),
      },
      profile: {
        readDependency: () => '1.0.0',
        hasPackage: () => true,
        enablePlugin: async () => ({ ok: true }),
        hostActions: () => ({
          currentBoot: async () => 'boot-A',
          hasActiveSessions: async () => false,
          stopHost: async () => {},
          relaunchHost: async () => {},
          runUpdate: async () => ({ ok: true }),
          enablePlugin: async () => ({ ok: true }),
        }),
      },
    },
    history,
    state,
    stores: { pending: pendingStore, restart: restartStore },
    runUpdate: async () => ({ ok: true }),
    onUpdateSucceeded: policyRepo.onUpdateSucceeded,
    bootStartedAt: () => BOOT,
    log: () => {},
  })

  // 1. 市场排队成功收尾 -> 清理 skipVersion 与 approvedMajorVersion，保留 manualOnly
  await coordinator.queue.register({
    name: 'pkg-ok', target: '2.0.0', source: 'drain', operationId: 'op-ok', from: '1.0.0', note: '排队',
  })
  assert.equal(await coordinator.settleDrain(), true)
  assert.deepEqual(policyRepo.get('pkg-ok'), { manualOnly: true })

  // 2. 市场排队失败收尾 -> 不得误清策略
  currentInstalled = { 'pkg-fail': '1.0.0' }
  currentOp = { state: 'failed' }
  await coordinator.queue.register({
    name: 'pkg-fail', target: '2.0.0', source: 'drain', operationId: 'op-fail', from: '1.0.0', note: '排队',
  })
  assert.equal(await coordinator.settleDrain(), true)
  assert.deepEqual(policyRepo.get('pkg-fail'), { skipVersion: '2.0.0', approvedMajorVersion: 2 })
})

import { findUnresolvedFailures } from '../lib/test/shared/alerts.js'

test('重启后已由市场装好短路分支: 存在旧失败时补写 restart-resume 成功历史并消除旧失败告警；直装已有成功记录时不重复追加', async () => {
  // 场景 A：重启前存在未解决失败告警，重启后市场已装好目标版本 -> 补写终态 succeeded + restart-resume，旧失败告警随之消除
  const oldFail = {
    name: 'pkg-a',
    from: '1.0.0',
    to: '2.0.0',
    result: 'failed',
    status: 'permanent',
    trigger: 'auto',
    finishedAt: '2026-12-02T02:50:00.000Z',
    failure: { code: 'E_OLD', message: '旧更新失败' },
  }
  const envA = await makeEnv({
    installed: { 'pkg-a': '2.0.0' },
    history: [oldFail],
  })
  assert.equal(findUnresolvedFailures(envA.history.entries).length, 1)

  await schedule(envA.restartStore, 'pkg-a', '2.0.0')
  await envA.coordinator.advanceRestart(false)
  envA.boot.value = 'boot-B'
  await envA.coordinator.advanceRestart(true)

  assert.equal(await envA.restartStore.load(), null)
  assert.equal(envA.history.entries.length, 2, '应补写一条 restart-resume 成功记录')
  assert.equal(envA.history.entries[0].name, 'pkg-a')
  assert.equal(envA.history.entries[0].to, '2.0.0')
  assert.equal(envA.history.entries[0].result, 'succeeded')
  assert.equal(envA.history.entries[0].status, 'succeeded')
  assert.equal(envA.history.entries[0].trigger, 'restart-resume')
  assert.equal(findUnresolvedFailures(envA.history.entries).length, 0, '补写成功历史后旧失败告警应随之消除')

  // 场景 B：直装重启链路（历史已有对应 (name, target) 的 succeeded 记录且无未解决失败）-> 不得重复追加历史
  const existingDirect = {
    name: 'pkg-a',
    from: '1.0.0',
    to: '2.0.0',
    result: 'succeeded',
    status: 'succeeded',
    trigger: 'manual',
    finishedAt: '2026-12-02T02:55:00.000Z',
    note: `直装成功，${RESTART_NOTE}`,
    needsRestart: true,
  }
  const envB = await makeEnv({
    installed: { 'pkg-a': '2.0.0' },
    history: [existingDirect],
  })
  await schedule(envB.restartStore, 'pkg-a', '2.0.0')
  await envB.coordinator.advanceRestart(false)
  envB.boot.value = 'boot-B'
  await envB.coordinator.advanceRestart(true)

  assert.equal(await envB.restartStore.load(), null)
  assert.equal(envB.history.entries.length, 1, '直装已有对应 (name, target) 成功记录且无未解决失败时不得重复追加')
})

test('settleDrain 勿扰门控收拢在 DeferredCoordinator 内部：勿扰期内跳过结算，解除后恢复', async () => {
  let snoozed = true
  const pendingStore = createMemoryStore()
  const restartStore = createMemoryStore()
  const state = new UpdaterState({ ...DEFAULT_CONFIG, allowRestart: true })
  const history = createHistoryRepository(createHistoryMemStore([]))
  await history.load()

  const coordinator = createDeferredCoordinator({
    adapters: {
      market: {
        detect: async () => state.snapshot,
        operationState: async () => ({ state: 'succeeded', installedVersion: '2.0.0' }),
        installedVersions: async () => ({ 'pkg-d': '2.0.0' }),
        waitReady: async () => true,
      },
      pnpm: { install: async () => ({ ok: true, detail: 'ok' }) },
      profile: {
        readDependency: () => '1.0.0',
        hasPackage: () => true,
        hostActions: () => ({
          currentBoot: async () => 'boot-A',
          hasActiveSessions: async () => false,
          stopHost: async () => {},
          relaunchHost: async () => {},
          runUpdate: async () => ({ ok: true }),
          enablePlugin: async () => ({ ok: true }),
        }),
      },
    },
    history,
    state,
    stores: { pending: pendingStore, restart: restartStore },
    runUpdate: async () => ({ ok: true }),
    isSnoozed: () => snoozed,
    bootStartedAt: () => BOOT,
    log: () => {},
  })

  await coordinator.queue.register({
    name: 'pkg-d', target: '2.0.0', source: 'drain', operationId: 'op-d', from: '1.0.0', note: '排队',
  })

  assert.equal(await coordinator.settleDrain(), false, '勿扰期内 settleDrain 应在协调器内部被跳过')
  assert.notEqual(await pendingStore.load(), null)

  snoozed = false
  assert.equal(await coordinator.settleDrain(), true, '解除勿扰后 settleDrain 应正常结算')
  assert.equal(await pendingStore.load(), null)
  assert.equal(history.entries[0]?.result, 'succeeded')
})

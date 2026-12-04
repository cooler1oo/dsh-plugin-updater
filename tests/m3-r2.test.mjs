/**
 * M3 二轮返工与架构深化（Spec #78）行为回归测试：
 * - M3-R2-1 (#81): 排队守卫成功收口、forceRestart 同进程收敛回调、调度器持锁窄入口、健康修复精确缓存、启动顺序
 * - M3-R2-2 (#79): 前端状态桥单一状态源收敛、在途请求去重、静默模式隐藏悬浮卡、健康面板重修清旧提示
 * - M3-R2-3 (#80): 共享卫生与浅转发清理（去 safePackageDir 转导出、复用时间与 SemVer、复用外部历史仓库）
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRunUpdate } from '../lib/test/app/update-flow.js'
import { createDeferredCoordinator } from '../lib/test/app/deferred-coordinator.js'
import { createUpdateScheduler, BUSY_UPDATE_MESSAGE } from '../lib/test/app/scheduler.js'
import { createHealthController } from '../lib/test/app/health.js'
import { createWriteLock } from '../lib/test/app/write-lock.js'
import { createPolicyRepository } from '../lib/test/domain/policy.js'
import { DEFAULT_CONFIG } from '../lib/test/shared/config.js'
import { UpdaterState } from '../lib/test/domain/state.js'

function memDeferredStore(initial = null) {
  let value = initial
  return {
    async load() { return value },
    async save(next) { value = next },
    async clear() { value = null },
  }
}

test('#81 市场排队守卫结算为成功时触发成功收口回调（策略清理 + 健康缓存失效），失败时不误触发', async () => {
  const succeededCalls = []
  let savedPolicies = {
    'pkg-drain': { manualOnly: true, skipVersion: '2.0.0', approvedMajorVersion: 2 },
  }
  const policyRepo = createPolicyRepository({
    load: async () => savedPolicies,
    save: async (next) => { savedPolicies = next },
  })
  await policyRepo.load()

  let scanReads = 0
  const healthCtrl = createHealthController({
    ttlMs: 60_000,
    log: () => {},
    profile: {
      readDependencies: () => { scanReads += 1; return { 'pkg-drain': '^2.0.0' } },
      readBundles: () => ['pkg-drain'],
      readInstalledVersion: () => '2.0.0',
      restoreBundles: () => true,
    },
    pnpm: { install: async () => ({ ok: true, detail: 'ok' }) },
  })
  await healthCtrl.scan()
  assert.equal(scanReads, 1)

  const state = new UpdaterState(DEFAULT_CONFIG)
  state.setSnapshot({
    checkedAt: '2026-12-04T00:00:00.000Z',
    total: 1,
    items: [{ name: 'pkg-next', source: 'npm', installed: '1.0.0', target: '1.1.0', held: false, heldUntil: null }],
  })

  let drainItem = {
    source: 'drain',
    phase: 'pending',
    packageName: 'pkg-drain',
    from: '1.0.0',
    target: '2.0.0',
    operationId: 'op-drain-1',
    since: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    attempts: 0,
  }
  const historyEntries = []

  const runUpdate = createRunUpdate({
    state,
    market: {
      update: async (item) => ({
        name: item.name, from: item.installed, to: item.target, result: 'succeeded', finishedAt: new Date().toISOString(),
      }),
      rollback: async () => ({ ok: false }),
      operationState: async () => ({ state: 'succeeded', installedVersion: '2.0.0' }),
      installedVersions: async () => ({ 'pkg-drain': '2.0.0' }),
    },
    pnpm: { install: async () => ({ ok: true, detail: 'ok' }) },
    profile: {
      workspaceFile: () => null,
      profileDirs: () => [],
      readBundles: () => ['pkg-drain', 'pkg-next'],
      restoreBundles: () => false,
      disablePlugin: async () => ({ ok: true }),
      readDependency: () => '1.0.0',
      hasPackage: () => true,
      enablePlugin: async () => ({ ok: true }),
    },
    history: {
      append: async (entry) => { historyEntries.unshift(entry); return historyEntries },
    },
    deferred: {
      drain: async () => drainItem,
      drop: async () => { drainItem = null },
      register: async () => {},
      restart: async () => null,
    },
    onUpdateSucceeded: async (pkgName, version) => {
      succeededCalls.push({ pkgName, version })
      await policyRepo.onUpdateSucceeded(pkgName, version)
      healthCtrl.invalidate()
    },
    log: () => {},
  })

  const res = await runUpdate('pkg-next', 'manual')
  assert.equal(res.ok, true)
  assert.equal(drainItem, null)
  assert.deepEqual(succeededCalls, [{ pkgName: 'pkg-drain', version: '2.0.0' }])
  // 策略已清理 skipVersion 与 approvedMajorVersion，保留 manualOnly
  assert.deepEqual(policyRepo.get('pkg-drain'), { manualOnly: true })
  // 健康缓存已失效，紧接着 scan 必须重扫
  await healthCtrl.scan()
  assert.equal(scanReads, 2)

  // 失败结算不触发 onUpdateSucceeded
  succeededCalls.length = 0
  drainItem = {
    source: 'drain',
    phase: 'pending',
    packageName: 'pkg-fail-drain',
    from: '1.0.0',
    target: '1.2.0',
    operationId: 'op-drain-2',
    since: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    attempts: 0,
  }
  const runUpdateFail = createRunUpdate({
    state: (() => {
      const s = new UpdaterState(DEFAULT_CONFIG)
      s.setSnapshot({
        checkedAt: '2026-12-04T00:00:00.000Z',
        total: 1,
        items: [{ name: 'pkg-next', source: 'npm', installed: '1.0.0', target: '1.1.0', held: false, heldUntil: null }],
      })
      return s
    })(),
    market: {
      update: async (item) => ({
        name: item.name, from: item.installed, to: item.target, result: 'succeeded', finishedAt: new Date().toISOString(),
      }),
      rollback: async () => ({ ok: false }),
      operationState: async () => ({ state: 'failed' }),
      installedVersions: async () => ({ 'pkg-fail-drain': '1.0.0' }),
    },
    pnpm: { install: async () => ({ ok: true, detail: 'ok' }) },
    profile: {
      workspaceFile: () => null,
      profileDirs: () => [],
      readBundles: () => ['pkg-fail-drain', 'pkg-next'],
      restoreBundles: () => false,
      disablePlugin: async () => ({ ok: true }),
      readDependency: () => '1.0.0',
      hasPackage: () => true,
      enablePlugin: async () => ({ ok: true }),
    },
    history: {
      append: async (entry) => { historyEntries.unshift(entry); return historyEntries },
    },
    deferred: {
      drain: async () => drainItem,
      drop: async () => { drainItem = null },
      register: async () => {},
      restart: async () => null,
    },
    onUpdateSucceeded: async (pkgName, version) => {
      succeededCalls.push({ pkgName, version })
    },
    log: () => {},
  })

  await runUpdateFail('pkg-next', 'manual')
  assert.deepEqual(succeededCalls, [])
})

test('#81 forceRestart 同进程收敛时为整批插件触发 onUpdateSucceeded 回调', async () => {
  const succeeded = []
  const restartStore = memDeferredStore({
    source: 'restart',
    phase: 'relaunching',
    packageName: 'pkg-a',
    target: '2.0.0',
    mode: 'manual',
    bootBefore: 'boot-old',
    since: '2026-12-04T00:00:00.000Z',
    updatedAt: '2026-12-04T00:00:00.000Z',
    attempts: 0,
    items: [
      { packageName: 'pkg-a', target: '2.0.0' },
      { packageName: 'pkg-b', target: '1.3.0' },
    ],
  })
  const state = new UpdaterState(DEFAULT_CONFIG)
  const historyEntries = []

  const coordinator = createDeferredCoordinator({
    adapters: {
      market: {
        detect: async () => ({ checkedAt: '2026-12-04T00:00:00.000Z', total: 0, items: [] }),
        waitReady: async () => true,
        operationState: async () => null,
        installedVersions: async () => ({ 'pkg-a': '2.0.0', 'pkg-b': '1.3.0' }),
      },
      pnpm: { install: async () => ({ ok: true, detail: 'ok' }) },
      profile: {
        readDependency: () => null,
        hasPackage: () => true,
        enablePlugin: async () => ({ ok: true }),
        hostActions: () => ({
          currentBoot: async () => 'boot-new',
          hasActiveSessions: async () => false,
          stopHost: async () => {},
          relaunchHost: async () => {},
          runUpdate: async () => ({ ok: true }),
          enablePlugin: async () => ({ ok: true }),
        }),
      },
    },
    history: {
      entries: historyEntries,
      append: async (e) => { historyEntries.unshift(e); return historyEntries },
      claimRestartPending: () => null,
    },
    state,
    stores: { pending: memDeferredStore(), restart: restartStore },
    runUpdate: async () => ({ ok: true }),
    onUpdateSucceeded: async (name, version) => { succeeded.push({ name, version }) },
    bootStartedAt: () => '2026-12-04T00:00:00.000Z',
    log: () => {},
  })

  const settled = await coordinator.forceRestart()
  assert.equal(settled?.phase, 'converged')
  assert.deepEqual(succeeded, [
    { name: 'pkg-a', version: '2.0.0' },
    { name: 'pkg-b', version: '1.3.0' },
  ])
})

test('#81 UpdateScheduler 持锁窄入口（resumeRestartOnBoot / settleDrain）受共享写锁保护且不与 tick 死锁', async () => {
  const writeLock = createWriteLock()
  let advanceCalls = 0
  let settleCalls = 0
  let releaseGate
  const gate = new Promise((resolve) => { releaseGate = resolve })
  let blockAdvance = false

  const state = new UpdaterState(DEFAULT_CONFIG)
  const scheduler = createUpdateScheduler({
    state,
    writeLock,
    market: { detect: async () => ({ checkedAt: '2026-12-04T00:00:00.000Z', total: 0, items: [] }) },
    history: {
      entries: [],
      pruneIfDue: async () => 0,
      markEffective: async () => {},
      lastAttemptAt: () => null,
    },
    coordinator: {
      settleDrain: async () => { settleCalls += 1; return true },
      advanceRestart: async () => {
        advanceCalls += 1
        if (blockAdvance) await gate
      },
      forceRestart: async () => null,
      dismissRestart: async () => false,
      restartPending: async () => null,
    },
    runUpdate: async () => ({
      name: 'pkg-a', from: '1.0.0', to: '1.1.0', result: 'succeeded', status: 'succeeded',
      trigger: 'manual', finishedAt: '2026-12-04T00:00:00.000Z', ok: true,
    }),
    bootStartedAt: () => '2026-12-04T00:00:00.000Z',
    now: () => new Date(2026, 11, 4, 12, 0, 0).getTime(),
    log: () => {},
    onError: () => {},
  })

  // 1) 写锁被外部占用时，resumeRestartOnBoot 与 settleDrain 均撞锁安全跳过
  const externalRelease = writeLock.tryAcquire()
  assert.ok(externalRelease)
  await scheduler.resumeRestartOnBoot()
  const settledWhileLocked = await scheduler.settleDrain()
  assert.equal(advanceCalls, 0)
  assert.equal(settleCalls, 0)
  assert.equal(settledWhileLocked, false)
  externalRelease()

  // 2) 释放后正常持锁执行，期间互斥拦截 update
  blockAdvance = true
  const bootPromise = scheduler.resumeRestartOnBoot()
  assert.equal(writeLock.busy, true)
  const blockedUpdate = await scheduler.update('pkg-a')
  assert.equal(blockedUpdate.ok, false)
  assert.equal(blockedUpdate.message, BUSY_UPDATE_MESSAGE)
  releaseGate()
  await bootPromise
  assert.equal(writeLock.busy, false)
  assert.equal(advanceCalls, 1)

  const settled = await scheduler.settleDrain()
  assert.equal(settled, true)
  assert.equal(settleCalls, 1)
  assert.equal(writeLock.busy, false)

  // 3) tick 内部持锁调用 coordinator.settleDrain() 不发生非重入死锁
  await scheduler.tick()
  assert.equal(settleCalls, 2)
  assert.equal(writeLock.busy, false)
})

test('#81 HealthController.repair 正常完成保留新鲜缓存（紧邻 scan 不重扫）', async () => {
  let readDepsCalls = 0
  let bundles = []
  const ctrl = createHealthController({
    ttlMs: 60_000,
    log: () => {},
    profile: {
      readDependencies: () => { readDepsCalls += 1; return { 'pkg-a': '^1.0.0' } },
      readBundles: () => [...bundles],
      readInstalledVersion: () => '1.0.0',
      restoreBundles: (expected) => { bundles = [...expected]; return true },
    },
    pnpm: { install: async () => ({ ok: true, detail: 'ok' }) },
  })

  const repaired = await ctrl.repair()
  assert.equal(repaired.ok, true)
  assert.equal(readDepsCalls, 2) // before force scan + after force scan

  // 紧接着普通 scan 命中末尾刚刚写入的新鲜缓存，不再重复扫盘
  const cachedAfter = await ctrl.scan()
  assert.equal(cachedAfter.ok, true)
  assert.equal(readDepsCalls, 2)
})

test('#81 src/index.ts 启动协程顺序合规且移除独立 restart-resume effect，60s 定时器走 scheduler.settleDrain', () => {
  const src = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8')
  assert.equal(src.includes('dsh-plugin-updater: restart-resume'), false)
  assert.equal(src.includes('coordinator.settleDrain()'), false)
  assert.equal(src.includes('scheduler.settleDrain()'), true)

  const idxSnooze = src.indexOf('await snoozeLoaded')
  const idxPolicy = src.indexOf('await policyRepo.load()')
  const idxHistory = src.indexOf('await historyRepo.load()')
  const idxWaitReady = src.indexOf('await adapters.market.waitReady()')
  const idxResume = src.indexOf('await scheduler.resumeRestartOnBoot()')
  const idxTick = src.indexOf('await scheduler.tick()')
  assert.ok(idxSnooze > 0 && idxPolicy > idxSnooze && idxHistory > idxPolicy)
  assert.ok(idxWaitReady > idxHistory && idxResume > idxWaitReady && idxTick > idxResume)
})

import { createAlertBridge } from '../lib/test/client/alert-bridge.js'

test('#79 AlertBridge 单一状态源：局部补丁更新策略后再切换勿扰/体检/配置，策略不被回滚', () => {
  const bridge = createAlertBridge({ storage: null })
  const baseStatus = {
    snapshot: { checkedAt: '2026-12-04T10:00:00.000Z', total: 1, items: [] },
    config: { allowRestart: true, notifyMode: 'all' },
    history: [],
    policies: {},
    health: { checkedAt: '2026-12-04T10:00:00.000Z', ok: true, scannedCount: 1, issues: [] },
    snoozeUntil: null,
    bootStartedAt: '2026-12-04T10:00:00.000Z',
  }
  bridge.onStatus(baseStatus)

  // 模拟保存插件策略
  bridge.patchStatus({ policies: { 'pkg-a': { manualOnly: true, skipVersion: '1.2.0' } } })
  assert.deepEqual(bridge.getSnapshot().status.policies['pkg-a'], { manualOnly: true, skipVersion: '1.2.0' })

  // 紧接着切换临时勿扰、重新体检、修改配置，策略必须完整保留不回滚
  bridge.patchStatus({ snoozeUntil: '2026-12-04T12:00:00.000Z' })
  bridge.patchStatus({ health: { checkedAt: '2026-12-04T10:01:00.000Z', ok: false, scannedCount: 1, issues: [{ kind: 'missing-bundle', name: 'pkg-a', message: '丢失', fixable: true, fixHint: '修复' }] } })
  bridge.patchStatus({ config: { allowRestart: false, notifyMode: 'all' } })

  const finalStatus = bridge.getSnapshot().status
  assert.deepEqual(finalStatus.policies['pkg-a'], { manualOnly: true, skipVersion: '1.2.0' })
  assert.equal(finalStatus.snoozeUntil, '2026-12-04T12:00:00.000Z')
  assert.equal(finalStatus.config.allowRestart, false)
  assert.equal(bridge.getSnapshot().summary.hasAlerts, true)
})

test('#79 AlertBridge 并发在途状态请求去重（ensurePolling + refreshStatus 共享同一请求）', async () => {
  const bridge = createAlertBridge({ storage: null })
  let fetchCalls = 0
  let resolveFetch
  const makeStatus = (n) => ({
    snapshot: { checkedAt: `2026-12-04T10:00:0${n}.000Z`, total: 0, items: [] },
    config: { allowRestart: true, notifyMode: 'all' },
    history: [],
    policies: {},
    snoozeUntil: null,
    bootStartedAt: '2026-12-04T10:00:00.000Z',
  })
  const fetcher = () => {
    fetchCalls += 1
    const seq = fetchCalls
    return new Promise((resolve) => {
      resolveFetch = () => resolve(makeStatus(seq))
    })
  }

  const stop1 = bridge.ensurePolling(fetcher, 60_000)
  const stop2 = bridge.ensurePolling(fetcher, 60_000)
  try {
    const p1 = bridge.refreshStatus(fetcher)
    const p2 = bridge.refreshStatus(fetcher)
    assert.equal(fetchCalls, 1)

    resolveFetch()
    const [r1, r2] = await Promise.all([p1, p2])
    assert.equal(r1.snapshot.checkedAt, '2026-12-04T10:00:01.000Z')
    assert.equal(r2.snapshot.checkedAt, '2026-12-04T10:00:01.000Z')
    assert.equal(bridge.getSnapshot().status.snapshot.checkedAt, '2026-12-04T10:00:01.000Z')

    // 上一次请求结束后再次显式 refreshStatus 才发新请求
    const p3 = bridge.refreshStatus(fetcher)
    assert.equal(fetchCalls, 2)
    resolveFetch()
    const r3 = await p3
    assert.equal(r3.snapshot.checkedAt, '2026-12-04T10:00:02.000Z')
  } finally {
    stop1()
    stop2()
  }
})

test('#79 AlertBridge 已弹出的悬浮推送卡片在收到静默模式配置后立即隐藏', () => {
  const bridge = createAlertBridge({ storage: null })
  const alertStatus = {
    snapshot: { checkedAt: '2026-12-04T10:00:00.000Z', total: 0, items: [] },
    config: { allowRestart: true, notifyMode: 'all' },
    history: [
      { name: 'pkg-a', from: '1.0.0', to: '1.1.0', result: 'failed', status: 'permanent', trigger: 'auto', finishedAt: '2026-12-04T09:00:00.000Z', failure: { code: 'E', message: '失败' } },
    ],
    snoozeUntil: null,
    bootStartedAt: '2026-12-04T10:00:00.000Z',
  }

  bridge.onStatus(alertStatus)
  assert.equal(bridge.getSnapshot().toastVisible, true)

  bridge.patchStatus({ config: { ...alertStatus.config, notifyMode: 'silent' } })
  assert.equal(bridge.getSnapshot().toastVisible, false)
})

test('#79 前端主面板单一状态源收敛与健康面板重修前清空旧提示', () => {
  const viewSrc = readFileSync(new URL('../src/client/view.tsx', import.meta.url), 'utf8')
  assert.equal(viewSrc.includes('useAlertBridge'), true)
  assert.equal(viewSrc.includes('summarizeAlerts'), false)
  assert.equal(viewSrc.includes('lastStatusRef'), false)
  assert.equal(viewSrc.includes('alertBridge.refreshStatus'), true)

  const healthPanelSrc = readFileSync(new URL('../src/client/health-panel.tsx', import.meta.url), 'utf8')
  const fnIdx = healthPanelSrc.indexOf('handleConfirmRepair')
  const clearIdx = healthPanelSrc.indexOf('setLastResult(null)', fnIdx)
  const repairIdx = healthPanelSrc.indexOf('await onRepair()', fnIdx)
  assert.ok(fnIdx > 0 && clearIdx > fnIdx && repairIdx > clearIdx)
})

import { createAdapters } from '../lib/test/app/adapters.js'
import { formatLocalDateTime } from '../lib/test/client/format.js'
import { formatIsoLocal } from '../lib/test/shared/history-export.js'
import { STRICT_SEMVER_RE } from '../lib/test/shared/policy.js'
import * as pnpmUpdateMod from '../lib/test/infra/pnpm-update.js'

test('#80 共享卫生与浅转发清理：去 safePackageDir 转导出、复用时间与 SemVer、createAdapters 复用外部历史仓库', () => {
  assert.equal('safePackageDir' in pnpmUpdateMod, false)

  const iso = '2026-12-04T09:15:00.000Z'
  assert.equal(formatLocalDateTime(iso), formatIsoLocal(iso))
  assert.equal(formatLocalDateTime('invalid-date'), 'invalid-date')

  assert.ok(STRICT_SEMVER_RE instanceof RegExp)
  assert.equal(STRICT_SEMVER_RE.test('v1.2.3-beta.1+build.4'), true)
  assert.equal(STRICT_SEMVER_RE.test('1.2'), false)

  const customHistory = {
    load: async () => [],
    append: async () => [],
    replace: async () => {},
  }
  const adapters = createAdapters({ history: customHistory })
  assert.equal(adapters.history, customHistory)
})

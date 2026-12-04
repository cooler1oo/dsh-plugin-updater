/**
 * Post-M3 轻量加固与架构纯化（Spec #84）及首次验收返工（Spec #88）行为回归测试：
 * - Post-M3-1 (#85): 前端状态桥单调代际防竞态、写后强刷通道与交互微调
 * - Post-M3-2 (#86): 排队守卫快照裁剪、启动卸载守卫、跨重启 detect 保护与回环路由请求体加固
 * - Post-M3-3 (#87): D1–D3 架构接缝纯化（回退控制器、宿主动作适配器、已装版本读取收敛）
 * - Post-M3-R1 (#90) / R2 (#89) / R3 (#91): 回退异常收口与错误透传、排队快照版本一致性、
 *   跨重启 detect 报错透传、状态桥清除作废在途请求、回环 413 协议补全与启动时序收口
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createAlertBridge } from '../lib/test/client/alert-bridge.js'

function makeStatus(overrides = {}) {
  return {
    snapshot: { checkedAt: '2026-12-04T10:00:00.000Z', total: 0, items: [] },
    config: { allowRestart: true, notifyMode: 'all' },
    history: [],
    policies: {},
    health: { checkedAt: '2026-12-04T10:00:00.000Z', ok: true, scannedCount: 1, issues: [] },
    snoozeUntil: null,
    bootStartedAt: '2026-12-04T10:00:00.000Z',
    ...overrides,
  }
}

test('#85 在途 GET /status 晚于 patchStatus 返回时被静默丢弃，不回滚刚保存的策略、勿扰、配置或体检结果', async () => {
  const bridge = createAlertBridge({ storage: null })
  bridge.onStatus(makeStatus({ policies: {}, snoozeUntil: null }))

  let resolvePoll
  const pollPromise = bridge.refreshStatus(() => new Promise((resolve) => {
    resolvePoll = resolve
  }))

  // 在途轮询尚未返回期间，用户连续提交局部补丁
  bridge.patchStatus({ policies: { 'pkg-a': { manualOnly: true, skipVersion: '2.0.0' } } })
  bridge.patchStatus({ snoozeUntil: '2026-12-04T12:00:00.000Z' })
  bridge.patchStatus({ config: { allowRestart: false, notifyMode: 'silent' } })

  // 随后旧轮询响应晚到（携带写前旧数据）
  resolvePoll(makeStatus({
    policies: {},
    snoozeUntil: null,
    config: { allowRestart: true, notifyMode: 'all' },
  }))
  const returned = await pollPromise

  const current = bridge.getSnapshot().status
  assert.deepEqual(current.policies['pkg-a'], { manualOnly: true, skipVersion: '2.0.0' })
  assert.equal(current.snoozeUntil, '2026-12-04T12:00:00.000Z')
  assert.equal(current.config.allowRestart, false)
  assert.equal(current.config.notifyMode, 'silent')
  assert.equal(returned.snoozeUntil, '2026-12-04T12:00:00.000Z')
})

test('#85 refreshStatus({ force: true }) 绕过写前 inflight 发出新请求，且旧请求无论先到或后到都不覆盖新结果', async () => {
  // 子场景 A：旧请求晚于强刷请求返回
  const bridgeA = createAlertBridge({ storage: null })
  bridgeA.onStatus(makeStatus({ snapshot: { checkedAt: '2026-12-04T10:00:00.000Z', total: 1, items: [] } }))

  let fetchCallsA = 0
  let resolveOldA
  let resolveForcedA
  const pOldA = bridgeA.refreshStatus(() => {
    fetchCallsA += 1
    return new Promise((resolve) => { resolveOldA = resolve })
  })
  const pForcedA = bridgeA.refreshStatus(() => {
    fetchCallsA += 1
    return new Promise((resolve) => { resolveForcedA = resolve })
  }, { force: true })

  assert.equal(fetchCallsA, 2, 'force: true 必须绕过写前 inflight 发出新请求')

  resolveForcedA(makeStatus({ snapshot: { checkedAt: '2026-12-04T10:02:00.000Z', total: 0, items: [] } }))
  await pForcedA
  assert.equal(bridgeA.getSnapshot().status.snapshot.checkedAt, '2026-12-04T10:02:00.000Z')

  resolveOldA(makeStatus({ snapshot: { checkedAt: '2026-12-04T09:59:00.000Z', total: 1, items: [] } }))
  await pOldA
  assert.equal(bridgeA.getSnapshot().status.snapshot.checkedAt, '2026-12-04T10:02:00.000Z', '晚到的旧请求不得覆盖强刷结果')

  // 子场景 B：旧请求在强刷发出后、强刷返回前先到达，既不能短暂污染状态，也不能使强刷请求被误丢弃
  const bridgeB = createAlertBridge({ storage: null })
  bridgeB.onStatus(makeStatus({ snapshot: { checkedAt: '2026-12-04T10:00:00.000Z', total: 1, items: [] } }))

  let resolveOldB
  let resolveForcedB
  const pOldB = bridgeB.refreshStatus(() => new Promise((resolve) => { resolveOldB = resolve }))
  const pForcedB = bridgeB.refreshStatus(() => new Promise((resolve) => { resolveForcedB = resolve }), { force: true })

  resolveOldB(makeStatus({ snapshot: { checkedAt: '2026-12-04T09:58:00.000Z', total: 9, items: [] } }))
  await pOldB
  assert.equal(bridgeB.getSnapshot().status.snapshot.checkedAt, '2026-12-04T10:00:00.000Z', '被强刷作废的旧请求先到也不得污染状态')

  resolveForcedB(makeStatus({ snapshot: { checkedAt: '2026-12-04T10:03:00.000Z', total: 0, items: [] } }))
  await pForcedB
  assert.equal(bridgeB.getSnapshot().status.snapshot.checkedAt, '2026-12-04T10:03:00.000Z', '强刷请求返回后必须正常落库')
})

test('#85 悬浮推送卡片立即重启成功后强刷状态桥，且健康体检二次确认框按 fixableCount > 0 门控', () => {
  const alertUiSrc = readFileSync(new URL('../src/client/alert-ui.tsx', import.meta.url), 'utf8')
  const dismissIdx = alertUiSrc.indexOf('alertBridge.dismissToast()')
  const refreshIdx = alertUiSrc.indexOf('alertBridge.refreshStatus(fetchStatus, { force: true })', dismissIdx)
  assert.ok(dismissIdx > 0 && refreshIdx > dismissIdx, 'FloatingAlertCard 重启成功后应调用状态桥强刷')

  const healthPanelSrc = readFileSync(new URL('../src/client/health-panel.tsx', import.meta.url), 'utf8')
  assert.equal(healthPanelSrc.includes('confirming && fixableCount > 0'), true, '健康体检二次确认框必须门控 fixableCount > 0')
  assert.equal(healthPanelSrc.includes('confirming && issues.length > 0'), false)
})

import { Readable } from 'node:stream'
import { createRunUpdate } from '../lib/test/app/update-flow.js'
import { createDeferredCoordinator, isTargetSatisfied, reconcileSnapshotAfterDrain } from '../lib/test/app/deferred-coordinator.js'
import { mountRoutes } from '../lib/test/app/routes.js'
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

test('#86 排队守卫同包结算成功时裁剪快照并提前返回，不二次安装、不双写历史、不登记重启待办', async () => {
  const state = new UpdaterState({ ...DEFAULT_CONFIG, preferDirect: true })
  state.setSnapshot({
    checkedAt: '2026-12-04T00:00:00.000Z',
    total: 2,
    items: [
      { name: 'pkg-same', source: 'npm', installed: '1.0.0', target: '1.1.0', held: false, heldUntil: null },
      { name: 'pkg-other', source: 'npm', installed: '1.0.0', target: '1.2.0', held: false, heldUntil: null },
    ],
  })

  let drainItem = {
    source: 'drain',
    phase: 'pending',
    packageName: 'pkg-same',
    from: '1.0.0',
    target: '1.1.0',
    operationId: 'op-same-1',
    since: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    attempts: 0,
  }
  const historyEntries = []
  let marketUpdateCalls = 0
  let pnpmInstallCalls = 0
  let restartRegisterCalls = 0

  const runUpdate = createRunUpdate({
    state,
    market: {
      update: async (item) => {
        marketUpdateCalls += 1
        return { name: item.name, from: item.installed, to: item.target, result: 'succeeded', finishedAt: new Date().toISOString() }
      },
      rollback: async () => ({ ok: false }),
      operationState: async () => ({ state: 'succeeded', installedVersion: '1.1.0' }),
      installedVersions: async () => ({ 'pkg-same': '1.1.0' }),
    },
    pnpm: {
      install: async () => {
        pnpmInstallCalls += 1
        return { ok: true, detail: 'ok' }
      },
    },
    profile: {
      workspaceFile: () => null,
      profileDirs: () => [],
      readBundles: () => ['pkg-same', 'pkg-other'],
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
      register: async (req) => { if (req.source === 'restart') restartRegisterCalls += 1 },
      restart: async () => null,
    },
    log: () => {},
  })

  const res = await runUpdate('pkg-same', 'manual')
  assert.equal(res.ok, true)
  assert.equal(res.result, 'succeeded')
  assert.equal(res.to, '1.1.0')
  assert.equal(drainItem, null)
  assert.equal(marketUpdateCalls, 0, '同包已由市场装成，不得再次调用市场更新')
  assert.equal(pnpmInstallCalls, 0, '同包已由市场装成，不得再次调用 pnpm 直装')
  assert.equal(restartRegisterCalls, 0, '同包已由市场装成，不得凭空登记重启待办')
  assert.equal(historyEntries.length, 1, '只能写一条结算历史，不得双写')
  assert.equal(res.finishedAt, historyEntries[0].finishedAt, '早退返回值必须直接复用实际落盘更新记录')
  assert.equal(res.from, historyEntries[0].from)
  assert.equal(res.trigger, historyEntries[0].trigger)
  assert.deepEqual(state.snapshot.items.map((i) => i.name), ['pkg-other'], '快照必须移除已装成的同包')
})

test('#89 跨重启续做场景 A：detect 报错且 installed !== target 时保快照、透传错误且不调用 runUpdate', async () => {
  const state = new UpdaterState(DEFAULT_CONFIG)
  state.setSnapshot({
    checkedAt: '2026-12-04T09:00:00.000Z',
    total: 1,
    items: [{ name: 'pkg-existing', source: 'npm', installed: '1.0.0', target: '1.1.0', held: false, heldUntil: null }],
  })

  const restartStore = memDeferredStore({
    source: 'restart',
    phase: 'relaunching',
    packageName: 'pkg-target',
    target: '2.0.0',
    mode: 'manual',
    bootBefore: 'boot-old',
    since: '2026-12-04T00:00:00.000Z',
    updatedAt: '2026-12-04T00:00:00.000Z',
    attempts: 0,
    items: [{ packageName: 'pkg-target', target: '2.0.0' }],
  })

  let runUpdateCalls = 0
  const logs = []
  const coordinator = createDeferredCoordinator({
    adapters: {
      market: {
        detect: async () => ({ checkedAt: '2026-12-04T10:00:00.000Z', total: 0, items: [], error: '网络超时' }),
        waitReady: async () => true,
        operationState: async () => null,
        installedVersions: async () => ({ 'pkg-target': '1.0.0' }),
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
          enablePlugin: async () => ({ ok: true }),
        }),
      },
    },
    history: {
      entries: [],
      append: async (e) => [e],
      claimRestartPending: () => null,
    },
    state,
    stores: { pending: memDeferredStore(), restart: restartStore },
    runUpdate: async () => {
      runUpdateCalls += 1
      return { ok: true }
    },
    bootStartedAt: () => '2026-12-04T10:00:00.000Z',
    log: (msg) => { logs.push(msg) },
  })

  await coordinator.advanceRestart(false)
  assert.deepEqual(state.snapshot.items.map((i) => i.name), ['pkg-existing'], 'detect 返回 error 时不得冲掉已有内存快照项')
  assert.equal(runUpdateCalls, 0, 'detect 报错且未命中短路时不得继续调用注定报错的 runUpdate')
  const saved = await restartStore.load()
  assert.equal(saved?.phase, 'failed')
  assert.match(saved?.failure?.message ?? '', /检测失败：网络超时/)
  assert.ok(logs.some((m) => m.includes('网络超时')), 'detect 报错应记录日志')
})

test('#89 跨重启续做场景 B：detect 无错返回空列表且 installed 2.0.1 !== 2.0.0 时守住精确等值红线', async () => {
  const state = new UpdaterState(DEFAULT_CONFIG)
  state.setSnapshot({
    checkedAt: '2026-12-04T09:00:00.000Z',
    total: 1,
    items: [{ name: 'pkg-existing', source: 'npm', installed: '1.0.0', target: '1.1.0', held: false, heldUntil: null }],
  })

  const restartStore = memDeferredStore({
    source: 'restart',
    phase: 'relaunching',
    packageName: 'pkg-target',
    target: '2.0.0',
    mode: 'manual',
    bootBefore: 'boot-old',
    since: '2026-12-04T00:00:00.000Z',
    updatedAt: '2026-12-04T00:00:00.000Z',
    attempts: 0,
    items: [{ packageName: 'pkg-target', target: '2.0.0' }],
  })

  let runUpdateCalls = 0
  const coordinator = createDeferredCoordinator({
    adapters: {
      market: {
        detect: async () => ({ checkedAt: '2026-12-04T10:00:00.000Z', total: 0, items: [] }),
        waitReady: async () => true,
        operationState: async () => null,
        // 故意返回大于 target 的 2.0.1，验证 installed === target 红线不被放宽为 >=
        installedVersions: async () => ({ 'pkg-target': '2.0.1' }),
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
          enablePlugin: async () => ({ ok: true }),
        }),
      },
    },
    history: {
      entries: [],
      append: async (e) => [e],
      claimRestartPending: () => null,
    },
    state,
    stores: { pending: memDeferredStore(), restart: restartStore },
    runUpdate: async () => {
      runUpdateCalls += 1
      return { ok: true }
    },
    bootStartedAt: () => '2026-12-04T10:00:00.000Z',
    log: () => {},
  })

  await coordinator.advanceRestart(false)
  assert.deepEqual(state.snapshot.items, [], 'detect 无错时应更新快照')
  assert.equal(runUpdateCalls, 1, 'installed (2.0.1) !== target (2.0.0) 时不得误判为已装好短路')
})

test('#86 回环路由请求体加固：超 64KB 返回 413、畸形 JSON 或数组返回 400、空载荷保持兼容', async () => {
  const routes = new Map()
  const webCtx = {
    webServer: {
      port: 19999,
      register(route) {
        routes.set(route.path, route.handler)
        return () => { routes.delete(route.path) }
      },
    },
  }
  const state = new UpdaterState(DEFAULT_CONFIG)
  const dispose = mountRoutes(webCtx, state, {
    refresh: async () => state.snapshot,
    update: async () => ({ ok: true }),
    updateAll: async () => ({ ok: true, done: 0 }),
    rollback: async () => ({ ok: true }),
    rollbackVersions: () => [],
    changelog: async () => ({ kind: 'none', commits: [], releases: [] }),
    history: async () => [],
    stores: { pending: memDeferredStore(), restart: memDeferredStore() },
    logs: async () => [],
    setConfig: () => {},
  })

  const invokePost = async (suffix, bodyText) => {
    const handler = routes.get(`/plugins/dsh-plugin-updater/${suffix}`)
    assert.ok(handler)
    const req = Readable.from(bodyText === undefined ? [] : [Buffer.from(bodyText, 'utf8')])
    req.method = 'POST'
    req.url = `/plugins/dsh-plugin-updater/${suffix}`
    req.headers = { host: '127.0.0.1:19999', origin: 'http://127.0.0.1:19999' }
    let statusCode = 0
    let payload = ''
    const res = {
      headersSent: false,
      writeHead(code) { statusCode = code; this.headersSent = true },
      end(data) { payload = String(data ?? '') },
      destroy() {},
    }
    await handler(req, res)
    return { statusCode, json: JSON.parse(payload) }
  }

  try {
    // 1) 超过 64KB -> 413
    const huge = JSON.stringify({ pad: 'a'.repeat(65 * 1024) })
    const r413 = await invokePost('config', huge)
    assert.equal(r413.statusCode, 413)
    assert.equal(r413.json.ok, false)

    // 2) 畸形 JSON -> 400
    const rBadJson = await invokePost('config', '{not-valid-json')
    assert.equal(rBadJson.statusCode, 400)
    assert.equal(rBadJson.json.ok, false)

    // 3) 非对象数组载荷 -> 400
    const rArray = await invokePost('config', '[1, 2, 3]')
    assert.equal(rArray.statusCode, 400)
    assert.equal(rArray.json.ok, false)

    // 4) 原始值载荷 -> 400
    const rPrim = await invokePost('config', '"hello"')
    assert.equal(rPrim.statusCode, 400)
    assert.equal(rPrim.json.ok, false)

    // 5) 空请求体 -> 200 兼容无载荷 POST
    const rEmpty = await invokePost('refresh', undefined)
    assert.equal(rEmpty.statusCode, 200)
    assert.ok(rEmpty.json.snapshot)

    const rBlank = await invokePost('refresh', '   ')
    assert.equal(rBlank.statusCode, 200)
    assert.ok(rBlank.json.snapshot)
  } finally {
    dispose()
  }
})

test('#86 src/index.ts 启动协程在 waitReady 后检查 disposed 卸载标志，且延后至启动完成后暴露 rescheduleTick', () => {
  const src = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8')
  const waitIdx = src.indexOf('await adapters.market.waitReady()')
  const disposedAfterWaitIdx = src.indexOf('if (disposed) return', waitIdx)
  const resumeIdx = src.indexOf('await scheduler.resumeRestartOnBoot()')
  const tickIdx = src.indexOf('await scheduler.tick()')
  const exposeIdx = src.indexOf('rescheduleTick = scheduleNext')

  assert.ok(waitIdx > 0 && disposedAfterWaitIdx > waitIdx && resumeIdx > disposedAfterWaitIdx, 'waitReady 后必须检查 disposed 再执行 resumeRestartOnBoot')
  assert.ok(tickIdx > resumeIdx && exposeIdx > tickIdx, 'rescheduleTick 只能在启动初始化完成后暴露')
})

import * as rollbackMod from '../lib/test/app/rollback.js'
import { createHostActions } from '../lib/test/infra/host-actions.js'
import * as pnpmUpdateMod from '../lib/test/infra/pnpm-update.js'
import { readInstalledVersion } from '../lib/test/infra/profile-file.js'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

test('#87 D1–D3 架构接缝纯化：清除废弃回退导出、窄化宿主动作适配器、收敛已装版本读取并清理薄转发', () => {
  // D1: 废弃导出已删除
  assert.equal('rollbackOne' in rollbackMod, false)
  assert.equal('maybeRollbackAfterUpdate' in rollbackMod, false)
  assert.equal(typeof rollbackMod.createRollbackController, 'function')

  // D2: 宿主动作适配器不含 runUpdate
  const hostActions = createHostActions()
  assert.equal('runUpdate' in hostActions, false)
  for (const key of ['currentBoot', 'hasActiveSessions', 'stopHost', 'relaunchHost', 'enablePlugin']) {
    assert.equal(typeof hostActions[key], 'function')
  }

  // D3: pnpm-update 不再保留零调用薄转发，profile-file 的 readInstalledVersion 支持显式目录参数
  assert.equal('writePackageDep' in pnpmUpdateMod, false)
  assert.equal('reinstall' in pnpmUpdateMod, false)
  const dir = mkdtempSync(join(tmpdir(), 'dsh-post-m3-ver-'))
  try {
    mkdirSync(join(dir, 'node_modules', 'demo-pkg'), { recursive: true })
    writeFileSync(join(dir, 'node_modules', 'demo-pkg', 'package.json'), JSON.stringify({ name: 'demo-pkg', version: '3.2.1' }))
    assert.equal(readInstalledVersion('demo-pkg', dir), '3.2.1')
    assert.equal(readInstalledVersion('../escape', dir), null)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

import { fetchStatus as clientFetchStatus } from '../lib/test/client-api.js'

test('#90 前端 api request 在 !res.ok 时优先透传 JSON error/message，非 JSON 回退 HTTP status', async () => {
  const origFetch = globalThis.fetch
  try {
    globalThis.fetch = async () => ({
      ok: false,
      status: 413,
      json: async () => ({ ok: false, error: '请求体超过 64KB 上限' }),
    })
    await assert.rejects(() => clientFetchStatus(), /请求体超过 64KB 上限/)

    globalThis.fetch = async () => ({
      ok: false,
      status: 400,
      json: async () => ({ ok: false, message: '参数错误' }),
    })
    await assert.rejects(() => clientFetchStatus(), /参数错误/)

    globalThis.fetch = async () => ({
      ok: false,
      status: 400,
      json: async () => ({ ok: false, error: '   ', message: '具体错误' }),
    })
    await assert.rejects(() => clientFetchStatus(), /具体错误/)

    globalThis.fetch = async () => ({
      ok: false,
      status: 500,
      json: async () => ({ ok: false, error: '   ' }),
    })
    await assert.rejects(() => clientFetchStatus(), /HTTP 500/)

    globalThis.fetch = async () => ({
      ok: false,
      status: 502,
      json: async () => { throw new Error('invalid json') },
    })
    await assert.rejects(() => clientFetchStatus(), /HTTP 502/)
  } finally {
    globalThis.fetch = origFetch
  }
})

test('#89 排队装成 1.1.0 但快照目标已升至 1.2.0 时不误删、不早退，且 from 更新为 1.1.0', async () => {
  const state = new UpdaterState({ ...DEFAULT_CONFIG, preferDirect: false })
  state.setSnapshot({
    checkedAt: '2026-12-04T00:00:00.000Z',
    total: 1,
    items: [
      { name: 'pkg-upgrade', source: 'npm', installed: '1.0.0', target: '1.2.0', held: false, heldUntil: null },
    ],
  })

  let drainItem = {
    source: 'drain',
    phase: 'pending',
    packageName: 'pkg-upgrade',
    from: '1.0.0',
    target: '1.1.0',
    operationId: 'op-up-1',
    since: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    attempts: 0,
  }
  const historyEntries = []
  const updatedItems = []

  const runUpdate = createRunUpdate({
    state,
    market: {
      update: async (item) => {
        updatedItems.push({ ...item })
        return { name: item.name, from: item.installed, to: item.target, result: 'succeeded', finishedAt: new Date().toISOString() }
      },
      rollback: async () => ({ ok: false }),
      operationState: async () => ({ state: 'succeeded', installedVersion: '1.1.0' }),
      installedVersions: async () => ({ 'pkg-upgrade': '1.1.0' }),
    },
    pnpm: { install: async () => ({ ok: true, detail: 'ok' }) },
    profile: {
      workspaceFile: () => null,
      profileDirs: () => [],
      readBundles: () => ['pkg-upgrade'],
      restoreBundles: () => false,
      disablePlugin: async () => ({ ok: true }),
      readDependency: () => '1.1.0',
      hasPackage: () => true,
      enablePlugin: async () => ({ ok: true }),
    },
    history: {
      append: async (entry) => { historyEntries.unshift(entry); return historyEntries },
    },
    deferred: {
      drain: async () => drainItem,
      drop: async () => { drainItem = null },
      register: async () => null,
      restart: async () => null,
    },
    log: () => {},
  })

  const res = await runUpdate('pkg-upgrade', 'manual')
  assert.equal(res.ok, true)
  assert.equal(res.from, '1.1.0', '本轮更新的 from 必须刷新为排队装成的 1.1.0')
  assert.equal(res.to, '1.2.0')
  assert.equal(updatedItems.length, 1, '目标升至 1.2.0 时不得早退，必须继续执行本轮更新')
  assert.equal(updatedItems[0].installed, '1.1.0')
  assert.equal(historyEntries.length, 2, '应先写 1.0.0->1.1.0 结算记录，再写 1.1.0->1.2.0 本轮记录')
  assert.deepEqual(state.snapshot.items, [], '1.2.0 装完后快照才清空')
})

test('#89 后台 settleDrain() 成功后同步裁剪或刷新内存快照', async () => {
  const state = new UpdaterState(DEFAULT_CONFIG)
  state.setSnapshot({
    checkedAt: '2026-12-04T09:00:00.000Z',
    total: 2,
    items: [
      { name: 'pkg-done', source: 'npm', installed: '1.0.0', target: '1.1.0', held: false, heldUntil: null },
      { name: 'pkg-higher', source: 'npm', installed: '1.0.0', target: '1.2.0', held: false, heldUntil: null },
    ],
  })

  const pendingStore = memDeferredStore({
    source: 'drain',
    phase: 'pending',
    packageName: 'pkg-done',
    from: '1.0.0',
    target: '1.1.0',
    operationId: 'op-bg-1',
    since: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    attempts: 0,
  })

  const coordinator = createDeferredCoordinator({
    adapters: {
      market: {
        detect: async () => state.snapshot,
        waitReady: async () => true,
        operationState: async () => ({ state: 'succeeded', installedVersion: '1.1.0' }),
        installedVersions: async () => ({ 'pkg-done': '1.1.0', 'pkg-higher': '1.1.0' }),
      },
      pnpm: { install: async () => ({ ok: true, detail: 'ok' }) },
      profile: {
        readDependency: () => '1.0.0',
        hasPackage: () => true,
        enablePlugin: async () => ({ ok: true }),
        hostActions: () => ({
          currentBoot: async () => 'boot-1',
          hasActiveSessions: async () => false,
          stopHost: async () => {},
          relaunchHost: async () => {},
          enablePlugin: async () => ({ ok: true }),
        }),
      },
    },
    history: { entries: [], append: async (e) => [e], claimRestartPending: () => null },
    state,
    stores: { pending: pendingStore, restart: memDeferredStore() },
    runUpdate: async () => ({ ok: true }),
    bootStartedAt: () => '2026-12-04T09:00:00.000Z',
    log: () => {},
  })

  assert.equal(await coordinator.settleDrain(), true)
  assert.deepEqual(state.snapshot.items.map((i) => i.name), ['pkg-higher'], '目标已满足的 pkg-done 应从快照移除')

  // 再测快照目标高于已装版本：原地更新 installed 为 1.1.0 而非移除
  await pendingStore.save({
    source: 'drain',
    phase: 'pending',
    packageName: 'pkg-higher',
    from: '1.0.0',
    target: '1.1.0',
    operationId: 'op-bg-2',
    since: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    attempts: 0,
  })
  assert.equal(await coordinator.settleDrain(), true)
  assert.equal(state.snapshot.items.length, 1)
  assert.equal(state.snapshot.items[0].name, 'pkg-higher')
  assert.equal(state.snapshot.items[0].installed, '1.1.0')
  assert.equal(state.snapshot.items[0].target, '1.2.0')
})

test('#91 AlertBridge: patchStatus 后非 force refreshStatus 发出新请求，且不破坏 ensurePolling 并发去重', async () => {
  const bridge = createAlertBridge({ storage: null })
  bridge.onStatus(makeStatus({ snoozeUntil: null }))

  let calls = 0
  let resolveReq1
  let resolveReq2
  const p1 = bridge.refreshStatus(() => {
    calls += 1
    return new Promise((resolve) => { resolveReq1 = resolve })
  })
  // 无 patchStatus 时并发调用必须复用同一在途请求
  const p1Dup = bridge.refreshStatus(() => {
    calls += 1
    return Promise.resolve(makeStatus())
  })
  assert.equal(calls, 1, '无 patchStatus 时并发 refreshStatus 必须去重')
  assert.equal(p1Dup, p1)

  // patchStatus 作废旧在途请求并清空 inflight
  bridge.patchStatus({ snoozeUntil: '2026-12-04T12:00:00.000Z' })

  const p2 = bridge.refreshStatus(() => {
    calls += 1
    return new Promise((resolve) => { resolveReq2 = resolve })
  })
  assert.equal(calls, 2, 'patchStatus 后非 force refreshStatus 必须发出新请求而非复用僵尸请求')

  resolveReq1(makeStatus({ snoozeUntil: null }))
  await p1
  assert.equal(bridge.getSnapshot().status.snoozeUntil, '2026-12-04T12:00:00.000Z')

  const p3 = bridge.refreshStatus(() => {
    calls += 1
    return Promise.resolve(makeStatus())
  })
  assert.equal(calls, 2, 'p1 结束后不得清空 p2 的在途去重槽位')
  assert.equal(p3, p2, '第 3 次非 force refreshStatus 必须复用在途 p2')

  resolveReq2(makeStatus({ snoozeUntil: '2026-12-04T13:00:00.000Z' }))
  await p2
  assert.equal(bridge.getSnapshot().status.snoozeUntil, '2026-12-04T13:00:00.000Z')
})

test('#91 回环路由 413 边界：65536B 通过、65537B 与超大 content-length 预检返回 413 且附带 connection: close', async () => {
  const routes = new Map()
  const webCtx = {
    webServer: {
      port: 19998,
      register(route) {
        routes.set(route.path, route.handler)
        return () => { routes.delete(route.path) }
      },
    },
  }
  const state = new UpdaterState(DEFAULT_CONFIG)
  const dispose = mountRoutes(webCtx, state, {
    refresh: async () => state.snapshot,
    update: async () => ({ ok: true }),
    updateAll: async () => ({ ok: true, done: 0 }),
    rollback: async () => ({ ok: true }),
    rollbackVersions: () => [],
    changelog: async () => ({ kind: 'none', commits: [], releases: [] }),
    history: async () => [],
    stores: { pending: memDeferredStore(), restart: memDeferredStore() },
    logs: async () => [],
    setConfig: () => {},
  })

  const invokeRaw = async (bodyBuf, extraHeaders = {}) => {
    const handler = routes.get('/plugins/dsh-plugin-updater/config')
    let streamRead = false
    const req = Readable.from(bodyBuf === null ? [] : (function* () { streamRead = true; yield bodyBuf })())
    req.method = 'POST'
    req.url = '/plugins/dsh-plugin-updater/config'
    req.headers = { host: '127.0.0.1:19998', origin: 'http://127.0.0.1:19998', ...extraHeaders }
    let statusCode = 0
    let headers = {}
    let payload = ''
    const res = {
      headersSent: false,
      writeHead(code, hdrs = {}) { statusCode = code; headers = hdrs; this.headersSent = true },
      end(data) { payload = String(data ?? '') },
      destroy() {},
    }
    await handler(req, res)
    return { statusCode, headers, json: JSON.parse(payload), streamRead }
  }

  try {
    // 恰好 65536B JSON 对象 -> 200
    const prefix = '{"pad":"'
    const suffix = '"}'
    const exact64k = Buffer.from(prefix + 'a'.repeat(65536 - prefix.length - suffix.length) + suffix, 'utf8')
    assert.equal(exact64k.length, 65536)
    const rOk = await invokeRaw(exact64k)
    assert.equal(rOk.statusCode, 200)
    assert.equal(rOk.json.ok, true)

    // 65537B -> 413 + connection: close
    const over64k = Buffer.from(prefix + 'a'.repeat(65537 - prefix.length - suffix.length) + suffix, 'utf8')
    assert.equal(over64k.length, 65537)
    const rOver = await invokeRaw(over64k)
    assert.equal(rOver.statusCode, 413)
    assert.equal(rOver.headers.connection, 'close')
    assert.equal(rOver.json.ok, false)

    // content-length 预检超 64KB -> 立即 413 + connection: close 且不读流
    const rHeader = await invokeRaw(Buffer.from('{}', 'utf8'), { 'content-length': '65537' })
    assert.equal(rHeader.statusCode, 413)
    assert.equal(rHeader.headers.connection, 'close')
    assert.equal(rHeader.streamRead, false, 'content-length 预检超限时应立即拒绝而不消费请求流')
  } finally {
    dispose()
  }
})

test('#91 启动卸载守卫、pendingTimer 延后挂载与悬浮卡重启失败强刷状态桥', () => {
  const indexSrc = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8')
  const loadHistoryIdx = indexSrc.indexOf('await historyRepo.load()')
  const disposedAfterHistoryIdx = indexSrc.indexOf('if (disposed) return', loadHistoryIdx)
  const markEffectiveIdx = indexSrc.indexOf('await scheduler.markEffectiveNow()')
  assert.ok(
    loadHistoryIdx > 0 && disposedAfterHistoryIdx > loadHistoryIdx && markEffectiveIdx > disposedAfterHistoryIdx,
    'historyRepo.load() 后必须检查 disposed 再执行 markEffectiveNow()',
  )
  const tickIdx = indexSrc.indexOf('await scheduler.tick()')
  const firstStartPendingIdx = indexSrc.indexOf('startPendingTimer()', tickIdx)
  const catchIdx = indexSrc.indexOf("logError('boot-tick', error)")
  const catchStartPendingIdx = indexSrc.indexOf('startPendingTimer()', catchIdx)
  assert.ok(firstStartPendingIdx > tickIdx && catchStartPendingIdx > catchIdx, 'pendingTimer 必须延后至启动初始化完成后（含 .catch 非卸载分支）挂载')

  const alertUiSrc = readFileSync(new URL('../src/client/alert-ui.tsx', import.meta.url), 'utf8')
  const notOkIdx = alertUiSrc.indexOf('if (!res.ok)')
  const returnIdx = alertUiSrc.indexOf('return', notOkIdx)
  const failRefreshIdx = alertUiSrc.indexOf('alertBridge.refreshStatus(fetchStatus, { force: true })', notOkIdx)
  assert.ok(notOkIdx > 0 && failRefreshIdx > notOkIdx && failRefreshIdx < returnIdx, '悬浮卡重启返回 !res.ok 时应补强刷状态桥')
})

test('#94 排队装成 1.3.0 而旧快照目标为 1.2.0 时移除快照并早退成功，不触发反降级；非法 SemVer 回退精确等值', async () => {
  // 纯函数与非法 SemVer 回退精确等值验证
  assert.equal(isTargetSatisfied(null, '1.0.0'), true)
  assert.equal(isTargetSatisfied('1.2.0', '1.3.0'), true)
  assert.equal(isTargetSatisfied('1.2.0', '1.2.0'), true)
  assert.equal(isTargetSatisfied('1.2.0', '1.1.0'), false)
  assert.equal(isTargetSatisfied('custom-tag', 'custom-tag'), true)
  assert.equal(isTargetSatisfied('custom-tag', 'other-tag'), false)
  assert.equal(isTargetSatisfied('1.2.0', 'not-semver'), false)

  // reconcileSnapshotAfterDrain 直接验证：更高版本移除、非法 SemVer 不等则保留并刷新 installed
  const directState = new UpdaterState(DEFAULT_CONFIG)
  directState.setSnapshot({
    checkedAt: '2026-12-04T00:00:00.000Z',
    total: 2,
    items: [
      { name: 'pkg-newer', source: 'npm', installed: '1.0.0', target: '1.2.0', held: false, heldUntil: null },
      { name: 'pkg-custom', source: 'npm', installed: 'old-tag', target: 'target-tag', held: false, heldUntil: null },
    ],
  })
  reconcileSnapshotAfterDrain(directState, 'pkg-newer', '1.3.0')
  assert.deepEqual(directState.snapshot.items.map((i) => i.name), ['pkg-custom'], '已装 1.3.0 高于快照目标 1.2.0 时必须移除快照项')
  reconcileSnapshotAfterDrain(directState, 'pkg-custom', 'other-tag')
  assert.equal(directState.snapshot.items.length, 1, '非法 SemVer 不等时不得误删快照项')
  assert.equal(directState.snapshot.items[0].installed, 'other-tag')
  reconcileSnapshotAfterDrain(directState, 'pkg-custom', 'target-tag')
  assert.deepEqual(directState.snapshot.items, [], '非法 SemVer 精确相等时应移除快照项')

  // runUpdate 端到端排队守卫反降级验证
  const state = new UpdaterState({ ...DEFAULT_CONFIG, preferDirect: true })
  state.setSnapshot({
    checkedAt: '2026-12-04T00:00:00.000Z',
    total: 1,
    items: [
      { name: 'pkg-anti-downgrade', source: 'npm', installed: '1.0.0', target: '1.2.0', held: false, heldUntil: null },
    ],
  })
  let drainItem = {
    source: 'drain',
    phase: 'pending',
    packageName: 'pkg-anti-downgrade',
    from: '1.0.0',
    target: '1.3.0',
    operationId: 'op-ad-1',
    since: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    attempts: 0,
  }
  const historyEntries = []
  let marketUpdateCalls = 0
  let pnpmInstallCalls = 0

  const runUpdate = createRunUpdate({
    state,
    market: {
      update: async (item) => {
        marketUpdateCalls += 1
        return { name: item.name, from: item.installed, to: item.target, result: 'succeeded', finishedAt: new Date().toISOString() }
      },
      rollback: async () => ({ ok: false }),
      operationState: async () => ({ state: 'succeeded', installedVersion: '1.3.0' }),
      installedVersions: async () => ({ 'pkg-anti-downgrade': '1.3.0' }),
    },
    pnpm: {
      install: async () => {
        pnpmInstallCalls += 1
        return { ok: true, detail: 'ok' }
      },
    },
    profile: {
      workspaceFile: () => null,
      profileDirs: () => [],
      readBundles: () => ['pkg-anti-downgrade'],
      restoreBundles: () => false,
      disablePlugin: async () => ({ ok: true }),
      readDependency: () => '1.3.0',
      hasPackage: () => true,
      enablePlugin: async () => ({ ok: true }),
    },
    history: {
      append: async (entry) => { historyEntries.unshift(entry); return historyEntries },
    },
    deferred: {
      drain: async () => drainItem,
      drop: async () => { drainItem = null },
      register: async () => null,
      restart: async () => null,
    },
    log: () => {},
  })

  const res = await runUpdate('pkg-anti-downgrade', 'manual')
  assert.equal(res.ok, true)
  assert.equal(res.result, 'succeeded')
  assert.equal(res.to, '1.3.0')
  assert.equal(drainItem, null)
  assert.equal(pnpmInstallCalls, 0, '已装 1.3.0 满足旧目标 1.2.0，严禁调用 pnpm.install 反降级')
  assert.equal(marketUpdateCalls, 0, '已装 1.3.0 满足旧目标 1.2.0，严禁调用 market.update 反降级')
  assert.deepEqual(state.snapshot.items, [], '快照项应已移除')
  assert.equal(historyEntries.length, 1)
})

test('#89 跨重启续做场景 C：detect 返回 error 且 installed === target 同时成立时，优先精确等值短路返回 ok: true', async () => {
  const state = new UpdaterState(DEFAULT_CONFIG)
  state.setSnapshot({
    checkedAt: '2026-12-04T09:00:00.000Z',
    total: 1,
    items: [{ name: 'pkg-existing', source: 'npm', installed: '1.0.0', target: '1.1.0', held: false, heldUntil: null }],
  })

  const restartStore = memDeferredStore({
    source: 'restart',
    phase: 'relaunching',
    packageName: 'pkg-target',
    target: '2.0.0',
    mode: 'manual',
    bootBefore: 'boot-old',
    since: '2026-12-04T00:00:00.000Z',
    updatedAt: '2026-12-04T00:00:00.000Z',
    attempts: 0,
    items: [{ packageName: 'pkg-target', target: '2.0.0' }],
  })

  let runUpdateCalls = 0
  let enableCalls = 0
  const historyEntries = []
  const coordinator = createDeferredCoordinator({
    adapters: {
      market: {
        detect: async () => ({ checkedAt: '2026-12-04T10:00:00.000Z', total: 0, items: [], error: '网络波动' }),
        waitReady: async () => true,
        operationState: async () => null,
        installedVersions: async () => ({ 'pkg-target': '2.0.0' }),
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
          enablePlugin: async () => { enableCalls += 1; return { ok: true } },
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
    runUpdate: async () => {
      runUpdateCalls += 1
      return { ok: true }
    },
    bootStartedAt: () => '2026-12-04T10:00:00.000Z',
    log: () => {},
  })

  await coordinator.advanceRestart(false)
  assert.deepEqual(state.snapshot.items.map((i) => i.name), ['pkg-existing'], 'detect 报错时仍应保留既有快照')
  assert.equal(runUpdateCalls, 0, 'installed === target 精确命中时应短路，不调用 runUpdate')
  assert.equal(enableCalls, 1, '短路返回 ok: true 后应继续完成重新启用并收敛')
  assert.equal(await restartStore.load(), null, '重启待办应已收敛清空')
  assert.equal(historyEntries.length, 1)
  assert.equal(historyEntries[0].result, 'succeeded')
  assert.equal(historyEntries[0].to, '2.0.0')
})

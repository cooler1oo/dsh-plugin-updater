/**
 * Post-M3 轻量加固与架构纯化（Spec #84）行为回归测试：
 * - Post-M3-1 (#85): 前端状态桥单调代际防竞态、写后强刷通道与交互微调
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
import { createDeferredCoordinator } from '../lib/test/app/deferred-coordinator.js'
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
  assert.deepEqual(state.snapshot.items.map((i) => i.name), ['pkg-other'], '快照必须移除已装成的同包')
})

test('#86 跨重启续做 detect 返回带错误快照时保留既有内存快照项，且严守 installed === target 精确等值红线', async () => {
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
        detect: async () => ({ checkedAt: '2026-12-04T10:00:00.000Z', total: 0, items: [], error: '网络超时' }),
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
          runUpdate: async () => ({ ok: true }),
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
  assert.deepEqual(state.snapshot.items.map((i) => i.name), ['pkg-existing'], 'detect 返回 error 时不得冲掉已有内存快照项')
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

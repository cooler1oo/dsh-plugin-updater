/**
 * M3-2（#70）持久化「临时勿扰 2 小时」与调度/启动重启门控行为测试：
 * - snooze-state.json 独立持久化、重启恢复、到期失效、损坏/缺失兜底
 * - 调度器门控（阻断自动更新、settleDrain 与 pending 自动重启，不阻断跨重启收尾）
 * - 协调器门控（阻断 pending 自动重启与孤儿认领，无条件放行 relaunching/updating/reenabling）
 * - 启动加载顺序（先等 snoozeRepo.load() 再 advanceRestart(true)）
 * - HTTP 路由（GET /status 下发 snoozeUntil、POST /snooze 同源与 400 参数校验）
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import {
  SNOOZE_DURATION_MS,
  activeSnoozeUntil,
  isSnoozeActive,
  normalizeSnoozeState,
  snoozeRemainingMinutes,
} from '../lib/test/shared/snooze.js'
import { createMemorySnoozeStore, createSnoozeRepository } from '../lib/test/domain/snooze.js'
import { createSnoozeStore, SNOOZE_FILE } from '../lib/test/infra/snooze-store.js'
import { createUpdateScheduler } from '../lib/test/app/scheduler.js'
import { createDeferredCoordinator } from '../lib/test/app/deferred-coordinator.js'
import { mountRoutes } from '../lib/test/app/routes.js'
import { UpdaterState } from '../lib/test/domain/state.js'

test('shared/snooze: 边界时间、空输入与剩余分钟计算', () => {
  const now = Date.parse('2026-12-04T10:00:00.000Z')
  const future = '2026-12-04T12:00:00.000Z'
  const past = '2026-12-04T09:59:59.000Z'

  assert.equal(isSnoozeActive(future, now), true)
  assert.equal(isSnoozeActive(past, now), false)
  assert.equal(isSnoozeActive(null, now), false)
  assert.equal(isSnoozeActive(undefined, now), false)
  assert.equal(isSnoozeActive('not-a-date', now), false)

  assert.equal(activeSnoozeUntil(future, now), future)
  assert.equal(activeSnoozeUntil(past, now), null)
  assert.equal(snoozeRemainingMinutes(future, now), 120)
  assert.equal(snoozeRemainingMinutes(past, now), 0)

  assert.deepEqual(normalizeSnoozeState(null), { snoozeUntil: null })
  assert.deepEqual(normalizeSnoozeState([]), { snoozeUntil: null })
  assert.deepEqual(normalizeSnoozeState({ snoozeUntil: 'bad' }), { snoozeUntil: null })
})

test('infra/snooze-store + domain/snooze: 独立落盘 snooze-state.json、重启恢复、到期失效与损坏兜底', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'updater-snooze-'))
  const prevDir = process.env.DSH_PLUGIN_DATA_DIR
  process.env.DSH_PLUGIN_DATA_DIR = dir

  try {
    let clock = Date.parse('2026-12-04T10:00:00.000Z')
    const store1 = createSnoozeStore()
    const repo1 = createSnoozeRepository(store1, () => clock)

    // 缺失文件安全回退为未勿扰
    assert.equal(await repo1.load(), null)
    assert.equal(repo1.isActive(), false)

    // 开启 2 小时勿扰并独立落盘
    const until = await repo1.activate()
    assert.equal(until, new Date(clock + SNOOZE_DURATION_MS).toISOString())
    assert.equal(existsSync(join(dir, SNOOZE_FILE)), true)
    assert.equal(existsSync(join(dir, 'config.json')), false)
    assert.equal(existsSync(join(dir, 'policies.json')), false)

    // 模拟重启 DSH：新仓库在 1 小时后加载仍有效
    clock += 60 * 60 * 1000
    const repo2 = createSnoozeRepository(createSnoozeStore(), () => clock)
    assert.equal(await repo2.load(), until)
    assert.equal(repo2.isActive(), true)

    // 超过 2 小时后自动失效
    clock += 61 * 60 * 1000
    assert.equal(repo2.isActive(), false)
    assert.equal(repo2.until(), null)

    // 手动重新开启再解除
    await repo2.activate()
    assert.equal(repo2.isActive(), true)
    await repo2.clear()
    assert.equal(repo2.isActive(), false)

    // 损坏 JSON 安全回退为未勿扰
    writeFileSync(join(dir, SNOOZE_FILE), '{broken-json', 'utf8')
    const repo3 = createSnoozeRepository(createSnoozeStore(), () => clock)
    assert.equal(await repo3.load(), null)
    assert.equal(repo3.isActive(), false)
  } finally {
    if (prevDir === undefined) delete process.env.DSH_PLUGIN_DATA_DIR
    else process.env.DSH_PLUGIN_DATA_DIR = prevDir
  }
})

test('UpdateScheduler: 勿扰期内跳过自动更新、settleDrain 与 pending 自动重启，但绝不阻断跨重启收尾', async () => {
  let clock = Date.parse('2026-12-04T10:00:00.000Z')
  const snoozeRepo = createSnoozeRepository(createMemorySnoozeStore(), () => clock)
  await snoozeRepo.activate()

  const state = new UpdaterState({ autoUpdate: true, allowRestart: true, activeWindow: '00:00-23:59' })
  let settleDrainCalls = 0
  let runUpdateCalls = 0
  let advanceCalls = 0
  let pendingRestart = {
    phase: 'pending',
    packageName: 'pkg-a',
    target: '1.1.0',
    source: 'restart',
    mode: 'auto',
    since: new Date(clock).toISOString(),
    attempts: 0,
    updatedAt: new Date(clock).toISOString(),
  }

  const scheduler = createUpdateScheduler({
    state,
    snooze: snoozeRepo,
    market: {
      detect: async () => ({
        checkedAt: new Date(clock).toISOString(),
        total: 1,
        items: [{ name: 'pkg-a', source: 'npm', installed: '1.0.0', target: '1.1.0', held: false, heldUntil: null }],
      }),
    },
    history: {
      entries: [],
      pruneIfDue: async () => 0,
      markEffective: async () => false,
      lastAttemptAt: () => null,
    },
    coordinator: {
      settleDrain: async () => { settleDrainCalls += 1; return false },
      advanceRestart: async () => { advanceCalls += 1 },
      forceRestart: async () => null,
      dismissRestart: async () => false,
      restartPending: async () => pendingRestart,
    },
    runUpdate: async () => {
      runUpdateCalls += 1
      return { ok: true, result: 'succeeded', to: '1.1.0' }
    },
    bootStartedAt: () => new Date(clock - 10_000).toISOString(),
    now: () => clock,
    log: () => {},
  })

  // 勿扰期内 pending 阶段：跳过 settleDrain、自动更新与 pending 自动重启
  await scheduler.tick()
  assert.equal(settleDrainCalls, 0)
  assert.equal(runUpdateCalls, 0)
  assert.equal(advanceCalls, 0)

  // 勿扰期内已跨重启边界（relaunching）：必须无条件推进收尾
  pendingRestart = { ...pendingRestart, phase: 'relaunching' }
  await scheduler.tick()
  assert.equal(advanceCalls, 1)
  assert.equal(settleDrainCalls, 0)
  assert.equal(runUpdateCalls, 0)

  // 勿扰到期后自动恢复巡查与更新
  pendingRestart = null
  clock += SNOOZE_DURATION_MS + 1_000
  await scheduler.tick()
  assert.equal(settleDrainCalls, 1)
  assert.equal(runUpdateCalls, 1)
})

test('DeferredCoordinator: 启动先加载勿扰再 advanceRestart(true)，阻断 pending 自动重启但放行 relaunching 收尾', async () => {
  let clock = Date.parse('2026-12-04T10:00:00.000Z')
  const snoozeStore = createMemorySnoozeStore({
    snoozeUntil: new Date(clock + SNOOZE_DURATION_MS).toISOString(),
  })
  const snoozeRepo = createSnoozeRepository(snoozeStore, () => clock)

  let restartState = {
    phase: 'pending',
    packageName: 'pkg-a',
    target: '1.1.0',
    source: 'restart',
    mode: 'auto',
    since: new Date(clock).toISOString(),
    attempts: 0,
    updatedAt: new Date(clock).toISOString(),
  }
  const events = []
  const restartStore = {
    load: async () => restartState,
    save: async (next) => { restartState = next },
    clear: async () => { restartState = null },
  }
  const emptyStore = { load: async () => null, save: async () => {}, clear: async () => {} }
  const state = new UpdaterState({ allowRestart: true })

  const coordinator = createDeferredCoordinator({
    adapters: {
      market: {
        detect: async () => state.snapshot,
        waitReady: async () => { events.push('waitReady'); return true },
        operationState: async () => null,
        installedVersions: async () => ({ 'pkg-a': '1.1.0' }),
      },
      pnpm: { install: async () => ({ ok: true, detail: 'ok' }) },
      profile: {
        readDependency: () => '1.1.0',
        hasPackage: () => true,
        hostActions: () => ({
          currentBoot: async () => 'boot-B',
          hasActiveSessions: async () => false,
          runUpdate: async () => { events.push('runUpdate'); return { ok: true } },
          enablePlugin: async (name) => { events.push(`enable:${name}`); return { ok: true } },
          stopHost: async () => { events.push('stopHost') },
          relaunchHost: async () => { events.push('relaunchHost') },
        }),
      },
    },
    history: {
      entries: [],
      append: async () => [],
      claimRestartPending: () => null,
    },
    state,
    stores: { pending: emptyStore, restart: restartStore },
    runUpdate: async () => ({ ok: true }),
    isSnoozed: () => snoozeRepo.isActive(),
    bootStartedAt: () => new Date(clock).toISOString(),
    log: () => {},
  })

  // 启动恢复链：先 load 勿扰仓库再 advanceRestart(true)，pending 自动重启被拦截
  await snoozeRepo.load()
  await coordinator.advanceRestart(true)
  assert.equal(events.includes('stopHost'), false)
  assert.equal(restartState.phase, 'pending')

  // 若已跨重启边界进入 relaunching，即使处于勿扰期也必须无条件完成收尾与重新启用
  restartState = { ...restartState, phase: 'relaunching', bootBefore: 'boot-A' }
  await coordinator.advanceRestart(true)
  assert.ok(events.includes('enable:pkg-a'))
  assert.equal(restartState, null)
})

test('HTTP 路由: GET /status 返回 snoozeUntil，POST /snooze 校验同源与参数', async () => {
  const routes = new Map()
  const state = new UpdaterState()
  const snoozeRepo = createSnoozeRepository(createMemorySnoozeStore())
  const emptyStore = { load: async () => null, save: async () => {}, clear: async () => {} }

  mountRoutes(
    {
      webServer: {
        port: 12346,
        register(route) { routes.set(route.path, route.handler); return () => {} },
      },
    },
    state,
    {
      refresh: async () => state.snapshot,
      update: async () => ({ ok: true }),
      updateAll: async () => ({ ok: true, done: 0 }),
      rollback: async () => ({ ok: true }),
      rollbackVersions: () => [],
      changelog: async () => ({ kind: 'none', releases: [] }),
      history: async () => [],
      stores: { pending: emptyStore, restart: emptyStore },
      logs: async () => [],
      setConfig: () => {},
      snoozeUntil: () => snoozeRepo.until(),
      setSnooze: async (action) => action === 'enable' ? await snoozeRepo.activate() : (await snoozeRepo.clear(), null),
    },
  )

  const call = async (method, path, body, headers = {}) => {
    const handler = routes.get(path)
    const req = Readable.from(body !== undefined ? [Buffer.from(JSON.stringify(body))] : [])
    req.method = method
    req.url = path
    req.headers = { host: '127.0.0.1:12346', ...headers }
    let status = 200
    let payload = ''
    const res = {
      headersSent: false,
      writeHead(code) { status = code; this.headersSent = true },
      end(chunk) { payload += chunk ?? '' },
      destroy() {},
    }
    await handler(req, res)
    await new Promise((resolve) => setTimeout(resolve, 10))
    return { status, json: payload ? JSON.parse(payload) : null }
  }

  // 非同源 403
  const badOrigin = await call('POST', '/plugins/dsh-plugin-updater/snooze', { action: 'enable' }, { origin: 'https://evil.example' })
  assert.equal(badOrigin.status, 403)

  // 非法参数 400
  const badAction = await call('POST', '/plugins/dsh-plugin-updater/snooze', { action: 'forever' })
  assert.equal(badAction.status, 400)

  // 开启 2 小时勿扰
  const enabled = await call('POST', '/plugins/dsh-plugin-updater/snooze', { action: 'enable' })
  assert.equal(enabled.status, 200)
  assert.equal(enabled.json.ok, true)
  assert.equal(typeof enabled.json.snoozeUntil, 'string')

  // GET /status 下发 snoozeUntil
  const st1 = await call('GET', '/plugins/dsh-plugin-updater/status')
  assert.equal(st1.status, 200)
  assert.equal(st1.json.snoozeUntil, enabled.json.snoozeUntil)

  // 解除勿扰
  const cleared = await call('POST', '/plugins/dsh-plugin-updater/snooze', { action: 'clear' })
  assert.equal(cleared.status, 200)
  assert.equal(cleared.json.snoozeUntil, null)

  const st2 = await call('GET', '/plugins/dsh-plugin-updater/status')
  assert.equal(st2.json.snoozeUntil, null)
})

test('domain/snooze 原子语义: save() 抛错不污染内存态，且延迟 load() 不覆盖期间的开启或解除操作', async () => {
  const clock = Date.parse('2026-12-04T10:00:00.000Z')
  const staleUntil = new Date(clock + 30 * 60_000).toISOString()

  // 1. save() 抛错时不污染内存状态（开启失败保持未勿扰；已开启后解除失败保持仍勿扰）
  let shouldFailSave = true
  let persisted = { snoozeUntil: null }
  const flakyStore = {
    async load() { return { ...persisted } },
    async save(state) {
      if (shouldFailSave) throw new Error('disk full')
      persisted = { ...state }
    },
  }
  const repo1 = createSnoozeRepository(flakyStore, () => clock)
  await assert.rejects(() => repo1.activate(), /disk full/)
  assert.equal(repo1.isActive(), false, 'activate 落盘失败不得污染内存态为勿扰')
  assert.equal(repo1.until(), null)

  shouldFailSave = false
  const activeUntil = await repo1.activate()
  assert.equal(repo1.isActive(), true)
  assert.equal(repo1.until(), activeUntil)

  shouldFailSave = true
  await assert.rejects(() => repo1.clear(), /disk full/)
  assert.equal(repo1.isActive(), true, 'clear 落盘失败不得污染内存态为未勿扰')
  assert.equal(repo1.until(), activeUntil)

  // 2. 延迟完成的 load() 返回旧值（null）不得覆盖期间成功的 activate()
  let resolveSlowLoad1
  let saved2 = { snoozeUntil: null }
  const slowStore1 = {
    load: () => new Promise((resolve) => { resolveSlowLoad1 = resolve }),
    save: async (state) => { saved2 = { ...state } },
  }
  const repo2 = createSnoozeRepository(slowStore1, () => clock)
  const pendingLoad1 = repo2.load()
  const activated = await repo2.activate()
  resolveSlowLoad1({ snoozeUntil: null })
  const loadResult1 = await pendingLoad1
  assert.equal(repo2.isActive(), true, '延迟 load() 不得覆盖期间的 activate()')
  assert.equal(repo2.until(), activated)
  assert.equal(loadResult1, activated)
  assert.equal(saved2.snoozeUntil, activated)

  // 3. 延迟完成的 load() 返回旧值（未过期时间戳）不得覆盖期间成功的 clear()
  let resolveSlowLoad2
  const slowStore2 = {
    load: () => new Promise((resolve) => { resolveSlowLoad2 = resolve }),
    save: async () => {},
  }
  const repo3 = createSnoozeRepository(slowStore2, () => clock)
  await repo3.activate()
  const pendingLoad2 = repo3.load()
  await repo3.clear()
  resolveSlowLoad2({ snoozeUntil: staleUntil })
  const loadResult2 = await pendingLoad2
  assert.equal(repo3.isActive(), false, '延迟 load() 不得覆盖期间的 clear()')
  assert.equal(repo3.until(), null)
  assert.equal(loadResult2, null)
})

/**
 * 浏览器与自动化端到端测试用的假宿主（批量更新场景）。
 *
 * 三个插件同时可更新：一次「全部更新」应该把它们全部装完，中途不重启，
 * 装完后只重启一次；更新进行中触发的检查不能催重启。
 */
import { createServer } from 'node:http'
import { mkdtempSync, existsSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { build } from 'esbuild'
import { fileURLToPath } from 'node:url'

process.env.DSH_PLUGIN_DATA_DIR = mkdtempSync(join(tmpdir(), 'updater-e2e-'))

const { UpdaterState } = await import('../lib/test/state.js')
const { ConfigStore } = await import('../lib/test/config.js')
const { createRunUpdate } = await import('../lib/test/update-flow.js')
const { createDeferredStore, createHistoryStore, PENDING_FILE, RESTART_FILE } = await import('../lib/test/state-file.js')
const { createHistoryRepository } = await import('../lib/test/history.js')
const { createRollbackController } = await import('../lib/test/rollback.js')
const { createDeferredCoordinator } = await import('../lib/test/deferred-coordinator.js')
const { mountRoutes } = await import('../lib/test/routes.js')

const clientPath = fileURLToPath(new URL('../lib/client.js', import.meta.url))
const harnessEntry = fileURLToPath(new URL('./e2e-harness.js', import.meta.url))
const harnessBundle = existsSync(harnessEntry)
  ? await build({
      entryPoints: [harnessEntry], bundle: true, format: 'esm', platform: 'browser',
      write: false, logLevel: 'error',
    })
  : null

// ---- 假世界：三个可更新插件 ----
const NAMES = ['pkg-a', 'pkg-b', 'pkg-c']
const events = []
let sessions = false
let boot = 'boot-A'
let bootStartedAt = new Date(Date.now() - 60_000).toISOString()

const installed = Object.fromEntries(NAMES.map((name) => [name, '1.0.0']))
const configStore = new ConfigStore()
const state = new UpdaterState(configStore.load({
  autoUpdate: false, preferDirect: true, allowRestart: true,
}))
const snapshot = () => {
  const items = NAMES
    .filter((name) => installed[name] !== '2.0.0')
    .map((name) => ({ name, source: 'npm', installed: installed[name], target: '2.0.0', held: false, heldUntil: null }))
  return { checkedAt: new Date().toISOString(), total: items.length, items }
}
state.setSnapshot(snapshot())

const market = {
  detect: async () => snapshot(),
  update: async () => { throw new Error('e2e 走直装，不该碰市场更新') },
  operationState: async () => null,
  installedVersions: async () => ({ ...installed }),
  waitReady: async () => true,
  rollback: async () => ({ ok: false, message: 'e2e 直装无市场恢复点' }),
  isBroken: async () => false,
}
const pnpm = {
  // 放慢安装，模拟真实下载：一次「全部更新」约 3 × 400ms。
  install: async (name, target) => {
    await new Promise((resolve) => setTimeout(resolve, 400))
    installed[name] = target
    events.push('install:' + name)
    return { ok: true, detail: 'e2e 直装成功' }
  },
  reinstall: async (name, target) => { installed[name] = target; return { ok: true, detail: 'e2e 重装成功' } },
}
const profileFile = {
  workspaceFile: () => null,
  profileDirs: () => [],
  readBundles: () => [...NAMES],
  readDependency: (name) => installed[name] ?? null,
  hasPackage: (name) => name in installed,
  restoreBundles: () => false,
  enablePlugin: async (name) => { events.push('enable:' + name); return { ok: true } },
  disablePlugin: async () => ({ ok: true }),
  hostActions: () => ({
    currentBoot: async () => boot,
    hasActiveSessions: async () => sessions,
    runUpdate: async (name) => { events.push('machine-update:' + name); return { ok: true } },
    enablePlugin: async (name) => { events.push('enable:' + name); return { ok: true } },
    stopHost: async () => { events.push('stop') },
    relaunchHost: async () => {
      events.push('relaunch')
      boot = 'boot-B'
      bootStartedAt = new Date().toISOString()
      mountAll()
    },
  }),
}

const pendingStore = createDeferredStore(PENDING_FILE)
const restartStore = createDeferredStore(RESTART_FILE)
const historyRepo = createHistoryRepository(createHistoryStore())
await historyRepo.load()
state.setHistory(historyRepo.entries)

const adapters = { market, pnpm, profile: profileFile, history: historyRepo }
const coordinator = createDeferredCoordinator({
  adapters,
  history: historyRepo,
  state,
  stores: { pending: pendingStore, restart: restartStore },
  bootStartedAt: () => bootStartedAt,
  log: (message) => { events.push('log:' + message) },
})
const runUpdate = createRunUpdate({ state, ...adapters, deferred: coordinator.queue, log: (message) => { events.push('log:' + message) } })
coordinator.bindRunUpdate(runUpdate)

const rollback = createRollbackController({
  market,
  pnpm,
  history: historyRepo,
  onHistoryChange: (entries) => { state.setHistory(entries) },
})

// 与 src/index.ts 相同的批量语义：整批装完、且没有可更新项时才重启一次。
let batchRunning = false
const COOLDOWN = 30 * 60_000
const maybeRestartAfterBatch = async () => {
  if (batchRunning) return
  const pending = await restartStore.load()
  if (pending === null) return
  if (!state.config.allowRestart) return
  const blocking = state.snapshot.items.some((item) => {
    if (item.target === null) return false
    const last = historyRepo.lastAttemptAt(item.name, item.target)
    return last === null || Date.now() - last >= COOLDOWN
  })
  if (blocking) return
  if (pending.phase === 'pending') events.push('restart-trigger')
  await coordinator.advanceRestart(false)
}

// ---- 宿主 Web 服务 ----
const routes = new Map()
const webServer = {
  port: 0,
  register(route) {
    routes.set(route.path, route.handler)
    return () => { routes.delete(route.path) }
  },
}

let mounted = null
function mountAll() {
  if (mounted !== null) mounted()
  mounted = mountRoutes({ webServer }, state, {
    refresh: async () => { state.setSnapshot(await market.detect()); return state.snapshot },
    update: async (name) => {
      const result = await runUpdate(name)
      void maybeRestartAfterBatch()
      return result
    },
    updateAll: async () => {
      let done = 0
      let halted
      batchRunning = true
      try {
        for (const item of [...state.snapshot.items]) {
          const result = await runUpdate(item.name)
          if (result.ok) done += 1
          if (result.halted === true) { halted = result.message; break }
        }
      } finally {
        batchRunning = false
      }
      await maybeRestartAfterBatch()
      return halted === undefined ? { ok: true, done } : { ok: done > 0, done, message: halted }
    },
    rollback: (name, version) => rollback.rollbackManual(name, version),
    rollbackVersions: (name) => rollback.options(name),
    changelog: async () => ({ kind: 'none', commits: [], releases: [] }),
    history: async () => historyRepo.entries,
    stores: { pending: pendingStore, restart: restartStore },
    bootStartedAt,
    logs: async () => events,
    setConfig: (patch) => { state.setConfig(configStore.patch(patch)) },
  })
}

const page = () => `<!doctype html><meta charset="utf-8"><title>更新台 E2E</title>
<div id="root" style="padding:24px;font-family:system-ui"></div>
<script type="module" src="/harness.js"></script>`

const server = createServer((req, res) => {
  void (async () => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    if (url.pathname === '/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(page())
      return
    }
    if (url.pathname === '/harness.js' && harnessBundle !== null) {
      res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' })
      res.end(harnessBundle.outputFiles[0].text)
      return
    }
    if (url.pathname === '/client.js') {
      res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' })
      res.end(readFileSync(clientPath, 'utf8'))
      return
    }
    if (url.pathname === '/favicon.ico') {
      res.writeHead(204)
      res.end()
      return
    }
    if (url.pathname === '/e2e/state') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        events, boot, bootStartedAt, installed,
        config: state.config,
        sessions,
        store: await restartStore.load(),
        history: await historyRepo.load(),
        snapshot: state.snapshot,
      }))
      return
    }
    if (url.pathname === '/e2e/sessions') {
      sessions = url.searchParams.get('active') === '1'
      await coordinator.advanceRestart(false)
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ sessions, store: await restartStore.load() }))
      return
    }
    if (url.pathname === '/e2e/tick') {
      if (await historyRepo.markEffective(bootStartedAt)) state.setHistory(historyRepo.entries)
      await maybeRestartAfterBatch()
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ events, store: await restartStore.load(), snapshot: state.snapshot }))
      return
    }
    const handler = routes.get(url.pathname)
    if (handler !== undefined) {
      try {
        await handler(req, res)
      } catch (error) {
        res.writeHead(500, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: String(error) }))
      }
      return
    }
    res.writeHead(404)
    res.end()
  })()
})

server.listen(0, '127.0.0.1', () => {
  webServer.port = server.address().port
  mountAll()
  console.log('E2E host: http://127.0.0.1:' + server.address().port + '/')
})

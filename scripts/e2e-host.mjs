/**
 * 浏览器与自动化端到端测试用的假宿主（批量更新场景）。
 *
 * 复用生产 UpdateScheduler 与 createChangelogClient，消除双份调度实现漂移：
 * 三个插件同时可更新，手动「全部更新」依次装完不自动重启，
 * 点击一键重启或后台巡查按真实生产语义推进。
 */
import { createServer } from 'node:http'
import { mkdtempSync, existsSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { build } from 'esbuild'
import { fileURLToPath } from 'node:url'

process.env.DSH_PLUGIN_DATA_DIR = mkdtempSync(join(tmpdir(), 'updater-e2e-'))

const { UpdaterState } = await import('../lib/test/domain/state.js')
const { ConfigStore } = await import('../lib/test/infra/config-store.js')
const { createChangelogClient } = await import('../lib/test/infra/changelog.js')
const { createRunUpdate } = await import('../lib/test/app/update-flow.js')
const { createDeferredStore, PENDING_FILE, RESTART_FILE } = await import('../lib/test/infra/deferred-store.js')
const { createHistoryStore } = await import('../lib/test/infra/history-store.js')
const { createHistoryRepository } = await import('../lib/test/domain/history.js')
const { createPolicyStore } = await import('../lib/test/infra/policy-store.js')
const { createPolicyRepository } = await import('../lib/test/domain/policy.js')
const { createSnoozeStore } = await import('../lib/test/infra/snooze-store.js')
const { createSnoozeRepository } = await import('../lib/test/domain/snooze.js')
const { createHealthController } = await import('../lib/test/app/health.js')
const { normalizeBootStartedAt } = await import('../lib/test/shared/alerts.js')
const { createRollbackController } = await import('../lib/test/app/rollback.js')
const { createDeferredQueue, restartItemsOf } = await import('../lib/test/domain/deferred.js')
const { createWriteLock } = await import('../lib/test/app/write-lock.js')
const { schedule } = await import('../lib/test/domain/restart-machine.js')
const { createDeferredCoordinator } = await import('../lib/test/app/deferred-coordinator.js')
const { createUpdateScheduler } = await import('../lib/test/app/scheduler.js')
const { mountRoutes } = await import('../lib/test/app/routes.js')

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
let bootStartedAt = normalizeBootStartedAt(Date.now() - 60_000)

const installed = Object.fromEntries(NAMES.map((name) => [name, '1.0.0']))
let declaredDeps = { 'pkg-a': '^1.0.0', 'pkg-b': '~1.0.0', 'pkg-c': '1.0.0' }
let enabledBundles = [...NAMES]
const brokenPackages = new Set()
let healthScanReads = 0
const targets = Object.fromEntries(NAMES.map((name) => [name, '1.1.0']))
const configStore = new ConfigStore()
const state = new UpdaterState(configStore.load({
  autoUpdate: false, preferDirect: true, allowRestart: true,
}))
const snapshot = () => {
  const items = NAMES
    .filter((name) => installed[name] !== targets[name])
    .map((name) => ({ name, source: 'npm', installed: installed[name], target: targets[name], held: false, heldUntil: null }))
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
  reinstall: async (name, target) => {
    await new Promise((resolve) => setTimeout(resolve, 120))
    brokenPackages.delete(name)
    installed[name] = target
    events.push('reinstall:' + name)
    return { ok: true, detail: 'e2e 重装成功' }
  },
}
const profileFile = {
  workspaceFile: () => null,
  profileDirs: () => [],
  readBundles: () => [...enabledBundles],
  readDependencies: () => { healthScanReads += 1; return { ...declaredDeps } },
  readDependency: (name) => declaredDeps[name] ?? installed[name] ?? null,
  readInstalledVersion: (name) => (brokenPackages.has(name) ? null : (installed[name] ?? null)),
  hasPackage: (name) => !brokenPackages.has(name) && name in installed,
  restoreBundles: (expected) => { enabledBundles = [...expected]; events.push('restoreBundles:' + expected.join(',')); return true },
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
      bootStartedAt = normalizeBootStartedAt(Date.now() + 1000)
      mountAll()
    },
  }),
}

const pendingStore = createDeferredStore(PENDING_FILE)
const restartStore = createDeferredStore(RESTART_FILE)
const historyRepo = createHistoryRepository(createHistoryStore())
await historyRepo.load()
const policyRepo = createPolicyRepository(createPolicyStore())
await policyRepo.load()
const snoozeStore = createSnoozeStore()
let snoozeRepo = createSnoozeRepository(snoozeStore)
await snoozeRepo.load()
const writeLock = createWriteLock()
const healthController = createHealthController({
  profile: profileFile,
  pnpm,
  writeLock,
  pendingRestartNames: async () => {
    const saved = await restartStore.load()
    return saved === null ? [] : restartItemsOf(saved).map((item) => item.packageName)
  },
  ttlMs: 10_000,
  log: (message) => { events.push('log:' + message) },
})

const adapters = { market, pnpm, profile: profileFile, history: historyRepo }
const deferredQueue = createDeferredQueue({
  drain: pendingStore,
  restart: { register: (pkgName, target, mode) => schedule(restartStore, pkgName, target, mode) },
})
const rollback = createRollbackController({
  market,
  pnpm,
  history: historyRepo,
  deferred: deferredQueue,
  writeLock,
  invalidateHealth: () => healthController.invalidate(),
})
const onDeferredUpdateSucceeded = async (pkgName, installedVersion) => {
  await policyRepo.onUpdateSucceeded(pkgName, installedVersion)
  healthController.invalidate()
}
const runUpdate = createRunUpdate({
  state,
  ...adapters,
  deferred: deferredQueue,
  rollback,
  onUpdateSucceeded: onDeferredUpdateSucceeded,
  log: (message) => { events.push('log:' + message) },
})
const coordinator = createDeferredCoordinator({
  adapters,
  history: historyRepo,
  state,
  stores: { pending: pendingStore, restart: restartStore },
  queue: deferredQueue,
  runUpdate,
  onUpdateSucceeded: onDeferredUpdateSucceeded,
  isSnoozed: () => snoozeRepo.isActive(),
  bootStartedAt: () => bootStartedAt,
  log: (message) => { events.push('log:' + message) },
})

const scheduler = createUpdateScheduler({
  state,
  market,
  history: historyRepo,
  policies: policyRepo,
  snooze: { isActive: (nowMs) => snoozeRepo.isActive(nowMs) },
  coordinator,
  runUpdate,
  writeLock,
  invalidateHealth: () => healthController.invalidate(),
  bootStartedAt: () => bootStartedAt,
  log: (message) => { events.push('log:' + message) },
  onError: (where, error) => { events.push(`error:${where}:${String(error)}`) },
})

// ---- 真实多源更新说明客户端（注入假 fetchText 与假本地包，覆盖 Tier 1 / Tier 2 / Tier 4）----
const PKG_A_ATOM = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <entry>
    <id>tag:github.com,2008:Repository/1/v1.2.0</id>
    <title>pkg-a v1.2.0</title>
    <content type="html">&lt;p&gt;1.2.0 增量优化&lt;/p&gt;</content>
  </entry>
  <entry>
    <id>tag:github.com,2008:Repository/1/v1.1.0</id>
    <title>pkg-a v1.1.0</title>
    <content type="html">&lt;p&gt;从 1.0.0 升级到 1.1.0 的模拟发布说明&lt;/p&gt;</content>
  </entry>
  <entry>
    <id>tag:github.com,2008:Repository/1/v1.0.0</id>
    <title>pkg-a v1.0.0</title>
    <content type="html">&lt;p&gt;首个版本&lt;/p&gt;</content>
  </entry>
</feed>`

const PKG_B_CHANGELOG = `# Changelog

## [Unreleased]

- 未发布草稿，不应出现在区间结果里

## [1.2.0] - 2026-12-03

### Added
- 新增仓库 CHANGELOG 多源兜底支持

## [1.1.0] - 2026-12-01

### Fixed
- 修复区间筛选边界

## [1.0.0] - 2026-11-01

- 初始发布
`

const PKG_C_LOCAL_CHANGELOG = `# pkg-c Changelog

## 1.2.0

- 本地包兜底新增离线说明解析

## 1.1.0

- 本地包兜底修复兼容性

## 1.0.0

- 初始版本
`

const PKG_NPM_CDN_CHANGELOG = `# pkg-npm-cdn Changelog

## 1.2.0

- npm CDN 兜底新增变更说明

## 1.1.0

- npm CDN 兜底初始说明
`

const REMOTE_FIXTURES = new Map([
  ['https://registry.npmjs.org/pkg-a/latest', JSON.stringify({ repository: { url: 'https://github.com/acme/pkg-a.git' } })],
  ['https://registry.npmjs.org/pkg-b/latest', JSON.stringify({ repository: { url: 'https://github.com/acme/pkg-b.git' } })],
  ['https://registry.npmjs.org/pkg-c/latest', JSON.stringify({ name: 'pkg-c' })],
  ['https://github.com/acme/pkg-a/releases.atom', PKG_A_ATOM],
  ['https://raw.githubusercontent.com/acme/pkg-b/HEAD/CHANGELOG.md', PKG_B_CHANGELOG],
  ['https://registry.npmjs.org/pkg-npm-cdn/latest', JSON.stringify({ name: 'pkg-npm-cdn' })],
  ['https://cdn.jsdelivr.net/npm/pkg-npm-cdn@1.2.0/CHANGELOG.md', PKG_NPM_CDN_CHANGELOG],
])

const changelogClient = createChangelogClient({
  registryOf: async () => 'https://registry.npmjs.org',
  fetchText: async (url) => REMOTE_FIXTURES.get(url) ?? null,
  readLocalChangelog: (name) => (name === 'pkg-c' ? PKG_C_LOCAL_CHANGELOG : null),
  installedVersionOf: (name) => installed[name] ?? null,
})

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
    refresh: scheduler.refresh,
    update: scheduler.update,
    updateAll: scheduler.updateAll,
    restartNow: scheduler.restartNow,
    dismissRestart: scheduler.dismissRestart,
    health: (opts) => healthController.scan(opts),
    repairHealth: () => healthController.repair(),
    snoozeUntil: () => snoozeRepo.until(),
    setSnooze: async (action) => {
      if (action === 'enable') return await snoozeRepo.activate()
      await snoozeRepo.clear()
      return null
    },
    rollback: (name, version) => rollback.rollbackManual(name, version),
    rollbackVersions: (name) => rollback.options(name),
    changelog: (name, target, from) => changelogClient.fetch(name, target, from),
    history: async () => historyRepo.entries,
    policies: () => policyRepo.all(),
    updatePolicy: (name, patch) => policyRepo.update(name, patch),
    stores: { pending: pendingStore, restart: restartStore },
    bootStartedAt,
    logs: async () => events,
    setConfig: (patch) => {
      const prevRetention = state.config.historyRetentionDays
      const next = configStore.patch(patch)
      state.setConfig(next)
      if (next.historyRetentionDays !== prevRetention) {
        void scheduler.pruneIfDue()
      }
    },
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
        policies: policyRepo.all(),
        snapshot: state.snapshot,
        snoozeUntil: snoozeRepo.until(),
        healthScanReads,
        enabledBundles: [...enabledBundles],
      }))
      return
    }
    if (url.pathname === '/e2e/sessions') {
      sessions = url.searchParams.get('active') === '1'
      if (url.searchParams.get('tick') === '1') {
        await scheduler.tick()
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ sessions, store: await restartStore.load() }))
      return
    }
    if (url.pathname === '/e2e/publish') {
      const name = url.searchParams.get('name')
      const target = url.searchParams.get('target')
      if (name && target && name in targets) {
        targets[name] = target
        state.setSnapshot(snapshot())
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ targets, snapshot: state.snapshot }))
      return
    }
    if (url.pathname === '/e2e/seed-history') {
      const total = Math.max(1, Number(url.searchParams.get('count') ?? '210') || 210)
      const seedName = url.searchParams.get('name') || 'pkg-seed'
      const rawResult = url.searchParams.get('result') || 'succeeded'
      const seedResult = ['succeeded', 'failed', 'deferred', 'skipped'].includes(rawResult) ? rawResult : 'succeeded'
      const rawTrigger = url.searchParams.get('trigger') || 'auto'
      const seedTrigger = ['auto', 'manual', 'restart-resume'].includes(rawTrigger) ? rawTrigger : 'auto'
      const seedNote = url.searchParams.get('note') ?? 'e2e 历史记录种子'
      const tailAppend = Math.min(5, total)
      const bulkCount = total - tailAppend
      const now = Date.now()
      const makeSeedEntry = (idx) => {
        const entry = {
          name: seedName,
          from: `1.0.${idx}`,
          to: `1.0.${idx + 1}`,
          result: seedResult,
          status: seedResult === 'failed' ? 'retryable' : seedResult,
          trigger: seedTrigger,
          finishedAt: new Date(now - (total - 1 - idx) * 1000).toISOString(),
          note: seedNote,
        }
        if (seedResult === 'failed') {
          entry.failure = { code: 'E2E_SEED_FAIL', message: seedNote }
        }
        return entry
      }
      if (bulkCount > 0) {
        const bulk = []
        for (let i = bulkCount - 1; i >= 0; i -= 1) bulk.push(makeSeedEntry(i))
        await historyRepo.replace([...bulk, ...historyRepo.entries])
      }
      for (let i = bulkCount; i < total; i += 1) {
        await historyRepo.append(makeSeedEntry(i))
      }
      if (seedResult === 'failed') {
        events.push(`log:seed-failed:${seedName}:${seedNote}`)
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ total: historyRepo.entries.length }))
      return
    }
    if (url.pathname === '/e2e/inject-health') {
      const mode = url.searchParams.get('mode') || 'default'
      if (mode === 'pending-restart') {
        // 跨模块联动场景：pkg-b 与 pkg-c 均不在启用清单中，但 pkg-b 正处于待重启队列，不应被误报也不应被写回
        declaredDeps = {
          'pkg-a': '^1.0.0',
          'pkg-b': '1.2.0',
          'pkg-c': '1.3.0',
        }
        installed['pkg-a'] = '1.1.0'
        installed['pkg-b'] = '1.2.0'
        installed['pkg-c'] = '1.3.0'
        enabledBundles = ['pkg-a']
        brokenPackages.clear()
      } else {
        // 注入三类异常：pkg-a 满足 ^1.0.0（不误报）、pkg-b 启用清单丢失 + 版本不符、pkg-c 包目录残缺
        declaredDeps = {
          'pkg-a': '^1.0.0',
          'pkg-b': '~1.5.0',
          'pkg-c': '1.3.0',
        }
        installed['pkg-a'] = '1.1.0'
        installed['pkg-b'] = '1.1.0'
        enabledBundles = ['pkg-a', 'pkg-c']
        brokenPackages.clear()
        brokenPackages.add('pkg-c')
      }
      healthController.invalidate()
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, mode }))
      return
    }
    if (url.pathname === '/e2e/reload-snooze') {
      snoozeRepo = createSnoozeRepository(createSnoozeStore())
      await snoozeRepo.load()
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ snoozeUntil: snoozeRepo.until() }))
      return
    }
    if (url.pathname === '/e2e/seed-restart') {
      const phase = url.searchParams.get('phase') || 'pending'
      const mode = url.searchParams.get('mode') || 'auto'
      const pkg = url.searchParams.get('name') || 'pkg-a'
      const ver = url.searchParams.get('target') || '1.4.0'
      await restartStore.save({
        phase,
        packageName: pkg,
        target: ver,
        source: 'restart',
        mode,
        since: new Date().toISOString(),
        items: [{ packageName: pkg, target: ver }],
        ...(phase === 'relaunching' ? { bootBefore: 'boot-OLD' } : {}),
        attempts: 0,
        updatedAt: new Date().toISOString(),
      })
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, store: await restartStore.load() }))
      return
    }
    if (url.pathname === '/e2e/tick') {
      await scheduler.tick()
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

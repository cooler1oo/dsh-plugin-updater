/**
 * 浏览器端到端测试用的假宿主。
 *
 * 走的是真实代码：mountRoutes → createRunUpdate → createRestartResume
 * → deferred/restart-machine/history。只把外部世界换成假实现：
 * 市场、pnpm 直装、profile 文件、以及"停进程/拉进程"（不真杀 DSH）。
 *
 * 用法：node scripts/e2e-host.mjs（打印端口后常驻）
 */
import { createServer } from 'node:http'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { build } from 'esbuild'
import { fileURLToPath } from 'node:url'

process.env.DSH_PLUGIN_DATA_DIR = mkdtempSync(join(tmpdir(), 'updater-e2e-'))

const { UpdaterState } = await import('../lib/test/state.js')
const { DEFAULT_CONFIG } = await import('../lib/test/config.js')
const { createRunUpdate } = await import('../lib/test/update-flow.js')
const { createDeferredStore, createHistoryStore, PENDING_FILE, RESTART_FILE } = await import('../lib/test/state-file.js')
const { createDeferredQueue } = await import('../lib/test/deferred.js')
const { appendEntry, markEffective } = await import('../lib/test/history.js')
const { createRestartResume } = await import('../lib/test/resume-restart.js')
const { mountRoutes } = await import('../lib/test/routes.js')
const { schedule } = await import('../lib/test/restart-machine.js')
const { formatDate } = await import('../lib/test/broadcast-scheduler.js')
const broadcastFiles = await import('../lib/test/broadcast-file.js')
const { createBroadcastSync } = await import('../lib/test/broadcast-sync.js')

const clientPath = fileURLToPath(new URL('../lib/client.js', import.meta.url))
const harnessEntry = fileURLToPath(new URL('./e2e-harness.js', import.meta.url))
const harnessBundle = await build({
  entryPoints: [harnessEntry], bundle: true, format: 'esm', platform: 'browser',
  write: false, logLevel: 'error',
})

// ---- 假世界 ----
const installed = { pkg: '1.0.0' }
const state = new UpdaterState({
  ...DEFAULT_CONFIG, autoUpdate: false, preferDirect: true, allowRestart: true,
  // 真机默认是 low，但所选模型只认 high：页面要能自动纠正，端到端就从这个错配开局。
  broadcastProvider: 'workbuddy', broadcastModel: 'hy4flash-free', broadcastReasoningEffort: 'low',
})
const snapshot = () => ({
  checkedAt: new Date().toISOString(),
  total: 1,
  // 真机的检测只列「已装版本 != 可装版本」的插件；这里同样过滤，否则重启后会重装一遍同版本。
  items: installed.pkg === '2.0.0' ? [] : [{ name: 'pkg', source: 'npm', installed: installed.pkg, target: '2.0.0', held: false, heldUntil: null }],
})
state.setSnapshot(snapshot())
state.setHistory([])

const market = {
  detect: async () => snapshot(),
  update: async () => { throw new Error('e2e 走直装，不该碰市场更新') },
  operationState: async () => null,
  installedVersions: async () => ({ ...installed }),
  waitReady: async () => true,
  rollback: async () => ({ ok: true }),
  isBroken: () => false,
}
const pnpm = {
  install: async (name, target) => { installed[name] = target; return { ok: true, detail: 'e2e 直装成功' } },
  reinstall: async (name, target) => { installed[name] = target; return { ok: true, detail: 'e2e 重装成功' } },
}
const profileFile = {
  workspaceFile: () => null,
  profileDirs: () => [],
  readBundles: () => ['pkg'],
  readDependency: (name) => installed[name] ?? null,
  hasPackage: (name) => name in installed,
  restoreBundles: () => false,
  enablePlugin: async (name) => { events.push('enable:' + name); return { ok: true } },
  disablePlugin: async () => ({ ok: true }),
  hostActions: () => ({
    currentBoot: async () => boot,
    hasActiveSessions: async () => sessions,
    // MachineActions 还需要这两个；真机由 host-actions.ts 提供。
    runUpdate: async (name, target) => { events.push('machine-update:' + name + '@' + target); return { ok: true } },
    enablePlugin: async (name) => { events.push('enable:' + name); return { ok: true } },
    stopHost: async () => { events.push('stop') },
    // 真机是杀掉进程再拉起；这里把启动标识与启动时间往前推，并重挂路由。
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
const historyStore = createHistoryStore()
const deferred = createDeferredQueue({
  drain: pendingStore,
  restart: { register: (name, target) => schedule(restartStore, name, target) },
})
const adapters = {
  market,
  pnpm,
  profile: profileFile,
  // 与 src/adapters.ts 的 createHistoryAdapter 一致：append 走 appendEntry，replace 直接落盘。
  history: { load: () => historyStore.load(), append: (entry) => appendEntry(historyStore, entry), replace: async (entries) => { await historyStore.save(entries) } },
}
const runUpdate = createRunUpdate({ state, ...adapters, deferred, log: (message) => events.push('log:' + message) })
const resumeLastRestart = createRestartResume({
  store: restartStore,
  config: () => state.config,
  hostActions: (options) => profileFile.hostActions(options),
  snapshotHas: (name) => state.snapshot.items.some((item) => item.name === name),
  detect: () => market.detect(),
  setSnapshot: (next) => { state.setSnapshot(next) },
  installedVersions: () => market.installedVersions(),
  runUpdate,
  history: () => state.history,
  bootStartedAt: () => bootStartedAt,
  waitReady: () => market.waitReady(),
  log: (message) => events.push('log:' + message),
})

/** 假 changelog：直接给一段"发布说明"，避免 e2e 依赖外网。 */
const fakeChangelog = {
  fetch: async (name, to) => ({
    kind: 'releases', commits: [], releases: [{ tag: 'v' + String(to), title: '', body: name + ' 修好了更新链路' }],
  }),
}
const broadcastSync = createBroadcastSync({
  history: () => state.history,
  today: () => formatDate(new Date()),
  config: () => state.config,
  llm: () => ({ complete: async () => '## pkg：1.0.0 → 2.0.0\n\n更新链路已修好，重启后自动生效。\n\n**对你的影响**：不用再手动重启。' }),
  modelLabel: () => 'e2e / fake',
  changelog: fakeChangelog,
  log: (message) => events.push('log:' + message),
})

// ---- 宿主 Web 服务 ----
const events = []
let sessions = false
let boot = 'boot-A'
let bootStartedAt = new Date(Date.now() - 60_000).toISOString()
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
  const deps = {
    refresh: async () => { state.setSnapshot(await market.detect()); return state.snapshot },
    update: async (name) => {
      const result = await runUpdate(name)
      if (result.needsRestart === true && state.config.allowRestart) void resumeLastRestart(false)
      await broadcastSync.sync()
      return result
    },
    updateAll: async () => {
      // 与 src/index.ts 的 runUpdateAll 同样串行、遇到 halted 就停。
      let done = 0
      for (const item of [...state.snapshot.items]) {
        const result = await runUpdate(item.name)
        if (result.needsRestart === true && state.config.allowRestart) void resumeLastRestart(false)
        await broadcastSync.sync()
        if (result.halted === true) return { ok: done > 0, done, message: result.message }
        if (result.ok) done += 1
      }
      return { ok: true, done }
    },
    rollback: async () => ({ ok: true }),
    rollbackVersions: () => [],
    changelog: async () => ({ ok: true, commits: [] }),
    history: async () => historyStore.load(),
    stores: { pending: pendingStore, restart: restartStore },
    bootStartedAt,
    broadcast: async (date) => {
      const target = date ?? broadcastFiles.listBroadcastDates()[0] ?? null
      if (target === null) return null
      const content = broadcastFiles.readBroadcast(target, `${target}-插件更新播报.md`)
        ?? broadcastFiles.readBroadcast(target, `${target}-插件更新播报（当日无更新内容）.md`)
      return content === null ? null : { date: target, content }
    },
    broadcastDates: async () => broadcastFiles.listBroadcastDates(),
    broadcastUnread: async () => ({ date: broadcastFiles.listBroadcastDates()[0] ?? null, unread: false }),
    markBroadcastRead: async () => ({ ok: true }),
    logs: async () => events,
    // 假模型目录：workbuddy 的 hy4flash-free 只支持 high（真机就是这个组合）。
    models: async () => [{
      id: 'workbuddy', name: 'WorkBuddy',
      models: [{ id: 'hy4flash-free', name: 'Hy4 flash', efforts: ['high'], defaultEffort: 'high' }],
    }],
    setConfig: (patch) => { state.setConfig({ ...state.config, ...patch }) },
  }
  mounted = mountRoutes({ webServer }, state, deps)
}

// 播种一份旧格式播报：这个插件已经写过一条，但只有「没拿到说明」的旧说法。
// 端到端要验证：拿到真实发布说明后整段被重写，且文件里不留下重复段落。
const seededDate = formatDate(new Date())
broadcastFiles.writeBroadcast(seededDate, seededDate + '-插件更新播报.md', [
  '# ' + seededDate + ' · 插件更新播报',
  '',
  '## pkg：1.0.0 → 2.0.0',
  '',
  '本次为版本更新，未获取到具体改动说明。',
  '',
  '---',
  '',
  '旧元信息',
].join('\n'))
broadcastFiles.markAppended(seededDate, 'pkg', '2.0.0')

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
    if (url.pathname === '/harness.js') {
      res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' })
      res.end(harnessBundle.outputFiles[0].text)
      return
    }
    if (url.pathname === '/client.js') {
      const { readFileSync } = await import('node:fs')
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
        history: await historyStore.load(),
        snapshot: state.snapshot,
        broadcasts: broadcastFiles.listBroadcastDates().map((date) => ({
          date,
          content: broadcastFiles.readBroadcast(date, date + '-插件更新播报.md')
            ?? broadcastFiles.readBroadcast(date, date + '-插件更新播报（当日无更新内容）.md'),
        })),
      }))
      return
    }
    if (url.pathname === '/e2e/sessions') {
      sessions = url.searchParams.get('active') === '1'
      await resumeLastRestart(false)
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ sessions, store: await restartStore.load() }))
      return
    }
    if (url.pathname === '/e2e/tick') {
      await resumeLastRestart(false)
      // 与 src/index.ts 的 markEffectiveNow 一致：重启后把「重启后生效」落实成「已生效」。
      const effective = markEffective(state.history, bootStartedAt)
      if (effective.some((entry, index) => entry !== state.history[index])) {
        state.setHistory(effective)
        await historyStore.save(effective)
      }
      await broadcastSync.sync()
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ events, store: await restartStore.load() }))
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
  // 路由在挂载时读一次端口（宿主新版注入回调返回后 ctx.webServer 不可再用）。
  mountAll()
  console.log('E2E host: http://127.0.0.1:' + server.address().port + '/')
})

/**
 * M3-1（#69）本机健康体检与一键修复行为测试：
 * - SemVer 范围满足度（精确、^、~、比较符、||、workspace/link、空输入）
 * - 领域只读诊断（三类异常 + 边界 + null profile）
 * - 健康控制器（短 TTL 缓存、force 强刷、一键修复、缓存失效、并发互斥锁）
 * - HTTP 路由契约（GET /status 缓存摘要、GET /health、POST /health-repair 二次确认与同源校验）
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import {
  satisfiesDeclaredRange,
  extractRepairVersion,
  healthIssueLabel,
} from '../lib/test/shared/health.js'
import { diagnoseProfileHealth } from '../lib/test/domain/health.js'
import { createHealthController, BUSY_REPAIR_MESSAGE } from '../lib/test/app/health.js'
import { mountRoutes } from '../lib/test/app/routes.js'
import { UpdaterState } from '../lib/test/domain/state.js'

test('satisfiesDeclaredRange: 正确处理精确版本、^ 与 ~ SemVer 范围', () => {
  assert.equal(satisfiesDeclaredRange('1.2.3', '1.2.3'), true)
  assert.equal(satisfiesDeclaredRange('1.2.4', '1.2.3'), false)

  // ^ 范围（含 0.x 与 0.0.x 规则）
  assert.equal(satisfiesDeclaredRange('1.2.3', '^1.2.0'), true)
  assert.equal(satisfiesDeclaredRange('1.9.0', '^1.2.0'), true)
  assert.equal(satisfiesDeclaredRange('2.0.0', '^1.2.0'), false)
  assert.equal(satisfiesDeclaredRange('1.1.9', '^1.2.0'), false)
  assert.equal(satisfiesDeclaredRange('0.2.5', '^0.2.3'), true)
  assert.equal(satisfiesDeclaredRange('0.3.0', '^0.2.3'), false)
  assert.equal(satisfiesDeclaredRange('0.0.3', '^0.0.3'), true)
  assert.equal(satisfiesDeclaredRange('0.0.4', '^0.0.3'), false)

  // ~ 范围
  assert.equal(satisfiesDeclaredRange('1.2.9', '~1.2.3'), true)
  assert.equal(satisfiesDeclaredRange('1.3.0', '~1.2.3'), false)
  assert.equal(satisfiesDeclaredRange('1.2.0', '~1.2'), true)
  assert.equal(satisfiesDeclaredRange('1.3.0', '~1.2'), false)

  // 比较符、交集、并集与非 SemVer 声明
  assert.equal(satisfiesDeclaredRange('1.5.0', '>=1.2.0 <2.0.0'), true)
  assert.equal(satisfiesDeclaredRange('2.0.0', '>=1.2.0 <2.0.0'), false)
  assert.equal(satisfiesDeclaredRange('2.1.0', '^1.0.0 || ^2.0.0'), true)
  assert.equal(satisfiesDeclaredRange('1.0.0', 'workspace:*'), true)
  assert.equal(satisfiesDeclaredRange('1.0.0', 'file:../local-pkg'), true)
  assert.equal(satisfiesDeclaredRange('1.0.0', 'link:../local-pkg'), true)
  assert.equal(satisfiesDeclaredRange('1.0.0', '*'), true)

  // 边界与空输入
  assert.equal(satisfiesDeclaredRange(null, '^1.0.0'), false)
  assert.equal(satisfiesDeclaredRange(undefined, '^1.0.0'), false)
  assert.equal(satisfiesDeclaredRange('1.0.0', null), false)
  assert.equal(satisfiesDeclaredRange('', '^1.0.0'), false)
  assert.equal(satisfiesDeclaredRange('1.0.0-alpha.1', '^1.0.0'), false)
})

test('extractRepairVersion 与 healthIssueLabel', () => {
  assert.equal(extractRepairVersion('^1.2.3'), '1.2.3')
  assert.equal(extractRepairVersion('~0.4.1'), '0.4.1')
  assert.equal(extractRepairVersion('2.0.0'), '2.0.0')
  assert.equal(extractRepairVersion('workspace:*'), null)
  assert.equal(extractRepairVersion(undefined), null)

  assert.equal(healthIssueLabel('missing-bundle'), '启用清单丢失')
  assert.equal(healthIssueLabel('broken-package'), '包目录残缺')
  assert.equal(healthIssueLabel('version-mismatch'), '已装版本与清单不一致')
})

test('diagnoseProfileHealth: 准确识别三类异常且对满足 ^/~ 范围的包不误报', () => {
  const report = diagnoseProfileHealth({
    dependencies: {
      'pkg-ok-caret': '^1.2.0',
      'pkg-ok-tilde': '~2.3.0',
      'pkg-missing-bundle': '^1.0.0',
      'pkg-broken': '1.5.0',
      'pkg-mismatch': '^1.2.0',
    },
    bundles: ['pkg-ok-caret', 'pkg-ok-tilde', 'pkg-broken', 'pkg-mismatch'],
    installedVersions: {
      'pkg-ok-caret': '1.8.4',
      'pkg-ok-tilde': '2.3.9',
      'pkg-missing-bundle': '1.1.0',
      'pkg-broken': null,
      'pkg-mismatch': '2.0.0',
    },
    checkedAt: '2026-12-04T00:00:00.000Z',
  })

  assert.equal(report.ok, false)
  assert.equal(report.scannedCount, 5)
  assert.equal(report.issues.length, 3)

  const byKey = Object.fromEntries(report.issues.map((i) => [`${i.name}:${i.kind}`, i]))
  assert.ok(byKey['pkg-missing-bundle:missing-bundle'])
  assert.equal(byKey['pkg-missing-bundle:missing-bundle'].fixable, true)
  assert.ok(byKey['pkg-broken:broken-package'])
  assert.equal(byKey['pkg-broken:broken-package'].fixable, true)
  assert.ok(byKey['pkg-mismatch:version-mismatch'])
  assert.equal(byKey['pkg-mismatch:version-mismatch'].fixable, true)
})

test('diagnoseProfileHealth: 无法读取 profile 时安全返回错误报告', () => {
  const report = diagnoseProfileHealth({
    dependencies: null,
    bundles: null,
    installedVersions: {},
    checkedAt: '2026-12-04T00:00:00.000Z',
  })
  assert.equal(report.ok, false)
  assert.equal(report.scannedCount, 0)
  assert.equal(report.issues.length, 0)
  assert.ok(typeof report.error === 'string' && report.error.length > 0)
})

test('createHealthController: 短 TTL 缓存命中/过期、force 强刷、只读无写盘', async () => {
  let clock = 1_000_000
  let readDepsCount = 0
  let restoreCalls = 0
  let installCalls = 0

  const ctrl = createHealthController({
    ttlMs: 10_000,
    now: () => clock,
    log: () => {},
    profile: {
      readDependencies: () => { readDepsCount += 1; return { 'pkg-a': '^1.0.0' } },
      readBundles: () => ['pkg-a'],
      readInstalledVersion: () => '1.2.0',
      restoreBundles: () => { restoreCalls += 1; return true },
    },
    pnpm: {
      install: async () => { installCalls += 1; return { ok: true, detail: 'ok' } },
    },
  })

  const r1 = await ctrl.scan()
  assert.equal(r1.ok, true)
  assert.equal(readDepsCount, 1)

  // TTL 内命中缓存，不重扫
  clock += 5_000
  const r2 = await ctrl.scan()
  assert.equal(r2.checkedAt, r1.checkedAt)
  assert.equal(readDepsCount, 1)

  // force=true 绕过缓存强制重扫
  const r3 = await ctrl.scan({ force: true })
  assert.equal(readDepsCount, 2)
  assert.notEqual(r3.checkedAt, r1.checkedAt)

  // 超过 TTL 后自动重扫
  clock += 11_000
  await ctrl.scan()
  assert.equal(readDepsCount, 3)

  // 只读体检全程零写入
  assert.equal(restoreCalls, 0)
  assert.equal(installCalls, 0)
})

test('createHealthController: 一键修复三类异常、自动失效缓存并具备并发互斥锁', async () => {
  const deps = { 'pkg-broken': '1.0.0', 'pkg-mismatch': '^1.2.0', 'pkg-missing': '^1.0.0' }
  let bundles = ['pkg-broken', 'pkg-mismatch']
  const installed = { 'pkg-broken': null, 'pkg-mismatch': '0.9.0', 'pkg-missing': '1.0.5' }
  const ops = []
  let releaseFirstInstall
  const firstInstallGate = new Promise((resolve) => { releaseFirstInstall = resolve })

  const ctrl = createHealthController({
    ttlMs: 60_000,
    log: () => {},
    profile: {
      readDependencies: () => ({ ...deps }),
      readBundles: () => [...bundles],
      readInstalledVersion: (name) => installed[name] ?? null,
      restoreBundles: (expected) => {
        bundles = [...expected]
        ops.push(`restore:${expected.join(',')}`)
        return true
      },
    },
    pnpm: {
      install: async (name, target) => {
        ops.push(`install:${name}@${target}`)
        installed[name] = target
        return { ok: true, detail: 'ok' }
      },
      reinstall: async (name, target) => {
        ops.push(`reinstall:${name}@${target}`)
        await firstInstallGate
        installed[name] = target
        return { ok: true, detail: 'ok' }
      },
    },
  })

  // 先填满缓存（此时存在 3 项异常）
  const cachedBefore = await ctrl.scan()
  assert.equal(cachedBefore.issues.length, 3)

  // 并发触发两次 repair：第二次应被互斥锁拦截
  const p1 = ctrl.repair()
  const p2 = ctrl.repair()

  const r2 = await p2
  assert.equal(r2.ok, false)
  assert.equal(r2.busy, true)
  assert.equal(r2.message, BUSY_REPAIR_MESSAGE)

  // 放行第一次修复
  releaseFirstInstall()
  const r1 = await p1
  assert.equal(r1.ok, true)
  assert.equal(r1.repaired, 3)
  assert.equal(r1.failed, 0)
  assert.equal(r1.report.ok, true)
  assert.equal(r1.report.issues.length, 0)
  assert.ok(ops.includes('reinstall:pkg-broken@1.0.0'))
  assert.ok(ops.includes('install:pkg-mismatch@1.2.0'))
  assert.ok(ops.some((op) => op.startsWith('restore:')))

  // 修复成功后缓存已失效，常规 scan() 立刻看到健康状态
  assert.equal((await ctrl.scan()).ok, true)
})

function makeRouter(healthCtrl) {
  const routes = new Map()
  const state = new UpdaterState()
  const emptyStore = { load: async () => null, save: async () => {}, clear: async () => {} }
  mountRoutes(
    {
      webServer: {
        port: 12345,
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
      health: (opts) => healthCtrl.scan(opts),
      repairHealth: () => healthCtrl.repair(),
    },
  )

  return async (method, path, body, headers = {}) => {
    const [pathname] = path.split('?')
    const handler = routes.get(pathname)
    assert.ok(handler, `路由未注册: ${pathname}`)
    const req = Readable.from(body !== undefined ? [Buffer.from(JSON.stringify(body))] : [])
    req.method = method
    req.url = path
    req.headers = { host: '127.0.0.1:12345', ...headers }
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
}

test('HTTP 路由: GET /status 带健康摘要、GET /health 强刷、POST /health-repair 二次确认与同源校验', async () => {
  let scanCalls = 0
  let bundles = []
  const ctrl = createHealthController({
    ttlMs: 60_000,
    log: () => {},
    profile: {
      readDependencies: () => { scanCalls += 1; return { 'pkg-a': '^1.0.0' } },
      readBundles: () => [...bundles],
      readInstalledVersion: () => '1.1.0',
      restoreBundles: (expected) => { bundles = [...expected]; return true },
    },
    pnpm: { install: async () => ({ ok: true, detail: 'ok' }) },
  })
  const call = makeRouter(ctrl)

  // 同源校验：外部 Origin 返回 403
  const forbidden = await call('POST', '/plugins/dsh-plugin-updater/health-repair', { confirm: true }, { origin: 'https://evil.example' })
  assert.equal(forbidden.status, 403)

  // 未传 confirm: true 返回 400
  const unconfirmed = await call('POST', '/plugins/dsh-plugin-updater/health-repair', {})
  assert.equal(unconfirmed.status, 400)

  // GET /status 返回短 TTL 缓存摘要
  const st1 = await call('GET', '/plugins/dsh-plugin-updater/status')
  assert.equal(st1.status, 200)
  assert.equal(st1.json.health.ok, false)
  assert.equal(st1.json.health.issues[0].kind, 'missing-bundle')
  assert.equal(scanCalls, 1)

  // 再次 GET /status 命中缓存
  await call('GET', '/plugins/dsh-plugin-updater/status')
  assert.equal(scanCalls, 1)

  // GET /health 显式强刷
  const h = await call('GET', '/plugins/dsh-plugin-updater/health')
  assert.equal(h.status, 200)
  assert.equal(scanCalls, 2)

  // POST /health-repair 带 confirm: true 执行修复并刷新状态
  const repaired = await call('POST', '/plugins/dsh-plugin-updater/health-repair', { confirm: true })
  assert.equal(repaired.status, 200)
  assert.equal(repaired.json.ok, true)
  assert.equal(repaired.json.repaired, 1)
  assert.equal(repaired.json.report.ok, true)
})

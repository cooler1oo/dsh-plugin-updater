/** 基础设施层（src/infra/*）存储、兼容解析与架构合规测试。 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { checkArchitecture } from '../scripts/check-arch.mjs'
import { dataDir, readJson, writeJsonAtomic } from '../lib/test/infra/storage.js'
import { ConfigStore, readConfigFile, writeConfigFile } from '../lib/test/infra/config-store.js'
import { createHistoryStore, HISTORY_FILE } from '../lib/test/infra/history-store.js'
import { createDeferredStore, PENDING_FILE, RESTART_FILE } from '../lib/test/infra/deferred-store.js'
import { logInfo, readLogTail } from '../lib/test/infra/log.js'
import { detect } from '../lib/test/infra/market.js'
import { applyExemption, readInstalledVersion, safePackageDir, setDependency } from '../lib/test/infra/profile-file.js'
import { directUpdate, tarballUrl } from '../lib/test/infra/pnpm-update.js'
import { buildRelaunchCommand } from '../lib/test/infra/host-actions.js'
import { parseReleases, pickReleases, repoFromPackage } from '../lib/test/infra/changelog.js'
import * as domainRollback from '../lib/test/domain/rollback.js'
import * as sharedRollback from '../lib/test/shared/rollback-policy.js'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

function withTempDataDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-updater-infra-'))
  const prevData = process.env.DSH_PLUGIN_DATA_DIR
  const prevHome = process.env.DSH_HOME
  process.env.DSH_PLUGIN_DATA_DIR = dir
  delete process.env.DSH_HOME
  const restore = () => {
    if (prevData === undefined) delete process.env.DSH_PLUGIN_DATA_DIR
    else process.env.DSH_PLUGIN_DATA_DIR = prevData
    if (prevHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prevHome
    rmSync(dir, { recursive: true, force: true })
  }
  try {
    const out = fn(dir)
    if (out && typeof out.then === 'function') {
      return out.finally(restore)
    }
    restore()
    return out
  } catch (err) {
    restore()
    throw err
  }
}

test('src/infra/storage: dataDir 零业务依赖且原子 JSON 读写正常', () => {
  const storageSrc = readFileSync(join(REPO_ROOT, 'src', 'infra', 'storage.ts'), 'utf8')
  assert.doesNotMatch(storageSrc, /from\s+['"]\.\.\/(domain|shared)\//, 'storage.ts 不应导入任何 domain 或 shared 业务模块')

  withTempDataDir((dir) => {
    assert.equal(dataDir(), dir)

    // 环境变量切换：DSH_HOME 回退
    delete process.env.DSH_PLUGIN_DATA_DIR
    process.env.DSH_HOME = join(dir, 'dsh-home')
    assert.equal(dataDir(), join(dir, 'dsh-home', 'plugin-data', 'dsh-plugin-updater'))
    process.env.DSH_PLUGIN_DATA_DIR = dir

    const file = join(dir, 'nested', 'sample.json')
    assert.equal(readJson(file), null)

    writeJsonAtomic(file, { ok: true, count: 3 })
    assert.equal(existsSync(file + '.tmp'), false, '原子写入后不应残留 .tmp 文件')
    assert.deepEqual(readJson(file), { ok: true, count: 3 })

    // 损坏 JSON 返回 null
    writeFileSync(file, '{broken json', 'utf8')
    assert.equal(readJson(file), null)
  })
})

test('src/infra/config-store: readConfigFile / writeConfigFile / ConfigStore 落盘与归一化', () => {
  withTempDataDir(() => {
    assert.deepEqual(readConfigFile(), {})
    const store = new ConfigStore()
    store.load()
    const patched = store.patch({ preferDirect: true, checkIntervalSeconds: 45 })
    assert.equal(patched.preferDirect, true)
    assert.equal(patched.checkIntervalSeconds, 45)
    assert.equal(readConfigFile().preferDirect, true)

    writeConfigFile({ ...patched, autoUpdate: false })
    assert.equal(readConfigFile().autoUpdate, false)
  })
})

test('src/infra/history-store: 持久化并向后兼容补算旧历史记录的 status', async () => {
  assert.equal(HISTORY_FILE, 'history.json')
  await withTempDataDir(async (dir) => {
    const legacy = [
      {
        name: 'alpha',
        from: '1.0.0',
        to: '1.1.0',
        result: 'failed',
        failure: { code: 'bundle-in-use', message: 'locked' },
        trigger: 'auto',
        finishedAt: '2026-12-01T00:00:00.000Z',
      },
    ]
    writeFileSync(join(dir, HISTORY_FILE), JSON.stringify(legacy), 'utf8')

    const store = createHistoryStore()
    const loaded = await store.load()
    assert.equal(loaded.length, 1)
    assert.equal(loaded[0].status, 'restart-required')

    await store.save([
      ...loaded,
      {
        name: 'beta',
        from: '2.0.0',
        to: '2.1.0',
        result: 'succeeded',
        status: 'succeeded',
        trigger: 'manual',
        finishedAt: '2026-12-02T00:00:00.000Z',
      },
    ])
    const reloaded = await store.load()
    assert.equal(reloaded.length, 2)
    assert.equal(reloaded[1].name, 'beta')
  })
})

test('src/infra/deferred-store: 兼容旧版排队格式并隔离 pending/restart 来源', async () => {
  assert.equal(PENDING_FILE, 'pending-update.json')
  assert.equal(RESTART_FILE, 'restart-state.json')
  await withTempDataDir(async (dir) => {
    // 旧排队格式（name/to/operationId，无 packageName）
    writeFileSync(
      join(dir, PENDING_FILE),
      JSON.stringify({
        name: '@scope/pkg',
        from: '1.0.0',
        to: '1.2.0',
        operationId: 'op-42',
        since: '2026-12-01T10:00:00.000Z',
        note: '等待会话结束',
      }),
      'utf8',
    )
    const pendingStore = createDeferredStore(PENDING_FILE)
    const decoded = await pendingStore.load()
    assert.ok(decoded !== null)
    assert.equal(decoded.packageName, '@scope/pkg')
    assert.equal(decoded.target, '1.2.0')
    assert.equal(decoded.source, 'drain')
    assert.equal(decoded.operationId, 'op-42')
    assert.equal(decoded.from, '1.0.0')

    // 写回后转为统一新格式，且可正确清空
    await pendingStore.save(decoded)
    const rawSaved = JSON.parse(readFileSync(join(dir, PENDING_FILE), 'utf8'))
    assert.equal(rawSaved.packageName, '@scope/pkg')
    await pendingStore.clear()
    assert.equal(await pendingStore.load(), null)

    // 来源串文件时拒绝解析
    writeFileSync(
      join(dir, RESTART_FILE),
      JSON.stringify({ ...decoded, source: 'drain' }),
      'utf8',
    )
    const restartStore = createDeferredStore(RESTART_FILE)
    assert.equal(await restartStore.load(), null)
  })
})

test('src/infra/log / market / profile-file / pnpm-update / host-actions / changelog 基础设施契约', async () => {
  withTempDataDir(() => {
    logInfo('infra-smoke-line')
    const tail = readLogTail(10)
    assert.ok(tail.some((line) => line.includes('infra-smoke-line')))
  })

  const snap = await detect({
    requestCheck: async () => {},
    fetchNotifications: async () => ({
      updates: { demo: { kind: 'npm', current: '1.0.0', latest: '1.1.0' } },
    }),
  })
  assert.equal(snap.items.length, 1)
  assert.equal(snap.items[0].name, 'demo')

  let content = 'minimumReleaseAgeExclude:\n  - demo@1.0.0\n'
  const merged = applyExemption(
    { read: () => content, write: (next) => { content = next } },
    'demo',
    '1.1.0',
  )
  assert.equal(merged.changed, true)
  assert.match(content, /demo@1\.0\.0 \|\| 1\.1\.0/)

  assert.equal(tarballUrl('@scope/demo', '1.2.3', 'https://registry.npmjs.org/'), 'https://registry.npmjs.org/@scope/demo/-/demo-1.2.3.tgz')
  assert.equal(safePackageDir('/tmp/profile', '../escape'), null)
  assert.equal(typeof directUpdate, 'function')
  assert.equal(typeof setDependency, 'function')
  assert.equal(typeof readInstalledVersion, 'function')

  const cmd = buildRelaunchCommand('1234', "C:\\Program Files\\DSH\\App's.exe", true)
  assert.match(cmd, /taskkill\.exe \/PID 1234 \/T \/F/)
  assert.match(cmd, /-WindowStyle Hidden/)

  assert.equal(repoFromPackage({ repository: { url: 'git+https://github.com/org/repo.git' } }), 'org/repo')
  const rels = parseReleases('<entry><id>tag:github.com,2008:Repository/1/v1.1.0</id><title>v1.1.0</title><content>fix bug</content></entry>')
  assert.equal(pickReleases(rels, '1.0.0', '1.1.0').length, 1)
})

test('DRY 收口：src/domain/rollback.ts 直接复用 src/shared/rollback-policy.ts 策略', () => {
  assert.equal(domainRollback.ROLLBACK_WINDOW_DAYS, sharedRollback.ROLLBACK_WINDOW_DAYS)
  assert.equal(domainRollback.ROLLBACK_WINDOW_MS, sharedRollback.ROLLBACK_WINDOW_MS)
  assert.equal(domainRollback.rollbackOptions, sharedRollback.rollbackOptions)
  assert.equal(domainRollback.canRollbackEntry, sharedRollback.canRollbackEntry)
})

test('架构守卫：src/infra/ 全部文件零违规（零循环依赖、零跨层、≤ 450 行）', () => {
  const result = checkArchitecture(REPO_ROOT)
  const infraViolations = result.violations.filter((v) => v.file.startsWith('src/infra/'))
  assert.deepEqual(infraViolations, [])
  assert.equal(result.ok, true, `存在架构违规：\n${result.violations.map((v) => `[${v.rule}] ${v.file}: ${v.message}`).join('\n')}`)
})

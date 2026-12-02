/**
 * 应用编排层（src/app/*）与入口（src/index.ts）架构合规与解耦验证测试。
 *
 * 覆盖：
 * 1. 全仓架构守卫 0 违规（含 src/app/* 与 src/index.ts）
 * 2. src/app/* 与 src/index.ts 禁止引用根目录兼容转发壳
 * 3. deferred-coordinator 不依赖 update-flow，构造即通过窄回调可用，无滞后绑定方法
 * 4. repairRemoved 独立于 update-flow，仅需窄 profile/pnpm 端口即可工作
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { checkArchitecture } from '../scripts/check-arch.mjs'
import { DEFAULT_CONFIG } from '../lib/test/shared/config.js'
import { UpdaterState } from '../lib/test/domain/state.js'
import { createHistoryRepository, createMemoryStore as createHistoryMemStore } from '../lib/test/domain/history.js'
import { createMemoryStore, schedule } from '../lib/test/domain/restart-machine.js'
import { createDeferredCoordinator } from '../lib/test/app/deferred-coordinator.js'
import { repairRemoved } from '../lib/test/app/repair.js'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const BOOT = '2026-12-02T03:00:00.000Z'

test('全仓架构守卫（含 src/app/* 与 src/index.ts）0 项违规', () => {
  const result = checkArchitecture(REPO_ROOT)
  assert.equal(result.ok, true, JSON.stringify(result.violations, null, 2))
  assert.deepEqual(result.violations, [])
})

test('src/app/* 与 src/index.ts 均不导入根目录兼容转发壳', () => {
  const appDir = join(REPO_ROOT, 'src', 'app')
  const appFiles = readdirSync(appDir).filter((f) => f.endsWith('.ts'))
  assert.ok(appFiles.length >= 7, `预期 src/app/ 至少包含 7 个模块，实际为 ${appFiles.length}`)

  const rootImportInApp = /from\s+['"]\.\.\/[^/'"]+\.ts['"]/
  for (const file of appFiles) {
    const content = readFileSync(join(appDir, file), 'utf8')
    assert.doesNotMatch(content, rootImportInApp, `src/app/${file} 不得导入根目录兼容壳`)
  }

  const indexContent = readFileSync(join(REPO_ROOT, 'src', 'index.ts'), 'utf8')
  const rootImportInIndex = /from\s+['"]\.\/[^/'"]+\.ts['"]/
  assert.doesNotMatch(indexContent, rootImportInIndex, 'src/index.ts 不得导入根目录兼容壳')
})

test('deferred-coordinator 不导入 update-flow，构造即通过窄回调完成跨重启续做且无滞后绑定方法', async () => {
  const src = readFileSync(join(REPO_ROOT, 'src', 'app', 'deferred-coordinator.ts'), 'utf8')
  assert.doesNotMatch(src, /(?:from|import\s*\()\s*['"][^'"]*update-flow[^'"]*['"]/, 'src/app/deferred-coordinator.ts 不得导入 update-flow')

  const pendingStore = createMemoryStore()
  const restartStore = createMemoryStore()
  const state = new UpdaterState({ ...DEFAULT_CONFIG, allowRestart: true })
  state.setSnapshot({
    checkedAt: BOOT,
    total: 1,
    items: [{ name: 'pkg-a', source: 'npm', installed: '1.0.0', target: '2.0.0', held: false, heldUntil: null }],
  })
  const history = createHistoryRepository(createHistoryMemStore([]))
  await history.load()

  const boot = { value: 'boot-A' }
  const seen = []

  const coordinator = createDeferredCoordinator({
    adapters: {
      market: {
        detect: async () => state.snapshot,
        operationState: async () => null,
        installedVersions: async () => ({ 'pkg-a': '1.0.0' }),
        waitReady: async () => true,
      },
      pnpm: {
        install: async () => ({ ok: true, detail: 'ok' }),
      },
      profile: {
        readDependency: () => '1.0.0',
        hasPackage: () => true,
        hostActions: () => ({
          currentBoot: async () => boot.value,
          hasActiveSessions: async () => false,
          stopHost: async () => { seen.push('stop') },
          relaunchHost: async () => { seen.push('relaunch') },
          runUpdate: async () => ({ ok: true }),
          enablePlugin: async (name) => { seen.push(`enable:${name}`); return { ok: true } },
        }),
      },
    },
    history,
    state,
    stores: { pending: pendingStore, restart: restartStore },
    runUpdate: async (name, trigger) => {
      seen.push(`runUpdate:${name}:${trigger}`)
      return { ok: true }
    },
    bootStartedAt: () => BOOT,
    log: () => {},
  })

  const legacyBinder = 'bind' + 'RunUpdate'
  assert.equal(legacyBinder in coordinator, false, '协调器不得暴露滞后绑定方法')

  await schedule(restartStore, 'pkg-a', '2.0.0')
  await coordinator.advanceRestart(false)
  boot.value = 'boot-B'
  await coordinator.advanceRestart(true)

  assert.ok(seen.includes('runUpdate:pkg-a:restart-resume'), '跨重启续做应直接调用构造注入的 runUpdate 回调')
  assert.ok(seen.includes('enable:pkg-a'))
  assert.equal(await restartStore.load(), null)
})

test('src/app/repair.ts 仅依赖窄端口即可补装缺失插件', async () => {
  const installed = []
  const repaired = await repairRemoved(
    {
      profile: {
        readDependency: () => null,
        hasPackage: () => false,
      },
      pnpm: {
        install: async (name, target) => {
          installed.push(`${name}@${target}`)
          return { ok: true, detail: 'repaired' }
        },
      },
    },
    'dsh-demo',
    '1.2.3',
    () => {},
  )
  assert.equal(repaired, true)
  assert.deepEqual(installed, ['dsh-demo@1.2.3'])
})

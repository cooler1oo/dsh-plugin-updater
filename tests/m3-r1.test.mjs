/**
 * M3-R1（#74）返工回归测试：
 * 1. 路径安全校验复用（safePackageDir 由 profile-file 定义并由 pnpm-update 重导出，零循环依赖）
 * 2. SemVer 5 类边界（禁止 </> 提取、操作符空格、x/* 通配段、比较符预发布隔离、部分版本上下界）
 * 3. 待重启解锁插件防误报/防写回与缓存键随待重启名单联动
 * 4. 更新台自身保护（fixable: false + repair 纵深防御跳过自身重装）
 * 5. 残缺包不双报、重装失败/不可读版本不写回清单、清单已存在不误判、直装透出重启提示
 * 6. 共享写锁跨控制器互斥（repair/update/updateAll/rollbackManual/restartNow）与健康缓存失效闭环
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as profileFile from '../lib/test/infra/profile-file.js'
import * as pnpmUpdate from '../lib/test/infra/pnpm-update.js'

function withTempProfile(fn) {
  const prev = process.env.DSH_PROFILE_DIR
  const root = mkdtempSync(join(tmpdir(), 'dsh-m3-r1-profile-'))
  const profile = join(root, 'profile')
  mkdirSync(join(profile, 'node_modules', '@scope', 'good-pkg'), { recursive: true })
  mkdirSync(join(profile, 'node_modules', 'plain-pkg'), { recursive: true })
  // 在 profile 根目录下放一个 package.json，测试 "../package.json" 或 ".." 路径穿越
  writeFileSync(join(profile, 'pnpm-workspace.yaml'), 'packages:\n  - .\n', 'utf8')
  writeFileSync(join(profile, 'package.json'), JSON.stringify({ name: 'profile-root', version: '9.9.9' }), 'utf8')
  writeFileSync(join(profile, 'node_modules', '@scope', 'good-pkg', 'package.json'), JSON.stringify({ name: '@scope/good-pkg', version: '1.2.3' }), 'utf8')
  writeFileSync(join(profile, 'node_modules', 'plain-pkg', 'package.json'), JSON.stringify({ name: 'plain-pkg', version: '2.0.0' }), 'utf8')
  // 在 node_modules 外侧放一个目标文件模拟越界目录
  mkdirSync(join(root, 'outside'), { recursive: true })
  writeFileSync(join(root, 'outside', 'package.json'), JSON.stringify({ name: 'outside', version: '8.8.8' }), 'utf8')
  process.env.DSH_PROFILE_DIR = profile
  try {
    return fn(profile)
  } finally {
    if (prev === undefined) delete process.env.DSH_PROFILE_DIR
    else process.env.DSH_PROFILE_DIR = prev
    rmSync(root, { recursive: true, force: true })
  }
}

test('切片1：profile-file 定义 safePackageDir 并由 pnpm-update 复用，readInstalledVersion/hasPackage 拒绝路径穿越', () => {
  assert.equal(typeof profileFile.safePackageDir, 'function')
  assert.equal(profileFile.safePackageDir, pnpmUpdate.safePackageDir)

  withTempProfile(() => {
    assert.equal(profileFile.readInstalledVersion('plain-pkg'), '2.0.0')
    assert.equal(profileFile.readInstalledVersion('@scope/good-pkg'), '1.2.3')
    assert.equal(profileFile.hasPackage('plain-pkg'), true)
    assert.equal(profileFile.hasPackage('@scope/good-pkg'), true)

    // 路径穿越必须被安全校验拦截，不得读到 profile/package.json 或外侧目录
    assert.equal(profileFile.readInstalledVersion('..'), null)
    assert.equal(profileFile.readInstalledVersion('../../outside'), null)
    assert.equal(profileFile.hasPackage('..'), false)
    assert.equal(profileFile.hasPackage('../../outside'), false)
  })
})

import { satisfiesDeclaredRange, extractRepairVersion } from '../lib/test/shared/health.js'

test('切片2：SemVer 5 类边界（禁止 </> 提取、操作符空格、x/* 通配段、比较符预发布隔离、部分版本上下界）', () => {
  // 1. 禁止 < / > 提取违背范围的修复版本
  assert.equal(extractRepairVersion('<2.0.0'), null)
  assert.equal(extractRepairVersion('< 2.0.0'), null)
  assert.equal(extractRepairVersion('>1.0.0'), null)
  assert.equal(extractRepairVersion('> 1.0.0'), null)
  assert.equal(extractRepairVersion('>1.0.0 <2.0.0'), null)
  assert.equal(extractRepairVersion('1.x'), null)
  assert.equal(extractRepairVersion('^ 1.2.3'), '1.2.3')
  assert.equal(extractRepairVersion('~ 0.4.1'), '0.4.1')
  assert.equal(extractRepairVersion('>= 1.2.3'), '1.2.3')
  assert.equal(extractRepairVersion('<= 1.2.3'), '1.2.3')
  assert.equal(extractRepairVersion('= 1.2.3'), '1.2.3')

  // 2. 操作符空格
  assert.equal(satisfiesDeclaredRange('1.5.0', '>= 1.2.0 < 2.0.0'), true)
  assert.equal(satisfiesDeclaredRange('2.0.0', '>= 1.2.0 < 2.0.0'), false)
  assert.equal(satisfiesDeclaredRange('1.4.0', '^ 1.2.0'), true)
  assert.equal(satisfiesDeclaredRange('1.2.9', '~ 1.2.0'), true)
  assert.equal(satisfiesDeclaredRange('1.2.3', '= 1.2.3'), true)
  assert.equal(satisfiesDeclaredRange('1.5.0', '> 1.0.0 <= 2.0.0'), true)

  // 3. x / * 通配段
  assert.equal(satisfiesDeclaredRange('1.5.0', '1.x'), true)
  assert.equal(satisfiesDeclaredRange('2.0.0', '1.x'), false)
  assert.equal(satisfiesDeclaredRange('1.5.0', '1.X'), true)
  assert.equal(satisfiesDeclaredRange('1.5.0', '1.*'), true)
  assert.equal(satisfiesDeclaredRange('1.5.0', '1.x.x'), true)
  assert.equal(satisfiesDeclaredRange('1.2.9', '1.2.x'), true)
  assert.equal(satisfiesDeclaredRange('1.3.0', '1.2.x'), false)
  assert.equal(satisfiesDeclaredRange('1.2.9', '1.2.*'), true)
  assert.equal(satisfiesDeclaredRange('1.5.0', '^1.x'), true)
  assert.equal(satisfiesDeclaredRange('2.0.0', '^1.x'), false)
  assert.equal(satisfiesDeclaredRange('1.2.9', '~1.2.x'), true)
  assert.equal(satisfiesDeclaredRange('1.3.0', '~1.2.x'), false)
  assert.equal(satisfiesDeclaredRange('1.0.0-alpha.1', '1.x'), false)

  // 4. 比较符预发布隔离
  assert.equal(satisfiesDeclaredRange('1.5.0-alpha.1', '>=1.0.0'), false)
  assert.equal(satisfiesDeclaredRange('2.0.0-alpha.1', '<2.0.0'), false)
  assert.equal(satisfiesDeclaredRange('1.0.0-alpha.1', '<=2.0.0'), false)
  assert.equal(satisfiesDeclaredRange('1.1.0-alpha.1', '>1.0.0'), false)
  assert.equal(satisfiesDeclaredRange('1.2.0-beta.1', '>=1.2.0-alpha.1 <2.0.0'), true)
  assert.equal(satisfiesDeclaredRange('1.3.0-alpha.1', '>=1.2.0-alpha.1 <2.0.0'), false)
  assert.equal(satisfiesDeclaredRange('1.2.3-alpha.1', '>=1.2.3-alpha.0'), true)
  assert.equal(satisfiesDeclaredRange('1.2.3-alpha.1', '=1.2.3-alpha.1'), true)

  // 5. 部分版本上下界
  assert.equal(satisfiesDeclaredRange('1.2.5', '<=1.2'), true)
  assert.equal(satisfiesDeclaredRange('1.2.5', '<=1.2.x'), true)
  assert.equal(satisfiesDeclaredRange('1.3.0', '<=1.2'), false)
  assert.equal(satisfiesDeclaredRange('1.9.9', '<=1'), true)
  assert.equal(satisfiesDeclaredRange('2.0.0', '<=1'), false)
  assert.equal(satisfiesDeclaredRange('1.2.5', '>1.2'), false)
  assert.equal(satisfiesDeclaredRange('1.2.5', '>1.2.x'), false)
  assert.equal(satisfiesDeclaredRange('1.3.0', '>1.2'), true)
  assert.equal(satisfiesDeclaredRange('1.9.9', '>1'), false)
  assert.equal(satisfiesDeclaredRange('2.0.0', '>1'), true)
  assert.equal(satisfiesDeclaredRange('1.1.9', '<1.2'), true)
  assert.equal(satisfiesDeclaredRange('1.2.0', '<1.2'), false)
  assert.equal(satisfiesDeclaredRange('1.2.0-alpha.1', '<1.2'), false)
  assert.equal(satisfiesDeclaredRange('1.2.0', '>=1.2'), true)
  assert.equal(satisfiesDeclaredRange('1.1.9', '>=1.2'), false)
})

import { diagnoseProfileHealth } from '../lib/test/domain/health.js'

test('切片3：领域诊断排除待重启插件、残缺包不双报、更新台自身保护', () => {
  // 待重启插件 + 残缺且不在清单 + 更新台自身版本不一致
  const r1 = diagnoseProfileHealth({
    dependencies: {
      'pkg-pending': '^1.0.0',
      'pkg-broken-unlisted': '1.2.0',
      'dsh-plugin-updater': '^1.5.0',
    },
    bundles: ['dsh-plugin-updater'],
    installedVersions: {
      'pkg-pending': '1.0.0',
      'pkg-broken-unlisted': null,
      'dsh-plugin-updater': '1.4.0',
    },
    pendingRestartNames: ['pkg-pending'],
    checkedAt: '2026-12-04T00:00:00.000Z',
  })

  // 待重启插件不报 missing-bundle
  assert.equal(r1.issues.some((i) => i.name === 'pkg-pending'), false)

  // 残缺包且不在清单：仅报 broken-package，不双报 missing-bundle
  const brokenIssues = r1.issues.filter((i) => i.name === 'pkg-broken-unlisted')
  assert.equal(brokenIssues.length, 1)
  assert.equal(brokenIssues[0].kind, 'broken-package')
  assert.equal(brokenIssues[0].fixable, true)

  // 更新台自身版本不一致：fixable 必须为 false
  const selfMismatch = r1.issues.find((i) => i.name === 'dsh-plugin-updater' && i.kind === 'version-mismatch')
  assert.ok(selfMismatch)
  assert.equal(selfMismatch.fixable, false)

  // 更新台自身包目录残缺：fixable 必须为 false；仅清单丢失时 fixable 为 true
  const r2 = diagnoseProfileHealth({
    dependencies: { 'dsh-plugin-updater': '^1.5.0' },
    bundles: [],
    installedVersions: { 'dsh-plugin-updater': null },
  })
  assert.equal(r2.issues.length, 1)
  assert.equal(r2.issues[0].kind, 'broken-package')
  assert.equal(r2.issues[0].fixable, false)

  const r3 = diagnoseProfileHealth({
    dependencies: { 'dsh-plugin-updater': '^1.5.0' },
    bundles: [],
    installedVersions: { 'dsh-plugin-updater': '1.5.2' },
  })
  assert.equal(r3.issues.length, 1)
  assert.equal(r3.issues[0].kind, 'missing-bundle')
  assert.equal(r3.issues[0].fixable, true)
})

import { createHealthController } from '../lib/test/app/health.js'

test('切片4：待重启插件防误报/防写回与缓存键随待重启名单变化立即更新', async () => {
  let clock = 1_000_000
  let pendingNames = []
  let bundles = []
  let restoreCalls = 0
  let readDepsCalls = 0

  const ctrl = createHealthController({
    ttlMs: 15_000,
    now: () => clock,
    log: () => {},
    pendingRestartNames: async () => [...pendingNames],
    profile: {
      readDependencies: () => { readDepsCalls += 1; return { 'pkg-a': '^1.0.0' } },
      readBundles: () => [...bundles],
      readInstalledVersion: () => '1.1.0',
      restoreBundles: (expected) => { restoreCalls += 1; bundles = [...expected]; return true },
    },
    pnpm: {
      install: async () => ({ ok: true, detail: 'ok' }),
    },
  })

  // 初始无待重启：报 missing-bundle
  const r1 = await ctrl.scan()
  assert.equal(r1.ok, false)
  assert.equal(r1.issues.length, 1)
  assert.equal(r1.issues[0].kind, 'missing-bundle')
  assert.equal(readDepsCalls, 1)

  // 仅过 1s（远小于 15s TTL），新建待重启待办：缓存键变化，立即重扫且不再报 missing-bundle
  clock += 1_000
  pendingNames = ['pkg-a']
  const r2 = await ctrl.scan()
  assert.equal(r2.ok, true)
  assert.equal(r2.issues.length, 0)
  assert.equal(readDepsCalls, 2)

  // 待重启顺序不同但集合相同：命中缓存不重扫
  pendingNames = ['pkg-a', 'pkg-a']
  clock += 1_000
  const r3 = await ctrl.scan()
  assert.equal(r3.ok, true)
  assert.equal(readDepsCalls, 2)

  // 一键修复绝不将待重启插件写回启用清单
  const rep = await ctrl.repair()
  assert.equal(rep.ok, true)
  assert.equal(restoreCalls, 0)
  assert.deepEqual(bundles, [])
})

test('切片4：更新台自身纵深防御跳过重装，残缺包重装失败/不可读版本不写回，清单已存在不误判，直装透出重启提示，finally 失效缓存', async () => {
  const pnpmCalls = []
  let bundles = ['dsh-plugin-updater', 'pkg-already-in-bundle']
  const installed = {
    'dsh-plugin-updater': null,
    'pkg-fail-reinstall': null,
    'pkg-ghost-reinstall': null,
    'pkg-ok-broken': null,
    'pkg-already-in-bundle': '1.0.0',
  }
  const deps = {
    'dsh-plugin-updater': '1.0.0',
    'pkg-fail-reinstall': '1.0.0',
    'pkg-ghost-reinstall': '1.0.0',
    'pkg-ok-broken': '1.0.0',
    'pkg-already-in-bundle': '^1.0.0',
  }

  // 模拟清单在诊断瞬间缺失、但到 restoreBundles 时外部已补回（已存在场景）
  let firstReadBundles = true
  const ctrl = createHealthController({
    ttlMs: 60_000,
    log: () => {},
    profile: {
      readDependencies: () => ({ ...deps }),
      readBundles: () => {
        if (firstReadBundles) {
          firstReadBundles = false
          return ['dsh-plugin-updater']
        }
        return [...bundles]
      },
      readInstalledVersion: (name) => installed[name] ?? null,
      restoreBundles: (expected) => {
        const beforeLen = bundles.length
        for (const n of expected) {
          if (!bundles.includes(n)) bundles.push(n)
        }
        return bundles.length > beforeLen
      },
    },
    pnpm: {
      install: async (name, target) => {
        pnpmCalls.push(`install:${name}@${target}`)
        return { ok: true, detail: 'ok' }
      },
      reinstall: async (name, target) => {
        pnpmCalls.push(`reinstall:${name}@${target}`)
        if (name === 'pkg-fail-reinstall') return { ok: false, detail: '下载失败' }
        if (name === 'pkg-ghost-reinstall') {
          // 返回 ok 但本机仍不可读版本
          return { ok: true, detail: '假成功' }
        }
        installed[name] = target
        return { ok: true, detail: '清理重装成功' }
      },
    },
  })

  const res = await ctrl.repair()
  // 更新台自身绝不调用 pnpm
  assert.equal(pnpmCalls.some((c) => c.includes('dsh-plugin-updater')), false)
  const selfItem = res.items.find((i) => i.name === 'dsh-plugin-updater')
  assert.ok(selfItem)
  assert.equal(selfItem.ok, false)

  // 重装失败与假成功（本机不可读版本）严禁写回启用清单
  assert.equal(bundles.includes('pkg-fail-reinstall'), false)
  assert.equal(bundles.includes('pkg-ghost-reinstall'), false)

  // 重装成功且本机可读版本的残缺包：透出重启生效提示，并补回启用清单
  const okBrokenItem = res.items.find((i) => i.name === 'pkg-ok-broken' && i.kind === 'broken-package')
  assert.ok(okBrokenItem)
  assert.equal(okBrokenItem.ok, true)
  assert.match(okBrokenItem.message, /重启/)
  assert.equal(bundles.includes('pkg-ok-broken'), true)

  // 清单已存在时不得误判失败
  const alreadyItem = res.items.find((i) => i.name === 'pkg-already-in-bundle' && i.kind === 'missing-bundle')
  assert.ok(alreadyItem)
  assert.equal(alreadyItem.ok, true)

  // repair 中途抛异常时，finally 仍必须失效缓存
  let scanReads = 0
  const throwingCtrl = createHealthController({
    ttlMs: 60_000,
    log: () => {},
    profile: {
      readDependencies: () => { scanReads += 1; return { 'pkg-boom': '1.0.0' } },
      readBundles: () => ['pkg-boom'],
      readInstalledVersion: () => null,
      restoreBundles: () => true,
    },
    pnpm: {
      install: async () => ({ ok: true, detail: 'ok' }),
      reinstall: async () => { throw new Error('boom-during-repair') },
    },
  })
  await throwingCtrl.scan()
  assert.equal(scanReads, 1)
  await assert.rejects(() => throwingCtrl.repair(), /boom-during-repair/)
  // 缓存已在 finally 失效，紧接着普通 scan() 必须重新扫盘
  await throwingCtrl.scan()
  assert.equal(scanReads, 3) // 初始 1 + repair 前 force 1 + repair 抛错后失效重扫 1
})

import { createWriteLock } from '../lib/test/app/write-lock.js'
import { createUpdateScheduler, BUSY_UPDATE_MESSAGE } from '../lib/test/app/scheduler.js'
import { createRollbackController } from '../lib/test/app/rollback.js'
import { createDeferredCoordinator } from '../lib/test/app/deferred-coordinator.js'
import { UpdaterState } from '../lib/test/domain/state.js'

test('切片5：共享写锁跨控制器互斥（repair/update/updateAll/restartNow/rollbackManual）与健康缓存失效闭环', async () => {
  const writeLock = createWriteLock()
  let scanReads = 0
  let releaseRepair
  const repairGate = new Promise((resolve) => { releaseRepair = resolve })
  const installed = { 'pkg-a': null }

  const healthCtrl = createHealthController({
    ttlMs: 60_000,
    writeLock,
    log: () => {},
    profile: {
      readDependencies: () => { scanReads += 1; return { 'pkg-a': '1.0.0' } },
      readBundles: () => ['pkg-a'],
      readInstalledVersion: (name) => installed[name] ?? null,
      restoreBundles: () => true,
    },
    pnpm: {
      install: async () => ({ ok: true, detail: 'ok' }),
      reinstall: async (name, target) => {
        await repairGate
        installed[name] = target
        return { ok: true, detail: 'ok' }
      },
    },
  })

  const state = new UpdaterState()
  state.setSnapshot({
    checkedAt: '2026-12-04T00:00:00.000Z',
    total: 1,
    items: [{ name: 'pkg-a', source: 'npm', installed: '1.0.0', target: '1.1.0', held: false, heldUntil: null }],
  })

  let releaseRestart
  const restartGate = new Promise((resolve) => { releaseRestart = resolve })
  let restartPendingState = {
    phase: 'pending',
    packageName: 'pkg-a',
    target: '1.1.0',
    source: 'restart',
    mode: 'manual',
    since: '2026-12-04T00:00:00.000Z',
    items: [{ packageName: 'pkg-a', target: '1.1.0' }],
    attempts: 0,
    updatedAt: '2026-12-04T00:00:00.000Z',
  }

  let runUpdateCalls = 0
  const scheduler = createUpdateScheduler({
    state,
    writeLock,
    invalidateHealth: () => healthCtrl.invalidate(),
    market: { detect: async () => state.snapshot },
    history: {
      entries: [],
      pruneIfDue: async () => 0,
      markEffective: async () => {},
      lastAttemptAt: () => null,
    },
    coordinator: {
      settleDrain: async () => false,
      advanceRestart: async () => {},
      forceRestart: async () => {
        await restartGate
        return { ...restartPendingState, phase: 'relaunching' }
      },
      dismissRestart: async () => true,
      restartPending: async () => restartPendingState,
    },
    runUpdate: async (name) => {
      runUpdateCalls += 1
      return {
        name,
        from: '1.0.0',
        to: '1.1.0',
        result: 'succeeded',
        status: 'succeeded',
        trigger: 'manual',
        finishedAt: '2026-12-04T00:00:01.000Z',
        ok: true,
        installedVersion: '1.1.0',
      }
    },
    bootStartedAt: () => '2026-12-04T00:00:00.000Z',
    log: () => {},
    onError: () => {},
  })

  let releaseRollback
  const rollbackGate = new Promise((resolve) => { releaseRollback = resolve })
  const historyEntries = [{
    name: 'pkg-a',
    from: '1.0.0',
    to: '1.1.0',
    result: 'succeeded',
    status: 'succeeded',
    trigger: 'manual',
    operationId: 'op-1',
    finishedAt: new Date().toISOString(),
  }]
  const rollback = createRollbackController({
    writeLock,
    invalidateHealth: () => healthCtrl.invalidate(),
    market: {
      rollback: async () => {
        await rollbackGate
        return { ok: true }
      },
    },
    pnpm: { install: async () => ({ ok: true, detail: 'ok' }) },
    history: {
      entries: historyEntries,
      markRolledBack: async () => historyEntries,
      append: async (entry) => { historyEntries.unshift(entry); return historyEntries },
    },
  })

  // 1) repair 持锁期间，update / updateAll / restartNow / rollbackManual 全部被共享写锁拦截
  const pRepair = healthCtrl.repair()
  const u1 = await scheduler.update('pkg-a')
  const uAll = await scheduler.updateAll()
  const rst = await scheduler.restartNow()
  const rb1 = await rollback.rollbackManual('pkg-a')
  assert.equal(u1.ok, false)
  assert.equal(u1.message, BUSY_UPDATE_MESSAGE)
  assert.equal(uAll.ok, false)
  assert.equal(uAll.message, BUSY_UPDATE_MESSAGE)
  assert.equal(rst.ok, false)
  assert.equal(rst.message, BUSY_UPDATE_MESSAGE)
  assert.equal(rb1.ok, false)
  assert.equal(runUpdateCalls, 0)

  releaseRepair()
  const repRes = await pRepair
  assert.equal(repRes.ok, true)

  // 2) restartNow 持锁期间，repair 与 rollbackManual 均被拦截
  const pRestart = scheduler.restartNow()
  const repBusy = await healthCtrl.repair()
  const rbBusy = await rollback.rollbackManual('pkg-a')
  assert.equal(repBusy.busy, true)
  assert.equal(rbBusy.ok, false)
  releaseRestart()
  const rstRes = await pRestart
  assert.equal(rstRes.ok, true)

  // 3) 更新成功触发健康缓存失效
  await healthCtrl.scan()
  const beforeUpdateReads = scanReads
  const u2 = await scheduler.update('pkg-a')
  assert.equal(u2.ok, true)
  await healthCtrl.scan()
  assert.equal(scanReads, beforeUpdateReads + 1)

  // 4) rollbackManual 持锁互斥，且成功后触发健康缓存失效
  const beforeRollbackReads = scanReads
  const pRollback = rollback.rollbackManual('pkg-a')
  const uDuringRb = await scheduler.update('pkg-a')
  const repDuringRb = await healthCtrl.repair()
  assert.equal(uDuringRb.ok, false)
  assert.equal(repDuringRb.busy, true)
  releaseRollback()
  const rbRes = await pRollback
  assert.equal(rbRes.ok, true)
  await healthCtrl.scan()
  assert.equal(scanReads, beforeRollbackReads + 1)

  // 5) 跨重启收尾成功触发健康缓存失效
  let savedRestart = {
    phase: 'relaunching',
    packageName: 'pkg-a',
    target: '1.1.0',
    source: 'restart',
    mode: 'auto',
    since: '2026-12-04T00:00:00.000Z',
    items: [{ packageName: 'pkg-a', target: '1.1.0' }],
    bootBefore: 'boot-1',
    attempts: 0,
    updatedAt: '2026-12-04T00:00:00.000Z',
  }
  const coordinator = createDeferredCoordinator({
    adapters: {
      market: {
        detect: async () => state.snapshot,
        waitReady: async () => true,
        operationState: async () => null,
        installedVersions: async () => ({ 'pkg-a': '1.1.0' }),
      },
      pnpm: { install: async () => ({ ok: true, detail: 'ok' }) },
      profile: {
        readDependency: () => '1.1.0',
        hasPackage: () => true,
        enablePlugin: async () => ({ ok: true }),
        hostActions: () => ({
          currentBoot: async () => 'boot-2',
          hasActiveSessions: async () => false,
          runUpdate: async () => ({ ok: true }),
          enablePlugin: async () => ({ ok: true }),
          stopHost: async () => {},
          relaunchHost: async () => {},
        }),
      },
    },
    history: {
      entries: [],
      append: async () => [],
      claimRestartPending: () => null,
    },
    state,
    stores: {
      pending: { load: async () => null, save: async () => {}, clear: async () => {} },
      restart: {
        load: async () => savedRestart,
        save: async (next) => { savedRestart = next },
        clear: async () => { savedRestart = null },
      },
    },
    runUpdate: async () => ({ ok: true }),
    onUpdateSucceeded: () => { healthCtrl.invalidate() },
    bootStartedAt: () => '2026-12-04T00:00:00.000Z',
    log: () => {},
  })
  const beforeResumeReads = scanReads
  await coordinator.advanceRestart(false)
  await healthCtrl.scan()
  assert.equal(scanReads, beforeResumeReads + 1)
})

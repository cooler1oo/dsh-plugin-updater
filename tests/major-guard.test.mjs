/**
 * 大版本护栏测试（#59）：
 * - 共享层：majorVersionOf / isMajorUpgrade / approvedMajorVersion 归一化与补丁 /
 *   hasRestrictedPolicy vs hasAnyPolicy / isMajorGuardBlocked / shouldClearApprovedMajor / summarizeUpdates
 * - 领域层：PolicyRepository.approveMajor / isMajorBlocked / isBlockedForBatch(item) /
 *   reconcileSnapshot 与 onUpdateSucceeded 自动清理 approvedMajorVersion
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  applyPolicyPatch,
  hasAnyPolicy,
  hasRestrictedPolicy,
  isMajorGuardBlocked,
  isMajorUpgrade,
  majorVersionOf,
  normalizePolicies,
  normalizePolicy,
  shouldClearApprovedMajor,
  summarizeUpdates,
} from '../lib/test/shared/policy.js'

test('majorVersionOf 与 isMajorUpgrade：覆盖 0.x、跨主版本、v 前缀、预发布与非法格式', () => {
  assert.equal(majorVersionOf('0.4.0'), 0)
  assert.equal(majorVersionOf('1.2.3'), 1)
  assert.equal(majorVersionOf('v2.0.0'), 2)
  assert.equal(majorVersionOf('2.0.0-rc.1'), 2)
  assert.equal(majorVersionOf(''), null)
  assert.equal(majorVersionOf('not-semver'), null)
  assert.equal(majorVersionOf(null), null)
  assert.equal(majorVersionOf(undefined), null)

  // 必测边界
  assert.equal(isMajorUpgrade('0.4.0', '0.5.0'), false)
  assert.equal(isMajorUpgrade('0.9.0', '1.0.0'), true)
  assert.equal(isMajorUpgrade('1.2.3', '2.0.0'), true)
  assert.equal(isMajorUpgrade('v1.0.0', 'v2.0.0'), true)
  assert.equal(isMajorUpgrade('1.2.3-beta.1', '2.0.0-rc.1'), true)

  // 同主版本或降级不拦
  assert.equal(isMajorUpgrade('1.2.3', '1.9.0'), false)
  assert.equal(isMajorUpgrade('2.0.0', '1.9.9'), false)

  // 非法/空格式不误拦
  assert.equal(isMajorUpgrade('', '2.0.0'), false)
  assert.equal(isMajorUpgrade('1.0.0', ''), false)
  assert.equal(isMajorUpgrade('1.0.0', null), false)
  assert.equal(isMajorUpgrade('invalid', '2.0.0'), false)
  assert.equal(isMajorUpgrade('1.0.0', 'latest'), false)
})

test('approvedMajorVersion 归一化、补丁保留与受限策略/任意策略区分', () => {
  // 合法正整数保留；0、负数、小数、非数字丢弃
  assert.deepEqual(normalizePolicy({ approvedMajorVersion: 2 }), { approvedMajorVersion: 2 })
  assert.equal(normalizePolicy({ approvedMajorVersion: 0 }), null)
  assert.equal(normalizePolicy({ approvedMajorVersion: -1 }), null)
  assert.equal(normalizePolicy({ approvedMajorVersion: 1.5 }), null)
  assert.equal(normalizePolicy({ approvedMajorVersion: '2' }), null)

  assert.deepEqual(
    normalizePolicies({
      'pkg-approved': { approvedMajorVersion: 2 },
      'pkg-invalid': { approvedMajorVersion: 0 },
    }),
    { 'pkg-approved': { approvedMajorVersion: 2 } },
  )

  // 区分受限策略（供设置页展示）与任意策略字段（决定是否保留在 policies.json）
  assert.equal(hasRestrictedPolicy({ approvedMajorVersion: 2 }), false)
  assert.equal(hasAnyPolicy({ approvedMajorVersion: 2 }), true)
  assert.equal(hasRestrictedPolicy({ manualOnly: true, approvedMajorVersion: 2 }), true)
  assert.equal(hasRestrictedPolicy({ skipVersion: '2.0.0' }), true)
  assert.equal(hasAnyPolicy({}), false)
  assert.equal(hasAnyPolicy(undefined), false)

  // 更新 manualOnly / skipVersion 时保留已有 approvedMajorVersion
  const p1 = applyPolicyPatch({ approvedMajorVersion: 2 }, { manualOnly: true })
  assert.deepEqual(p1, { manualOnly: true, approvedMajorVersion: 2 })

  const p2 = applyPolicyPatch(p1 ?? undefined, { manualOnly: false })
  assert.deepEqual(p2, { approvedMajorVersion: 2 })

  const p3 = applyPolicyPatch(p2 ?? undefined, { approvedMajorVersion: null })
  assert.equal(p3, null)

  // reset 清除全部字段
  assert.equal(applyPolicyPatch({ manualOnly: true, approvedMajorVersion: 2 }, { reset: true }), null)
})

test('isMajorGuardBlocked 与 shouldClearApprovedMajor：未放行拦截、放行同大版本、新大版本重拦与安装后清理', () => {
  assert.equal(isMajorGuardBlocked({ installed: '1.0.0', target: '1.5.0' }, undefined), false)
  assert.equal(isMajorGuardBlocked({ installed: '1.0.0', target: '2.0.0' }, undefined), true)
  assert.equal(isMajorGuardBlocked({ installed: '1.0.0', target: '2.0.0' }, { approvedMajorVersion: 2 }), false)
  // 已放行 2 但新出现 3.0.0，重新拦截
  assert.equal(isMajorGuardBlocked({ installed: '1.0.0', target: '3.0.0' }, { approvedMajorVersion: 2 }), true)
  // 即使设置了 manualOnly，放行判定独立于 manualOnly
  assert.equal(isMajorGuardBlocked({ installed: '1.0.0', target: '2.0.0' }, { manualOnly: true }), true)
  assert.equal(
    isMajorGuardBlocked({ installed: '1.0.0', target: '2.0.0' }, { manualOnly: true, approvedMajorVersion: 2 }),
    false,
  )

  assert.equal(shouldClearApprovedMajor({ approvedMajorVersion: 2 }, '1.9.0'), false)
  assert.equal(shouldClearApprovedMajor({ approvedMajorVersion: 2 }, '2.0.0'), true)
  assert.equal(shouldClearApprovedMajor({ approvedMajorVersion: 2 }, '3.0.0'), true)
  assert.equal(shouldClearApprovedMajor(undefined, '2.0.0'), false)
  assert.equal(shouldClearApprovedMajor({ approvedMajorVersion: 2 }, 'invalid'), false)
})

test('summarizeUpdates：优先归类受限策略，其次大版本待确认，其余可自动更新，三者之和等于 total', () => {
  const items = [
    { name: 'auto-minor', installed: '1.0.0', target: '1.2.0' },
    { name: 'auto-approved-major', installed: '1.0.0', target: '2.0.0' },
    { name: 'major-pending', installed: '1.0.0', target: '2.0.0' },
    { name: 'manual-only-minor', installed: '1.0.0', target: '1.1.0' },
    // 同时命中 manualOnly 与大版本升级：优先计入 restricted，不重复计数
    { name: 'manual-only-major', installed: '1.0.0', target: '2.0.0' },
    // 命中 skipVersion === target：计入 restricted
    { name: 'skipped-major', installed: '1.0.0', target: '2.0.0' },
    // skipVersion 不等于当前 target（已出现更新版本），但为未放行大版本：计入 majorPending
    { name: 'stale-skip-major', installed: '1.0.0', target: '2.1.0' },
  ]
  const policies = {
    'auto-approved-major': { approvedMajorVersion: 2 },
    'manual-only-minor': { manualOnly: true },
    'manual-only-major': { manualOnly: true },
    'skipped-major': { skipVersion: '2.0.0' },
    'stale-skip-major': { skipVersion: '2.0.0' },
  }

  const summary = summarizeUpdates(items, policies)
  assert.deepEqual(summary, {
    total: 7,
    autoEligible: 2,
    majorPending: 2,
    restricted: 3,
  })
  assert.equal(summary.autoEligible + summary.majorPending + summary.restricted, summary.total)

  assert.deepEqual(summarizeUpdates([], {}), {
    total: 0,
    autoEligible: 0,
    majorPending: 0,
    restricted: 0,
  })
})

import {
  createMemoryPolicyStore,
  createPolicyRepository,
} from '../lib/test/domain/policy.js'

test('PolicyRepository：approveMajor / isMajorBlocked / isBlockedForBatch(item) 统一拦截受限策略与未放行大版本', async () => {
  const saves = []
  const baseStore = createMemoryPolicyStore({
    'pkg-manual': { manualOnly: true },
    'pkg-skip': { skipVersion: '1.2.0' },
  })
  const repo = createPolicyRepository({
    load: () => baseStore.load(),
    save: async (policies) => {
      saves.push(structuredClone(policies))
      await baseStore.save(policies)
    },
  })
  await repo.load()

  const majorItem = { name: 'pkg-major', installed: '1.2.0', target: '2.0.0' }
  const minorItem = { name: 'pkg-minor', installed: '1.2.0', target: '1.3.0' }
  const manualMinor = { name: 'pkg-manual', installed: '1.0.0', target: '1.1.0' }
  const skippedMinor = { name: 'pkg-skip', installed: '1.0.0', target: '1.2.0' }

  assert.equal(repo.isMajorBlocked(majorItem), true)
  assert.equal(repo.isMajorBlocked(minorItem), false)
  assert.equal(repo.isBlockedForBatch(majorItem), true)
  assert.equal(repo.isBlockedForBatch(minorItem), false)
  assert.equal(repo.isBlockedForBatch(manualMinor), true)
  assert.equal(repo.isBlockedForBatch(skippedMinor), true)

  // 放行主版本 2 后落盘，同一主版本不再拦截；若目标升至 3.0.0 则重新拦截
  await repo.approveMajor('pkg-major', 2)
  assert.equal(saves.length, 1)
  assert.deepEqual(repo.get('pkg-major'), { approvedMajorVersion: 2 })
  assert.equal(repo.isMajorBlocked(majorItem), false)
  assert.equal(repo.isBlockedForBatch(majorItem), false)
  assert.equal(repo.isMajorBlocked({ name: 'pkg-major', installed: '1.2.0', target: '3.0.0' }), true)
  assert.equal(repo.isBlockedForBatch({ name: 'pkg-major', installed: '1.2.0', target: '3.0.0' }), true)

  // manualOnly 插件放行大版本后，isMajorBlocked 为 false，但仍被批量门控拦截
  await repo.approveMajor('pkg-manual', 2)
  assert.deepEqual(repo.get('pkg-manual'), { manualOnly: true, approvedMajorVersion: 2 })
  assert.equal(repo.isMajorBlocked({ name: 'pkg-manual', installed: '1.0.0', target: '2.0.0' }), false)
  assert.equal(repo.isBlockedForBatch({ name: 'pkg-manual', installed: '1.0.0', target: '2.0.0' }), true)
})

test('PolicyRepository：reconcileSnapshot 与 onUpdateSucceeded 在已装主版本 >= approvedMajorVersion 时自动清理并落盘', async () => {
  let saveCount = 0
  const baseStore = createMemoryPolicyStore({
    'pkg-a': { approvedMajorVersion: 2 },
    'pkg-b': { manualOnly: true, approvedMajorVersion: 2 },
    'pkg-c': { approvedMajorVersion: 3 },
  })
  const repo = createPolicyRepository({
    load: () => baseStore.load(),
    save: async (policies) => {
      saveCount += 1
      await baseStore.save(policies)
    },
  })
  await repo.load()

  // reconcileSnapshot：pkg-a 已装 2.0.0 -> 清理；pkg-c 已装 2.5.0 (< 3) -> 保留
  const changed = await repo.reconcileSnapshot([
    { name: 'pkg-a', installed: '2.0.0', target: '2.1.0' },
    { name: 'pkg-c', installed: '2.5.0', target: '3.0.0' },
  ])
  assert.equal(changed, true)
  assert.equal(saveCount, 1)
  assert.equal(repo.get('pkg-a'), undefined)
  assert.deepEqual(repo.get('pkg-c'), { approvedMajorVersion: 3 })

  // onUpdateSucceeded：pkg-b 装上 2.0.0 -> 清理 approvedMajorVersion 但保留 manualOnly
  assert.equal(await repo.onUpdateSucceeded('pkg-b', '1.9.0'), false)
  assert.equal(saveCount, 1)
  assert.equal(await repo.onUpdateSucceeded('pkg-b', '2.0.0'), true)
  assert.equal(saveCount, 2)
  assert.deepEqual(repo.get('pkg-b'), { manualOnly: true })

  // onUpdateSucceeded：pkg-c 装上 3.1.0 (>= 3) -> 清理整个空项
  assert.equal(await repo.onUpdateSucceeded('pkg-c', '3.1.0'), true)
  assert.equal(saveCount, 3)
  assert.equal(repo.get('pkg-c'), undefined)
})

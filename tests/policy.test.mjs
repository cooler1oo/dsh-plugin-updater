/**
 * 插件更新策略测试：共享纯逻辑（semver 比较、策略归一化、补丁与门控判定）、
 * 领域仓库（PolicyRepository）与磁盘持久化（policies.json）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  applyPolicyPatch,
  compareSemver,
  hasAnyPolicy,
  hasRestrictedPolicy,
  isMajorGuardBlocked,
  summarizeUpdates,
  isPolicyBlocked,
  isVersionNewer,
  normalizePolicies,
  normalizePolicy,
  normalizeVersionString,
  shouldClearSkipOnInstalled,
  shouldClearSkipOnTarget,
} from '../lib/test/shared/policy.js'

test('compareSemver 与 isVersionNewer：正确比较主次修订号、v/V 前缀与预发布标签', () => {
  assert.equal(compareSemver('2.1.1', '2.1.0'), 1)
  assert.equal(compareSemver('2.1.0', '2.1.0'), 0)
  assert.equal(compareSemver('2.0.9', '2.1.0'), -1)
  assert.equal(compareSemver('v2.1.1', '2.1.0'), 1)
  assert.equal(compareSemver('V2.1.1', '2.1.0'), 1)
  assert.equal(compareSemver('2.1.0', '2.1.0-rc.1'), 1)
  assert.equal(compareSemver('2.1.0-beta.2', '2.1.0-beta.1'), 1)
  assert.equal(compareSemver('2.1.0+build.1', '2.1.0+build.2'), 0)
  assert.equal(compareSemver('not-a-ver', '2.1.0'), null)

  assert.equal(isVersionNewer('2.1.1', '2.1.0'), true)
  assert.equal(isVersionNewer('2.1.0', '2.1.0'), false)
  assert.equal(isVersionNewer('2.0.9', '2.1.0'), false)
  assert.equal(isVersionNewer('invalid', '2.1.0'), false)
})

test('normalizeVersionString、normalizePolicy 与 normalizePolicies：清理空项、非法字段、空白与前导 v/V', () => {
  assert.equal(normalizeVersionString('v1.2.0'), '1.2.0')
  assert.equal(normalizeVersionString(' V1.2.0 '), '1.2.0')
  assert.equal(normalizeVersionString('vv1.2.0'), '1.2.0')
  assert.equal(normalizeVersionString('v'), '')
  assert.equal(normalizeVersionString(null), '')

  assert.equal(normalizePolicy(null), null)
  assert.equal(normalizePolicy({}), null)
  assert.equal(normalizePolicy({ manualOnly: false, skipVersion: '   ' }), null)
  assert.equal(normalizePolicy({ skipVersion: ' v ' }), null)
  assert.deepEqual(normalizePolicy({ manualOnly: true, skipVersion: ' 2.1.0 ', extra: 123 }), {
    manualOnly: true,
    skipVersion: '2.1.0',
  })
  assert.deepEqual(normalizePolicy({ skipVersion: 'v1.2.0' }), {
    skipVersion: '1.2.0',
  })
  assert.deepEqual(normalizePolicy({ skipVersion: ' V1.2.0 ' }), {
    skipVersion: '1.2.0',
  })
  assert.deepEqual(normalizePolicy({ manualOnly: 'yes', skipVersion: '2.1.0' }), {
    skipVersion: '2.1.0',
  })

  assert.deepEqual(normalizePolicies(null), {})
  assert.deepEqual(normalizePolicies([]), {})
  assert.deepEqual(
    normalizePolicies({
      '': { manualOnly: true },
      'pkg-a': { manualOnly: true },
      'pkg-b': { manualOnly: false, skipVersion: '' },
      'pkg-c': { skipVersion: ' v1.2.3 ' },
    }),
    {
      'pkg-a': { manualOnly: true },
      'pkg-c': { skipVersion: '1.2.3' },
    },
  )
})

test('applyPolicyPatch：增量更新、剥离 skipVersion 前导 v/V、清除单字段与 reset 清空', () => {
  const p1 = applyPolicyPatch(undefined, { manualOnly: true })
  assert.deepEqual(p1, { manualOnly: true })

  const p2 = applyPolicyPatch(p1 ?? undefined, { skipVersion: 'v2.1.0' })
  assert.deepEqual(p2, { manualOnly: true, skipVersion: '2.1.0' })

  const p2Upper = applyPolicyPatch(undefined, { skipVersion: ' V3.0.1 ' })
  assert.deepEqual(p2Upper, { skipVersion: '3.0.1' })

  const p3 = applyPolicyPatch(p2 ?? undefined, { skipVersion: null })
  assert.deepEqual(p3, { manualOnly: true })

  const p4 = applyPolicyPatch(p3 ?? undefined, { manualOnly: false })
  assert.equal(p4, null)

  const p5 = applyPolicyPatch(p2 ?? undefined, { reset: true })
  assert.equal(p5, null)
})

test('hasRestrictedPolicy、isPolicyBlocked 与 skipVersion 失效判定（兼容 v/V 前缀）', () => {
  assert.equal(hasRestrictedPolicy(undefined), false)
  assert.equal(hasRestrictedPolicy({}), false)
  assert.equal(hasRestrictedPolicy({ manualOnly: true }), true)
  assert.equal(hasRestrictedPolicy({ skipVersion: '2.1.0' }), true)

  assert.equal(isPolicyBlocked(undefined, '2.1.0'), false)
  assert.equal(isPolicyBlocked({ manualOnly: true }, '2.1.0'), true)
  assert.equal(isPolicyBlocked({ manualOnly: true }, null), true)
  assert.equal(isPolicyBlocked({ skipVersion: '2.1.0' }, '2.1.0'), true)
  assert.equal(isPolicyBlocked({ skipVersion: '2.1.0' }, 'v2.1.0'), true)
  assert.equal(isPolicyBlocked({ skipVersion: '2.1.0' }, 'V2.1.0'), true)
  assert.equal(isPolicyBlocked({ skipVersion: 'v2.1.0' }, '2.1.0'), true)
  assert.equal(isPolicyBlocked({ skipVersion: '2.1.0' }, '2.1.1'), false)
  assert.equal(isPolicyBlocked({ skipVersion: '2.1.0' }, null), false)

  assert.equal(shouldClearSkipOnTarget({ skipVersion: '2.1.0' }, '2.1.1'), true)
  assert.equal(shouldClearSkipOnTarget({ skipVersion: 'v2.1.0' }, 'V2.1.1'), true)
  assert.equal(shouldClearSkipOnTarget({ skipVersion: '2.1.0' }, '2.1.0'), false)
  assert.equal(shouldClearSkipOnTarget({ skipVersion: '2.1.0' }, '2.0.9'), false)
  assert.equal(shouldClearSkipOnTarget({ manualOnly: true }, '2.1.1'), false)

  assert.equal(shouldClearSkipOnInstalled({ skipVersion: '2.1.0' }, '2.1.0'), true)
  assert.equal(shouldClearSkipOnInstalled({ skipVersion: '2.1.0' }, 'v2.1.0'), true)
  assert.equal(shouldClearSkipOnInstalled({ skipVersion: 'v2.1.0' }, 'V2.1.0'), true)
  assert.equal(shouldClearSkipOnInstalled({ skipVersion: '2.1.0' }, '2.1.1'), true)
  assert.equal(shouldClearSkipOnInstalled({ skipVersion: '2.1.0' }, '2.0.0'), false)
  assert.equal(shouldClearSkipOnInstalled({ skipVersion: '2.1.0' }, ''), false)
})

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  createMemoryPolicyStore,
  createPolicyRepository,
} from '../lib/test/domain/policy.js'
import {
  createPolicyStore,
  POLICY_FILE,
} from '../lib/test/infra/policy-store.js'

test('PolicyRepository：load/all/get/update/reset 与批量门控 isBlockedForBatch', async () => {
  const saves = []
  const baseStore = createMemoryPolicyStore({
    'pkg-a': { manualOnly: true },
    'pkg-empty': { manualOnly: false, skipVersion: '' },
  })
  const store = {
    load: () => baseStore.load(),
    save: async (policies) => {
      saves.push(structuredClone(policies))
      await baseStore.save(policies)
    },
  }
  const repo = createPolicyRepository(store)
  const loaded = await repo.load()
  assert.deepEqual(loaded, { 'pkg-a': { manualOnly: true } })
  assert.deepEqual(repo.get('pkg-a'), { manualOnly: true })
  assert.equal(repo.get('pkg-empty'), undefined)
  assert.equal(repo.isBlockedForBatch({ name: 'pkg-a', installed: '1.0.0', target: '1.1.0' }), true)
  assert.equal(repo.isBlockedForBatch({ name: 'pkg-b', installed: '1.0.0', target: '1.1.0' }), false)

  await repo.update('pkg-b', { skipVersion: 'v2.1.0' })
  assert.deepEqual(repo.get('pkg-b'), { skipVersion: '2.1.0' })
  assert.equal(repo.isBlockedForBatch({ name: 'pkg-b', installed: '2.0.0', target: '2.1.0' }), true)
  assert.equal(repo.isBlockedForBatch({ name: 'pkg-b', installed: '2.0.0', target: 'v2.1.0' }), true)
  assert.equal(repo.isBlockedForBatch({ name: 'pkg-b', installed: '2.0.0', target: '2.1.1' }), false)
  assert.equal(saves.length, 1)

  // all() 返回隔离快照，外部修改不影响仓库内部状态
  const snapshot = repo.all()
  snapshot['pkg-a'].manualOnly = false
  assert.equal(repo.get('pkg-a')?.manualOnly, true)

  await repo.reset('pkg-a')
  assert.equal(repo.get('pkg-a'), undefined)
  assert.deepEqual(repo.all(), { 'pkg-b': { skipVersion: '2.1.0' } })
  assert.equal(saves.length, 2)
})

test('PolicyRepository.reconcileSnapshot：检测到更高版本时自动清除 skipVersion 并落盘，同时保留 manualOnly', async () => {
  let saveCount = 0
  const baseStore = createMemoryPolicyStore({
    'pkg-skip': { skipVersion: '2.1.0' },
    'pkg-both': { manualOnly: true, skipVersion: '1.0.0' },
    'pkg-same': { skipVersion: '3.0.0' },
  })
  const repo = createPolicyRepository({
    load: () => baseStore.load(),
    save: async (p) => { saveCount += 1; await baseStore.save(p) },
  })
  await repo.load()

  const changed = await repo.reconcileSnapshot([
    { name: 'pkg-skip', target: '2.1.1' },
    { name: 'pkg-both', target: '1.0.1' },
    { name: 'pkg-same', target: '3.0.0' },
  ])
  assert.equal(changed, true)
  assert.equal(saveCount, 1)
  assert.equal(repo.get('pkg-skip'), undefined)
  assert.deepEqual(repo.get('pkg-both'), { manualOnly: true })
  assert.deepEqual(repo.get('pkg-same'), { skipVersion: '3.0.0' })

  // 再次以同一快照对账不再重复落盘
  const changedAgain = await repo.reconcileSnapshot([
    { name: 'pkg-same', target: '3.0.0' },
  ])
  assert.equal(changedAgain, false)
  assert.equal(saveCount, 1)
})

test('PolicyRepository.onUpdateSucceeded：手动安装命中或高于 skipVersion 后自动清除并保留 manualOnly', async () => {
  let saveCount = 0
  const baseStore = createMemoryPolicyStore({
    'pkg-a': { skipVersion: '2.1.0' },
    'pkg-b': { manualOnly: true, skipVersion: '1.5.0' },
  })
  const repo = createPolicyRepository({
    load: () => baseStore.load(),
    save: async (p) => { saveCount += 1; await baseStore.save(p) },
  })
  await repo.load()

  assert.equal(await repo.onUpdateSucceeded('pkg-a', '2.0.9'), false)
  assert.equal(saveCount, 0)

  assert.equal(await repo.onUpdateSucceeded('pkg-a', '2.1.0'), true)
  assert.equal(repo.get('pkg-a'), undefined)
  assert.equal(saveCount, 1)

  assert.equal(await repo.onUpdateSucceeded('pkg-b', '1.6.0'), true)
  assert.deepEqual(repo.get('pkg-b'), { manualOnly: true })
  assert.equal(saveCount, 2)
})

test('createPolicyStore：读写 policies.json，并对缺失/损坏/非法字段安全兜底', async () => {
  assert.equal(POLICY_FILE, 'policies.json')
  const dir = mkdtempSync(join(tmpdir(), 'dsh-policy-store-'))
  const prevDir = process.env.DSH_PLUGIN_DATA_DIR
  process.env.DSH_PLUGIN_DATA_DIR = dir
  try {
    const store = createPolicyStore()
    // 缺失文件 -> 空映射
    assert.deepEqual(await store.load(), {})

    // 损坏 JSON -> 空映射
    writeFileSync(join(dir, POLICY_FILE), '{broken-json', 'utf8')
    assert.deepEqual(await store.load(), {})

    // 非对象 / 非法字段 -> 仅保留合法策略项
    writeFileSync(
      join(dir, POLICY_FILE),
      JSON.stringify({
        'pkg-a': { manualOnly: true, skipVersion: ' v2.1.0 ', foo: 'bar' },
        'pkg-bad': { manualOnly: 'nope', skipVersion: '' },
      }),
      'utf8',
    )
    assert.deepEqual(await store.load(), {
      'pkg-a': { manualOnly: true, skipVersion: '2.1.0' },
    })

    // 原子落盘与读回
    await store.save({ 'pkg-x': { manualOnly: true } })
    assert.deepEqual(await store.load(), { 'pkg-x': { manualOnly: true } })
  } finally {
    if (prevDir === undefined) delete process.env.DSH_PLUGIN_DATA_DIR
    else process.env.DSH_PLUGIN_DATA_DIR = prevDir
    rmSync(dir, { recursive: true, force: true })
  }
})

test('stabilityDismissedAt：归一化、补丁更新/清除、hasAnyPolicy 与 hasRestrictedPolicy 边界及拦截无关性', () => {
  const iso = '2026-12-01T08:30:00.000Z'

  // 合法时间戳保留，非法值忽略
  assert.deepEqual(normalizePolicy({ stabilityDismissedAt: ` ${iso} ` }), {
    stabilityDismissedAt: iso,
  })
  assert.equal(normalizePolicy({ stabilityDismissedAt: 'not-a-date' }), null)
  assert.equal(normalizePolicy({ stabilityDismissedAt: '12345' }), null)
  assert.equal(normalizePolicy({ stabilityDismissedAt: '' }), null)

  // hasAnyPolicy 必须纳入，hasRestrictedPolicy 不得纳入
  assert.equal(hasAnyPolicy({ stabilityDismissedAt: iso }), true)
  assert.equal(hasRestrictedPolicy({ stabilityDismissedAt: iso }), false)

  // 不影响 isPolicyBlocked / isMajorGuardBlocked / summarizeUpdates
  const dismissedOnly = { stabilityDismissedAt: iso }
  assert.equal(isPolicyBlocked(dismissedOnly, '1.2.0'), false)
  assert.equal(isMajorGuardBlocked({ installed: '1.0.0', target: '1.2.0' }, dismissedOnly), false)
  assert.deepEqual(
    summarizeUpdates([{ name: 'pkg-a', installed: '1.0.0', target: '1.2.0' }], { 'pkg-a': dismissedOnly }),
    { total: 1, autoEligible: 1, majorPending: 0, restricted: 0 },
  )

  // applyPolicyPatch：写入、保留、null/空串清除与 reset 清空
  const p1 = applyPolicyPatch(undefined, { stabilityDismissedAt: iso })
  assert.deepEqual(p1, { stabilityDismissedAt: iso })

  const p2 = applyPolicyPatch(p1 ?? undefined, { manualOnly: true })
  assert.deepEqual(p2, { manualOnly: true, stabilityDismissedAt: iso })

  const p3 = applyPolicyPatch(p2 ?? undefined, { stabilityDismissedAt: null })
  assert.deepEqual(p3, { manualOnly: true })

  const p4 = applyPolicyPatch(p1 ?? undefined, { stabilityDismissedAt: '' })
  assert.equal(p4, null)

  const p5 = applyPolicyPatch(p2 ?? undefined, { reset: true })
  assert.equal(p5, null)
})

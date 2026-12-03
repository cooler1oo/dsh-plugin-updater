/**
 * 插件更新策略领域仓库（domain 层，零 I/O）。
 *
 * 统一维护内存策略视图与持久化存储同步，集中承接：
 * - 单插件策略读写、补丁更新、大版本放行与重置（自动清理空项）；
 * - 快照对账（出现高于 skipVersion 的新版本或已装主版本达到 approvedMajorVersion 时自动清理并落盘）；
 * - 更新成功收口（装上目标版本后清理失效的 skipVersion 与 approvedMajorVersion 并落盘）；
 * - 批量/自动更新门控判定（策略受限项与未放行大版本统一拦截）。
 */
import type { PluginPolicies, PluginPolicy, PolicyPatch } from '../shared/policy.ts'
import {
  applyPolicyPatch,
  isMajorGuardBlocked,
  isPolicyBlocked,
  normalizePolicies,
  shouldClearApprovedMajor,
  shouldClearSkipOnInstalled,
  shouldClearSkipOnTarget,
} from '../shared/policy.ts'
import type { UpdateItem } from '../shared/types.ts'

export type { PluginPolicies, PluginPolicy, PolicyPatch }

/** 用于大版本/批量门控判定的最小更新项投影。 */
export type PolicyCheckItem = Pick<UpdateItem, 'name' | 'installed' | 'target'>

/** 插件策略持久化端口；生产用磁盘实现，单测用内存实现。 */
export interface PolicyStore {
  load(): Promise<PluginPolicies>
  save(policies: PluginPolicies): Promise<void>
}

/** 插件策略深仓库接口。 */
export interface PolicyRepository {
  /** 从底层存储加载并归一化策略，同时同步内存缓存。 */
  load(): Promise<PluginPolicies>
  /** 返回当前全部持久化插件策略的隔离拷贝。 */
  all(): PluginPolicies
  /** 读取单个插件的当前策略（隔离拷贝）；无持久化字段时返回 undefined。 */
  get(name: string): PluginPolicy | undefined
  /** 更新单个插件策略并落盘；全部解除时自动移除该键。 */
  update(name: string, patch: PolicyPatch): Promise<PluginPolicies>
  /** 放行指定插件的跨大版本目标主版本号并落盘。 */
  approveMajor(name: string, majorVersion: number): Promise<PluginPolicies>
  /** 重置单个插件策略（恢复默认）并落盘。 */
  reset(name: string): Promise<PluginPolicies>
  /**
   * 对账最新检测快照：
   * - 目标版本严格高于 skipVersion 时自动清除 skipVersion；
   * - 已装版本主版本号 >= approvedMajorVersion 时自动清除 approvedMajorVersion；
   * 保留 manualOnly 并在有变更时落盘。
   */
  reconcileSnapshot(
    items: ReadonlyArray<Pick<UpdateItem, 'name' | 'target'> & Partial<Pick<UpdateItem, 'installed'>>>,
  ): Promise<boolean>
  /**
   * 某插件更新成功后收口：
   * - 已装版本命中或高于 skipVersion 时清除 skipVersion；
   * - 已装主版本 >= approvedMajorVersion 时清除 approvedMajorVersion；
   * 保留 manualOnly 并在有变更时落盘。
   */
  onUpdateSucceeded(name: string, installedVersion?: string | null): Promise<boolean>
  /** 判定更新项是否被大版本护栏拦截（跨主版本且目标主版本尚未放行）。 */
  isMajorBlocked(item: PolicyCheckItem): boolean
  /** 判定更新项在后台自动巡查或手动「全部更新」时是否应跳过。 */
  isBlockedForBatch(item: PolicyCheckItem): boolean
}

function clonePolicies(source: PluginPolicies): PluginPolicies {
  const out: PluginPolicies = {}
  for (const [name, policy] of Object.entries(source)) {
    out[name] = { ...policy }
  }
  return out
}

/** 内存存储实现：供单元测试或无磁盘环境使用。 */
export function createMemoryPolicyStore(initial: PluginPolicies = {}): PolicyStore {
  let stored = normalizePolicies(initial)
  return {
    async load(): Promise<PluginPolicies> {
      return clonePolicies(stored)
    },
    async save(policies: PluginPolicies): Promise<void> {
      stored = normalizePolicies(policies)
    },
  }
}

/** 构造插件策略深仓库，保证内存状态与持久化存储一致。 */
export function createPolicyRepository(store: PolicyStore): PolicyRepository {
  let cache: PluginPolicies = {}

  const persist = async (): Promise<void> => {
    await store.save(clonePolicies(cache))
  }

  const applyPatchToCache = (key: string, patch: PolicyPatch): void => {
    const next = applyPolicyPatch(cache[key], patch)
    if (next === null) delete cache[key]
    else cache[key] = next
  }

  return {
    async load(): Promise<PluginPolicies> {
      cache = normalizePolicies(await store.load())
      return clonePolicies(cache)
    },
    all(): PluginPolicies {
      return clonePolicies(cache)
    },
    get(name: string): PluginPolicy | undefined {
      const policy = cache[name]
      return policy === undefined ? undefined : { ...policy }
    },
    async update(name: string, patch: PolicyPatch): Promise<PluginPolicies> {
      const key = name.trim()
      if (key === '') return clonePolicies(cache)
      applyPatchToCache(key, patch)
      await persist()
      return clonePolicies(cache)
    },
    async approveMajor(name: string, majorVersion: number): Promise<PluginPolicies> {
      const key = name.trim()
      if (key === '' || !Number.isInteger(majorVersion) || majorVersion <= 0) {
        return clonePolicies(cache)
      }
      applyPatchToCache(key, { approvedMajorVersion: majorVersion })
      await persist()
      return clonePolicies(cache)
    },
    async reset(name: string): Promise<PluginPolicies> {
      const key = name.trim()
      if (key === '' || !(key in cache)) return clonePolicies(cache)
      delete cache[key]
      await persist()
      return clonePolicies(cache)
    },
    async reconcileSnapshot(
      items: ReadonlyArray<Pick<UpdateItem, 'name' | 'target'> & Partial<Pick<UpdateItem, 'installed'>>>,
    ): Promise<boolean> {
      let changed = false
      for (const item of items) {
        const current = cache[item.name]
        if (current === undefined) continue
        const patch: PolicyPatch = {}
        let itemChanged = false
        if (shouldClearSkipOnTarget(current, item.target)) {
          patch.skipVersion = null
          itemChanged = true
        }
        if (shouldClearApprovedMajor(current, item.installed)) {
          patch.approvedMajorVersion = null
          itemChanged = true
        }
        if (!itemChanged) continue
        applyPatchToCache(item.name, patch)
        changed = true
      }
      if (changed) await persist()
      return changed
    },
    async onUpdateSucceeded(name: string, installedVersion?: string | null): Promise<boolean> {
      const current = cache[name]
      if (current === undefined) return false
      const patch: PolicyPatch = {}
      let changed = false
      if (shouldClearSkipOnInstalled(current, installedVersion)) {
        patch.skipVersion = null
        changed = true
      }
      if (shouldClearApprovedMajor(current, installedVersion)) {
        patch.approvedMajorVersion = null
        changed = true
      }
      if (!changed) return false
      applyPatchToCache(name, patch)
      await persist()
      return true
    },
    isMajorBlocked(item: PolicyCheckItem): boolean {
      return isMajorGuardBlocked(item, cache[item.name])
    },
    isBlockedForBatch(item: PolicyCheckItem): boolean {
      const policy = cache[item.name]
      return isPolicyBlocked(policy, item.target) || isMajorGuardBlocked(item, policy)
    },
  }
}

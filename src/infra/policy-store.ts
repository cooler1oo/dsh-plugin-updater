/**
 * 插件更新策略磁盘存储（infra 层）：独立读写 policies.json，不改动 config.json。
 */
import { join } from 'node:path'
import type { PluginPolicies } from '../shared/policy.ts'
import { normalizePolicies } from '../shared/policy.ts'
import type { PolicyStore } from '../domain/policy.ts'
import { ensureDataDir, readJson, writeJsonAtomic } from './storage.ts'

/** 插件策略文件名。 */
export const POLICY_FILE = 'policies.json'

/** 磁盘实现：插件更新策略，对缺失/损坏/非法字段安全兜底为空映射。 */
export function createPolicyStore(filename = POLICY_FILE): PolicyStore {
  const path = (): string => join(ensureDataDir(), filename)
  return {
    async load(): Promise<PluginPolicies> {
      return normalizePolicies(readJson(path()))
    },
    async save(policies: PluginPolicies): Promise<void> {
      writeJsonAtomic(path(), normalizePolicies(policies))
    },
  }
}

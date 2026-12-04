/**
 * 临时勿扰独立磁盘存储（infra 层）：原子读写 snooze-state.json，不污染 config.json / policies.json。
 */
import { join } from 'node:path'
import { normalizeSnoozeState } from '../shared/snooze.ts'
import type { SnoozeState, SnoozeStore } from '../domain/snooze.ts'
import { ensureDataDir, readJson, writeJsonAtomic } from './storage.ts'

/** 独立勿扰状态文件名。 */
export const SNOOZE_FILE = 'snooze-state.json'

/** 磁盘实现：缺失或损坏时安全回退为未勿扰。 */
export function createSnoozeStore(filename = SNOOZE_FILE): SnoozeStore {
  const path = (): string => join(ensureDataDir(), filename)
  return {
    async load(): Promise<SnoozeState> {
      return normalizeSnoozeState(readJson(path()))
    },
    async save(state: SnoozeState): Promise<void> {
      writeJsonAtomic(path(), normalizeSnoozeState(state))
    },
  }
}

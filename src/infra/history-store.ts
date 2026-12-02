/**
 * 更新历史磁盘存储（infra 层）：读写 history.json 并向后兼容补算缺失的 status。
 */
import { join } from 'node:path'
import type { HistoryEntry, HistoryStore } from '../domain/history.ts'
import { statusOf } from '../domain/history.ts'
import { ensureDataDir, readJson, writeJsonAtomic } from './storage.ts'

/** 更新历史文件名。 */
export const HISTORY_FILE = 'history.json'

/** 磁盘实现：更新历史。 */
export function createHistoryStore(filename = HISTORY_FILE): HistoryStore {
  const path = (): string => join(ensureDataDir(), filename)
  return {
    async load(): Promise<HistoryEntry[]> {
      const parsed = readJson(path())
      if (!Array.isArray(parsed)) return []
      return parsed.map((raw) => {
        const entry = raw as HistoryEntry
        // 旧版本历史没有 status：留空会被当成永久失败，按同一套分类补算。
        const status = (raw as { status?: HistoryEntry['status'] }).status
        return status === undefined ? { ...entry, status: statusOf(entry) } : entry
      })
    },
    async save(entries: HistoryEntry[]): Promise<void> {
      writeJsonAtomic(path(), entries)
    },
  }
}

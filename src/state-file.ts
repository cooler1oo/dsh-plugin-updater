/**
 * 状态机与历史记录的磁盘存储。
 *
 * 数据放在插件数据目录，不放进 Git 仓库：这些是运行期产物，不是源码。
 */
import { readFileSync, writeFileSync, mkdirSync, existsSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import type { MachineState, StateStore } from './restart-machine.ts'
import type { HistoryEntry, HistoryStore } from './history.ts'

/** 解析数据目录；优先用 DSH 数据目录下的插件子目录。 */
export function dataDir(): string {
  const base = process.env.DSH_PLUGIN_DATA_DIR
  if (typeof base === 'string' && base !== '') return base
  const home = process.env.DSH_HOME
  if (typeof home === 'string' && home !== '') return join(home, 'plugin-data', 'dsh-plugin-updater')
  return join(homedir(), '.dsh', 'plugin-data', 'dsh-plugin-updater')
}

/** 确保目录存在。 */
function ensureDir(): string {
  const dir = dataDir()
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
  return dir
}

/** 磁盘实现：状态机状态。 */
export function createStateStore(filename = 'restart-state.json'): StateStore {
  const path = (): string => join(ensureDir(), filename)
  return {
    async load(): Promise<MachineState | null> {
      try {
        const raw = readFileSync(path(), 'utf8')
        return JSON.parse(raw) as MachineState
      } catch {
        return null
      }
    },
    async save(state: MachineState): Promise<void> {
      writeFileSync(path(), JSON.stringify(state, null, 2) + '\n', 'utf8')
    },
    async clear(): Promise<void> {
      try { rmSync(path()) } catch { /* 不存在就当作已清空 */ }
    },
  }
}

/** 磁盘实现：更新历史。 */
export function createHistoryStore(filename = 'history.json'): HistoryStore {
  const path = (): string => join(ensureDir(), filename)
  return {
    async load(): Promise<HistoryEntry[]> {
      try {
        const raw = readFileSync(path(), 'utf8')
        const parsed = JSON.parse(raw) as unknown
        return Array.isArray(parsed) ? parsed as HistoryEntry[] : []
      } catch {
        return []
      }
    },
    async save(entries: HistoryEntry[]): Promise<void> {
      writeFileSync(path(), JSON.stringify(entries, null, 2) + '\n', 'utf8')
    },
  }
}

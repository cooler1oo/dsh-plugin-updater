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

/** 一个已排进市场队列、还没落地的更新操作。 */
export interface PendingUpdate {
  /** 插件名。 */
  name: string
  /** 市场操作 id。 */
  operationId: string
  /** 排队前的已装版本，收尾时写进历史。 */
  from: string
  /** 目标版本，收尾时写进历史。 */
  to: string
  /** 给人看的排队说明。 */
  note: string
  /** 登记时间（ISO 字符串）。 */
  since: string
}

/** 排队文件的路径。 */
function pendingPath(): string {
  return join(ensureDir(), 'pending-update.json')
}

/** 读取当前排队中的更新；没有或损坏时返回 null。 */
export function readPending(): PendingUpdate | null {
  try {
    const parsed = JSON.parse(readFileSync(pendingPath(), 'utf8')) as unknown
    if (parsed === null || typeof parsed !== 'object') return null
    const p = parsed as Partial<PendingUpdate>
    if (typeof p.name !== 'string' || typeof p.operationId !== 'string') return null
    return {
      name: p.name, operationId: p.operationId,
      from: typeof p.from === 'string' ? p.from : '',
      to: typeof p.to === 'string' ? p.to : '',
      note: typeof p.note === 'string' ? p.note : '',
      since: typeof p.since === 'string' ? p.since : '',
    }
  } catch {
    return null
  }
}

/** 登记一个排队中的更新。 */
export function writePending(pending: PendingUpdate): void {
  try {
    writeFileSync(pendingPath(), JSON.stringify(pending, null, 2) + '\n', 'utf8')
  } catch {
    // 落盘失败不影响本次运行，只是重启后看不到"排队中"。
  }
}

/** 清除排队登记。 */
export function clearPendingUpdate(): void {
  try { rmSync(pendingPath()) } catch { /* 不存在就当作已清空 */ }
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

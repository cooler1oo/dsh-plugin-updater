/**
 * 状态机与历史记录的磁盘存储。
 *
 * 数据放在插件数据目录，不放进 Git 仓库：这些是运行期产物，不是源码。
 */
import { readFileSync, writeFileSync, mkdirSync, existsSync, rmSync, renameSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import type { DeferredState, DeferredStore, Phase } from './deferred.ts'
import { register } from './deferred.ts'
import type { HistoryEntry, HistoryStore } from './history.ts'
import { statusOf } from './updater.ts'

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

/** 排队待办的文件名。 */
export const PENDING_FILE = 'pending-update.json'

/** 重启待办的文件名。 */
export const RESTART_FILE = 'restart-state.json'

/** 合法的阶段集合；磁盘上的阶段不在这里就当作没有待办。 */
const PHASES: readonly Phase[] = ['idle', 'pending', 'stopping', 'relaunching', 'updating', 'reenabling', 'converged', 'failed']

/** 取非空字符串，其它一律 undefined。 */
function text(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined
}

/**
 * 把磁盘上的 JSON 解析成统一待办。
 *
 * 兼容只存在读取侧：旧排队文件（name/to/operationId 那套字段）在这里映射成统一
 * 形状，写回自然是新形状。缺字段、阶段非法、两套字段都对不上时返回 null。
 * @param raw - JSON.parse 的结果。
 * @returns 统一待办；不可用时 null。
 */
function decode(raw: unknown): DeferredState | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null
  const parsed = raw as Record<string, unknown>
  const name = text(parsed.name)
  const to = text(parsed.to)
  // 旧排队文件：没有统一形状的 packageName，只有 name/to 这一套。
  if (parsed.packageName === undefined && name !== undefined && to !== undefined) {
    const operationId = text(parsed.operationId)
    const from = text(parsed.from)
    return {
      ...register({ name, target: to, source: 'drain', since: text(parsed.since), note: text(parsed.note) }),
      ...(operationId === undefined ? {} : { operationId }),
      ...(from === undefined ? {} : { from }),
    }
  }
  const phase = parsed.phase as Phase
  if (!PHASES.includes(phase)) return null
  const packageName = text(parsed.packageName)
  const target = text(parsed.target)
  if (packageName === undefined || target === undefined) return null
  if (parsed.source !== 'drain' && parsed.source !== 'restart') return null
  const note = text(parsed.note)
  const bootBefore = text(parsed.bootBefore)
  const operationId = text(parsed.operationId)
  const from = text(parsed.from)
  const rawFailure = parsed.failure as { code?: unknown; message?: unknown } | undefined
  const failure = typeof rawFailure?.code === 'string' && typeof rawFailure.message === 'string'
    ? { code: rawFailure.code, message: rawFailure.message }
    : undefined
  return {
    phase,
    packageName,
    target,
    source: parsed.source,
    since: typeof parsed.since === 'string' ? parsed.since : '',
    attempts: typeof parsed.attempts === 'number' && Number.isFinite(parsed.attempts) ? parsed.attempts : 0,
    updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : '',
    ...(note === undefined ? {} : { note }),
    ...(bootBefore === undefined ? {} : { bootBefore }),
    ...(failure === undefined ? {} : { failure }),
    ...(operationId === undefined ? {} : { operationId }),
    ...(from === undefined ? {} : { from }),
  }
}

/**
 * 一份待办的磁盘存储：两个待办文件各建一个实例，读写与损坏处理只有一套。
 * @param filename - PENDING_FILE 或 RESTART_FILE。
 * @returns 只有加载、保存、清空三个动作的存储。
 */
export function createDeferredStore(filename: string): DeferredStore {
  const path = (): string => join(ensureDir(), filename)
  return {
    async load(): Promise<DeferredState | null> {
      try {
        return decode(JSON.parse(readFileSync(path(), 'utf8')))
      } catch {
        return null
      }
    },
    async save(state: DeferredState): Promise<void> {
      // 这份状态会在进程被杀时被读：先写临时文件再改名，避免读到半截 JSON。
      const tmp = path() + '.tmp'
      writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n', 'utf8')
      renameSync(tmp, path())
    },
    async clear(): Promise<void> {
      try { rmSync(path()) } catch { /* 不存在就当作已清空 */ }
    },
  }
}

/** 对外状态接口的排队投影：字段名沿用旧契约，前端不用改。 */
export function pendingView(state: DeferredState | null): { name: string; operationId: string; note: string; since: string } | null {
  return state === null ? null : {
    name: state.packageName, operationId: state.operationId ?? '', note: state.note ?? '', since: state.since,
  }
}

/** 对外状态接口的重启投影：只有 pending 阶段对外可见。 */
export function restartView(state: DeferredState | null): { name: string; target: string; attempts: number } | null {
  if (state === null || state.phase !== 'pending') return null
  return { name: state.packageName, target: state.target, attempts: state.attempts }
}

/** 磁盘实现：更新历史。 */
export function createHistoryStore(filename = 'history.json'): HistoryStore {
  const path = (): string => join(ensureDir(), filename)
  return {
    async load(): Promise<HistoryEntry[]> {
      try {
        const raw = readFileSync(path(), 'utf8')
        const parsed = JSON.parse(raw) as unknown
        if (!Array.isArray(parsed)) return []
        return parsed.map((raw) => {
          const entry = raw as HistoryEntry
          // 旧版本历史没有 status：留空会被当成永久失败，按同一套分类补算。
          const status = (raw as { status?: HistoryEntry['status'] }).status
          return status === undefined ? { ...entry, status: statusOf(entry) } : entry
        })
      } catch {
        return []
      }
    },
    async save(entries: HistoryEntry[]): Promise<void> {
      writeFileSync(path(), JSON.stringify(entries, null, 2) + '\n', 'utf8')
    },
  }
}

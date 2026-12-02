/**
 * 状态机与历史记录的磁盘存储。
 *
 * 数据放在插件数据目录，不放进 Git 仓库：这些是运行期产物，不是源码。
 */
import { readFileSync, writeFileSync, mkdirSync, existsSync, rmSync, renameSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import type { DeferredSource, DeferredState, DeferredStore, Phase, RestartItem, RestartMode } from './deferred.ts'
import { register, restartItemsOf, restartModeOf, TRANSITIONS } from './deferred.ts'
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

/** 取非空字符串，其它一律 undefined。 */
function text(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined
}

/** 解析可选的批量重启清单；仅保留有效条目，空或非法时回退 undefined（兼容旧单包文件）。 */
function decodeItems(raw: unknown): RestartItem[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const items: RestartItem[] = []
  for (const entry of raw) {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) continue
    const rec = entry as Record<string, unknown>
    const packageName = text(rec.packageName)
    const target = text(rec.target)
    if (packageName !== undefined && target !== undefined) {
      items.push({ packageName, target })
    }
  }
  return items.length > 0 ? items : undefined
}

/** 解析可选的重启触发模式。 */
function decodeMode(raw: unknown): RestartMode | undefined {
  return raw === 'auto' || raw === 'manual' ? raw : undefined
}

/**
 * 把磁盘上的 JSON 解析成统一待办。
 *
 * 兼容只存在读取侧：旧排队文件（name/to/operationId 那套字段）在这里映射成统一
 * 形状，写回自然是新形状。缺字段、阶段非法、两套字段都对不上时返回 null。
 * @param raw - JSON.parse 的结果。
 * @param expected - 这份文件该装的来源；对不上就当作没有待办。
 * @returns 统一待办；不可用时 null。
 */
function decode(raw: unknown, expected: DeferredSource): DeferredState | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null
  const parsed = raw as Record<string, unknown>
  const name = text(parsed.name)
  const to = text(parsed.to)
  // 旧排队文件：没有统一形状的 packageName，只有 name/to 这一套。
  if (parsed.packageName === undefined && name !== undefined && to !== undefined) {
    const operationId = text(parsed.operationId)
    // 旧 readPending 就要求 operationId：缺了它收尾时无从查操作，当作没有待办。
    if (expected !== 'drain' || operationId === undefined) return null
    const from = text(parsed.from)
    return {
      ...register({ name, target: to, source: 'drain', since: text(parsed.since), note: text(parsed.note) }),
      operationId,
      ...(from === undefined ? {} : { from }),
    }
  }
  const phase = parsed.phase as Phase
  // 键集合就是全部合法阶段，不再手抄一份。
  if (typeof parsed.phase !== 'string' || !Object.hasOwn(TRANSITIONS, phase)) return null
  const packageName = text(parsed.packageName)
  const target = text(parsed.target)
  if (packageName === undefined || target === undefined) return null
  // 文件名就是来源：两个待办文件各收各的，串了就当作没有待办。
  if (parsed.source !== expected) return null
  // since/updatedAt 缺失时不能用空串顶替：空串会被判成"早就超时"。
  if (typeof parsed.since !== 'string' || typeof parsed.updatedAt !== 'string') return null
  const note = text(parsed.note)
  const bootBefore = text(parsed.bootBefore)
  const operationId = text(parsed.operationId)
  const from = text(parsed.from)
  const items = expected === 'restart' ? decodeItems(parsed.items) : undefined
  const mode = expected === 'restart' ? decodeMode(parsed.mode) : undefined
  const rawFailure = parsed.failure as { code?: unknown; message?: unknown } | undefined
  const failure = typeof rawFailure?.code === 'string' && typeof rawFailure.message === 'string'
    ? { code: rawFailure.code, message: rawFailure.message }
    : undefined
  return {
    phase,
    packageName,
    target,
    source: expected,
    since: parsed.since,
    attempts: typeof parsed.attempts === 'number' && Number.isFinite(parsed.attempts) ? parsed.attempts : 0,
    updatedAt: parsed.updatedAt,
    ...(items === undefined ? {} : { items }),
    ...(mode === undefined ? {} : { mode }),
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
  const expected: DeferredSource = filename === RESTART_FILE ? 'restart' : 'drain'
  return {
    async load(): Promise<DeferredState | null> {
      try {
        return decode(JSON.parse(readFileSync(path(), 'utf8')), expected)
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

/** 对外状态接口的重启视图：如实透出等待、重启中与失败原因。 */
export interface RestartView {
  name: string
  target: string
  attempts: number
  phase: 'pending' | 'relaunching' | 'failed'
  mode: RestartMode
  items: RestartItem[]
  failureMessage?: string
}

/** 对外状态接口的重启投影：如实反映 pending / relaunching / failed，不再吞掉失败态。 */
export function restartView(state: DeferredState | null): RestartView | null {
  if (state === null || state.phase === 'converged' || state.phase === 'idle') return null
  const phase: RestartView['phase'] = state.phase === 'pending'
    ? 'pending'
    : state.phase === 'failed'
      ? 'failed'
      : 'relaunching'
  const view: RestartView = {
    name: state.packageName,
    target: state.target,
    attempts: state.attempts,
    phase,
    mode: restartModeOf(state),
    items: restartItemsOf(state),
  }
  if (phase === 'failed') {
    view.failureMessage = state.failure?.message ?? '重启或收尾失败'
  }
  return view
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

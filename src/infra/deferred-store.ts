/**
 * 延迟更新待办磁盘存储（infra 层）：读写 pending-update.json / restart-state.json，
 * 并在读取侧向后兼容旧版排队格式（name/to/operationId）。
 */
import { join } from 'node:path'
import type {
  DeferredSource,
  DeferredState,
  DeferredStore,
  Phase,
  RestartItem,
  RestartMode,
} from '../domain/deferred.ts'
import { register, TRANSITIONS } from '../domain/deferred.ts'
import { ensureDataDir, readJson, removeFile, writeJsonAtomic } from './storage.ts'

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
  const path = (): string => join(ensureDataDir(), filename)
  const expected: DeferredSource = filename === RESTART_FILE ? 'restart' : 'drain'
  return {
    async load(): Promise<DeferredState | null> {
      return decode(readJson(path()), expected)
    },
    async save(state: DeferredState): Promise<void> {
      // 这份状态会在进程被杀时被读：先写临时文件再改名，避免读到半截 JSON。
      writeJsonAtomic(path(), state)
    },
    async clear(): Promise<void> {
      removeFile(path())
    },
  }
}

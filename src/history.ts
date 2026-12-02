/**
 * 更新记录模块：类型、保留期清理、重启改口与有状态仓库。
 *
 * 所有更新记录的读写、200 条上限、保留期清理、重启后「已生效」改口与
 * 回退打标都收拢在 HistoryRepository 内，保证内存与磁盘永远是同一份事实。
 */
import type { UpdateOutcome, UpdateStatus } from './updater.ts'

/** 历史记录的执行方式。 */
export type Trigger = 'auto' | 'manual' | 'restart-resume'

/** 一条历史记录。 */
export interface HistoryEntry extends UpdateOutcome {
  /** 谁触发的：自动、手动，或重启后补做。 */
  trigger: Trigger
  /** 是否走了重启链路。 */
  restarted?: boolean
  /** 结局分类；写历史前一定填好。 */
  status: UpdateStatus
  /** 该成功记录被回退的时间（ISO 字符串）；未回退或旧数据没有此字段。 */
  rolledBackAt?: string
  /** 回退到了哪个版本。 */
  rolledBackTo?: string
}

/** 注入点：把历史存储换掉，测试用内存实现或临时目录磁盘实现。 */
export interface HistoryStore {
  load(): Promise<HistoryEntry[]>
  save(entries: HistoryEntry[]): Promise<void>
}

/** 一天有多少毫秒。 */
const DAY_MS = 24 * 60 * 60 * 1000

/**
 * 删除 finishedAt 早于 now - days 天的记录，保持原有顺序。
 * 时间无法解析的记录按删除处理：连时间都判断不了，就不能保证它没有超期。
 */
export function pruneHistory<T extends { finishedAt: string }>(entries: T[], now: Date, days: number): T[] {
  const cutoff = now.getTime() - days * DAY_MS
  return entries.filter(entry => {
    const at = Date.parse(entry.finishedAt)
    return Number.isFinite(at) && at >= cutoff
  })
}

/** 追加一条记录并保留最近 N 条。 */
export async function appendEntry(store: HistoryStore, entry: HistoryEntry, limit = 200): Promise<HistoryEntry[]> {
  const entries = await store.load()
  const next = [entry, ...entries].slice(0, limit)
  await store.save(next)
  return next
}

/** 直装类成功写在备注里的固定说法；重启后要改口成"已生效"。 */
export const RESTART_NOTE = '重启 DSH 后生效'

/**
 * 把重启前写下的「重启 DSH 后生效」改成「已生效」。
 *
 * 记录的完成时间早于本次进程启动，就说明中间真的重启过、新版本已被加载。
 * 由 HistoryRepository.markEffective 统一落盘，保证内存与磁盘一致。
 */
export function markEffective(entries: HistoryEntry[], bootStartedAt?: string): HistoryEntry[] {
  if (bootStartedAt === undefined || bootStartedAt === '') return entries
  const started = Date.parse(bootStartedAt)
  if (!Number.isFinite(started)) return entries
  return entries.map(entry => {
    if (typeof entry.note !== 'string' || !entry.note.includes(RESTART_NOTE)) return entry
    const finished = Date.parse(entry.finishedAt)
    if (!Number.isFinite(finished) || finished >= started) return entry
    return { ...entry, note: entry.note.replace(RESTART_NOTE, '已生效'), needsRestart: false }
  })
}

/** 同一插件同一目标版本最近一次尝试的时间（毫秒）；从没试过返回 null。 */
export function lastAttemptAt(entries: HistoryEntry[], name: string, target: string): number | null {
  let latest: number | null = null
  for (const entry of entries) {
    if (entry.name !== name || entry.to !== target) continue
    const at = Date.parse(entry.finishedAt)
    if (Number.isFinite(at) && (latest === null || at > latest)) latest = at
  }
  return latest
}

/**
 * 找出「已经装好、但本进程启动后才记下、还没重启生效」的记录，供重启链路认领。
 */
export function claimRestartPending(entries: HistoryEntry[], bootStartedAt: string): { name: string; target: string } | null {
  const started = Date.parse(bootStartedAt)
  if (!Number.isFinite(started)) return null
  let best: { name: string; target: string; at: number } | null = null
  for (const entry of entries) {
    if (entry.result !== 'succeeded' || entry.needsRestart === false || entry.rolledBackAt !== undefined) continue
    if (typeof entry.note !== 'string' || !entry.note.includes(RESTART_NOTE)) continue
    if (typeof entry.to !== 'string' || entry.to === '') continue
    const finished = Date.parse(entry.finishedAt)
    // 早于本次启动的记录说明已经重启过，只需要改口，不需要再重启一次。
    if (!Number.isFinite(finished) || finished < started) continue
    if (best === null || finished > best.at) best = { name: entry.name, target: entry.to, at: finished }
  }
  return best === null ? null : { name: best.name, target: best.target }
}

/** 内存实现，供测试与降级使用。 */
export function createMemoryStore(initial: HistoryEntry[] = []): HistoryStore {
  let entries = initial
  return {
    load: async () => entries,
    save: async (next) => { entries = next },
  }
}

/** 有状态的更新记录仓库：统一管理内存快照、落盘、保留期清理与重启改口。 */
export interface HistoryRepository {
  /** 当前内存中的全部更新记录。 */
  readonly entries: HistoryEntry[]
  /** 从底层存储重新加载并同步内存。 */
  load(): Promise<HistoryEntry[]>
  /** 追加一条记录并落盘，返回新列表。 */
  append(entry: HistoryEntry, limit?: number): Promise<HistoryEntry[]>
  /** 整份替换并落盘。 */
  replace(entries: HistoryEntry[]): Promise<void>
  /** 将指定成功记录标记为已回退并落盘。 */
  markRolledBack(target: HistoryEntry, to: string, finishedAt: string): Promise<HistoryEntry[]>
  /** 按保留期每日清理一次超期记录；返回删除条数。 */
  pruneIfDue(retentionDays: number, now?: Date): Promise<number>
  /** 把早于 bootStartedAt 的「重启后生效」改口为「已生效」并落盘；返回是否有变更。 */
  markEffective(bootStartedAt: string): Promise<boolean>
  /** 同一插件同一目标版本最近一次尝试的时间（毫秒）。 */
  lastAttemptAt(name: string, target: string): number | null
  /** 找出本进程启动后尚未重启生效的孤儿记录。 */
  claimRestartPending(bootStartedAt: string): { name: string; target: string } | null
}

/**
 * 构造有状态的更新记录仓库。
 * @param store - 底层持久化存储（生产为磁盘 JSON，测试为内存或临时目录）。
 */
export function createHistoryRepository(store: HistoryStore): HistoryRepository {
  let cache: HistoryEntry[] = []
  let prunedDay = ''

  return {
    get entries(): HistoryEntry[] {
      return cache
    },
    async load(): Promise<HistoryEntry[]> {
      cache = await store.load()
      return cache
    },
    async append(entry: HistoryEntry, limit = 200): Promise<HistoryEntry[]> {
      cache = await appendEntry(store, entry, limit)
      return cache
    },
    async replace(entries: HistoryEntry[]): Promise<void> {
      await store.save(entries)
      cache = entries
    },
    async markRolledBack(target: HistoryEntry, to: string, finishedAt: string): Promise<HistoryEntry[]> {
      const next = cache.map(entry => entry === target ? { ...entry, rolledBackAt: finishedAt, rolledBackTo: to } : entry)
      await store.save(next)
      cache = next
      return cache
    },
    async pruneIfDue(retentionDays: number, now: Date = new Date()): Promise<number> {
      const day = now.toDateString()
      if (prunedDay === day) return 0
      const loaded = await store.load()
      const kept = pruneHistory(loaded, now, retentionDays)
      const removed = loaded.length - kept.length
      if (removed > 0) {
        await store.save(kept)
      }
      cache = kept
      prunedDay = day
      return removed
    },
    async markEffective(bootStartedAt: string): Promise<boolean> {
      const next = markEffective(cache, bootStartedAt)
      if (!next.some((entry, index) => entry !== cache[index])) return false
      await store.save(next)
      cache = next
      return true
    },
    lastAttemptAt(name: string, target: string): number | null {
      return lastAttemptAt(cache, name, target)
    },
    claimRestartPending(bootStartedAt: string): { name: string; target: string } | null {
      return claimRestartPending(cache, bootStartedAt)
    },
  }
}

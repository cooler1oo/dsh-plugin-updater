/**
 * 更新历史。
 *
 * 只记录外部可观察的事实：什么时候、哪个插件、从什么版本到什么版本、
 * 结果如何、失败原因是什么。文件是普通 JSON，放在插件数据目录。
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

/** 注入点：把历史存储换掉，测试用内存实现。 */
export interface HistoryStore {
  load(): Promise<HistoryEntry[]>
  save(entries: HistoryEntry[]): Promise<void>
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
 * 记录的完成时间早于本次进程启动，就说明中间真的重启过、新版本已被加载；
 * 只有接口返回时才算，历史文件本身不改。
 * @param entries - 全部历史。
 * @param bootStartedAt - 本次宿主进程启动时间（ISO）。
 * @returns 改过口的历史（新数组，未变动的条目原样复用）。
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
 *
 * 旧版本只把直装成功记成普通成功，没有登记重启待办：用户看到「重启 DSH 后生效」
 * 却永远等不到自动重启。这里把这类记录补上，重启一次就改口成「已生效」。
 * @param entries - 全部历史。
 * @param bootStartedAt - 本次宿主进程启动时间（ISO）。
 * @returns 最该补登记的一条（最近的成功记录）；没有则 null。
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
    // 早于本次启动的记录说明已经重启过，只是显示层还没改口，不需要再重启一次。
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

/**
 * 更新历史。
 *
 * 只记录外部可观察的事实：什么时候、哪个插件、从什么版本到什么版本、
 * 结果如何、失败原因是什么。文件是普通 JSON，放在插件数据目录。
 */
import type { UpdateOutcome } from './updater.ts'

/** 历史记录的执行方式。 */
export type Trigger = 'auto' | 'manual'

/** 一条历史记录。 */
export interface HistoryEntry extends UpdateOutcome {
  /** 谁触发的：自动或手动。 */
  trigger: Trigger
  /** 是否走了重启链路。 */
  restarted?: boolean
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

/** 内存实现，供测试与降级使用。 */
export function createMemoryStore(initial: HistoryEntry[] = []): HistoryStore {
  let entries = initial
  return {
    load: async () => entries,
    save: async (next) => { entries = next },
  }
}

/**
 * 插件更新台的运行期状态。
 *
 * 目前只保存最近一次检测快照。后续工单会在这里加入更新历史、播报状态等。
 */
import type { Snapshot, UpdaterConfig } from './types.ts'

const EMPTY: Snapshot = { checkedAt: new Date(0).toISOString(), items: [], total: 0 }

/** 内存中的插件状态；进程重启后从磁盘恢复（后续工单实现）。 */
export class UpdaterState {
  #snapshot: Snapshot = EMPTY
  #config: UpdaterConfig

  constructor(config: UpdaterConfig) {
    this.#config = config
  }

  /** 最近一次检测快照。 */
  get snapshot(): Snapshot {
    return this.#snapshot
  }

  /** 当前生效配置。 */
  get config(): UpdaterConfig {
    return this.#config
  }

  /** 记录一次新的检测结果。 */
  setSnapshot(next: Snapshot): void {
    this.#snapshot = next
  }
}

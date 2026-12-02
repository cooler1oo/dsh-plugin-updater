/**
 * 插件更新台的运行期内存状态容器。
 *
 * 保存检测快照与可变更的配置；更新记录以 HistoryRepository 为唯一事实源。
 */
import type { Snapshot, UpdaterConfig } from '../shared/types.ts'

const EMPTY: Snapshot = { checkedAt: new Date(0).toISOString(), items: [], total: 0 }

/** 内存中的插件状态。 */
export class UpdaterState {
  #snapshot: Snapshot = EMPTY
  #config: UpdaterConfig

  constructor(config: UpdaterConfig) {
    this.#config = config
  }

  /** 最近一次检测快照。 */
  get snapshot(): Snapshot { return this.#snapshot }

  /** 当前生效配置。 */
  get config(): UpdaterConfig { return this.#config }

  /** 记录一次新的检测结果。 */
  setSnapshot(next: Snapshot): void { this.#snapshot = next }

  /** 替换当前配置（由配置 store 校验并落盘后写入）。 */
  setConfig(next: UpdaterConfig): void {
    this.#config = next
  }
}

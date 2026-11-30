/**
 * 插件更新台的运行期状态。
 *
 * 保存检测快照、历史记录与可变更的配置；所有写入都经由这里，
 * 保证前端读到的永远是同一份事实。
 */
import type { Snapshot, UpdaterConfig } from './types.ts'
import type { HistoryEntry } from './history.ts'

const EMPTY: Snapshot = { checkedAt: new Date(0).toISOString(), items: [], total: 0 }

/** 内存中的插件状态。 */
export class UpdaterState {
  #snapshot: Snapshot = EMPTY
  #config: UpdaterConfig
  #history: HistoryEntry[] = []

  constructor(config: UpdaterConfig) {
    this.#config = config
  }

  /** 最近一次检测快照。 */
  get snapshot(): Snapshot { return this.#snapshot }

  /** 当前生效配置。 */
  get config(): UpdaterConfig { return this.#config }

  /** 更新历史。 */
  get history(): HistoryEntry[] { return this.#history }

  /** 记录一次新的检测结果。 */
  setSnapshot(next: Snapshot): void { this.#snapshot = next }

  /** 替换历史记录。 */
  setHistory(entries: HistoryEntry[]): void { this.#history = entries }

  /** 合并配置变更。 */
  patchConfig(patch: Partial<UpdaterConfig>): void {
    this.#config = { ...this.#config, ...patch } as UpdaterConfig
  }
}

/**
 * 临时勿扰领域仓库（domain 层，零 I/O）。
 *
 * 统一维护内存勿扰截止时间与持久化存储同步，支持：
 * - 重启后从存储恢复未到期勿扰；
 * - 到期后自动失效（返回 null / false）；
 * - 一键开启固定 2 小时勿扰与随时手动解除；
 * - 先落盘成功再更新内存，并以单调版本号防止延迟 load() 覆盖期间写入。
 */
import type { SnoozeState } from '../shared/snooze.ts'
import {
  activeSnoozeUntil,
  isSnoozeActive,
  normalizeSnoozeState,
  SNOOZE_DURATION_MS,
} from '../shared/snooze.ts'

export type { SnoozeState }

/** 勿扰状态持久化端口；生产用 snooze-state.json 磁盘实现，单测用内存实现。 */
export interface SnoozeStore {
  load(): Promise<SnoozeState>
  save(state: SnoozeState): Promise<void>
}

/** 勿扰仓库对外接口。 */
export interface SnoozeRepository {
  /** 从底层存储加载并同步内存状态；已过期则返回 null。 */
  load(nowMs?: number): Promise<string | null>
  /** 返回当前有效的勿扰截止时间；未开启或已过期返回 null。 */
  until(nowMs?: number): string | null
  /** 当前是否处于有效勿扰期内。 */
  isActive(nowMs?: number): boolean
  /** 开启临时勿扰（默认 2 小时）并落盘，返回新的截止时间。 */
  activate(durationMs?: number, nowMs?: number): Promise<string>
  /** 手动解除勿扰并落盘。 */
  clear(): Promise<void>
}

/** 内存实现：供单元测试或无磁盘环境使用。 */
export function createMemorySnoozeStore(initial: SnoozeState = { snoozeUntil: null }): SnoozeStore {
  let stored = normalizeSnoozeState(initial)
  return {
    async load(): Promise<SnoozeState> {
      return { ...stored }
    },
    async save(state: SnoozeState): Promise<void> {
      stored = normalizeSnoozeState(state)
    },
  }
}

/** 构造临时勿扰领域仓库。 */
export function createSnoozeRepository(
  store: SnoozeStore,
  now: () => number = Date.now,
): SnoozeRepository {
  let cachedUntil: string | null = null
  let version = 0

  return {
    async load(nowMs: number = now()): Promise<string | null> {
      const startVersion = version
      const loaded = normalizeSnoozeState(await store.load())
      if (version !== startVersion) {
        return activeSnoozeUntil(cachedUntil, nowMs)
      }
      cachedUntil = activeSnoozeUntil(loaded.snoozeUntil, nowMs)
      return cachedUntil
    },
    until(nowMs: number = now()): string | null {
      const active = activeSnoozeUntil(cachedUntil, nowMs)
      if (active === null && cachedUntil !== null) {
        cachedUntil = null
      }
      return active
    },
    isActive(nowMs: number = now()): boolean {
      const active = isSnoozeActive(cachedUntil, nowMs)
      if (!active && cachedUntil !== null) {
        cachedUntil = null
      }
      return active
    },
    async activate(durationMs: number = SNOOZE_DURATION_MS, nowMs: number = now()): Promise<string> {
      const safeDuration = Number.isFinite(durationMs) && durationMs > 0 ? durationMs : SNOOZE_DURATION_MS
      const nextUntil = new Date(nowMs + safeDuration).toISOString()
      await store.save({ snoozeUntil: nextUntil })
      version += 1
      cachedUntil = nextUntil
      return nextUntil
    },
    async clear(): Promise<void> {
      await store.save({ snoozeUntil: null })
      version += 1
      cachedUntil = null
    },
  }
}

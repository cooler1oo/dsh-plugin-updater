/**
 * 每日播报规则。
 *
 * 每天只写一份：到点、当天还没有文件、也不在待补写里，才该写。
 * 失败的那天记为待补写，下次启动由补写接手，当天不再重复生成。
 *
 * 判定集中在这里，index 只按结论触发；文件名与落盘格式仍由 broadcast 与
 * broadcast-file 决定，这里不碰。
 */
import { formatDate } from './broadcast-scheduler.ts'
import { reachedBroadcastTime } from './clock.ts'

/** 注入点：播报文件与待补写记录；测试用内存实现。 */
export interface DailyBroadcastOptions {
  /** 当天播报文件是否已在磁盘上。 */
  exists(date: string): boolean
  /** 待补写的日期。 */
  pending(): string[]
  /** 把某天记为写完：清掉它的待补写标记。 */
  markDone(date: string): void
  /** 配置里的播报时刻，形如 `23:10`；每次现读，改配置立即生效。 */
  time(): string
  /** 当前时间；测试注入固定时刻。 */
  now?(): Date
}

/** 规则的对外接口。 */
export interface DailyBroadcast {
  /** 今天的日期，形如 `2026年11月30日`。 */
  today(): string
  /** 此刻是否该写今天的播报。 */
  shouldRun(): boolean
  /** 需要补写的日期。 */
  pendingBackfill(): string[]
  /** 把某天记为写完。 */
  markDone(date: string): void
}

/**
 * 组装每日播报规则。
 * @param options - 存储、配置时刻与时钟。
 * @returns 规则接口。
 */
export function createDailyBroadcast(options: DailyBroadcastOptions): DailyBroadcast {
  const now = options.now ?? (() => new Date())
  const today = (): string => formatDate(now())
  return {
    today,
    shouldRun(): boolean {
      const date = today()
      if (options.exists(date)) return false
      if (options.pending().includes(date)) return false
      return reachedBroadcastTime(options.time(), now())
    },
    pendingBackfill: () => options.pending(),
    markDone: options.markDone,
  }
}

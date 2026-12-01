/**
 * 更新历史保留期清理。
 *
 * 纯函数：只决定留哪些记录，落盘由调用方负责。保留期默认 14 天，配置见
 * config.ts 的 historyRetentionDays。
 */

/** 一天有多少毫秒。 */
const DAY_MS = 24 * 60 * 60 * 1000

/**
 * 删除 finishedAt 早于 now - days 天的记录，保持原有顺序。
 *
 * 时间无法解析的记录按删除处理：连时间都判断不了，就不能保证它没有超期。
 *
 * @param entries - 历史记录（按界面习惯通常是时间倒序，这里不重排）。
 * @param now - 当前时间。
 * @param days - 保留天数。
 * @returns 仍在保留期内的记录。
 */
export function pruneHistory<T extends { finishedAt: string }>(entries: T[], now: Date, days: number): T[] {
  const cutoff = now.getTime() - days * DAY_MS
  return entries.filter(entry => {
    const at = Date.parse(entry.finishedAt)
    return Number.isFinite(at) && at >= cutoff
  })
}

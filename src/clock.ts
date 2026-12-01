/**
 * 时间判定。
 *
 * 独立成模块便于单测：播报的生成时刻依赖它。
 */

/**
 * 判断当前是否已到（或已过）指定时刻。
 * @param hhmm - 形如 `23:10` 的时刻。
 * @param now - 当前时间。
 * @returns 是否已到点；格式非法时返回 false，避免无意义的立即生成。
 */
export function reachedBroadcastTime(hhmm: string, now: Date = new Date()): boolean {
  const match = /^(\d{1,2}):(\d{2})$/.exec(hhmm.trim())
  if (match === null) return false
  const [, h, m] = match
  const target = Number(h) * 60 + Number(m)
  const current = now.getHours() * 60 + now.getMinutes()
  return current >= target
}

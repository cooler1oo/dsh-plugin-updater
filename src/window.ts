/**
 * 活动时段判定。
 *
 * 独立成模块，不依赖宿主框架，便于单测。
 * 支持跨午夜时段（如 `22:00-06:00`）；格式非法时按全天放行，
 * 避免写错配置导致插件静默停止工作。
 */

/**
 * 判断当前是否落在活动时段内。
 * @param window - 形如 `08:00-23:10` 的时段。
 * @param now - 当前时间。
 * @returns 是否应工作。
 */
export function inActiveWindow(window: string, now: Date = new Date()): boolean {
  const match = /^(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})$/.exec(window.trim())
  if (match === null) return true
  const [, sh, sm, eh, em] = match
  const start = Number(sh) * 60 + Number(sm)
  const end = Number(eh) * 60 + Number(em)
  const current = now.getHours() * 60 + now.getMinutes()
  return start <= end ? current >= start && current < end : current >= start || current < end
}

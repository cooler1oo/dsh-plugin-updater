/**
 * 时间显示与界面辅助：接口与磁盘里一律是 UTC ISO 字符串，这里统一转成本地时区。
 *
 * 只做显示层转换，存储格式不变；解析失败时原样返回，避免界面出现 Invalid Date。
 */

/** 补两位。 */
function pad(value: number): string {
  return String(value).padStart(2, '0')
}

/** 构造单插件策略操作的忙碌态标识键，避免在多组件中散落魔法前缀。 */
export function policyBusyKey(name: string): string {
  return `__policy__:${name}`
}

/** 把 UTC ISO 转成本地 `YYYY-MM-DD HH:mm`。 */
export function formatLocalDateTime(iso: string): string {
  const at = new Date(iso)
  if (Number.isNaN(at.getTime())) return iso
  return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())} ${pad(at.getHours())}:${pad(at.getMinutes())}`
}

/** 本地日期键 `YYYY-MM-DD`，用来按天分组。 */
export function localDayKey(iso: string): string {
  const at = new Date(iso)
  if (Number.isNaN(at.getTime())) return iso
  return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}`
}

/** 日期分隔条文案：今天 / 昨天 / 12月1日（跨年时带年份）。 */
export function dayLabel(dayKey: string, now = new Date()): string {
  if (dayKey === localDayKey(now.toISOString())) return '今天'
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1)
  if (dayKey === localDayKey(yesterday.toISOString())) return '昨天'
  const parts = dayKey.split('-')
  const [year, month, date] = parts
  if (year === undefined || month === undefined || date === undefined) return dayKey
  const label = `${Number(month)}月${Number(date)}日`
  return Number(year) === now.getFullYear() ? label : `${year}年${label}`
}

/** 日志行：把行首的 UTC ISO 换成本地时间，其余内容原样保留。 */
export function formatLogLine(line: string): string {
  const match = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z)/.exec(line)
  const iso = match?.[1]
  if (iso === undefined) return line
  const at = new Date(iso)
  if (Number.isNaN(at.getTime())) return line
  return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())} ${pad(at.getHours())}:${pad(at.getMinutes())}:${pad(at.getSeconds())}` + line.slice(iso.length)
}

/** 浏览器端触发文本文件下载；无 DOM / SSR 环境下安全空操作。 */
export function downloadTextFile(
  filename: string,
  content: string,
  mimeType = 'text/markdown;charset=utf-8',
): void {
  if (
    typeof document === 'undefined'
    || typeof Blob === 'undefined'
    || typeof URL === 'undefined'
    || typeof URL.createObjectURL !== 'function'
  ) {
    return
  }
  const blob = new Blob([content], { type: mimeType })
  const url = URL.createObjectURL(blob)
  try {
    const link = document.createElement('a')
    link.href = url
    link.download = filename
    link.style.display = 'none'
    document.body?.append(link)
    link.click()
    link.remove()
  } finally {
    if (typeof URL.revokeObjectURL === 'function') URL.revokeObjectURL(url)
  }
}

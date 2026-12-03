/**
 * 更新记录筛选、敏感路径脱敏与 Markdown 导出纯模块（零外部依赖，前后端共享，可供诊断包复用）。
 */
import type { HistoryEntry, Trigger } from './types.ts'
import { describeFailure } from './failure-messages.ts'

/** 历史记录状态筛选项。 */
export type HistoryStatusFilter = 'all' | 'succeeded' | 'failed' | 'deferred-or-skipped'

/** 历史记录筛选条件。 */
export interface HistoryFilterOptions {
  /** 插件名；缺省、空串或 `'all'` 表示不限插件。 */
  plugin?: string
  /** 结果状态；缺省或 `'all'` 表示不过滤。 */
  status?: HistoryStatusFilter
}

/** Markdown 导出选项。 */
export interface HistoryExportOptions extends HistoryFilterOptions {
  /** 导出时间（默认当前本地时间）。 */
  exportedAt?: Date
}

/** 补两位。 */
function pad2(value: number): string {
  return String(value).padStart(2, '0')
}

/** 解析时间；无法解析时排到最后。 */
function timeOf(iso: string): number {
  const at = Date.parse(iso)
  return Number.isFinite(at) ? at : 0
}

/** 格式化本地时间 `YYYY-MM-DD HH:mm`。 */
export function formatLocalDateTime(at: Date): string {
  return `${at.getFullYear()}-${pad2(at.getMonth() + 1)}-${pad2(at.getDate())} ${pad2(at.getHours())}:${pad2(at.getMinutes())}`
}

/** 将 ISO 字符串转为本地 `YYYY-MM-DD HH:mm`，解析失败原样返回。 */
export function formatIsoLocal(iso: string): string {
  const at = new Date(iso)
  return Number.isNaN(at.getTime()) ? iso : formatLocalDateTime(at)
}

/** 匹配结果状态筛选条件。 */
function matchesStatus(entry: HistoryEntry, status: HistoryStatusFilter | undefined): boolean {
  if (status === undefined || status === 'all') return true
  if (status === 'succeeded') return entry.result === 'succeeded'
  if (status === 'failed') return entry.result === 'failed'
  return entry.result === 'deferred' || entry.result === 'skipped'
}

/** 按插件名与结果状态筛选历史记录（不修改原数组）。 */
export function filterHistoryEntries(
  entries: readonly HistoryEntry[],
  opts?: HistoryFilterOptions,
): HistoryEntry[] {
  const plugin = opts?.plugin
  const filterPlugin = plugin !== undefined && plugin !== '' && plugin !== 'all'
  const status = opts?.status
  return entries.filter(entry => {
    if (filterPlugin && entry.name !== plugin) return false
    return matchesStatus(entry, status)
  })
}

/** 提取去重排序后的插件名列表供下拉菜单使用。 */
export function extractPluginNames(entries: readonly HistoryEntry[]): string[] {
  const names = new Set<string>()
  for (const entry of entries) {
    if (entry.name !== '') names.add(entry.name)
  }
  return [...names].sort()
}

/** Windows 用户目录（允许前后混合 `\`、`/`、`\\` 分隔符，允许用户名含空格/中文）。 */
const WIN_USER_PATH_WITH_SEP = /([A-Za-z]:)(\\\\|\\|\/)users(\\\\|\\|\/)([^\\/\r\n"'`<>|:]+?)(?=(?:\\\\|\\|\/))/gi
/** Windows 用户目录（末尾无分隔符的场景，如 `HOME=C:\Users\Alice`）。 */
const WIN_USER_PATH_TERMINAL = /([A-Za-z]:)(\\\\|\\|\/)users(\\\\|\\|\/)([^\s\\/"'`<>|:,;)\]]+)/gi
/** macOS `/Users/<name>` 与 Linux `/home/<name>` 路径。 */
const POSIX_USER_PATH = /(?<![A-Za-z0-9_:])(\/(?:Users|home)\/)([^\s/"'`<>|:,;)\]]+)/g

/**
 * 将文本中的本机用户目录用户名脱敏为 `<USER>`。
 *
 * 保留 Windows 原始盘符与斜杠方向（`\`、`/`、`\\`），同时兼容混合斜杠与 macOS `/Users/`、Linux `/home/`。
 */
export function redactSensitivePaths(text: string): string {
  if (text === '') return text
  return text
    .replace(WIN_USER_PATH_WITH_SEP, '$1$2Users$3<USER>')
    .replace(WIN_USER_PATH_TERMINAL, '$1$2Users$3<USER>')
    .replace(POSIX_USER_PATH, '$1<USER>')
}

/** 生成本地时间 `YYYYMMDD-HHmm`，用于导出文件命名。 */
export function formatExportTimestamp(now: Date = new Date()): string {
  return `${now.getFullYear()}${pad2(now.getMonth() + 1)}${pad2(now.getDate())}-${pad2(now.getHours())}${pad2(now.getMinutes())}`
}

/** 状态筛选条件的中文标签。 */
function statusFilterLabel(status: HistoryStatusFilter | undefined): string {
  if (status === 'succeeded') return '仅成功'
  if (status === 'failed') return '仅失败'
  if (status === 'deferred-or-skipped') return '排队与跳过'
  return '全部'
}

/** 单条记录结果的中文标签。 */
export function resultLabel(result: HistoryEntry['result']): string {
  if (result === 'succeeded') return '成功'
  if (result === 'failed') return '失败'
  if (result === 'deferred') return '排队中'
  return '无需更新'
}

/** 触发方式的中文标签。 */
export function triggerLabel(trigger: Trigger): string {
  if (trigger === 'auto') return '自动'
  if (trigger === 'manual') return '手动'
  return '重启续做'
}

/** 清理表格单元格文本：脱敏、折叠换行并转义管道符。 */
export function escapeCell(text: string): string {
  return redactSensitivePaths(text)
    .replace(/\r?\n+/g, ' ')
    .replace(/\|/g, '\\|')
    .trim()
}

/** 组装单条记录的脱敏备注或失败原因。 */
export function detailTextOf(entry: HistoryEntry): string {
  const parts: string[] = []
  if (entry.result === 'failed') {
    parts.push(describeFailure(entry.failure))
    if (entry.failure?.message !== undefined && entry.failure.message.trim() !== '') {
      parts.push(entry.failure.message)
    }
  }
  if (entry.note !== undefined && entry.note.trim() !== '') {
    parts.push(entry.note)
  }
  if (entry.rolledBackAt !== undefined) {
    parts.push(`已回退到 ${entry.rolledBackTo ?? '旧版本'}`)
  }
  return parts.length === 0 ? '—' : escapeCell(parts.join('；'))
}

/**
 * 生成可读的简体中文更新记录 Markdown 报告（自动应用筛选与路径脱敏）。
 */
export function buildHistoryMarkdown(
  entries: readonly HistoryEntry[],
  opts?: HistoryExportOptions,
): string {
  const filtered = filterHistoryEntries(entries, opts)
    .sort((a, b) => timeOf(b.finishedAt) - timeOf(a.finishedAt))
  const exportedAt = opts?.exportedAt ?? new Date()
  const plugin = opts?.plugin
  const pluginText = plugin !== undefined && plugin !== '' && plugin !== 'all'
    ? `\`${plugin}\``
    : '全部插件'

  let succeeded = 0
  let failed = 0
  let deferred = 0
  let skipped = 0
  for (const entry of filtered) {
    if (entry.result === 'succeeded') succeeded += 1
    else if (entry.result === 'failed') failed += 1
    else if (entry.result === 'deferred') deferred += 1
    else skipped += 1
  }

  const lines: string[] = [
    '# DSH 插件更新记录',
    '',
    `- 导出时间：${formatLocalDateTime(exportedAt)}`,
    `- 筛选条件：插件：${pluginText} · 状态：${statusFilterLabel(opts?.status)}`,
    `- 统计摘要：共 ${filtered.length} 条（成功 ${succeeded} · 失败 ${failed} · 排队 ${deferred} · 无需更新 ${skipped}）`,
    '',
  ]

  if (filtered.length === 0) {
    lines.push('当前筛选条件下没有匹配的更新记录。', '')
    return lines.join('\n')
  }

  lines.push(
    '| 时间 | 插件 | 版本变更 | 结果 | 触发方式 | 备注 / 失败原因 |',
    '| --- | --- | --- | --- | --- | --- |',
  )

  for (const entry of filtered) {
    const time = escapeCell(formatIsoLocal(entry.finishedAt))
    const name = escapeCell(entry.name)
    const from = entry.from === '' ? '?' : entry.from
    const to = entry.to === '' ? '—' : entry.to
    const version = escapeCell(`${from} → ${to}`)
    const result = resultLabel(entry.result)
    const trigger = triggerLabel(entry.trigger)
    const detail = detailTextOf(entry)
    lines.push(`| ${time} | ${name} | ${version} | ${result} | ${trigger} | ${detail} |`)
  }

  lines.push('')
  return lines.join('\n')
}

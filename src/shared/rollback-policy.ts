/**
 * 纯回退窗口策略（ADR-0003 7 天窗口，零外部依赖，前后端共用）。
 */
import type { HistoryEntry, RollbackOption } from './types.ts'

/** 默认的回退窗口（天）。 */
export const ROLLBACK_WINDOW_DAYS = 7

/** 一天有多少毫秒。 */
const DAY_MS = 24 * 60 * 60 * 1000

/** 默认的回退窗口（毫秒）。 */
export const ROLLBACK_WINDOW_MS = ROLLBACK_WINDOW_DAYS * DAY_MS

/** 解析时间；无法解析时排到最后。 */
function timeOf(iso: string): number {
  const at = Date.parse(iso)
  return Number.isFinite(at) ? at : -Infinity
}

/** 判断备注是否属于手动回退操作自身产生的记录（含直装回退与重启改口后的回退记录）。 */
export function isRollbackNote(note: unknown): boolean {
  return typeof note === 'string' && note.startsWith('回退')
}

/** 判断备注是否包含异常自动回退标记（由更新流在损坏失败后触发）。 */
export function isAutoRollbackNote(note: unknown): boolean {
  return typeof note === 'string' && note.includes('已自动回退')
}

/** 判断是否为回退操作自身产生的记录（供手动回退候选列表排除）。 */
function isRollbackRecord(entry: HistoryEntry): boolean {
  return isRollbackNote(entry.note)
}

/**
 * 统一筛选某插件满足 7 天回退规则的成功记录：
 * 按 finishedAt 显式倒序 + 排除回退记录与已回退记录 + 7 天窗口（无近期记录时保留最近一次）。
 */
export function eligibleRollbackRecords(
  entries: HistoryEntry[],
  name: string,
  now: Date,
  days = ROLLBACK_WINDOW_DAYS,
): HistoryEntry[] {
  const candidates = entries
    .filter(entry =>
      entry.name === name
      && entry.result === 'succeeded'
      && entry.to !== ''
      && !isRollbackRecord(entry)
      && entry.rolledBackAt === undefined,
    )
    .sort((a, b) => timeOf(b.finishedAt) - timeOf(a.finishedAt))

  const windowMs = days === ROLLBACK_WINDOW_DAYS ? ROLLBACK_WINDOW_MS : days * DAY_MS
  const cutoff = now.getTime() - windowMs
  const recent = candidates.filter(entry => timeOf(entry.finishedAt) >= cutoff)
  // 7 天内没有成功记录时保留最近一次，保证至少有一个入口。
  return recent.length > 0 ? recent : candidates.slice(0, 1)
}

/**
 * 判断某条成功记录是否允许显示回退入口（与 rollbackOptions 共用同一套判定）。
 */
export function canRollbackEntry(
  entries: HistoryEntry[],
  entry: HistoryEntry,
  now: Date = new Date(),
  days = ROLLBACK_WINDOW_DAYS,
): boolean {
  if (entry.result !== 'succeeded' || entry.to === '' || entry.rolledBackAt !== undefined || isRollbackRecord(entry)) {
    return false
  }
  const eligible = eligibleRollbackRecords(entries, entry.name, now, days)
  return eligible.some(candidate =>
    candidate === entry
    || (candidate.name === entry.name
      && candidate.finishedAt === entry.finishedAt
      && candidate.from === entry.from
      && candidate.to === entry.to),
  )
}

/**
 * 列出某插件的可回退版本（ADR-0003）。
 */
export function rollbackOptions(
  entries: HistoryEntry[],
  name: string,
  now: Date = new Date(),
  days = ROLLBACK_WINDOW_DAYS,
): RollbackOption[] {
  const picked = eligibleRollbackRecords(entries, name, now, days)

  const seen = new Set<string>()
  const options: RollbackOption[] = []
  for (const entry of picked) {
    if (seen.has(entry.from)) continue
    seen.add(entry.from)
    options.push({
      version: entry.from,
      at: entry.finishedAt,
      ...(entry.operationId === undefined ? {} : { operationId: entry.operationId }),
    })
  }
  return options
}

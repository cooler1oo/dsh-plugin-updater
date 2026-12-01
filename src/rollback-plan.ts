/**
 * 可回退版本的计算。
 *
 * 纯函数：只回答"这个插件现在能退回哪些版本"，真正执行回退的路由在
 * index.ts。规则见 ADR 0003：7 天内有成功记录就只列 7 天内的；没有就保留
 * 最近一次成功记录，避免长期不更新的插件没有回退入口。
 */
import type { HistoryEntry } from './history.ts'

/** 默认的回退窗口。 */
export const ROLLBACK_WINDOW_DAYS = 7

/** 一天有多少毫秒。 */
const DAY_MS = 24 * 60 * 60 * 1000

/** 一个可回退的版本。 */
export interface RollbackOption {
  /** 旧版本号，也就是那次成功更新之前的版本。 */
  version: string
  /** 那次成功更新的完成时间（ISO 字符串）。 */
  at: string
  /** 市场操作 id；没有时只能走 pnpm 直装。 */
  operationId?: string
}

/** 解析时间；无法解析时排到最后。 */
function timeOf(iso: string): number {
  const at = Date.parse(iso)
  return Number.isFinite(at) ? at : -Infinity
}

/**
 * 列出某插件的可回退版本。
 *
 * @param entries - 全部历史记录。
 * @param name - 包名。
 * @param now - 当前时间。
 * @param days - 回退窗口（天）。
 * @returns 按时间倒序、版本去重后的可回退版本。
 */
export function rollbackOptions(
  entries: HistoryEntry[],
  name: string,
  now: Date,
  days = ROLLBACK_WINDOW_DAYS,
): RollbackOption[] {
  const candidates = entries
    .filter(entry => entry.name === name && entry.result === 'succeeded' && entry.to !== '' && entry.rolledBackAt === undefined)
    .sort((a, b) => timeOf(b.finishedAt) - timeOf(a.finishedAt))

  const cutoff = now.getTime() - days * DAY_MS
  const recent = candidates.filter(entry => timeOf(entry.finishedAt) >= cutoff)
  // 7 天内没有成功记录时保留最近一次，保证至少有一个入口。
  const picked = recent.length > 0 ? recent : candidates.slice(0, 1)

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

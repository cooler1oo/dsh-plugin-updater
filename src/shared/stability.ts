/**
 * 插件稳定性画像纯模块（shared 层，零外部依赖）。
 *
 * 前后端共用近 30 天稳定性窗口统计与低稳定性阈值判定逻辑。
 */
import type { PluginPolicies } from './policy.ts'
import type { HistoryEntry } from './types.ts'
import { isAutoRollbackNote, isRollbackNote } from './rollback-policy.ts'

/** 稳定性评估滑动窗口天数。 */
export const STABILITY_WINDOW_DAYS = 30

/** 近 30 天失败次数达到该阈值即判定为低稳定性。 */
export const LOW_STABILITY_FAIL_THRESHOLD = 3

/** 近 30 天回退次数达到该阈值即判定为低稳定性。 */
export const LOW_STABILITY_ROLLBACK_THRESHOLD = 1

const MS_PER_DAY = 24 * 60 * 60 * 1000

/** 单个插件的稳定性画像投影。 */
export interface PluginStability {
  name: string
  /** 有效更新次数（succeededCount + failedCount，不含 skipped、deferred 与回退本身）。 */
  effectiveUpdates: number
  succeededCount: number
  failedCount: number
  rollbackCount: number
  /** 成功率百分比（0–100 整数）；无有效更新时为 null。 */
  successRate: number | null
  /** 近 30 天内最近一次失败或回退的 ISO 时间；无异常时为 null。 */
  lastIncidentAt: string | null
  /** 是否触发低稳定性阈值（失败 >= 3 或回退 >= 1）。 */
  isLowStability: boolean
  /** 是否应展示「改为仅手动更新 / 忽略此建议」提示。 */
  suggestionVisible: boolean
}

interface PluginAccumulator {
  succeededCount: number
  failedCount: number
  rollbackCount: number
  lastIncidentMs: number | null
  lastIncidentAt: string | null
}

function recordIncident(acc: PluginAccumulator, finishedMs: number, finishedAt: string): void {
  if (acc.lastIncidentMs === null || finishedMs > acc.lastIncidentMs) {
    acc.lastIncidentMs = finishedMs
    acc.lastIncidentAt = finishedAt
  }
}

function parseTimestampMs(iso: string | undefined): number | null {
  if (typeof iso !== 'string' || iso.trim() === '') return null
  const ms = Date.parse(iso)
  return Number.isFinite(ms) ? ms : null
}

/**
 * 基于近 30 天更新记录与当前策略计算每个插件的稳定性画像。
 */
export function computePluginStability(
  entries: readonly HistoryEntry[],
  policies: PluginPolicies = {},
  now: Date = new Date(),
): PluginStability[] {
  const nowMs = now.getTime()
  const windowStartMs = nowMs - STABILITY_WINDOW_DAYS * MS_PER_DAY
  const map = new Map<string, PluginAccumulator>()

  for (const entry of entries) {
    if (entry.name === '') continue
    const finishedMs = parseTimestampMs(entry.finishedAt)
    if (finishedMs === null || finishedMs < windowStartMs || finishedMs > nowMs) continue
    if (entry.result === 'skipped' || entry.result === 'deferred') continue

    const manualRollback = isRollbackNote(entry.note)
    const autoRollback = isAutoRollbackNote(entry.note)
    if (!manualRollback && entry.result !== 'succeeded' && entry.result !== 'failed') continue

    let acc = map.get(entry.name)
    if (acc === undefined) {
      acc = {
        succeededCount: 0,
        failedCount: 0,
        rollbackCount: 0,
        lastIncidentMs: null,
        lastIncidentAt: null,
      }
      map.set(entry.name, acc)
    }

    if (manualRollback) {
      acc.rollbackCount += 1
      recordIncident(acc, finishedMs, entry.finishedAt)
    } else if (entry.result === 'succeeded') {
      acc.succeededCount += 1
      if (autoRollback) {
        acc.rollbackCount += 1
        recordIncident(acc, finishedMs, entry.finishedAt)
      }
    } else {
      acc.failedCount += 1
      if (autoRollback) acc.rollbackCount += 1
      recordIncident(acc, finishedMs, entry.finishedAt)
    }
  }

  const rows: PluginStability[] = []
  for (const [name, acc] of map.entries()) {
    const effectiveUpdates = acc.succeededCount + acc.failedCount
    const successRate = effectiveUpdates > 0
      ? Math.round((acc.succeededCount / effectiveUpdates) * 100)
      : null
    const isLowStability = acc.failedCount >= LOW_STABILITY_FAIL_THRESHOLD
      || acc.rollbackCount >= LOW_STABILITY_ROLLBACK_THRESHOLD
    const policy = policies[name]
    const dismissedMs = parseTimestampMs(policy?.stabilityDismissedAt)
    const suggestionVisible = isLowStability
      && policy?.manualOnly !== true
      && (dismissedMs === null || (acc.lastIncidentMs !== null && acc.lastIncidentMs > dismissedMs))

    rows.push({
      name,
      effectiveUpdates,
      succeededCount: acc.succeededCount,
      failedCount: acc.failedCount,
      rollbackCount: acc.rollbackCount,
      successRate,
      lastIncidentAt: acc.lastIncidentAt,
      isLowStability,
      suggestionVisible,
    })
  }

  rows.sort((a, b) => {
    if (a.suggestionVisible !== b.suggestionVisible) return a.suggestionVisible ? -1 : 1
    if (a.isLowStability !== b.isLowStability) return a.isLowStability ? -1 : 1
    const incidentDiff = (b.failedCount + b.rollbackCount) - (a.failedCount + a.rollbackCount)
    if (incidentDiff !== 0) return incidentDiff
    return a.name < b.name ? -1 : a.name > b.name ? 1 : 0
  })

  return rows
}

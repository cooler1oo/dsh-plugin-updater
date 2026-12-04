/**
 * 持久化「临时勿扰 2 小时」共享契约与纯时间判定函数（shared 层，零外部依赖）。
 */
import { isValidIsoTimestamp } from './policy.ts'

/** 默认临时勿扰时长：2 小时（毫秒）。 */
export const SNOOZE_DURATION_MS = 2 * 60 * 60 * 1000

/** 磁盘持久化的勿扰状态结构（snooze-state.json）。 */
export interface SnoozeState {
  /** 勿扰截止时间（ISO 8601 UTC 字符串）；未开启或已清除时为 null。 */
  snoozeUntil: string | null
}

/** 归一化未知输入为合法 ISO 截止时间；缺失或非法时回退为 null。 */
export function normalizeSnoozeUntil(raw: unknown): string | null {
  if (!isValidIsoTimestamp(raw)) return null
  return raw.trim()
}

/** 归一化整份勿扰状态对象；损坏或非对象输入安全回退为 `{ snoozeUntil: null }`。 */
export function normalizeSnoozeState(raw: unknown): SnoozeState {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return { snoozeUntil: null }
  }
  const obj = raw as Record<string, unknown>
  return { snoozeUntil: normalizeSnoozeUntil(obj.snoozeUntil) }
}

/** 判断勿扰是否在指定时刻仍处于有效期内。 */
export function isSnoozeActive(
  snoozeUntil: string | null | undefined,
  nowMs: number = Date.now(),
): boolean {
  const normalized = normalizeSnoozeUntil(snoozeUntil)
  if (normalized === null) return false
  return Date.parse(normalized) > nowMs
}

/** 返回当前仍在有效期内的勿扰截止时间；已过期或无效时返回 null。 */
export function activeSnoozeUntil(
  snoozeUntil: string | null | undefined,
  nowMs: number = Date.now(),
): string | null {
  const normalized = normalizeSnoozeUntil(snoozeUntil)
  if (normalized === null) return null
  return Date.parse(normalized) > nowMs ? normalized : null
}

/** 计算勿扰剩余分钟数（向上取整，过期或未开启时返回 0）。 */
export function snoozeRemainingMinutes(
  snoozeUntil: string | null | undefined,
  nowMs: number = Date.now(),
): number {
  const active = activeSnoozeUntil(snoozeUntil, nowMs)
  if (active === null) return 0
  return Math.max(1, Math.ceil((Date.parse(active) - nowMs) / 60_000))
}

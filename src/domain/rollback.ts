/**
 * 回退领域规则：可回退版本窗口（复用 src/shared/rollback-policy.ts）与自动回退纯判定。
 *
 * 编排性的回退执行通道与控制器位于 src/app/rollback.ts。
 */
import type { RollbackOption } from '../shared/types.ts'
import {
  ROLLBACK_WINDOW_DAYS,
  ROLLBACK_WINDOW_MS,
  canRollbackEntry,
  rollbackOptions,
} from '../shared/rollback-policy.ts'

export type { RollbackOption }
export {
  ROLLBACK_WINDOW_DAYS,
  ROLLBACK_WINDOW_MS,
  canRollbackEntry,
  rollbackOptions,
}

/**
 * 判断是否应该自动回退：配置允许 + 插件损坏 + 刚刚更新过，三者同时成立。
 */
export function shouldAutoRollback(input: {
  configAllows: boolean
  broken: boolean
  justUpdated: boolean
}): boolean {
  return input.configAllows && input.broken && input.justUpdated
}

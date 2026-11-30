/**
 * 回退。
 *
 * 新版本装坏时退回上一版本。默认需要用户明确确认；只有"新版本完全加载
 * 失败"这种确定坏掉的情况才自动回退，避免静默降级。
 */
import type { Failure } from './updater.ts'

/** 注入点：市场回退接口。 */
export interface RollbackApi {
  /** 回退到上一版本。 */
  rollback(name: string): Promise<{ ok: boolean; message?: string }>
  /** 判断某个插件当前是否加载失败。 */
  isBroken(name: string): Promise<boolean>
}

/** 回退触发来源。 */
export type RollbackTrigger = 'manual' | 'auto'

/** 回退结果。 */
export interface RollbackOutcome {
  name: string
  trigger: RollbackTrigger
  result: 'succeeded' | 'failed' | 'skipped'
  message?: string
  finishedAt: string
}

/**
 * 判断是否应该自动回退。
 * 只有同时满足三条才自动回退，其余一律交给用户决定：
 * 1. 配置开启了自动回退；
 * 2. 插件当前确实加载失败；
 * 3. 刚刚发生过更新（否则可能是本来就坏的老版本）。
 * @param input - 判定所需事实。
 * @returns 是否自动回退。
 */
export function shouldAutoRollback(input: {
  configAllows: boolean
  broken: boolean
  justUpdated: boolean
}): boolean {
  return input.configAllows && input.broken && input.justUpdated
}

/**
 * 执行一次回退。
 * @param api - 市场回退接口。
 * @param name - 包名。
 * @param trigger - 触发来源。
 * @returns 回退结果。
 */
export async function rollbackOne(
  api: RollbackApi,
  name: string,
  trigger: RollbackTrigger,
): Promise<RollbackOutcome> {
  try {
    const done = await api.rollback(name)
    return {
      name, trigger, finishedAt: new Date().toISOString(),
      result: done.ok ? 'succeeded' : 'failed',
      ...(done.message === undefined ? {} : { message: done.message }),
    }
  } catch (error) {
    return {
      name, trigger, finishedAt: new Date().toISOString(), result: 'failed',
      message: error instanceof Error ? error.message : String(error),
    }
  }
}

/**
 * 更新失败后决定下一步：自动回退还是保持现状等用户处理。
 * @param api - 市场回退接口。
 * @param name - 包名。
 * @param failure - 更新失败信息。
 * @param configAllows - 配置是否允许自动回退。
 * @returns 回退结果；不该回退时为 null。
 */
export async function maybeRollbackAfterUpdate(
  api: RollbackApi,
  name: string,
  failure: Failure | undefined,
  configAllows: boolean,
): Promise<RollbackOutcome | null> {
  if (failure === undefined) return null
  const broken = await api.isBroken(name)
  if (!shouldAutoRollback({ configAllows, broken, justUpdated: true })) return null
  return await rollbackOne(api, name, 'auto')
}

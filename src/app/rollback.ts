/**
 * 回退编排模块（app 层）：手动回退、异常自动回退与统一回退执行通道。
 *
 * 「优先市场操作 id 回退 → 市场拒绝或无 id 时直装退回旧版」只在这一处实现，
 * 手动回退与更新失败后的自动回退共用同一条通道。
 */
import type { Failure, RollbackOption } from '../shared/types.ts'
import { eligibleRollbackRecords, rollbackOptions } from '../shared/rollback-policy.ts'
import type { DeferredQueue } from '../domain/deferred.ts'
import type { HistoryEntry, HistoryRepository } from '../domain/history.ts'
import { RESTART_NOTE } from '../domain/history.ts'
import { shouldAutoRollback } from '../domain/rollback.ts'
import { createWriteLock, type WriteLock } from './write-lock.ts'

/** 手动回退撞锁时的友好提示。 */
export const BUSY_ROLLBACK_MESSAGE = '当前正在执行更新或修复，请稍候再回退'

export type { RollbackOption }

/** 注入点：旧式最小回退接口（保留供纯函数单测使用）。 */
export interface RollbackApi {
  /** 回退到上一版本。 */
  rollback(name: string): Promise<{ ok: boolean; message?: string }>
  /** 判断某个插件当前是否加载失败。 */
  isBroken(name: string): Promise<boolean>
}

/** 回退所需的市场窄接口。 */
export interface RollbackMarketPort {
  /** 按市场操作 id 执行回退。 */
  rollback(operationId: string): Promise<{ ok: boolean; message?: string }>
  /** 检测某插件当前是否处于损坏状态（可选，用于异常自动回退）。 */
  isBroken?(name: string): Promise<boolean>
}

/** 回退所需的 pnpm 直装窄接口。 */
export interface RollbackPnpmPort {
  /** 直接把指定包安装到目标版本。 */
  install(name: string, target: string): Promise<{ ok: boolean; detail: string }>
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

/** 回退控制器依赖的外部窄接口。 */
export interface RollbackDeps {
  market: RollbackMarketPort
  pnpm: RollbackPnpmPort
  history: Pick<HistoryRepository, 'entries' | 'markRolledBack' | 'append'>
  /** 延迟队列（可选）：直装回退成功时登记 manual 模式重启待办，挂出顶部一键重启卡片。 */
  deferred?: Pick<DeferredQueue, 'register'>
  /** 可选跨控制器共享写锁；未注入时回退本地锁以兼容既有单测。 */
  writeLock?: WriteLock
  /** 手动回退成功后主动失效本机健康体检缓存（可选）。 */
  invalidateHealth?: () => void
  /** 可选时钟注入（默认系统当前时间），便于按 7 天窗口稳定单测。 */
  now?: () => Date
}

/** 统一回退控制器接口。 */
export interface RollbackController {
  /** 列出某插件的可回退版本（7 天窗口，无近期记录时保留最近一次）。 */
  options(name: string, now?: Date): RollbackOption[]
  /** 手动回退指定插件（可选指定旧版本）。 */
  rollbackManual(name: string, version?: string): Promise<{ ok: boolean; message?: string }>
  /** 更新失败后按配置与健康探针决定是否自动回退。 */
  maybeAutoRollback(input: {
    name: string
    fromVersion: string
    failure: Failure | undefined
    operationId?: string
    configAllows: boolean
  }): Promise<RollbackOutcome | null>
}

/** 唯一回退执行通道：优先市场操作 id，市场拒绝或无 id 时直装退回旧版本。 */
export async function executeRollbackChannel(
  deps: Pick<RollbackDeps, 'market' | 'pnpm'>,
  name: string,
  fromVersion: string,
  operationId?: string,
): Promise<{ ok: boolean; via?: 'market' | 'direct'; message?: string }> {
  if (operationId !== undefined) {
    const viaMarket = await deps.market.rollback(operationId)
    if (viaMarket.ok) return { ...viaMarket, ok: true, via: 'market' }
    if (fromVersion !== '') {
      const direct = await deps.pnpm.install(name, fromVersion)
      return direct.ok
        ? { ok: true, via: 'direct' }
        : { ok: false, message: `${viaMarket.message ?? '市场回退失败'}；直装也失败：${direct.detail}` }
    }
    return viaMarket
  }
  if (fromVersion !== '') {
    const direct = await deps.pnpm.install(name, fromVersion)
    return direct.ok ? { ok: true, via: 'direct' } : { ok: false, message: direct.detail }
  }
  return { ok: false, message: '没有可供回退的恢复点' }
}

/** 执行一次回退（面向 RollbackApi）。 */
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

/** 更新失败后决定下一步：自动回退还是保持现状等用户处理。 */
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

/**
 * 构造统一回退控制器，同时服务于手动回退路由与更新编排中的异常自动回退。
 */
export function createRollbackController(deps: RollbackDeps): RollbackController {
  const nowOf = deps.now ?? (() => new Date())
  const lock = deps.writeLock ?? createWriteLock()
  return {
    options(name: string, now: Date = nowOf()): RollbackOption[] {
      return rollbackOptions(deps.history.entries, name, now)
    },

    async rollbackManual(name: string, version?: string): Promise<{ ok: boolean; message?: string }> {
      const release = lock.tryAcquire()
      if (release === null) return { ok: false, message: BUSY_ROLLBACK_MESSAGE }
      try {
        const eligible = eligibleRollbackRecords(deps.history.entries, name, nowOf())
        const latest = eligible[0]
        const isLatest = version === undefined || version === '' || version === latest?.from
        const targetRecord = isLatest ? latest : eligible.find(h => h.from === version)
        if (targetRecord === undefined) {
          return {
            ok: false,
            message: version === undefined || version === '' ? '没有可供回退的恢复点' : `没有可回退到 ${String(version)} 的成功记录`,
          }
        }

        const done = await executeRollbackChannel(deps, name, targetRecord.from, targetRecord.operationId)
        if (!done.ok) return done

        const viaDirect = done.via === 'direct'
        const to = targetRecord.from
        const finishedAt = new Date().toISOString()
        await deps.history.markRolledBack(targetRecord, to, finishedAt)
        const entry: HistoryEntry = viaDirect
          ? {
              name, from: latest?.to ?? targetRecord.to, to, result: 'succeeded',
              note: `回退，${RESTART_NOTE}`,
              trigger: 'manual', finishedAt, status: 'restart-required', needsRestart: true, installedVersion: to,
            }
          : {
              name, from: latest?.to ?? targetRecord.to, to, result: 'succeeded',
              note: '回退',
              trigger: 'manual', finishedAt, status: 'succeeded', installedVersion: to,
            }
        await deps.history.append(entry)
        if (viaDirect && deps.deferred !== undefined) {
          await deps.deferred.register({ name, target: to, source: 'restart', mode: 'manual' })
        }
        deps.invalidateHealth?.()
        if (viaDirect) {
          return { ok: true, message: to === '' ? `已回退，${RESTART_NOTE}` : `已回退到 ${to}，${RESTART_NOTE}` }
        }
        return { ok: true, message: to === '' ? '已回退' : `已回退到 ${to}` }
      } finally {
        release()
      }
    },

    async maybeAutoRollback(input): Promise<RollbackOutcome | null> {
      if (input.failure === undefined || !input.configAllows || deps.market.isBroken === undefined) return null
      const broken = await deps.market.isBroken(input.name)
      if (!shouldAutoRollback({ configAllows: input.configAllows, broken, justUpdated: true })) return null
      try {
        const done = await executeRollbackChannel(deps, input.name, input.fromVersion, input.operationId)
        return {
          name: input.name,
          trigger: 'auto',
          finishedAt: new Date().toISOString(),
          result: done.ok ? 'succeeded' : 'failed',
          ...(done.message === undefined ? {} : { message: done.message }),
        }
      } catch (error) {
        return {
          name: input.name,
          trigger: 'auto',
          finishedAt: new Date().toISOString(),
          result: 'failed',
          message: error instanceof Error ? error.message : String(error),
        }
      }
    },
  }
}

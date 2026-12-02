/**
 * 回退深模块：可回退版本计算（ADR-0003 7 天窗口）、手动回退与异常自动回退。
 *
 * 「优先市场操作 id 回退 → 市场拒绝或无 id 时直装退回旧版」只在这一处实现，
 * 手动回退与更新失败后的自动回退共用同一条通道。
 */
import type { Failure } from './updater.ts'
import type { HistoryEntry, HistoryRepository } from './history.ts'
import { RESTART_NOTE } from './history.ts'
import type { MarketAdapter, PnpmAdapter } from './adapters.ts'
import type { DeferredQueue } from './deferred.ts'

/** 默认的回退窗口（天）。 */
export const ROLLBACK_WINDOW_DAYS = 7

/** 一天有多少毫秒。 */
const DAY_MS = 24 * 60 * 60 * 1000

/** 一个可回退的版本。 */
export interface RollbackOption {
  /** 旧版本号，也就是那次成功更新之前的版本。 */
  version: string
  /** 那次成功更新的完成时间（ISO 字符串）。 */
  at: string
  /** 市场操作 id；没有时只能走直装。 */
  operationId?: string
}

/** 注入点：旧式最小回退接口（保留供纯函数单测使用）。 */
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

/** 回退控制器依赖的外部适配器。 */
export interface RollbackDeps {
  market: Pick<MarketAdapter, 'rollback' | 'isBroken'>
  pnpm: Pick<PnpmAdapter, 'install'>
  history: Pick<HistoryRepository, 'entries' | 'markRolledBack' | 'append'>
  /** 延迟队列（可选）：直装回退成功时登记 manual 模式重启待办，挂出顶部一键重启卡片。 */
  deferred?: Pick<DeferredQueue, 'register'>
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

/** 解析时间；无法解析时排到最后。 */
function timeOf(iso: string): number {
  const at = Date.parse(iso)
  return Number.isFinite(at) ? at : -Infinity
}

/** 判断是否为回退操作自身产生的记录（含直装回退与重启改口后的回退记录）。 */
function isRollbackRecord(entry: HistoryEntry): boolean {
  return typeof entry.note === 'string' && entry.note.startsWith('回退')
}

/**
 * 统一筛选某插件满足 7 天回退规则的成功记录：
 * 按 finishedAt 显式倒序 + 排除回退记录与已回退记录 + 7 天窗口（无近期记录时保留最近一次）。
 */
function eligibleRollbackRecords(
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

  const cutoff = now.getTime() - days * DAY_MS
  const recent = candidates.filter(entry => timeOf(entry.finishedAt) >= cutoff)
  // 7 天内没有成功记录时保留最近一次，保证至少有一个入口。
  return recent.length > 0 ? recent : candidates.slice(0, 1)
}

/**
 * 判断某条成功记录是否允许显示回退入口（与 rollbackOptions / rollbackManual 共用同一套判定）。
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
  now: Date,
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
  return {
    options(name: string, now: Date = nowOf()): RollbackOption[] {
      return rollbackOptions(deps.history.entries, name, now)
    },

    async rollbackManual(name: string, version?: string): Promise<{ ok: boolean; message?: string }> {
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
      if (viaDirect) {
        return { ok: true, message: to === '' ? `已回退，${RESTART_NOTE}` : `已回退到 ${to}，${RESTART_NOTE}` }
      }
      return { ok: true, message: to === '' ? '已回退' : `已回退到 ${to}` }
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

/**
 * 排队（延迟更新）深协调模块（app 层）。
 *
 * 把 drain 排队判定与收尾结算、跨重启状态机推进、孤儿「重启后生效」记录认领、
 * 防重入控制与触发点收拢到这一处，对外只暴露窄接口。
 * 不依赖 update-flow：跨重启续做通过构造参数中的窄回调注入，构造即可用。
 */
import { findUnresolvedFailures } from '../shared/alerts.ts'
import { compareSemver } from '../shared/policy.ts'
import type {
  DeferredState,
  HistoryEntry,
  Snapshot,
  Trigger,
  UpdateOutcome,
} from '../shared/types.ts'
import type { DeferredQueue, DeferredStore, Verdict } from '../domain/deferred.ts'
import {
  createDeferredQueue,
  drainProbe,
  formatRestartItems,
  progress,
  restartItemsOf,
  restartModeOf,
  verdict,
} from '../domain/deferred.ts'
import type { HistoryRepository } from '../domain/history.ts'
import type { MachineActions } from '../domain/restart-machine.ts'
import { resume, schedule } from '../domain/restart-machine.ts'
import type { UpdaterState } from '../domain/state.ts'
import type { HostActionOptions, HostLifecycleActions } from '../infra/host-actions.ts'
import type { RepairPnpmPort, RepairProfilePort } from './repair.ts'
import { repairRemoved } from './repair.ts'
import { toHistoryEntry } from './updater.ts'

/**
 * 排队登记的存活上限。
 *
 * 市场把更新挂进队列后，等会话让出就会执行；但如果中途 DSH 重启过，
 * 那条操作记录随旧进程一起消失，登记会永远卡住后续更新。
 */
export const STALE_PENDING_MS = 6 * 60 * 60 * 1000

/** 排队判定所需的市场窄端口。 */
export interface DrainMarketPort {
  /** 查询一个市场操作的状态；操作已不存在时返回 null。 */
  operationState(operationId: string): Promise<{ state: string; installedVersion?: string } | null>
  /** 读取市场记录的已装版本表。 */
  installedVersions(): Promise<Record<string, string> | null>
}

/** 协调器所需的市场窄端口。 */
export interface DeferredMarketPort extends DrainMarketPort {
  /** 跑一次检测。 */
  detect(): Promise<Snapshot>
  /** 等宿主 Web 服务就绪。 */
  waitReady(): Promise<boolean>
}

/** 协调器所需的 profile 窄端口。 */
export interface DeferredProfilePort extends RepairProfilePort {
  /** 重启链路需要的宿主动作（含启用插件）。 */
  hostActions(options?: HostActionOptions): HostLifecycleActions
}

/** 排队收尾结算所需的历史写入窄端口。 */
export interface SettleHistoryPort {
  append(entry: HistoryEntry): Promise<HistoryEntry[]>
}

/** 跨重启续做单包更新的窄回调（由构造参数直接注入）。 */
export type DeferredRunUpdate = (
  name: string,
  trigger: Trigger,
) => Promise<{ ok: boolean; message?: string }>

/** 排队收尾时能拿到的判定：成功或失败，调用方已排除继续与等待。 */
export type SettledVerdict = Extract<Verdict, { kind: 'succeeded' | 'failed' }>

/** 单条市场排队结算所需的窄依赖。 */
export interface SettleDrainItemDeps {
  adapters: {
    profile: RepairProfilePort
    pnpm: RepairPnpmPort
  }
  history: SettleHistoryPort
  clear: () => Promise<void>
  onSucceeded?: (name: string, installedVersion?: string | null) => Promise<unknown> | void
  log: (message: string) => void
  /** 可选调用来源标签（例如「守卫」），用于日志区分。 */
  label?: string
}

/** 判定已装版本是否已满足目标版本：target 为空或 SemVer 上 target <= installed 时满足，非法 SemVer 回退精确等值。 */
export function isTargetSatisfied(target: string | null, installed: string): boolean {
  if (target === null) return true
  const cmp = compareSemver(target, installed)
  return cmp === null ? target === installed : cmp <= 0
}

/** 排队结算成功后同步对账内存快照：目标已满足则移除，已有更高目标则原地刷新已装版本。 */
export function reconcileSnapshotAfterDrain(
  state: Pick<UpdaterState, 'snapshot' | 'setSnapshot'>,
  packageName: string,
  installedVersion: string,
): void {
  const items = state.snapshot.items
  if (!items.some((entry) => entry.name === packageName)) return
  const nextItems = items.flatMap((entry) => {
    if (entry.name !== packageName) return [entry]
    if (isTargetSatisfied(entry.target, installedVersion)) return []
    return [{ ...entry, installed: installedVersion }]
  })
  state.setSnapshot({ ...state.snapshot, items: nextItems })
}

function buildSettledEntry(
  pending: Pick<DeferredState, 'packageName' | 'target' | 'from'>,
  decision: SettledVerdict,
  trigger: Trigger,
): HistoryEntry {
  const finishedAt = new Date().toISOString()
  const from = pending.from ?? ''
  const outcome: UpdateOutcome = decision.kind === 'succeeded'
    ? { name: pending.packageName, from, to: decision.to, result: 'succeeded', finishedAt }
    : { name: pending.packageName, from, to: pending.target, result: 'failed', finishedAt, failure: { code: decision.code, message: decision.message } }
  return toHistoryEntry(outcome, trigger)
}

/** 市场排队单条结算的单一权威入口：失败补装 → 写历史 → 清待办 → 成功收口回调 → 写日志，返回实际落盘记录。 */
export async function settleDrainItem(
  deps: SettleDrainItemDeps,
  pending: Pick<DeferredState, 'packageName' | 'target' | 'from'>,
  decision: SettledVerdict,
  trigger: Trigger = 'auto',
): Promise<HistoryEntry> {
  if (decision.kind === 'failed') {
    await repairRemoved(deps.adapters, pending.packageName, pending.from ?? '', deps.log)
  }
  const entry = buildSettledEntry(pending, decision, trigger)
  await deps.history.append(entry)
  await deps.clear()
  if (decision.kind === 'succeeded' && deps.onSucceeded !== undefined) {
    await deps.onSucceeded(pending.packageName, decision.to)
  }
  const suffix = deps.label === undefined ? '' : `（${deps.label}）`
  deps.log(`排队更新收尾${suffix} ${pending.packageName}：${decision.kind}`)
  return entry
}

/**
 * 排队登记的判定：先问市场两问（已装版本、操作状态），再交给统一判定。
 *
 * 守卫与收尾共用这一处：两边拼法一样，改一处漏一处就会一边等一边判丢失。
 * @param market - 市场窄端口（只要两问）。
 * @param pending - 落盘的排队登记。
 * @param now - 当前时间（毫秒）；过期判定用它。
 * @returns 继续、等待、已成功或已失败。
 */
export async function drainDecision(
  market: DrainMarketPort,
  pending: DeferredState,
  now: number = Date.now(),
): Promise<Verdict> {
  const installed = (await market.installedVersions())?.[pending.packageName] ?? null
  const op = await market.operationState(pending.operationId ?? '')
  return verdict(
    pending,
    drainProbe(typeof installed === 'string' ? installed : null, op === null ? null : op.state),
    { now, staleMs: STALE_PENDING_MS },
  )
}

/** 协调器依赖的外部窄端口与运行期上下文。 */
export interface DeferredCoordinatorDeps {
  adapters: {
    market: DeferredMarketPort
    pnpm: RepairPnpmPort
    profile: DeferredProfilePort
  }
  history: Pick<HistoryRepository, 'entries' | 'append' | 'claimRestartPending'>
  state: Pick<UpdaterState, 'config' | 'snapshot' | 'setSnapshot'>
  stores: {
    pending: DeferredStore
    restart: DeferredStore
  }
  /** 可选外部共享队列实例；未传入时由协调器按 stores 自动构造。 */
  queue?: DeferredQueue
  /** 跨重启续做单包更新的窄回调；构造即传入，彻底取代滞后绑定。 */
  runUpdate: DeferredRunUpdate
  /** 跨重启或市场排队收尾成功后的窄回调（默认无操作以兼容旧测试）。 */
  onUpdateSucceeded?: (name: string, installedVersion?: string | null) => Promise<unknown> | void
  /** 当前是否处于持久化临时勿扰期（阻断 settleDrain 与 pending 阶段自动重启，绝不阻断跨重启收尾）。 */
  isSnoozed?: () => boolean
  bootStartedAt: () => string
  log: (message: string) => void
  onError?: (where: string, error: unknown) => void
}

/** 对外暴露的窄协调接口。 */
export interface DeferredCoordinator {
  /** 供更新编排登记与读取待办的统一队列接口。 */
  readonly queue: DeferredQueue
  /** 收尾 drain 排队项（内置防重入与勿扰门控）；返回是否确实落地结算了一条待办。 */
  settleDrain(): Promise<boolean>
  /** 推进跨重启链路（内置防重入与孤儿记录认领）；区分停宿主前与重开后收尾。 */
  advanceRestart(waitForReady?: boolean): Promise<void>
  /** 用户点击一键重启或重试失败待办：绕过 allowRestart 与活跃会话限制直接推进。 */
  forceRestart(): Promise<DeferredState | null>
  /** 清除失败或放弃的重启待办；原本有待办时返回 true。 */
  dismissRestart(): Promise<boolean>
  /** 当前是否有重启待办；调度器据此判断「这批装完了要不要重启」。 */
  restartPending(): Promise<DeferredState | null>
}

/**
 * 构造统一的「排队（延迟更新）」深协调器。
 */
export function createDeferredCoordinator(deps: DeferredCoordinatorDeps): DeferredCoordinator {
  const { adapters, history, state, stores, runUpdate, log } = deps
  const reportError = deps.onError ?? ((where: string, err: unknown) => {
    log(`${where}: ${err instanceof Error ? err.message : String(err)}`)
  })
  const notifySucceeded = async (name: string, installedVersion?: string | null): Promise<void> => {
    if (deps.onUpdateSucceeded === undefined) return
    try {
      await deps.onUpdateSucceeded(name, installedVersion)
    } catch (error) {
      reportError('onUpdateSucceeded', error)
    }
  }

  const queue: DeferredQueue = deps.queue ?? createDeferredQueue({
    drain: stores.pending,
    restart: { register: (pkgName, target, mode) => schedule(stores.restart, pkgName, target, mode) },
  })

  let settling = false
  let advancing = false
  // 认领过的孤儿记录不再重复认领，防止收尾清空待办后反复重启。
  const claimed = new Set<string>()

  const claimOrphan = async (): Promise<void> => {
    if ((await stores.restart.load()) !== null) return
    const claim = history.claimRestartPending(deps.bootStartedAt())
    if (claim === null) return
    const key = `${claim.name}@${claim.target}`
    if (claimed.has(key)) return
    claimed.add(key)
    await schedule(stores.restart, claim.name, claim.target)
    log(`发现 ${key} 已装好但还没重启生效，安排重启 DSH 加载新版本`)
  }

  const buildActions = (): MachineActions => ({
    ...adapters.profile.hostActions({
      restartWhenIdleOnly: () => state.config.restartWhenIdleOnly,
      hideWindowOnRestart: () => state.config.hideWindowOnRestart,
    }),
    runUpdate: async (name: string, target: string) => {
      const inSnapshot = (): boolean => state.snapshot.items.some((item) => item.name === name)
      let detectError: string | null = null
      if (!inSnapshot()) {
        const fresh = await adapters.market.detect()
        detectError = typeof fresh.error === 'string' && fresh.error !== '' ? fresh.error : null
        if (detectError === null) {
          state.setSnapshot(fresh)
        } else {
          log(`跨重启续做检测失败 ${name}：${detectError}`)
        }
      }
      if (!inSnapshot()) {
        const installed = (await adapters.market.installedVersions())?.[name] ?? null
        if (installed !== null && installed === target) {
          const alreadySucceeded = history.entries.some(
            (entry) => entry.name === name && entry.to === target && entry.result === 'succeeded',
          )
          const hasUnresolvedFailure = findUnresolvedFailures(history.entries).some(
            (entry) => entry.name === name,
          )
          if (!alreadySucceeded || hasUnresolvedFailure) {
            await history.append(toHistoryEntry({
              name,
              from: '',
              to: target,
              result: 'succeeded',
              status: 'succeeded',
              finishedAt: new Date().toISOString(),
              note: '重启后已由市场装好',
            }, 'restart-resume'))
          }
          return { ok: true, message: '重启后已由市场装好' }
        }
        if (detectError !== null) {
          return { ok: false, message: `检测失败：${detectError}` }
        }
      }
      const result = await runUpdate(name, 'restart-resume')
      return result.message === undefined ? { ok: result.ok } : { ok: result.ok, message: result.message }
    },
  })

  const logSettled = (saved: DeferredState, settled: DeferredState | null): void => {
    const label = formatRestartItems(saved)
    const phase = settled === null ? 'converged' : settled.phase
    if (phase === 'converged') {
      log(`重启后更新完成并已重新启用：${label}（下次启动 DSH 时加载）`)
      return
    }
    if (phase !== 'pending') {
      log(`重启后更新 ${label}：${phase}${settled?.failure === undefined ? '' : ` ${settled.failure.message}`}`)
    }
  }

  const settleDrain = async (): Promise<boolean> => {
    if (settling) return false
    if (deps.isSnoozed?.() === true) return false
    settling = true
    try {
      const pending = await stores.pending.load()
      if (pending === null) return false
      const decision = await drainDecision(adapters.market, pending)
      if (decision.kind === 'wait' || decision.kind === 'continue') return false
      await settleDrainItem(
        {
          adapters,
          history,
          clear: () => stores.pending.clear(),
          onSucceeded: notifySucceeded,
          log,
        },
        pending,
        decision,
      )
      if (decision.kind === 'succeeded') {
        reconcileSnapshotAfterDrain(state, pending.packageName, decision.to)
      }
      return true
    } catch (error) {
      reportError('settleDrain', error)
      return false
    } finally {
      settling = false
    }
  }

  const advanceRestart = async (waitForReady = false): Promise<void> => {
    if (advancing) return
    advancing = true
    try {
      if (waitForReady) await adapters.market.waitReady()
      let saved = await stores.restart.load()
      if (saved === null) {
        if (!state.config.allowRestart || deps.isSnoozed?.() === true) return
        await claimOrphan()
        saved = await stores.restart.load()
        if (saved === null) return
      }

      // 停宿主前（pending）严格区分手动/自动模式与 allowRestart 开关；
      // 一旦进入非 pending 的跨重启续做阶段（stopping/relaunching/updating/reenabling），
      // 不受 allowRestart 或 manual 拦截，无条件完成收敛与全部插件重新启用。
      if (saved.phase === 'pending') {
        if (restartModeOf(saved) === 'manual') return
        if (!state.config.allowRestart) {
          log(`重启后更新待办（${formatRestartItems(saved)}）：配置禁止自动重启，等你手动重启`)
          return
        }
        if (deps.isSnoozed?.() === true) {
          log(`重启后更新待办（${formatRestartItems(saved)}）：当前处于临时勿扰期，暂停自动重启`)
          return
        }
      }

      const settled = await resume(stores.restart, buildActions())
      if (settled === null || settled.phase === 'converged') {
        for (const item of restartItemsOf(saved)) {
          await notifySucceeded(item.packageName, item.target)
        }
      }
      logSettled(saved, settled)
    } finally {
      advancing = false
    }
  }

  const forceRestart = async (): Promise<DeferredState | null> => {
    if (advancing) return await stores.restart.load()
    advancing = true
    try {
      let saved = await stores.restart.load()
      if (saved === null) return null
      if (saved.phase === 'failed') {
        saved = progress(saved, 'pending', { failure: undefined })
        await stores.restart.save(saved)
      }
      const settled = await resume(stores.restart, buildActions(), { ignoreActiveSessions: true })
      if (settled === null || settled.phase === 'converged') {
        for (const item of restartItemsOf(saved)) {
          await notifySucceeded(item.packageName, item.target)
        }
      }
      logSettled(saved, settled)
      return settled
    } finally {
      advancing = false
    }
  }

  const dismissRestart = async (): Promise<boolean> => {
    const saved = await stores.restart.load()
    if (saved === null) return false
    if (saved.phase !== 'failed' && saved.phase !== 'pending') return false
    await stores.restart.clear()
    log(`已清除重启待办：${formatRestartItems(saved)}`)
    return true
  }

  return {
    queue,
    settleDrain,
    advanceRestart,
    forceRestart,
    dismissRestart,
    restartPending() {
      return stores.restart.load()
    },
  }
}

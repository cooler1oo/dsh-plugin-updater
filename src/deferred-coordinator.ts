/**
 * 排队（延迟更新）深协调模块。
 *
 * 把 drain 排队收尾、跨重启状态机推进、孤儿「重启后生效」记录认领、
 * 防重入控制与触发点收拢到这一处，对外只暴露窄接口。
 */
import type { Adapters } from './adapters.ts'
import type { DeferredQueue, DeferredStore } from './deferred.ts'
import { createDeferredQueue } from './deferred.ts'
import type { HistoryEntry, HistoryRepository, Trigger } from './history.ts'
import type { MachineActions } from './restart-machine.ts'
import { resume, schedule } from './restart-machine.ts'
import type { UpdaterState } from './state.ts'
import type { RunOutcome } from './update-flow.ts'
import { drainDecision, repairRemoved, settleDeferred } from './update-flow.ts'

/** 协调器依赖的外部适配器与运行期上下文。 */
export interface DeferredCoordinatorDeps {
  adapters: Pick<Adapters, 'market' | 'pnpm' | 'profile'>
  history: Pick<HistoryRepository, 'entries' | 'append' | 'claimRestartPending'>
  state: Pick<UpdaterState, 'config' | 'snapshot' | 'setSnapshot' | 'setHistory'>
  stores: {
    pending: DeferredStore
    restart: DeferredStore
  }
  bootStartedAt: () => string
  log: (message: string) => void
  onError?: (where: string, error: unknown) => void
}

/** 对外暴露的窄协调接口。 */
export interface DeferredCoordinator {
  /** 供更新编排登记与读取待办的统一队列接口。 */
  readonly queue: DeferredQueue
  /** 绑定更新编排函数（避免与 createRunUpdate 环形初始化）。 */
  bindRunUpdate(fn: (name: string, trigger: Trigger) => Promise<RunOutcome>): void
  /** 收尾 drain 排队项（内置防重入）；返回是否确实落地结算了一条待办。 */
  settleDrain(): Promise<boolean>
  /** 推进跨重启链路（内置防重入与孤儿记录认领）。 */
  advanceRestart(waitForReady?: boolean): Promise<void>
  /** 更新完成后统一判断是否触发重启推进。 */
  onUpdateResult(result: { needsRestart?: boolean }): void
  /** 当前是否有重启待办；有则自动更新必须让路，否则待办没执行时会把别的插件也装一遍。 */
  restartPending(): Promise<{ packageName: string; target: string } | null>
}

/**
 * 构造统一的「排队（延迟更新）」深协调器。
 */
export function createDeferredCoordinator(deps: DeferredCoordinatorDeps): DeferredCoordinator {
  const { adapters, history, state, stores, log } = deps
  const reportError = deps.onError ?? ((where: string, err: unknown) => {
    log(`${where}: ${err instanceof Error ? err.message : String(err)}`)
  })

  const queue: DeferredQueue = createDeferredQueue({
    drain: stores.pending,
    restart: { register: (pkgName, target) => schedule(stores.restart, pkgName, target) },
  })

  let runUpdateFn: ((name: string, trigger: Trigger) => Promise<RunOutcome>) | null = null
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

  const settleDrain = async (): Promise<boolean> => {
    if (settling) return false
    settling = true
    try {
      const pending = await stores.pending.load()
      if (pending === null) return false
      const decision = await drainDecision(adapters.market, pending)
      if (decision.kind === 'wait' || decision.kind === 'continue') return false
      if (decision.kind === 'failed') {
        await repairRemoved(adapters, pending.packageName, pending.from ?? '', log)
      }
      const next: HistoryEntry[] = await settleDeferred(
        { load: async () => history.entries, append: (e) => history.append(e), replace: async () => undefined },
        pending,
        decision,
      )
      state.setHistory(next)
      await stores.pending.clear()
      log(`排队更新收尾 ${pending.packageName}：${decision.kind}`)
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
      if (!state.config.allowRestart) {
        const blocked = await stores.restart.load()
        if (blocked !== null) {
          log(`重启后更新待办（${blocked.packageName}@${blocked.target}）：配置禁止自动重启，等你手动重启`)
        }
        return
      }
      if ((await stores.restart.load()) === null) await claimOrphan()
      const saved = await stores.restart.load()
      if (saved === null) return
      const actions: MachineActions = {
        ...adapters.profile.hostActions({
          restartWhenIdleOnly: () => state.config.restartWhenIdleOnly,
          hideWindowOnRestart: () => state.config.hideWindowOnRestart,
        }),
        runUpdate: async (name: string) => {
          const inSnapshot = (): boolean => state.snapshot.items.some((item) => item.name === name)
          if (!inSnapshot()) state.setSnapshot(await adapters.market.detect())
          if (!inSnapshot()) {
            const installed = (await adapters.market.installedVersions())?.[name] ?? null
            if (installed !== null && installed === saved.target) {
              return { ok: true, message: '重启后已由市场装好' }
            }
          }
          if (runUpdateFn === null) return { ok: false, message: '更新编排未绑定' }
          const result = await runUpdateFn(name, 'restart-resume')
          return result.message === undefined ? { ok: result.ok } : { ok: result.ok, message: result.message }
        },
      }
      const settled = await resume(stores.restart, actions)
      const phase = settled === null ? 'converged' : settled.phase
      if (phase === 'converged') {
        log(`重启后更新完成并已重新启用：${saved.packageName}@${saved.target}（下次启动 DSH 时加载）`)
        return
      }
      if (phase !== 'pending') {
        log(`重启后更新 ${saved.packageName}@${saved.target}：${phase}${settled?.failure === undefined ? '' : ` ${settled.failure.message}`}`)
      }
    } finally {
      advancing = false
    }
  }

  return {
    queue,
    bindRunUpdate(fn) {
      runUpdateFn = fn
    },
    settleDrain,
    advanceRestart,
    onUpdateResult(result) {
      if (result.needsRestart === true && state.config.allowRestart) {
        void advanceRestart(false).catch((error: unknown) => { reportError('restart-trigger', error) })
      }
    },
    restartPending() {
      return stores.restart.load()
    },
  }
}

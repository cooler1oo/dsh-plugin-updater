/**
 * 重启链路的推进入口（从 index 抽出来的可测部件）。
 *
 * 触发时机有两个：插件刚排入重启待办、宿主启动。两者做的事一样——
 * 读落盘待办 → 有会话就等 → 没有就停宿主并拉起 → 新进程里续做更新与重新启用。
 */
import type { DeferredStore } from './deferred.ts'
import type { HostActionOptions } from './host-actions.ts'
import type { MachineActions } from './restart-machine.ts'
import type { RunOutcome } from './update-flow.ts'
import type { Snapshot } from './types.ts'
import type { Trigger } from './history.ts'
import type { UpdaterConfig } from './config.ts'
import { resume, schedule } from './restart-machine.ts'
import { claimRestartPending } from './history.ts'
import type { HistoryEntry } from './history.ts'

/** 推进重启链路所需的全部外部依赖。 */
export interface RestartResumeDeps {
  /** 重启待办的落盘存储。 */
  store: DeferredStore
  /** 当前配置（每次读，用户可能中途改）。 */
  config: () => UpdaterConfig
  /** 宿主动作工厂（停宿主、拉起、启用插件等）。 */
  hostActions: (options: HostActionOptions) => MachineActions
  /** 当前快照里是否已经有这个插件。 */
  snapshotHas: (name: string) => boolean
  /** 重新检测一次快照。 */
  detect: () => Promise<Snapshot>
  /** 写入新快照。 */
  setSnapshot: (snapshot: Snapshot) => void
  /** 市场记录的已装版本表；拿不到为 null。 */
  installedVersions: () => Promise<Record<string, string> | null>
  /** 走正常的更新编排（含直装兜底）。 */
  runUpdate: (name: string, trigger: Trigger) => Promise<RunOutcome>
  /** 历史记录（用来认领旧版本留下的、没人推的「重启后生效」）。 */
  history: () => HistoryEntry[]
  /** 本次宿主进程启动时间（ISO）。 */
  bootStartedAt: () => string
  /** 等宿主 Web 服务就绪。 */
  waitReady: () => Promise<boolean>
  /** 日志出口。 */
  log: (message: string) => void
}

/**
 * 造一个「推进重启链路」的函数；同一时刻只允许一个实例在跑。
 * @param deps - 外部依赖。
 * @returns 推进函数：waitForReady 为 true 时先等宿主就绪（启动时用）。
 */
export function createRestartResume(deps: RestartResumeDeps): (waitForReady?: boolean) => Promise<void> {
  let running = false
  // 认领过的记录不再认领：否则收尾清空待办后，同一轮巡查会把它重新排上、反复重启。
  const claimed = new Set<string>()
  const claimOrphan = async (): Promise<void> => {
    if ((await deps.store.load()) !== null) return
    const claim = claimRestartPending(deps.history(), deps.bootStartedAt())
    if (claim === null) return
    const key = `${claim.name}@${claim.target}`
    if (claimed.has(key)) return
    claimed.add(key)
    await schedule(deps.store, claim.name, claim.target)
    deps.log(`发现 ${key} 已装好但还没重启生效，安排重启 DSH 加载新版本`)
  }
  return async (waitForReady = false) => {
    if (running) return
    running = true
    try {
      if (waitForReady) await deps.waitReady()
      if (!deps.config().allowRestart) {
        const blocked = await deps.store.load()
        if (blocked !== null) {
          deps.log(`重启后更新待办（${blocked.packageName}@${blocked.target}）：配置禁止自动重启，等你手动重启`)
        }
        return
      }
      if ((await deps.store.load()) === null) await claimOrphan()
      const saved = await deps.store.load()
      if (saved === null) return
      const actions: MachineActions = {
        ...deps.hostActions({
          restartWhenIdleOnly: () => deps.config().restartWhenIdleOnly,
          hideWindowOnRestart: () => deps.config().hideWindowOnRestart,
        }),
        // 续跑时的更新走同一条路径：市场失败仍有直装兜底。
        runUpdate: async (name: string) => {
          // 启动瞬间快照还是空的，先拉一次，否则会被当成「不在可更新列表」。
          const inSnapshot = (): boolean => deps.snapshotHas(name)
          if (!inSnapshot()) deps.setSnapshot(await deps.detect())
          // 市场可能已经趁启动把事情做完：版本对上就算完成，别再去点一次。
          if (!inSnapshot()) {
            const installed = (await deps.installedVersions())?.[name] ?? null
            if (installed !== null && installed === saved.target) return { ok: true, message: '重启后已由市场装好' }
          }
          const result = await deps.runUpdate(name, 'restart-resume')
          return result.message === undefined ? { ok: result.ok } : { ok: result.ok, message: result.message }
        },
      }
      const settled = await resume(deps.store, actions)
      const phase = settled === null ? 'converged' : settled.phase
      if (phase === 'converged') {
        deps.log(`重启后更新完成并已重新启用：${saved.packageName}@${saved.target}（下次启动 DSH 时加载）`)
        return
      }
      // pending 只是「在等会话结束」，每轮巡查都会经过一次，不该每 30 秒刷一条日志。
      if (phase !== 'pending') {
        deps.log(`重启后更新 ${saved.packageName}@${saved.target}：${phase}${settled?.failure === undefined ? '' : ` ${settled.failure.message}`}`)
      }
    } finally {
      running = false
    }
  }
}

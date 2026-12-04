/**
 * 单插件更新编排（app 层）。
 *
 * 只决定顺序：走市场还是 pnpm 直装、什么时候快照/恢复 bundles、
 * 什么时候排队重启、写什么历史。仅依赖按需窄端口，不再依赖整包宽 Adapters。
 */
import type { HistoryEntry, Trigger, UpdateItem, UpdateOutcome } from '../shared/types.ts'
import type { DeferredQueue } from '../domain/deferred.ts'
import { outcome as classifyFailure } from '../domain/failure.ts'
import { RESTART_NOTE } from '../domain/history.ts'
import type { UpdaterState } from '../domain/state.ts'
import { logInfo } from '../infra/log.ts'
import type { ConfigFile } from '../infra/profile-file.ts'
import { applyExemption } from '../infra/profile-file.ts'
import type { DrainMarketPort, SettleHistoryPort } from './deferred-coordinator.ts'
import { drainDecision, settleDrainItem } from './deferred-coordinator.ts'
import type { RepairPnpmPort, RepairProfilePort } from './repair.ts'
import { repairRemoved } from './repair.ts'
import type { RollbackController } from './rollback.ts'
import { createRollbackController } from './rollback.ts'
import { toHistoryEntry } from './updater.ts'

export { toHistoryEntry }

/** 更新编排所需的市场窄端口。 */
export interface UpdateFlowMarketPort extends DrainMarketPort {
  /** 触发一个插件的更新并等到终态。 */
  update(item: UpdateItem): Promise<UpdateOutcome>
  /** 回退到某次更新前的恢复点。 */
  rollback(operationId: string): Promise<{ ok: boolean; message?: string }>
  /** 检测某插件当前是否处于损坏状态（可选，用于异常自动回退）。 */
  isBroken?(name: string): Promise<boolean>
}

/** 更新编排所需的 pnpm 窄端口。 */
export interface UpdateFlowPnpmPort extends RepairPnpmPort {
  /** 清理损坏残留目录后重新直装（可选）。 */
  reinstall?(name: string, target: string): Promise<{ ok: boolean; detail: string }>
}

/** 更新编排所需的 profile 窄端口。 */
export interface UpdateFlowProfilePort extends RepairProfilePort {
  /** `pnpm-workspace.yaml` 的读写句柄（写发布年龄豁免）。 */
  workspaceFile(): ConfigFile | null
  /** 候选 profile 目录，用于失败时说明找过哪里。 */
  profileDirs(): string[]
  /** 读出 `dsh.profile.bundles`。 */
  readBundles(): string[] | null
  /** 补回被市场摘掉的 bundles。 */
  restoreBundles(expected: string[], skip?: string): boolean
  /** 停用插件。 */
  disablePlugin(name: string): Promise<{ ok: boolean; message?: string }>
}

/** 编排所需的全部外部窄依赖。 */
export interface UpdateFlowDeps {
  state: Pick<UpdaterState, 'config' | 'snapshot' | 'setSnapshot'>
  market: UpdateFlowMarketPort
  pnpm: UpdateFlowPnpmPort
  profile: UpdateFlowProfilePort
  history: SettleHistoryPort
  /** 延迟更新队列：drain 与 restart 登记走同一个接口。 */
  deferred: DeferredQueue
  /** 统一回退控制器（可选，未注入时内部按当前窄端口构造）。 */
  rollback?: Pick<RollbackController, 'maybeAutoRollback'>
  /** 排队守卫结算为成功后的窄回调（用于清理策略与失效本机健康缓存）。 */
  onUpdateSucceeded?: (name: string, installedVersion?: string | null) => Promise<unknown> | void
  /** 日志出口；测试里换成 no-op。 */
  log?: (message: string) => void
}

/**
 * 一次更新返回给调用方的结构化结果。
 *
 * 它就是写进历史的那条记录（同一份 outcome、同一组字段名），
 * 额外只带三个调用方要用的控制位，调用方不用再解释失败码。
 */
export interface RunOutcome extends HistoryEntry {
  /** 这次更新是否成功。 */
  ok: boolean
  /** 本轮是否该停下，不再尝试其它插件。 */
  halted?: boolean
  /** 给界面看的一句话。 */
  message?: string
}

/** 更新一个插件的编排入口。 */
export type RunUpdate = (name: string, trigger?: Trigger) => Promise<RunOutcome>

/**
 * 构造更新编排函数。
 *
 * @param deps - 状态、按需窄端口、排队与重启队列。
 * @returns 编排函数。
 */
export function createRunUpdate(deps: UpdateFlowDeps): RunUpdate {
  const { state, market, pnpm, profile, history, deferred } = deps
  const log = deps.log ?? logInfo
  const rollbackController: Pick<RollbackController, 'maybeAutoRollback'> = deps.rollback ?? createRollbackController({
    market,
    pnpm,
    history: {
      entries: [],
      markRolledBack: async () => [],
      append: (entry) => history.append(entry),
    },
    deferred,
  })

  return async (name, trigger = 'manual') => {
    const startedAt = Date.now()
    const item = state.snapshot.items.find(entry => entry.name === name)
    if (item === undefined) {
      const outcome: UpdateOutcome = { name, from: '', to: '', result: 'skipped', finishedAt: new Date().toISOString() }
      return { ...toHistoryEntry(outcome, trigger, Date.now() - startedAt), ok: false, message: '该插件不在可更新列表中' }
    }

    // 上一轮触发后市场还在排队：再点也是被拒，直接告诉用户等它。
    // 但如果这条登记已经很旧（市场进程重启过、操作早就没了），就不再拦着。
    const queued = await deferred.drain()
    if (queued !== null) {
      // 登记里存的是市场操作 id：问市场这条操作还在不在、版本有没有装上。
      const decision = await drainDecision(market, queued)
      if (decision.kind === 'wait' || decision.kind === 'continue') {
        const message = `${queued.packageName} 仍在排队（${queued.note ?? ''}），等它完成后再更新其它插件`
        const outcome: UpdateOutcome = {
          name, from: item.installed, to: item.target ?? item.installed,
          result: 'deferred', note: message, finishedAt: new Date().toISOString(),
        }
        return { ...toHistoryEntry(outcome, trigger, Date.now() - startedAt), ok: false, halted: true, message }
      }
      // 判定已经落地：复用延迟协调器的单一权威结算入口（补装、写历史、清待办、成功收口回调），再放行本轮。
      await settleDrainItem(
        {
          adapters: { profile, pnpm },
          history,
          clear: () => deferred.drop(),
          onSucceeded: deps.onUpdateSucceeded === undefined
            ? undefined
            : async (pkgName, version) => {
                try {
                  await deps.onUpdateSucceeded?.(pkgName, version)
                } catch (error) {
                  log(`排队收尾回调失败 ${pkgName}：${error instanceof Error ? error.message : String(error)}`)
                }
              },
          log,
          label: '守卫',
        },
        queued,
        decision,
      )
      if (decision.kind === 'succeeded') {
        state.setSnapshot({
          ...state.snapshot,
          items: state.snapshot.items.filter(entryItem => entryItem.name !== queued.packageName),
        })
        if (queued.packageName === name) {
          const outcome: UpdateOutcome = {
            name,
            from: queued.from ?? item.installed,
            to: decision.to,
            result: 'succeeded',
            note: '排队中的更新已由市场完成',
            finishedAt: new Date().toISOString(),
          }
          return {
            ...toHistoryEntry(outcome, trigger, Date.now() - startedAt),
            ok: true,
            message: outcome.note,
          }
        }
      }
    }

    // 暂缓版本必须先写进 profile 的 minimumReleaseAgeExclude，否则市场一定会
    // 以 UPDATE_REJECTED 拒绝；失败原因要落日志，不能再静默吞掉。
    if (item.held && item.target !== null) {
      const file = profile.workspaceFile()
      if (file === null) {
        log(`豁免跳过 ${name}@${item.target}：找不到 pnpm-workspace.yaml（候选 ${profile.profileDirs().join(' | ')}）`)
      } else {
        const merged = applyExemption(file, name, item.target)
        log(`豁免 ${name}@${item.target}：changed=${String(merged.changed)}${merged.reason === undefined ? '' : ` reason=${merged.reason}`}`)
      }
    }

    // 市场更新失败后会还原 package.json，却不还原它自己摘掉的 bundles：插件会
    // 因此从"启用"变成"停用"。先留一份快照，失败后补回去。
    const bundlesBefore = profile.readBundles()
    // 直装优先：市场的更新会把整棵树重链一遍，撞上运行中的 DSH 就失败并把目录清空。
    let outcome: UpdateOutcome
    const direct = item.target === null || !state.config.preferDirect ? null : await pnpm.install(name, item.target)
    if (direct !== null && direct.ok) {
      log(`直装 ${name}@${item.target}：${direct.detail}`)
      outcome = {
        name, from: item.installed, to: item.target ?? item.installed, result: 'succeeded',
        // 文件换了，但正在运行的宿主还是旧代码：重启才算真正装上。
        status: 'restart-required', note: `已覆盖安装，${RESTART_NOTE}`, finishedAt: new Date().toISOString(),
      }
    } else if (direct !== null && classifyFailure({ code: 'DIRECT_FAILED', message: direct.detail }) === 'restart') {
      log(`直装 ${name}@${item.target} 文件被占用，直接排入重启队列：${direct.detail}`)
      await profile.disablePlugin(name)
      outcome = {
        name,
        from: item.installed,
        to: item.target ?? item.installed,
        result: 'failed',
        status: 'restart-required',
        failure: { code: 'DIRECT_FAILED', message: direct.detail },
        finishedAt: new Date().toISOString(),
      }
    } else {
      if (direct !== null) log(`直装 ${name}@${item.target} 失败，转市场：${direct.detail}`)
      outcome = await market.update(item)
    }

    // 市场把这次更新挂进 drain 队列等会话让出：这不是失败，也不能算完成。
    // 记下操作 id，等下一个插件启动时再去看它到底有没有装成。
    if (outcome.result === 'deferred') {
      if (outcome.operationId !== undefined) {
        try {
          await deferred.register({
            name, target: outcome.to, source: 'drain',
            operationId: outcome.operationId, from: outcome.from, note: outcome.note ?? '',
          })
        } catch (error) {
          // 市场已经把操作排进队列，落盘失败只损失"重启后收尾"；抛穿会让本轮历史也不写。
          // save 本身仍然要抛：重启协调器需要知道落盘失败。
          log(`排队登记落盘失败：${name}@${outcome.to}（${error instanceof Error ? error.message : String(error)}）`)
        }
      }
      log(`排队 ${name}：${outcome.note ?? ''}`)
      return {
        ...toHistoryEntry(outcome, trigger, Date.now() - startedAt),
        ok: true,
        halted: true,
        message: outcome.note ?? '已排队，稍后自动执行',
      }
    }

    // 市场失败后按分类兜底：市场会把几乎整个 node_modules 重装一遍，撞上运行中
    // 进程占用的原生模块就改名失败，直装只动有变化的包。
    let final: UpdateOutcome = outcome
    const action = classifyFailure(outcome.failure)
    if (outcome.result === 'failed' && item.target !== null && action === 'reinstall' && pnpm.reinstall !== undefined) {
      // 目录残留或包损坏：仅通过带安全边界校验的清理重装通道恢复，避免普通覆盖再撞 ENOTEMPTY。
      const rebuilt = await pnpm.reinstall(name, item.target)
      log(`清理并重新直装 ${name}@${item.target}：${rebuilt.ok ? '成功' : '失败'} ${rebuilt.detail}`)
      if (rebuilt.ok) {
        final = {
          name, from: outcome.from, to: item.target, result: 'succeeded',
          status: 'restart-required', note: `原目录损坏，已清理残留并重新直装，${RESTART_NOTE}`,
          finishedAt: new Date().toISOString(),
          ...(outcome.operationId === undefined ? {} : { operationId: outcome.operationId }),
        }
      }
    } else if (outcome.result === 'failed' && item.target !== null && action !== 'restart' && action !== 'reinstall') {
      const directFallback = await pnpm.install(name, item.target)
      log(`pnpm 直装兜底 ${name}@${item.target}：${directFallback.ok ? '成功' : '失败'} ${directFallback.detail}`)
      if (directFallback.ok) {
        final = {
          name, from: outcome.from, to: item.target, result: 'succeeded',
          status: 'restart-required', note: `市场通道失败，已用 pnpm 直装，${RESTART_NOTE}`,
          finishedAt: new Date().toISOString(),
          ...(outcome.operationId === undefined ? {} : { operationId: outcome.operationId }),
        }
      }
    }

    // 若配置开启自动回退且更新失败后检测到插件处于损坏状态，统一经 RollbackController 触发自动回退。
    if (final.result === 'failed' && state.config.autoRollback) {
      const autoRolled = await rollbackController.maybeAutoRollback({
        name,
        fromVersion: item.installed,
        failure: final.failure,
        operationId: final.operationId,
        configAllows: state.config.autoRollback,
      })
      if (autoRolled !== null) {
        log(`异常自动回退 ${name}：${autoRolled.result}${autoRolled.message === undefined ? '' : ` ${autoRolled.message}`}`)
        if (autoRolled.result === 'succeeded') {
          final = { ...final, note: `更新失败且插件损坏，已自动回退到 ${item.installed || '上一版本'}` }
        }
      }
    }

    // 失败后插件可能整个消失（依赖行与目录都被市场删掉）：按原版本装回去。
    if (final.result !== 'succeeded') await repairRemoved({ profile, pnpm }, name, item.installed, log)

    const entry = toHistoryEntry(final, trigger, Date.now() - startedAt)

    // 需要重启才能继续的插件必须保持"停用"：占着文件的正是它自己，重新启用
    // 等于把文件又锁上，重启后照样改不了名。
    const pendingRestart = entry.status === 'restart-required'
    let restartMessage = '插件被占用，已排入重启后更新队列'
    if (pendingRestart) {
      // 一批更新里可能好几个插件都要重启才生效；待办只用来标记「这批装完要重启一次」，
      // 不覆盖记录里的提示，也不因为已有待办就丢掉本次更新。
      await deferred.register({ name, target: item.target ?? '', source: 'restart', mode: trigger === 'auto' ? 'auto' : 'manual' })
      restartMessage = trigger === 'auto'
        ? '已安装，等本批全部更新完成后统一重启 DSH 加载新版本'
        : '已安装，请点击顶部「立即重启 DSH」生效'
    }

    await history.append(entry)

    // 市场失败后会留下"插件被摘掉 bundles"的现场（表现为"停用"）：有用快照就补回去。
    if (bundlesBefore !== null && profile.restoreBundles(bundlesBefore, pendingRestart ? name : undefined)) {
      log(`补回被市场摘掉的 bundles：${name}`)
    }

    if (final.result === 'succeeded') {
      // 快照里的这一项已经过时：不删掉，界面会一直显示「可更新」。
      state.setSnapshot({ ...state.snapshot, items: state.snapshot.items.filter(entryItem => entryItem.name !== name) })
      // 更新成功但需要重启：先继续装同一批里的其它插件，整批装完再统一重启。
      if (pendingRestart) {
        return { ...entry, ok: true, message: restartMessage }
      }
      return entry.note === undefined
        ? { ...entry, ok: true }
        : { ...entry, ok: true, message: entry.note }
    }
    if (pendingRestart) {
      // 这次没装成、只能重启后由重启链路续做：市场同一时刻只允许一个更新，本轮先停。
      return { ...entry, ok: false, halted: true, message: '需要重启 DSH 后才能替换被占用的插件文件' }
    }
    // 市场忙属于"稍后再来"，不是这次插件的问题，别把整轮都记成失败。
    return {
      ...entry,
      ok: false,
      message: final.failure?.message ?? '更新失败',
      halted: entry.status === 'retryable',
    }
  }
}

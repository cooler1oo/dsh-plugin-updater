/**
 * 更新编排。
 *
 * 只决定顺序：走市场还是 pnpm 直装、什么时候快照/恢复 bundles、
 * 什么时候排队重启、写什么历史。外部副作用全部在四个适配器里。
 */
import type { Adapters } from './adapters.ts'
import type { HistoryEntry, Trigger } from './history.ts'
import { RESTART_NOTE } from './history.ts'
import type { UpdaterState } from './state.ts'
import type { UpdateOutcome, UpdateStatus } from './updater.ts'
import type { DeferredQueue, DeferredState, Verdict } from './deferred.ts'
import { drainProbe, verdict } from './deferred.ts'
import { applyExemption } from './exemption.ts'
import { statusOf } from './updater.ts'
import { outcome as classifyFailure } from './failure.ts'
import type { RollbackController } from './rollback.ts'
import { createRollbackController } from './rollback.ts'
import { logInfo } from './log.ts'

/**
 * 排队登记的存活上限。
 *
 * 市场把更新挂进队列后，等会话让出就会执行；但如果中途 DSH 重启过，
 * 那条操作记录随旧进程一起消失，登记会永远卡住后续更新。
 */
export const STALE_PENDING_MS = 6 * 60 * 60 * 1000

/** 编排所需的全部外部依赖。 */
export interface UpdateFlowDeps extends Adapters {
  state: UpdaterState
  /** 延迟更新队列：drain 与 restart 登记走同一个接口。 */
  deferred: DeferredQueue
  /** 统一回退控制器（可选，未注入时内部按当前适配器构造）。 */
  rollback?: Pick<RollbackController, 'maybeAutoRollback'>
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
 * 把一次市场结果固定成对外结论。
 *
 * 控制台历史与返回值都从这里取字段，名字只有这一处定义。
 * @param outcome - 编排得到的最终结果。
 * @param trigger - 谁触发的。
 * @param durationMs - 本次编排耗时；排队收尾这类跨进程场景没有。
 * @returns 可直接写历史的条目。
 */
export function toHistoryEntry(outcome: UpdateOutcome, trigger: Trigger, durationMs?: number): HistoryEntry {
  const status: UpdateStatus = outcome.status ?? statusOf(outcome)
  const action = outcome.result === 'failed' ? classifyFailure(outcome.failure) : undefined
  return {
    ...outcome,
    trigger,
    status,
    failureCode: outcome.failure?.code,
    ...(action === undefined ? {} : { action }),
    needsRestart: status === 'restart-required',
    installedVersion: outcome.result === 'succeeded' ? outcome.to : outcome.from,
    ...(durationMs === undefined ? {} : { durationMs }),
  }
}

/** 排队收尾时能拿到的判定：成功或失败，调用方已排除继续与等待。 */
type SettledVerdict = Extract<Verdict, { kind: 'succeeded' | 'failed' }>

/**
 * 排队收尾：把一次延迟更新的判定写成历史。
 *
 * 与 run 共用 toHistoryEntry，控制台读到的记录与返回值是同一种。
 * @param deps - 只要历史适配器。
 * @param pending - 落盘的排队登记事实。
 * @param decision - verdict 给出的判定（继续/等待由调用方先挡掉）。
 * @param trigger - 谁触发的。
 * @returns 新的完整历史。
 */
export async function settleDeferred(
  history: UpdateFlowDeps['history'],
  pending: Pick<DeferredState, 'packageName' | 'target' | 'from'>,
  decision: SettledVerdict,
  trigger: Trigger = 'auto',
): Promise<HistoryEntry[]> {
  const finishedAt = new Date().toISOString()
  const from = pending.from ?? ''
  const outcome: UpdateOutcome = decision.kind === 'succeeded'
    ? { name: pending.packageName, from, to: decision.to, result: 'succeeded', finishedAt }
    : {
        name: pending.packageName,
        from,
        to: pending.target,
        result: 'failed',
        finishedAt,
        failure: { code: decision.code, message: decision.message },
      }
  return await history.append(toHistoryEntry(outcome, trigger))
}

/**
 * 排队登记的判定：先问市场两问（已装版本、操作状态），再交给统一判定。
 *
 * 守卫与收尾共用这一处：两边拼法一样，改一处漏一处就会一边等一边判丢失。
 * @param market - 市场适配器（只要两问）。
 * @param pending - 落盘的排队登记。
 * @param now - 当前时间（毫秒）；过期判定用它。
 * @returns 继续、等待、已成功或已失败。
 */
export async function drainDecision(
  market: Pick<Adapters['market'], 'installedVersions' | 'operationState'>,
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

/**
 * 市场失败后可能把插件连依赖行和 node_modules 一起删掉：实测 dsh-connect-workbuddy
 * 在关机时执行排队更新，失败后依赖、bundles、目录全没了，市场只留一条 broken 记录。
 * 这里按原版本用 pnpm 装回去（pnpm add 会同时写回依赖行）。
 * @param deps - 只用 profile 与 pnpm 两个适配器。
 * @param name - 包名。
 * @param from - 更新前装着的版本；拿不到就不动，避免装错版本。
 * @param log - 日志出口。
 * @returns 是否真的补装过。
 */
export async function repairRemoved(
  deps: Pick<Adapters, 'profile' | 'pnpm'>,
  name: string,
  from: string | null,
  log: (message: string) => void = logInfo,
): Promise<boolean> {
  if (from === null || from === '') return false
  if (deps.profile.readDependency(name) !== null && deps.profile.hasPackage(name)) return false
  const back = await deps.pnpm.install(name, from)
  log(`补回被市场删掉的插件 ${name}@${from}：${back.ok ? '成功' : '失败'} ${back.detail}`)
  return back.ok
}

/**
 * 构造更新编排函数。
 *
 * @param deps - 状态、四类适配器、排队与重启队列。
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
      // 判定已经落地：守卫直接 drop 会让这条更新永久没有记录（收尾要等下一轮巡查），
      // 所以按 index 收尾同样的语义先补记忆与失败补装，再放行本轮。
      if (decision.kind === 'failed') await repairRemoved({ profile, pnpm }, queued.packageName, queued.from ?? '', log)
      await settleDeferred(history, queued, decision)
      await deferred.drop()
      log(`排队更新收尾（守卫）：${queued.packageName} ${decision.kind}`)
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
      const direct = await pnpm.install(name, item.target)
      log(`pnpm 直装兜底 ${name}@${item.target}：${direct.ok ? '成功' : '失败'} ${direct.detail}`)
      if (direct.ok) {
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
      state.setSnapshot({ ...state.snapshot, items: state.snapshot.items.filter(item => item.name !== name) })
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

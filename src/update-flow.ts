/**
 * 更新编排。
 *
 * 只决定顺序：走市场还是 pnpm 直装、什么时候快照/恢复 bundles、
 * 什么时候排队重启、写什么历史。外部副作用全部在四个适配器里。
 */
import type { Adapters } from './adapters.ts'
import type { Trigger } from './history.ts'
import type { UpdaterState } from './state.ts'
import type { UpdateOutcome } from './updater.ts'
import type { DeferredQueue } from './deferred.ts'
import { verdict } from './deferred.ts'
import { applyExemption } from './exemption.ts'
import { isRetryable, needsRestart } from './updater.ts'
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
  /** 日志出口；测试里换成 no-op。 */
  log?: (message: string) => void
}

/** 一次更新的编排结果。 */
export interface RunUpdateResult {
  ok: boolean
  message?: string
  halted?: boolean
}

/** 更新一个插件的编排入口。 */
export type RunUpdate = (name: string, trigger?: Trigger) => Promise<RunUpdateResult>

/**
 * 构造更新编排函数。
 *
 * `halted` 表示本轮不该再继续尝试别的插件：市场同一时刻只允许一个更新
 * 操作，硬着头皮往下点只会收到 OPERATION_BUSY，白记一堆失败。
 * @param deps - 状态、四类适配器、排队与重启队列。
 * @returns 编排函数。
 */
export function createRunUpdate(deps: UpdateFlowDeps): RunUpdate {
  const { state, market, pnpm, profile, history, deferred } = deps
  const log = deps.log ?? logInfo

  return async (name, trigger = 'manual') => {
    const item = state.snapshot.items.find(entry => entry.name === name)
    if (item === undefined) return { ok: false, message: '该插件不在可更新列表中' }

    // 上一轮触发后市场还在排队：再点也是被拒，直接告诉用户等它。
    // 但如果这条登记已经很旧（市场进程重启过、操作早就没了），就不再拦着。
    const queued = deferred.drain()
    if (queued !== null) {
      const decision = verdict(queued, {
        installed: null, opState: 'unknown', opFound: true, boot: '',
        hasActiveSessions: false, ageMs: Date.now() - Date.parse(queued.since), staleMs: STALE_PENDING_MS,
      })
      if (decision.kind === 'wait' || decision.kind === 'continue') {
        return { ok: false, message: `${queued.packageName} 仍在排队（${queued.note ?? ''}），等它完成后再更新其它插件`, halted: true }
      }
      log(`排队登记已过期或时间戳损坏，丢弃：${queued.packageName}（${queued.since}）`)
      deferred.drop()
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
    const outcome = await market.update(item)

    // 市场把这次更新挂进 drain 队列等会话让出：这不是失败，也不能算完成。
    // 记下操作 id，等下一个插件启动时再去看它到底有没有装成。
    if (outcome.result === 'deferred') {
      if (outcome.operationId !== undefined) {
        await deferred.register({
          name, target: outcome.to, source: 'drain',
          operationId: outcome.operationId, from: outcome.from, note: outcome.note ?? '',
        })
      }
      log(`排队 ${name}：${outcome.note ?? ''}`)
      return { ok: true, message: outcome.note ?? '已排队，稍后自动执行', halted: true }
    }

    // 市场通道失败时改用 pnpm 直装：市场会把几乎整个 node_modules 重装一遍，
    // 撞上被运行中进程占用的原生模块就改名失败；直装只动有变化的包。
    let final: UpdateOutcome = outcome
    // 市场说「没装」说明插件目录已被清空：此时 pnpm 直装只会撞上「目录不是空的」
    // 再失败一次（os error 145），修复要交给市场重装或重启时的启动修复。
    const missing = outcome.failure?.code?.includes('NOT_INSTALLED') === true
    if (outcome.result === 'failed' && item.target !== null && !missing) {
      const direct = await pnpm.install(name, item.target)
      log(`pnpm 直装兜底 ${name}@${item.target}：${direct.ok ? '成功' : '失败'} ${direct.detail}`)
      if (direct.ok) {
        final = {
          name, from: outcome.from, to: item.target, result: 'succeeded',
          note: '市场通道失败，已用 pnpm 直装，重启 DSH 后生效',
          finishedAt: new Date().toISOString(),
          ...(outcome.operationId === undefined ? {} : { operationId: outcome.operationId }),
        }
      }
    }

    const entries = await history.append({ ...final, trigger })
    state.setHistory(entries)

    // 需要重启才能继续的插件必须保持"停用"：占着文件的正是它自己，重新启用
    // 等于把文件又锁上，重启后照样改不了名。
    const pendingRestart = final.result === 'failed' && needsRestart(final.failure)
    // 市场失败后会留下"插件被摘掉 bundles"的现场（表现为"停用"）：有用快照就补回去。
    if (bundlesBefore !== null && profile.restoreBundles(bundlesBefore, pendingRestart ? name : undefined)) {
      log(`补回被市场摘掉的 bundles：${name}`)
    }

    if (final.result === 'succeeded') {
      // 快照里的这一项已经过时：不删掉，界面会一直显示「可更新」。
      state.setSnapshot({ ...state.snapshot, items: state.snapshot.items.filter(entry => entry.name !== name) })
      return final.note === undefined ? { ok: true } : { ok: true, message: final.note }
    }
    if (pendingRestart) {
      await deferred.register({ name, target: item.target ?? '', source: 'restart' })
      // halted：市场同一时刻只允许一个更新，后面的插件这轮不该再点。
      return { ok: false, message: '插件被占用，已排入重启后更新队列', halted: true }
    }
    // 市场忙属于"稍后再来"，不是这次插件的问题，别把整轮都记成失败。
    return { ok: false, message: final.failure?.message ?? '更新失败', halted: isRetryable(final.failure) }
  }
}

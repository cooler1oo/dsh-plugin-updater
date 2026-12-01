/**
 * 重启协调器适配层。
 *
 * 「插件被占用」时，宿主拒绝替换文件，只有重启 DSH 才能
 * 继续。整条链路要跨进程边界：本进程会死一次，新进程从磁盘状态接着跑。
 *
 * 阶段、迁移表与判定都在 deferred.ts；这里只负责跨进程的动作：先落盘再执行，
 * 保证进程被杀时状态不丢，以及 failed 状态启动时不再自动重演。
 */
import { canTransition, crossedRestartBoundary, progress, register, verdict } from './deferred.ts'
import { FAILURE_CODE } from './failure.ts'
import type { DeferredState } from './deferred.ts'

export type { Phase } from './deferred.ts'
export { canTransition, crossedRestartBoundary }

/** 落盘的状态；就是统一的延迟更新状态。 */
export type MachineState = DeferredState

/** 状态存储注入点。 */
export interface StateStore {
  load(): Promise<MachineState | null>
  save(state: MachineState): Promise<void>
  clear(): Promise<void>
}

/** 外部动作注入点；测试里换成假实现即可验证流转。 */
export interface MachineActions {
  /** 当前 DSH 进程的启动标识。 */
  currentBoot(): Promise<string>
  /** 是否有会话正在运行。 */
  hasActiveSessions(): Promise<boolean>
  /** 结束 DSH 进程。 */
  stopHost(): Promise<void>
  /** 拉起新进程。 */
  relaunchHost(): Promise<void>
  /** 执行插件更新。 */
  runUpdate(name: string, target: string): Promise<{ ok: boolean; message?: string }>
  /** 重新启用插件。 */
  enablePlugin(name: string): Promise<{ ok: boolean; message?: string }>
}

/** 把异常转成给人看的一句话。 */
function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * 从落盘状态恢复并推进到能推进的最远阶段。
 * @param store - 状态存储。
 * @param actions - 外部动作。
 * @returns 推进后的状态；无需动作时为 null。
 */
export async function resume(store: StateStore, actions: MachineActions): Promise<MachineState | null> {
  const state = await store.load()
  if (state === null) return null
  if (state.phase === 'converged' || state.phase === 'idle') {
    await store.clear()
    return null
  }
  // 失败的待办启动时直接返回、不再动作；否则每次启动都会重演同一场失败。
  if (state.phase === 'failed') return state

  const boot = await actions.currentBoot()
  const decision = verdict(state, {
    installed: null,
    opState: 'unknown',
    opFound: true,
    boot,
    // 只有 pending 需要知道会话是否让出，其它阶段按判定直接推进。
    hasActiveSessions: state.phase === 'pending' ? await actions.hasActiveSessions() : false,
    ageMs: 0,
    staleMs: Number.POSITIVE_INFINITY,
  })
  if (decision.kind === 'wait') return state
  // restart 的成功/失败都在上面的阶段里处理过，剩下只可能是继续推进。
  if (decision.kind !== 'continue') return state

  if (state.phase === 'pending') {
    const stopping = progress(state, 'stopping', { bootBefore: boot })
    await store.save(stopping)
    try {
      await actions.stopHost()
    } catch (error) {
      const failed = progress(stopping, 'failed', {
        failure: { code: 'STOP_FAILED', message: errorMessage(error) },
      })
      await store.save(failed)
      return failed
    }
    const relaunching = progress(stopping, 'relaunching')
    await store.save(relaunching)
    try {
      await actions.relaunchHost()
    } catch (error) {
      const failed = progress(relaunching, 'failed', {
        failure: { code: 'RELAUNCH_FAILED', message: errorMessage(error) },
      })
      await store.save(failed)
      return failed
    }
    return relaunching
  }

  if (state.phase === 'relaunching') {
    const updating = progress(state, 'updating')
    await store.save(updating)
    return continueFrom(state.packageName, updating, store, actions)
  }

  if (state.phase === 'updating') {
    return continueFrom(state.packageName, state, store, actions)
  }

  if (state.phase === 'reenabling') {
    return enableAndConverge(state, store, actions)
  }

  return state
}

/** 执行更新；成功后进入重新启用阶段。 */
async function continueFrom(
  name: string, state: MachineState, store: StateStore, actions: MachineActions,
): Promise<MachineState> {
  const result = await actions.runUpdate(name, state.target)
  if (!result.ok) {
    const failed = progress(state, 'failed', {
      attempts: state.attempts + 1,
      failure: { code: FAILURE_CODE.updateFailed, message: result.message ?? '更新失败' },
    })
    await store.save(failed)
    return failed
  }
  const reenabling = progress(state, 'reenabling')
  await store.save(reenabling)
  return enableAndConverge(reenabling, store, actions)
}

/** 重新启用插件；成功即收尾并清空落盘状态。 */
async function enableAndConverge(
  state: MachineState, store: StateStore, actions: MachineActions,
): Promise<MachineState> {
  const enabled = await actions.enablePlugin(state.packageName)
  if (!enabled.ok) {
    const failed = progress(state, 'failed', {
      attempts: state.attempts + 1,
      failure: { code: 'ENABLE_FAILED', message: enabled.message ?? '重新启用失败' },
    })
    await store.save(failed)
    return failed
  }
  const converged = progress(state, 'converged')
  await store.save(converged)
  await store.clear()
  return converged
}

/**
 * 登记一个待执行的跨重启更新。
 * @param store - 状态存储。
 * @param name - 包名。
 * @param target - 目标版本。
 */
export async function schedule(store: StateStore, name: string, target: string): Promise<MachineState> {
  // 一次只挂一个跨重启待办：第二个被占用的插件不能把第一个冲掉。
  const existing = await store.load()
  if (existing !== null && existing.packageName !== name && existing.phase !== 'failed' && existing.phase !== 'converged') {
    return existing
  }
  const state = register({ name, target, source: 'restart' })
  await store.save(state)
  return state
}

/** 内存实现，供测试使用。 */
export function createMemoryStore(): StateStore {
  let state: MachineState | null = null
  return {
    load: async () => state,
    save: async (next) => { state = next },
    clear: async () => { state = null },
  }
}

/**
 * 重启协调器状态机。
 *
 * "插件被占用"（bundle-in-use）时，宿主拒绝替换文件，只有重启 DSH 才能
 * 继续。整条链路要跨进程边界：本进程会死一次，新进程从磁盘状态接着跑。
 *
 * 状态流转：
 *   idle → pending（决定重启更新）
 *        → stopping（正在结束 DSH）
 *        → relaunching（正在拉起新进程，跨进程边界）
 *        → updating（新进程里继续执行更新）
 *        → reenabling（重新启用插件）
 *        → converged（完成）
 *   任一步失败 → failed（保留状态，可重试）
 *
 * 每一步都先落盘再执行动作，保证进程被杀时状态不丢。
 */

/** 状态机的阶段。 */
export type Phase =
  | 'idle'
  | 'pending'
  | 'stopping'
  | 'relaunching'
  | 'updating'
  | 'reenabling'
  | 'converged'
  | 'failed'

/** 落盘的状态。 */
export interface MachineState {
  phase: Phase
  /** 目标插件名。 */
  packageName: string
  /** 目标版本。 */
  target: string
  /** 进入 relaunching 前的 bootId，用于判断是否真的重启过。 */
  bootBefore?: string
  /** 失败时的原因。 */
  failure?: { code: string; message: string }
  /** 已重试次数。 */
  attempts: number
  updatedAt: string
}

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

/** 状态迁移表：当前阶段 → 允许的下一阶段。 */
const TRANSITIONS: Record<Phase, readonly Phase[]> = {
  idle: ['pending'],
  pending: ['stopping', 'failed', 'idle'],
  stopping: ['relaunching', 'failed'],
  relaunching: ['updating', 'failed'],
  updating: ['reenabling', 'failed'],
  reenabling: ['converged', 'failed'],
  converged: ['idle'],
  failed: ['pending', 'idle'],
}

/**
 * 判断迁移是否合法。
 * @param from - 当前阶段。
 * @param to - 目标阶段。
 * @returns 是否允许。
 */
export function canTransition(from: Phase, to: Phase): boolean {
  return TRANSITIONS[from].includes(to)
}

/**
 * 写入新状态；非法迁移直接拒绝，避免状态机乱跳。
 * @param store - 状态存储。
 * @param current - 当前状态。
 * @param next - 目标状态。
 */
async function persist(store: StateStore, current: MachineState | null, next: MachineState): Promise<void> {
  if (current !== null && !canTransition(current.phase, next.phase)) {
    throw new Error(`非法状态迁移：${current.phase} → ${next.phase}`)
  }
  await store.save(next)
}

/**
 * 判断是否已经跨过了重启边界。
 * 进程重启后 bootId 会变；没变说明还在旧进程里，不能继续往下走。
 * @param state - 落盘状态。
 * @param boot - 当前 bootId。
 * @returns 是否已重启。
 */
export function crossedRestartBoundary(state: MachineState, boot: string): boolean {
  return state.bootBefore !== undefined && state.bootBefore !== boot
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
  const boot = await actions.currentBoot()
  const now = (): string => new Date().toISOString()

  if (state.phase === 'pending') {
    if (await actions.hasActiveSessions()) return state
    const next: MachineState = { ...state, phase: 'stopping', bootBefore: boot, updatedAt: now() }
    await persist(store, state, next)
    try {
      await actions.stopHost()
    } catch (error) {
      const failed: MachineState = {
        ...next, phase: 'failed', updatedAt: now(),
        failure: { code: 'STOP_FAILED', message: error instanceof Error ? error.message : String(error) },
      }
      await persist(store, next, failed)
      return failed
    }
    const relaunching: MachineState = { ...next, phase: 'relaunching', updatedAt: now() }
    await persist(store, next, relaunching)
    try {
      await actions.relaunchHost()
    } catch (error) {
      const failed: MachineState = {
        ...relaunching, phase: 'failed', updatedAt: now(),
        failure: { code: 'RELAUNCH_FAILED', message: error instanceof Error ? error.message : String(error) },
      }
      await persist(store, relaunching, failed)
      return failed
    }
    return relaunching
  }

  if (state.phase === 'relaunching') {
    if (!crossedRestartBoundary(state, boot)) return state
    const next: MachineState = { ...state, phase: 'updating', updatedAt: now() }
    await persist(store, state, next)
    return continueFrom(state.packageName, next, store, actions)
  }

  if (state.phase === 'updating') {
    return continueFrom(state.packageName, state, store, actions)
  }

  if (state.phase === 'reenabling') {
    const enabled = await actions.enablePlugin(state.packageName)
    if (!enabled.ok) {
      const failed: MachineState = {
        ...state, phase: 'failed', attempts: state.attempts + 1, updatedAt: now(),
        failure: { code: 'ENABLE_FAILED', message: enabled.message ?? '重新启用失败' },
      }
      await persist(store, state, failed)
      return failed
    }
    const converged: MachineState = { ...state, phase: 'converged', updatedAt: now() }
    await persist(store, state, converged)
    await store.clear()
    return converged
  }

  return state
}

/** 执行更新并在成功后进入重新启用阶段。 */
async function continueFrom(
  name: string, state: MachineState, store: StateStore, actions: MachineActions,
): Promise<MachineState> {
  const now = (): string => new Date().toISOString()
  const result = await actions.runUpdate(name, state.target)
  if (!result.ok) {
    const failed: MachineState = {
      ...state, phase: 'failed', attempts: state.attempts + 1, updatedAt: now(),
      failure: { code: 'UPDATE_FAILED', message: result.message ?? '更新失败' },
    }
    await persist(store, state, failed)
    return failed
  }
  const reenabling: MachineState = { ...state, phase: 'reenabling', updatedAt: now() }
  await persist(store, state, reenabling)
  const enabled = await actions.enablePlugin(name)
  if (!enabled.ok) {
    const failed: MachineState = {
      ...reenabling, phase: 'failed', attempts: reenabling.attempts + 1, updatedAt: now(),
      failure: { code: 'ENABLE_FAILED', message: enabled.message ?? '重新启用失败' },
    }
    await persist(store, reenabling, failed)
    return failed
  }
  const converged: MachineState = { ...reenabling, phase: 'converged', updatedAt: now() }
  await persist(store, reenabling, converged)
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
  const state: MachineState = {
    phase: 'pending', packageName: name, target, attempts: 0, updatedAt: new Date().toISOString(),
  }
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

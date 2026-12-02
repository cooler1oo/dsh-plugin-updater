/**
 * 延迟更新统一接口。
 *
 * 同一个待办有两种来源：市场 drain 队列（本进程内执行）与重启协调
 * （跨进程执行）。此前两边各写了一套「现在到哪一步、下一步继续还是放弃」
 * 的规则，改一处容易漏另一处；这里收成一套阶段、一张迁移表和一次判定，
 * 两个来源只做适配：登记到各自存储、执行各自的动作。
 */
import { FAILURE_CODE, queuedFailureCode } from './failure.ts'

/** 延迟更新的阶段；drain 只用 pending 与收尾结果，restart 走完整链路。 */
export type Phase =
  | 'idle'
  | 'pending'
  | 'stopping'
  | 'relaunching'
  | 'updating'
  | 'reenabling'
  | 'converged'
  | 'failed'

/** 待办来源。 */
export type DeferredSource = 'drain' | 'restart'

/** 重启触发模式：自动批次走自动重启，手动更新/回退等用户点击一键重启。 */
export type RestartMode = 'auto' | 'manual'

/** 批量重启清单中的单个插件项。 */
export interface RestartItem {
  packageName: string
  target: string
}

/** 失败原因。 */
export interface DeferredFailure {
  code: string
  message: string
}

/** 一项延迟更新的状态；restart 落盘的 MachineState 就是它。 */
export interface DeferredState {
  phase: Phase
  /** 目标插件名（批量重启时保留首项，兼容旧版单包磁盘文件）。 */
  packageName: string
  /** 目标版本（批量重启时保留首项，兼容旧版单包磁盘文件）。 */
  target: string
  /** 来源：市场排队还是跨重启协调。 */
  source: DeferredSource
  /** 登记时间（ISO 字符串）。 */
  since: string
  /** restart：同一更新批次中全部待重启插件清单；缺省时回退到顶层单包字段。 */
  items?: RestartItem[]
  /** restart：触发模式（缺省按 auto 兼容旧磁盘文件）。 */
  mode?: RestartMode
  /** drain：排队说明，给界面和日志看。 */
  note?: string
  /** drain：市场那次操作的 id，收尾时用它查操作状态。 */
  operationId?: string
  /** drain：排队前的已装版本，失败补装时用。 */
  from?: string
  /** 进入 relaunching 前的 bootId，用于判断是否真的重启过。 */
  bootBefore?: string
  /** 失败时的原因。 */
  failure?: DeferredFailure
  /** 已重试次数。 */
  attempts: number
  updatedAt: string
}

/**
 * 取出重启待办中的完整插件清单；兼容旧版没有 items 字段的单包磁盘文件。
 */
export function restartItemsOf(state: Pick<DeferredState, 'packageName' | 'target' | 'items'>): RestartItem[] {
  if (Array.isArray(state.items) && state.items.length > 0) {
    return state.items.map((item) => ({ packageName: item.packageName, target: item.target }))
  }
  return [{ packageName: state.packageName, target: state.target }]
}

/**
 * 取出重启待办的触发模式；旧磁盘文件缺省按 auto 处理。
 */
export function restartModeOf(state: Pick<DeferredState, 'mode'>): RestartMode {
  return state.mode === 'manual' ? 'manual' : 'auto'
}

/** 是否为已跨重启、必须无条件收尾的进行中阶段。 */
export function isPostRestartPhase(phase: Phase): boolean {
  return phase === 'stopping' || phase === 'relaunching' || phase === 'updating' || phase === 'reenabling'
}

/** 把待重启清单拼成日志可读串。 */
export function formatRestartItems(state: Pick<DeferredState, 'packageName' | 'target' | 'items'>): string {
  return restartItemsOf(state).map((item) => `${item.packageName}@${item.target}`).join(', ')
}

/**
 * 判定探针：四问。问哪几个由 verdict 按来源决定，调用方不再逐字段填现场。
 * 同步调用：需要 IO 的调用方先取值，构造时关进函数里。
 */
export interface DeferredProbe {
  /** 市场里该插件当前的已装版本；查不到为 null。 */
  installedVersion(): string | null
  /**
   * 市场里这条操作的状态。
   * 操作已不存在（404）为 null；市场暂时答不上来（5xx、网络异常、超时）为 'unknown'。
   */
  operationState(): string | null
  /** 当前进程的启动标识。 */
  bootId(): string
  /** 是否有会话正在运行（restart 在 pending 阶段等它让出）。 */
  hasActiveSessions(): boolean
}

/** 判定策略：现在几点、登记超过多久算过期。 */
export interface DeferredPolicy {
  /** 当前时间（毫秒时间戳）。 */
  now: number
  /** 多久没落地就放弃。 */
  staleMs: number
}

/** 判定结论：继续推进、原地等待、已经成功、失败放弃。 */
export type Verdict =
  | { kind: 'continue' }
  | { kind: 'wait'; reason: string }
  | { kind: 'succeeded'; to: string }
  | { kind: 'failed'; code: string; message: string }

/** 阶段迁移表：当前阶段 → 允许的下一阶段；键集合就是全部合法阶段。 */
export const TRANSITIONS: Record<Phase, readonly Phase[]> = {
  idle: ['pending'],
  pending: ['stopping', 'failed', 'idle'],
  stopping: ['relaunching', 'updating', 'failed'],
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
 * 判断是否已经跨过了重启边界。
 * 进程重启后 bootId 会变；没变说明还在旧进程里，不能继续往下走。
 * @param state - 落盘状态。
 * @param boot - 当前 bootId。
 * @returns 是否已重启。
 */
export function crossedRestartBoundary(state: DeferredState, boot: string): boolean {
  return state.bootBefore !== undefined && state.bootBefore !== boot
}

/** 一项待办的登记内容。 */
export interface DeferredRegistration {
  /** 插件名。 */
  name: string
  /** 目标版本。 */
  target: string
  /** 来源 drain|restart。 */
  source: DeferredSource
  /** 登记时间；不填用当前时间。 */
  since?: string
  /** restart：触发模式（缺省为 auto）。 */
  mode?: RestartMode
  /** drain：市场操作 id。 */
  operationId?: string
  /** drain：排队前的已装版本。 */
  from?: string
  /** drain：排队说明。 */
  note?: string
}

/**
 * 登记一项待办：拿到统一的起始状态。
 * @param entry - 登记内容。
 * @returns 处于 pending 的延迟更新状态。
 */
export function register(entry: DeferredRegistration): DeferredState {
  const at = entry.since ?? new Date().toISOString()
  return {
    phase: 'pending',
    packageName: entry.name,
    target: entry.target,
    source: entry.source,
    since: at,
    attempts: 0,
    updatedAt: at,
    ...(entry.source === 'restart'
      ? {
          items: [{ packageName: entry.name, target: entry.target }],
          mode: entry.mode ?? 'auto',
        }
      : {}),
    ...(entry.note === undefined || entry.note === '' ? {} : { note: entry.note }),
    ...(entry.operationId === undefined || entry.operationId === '' ? {} : { operationId: entry.operationId }),
    ...(entry.from === undefined || entry.from === '' ? {} : { from: entry.from }),
  }
}

/**
 * 推进到下一阶段；非法迁移直接拒绝，避免状态乱跳。
 * @param state - 当前状态。
 * @param to - 目标阶段。
 * @param patch - 同一次落盘要一起改的字段。
 * @returns 新状态。
 */
export function progress(state: DeferredState, to: Phase, patch: Partial<DeferredState> = {}): DeferredState {
  if (!canTransition(state.phase, to)) {
    throw new Error(`非法状态迁移：${state.phase} → ${to}`)
  }
  return { ...state, ...patch, phase: to, updatedAt: new Date().toISOString() }
}

/**
 * 判断这项待办该继续、等待还是放弃；问探针哪几个问题由来源决定。
 * @param state - 当前状态。
 * @param probe - 探针（市场两问或本机两问）。
 * @param policy - 现在几点、过期上限。
 * @returns 判定结论。
 */
export function verdict(state: DeferredState, probe: DeferredProbe, policy: DeferredPolicy): Verdict {
  if (state.phase === 'failed') {
    return {
      kind: 'failed',
      code: state.failure?.code ?? FAILURE_CODE.deferredFailed,
      message: state.failure?.message ?? '延迟更新已失败',
    }
  }
  if (state.phase === 'converged') return { kind: 'succeeded', to: state.target }

  if (state.source === 'drain') {
    // 版本对上就是装成了，不管市场那边说成功还是查不到。
    const installed = probe.installedVersion()
    if (installed !== null && installed !== '' && installed === state.target) {
      return { kind: 'succeeded', to: installed }
    }
    const opState = probe.operationState()
    if (opState === null) {
      // 操作记录只活在市场进程里：查不到就说明那次排队已经不可能再执行。
      return { kind: 'failed', code: FAILURE_CODE.pendingLost, message: '排队登记已失效：宿主重启过，这次更新没落地' }
    }
    if (opState === 'succeeded') return { kind: 'succeeded', to: installed ?? state.target }
    if (opState === 'failed' || opState === 'cancelled' || opState === 'rolled-back') {
      return { kind: 'failed', code: queuedFailureCode(opState), message: `排队更新最终${opState}` }
    }
    const ageMs = policy.now - Date.parse(state.since)
    // 时间戳损坏（NaN）也按超时处理，否则会永远拦着后续更新。
    if (!Number.isFinite(ageMs) || ageMs >= policy.staleMs) {
      return { kind: 'failed', code: FAILURE_CODE.pendingTimeout, message: '排队更新超时仍未落地' }
    }
    return { kind: 'wait', reason: '市场还没执行完这次排队' }
  }

  // restart：没重启过就等，重启过就继续；停宿主这类动作由协调器执行。
  if (state.phase === 'pending') {
    return probe.hasActiveSessions()
      ? { kind: 'wait', reason: '有会话正在运行，等它结束再重启' }
      : { kind: 'continue' }
  }
  if (state.phase === 'relaunching') {
    return crossedRestartBoundary(state, probe.bootId())
      ? { kind: 'continue' }
      : { kind: 'wait', reason: 'bootId 没变，还没真正重启' }
  }
  if (state.phase === 'stopping') {
    return crossedRestartBoundary(state, probe.bootId())
      ? { kind: 'continue' }
      : { kind: 'wait', reason: '正在停宿主，等进程重启后继续' }
  }
  return { kind: 'continue' }
}

/**
 * 排队登记的探针：市场两问由调用方先查好。
 * drain 不跨进程，启动标识与会话不是它会问的事。
 * @param installed - 市场里该插件当前的已装版本；查不到为 null。
 * @param opState - 市场里这条操作的状态；操作不存在为 null，答不上来为 'unknown'。
 * @returns 只回答市场两问的探针。
 */
export function drainProbe(installed: string | null, opState: string | null): DeferredProbe {
  return {
    installedVersion: () => installed,
    operationState: () => opState,
    bootId: () => '',
    hasActiveSessions: () => false,
  }
}

/**
 * 重启登记的探针：启动标识与会话由协调器先取好。
 * restart 不是市场操作，市场两问不是它会问的事。
 * @param boot - 当前进程的启动标识。
 * @param activeSessions - 是否有会话正在运行。
 * @returns 只回答本机两问的探针。
 */
export function restartProbe(boot: string, activeSessions: boolean): DeferredProbe {
  return {
    installedVersion: () => null,
    operationState: () => null,
    bootId: () => boot,
    hasActiveSessions: () => activeSessions,
  }
}

/** 一份待办的存储：两个待办文件各一个实例，读写与损坏处理只有一套语义。 */
export interface DeferredStore {
  load(): Promise<DeferredState | null>
  save(state: DeferredState): Promise<void>
  clear(): Promise<void>
}

/** 队列背后的两个待办存储，由入口组装，测试换内存实现。 */
export interface DeferredBackend {
  drain: DeferredStore
  restart: {
    register(name: string, target: string, mode?: RestartMode): Promise<DeferredState>
  }
}

/** 调用方使用的统一队列接口。 */
export interface DeferredQueue {
  /** 登记一项待办；restart 会去重追加到同一批次清单，进行中则返回现有状态。 */
  register(entry: DeferredRegistration): Promise<DeferredState | null>
  /** 当前仍有效的排队登记；没有时 null。 */
  drain(): Promise<DeferredState | null>
  /** 丢弃排队登记。 */
  drop(): Promise<void>
}

/**
 * 把两个待办文件包装成同一个队列接口。
 * @param backend - drain 与 restart 的存储实现。
 * @returns 统一队列。
 */
export function createDeferredQueue(backend: DeferredBackend): DeferredQueue {
  return {
    async register(entry) {
      if (entry.source === 'restart') return backend.restart.register(entry.name, entry.target, entry.mode)
      const state = register(entry)
      await backend.drain.save(state)
      return state
    },
    async drain() {
      return await backend.drain.load()
    },
    async drop() {
      await backend.drain.clear()
    },
  }
}

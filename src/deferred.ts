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

/** 失败原因。 */
export interface DeferredFailure {
  code: string
  message: string
}

/** 一项延迟更新的状态；restart 落盘的 MachineState 就是它。 */
export interface DeferredState {
  phase: Phase
  /** 目标插件名。 */
  packageName: string
  /** 目标版本。 */
  target: string
  /** 来源：市场排队还是跨重启协调。 */
  source: DeferredSource
  /** 登记时间（ISO 字符串）。 */
  since: string
  /** drain：排队说明，给界面和日志看。 */
  note?: string
  /** 进入 relaunching 前的 bootId，用于判断是否真的重启过。 */
  bootBefore?: string
  /** 失败时的原因。 */
  failure?: DeferredFailure
  /** 已重试次数。 */
  attempts: number
  updatedAt: string
}

/** 判定需要的现场事实；两个来源各自填自己知道的部分。 */
export interface DeferredFacts {
  /** 市场里该插件当前的已装版本；查不到为 null。 */
  installed: string | null
  /** 市场操作状态；restart 或查不到时为 'unknown'。 */
  opState: string
  /** 市场里还能查到这条操作吗；宿主重启后为 false。 */
  opFound: boolean
  /** 当前进程的 bootId。 */
  boot: string
  /** 是否有会话正在运行（restart 在 pending 阶段等它让出）。 */
  hasActiveSessions: boolean
  /** 登记至今的毫秒数。 */
  ageMs: number
  /** 多久没落地就放弃。 */
  staleMs: number
}

/** 判定结论：继续推进、原地等待、已经成功、失败放弃。 */
export type Verdict =
  | { kind: 'continue' }
  | { kind: 'wait'; reason: string }
  | { kind: 'succeeded'; to: string }
  | { kind: 'failed'; code: string; message: string }

/** 阶段迁移表：当前阶段 → 允许的下一阶段。 */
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
    ...(entry.note === undefined || entry.note === '' ? {} : { note: entry.note }),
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
 * 根据现场事实判断这项待办该继续、等待还是放弃。
 * @param state - 当前状态。
 * @param facts - 现场事实。
 * @returns 判定结论。
 */
export function verdict(state: DeferredState, facts: DeferredFacts): Verdict {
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
    if (facts.installed !== null && facts.installed !== '' && facts.installed === state.target) {
      return { kind: 'succeeded', to: facts.installed }
    }
    if (!facts.opFound) {
      // 操作记录只活在市场进程里：查不到就说明那次排队已经不可能再执行。
      return { kind: 'failed', code: FAILURE_CODE.pendingLost, message: '排队登记已失效：宿主重启过，这次更新没落地' }
    }
    if (facts.opState === 'succeeded') return { kind: 'succeeded', to: facts.installed ?? state.target }
    if (facts.opState === 'failed' || facts.opState === 'cancelled' || facts.opState === 'rolled-back') {
      return { kind: 'failed', code: queuedFailureCode(facts.opState), message: `排队更新最终${facts.opState}` }
    }
    // 时间戳损坏（NaN）也按超时处理，否则会永远拦着后续更新。
    if (!Number.isFinite(facts.ageMs) || facts.ageMs >= facts.staleMs) {
      return { kind: 'failed', code: FAILURE_CODE.pendingTimeout, message: '排队更新超时仍未落地' }
    }
    return { kind: 'wait', reason: '市场还没执行完这次排队' }
  }

  // restart：没重启过就等，重启过就继续；停宿主这类动作由协调器执行。
  if (state.phase === 'pending') {
    return facts.hasActiveSessions
      ? { kind: 'wait', reason: '有会话正在运行，等它结束再重启' }
      : { kind: 'continue' }
  }
  if (state.phase === 'relaunching') {
    return crossedRestartBoundary(state, facts.boot)
      ? { kind: 'continue' }
      : { kind: 'wait', reason: 'bootId 没变，还没真正重启' }
  }
  if (state.phase === 'stopping') return { kind: 'wait', reason: '正在停宿主，等进程重启后继续' }
  return { kind: 'continue' }
}

/** drain 落盘的登记内容（与 state-file 的 PendingUpdate 结构一致）。 */
export interface DrainRecord {
  name: string
  operationId: string
  from: string
  to: string
  note: string
  since: string
}

/** 队列背后的两个适配存储，由入口组装，测试换内存实现。 */
export interface DeferredBackend {
  drain: {
    read(): DrainRecord | null
    write(record: DrainRecord): void
    clear(): void
  }
  restart: {
    register(name: string, target: string): Promise<DeferredState>
  }
}

/** 调用方使用的统一队列接口。 */
export interface DeferredQueue {
  /** 登记一项待办；restart 可能因已有待办而返回现有状态。 */
  register(entry: DeferredRegistration): Promise<DeferredState | null>
  /** 当前仍有效的 drain 登记；没有时 null。 */
  drain(): DeferredState | null
  /** 丢弃 drain 登记。 */
  drop(): void
}

/**
 * 把两个来源的存储包装成同一个队列接口。
 * @param backend - drain 与 restart 的存储实现。
 * @returns 统一队列。
 */
export function createDeferredQueue(backend: DeferredBackend): DeferredQueue {
  const fromDrain = (record: DrainRecord): DeferredState => register({
    name: record.name, target: record.to, source: 'drain', since: record.since, note: record.note,
  })
  return {
    async register(entry) {
      if (entry.source === 'restart') return backend.restart.register(entry.name, entry.target)
      const record: DrainRecord = {
        name: entry.name,
        operationId: entry.operationId ?? '',
        from: entry.from ?? '',
        to: entry.target,
        note: entry.note ?? '',
        since: entry.since ?? new Date().toISOString(),
      }
      backend.drain.write(record)
      return fromDrain(record)
    },
    drain() {
      const record = backend.drain.read()
      return record === null ? null : fromDrain(record)
    },
    drop() {
      backend.drain.clear()
    },
  }
}

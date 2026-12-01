/**
 * 更新执行器。
 *
 * 串行执行：市场一次只允许一个更新操作在跑，并发触发会相互打断。
 * 触发后轮询操作状态，直到进入终态。
 *
 * 有一种状态必须区别对待：市场把请求排进 drain 队列后，会一直挂着等
 * agent 会话让出（wait.reason === 'agents'）。这不是失败——它会在会话结束
 * 后自己执行。同步空等没有意义（我们正跑在那个会话里），所以直接记为
 * "已排队"。
 */
import type { UpdateItem } from './types.ts'
import type { FailureAction } from './failure.ts'
import { FAILURE_CODE, outcome as classifyFailure } from './failure.ts'

/** 市场给出的"还在等谁"的信息。 */
export interface OperationWait {
  /** 等待原因；`agents` 表示有会话正在运行。 */
  reason: string
  /** 正在运行的会话数量。 */
  activeCount: number
}

/** 注入点：把市场更新接口换掉，测试不必真的装插件。 */
export interface UpdateApi {
  /** 触发一个包更新，返回操作 id。 */
  start(name: string): Promise<{ operationId: string | null; state: string; wait?: OperationWait | null; failure?: Failure }>
  /** 查询操作状态。 */
  poll(operationId: string): Promise<{ state: string; installedVersion?: string; wait?: OperationWait | null; failure?: Failure }>
}

/** 失败信息。 */
export interface Failure {
  code: string
  message: string
  retryable?: boolean
}

/** 一次更新的结果。 */
export interface UpdateOutcome {
  name: string
  /** 市场操作 id；回退需要它。 */
  operationId?: string
  from: string
  to: string
  /**
   * succeeded：已装好；failed：失败；skipped：市场认为无需动作；
   * deferred：已排进市场队列，等条件满足后自行执行。
   */
  result: 'succeeded' | 'failed' | 'skipped' | 'deferred'
  failure?: Failure
  /** 给人看的补充说明（例如排队原因）。 */
  note?: string
  finishedAt: string
  /**
   * 对外的结局分类。
   *
   * 控制台、历史与播报都读这一个字段，不再各自拿失败码猜结局。
   */
  status?: UpdateStatus
  /** 失败码；成功时没有。 */
  failureCode?: string
  /** 失败后该做什么；由 failure.ts 统一分类，调用方据此决定下一步。 */
  action?: FailureAction
  /** 是否必须重启 DSH 才能完成。 */
  needsRestart?: boolean
  /** 本次尝试结束时的已装版本。 */
  installedVersion?: string
  /** 本次编排的耗时（毫秒）。 */
  durationMs?: number
}

/**
 * 一次更新的结局。
 *
 * - succeeded：已经装好
 * - retryable：稍后再试可能成功（市场忙、有会话占用）
 * - restart-required：文件被占用，必须重启 DSH 才能继续
 * - reinstall-required：包已损坏或目录被清空，需要重装
 * - permanent：重试也不会好
 * - deferred：已排进市场/重启队列，还没执行
 * - skipped：市场认为无需动作，或插件不在可更新列表
 */
export type UpdateStatus =
  | 'succeeded'
  | 'retryable'
  | 'restart-required'
  | 'reinstall-required'
  | 'permanent'
  | 'deferred'
  | 'skipped'

/**
 * 判断一个失败是否意味着"需要重启 DSH 才能完成"。
 * @param failure - 失败信息。
 * @returns 是否属于重启类失败。
 */
export function needsRestart(failure: Failure | undefined): boolean {
  return classifyFailure(failure) === 'restart'
}

/**
 * 判断失败是否可以稍后重试。
 * @param failure - 失败信息。
 * @returns 是否可重试。
 */
export function isRetryable(failure: Failure | undefined): boolean {
  return classifyFailure(failure) === 'retry'
}

/**
 * 归类一次更新的结局。
 *
 * 失败码只在这里解释一次；调用方只看 status，不再比对字符串。
 * @param outcome - 更新结果。
 * @returns 对外结论。
 */
export function statusOf(outcome: UpdateOutcome): UpdateStatus {
  if (outcome.result === 'succeeded') return 'succeeded'
  if (outcome.result === 'skipped') return 'skipped'
  if (outcome.result === 'deferred') return 'deferred'
  switch (classifyFailure(outcome.failure)) {
    case 'restart': return 'restart-required'
    case 'reinstall': return 'reinstall-required'
    case 'retry': return 'retryable'
    default: return 'permanent'
  }
}

/**
 * 把市场的等待信息翻译成一句人话。
 * @param wait - 等待信息。
 * @returns 说明文本。
 */
export function describeWait(wait: OperationWait): string {
  if (wait.reason === 'agents') {
    const who = wait.activeCount > 0 ? `${wait.activeCount} 个会话正在运行` : '有会话正在运行'
    return `已排队：${who}，等它们结束后自动执行`
  }
  return `已排队：等待 ${wait.reason} 结束`
}

/**
 * 更新一个插件并等待完成。
 * @param api - 市场更新接口。
 * @param item - 待更新的插件。
 * @param options - 轮询参数。
 * @returns 本次更新的结果。
 */
export async function updateOne(
  api: UpdateApi,
  item: UpdateItem,
  options: { pollIntervalMs?: number; timeoutMs?: number } = {},
): Promise<UpdateOutcome> {
  const pollIntervalMs = options.pollIntervalMs ?? 1000
  const timeoutMs = options.timeoutMs ?? 180000
  const base = { name: item.name, from: item.installed, to: item.target ?? item.installed } as {
    name: string; from: string; to: string; operationId?: string
  }

  let started: Awaited<ReturnType<UpdateApi['start']>>
  try {
    started = await api.start(item.name)
  } catch (error) {
    return {
      ...base,
      result: 'failed',
      finishedAt: new Date().toISOString(),
      failure: { code: FAILURE_CODE.startFailed, message: error instanceof Error ? error.message : String(error) },
    }
  }

  if (started.failure !== undefined) {
    return { ...base, result: 'failed', finishedAt: new Date().toISOString(), failure: started.failure }
  }
  if (started.operationId === null) {
    // 市场认为已经是最新，不需要动作。
    return { ...base, result: 'skipped', finishedAt: new Date().toISOString() }
  }

  base.operationId = started.operationId

  // 触发时就已经在排队（市场直接告诉我们它在等谁），不必再轮询。
  if (started.wait !== null && started.wait !== undefined) {
    return {
      ...base,
      result: 'deferred',
      note: describeWait(started.wait),
      finishedAt: new Date().toISOString(),
    }
  }

  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const state = await api.poll(started.operationId)
    if (state.state === 'succeeded') {
      return { ...base, to: state.installedVersion ?? base.to, result: 'succeeded', finishedAt: new Date().toISOString() }
    }
    if (state.state === 'failed' || state.state === 'cancelled' || state.state === 'rolled-back') {
      return {
        ...base,
        result: 'failed',
        finishedAt: new Date().toISOString(),
        failure: state.failure ?? { code: FAILURE_CODE.updateFailed, message: `操作进入 ${state.state} 状态` },
      }
    }
    // 市场挂着等 agent 让出：交给它自己继续，我们不再阻塞。
    if (state.wait !== null && state.wait !== undefined) {
      return {
        ...base,
        result: 'deferred',
        note: describeWait(state.wait),
        finishedAt: new Date().toISOString(),
      }
    }
    await new Promise(resolve => setTimeout(resolve, pollIntervalMs))
  }
  return {
    ...base,
    result: 'failed',
    finishedAt: new Date().toISOString(),
    failure: { code: FAILURE_CODE.updateTimeout, message: '等待更新完成超时' },
  }
}

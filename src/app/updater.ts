/**
 * 更新执行器（app 层）。
 *
 * 串行执行：市场一次只允许一个更新操作在跑，并发触发会相互打断。
 * 触发后轮询操作状态，直到进入终态。
 *
 * 有一种状态必须区别对待：市场把请求排进 drain 队列后，会一直挂着等
 * agent 会话让出（wait.reason === 'agents'）。这不是失败——它会在会话结束
 * 后自己执行。同步空等没有意义（我们正跑在那个会话里），所以直接记为
 * "已排队"。
 */
import type {
  Failure,
  HistoryEntry,
  Trigger,
  UpdateItem,
  UpdateOutcome,
  UpdateStatus,
} from '../shared/types.ts'
import { FAILURE_CODE, outcome as classifyFailure, statusOf } from '../domain/failure.ts'
import type { OperationWait, UpdateApi } from '../infra/market.ts'

export type { Failure, OperationWait, UpdateApi, UpdateOutcome, UpdateStatus }
export { statusOf }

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
    let state: Awaited<ReturnType<UpdateApi['poll']>>
    try {
      state = await api.poll(started.operationId)
    } catch (error) {
      return {
        ...base,
        result: 'failed',
        finishedAt: new Date().toISOString(),
        failure: {
          code: FAILURE_CODE.updateFailed,
          message: error instanceof Error ? error.message : String(error),
          retryable: true,
        },
      }
    }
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

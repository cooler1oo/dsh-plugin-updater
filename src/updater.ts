/**
 * 更新执行器。
 *
 * 串行执行：市场一次只允许一个更新操作在跑，并发触发会相互打断。
 * 触发后轮询操作状态，直到进入终态。
 */
import type { UpdateItem } from './types.ts'

/** 注入点：把市场更新接口换掉，测试不必真的装插件。 */
export interface UpdateApi {
  /** 触发一个包更新，返回操作 id。 */
  start(name: string): Promise<{ operationId: string | null; state: string; failure?: Failure }>
  /** 查询操作状态。 */
  poll(operationId: string): Promise<{ state: string; installedVersion?: string; failure?: Failure }>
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
  result: 'succeeded' | 'failed' | 'skipped'
  failure?: Failure
  finishedAt: string
}

/** 需要等待重启才能继续的失败码。 */
const NEEDS_RESTART = new Set(['bundle-in-use', 'RESTART_REQUIRED'])

/** 可以稍后重试的失败码。 */
const RETRYABLE = new Set(['OPERATION_BUSY', 'AGENTS_RUNNING', 'AGENT_BARRIER_LOST'])

/**
 * 判断一个失败是否意味着"需要重启 DSH 才能完成"。
 * @param failure - 失败信息。
 * @returns 是否属于重启类失败。
 */
export function needsRestart(failure: Failure | undefined): boolean {
  return failure !== undefined && NEEDS_RESTART.has(failure.code)
}

/**
 * 判断失败是否可以稍后重试。
 * @param failure - 失败信息。
 * @returns 是否可重试。
 */
export function isRetryable(failure: Failure | undefined): boolean {
  if (failure === undefined) return false
  return failure.retryable === true || RETRYABLE.has(failure.code)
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
      failure: { code: 'START_FAILED', message: error instanceof Error ? error.message : String(error) },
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
        failure: state.failure ?? { code: 'UPDATE_FAILED', message: `操作进入 ${state.state} 状态` },
      }
    }
    await new Promise(resolve => setTimeout(resolve, pollIntervalMs))
  }
  return {
    ...base,
    result: 'failed',
    finishedAt: new Date().toISOString(),
    failure: { code: 'UPDATE_TIMEOUT', message: '等待更新完成超时' },
  }
}

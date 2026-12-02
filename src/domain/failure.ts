/**
 * 市场失败结果归一（领域纯逻辑）。
 *
 * 失败码与文案分类规则统一定义在 src/shared/failure-rules.ts，
 * 本模块直接复用并在此提供面向更新结局的 statusOf 领域归类。
 */
import type { FailureAction, UpdateOutcome, UpdateStatus } from '../shared/types.ts'
import type { RawFailure } from '../shared/failure-rules.ts'
import {
  FAILURE_CODE,
  HTTP_FAILURE_PREFIX,
  QUEUED_FAILURE_PREFIX,
  classifyFailure,
  httpFailureCode,
  queuedFailureCode,
} from '../shared/failure-rules.ts'

export type { FailureAction, RawFailure }
export {
  FAILURE_CODE,
  HTTP_FAILURE_PREFIX,
  QUEUED_FAILURE_PREFIX,
  classifyFailure as outcome,
  httpFailureCode,
  queuedFailureCode,
}

/**
 * 归类一次更新的结局。
 *
 * 失败码只在这里解释一次；调用方只看 status，不再比对字符串。
 * @param entry - 更新结果。
 * @returns 对外结论。
 */
export function statusOf(entry: Pick<UpdateOutcome, 'result' | 'failure'>): UpdateStatus {
  if (entry.result === 'succeeded') return 'succeeded'
  if (entry.result === 'skipped') return 'skipped'
  if (entry.result === 'deferred') return 'deferred'
  switch (classifyFailure(entry.failure)) {
    case 'restart': return 'restart-required'
    case 'reinstall': return 'reinstall-required'
    case 'retry': return 'retryable'
    default: return 'permanent'
  }
}

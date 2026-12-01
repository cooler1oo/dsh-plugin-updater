/**
 * drain 排队更新的适配层。
 *
 * 市场和本插件是两个进程视角：市场把更新排进 drain 队列后，可能执行成功、
 * 失败，也可能随着宿主重启一起消失。阶段与判定都在 deferred.ts，这里只负责
 * 把「市场操作状态 + 已装版本」翻译成统一的现场事实，并保留旧的判定出口。
 */
import { register, verdict } from './deferred.ts'
import type { DeferredState } from './deferred.ts'
import type { PendingUpdate } from './state-file.ts'

/** 判定需要的全部事实。 */
export interface PendingFacts {
  /** 市场操作状态；查不到时为 'unknown'。 */
  opState: string
  /** 市场里还能查到这条操作吗；宿主重启后为 false。 */
  opFound: boolean
  /** 市场记录的已装版本。 */
  installed: string | null
  /** 这次更新的目标版本。 */
  target: string
  /** 登记至今的毫秒数。 */
  ageMs: number
  /** 登记多久后不再等待。 */
  staleMs: number
}

/** 收尾结论：继续等、成功、失败。 */
export type PendingVerdict =
  | { kind: 'wait' }
  | { kind: 'succeeded'; to: string }
  | { kind: 'failed'; code: string; message: string }

/** 把磁盘上的排队登记翻译成统一的延迟更新状态。 */
export function drainState(pending: PendingUpdate): DeferredState {
  return register({
    name: pending.name, target: pending.to, source: 'drain', since: pending.since, note: pending.note,
  })
}

/**
 * 根据已装版本与操作状态判断排队更新是否已经收尾。
 * @param facts - 判定事实。
 * @returns 收尾结论。
 */
export function judgePending(facts: PendingFacts): PendingVerdict {
  const decision = verdict(register({ name: '', target: facts.target, source: 'drain' }), {
    installed: facts.installed,
    opState: facts.opState,
    opFound: facts.opFound,
    boot: '',
    hasActiveSessions: false,
    ageMs: facts.ageMs,
    staleMs: facts.staleMs,
  })
  if (decision.kind === 'succeeded') return { kind: 'succeeded', to: decision.to }
  if (decision.kind === 'failed') return { kind: 'failed', code: decision.code, message: decision.message }
  return { kind: 'wait' }
}

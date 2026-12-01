/**
 * 排队更新的收尾判定。
 *
 * 市场和本插件是两个进程视角：市场把更新排进 drain 队列后，可能执行成功、
 * 失败，也可能随着宿主重启一起消失。只看操作状态不够（重启后查询直接 404），
 * 所以以「已装版本是否等于目标」为最终事实。
 */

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

/**
 * 根据已装版本与操作状态判断排队更新是否已经收尾。
 * @param facts - 判定事实。
 * @returns 收尾结论。
 */
export function judgePending(facts: PendingFacts): PendingVerdict {
  // 版本对上就是装成了，不管市场那边说成功还是查不到。
  if (facts.installed !== null && facts.installed !== '' && facts.installed === facts.target) {
    return { kind: 'succeeded', to: facts.installed }
  }
  if (!facts.opFound) {
    // 操作记录只活在市场进程里：查不到就说明那次排队已经不可能再执行。
    return { kind: 'failed', code: 'PENDING_LOST', message: '排队登记已失效：宿主重启过，这次更新没落地' }
  }
  if (facts.opState === 'succeeded') return { kind: 'succeeded', to: facts.installed ?? facts.target }
  if (facts.opState === 'failed' || facts.opState === 'cancelled' || facts.opState === 'rolled-back') {
    return { kind: 'failed', code: `QUEUED_${facts.opState.toUpperCase()}`, message: `排队更新最终${facts.opState}` }
  }
  if (facts.ageMs >= facts.staleMs) {
    return { kind: 'failed', code: 'PENDING_TIMEOUT', message: '排队更新超时仍未落地' }
  }
  return { kind: 'wait' }
}

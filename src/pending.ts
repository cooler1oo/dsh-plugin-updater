/**
 * drain 排队更新的适配层。
 *
 * 市场和本插件是两个进程视角：市场把更新排进 drain 队列后，可能执行成功、
 * 失败，也可能随着宿主重启一起消失。阶段与判定都在 deferred.ts，这里只负责
 * 把「市场操作状态 + 已装版本」翻译成统一的现场事实。
 */
import { register } from './deferred.ts'
import type { DeferredState } from './deferred.ts'
import type { PendingUpdate } from './state-file.ts'

/** 把磁盘上的排队登记翻译成统一的延迟更新状态。 */
export function drainState(pending: PendingUpdate): DeferredState {
  return register({
    name: pending.name, target: pending.to, source: 'drain', since: pending.since, note: pending.note,
  })
}

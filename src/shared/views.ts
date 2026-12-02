/**
 * 纯展示投影函数：把延迟更新状态映射成对外状态接口视图（仅依赖 src/shared/types.ts）。
 */
import type { DeferredState, PendingView, RestartItem, RestartMode, RestartView } from './types.ts'

/** 取出重启待办中的完整插件清单；兼容旧版没有 items 字段的单包磁盘文件。 */
export function restartItemsOf(state: Pick<DeferredState, 'packageName' | 'target' | 'items'>): RestartItem[] {
  if (Array.isArray(state.items) && state.items.length > 0) {
    return state.items.map((item) => ({ packageName: item.packageName, target: item.target }))
  }
  return [{ packageName: state.packageName, target: state.target }]
}

/** 取出重启待办的触发模式；旧磁盘文件缺省按 auto 处理。 */
export function restartModeOf(state: Pick<DeferredState, 'mode'>): RestartMode {
  return state.mode === 'manual' ? 'manual' : 'auto'
}

/** 对外状态接口的排队投影：字段名沿用旧契约，前端不用改。 */
export function pendingView(state: DeferredState | null): PendingView | null {
  return state === null
    ? null
    : {
        name: state.packageName,
        operationId: state.operationId ?? '',
        note: state.note ?? '',
        since: state.since,
      }
}

/** 对外状态接口的重启投影：如实反映 pending / relaunching / failed，不再吞掉失败态。 */
export function restartView(state: DeferredState | null): RestartView | null {
  if (state === null || state.phase === 'converged' || state.phase === 'idle') return null
  const phase: RestartView['phase'] = state.phase === 'pending'
    ? 'pending'
    : state.phase === 'failed'
      ? 'failed'
      : 'relaunching'
  const view: RestartView = {
    name: state.packageName,
    target: state.target,
    attempts: state.attempts,
    phase,
    mode: restartModeOf(state),
    items: restartItemsOf(state),
  }
  if (phase === 'failed') {
    view.failureMessage = state.failure?.message ?? '重启或收尾失败'
  }
  return view
}

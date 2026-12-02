/**
 * 概览页视图组件：状态卡片 + 实时更新日志。
 */
import type { HistoryEntry, Snapshot, UpdaterConfig } from '../shared/types.ts'
import { LiveLog } from './records.tsx'
import { formatLocalDateTime } from './format.ts'

/** 概览标签页：状态卡片 + 实时更新日志。 */
export function OverviewTab({ snapshot, config, history, busy, onUpdateAll, onRefresh }: {
  snapshot: Snapshot | null
  config: UpdaterConfig | null
  history: HistoryEntry[]
  busy: string | null
  onUpdateAll: () => Promise<void>
  onRefresh: () => Promise<void>
}): JSX.Element {
  const count = snapshot?.items.length ?? 0
  const checkedLabel = snapshot === null || snapshot.checkedAt.startsWith('1970')
    ? '尚未检测'
    : formatLocalDateTime(snapshot.checkedAt)
  const okCount = history.filter(h => h.result === 'succeeded').length
  const failCount = history.filter(h => h.result === 'failed').length

  return (
    <div>
      <div className="upd-card">
        <div className="upd-num">{count}</div>
        <div className="upd-label">个插件可更新</div>
        <div className="upd-label" style={{ marginTop: 8 }}>
          共扫描 {snapshot?.total ?? 0} 个插件 · 最近检测 {checkedLabel}
        </div>
        <div className="upd-label" style={{ marginTop: 4 }}>
          自动更新{config?.autoUpdate === true ? '已开启' : '已关闭'} · 每 {config?.checkIntervalSeconds ?? 30} 秒检查一次
        </div>
        <div className="upd-label" style={{ marginTop: 4 }}>
          历史记录：成功 {okCount} 次，失败 {failCount} 次
        </div>
        {count === 0 ? <div className="upd-label" style={{ marginTop: 10 }}>全部为最新版本</div> : null}
        <div style={{ display: 'flex', gap: 8, marginTop: 12 }}>
          <button className="upd-btn primary" disabled={count === 0 || busy === '__all__'}
            onClick={() => { void onUpdateAll() }}>
            {busy === '__all__' ? '逐个更新中…' : '全部更新'}
          </button>
          <button className="upd-btn" onClick={() => { void onRefresh() }} disabled={busy === '__refresh__'}>
            {busy === '__refresh__' ? '检测中…' : '立即检测'}
          </button>
        </div>
      </div>
      <div className="upd-sec">实时更新日志</div>
      <LiveLog entries={history} />
    </div>
  )
}

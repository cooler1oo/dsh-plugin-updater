/**
 * 顶部待重启卡片：按 failed / relaunching / pending(auto|manual) 四态展示，并负责立即重启二次确认。
 */
import type { RestartView } from '../shared/types.ts'

/** 立即重启前的二次确认文案。 */
export const RESTART_CONFIRM_MESSAGE = '确定立即重启 DSH 以加载新版本吗？当前正在进行的对话可能会被中断。'

/** 弹出立即重启二次确认框（与 RestartCard 保持一致）。 */
export function confirmRestart(): boolean {
  if (typeof window === 'undefined' || typeof window.confirm !== 'function') return true
  return window.confirm(RESTART_CONFIRM_MESSAGE)
}

/** 顶部待重启卡片。 */
export function RestartCard({ restart, allowRestart, busy, onRestartNow, onDismiss }: {
  restart: RestartView
  allowRestart: boolean
  busy: boolean
  onRestartNow: () => Promise<void>
  onDismiss: () => Promise<void>
}): JSX.Element {
  const items = Array.isArray(restart.items) && restart.items.length > 0
    ? restart.items
    : [{ packageName: restart.name, target: restart.target }]

  const handleRestartClick = (): void => {
    if (!confirmRestart()) return
    void onRestartNow()
  }

  if (restart.phase === 'failed') {
    return (
      <div className="upd-card" style={{ marginBottom: 14, borderColor: '#6b2222' }}>
        <div className="upd-label">重启或收尾失败</div>
        {items.map((item) => (
          <div key={item.packageName} className="upd-name" style={{ marginTop: 6 }}>
            {item.packageName} → {item.target}
          </div>
        ))}
        <div className="upd-label" style={{ marginTop: 6, color: '#ff8a8a' }}>
          {restart.failureMessage ?? '重启或收尾失败'}
        </div>
        <div style={{ display: 'flex', gap: 8, marginTop: 10 }}>
          <button className="upd-btn primary" disabled={busy} onClick={handleRestartClick}>
            {busy ? '处理中…' : '重试重启'}
          </button>
          <button className="upd-btn" disabled={busy} onClick={() => { void onDismiss() }}>
            忽略
          </button>
        </div>
      </div>
    )
  }

  if (restart.phase === 'relaunching') {
    return (
      <div className="upd-card" style={{ marginBottom: 14, borderColor: '#4a2a1b' }}>
        <div className="upd-label">正在重启 DSH 加载新版本…</div>
        {items.map((item) => (
          <div key={item.packageName} className="upd-name" style={{ marginTop: 6 }}>
            {item.packageName} → {item.target}
          </div>
        ))}
      </div>
    )
  }

  const isAuto = restart.mode === 'auto' && allowRestart
  return (
    <div className="upd-card" style={{ marginBottom: 14, borderColor: '#4a2a1b' }}>
      <div className="upd-label">{isAuto ? '待自动重启 DSH' : '待重启 DSH'}</div>
      {items.map((item) => (
        <div key={item.packageName} className="upd-name" style={{ marginTop: 6 }}>
          {item.packageName} → {item.target}
        </div>
      ))}
      <div className="upd-label" style={{ marginTop: 6 }}>
        {isAuto ? '正在等待当前对话结束后自动重启' : '已装好，重启 DSH 后生效'}
      </div>
      <div style={{ display: 'flex', gap: 8, marginTop: 10 }}>
        <button className="upd-btn primary" disabled={busy} onClick={handleRestartClick}>
          {busy ? '重启中…' : '立即重启 DSH'}
        </button>
      </div>
    </div>
  )
}

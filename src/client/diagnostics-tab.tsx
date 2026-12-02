/**
 * 诊断页视图组件：最近运行日志。
 */
import { formatLogLine } from './format.ts'

/** 诊断标签页：最近运行日志。 */
export function DiagnosticsTab({ logs, onLoadLogs }: {
  logs: string[]
  onLoadLogs: () => Promise<void>
}): JSX.Element {
  return (
    <div>
      <div className="upd-sec">最近运行日志（{logs.length} 行）</div>
      {logs.length === 0
        ? <div className="upd-muted">还没有日志</div>
        : <pre className="upd-logs">{logs.slice().reverse().map(formatLogLine).join('\n')}</pre>}
      <button className="upd-btn" style={{ marginTop: 10 }} onClick={() => { void onLoadLogs() }}>刷新日志</button>
    </div>
  )
}

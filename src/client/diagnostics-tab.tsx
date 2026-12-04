/**
 * 诊断页视图组件：一键导出脱敏综合诊断包、插件稳定性画像（近 30 天）与最近运行日志。
 */
import { useMemo } from 'react'
import { buildDiagnosticsMarkdown } from '../shared/diagnostics-export.ts'
import { formatExportTimestamp } from '../shared/history-export.ts'
import type { HealthRepairResult, HealthReport } from '../shared/health.ts'
import type { PluginPolicies, PolicyPatch } from '../shared/policy.ts'
import { computePluginStability } from '../shared/stability.ts'
import type { HistoryEntry, UpdaterConfig } from '../shared/types.ts'
import { downloadTextFile, formatLogLine } from './format.ts'
import { HealthPanel } from './health-panel.tsx'
import { StabilityPanel } from './stability-panel.tsx'

/** 诊断标签页：综合诊断包导出、插件稳定性画像与最近运行日志。 */
export function DiagnosticsTab({
  config,
  policies,
  history,
  health,
  logs,
  busy,
  onLoadLogs,
  onRescanHealth,
  onRepairHealth,
  onUpdatePolicy,
}: {
  config: UpdaterConfig | null
  policies: PluginPolicies
  history: HistoryEntry[]
  health: HealthReport | null
  logs: string[]
  busy: string | null
  onLoadLogs: () => Promise<void>
  onRescanHealth: () => Promise<void>
  onRepairHealth: () => Promise<HealthRepairResult | null>
  onUpdatePolicy: (name: string, patch: PolicyPatch) => Promise<void>
}): JSX.Element {
  const stability = useMemo(() => computePluginStability(history, policies), [history, policies])

  const handleExportDiagnostics = (): void => {
    const now = new Date()
    const content = buildDiagnosticsMarkdown({
      config,
      policies,
      history,
      stability,
      logs,
      exportedAt: now,
    })
    downloadTextFile(`dsh-updater-diagnostics-${formatExportTimestamp(now)}.md`, content)
  }

  return (
    <div>
      <div className="upd-head" style={{ marginBottom: 8 }}>
        <span className="upd-muted">一键导出已脱敏的配置、策略、稳定性画像、历史摘要与运行日志</span>
        <button className="upd-btn primary" onClick={handleExportDiagnostics}>导出诊断包</button>
      </div>

      <HealthPanel
        report={health}
        busy={busy}
        onRescan={onRescanHealth}
        onRepair={onRepairHealth}
      />

      <StabilityPanel
        items={stability}
        policies={policies}
        busy={busy}
        onUpdatePolicy={onUpdatePolicy}
      />

      <div className="upd-sec">最近运行日志（{logs.length} 行）</div>
      {logs.length === 0
        ? <div className="upd-muted">还没有日志</div>
        : <pre className="upd-logs">{logs.slice().reverse().map(formatLogLine).join('\n')}</pre>}
      <button className="upd-btn" style={{ marginTop: 10 }} onClick={() => { void onLoadLogs() }}>刷新日志</button>
    </div>
  )
}

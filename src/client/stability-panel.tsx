/**
 * 诊断页插件稳定性画像面板：展示近 30 天插件更新稳定性指标与一键转仅手动/忽略建议操作。
 */
import type { PluginPolicies, PolicyPatch } from '../shared/policy.ts'
import { STABILITY_WINDOW_DAYS, type PluginStability } from '../shared/stability.ts'
import { policyBusyKey } from './format.ts'

/** 插件稳定性画像列表。 */
export function StabilityPanel({
  items,
  policies,
  busy,
  onUpdatePolicy,
}: {
  items: readonly PluginStability[]
  policies: PluginPolicies
  busy: string | null
  onUpdatePolicy: (name: string, patch: PolicyPatch) => Promise<void>
}): JSX.Element {
  return (
    <div>
      <div className="upd-sec">插件稳定性画像（近 {STABILITY_WINDOW_DAYS} 天）</div>
      {items.length === 0 ? (
        <div className="upd-muted">近 {STABILITY_WINDOW_DAYS} 天内暂无有效更新记录。</div>
      ) : (
        <div>
          {items.map(item => {
            const isBusy = busy === policyBusyKey(item.name)
            const isManualOnly = policies[item.name]?.manualOnly === true
            const rateText = item.successRate === null ? '—' : `${item.successRate}%`
            return (
              <div key={item.name} className="upd-row" style={{ alignItems: 'flex-start', flexWrap: 'wrap' }}>
                <div style={{ flex: '1 1 240px', minWidth: 0 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                    <span className="upd-name">{item.name}</span>
                    {item.isLowStability ? <span className="upd-badge err">稳定性偏低</span> : null}
                    {isManualOnly ? <span className="upd-badge idle">仅手动</span> : null}
                  </div>
                  <div className="upd-ver" style={{ marginTop: 4 }}>
                    有效更新 {item.effectiveUpdates} 次 · 成功 {item.succeededCount} · 失败 {item.failedCount} · 回退 {item.rollbackCount} · 成功率 <b>{rateText}</b>
                  </div>
                </div>
                {item.suggestionVisible ? (
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                    <button
                      className="upd-btn warn"
                      disabled={isBusy}
                      onClick={() => { void onUpdatePolicy(item.name, { manualOnly: true }) }}
                    >
                      改为仅手动更新
                    </button>
                    <button
                      className="upd-btn"
                      disabled={isBusy}
                      onClick={() => { void onUpdatePolicy(item.name, { stabilityDismissedAt: item.lastIncidentAt }) }}
                    >
                      忽略此建议
                    </button>
                  </div>
                ) : null}
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}

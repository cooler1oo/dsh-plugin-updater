/**
 * 本机健康体检与二次确认一键修复面板（client 层）。
 *
 * 展示三类本机异常（启用清单丢失、包目录残缺、已装版本与清单不一致），
 * 点击一键修复前强制弹出二次确认，确认后执行修复并即时刷新最新体检结果。
 */
import { useEffect, useState } from 'react'
import type { HealthRepairResult, HealthReport } from '../shared/health.ts'
import { healthIssueLabel } from '../shared/health.ts'
import { formatLocalDateTime } from './format.ts'

/** 本机健康体检面板。 */
export function HealthPanel({
  report,
  busy,
  onRescan,
  onRepair,
}: {
  report: HealthReport | null
  busy: string | null
  onRescan: () => Promise<void>
  onRepair: () => Promise<HealthRepairResult | null>
}): JSX.Element {
  const [confirming, setConfirming] = useState(false)
  const [lastResult, setLastResult] = useState<HealthRepairResult | null>(null)

  const scanning = busy === '__health_scan__'
  const repairing = busy === '__health_repair__'
  const issues = report?.issues ?? []
  const fixableCount = issues.filter((item) => item.fixable).length

  useEffect(() => {
    if (fixableCount === 0 && confirming) {
      setConfirming(false)
    }
  }, [fixableCount, confirming])

  const handleConfirmRepair = async (): Promise<void> => {
    setConfirming(false)
    setLastResult(null)
    const result = await onRepair()
    if (result !== null) setLastResult(result)
  }

  return (
    <div className="upd-card" style={{ marginBottom: 14 }}>
      <div className="upd-head" style={{ marginBottom: 8 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <span className="upd-title" style={{ fontSize: 13.5 }}>本机健康体检</span>
          {report === null ? (
            <span className="upd-badge idle">未检测</span>
          ) : report.error !== undefined ? (
            <span className="upd-badge warn">无法检测</span>
          ) : report.ok ? (
            <span className="upd-badge ok">健康（{report.scannedCount} 个插件）</span>
          ) : (
            <span className="upd-badge err">发现 {issues.length} 项异常</span>
          )}
        </div>
        <div style={{ display: 'flex', gap: 6 }}>
          <button
            className="upd-btn"
            disabled={scanning || repairing}
            onClick={() => {
              setConfirming(false)
              setLastResult(null)
              void onRescan()
            }}
          >
            {scanning ? '体检中…' : '重新体检'}
          </button>
          {issues.length > 0 && fixableCount > 0 ? (
            <button
              className="upd-btn warn"
              disabled={scanning || repairing}
              onClick={() => { setConfirming(true) }}
            >
              {repairing ? '修复中…' : '一键修复'}
            </button>
          ) : null}
        </div>
      </div>

      {report !== null ? (
        <div className="upd-label" style={{ marginBottom: issues.length > 0 || report.error !== undefined ? 10 : 0 }}>
          上次体检：{formatLocalDateTime(report.checkedAt)} · 只读扫描，不修改本机文件
        </div>
      ) : null}

      {report?.error !== undefined ? (
        <div className="upd-notice err" style={{ marginBottom: 0 }}>{report.error}</div>
      ) : null}

      {confirming && fixableCount > 0 ? (
        <div
          style={{
            marginBottom: 10,
            padding: '10px 12px',
            borderRadius: 8,
            background: 'rgba(251,191,36,.1)',
            border: '1px solid rgba(251,191,36,.35)',
          }}
        >
          <div style={{ fontWeight: 600, color: '#fbbf24', marginBottom: 4 }}>
            确认执行一键修复？
          </div>
          <div className="upd-label" style={{ color: '#e8eef8', marginBottom: 8 }}>
            将按清单重装残缺/版本不符的插件包，并补回丢失的启用清单条目（共 {fixableCount} 项可自动修复）。修复过程中会写入本机 profile 目录。
          </div>
          <div style={{ display: 'flex', gap: 8 }}>
            <button
              className="upd-btn primary"
              disabled={repairing}
              onClick={() => { void handleConfirmRepair() }}
            >
              确认修复
            </button>
            <button
              className="upd-btn"
              disabled={repairing}
              onClick={() => { setConfirming(false) }}
            >
              取消
            </button>
          </div>
        </div>
      ) : null}

      {lastResult !== null ? (
        <div className={`upd-notice${lastResult.ok ? '' : ' err'}`} style={{ marginBottom: issues.length > 0 ? 10 : 0 }}>
          {lastResult.message}
        </div>
      ) : null}

      {issues.length > 0 ? (
        <div>
          {issues.map((issue, idx) => (
            <div key={`${issue.name}:${issue.kind}:${idx}`} className="upd-row">
              <div style={{ minWidth: 0, flex: 1 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                  <span className="upd-name">{issue.name}</span>
                  <span className="upd-badge err">{healthIssueLabel(issue.kind)}</span>
                </div>
                <div className="upd-ver" style={{ marginTop: 4 }}>{issue.message}</div>
                <div className="upd-label" style={{ marginTop: 2 }}>建议操作：{issue.fixHint}</div>
              </div>
              {issue.declared !== undefined ? (
                <div className="upd-label" style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                  <div>清单：{issue.declared}</div>
                  <div>已装：{issue.installed ?? '缺失'}</div>
                </div>
              ) : null}
            </div>
          ))}
        </div>
      ) : report !== null && report.ok ? (
        <div className="upd-label" style={{ marginTop: 6 }}>
          全部 {report.scannedCount} 个已装插件启用清单完整、包目录正常且满足清单版本范围。
        </div>
      ) : null}
    </div>
  )
}

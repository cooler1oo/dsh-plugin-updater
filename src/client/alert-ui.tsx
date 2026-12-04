/**
 * 三位一体内置推送提醒 UI 组件（client 层）：
 * 1. FloatingAlertCard：DSH 窗口左上角内置悬浮推送卡片（固定 z-index: 900）；
 * 2. UpdaterOverlay：宿主 `shell.overlay` 优先挂载组件；
 * 3. UpdaterIcon：侧栏 `⟳` 图标（含未处理告警红点徽标 + `createPortal` 降级渲染）；
 * 4. PanelAlertCard：更新台面板顶部常驻告警卡（提供直达修复 / 查看失败 / 立即重启快捷操作）。
 *
 * 严守 ADR-0005：全插件零 Windows 系统通知，绝不调用 Notification API。
 */
import { useEffect, useLayoutEffect, useState } from 'react'
import { createPortal } from 'react-dom'
import type { AlertActionTarget, AlertSummary } from '../shared/alerts.ts'
import type { AlertBridgeSnapshot, PanelTabTarget } from './alert-bridge.ts'
import { alertBridge } from './alert-bridge.ts'
import { fetchStatus, restartHost } from './api.ts'
import { confirmRestart } from './restart-card.tsx'

/** 悬浮卡片固定层级（高于常规内容，不遮挡宿主关键模态弹窗）。 */
export const FLOATING_ALERT_Z_INDEX = 900

/** 订阅前端共享状态桥（单一状态源）的 React Hook，供覆盖层、侧栏图标与主面板共用。 */
export function useAlertBridge(): AlertBridgeSnapshot {
  const [snap, setSnap] = useState<AlertBridgeSnapshot>(() => alertBridge.getSnapshot())
  useEffect(() => {
    setSnap(alertBridge.getSnapshot())
    return alertBridge.subscribe(() => { setSnap(alertBridge.getSnapshot()) })
  }, [])
  return snap
}

/** 尝试点击侧栏更新台入口按钮以打开面板（若面板已打开则不再点击，避免误关面板）。 */
function focusUpdaterPanel(): void {
  if (alertBridge.getSnapshot().panelOpen) return
  if (typeof document === 'undefined') return
  const trigger = document.querySelector<HTMLElement>('[data-updater-sidebar-icon="1"]')
  const btn = trigger?.closest('button') ?? trigger?.parentElement
  if (btn !== null && btn !== undefined && typeof btn.click === 'function') {
    btn.click()
  }
}

/** DSH 窗口左上角内置悬浮推送卡片。 */
export function FloatingAlertCard({ summary }: { summary: AlertSummary }): JSX.Element {
  const [restarting, setRestarting] = useState(false)
  const [restartError, setRestartError] = useState<string | null>(null)

  const handleAction = async (target: AlertActionTarget): Promise<void> => {
    if (target === 'restart') {
      if (!confirmRestart()) return
      setRestarting(true)
      setRestartError(null)
      try {
        const res = await restartHost()
        if (!res.ok) {
          setRestartError(res.message ?? '重启失败，请稍后重试')
          void alertBridge.refreshStatus(fetchStatus, { force: true }).catch(() => {
            /* 刷新失败时保留当前错误提示，静默等待下次轮询 */
          })
          return
        }
        alertBridge.dismissToast()
        void alertBridge.refreshStatus(fetchStatus, { force: true }).catch(() => {
          /* 重启中连接断开时静默等待下次轮询 */
        })
      } catch (cause) {
        setRestartError(cause instanceof Error ? cause.message : String(cause))
      } finally {
        setRestarting(false)
      }
      return
    }
    const nextTab: PanelTabTarget = target === 'diagnostics' ? 'logs' : 'overview'
    alertBridge.requestTab(nextTab)
    alertBridge.dismissToast()
    focusUpdaterPanel()
  }

  return (
    <div
      className="upd-toast"
      role="status"
      style={{
        position: 'fixed',
        top: 14,
        left: 14,
        zIndex: FLOATING_ALERT_Z_INDEX,
        width: 340,
        maxWidth: 'calc(100vw - 28px)',
        padding: '12px 14px',
        borderRadius: 11,
        background: 'linear-gradient(160deg,#12243d,#0a1526)',
        border: '1px solid rgba(255,61,110,.45)',
        boxShadow: '0 12px 32px rgba(0,0,0,.55)',
        color: '#e8eef8',
        fontSize: 12.5,
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, marginBottom: 8 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontWeight: 600 }}>
          <span
            style={{
              width: 8,
              height: 8,
              borderRadius: '50%',
              background: '#ff3d6e',
              display: 'inline-block',
            }}
          />
          <span>插件更新台提醒</span>
        </div>
        <button
          className="upd-btn"
          style={{ padding: '2px 7px', fontSize: 11 }}
          title="本次启动不再弹出，侧栏红点与面板告警卡仍保留"
          onClick={() => { alertBridge.dismissToast() }}
        >
          关闭
        </button>
      </div>

      <div style={{ display: 'flex', flexDirection: 'column', gap: 7 }}>
        {summary.items.map((item) => (
          <div
            key={item.kind}
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 8,
              padding: '7px 9px',
              borderRadius: 8,
              background: 'rgba(16,32,54,.85)',
              border: '1px solid #1b3050',
            }}
          >
            <div style={{ minWidth: 0, flex: 1 }}>
              <div style={{ fontWeight: 600, color: '#ff7a9c', fontSize: 12 }}>{item.title}</div>
              <div className="upd-label" style={{ marginTop: 2, color: '#94a7c4' }}>{item.detail}</div>
            </div>
            <button
              className="upd-btn primary"
              style={{ padding: '4px 9px', fontSize: 11, whiteSpace: 'nowrap' }}
              disabled={restarting && item.actionTarget === 'restart'}
              onClick={() => { void handleAction(item.actionTarget) }}
            >
              {restarting && item.actionTarget === 'restart' ? '重启中…' : item.actionLabel}
            </button>
          </div>
        ))}
      </div>

      {restartError !== null ? (
        <div
          className="upd-notice err"
          style={{ marginTop: 8, marginBottom: 0, fontSize: 11.5, padding: '6px 8px' }}
        >
          {restartError}
        </div>
      ) : null}
    </div>
  )
}

/** 宿主 `shell.overlay` 优先挂载的覆盖层组件。 */
export function UpdaterOverlay(): JSX.Element | null {
  const snap = useAlertBridge()

  // 使用 useLayoutEffect 在浏览器绘制前同步注册覆盖层挂载态，消除晚挂载 1 帧双渲染闪烁。
  useLayoutEffect(() => {
    alertBridge.setOverlayMounted(true)
    return () => {
      alertBridge.setOverlayMounted(false)
    }
  }, [])

  useEffect(() => alertBridge.ensurePolling(fetchStatus), [])

  if (!snap.toastVisible || !snap.summary.hasAlerts) return null
  return <FloatingAlertCard summary={snap.summary} />
}

/** 侧栏 `⟳` 图标：存在未处理告警时显示红点徽标；若宿主未挂载 shell.overlay，通过 createPortal 降级渲染悬浮卡片。 */
export function UpdaterIcon(): JSX.Element {
  const snap = useAlertBridge()

  useEffect(() => alertBridge.ensurePolling(fetchStatus), [])

  const showPortalFallback = !snap.overlayMounted
    && snap.toastVisible
    && snap.summary.hasAlerts
    && typeof document !== 'undefined'
    && document.body !== null
    && document.body !== undefined

  return (
    <>
      <span
        data-updater-sidebar-icon="1"
        title={snap.summary.hasAlerts ? `插件更新台（${snap.summary.totalCount} 项待处理提醒）` : '插件更新台'}
        style={{ position: 'relative', display: 'inline-flex', alignItems: 'center', fontSize: 15, lineHeight: 1 }}
      >
        ⟳
        {snap.summary.hasAlerts ? (
          <span
            data-updater-alert-dot="1"
            style={{
              position: 'absolute',
              top: -2,
              right: -3,
              width: 7,
              height: 7,
              borderRadius: '50%',
              background: '#ff3d6e',
              boxShadow: '0 0 0 1.5px #0a1526',
            }}
          />
        ) : null}
      </span>
      {showPortalFallback ? createPortal(<FloatingAlertCard summary={snap.summary} />, document.body) : null}
    </>
  )
}

/** 更新台面板顶部常驻告警卡：汇总当前未处理问题并提供一键直达入口。 */
export function PanelAlertCard({
  summary,
  busy,
  onNavigate,
  onRestartNow,
}: {
  summary: AlertSummary
  busy: string | null
  onNavigate: (tab: PanelTabTarget) => void
  onRestartNow: () => Promise<void>
}): JSX.Element | null {
  if (!summary.hasAlerts) return null

  return (
    <div
      className="upd-card"
      style={{
        marginBottom: 14,
        borderColor: 'rgba(255,61,110,.42)',
        background: 'linear-gradient(160deg,#18172e,#0a1526)',
      }}
    >
      <div className="upd-head" style={{ marginBottom: 8 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <span className="upd-badge err">待处理告警 · {summary.totalCount}</span>
          <span className="upd-label" style={{ color: '#e8eef8' }}>以下问题在修复或重启前将保持提示</span>
        </div>
      </div>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
        {summary.items.map((item) => (
          <div key={item.kind} className="upd-row">
            <div style={{ minWidth: 0, flex: 1 }}>
              <div className="upd-name" style={{ color: '#ff7a9c' }}>{item.title}</div>
              <div className="upd-label" style={{ marginTop: 2, color: '#94a7c4' }}>{item.detail}</div>
            </div>
            <button
              className="upd-btn primary"
              disabled={item.actionTarget === 'restart' && busy === '__restart__'}
              onClick={() => {
                if (item.actionTarget === 'restart') {
                  if (!confirmRestart()) return
                  void onRestartNow()
                } else {
                  onNavigate(item.actionTarget === 'diagnostics' ? 'logs' : 'overview')
                }
              }}
            >
              {item.actionTarget === 'restart' && busy === '__restart__' ? '重启中…' : item.actionLabel}
            </button>
          </div>
        ))}
      </div>
    </div>
  )
}

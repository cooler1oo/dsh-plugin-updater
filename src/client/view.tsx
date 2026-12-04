/**
 * 插件更新台的面板视图壳。
 *
 * 订阅前端共享状态桥（单一状态源）派生全部展示状态，
 * 负责 4 标签切换与用户操作编排，具体界面由子组件承接。
 */
import { useCallback, useEffect, useState } from 'react'
import type { HealthRepairResult } from '../shared/health.ts'
import type { PolicyPatch } from '../shared/policy.ts'
import { activeSnoozeUntil, snoozeRemainingMinutes } from '../shared/snooze.ts'
import type { UpdateOptions, UpdaterConfig } from '../shared/types.ts'
import type { StatusResponse } from './api.ts'
import {
  fetchStatus, fetchLogs, updatePlugin, updateAll, refresh, patchConfig, updatePolicy,
  restartHost, dismissRestart, fetchHealth, repairHealth, setSnooze,
} from './api.ts'
import { alertBridge } from './alert-bridge.ts'
import { PanelAlertCard, UpdaterIcon, useAlertBridge } from './alert-ui.tsx'
import { DiagnosticsTab } from './diagnostics-tab.tsx'
import { formatLocalDateTime, policyBusyKey } from './format.ts'
import { UpdatesListTab } from './list-tab.tsx'
import { OverviewTab } from './overview-tab.tsx'
import { RestartCard } from './restart-card.tsx'
import { SettingsTab } from './settings-tab.tsx'

export { UpdaterIcon }

/** 顶部标签页。 */
type Tab = 'overview' | 'list' | 'config' | 'logs'

/** 标签页定义。 */
const TABS: Array<[Tab, string]> = [['overview', '概览'], ['list', '列表'], ['config', '设置'], ['logs', '诊断']]

/** 主面板。 */
export function UpdaterPanel(): JSX.Element {
  const bridge = useAlertBridge()
  const [tab, setTab] = useState<Tab>('overview')
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [logs, setLogs] = useState<string[]>([])
  const [notice, setNotice] = useState<string | null>(null)

  const status = bridge.status
  const snapshot = status?.snapshot ?? null
  const config = status?.config ?? null
  const history = status?.history ?? []
  const policies = status?.policies ?? {}
  const pending = status?.pending ?? null
  const restart = status?.restart ?? null
  const health = status?.health ?? null
  const currentSnooze = activeSnoozeUntil(status?.snoozeUntil)
  const alertSummary = bridge.summary

  const load = useCallback(async (preserveError = false, force = false): Promise<void> => {
    try {
      await alertBridge.refreshStatus(fetchStatus, force ? { force: true } : undefined)
      if (!preserveError) setError(null)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    }
  }, [])

  const syncBridgeStatus = useCallback(async (patch: Partial<StatusResponse>): Promise<void> => {
    if (alertBridge.getSnapshot().status !== null) {
      alertBridge.patchStatus(patch)
    } else {
      await load(true, true)
    }
  }, [load])

  // 通知共享状态桥面板已打开（隐去悬浮卡并锁定本次会话不回弹），共享单一轮询与在途请求去重。
  useEffect(() => {
    alertBridge.setPanelOpen(true)
    const stopPoll = alertBridge.ensurePolling(fetchStatus)
    if (alertBridge.getSnapshot().status === null) {
      void load()
    }
    return () => {
      stopPoll()
      alertBridge.setPanelOpen(false)
    }
  }, [load])

  // 响应悬浮卡片发起的快捷标签页跳转请求。
  useEffect(() => {
    if (bridge.pendingTab === null) return
    const nextTab = alertBridge.consumePendingTab()
    if (nextTab !== null) setTab(nextTab)
  }, [bridge.pendingTab])

  const onLoadLogs = useCallback(async (): Promise<void> => {
    try {
      const data = await fetchLogs()
      setLogs(data.lines ?? [])
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    }
  }, [])

  // 切到诊断页时才去拉日志，避免每次打开面板都多打一次请求。
  useEffect(() => { if (tab === 'logs') void onLoadLogs() }, [tab, onLoadLogs])

  // 成功提示展示几秒后自动收起。
  useEffect(() => {
    if (notice === null) return
    const timer = setTimeout(() => { setNotice(null) }, 6000)
    return () => { clearTimeout(timer) }
  }, [notice])

  const showNotice = useCallback((message: string): void => {
    if (config?.notifyMode === 'silent') return
    setNotice(message)
  }, [config?.notifyMode])

  const runAction = async (tag: string, task: () => Promise<void>): Promise<void> => {
    setBusy(tag)
    setError(null)
    try {
      await task()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally { setBusy(null) }
  }

  const onUpdate = (name: string, opts?: UpdateOptions): Promise<void> => runAction(name, async () => {
    const res = await updatePlugin(name, opts)
    if (!res.ok) { setError(res.message ?? '更新失败'); await load(true, true); return }
    if (res.message !== undefined && res.message !== '') showNotice(res.message)
    await load(false, true)
  })

  const onUpdateAll = (): Promise<void> => runAction('__all__', async () => {
    const res = await updateAll()
    if (!res.ok) { setError(res.message ?? '更新失败'); await load(true, true); return }
    showNotice(`已完成 ${res.done} 个插件更新`)
    await load(false, true)
  })

  const onRestartNow = (): Promise<void> => runAction('__restart__', async () => {
    const res = await restartHost()
    if (!res.ok) { setError(res.message ?? '重启失败'); await load(true, true); return }
    showNotice(res.message ?? '正在重启 DSH 加载新版本…')
    await load(false, true)
  })

  const onDismissRestart = (): Promise<void> => runAction('__restart__', async () => {
    const res = await dismissRestart()
    if (!res.ok) { setError(res.message ?? '忽略失败'); await load(true, true); return }
    showNotice(res.message ?? '已忽略重启待办')
    await load(false, true)
  })

  const onRefresh = async (): Promise<void> => {
    setBusy('__refresh__')
    try {
      const res = await refresh()
      await syncBridgeStatus({ snapshot: res.snapshot })
      await load(false, true)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally { setBusy(null) }
  }

  const onChange = async (patch: Partial<UpdaterConfig>): Promise<UpdaterConfig | null> => {
    try {
      const res = await patchConfig(patch)
      setError(null)
      await syncBridgeStatus({ config: res.config })
      return res.config
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
      return null
    }
  }

  const onRescanHealth = (): Promise<void> => runAction('__health_scan__', async () => {
    const report = await fetchHealth(true)
    await syncBridgeStatus({ health: report })
  })

  const onRepairHealth = async (): Promise<HealthRepairResult | null> => {
    let result: HealthRepairResult | null = null
    await runAction('__health_repair__', async () => {
      result = await repairHealth()
      await syncBridgeStatus({ health: result.report })
      if (result.ok) showNotice(result.message)
      await load(true, true)
    })
    return result
  }

  const onToggleSnooze = (action: 'enable' | 'clear'): Promise<void> => runAction('__snooze__', async () => {
    const res = await setSnooze(action)
    if (!res.ok) { setError(res.message ?? '切换临时勿扰失败'); return }
    await syncBridgeStatus({ snoozeUntil: res.snoozeUntil })
    showNotice(res.message ?? (action === 'enable' ? '已开启临时勿扰 2 小时' : '已解除临时勿扰'))
  })

  const onUpdatePolicy = (name: string, patch: PolicyPatch): Promise<void> => runAction(policyBusyKey(name), async () => {
    const res = await updatePolicy(name, patch)
    if (!res.ok) { setError(res.message ?? '更新策略失败'); return }
    await syncBridgeStatus({ policies: res.policies ?? {} })
    if (patch.reset === true) {
      showNotice(`已恢复 ${name} 默认更新策略`)
    } else if (patch.stabilityDismissedAt !== undefined && patch.manualOnly === undefined && patch.skipVersion === undefined) {
      showNotice(`已忽略 ${name} 的稳定性建议`)
    } else {
      showNotice(`已更新 ${name} 的更新策略`)
    }
  })

  if (error !== null && snapshot === null) {
    return <div className="upd-root upd-err">读取状态失败：{error}</div>
  }

  const items = snapshot?.items ?? []
  const silent = config?.notifyMode === 'silent'
  const snoozeMins = snoozeRemainingMinutes(currentSnooze)

  return (
    <div className="upd-root">
      <div className="upd-head">
        <span className="upd-title">插件更新台</span>
        <div style={{ display: 'flex', gap: 6 }}>
          {currentSnooze === null ? (
            <button
              className="upd-btn"
              onClick={() => { void onToggleSnooze('enable') }}
              disabled={busy === '__snooze__'}
            >
              {busy === '__snooze__' ? '处理中…' : '临时勿扰 2 小时'}
            </button>
          ) : (
            <button
              className="upd-btn warn"
              onClick={() => { void onToggleSnooze('clear') }}
              disabled={busy === '__snooze__'}
            >
              解除勿扰
            </button>
          )}
          <button className="upd-btn" onClick={() => { void onRefresh() }} disabled={busy === '__refresh__'}>
            {busy === '__refresh__' ? '检测中…' : '立即检测'}
          </button>
        </div>
      </div>

      {currentSnooze !== null ? (
        <div className="upd-card" style={{ marginBottom: 12, padding: '10px 14px', borderColor: 'rgba(251,191,36,.4)' }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap' }}>
            <div>
              <span className="upd-badge warn" style={{ marginRight: 8 }}>临时勿扰中</span>
              <span className="upd-label" style={{ color: '#e8eef8' }}>
                自动更新、自动重启与悬浮推送已暂停，至 {formatLocalDateTime(currentSnooze)}（剩余约 {snoozeMins} 分钟）
              </span>
            </div>
            <button
              className="upd-btn"
              onClick={() => { void onToggleSnooze('clear') }}
              disabled={busy === '__snooze__'}
            >
              立即恢复
            </button>
          </div>
        </div>
      ) : null}

      <div style={{ display: 'flex', gap: 6, marginBottom: 14 }}>
        {TABS.map(([key, label]) => (
          <button key={key} className="upd-btn"
            style={tab === key ? { borderColor: '#ff3d6e', color: '#ff7a9c' } : undefined}
            onClick={() => { setTab(key) }}>
            {label}
          </button>
        ))}
      </div>

      <PanelAlertCard
        summary={alertSummary}
        busy={busy}
        onNavigate={setTab}
        onRestartNow={onRestartNow}
      />

      {!silent && notice !== null ? <div className="upd-notice">{notice}</div> : null}
      {error !== null && snapshot !== null ? <div className="upd-notice err">{error}</div> : null}

      {restart !== null && restart !== undefined ? (
        <RestartCard
          restart={restart}
          allowRestart={config?.allowRestart ?? true}
          busy={busy === '__restart__'}
          onRestartNow={onRestartNow}
          onDismiss={onDismissRestart}
        />
      ) : null}

      {pending !== null ? (
        <div className="upd-card" style={{ marginBottom: 14 }}>
          <div className="upd-label">排队中的更新</div>
          <div className="upd-name" style={{ marginTop: 6 }}>{pending.name}</div>
          <div className="upd-label" style={{ marginTop: 4 }}>{pending.note}</div>
        </div>
      ) : null}

      {tab === 'overview' ? (
        <OverviewTab
          snapshot={snapshot}
          config={config}
          policies={policies}
          history={history}
          busy={busy}
          onUpdateAll={onUpdateAll}
          onRefresh={onRefresh}
        />
      ) : null}

      {tab === 'list' ? (
        <UpdatesListTab
          items={items}
          policies={policies}
          history={history}
          busy={busy}
          onUpdate={onUpdate}
          onUpdatePolicy={onUpdatePolicy}
          onNotice={showNotice}
          onError={setError}
          onDone={async () => { await load(true, true) }}
        />
      ) : null}

      {tab === 'config' && config !== null ? (
        <SettingsTab
          config={config}
          policies={policies}
          busy={busy}
          onChange={onChange}
          onUpdatePolicy={onUpdatePolicy}
        />
      ) : null}

      {tab === 'logs' ? (
        <DiagnosticsTab
          config={config}
          policies={policies}
          history={history}
          health={health}
          logs={logs}
          busy={busy}
          onLoadLogs={onLoadLogs}
          onRescanHealth={onRescanHealth}
          onRepairHealth={onRepairHealth}
          onUpdatePolicy={onUpdatePolicy}
        />
      ) : null}
    </div>
  )
}

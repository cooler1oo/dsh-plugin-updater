/**
 * 插件更新台的面板视图。
 *
 * 四块界面：概览与实时日志、可更新与成功记录列表、配置面板、诊断日志。
 */
import { useCallback, useEffect, useState } from 'react'
import type { HistoryEntry } from '../history.ts'
import type { Snapshot, UpdateItem, UpdaterConfig } from '../types.ts'
import type { StatusResponse } from './api.ts'
import {
  fetchStatus, fetchLogs, updatePlugin, updateAll, refresh, patchConfig,
  restartHost, dismissRestart,
} from './api.ts'
import { LiveLog, SuccessRecords } from './records.tsx'
import { formatLocalDateTime, formatLogLine } from './format.ts'

/** 侧栏图标。 */
export function UpdaterIcon(): JSX.Element {
  return <span title="插件更新台" style={{ fontSize: 15, lineHeight: 1 }}>⟳</span>
}

/** 顶部标签页。 */
type Tab = 'overview' | 'list' | 'config' | 'logs'

/** 面板自动轮询状态的周期（毫秒），保证后台巡查产生的日志能实时显示。 */
const STATUS_POLL_MS = 15_000

/** 主面板。 */
export function UpdaterPanel(): JSX.Element {
  const [tab, setTab] = useState<Tab>('overview')
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null)
  const [config, setConfig] = useState<UpdaterConfig | null>(null)
  const [history, setHistory] = useState<HistoryEntry[]>([])
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [pending, setPending] = useState<{ name: string; note: string } | null>(null)
  const [restart, setRestart] = useState<StatusResponse['restart']>(null)
  const [logs, setLogs] = useState<string[]>([])
  const [notice, setNotice] = useState<string | null>(null)

  const load = useCallback(async (preserveError = false): Promise<void> => {
    try {
      const data = await fetchStatus()
      setSnapshot(data.snapshot)
      setConfig(data.config)
      setHistory(data.history ?? [])
      setPending(data.pending ?? null)
      setRestart(data.restart ?? null)
      if (!preserveError) setError(null)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    }
  }, [])

  // 首次挂载拉取状态并启动周期刷新，实时同步后台巡查结果。
  useEffect(() => {
    void load()
    const timer = setInterval(() => { void load(true) }, STATUS_POLL_MS)
    return () => { clearInterval(timer) }
  }, [load])

  // 切到诊断页时才去拉日志，避免每次打开面板都多打一次请求。
  useEffect(() => { if (tab === 'logs') void onLoadLogs() }, [tab])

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

  const onUpdate = async (name: string): Promise<void> => {
    setBusy(name)
    setError(null)
    try {
      const res = await updatePlugin(name)
      if (!res.ok) {
        setError(res.message ?? '更新失败')
        await load(true)
      } else {
        if (res.message !== undefined && res.message !== '') showNotice(res.message)
        await load(false)
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally { setBusy(null) }
  }

  const onUpdateAll = async (): Promise<void> => {
    setBusy('__all__')
    setError(null)
    try {
      const res = await updateAll()
      if (!res.ok) {
        setError(res.message ?? '更新失败')
        await load(true)
      } else {
        showNotice(`已完成 ${res.done} 个插件更新`)
        await load(false)
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally { setBusy(null) }
  }

  const onRestartNow = async (): Promise<void> => {
    const confirmed = window.confirm('确定立即重启 DSH 以加载新版本吗？当前正在进行的对话可能会被中断。')
    if (!confirmed) return
    setBusy('__restart__')
    setError(null)
    try {
      const res = await restartHost()
      if (!res.ok) {
        setError(res.message ?? '重启失败')
        await load(true)
      } else {
        showNotice(res.message ?? '正在重启 DSH 加载新版本…')
        await load(false)
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally { setBusy(null) }
  }

  const onDismissRestart = async (): Promise<void> => {
    setBusy('__restart__')
    setError(null)
    try {
      const res = await dismissRestart()
      if (!res.ok) {
        setError(res.message ?? '忽略失败')
        await load(true)
      } else {
        showNotice(res.message ?? '已忽略重启待办')
        await load(false)
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally { setBusy(null) }
  }

  const onRefresh = async (): Promise<void> => {
    setBusy('__refresh__')
    try {
      const res = await refresh()
      setSnapshot(res.snapshot)
      setError(null)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally { setBusy(null) }
  }

  const onChange = async (patch: Partial<UpdaterConfig>): Promise<UpdaterConfig | null> => {
    try {
      const res = await patchConfig(patch)
      setConfig(res.config)
      setError(null)
      return res.config
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
      return null
    }
  }

  const onLoadLogs = async (): Promise<void> => {
    try {
      const data = await fetchLogs()
      setLogs(data.lines ?? [])
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    }
  }

  if (error !== null && snapshot === null) {
    return <div className="upd-root upd-err">读取状态失败：{error}</div>
  }

  const items = snapshot?.items ?? []
  const count = items.length
  const checkedLabel = snapshot === null || snapshot.checkedAt.startsWith('1970')
    ? '尚未检测'
    : formatLocalDateTime(snapshot.checkedAt)
  const okCount = history.filter(h => h.result === 'succeeded').length
  const failCount = history.filter(h => h.result === 'failed').length
  const silent = config?.notifyMode === 'silent'

  return (
    <div className="upd-root">
      <div className="upd-head">
        <span className="upd-title">插件更新台</span>
        <button className="upd-btn" onClick={() => { void onRefresh() }} disabled={busy === '__refresh__'}>
          {busy === '__refresh__' ? '检测中…' : '立即检测'}
        </button>
      </div>

      <div style={{ display: 'flex', gap: 6, marginBottom: 14 }}>
        {TABS.map(([key, label]) => (
          <button key={key} className="upd-btn"
            style={tab === key ? { borderColor: '#ff3d6e', color: '#ff7a9c' } : undefined}
            onClick={() => { setTab(key) }}>
            {label}
          </button>
        ))}
      </div>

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
      ) : null}

      {tab === 'list' ? (
        <div>
          <div className="upd-sec">可更新（{count}）</div>
          {items.map(item => (
            <ItemRow key={item.name} item={item} busy={busy === item.name}
              onUpdate={onUpdate} />
          ))}
          {count === 0 ? <div className="upd-muted">没有可更新的插件</div> : null}
          <div className="upd-sec">更新成功记录</div>
          <SuccessRecords entries={history} onNotice={showNotice} onError={setError} onDone={async () => { await load(true) }} />
        </div>
      ) : null}

      {tab === 'config' && config !== null ? (
        <div>
          <div className="upd-sec">基础设置</div>
          <Toggle label="自动更新" hint="开启后检测到新版本会自行安装" value={config.autoUpdate}
            onChange={(v) => { void onChange({ autoUpdate: v }) }} />
          <Toggle label="优先直装" hint="只覆盖目标插件自己的文件，不动其它插件（运行中更不容易失败）" value={config.preferDirect}
            onChange={(v) => { void onChange({ preferDirect: v }) }} />
          <NumberField label="检查间隔" hint="两次检查之间等待的秒数（10–86400 秒，失焦或回车生效）" value={config.checkIntervalSeconds}
            onChange={async (v) => (await onChange({ checkIntervalSeconds: v }))?.checkIntervalSeconds ?? null} />
          <TextField label="活动时段" hint="该时段外不检查也不更新（格式 HH:MM-HH:MM，失焦或回车生效）" value={config.activeWindow}
            onChange={async (v) => (await onChange({ activeWindow: v }))?.activeWindow ?? null} />
          <RetentionField value={config.historyRetentionDays}
            onChange={(v) => { void onChange({ historyRetentionDays: v }) }} />
          <SelectField label="通知方式" hint="横幅展示操作结果；静默模式仅保留错误提示"
            value={config.notifyMode}
            options={[{ value: 'banner', label: '横幅提醒' }, { value: 'silent', label: '静默' }]}
            onChange={(v) => { void onChange({ notifyMode: v as UpdaterConfig['notifyMode'] }) }} />

          <div className="upd-sec">高级设置</div>
          <Toggle label="允许自动重启 DSH" hint="部分插件被占用时只有重启才能替换" value={config.allowRestart}
            onChange={(v) => { void onChange({ allowRestart: v }) }} />
          <Toggle label="仅在无活跃会话时重启" hint="检测到有对话正在进行时跳过" value={config.restartWhenIdleOnly}
            onChange={(v) => { void onChange({ restartWhenIdleOnly: v }) }} />
          <Toggle label="重启时隐藏窗口" hint="尽量减少前台闪动" value={config.hideWindowOnRestart}
            onChange={(v) => { void onChange({ hideWindowOnRestart: v }) }} />
          <Toggle label="异常时自动回退" hint="新版本无法加载时自动退回上一版本" value={config.autoRollback}
            onChange={(v) => { void onChange({ autoRollback: v }) }} />
        </div>
      ) : null}

      {tab === 'logs' ? (
        <div>
          <div className="upd-sec">最近运行日志（{logs.length} 行）</div>
          {logs.length === 0
            ? <div className="upd-muted">还没有日志</div>
            : <pre className="upd-logs">{logs.slice().reverse().map(formatLogLine).join('\n')}</pre>}
          <button className="upd-btn" style={{ marginTop: 10 }} onClick={() => { void onLoadLogs() }}>刷新日志</button>
        </div>
      ) : null}
    </div>
  )
}

/** 标签页定义。 */
const TABS: Array<[Tab, string]> = [['overview', '概览'], ['list', '列表'], ['config', '设置'], ['logs', '诊断']]

/** 一条可更新项。 */
function ItemRow({ item, busy, onUpdate }: {
  item: UpdateItem
  busy: boolean
  onUpdate: (name: string) => Promise<void>
}): JSX.Element {
  return (
    <div className="upd-row">
      <div>
        <div className="upd-name">{item.name}</div>
        <div className="upd-ver"><b>{item.installed} → {item.target ?? '—'}</b></div>
      </div>
      <div style={{ display: 'flex', alignItems: 'center', gap: 7 }}>
        {item.held ? <span className="upd-badge warn">发布未满期</span> : null}
        <button className="upd-btn" disabled={busy} onClick={() => { void onUpdate(item.name) }}>
          {busy ? '处理中…' : '更新'}
        </button>
      </div>
    </div>
  )
}

/** 开关。 */
function Toggle({ label, hint, value, onChange }: {
  label: string; hint: string; value: boolean; onChange: (v: boolean) => void
}): JSX.Element {
  return (
    <div className="upd-cfg">
      <div><div>{label}</div><div className="upd-cfg-hint">{hint}</div></div>
      <div className={'upd-sw' + (value ? ' on' : '')} onClick={() => { onChange(!value) }} />
    </div>
  )
}

/** 数字输入：本地草稿态，失焦或按回车时提交，非法或被夹取后立即回弹到当前有效值。 */
function NumberField({ label, hint, value, onChange }: {
  label: string; hint: string; value: number; onChange: (v: number) => Promise<number | null>
}): JSX.Element {
  const [draft, setDraft] = useState(String(value))
  useEffect(() => { setDraft(String(value)) }, [value])

  const commit = async (): Promise<void> => {
    const trimmed = draft.trim()
    const parsed = Number(trimmed)
    if (trimmed === '' || !Number.isFinite(parsed)) {
      setDraft(String(value))
      return
    }
    if (parsed === value) {
      setDraft(String(value))
      return
    }
    const effective = await onChange(parsed)
    const next = effective ?? value
    if (String(next) !== draft) {
      setDraft(String(next))
    }
  }

  return (
    <div className="upd-cfg">
      <div><div>{label}</div><div className="upd-cfg-hint">{hint}</div></div>
      <input className="upd-input" style={{ width: 88 }} type="number" value={draft}
        onChange={e => { setDraft(e.target.value) }}
        onBlur={() => { void commit() }}
        onKeyDown={e => { if (e.key === 'Enter') { e.currentTarget.blur() } }} />
    </div>
  )
}

/** 历史保留期：14 / 30 / 自定义（7–365 整数）。 */
function RetentionField({ value, onChange }: {
  value: number; onChange: (v: number) => void
}): JSX.Element {
  const [mode, setMode] = useState(value === 14 || value === 30 ? String(value) : 'custom')
  const [draft, setDraft] = useState(String(value))
  const [touched, setTouched] = useState(false)
  const parsed = Number(draft)
  const valid = Number.isInteger(parsed) && parsed >= 7 && parsed <= 365

  useEffect(() => {
    setMode(value === 14 || value === 30 ? String(value) : 'custom')
    setDraft(String(value))
  }, [value])

  const select = (next: string): void => {
    setMode(next)
    if (next === 'custom') { setDraft(String(value)); setTouched(false); return }
    onChange(Number(next))
  }

  return (
    <div className="upd-cfg">
      <div>
        <div>历史保留期</div>
        <div className="upd-cfg-hint">超过这些天的更新记录会被删除，不保留备份</div>
      </div>
      <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
        <select className="upd-input" style={{ width: 90 }} value={mode} onChange={e => { select(e.target.value) }}>
          <option value="14">14 天</option>
          <option value="30">30 天</option>
          <option value="custom">自定义</option>
        </select>
        {mode === 'custom' ? (
          <>
            <input className="upd-input" style={{ width: 70 }} value={draft} placeholder="7–365"
              onChange={e => { setDraft(e.target.value); setTouched(true) }} />
            <button className="upd-btn" disabled={!valid} onClick={() => { onChange(parsed); setTouched(false) }}>应用</button>
            {touched && !valid ? <span className="upd-err">请填 7–365 的整数</span> : null}
          </>
        ) : null}
      </div>
    </div>
  )
}

/** 文本输入：本地草稿态，失焦或按回车时提交；非法输入失焦后回弹到当前有效值。 */
function TextField({ label, hint, value, secret = false, onChange }: {
  label: string; hint: string; value: string; secret?: boolean; onChange: (v: string) => Promise<string | null>
}): JSX.Element {
  const [draft, setDraft] = useState(value)
  useEffect(() => { setDraft(value) }, [value])

  const commit = async (): Promise<void> => {
    if (draft === value) return
    const effective = await onChange(draft)
    const next = effective ?? value
    if (next !== draft) {
      setDraft(next)
    }
  }

  return (
    <div className="upd-cfg">
      <div><div>{label}</div><div className="upd-cfg-hint">{hint}</div></div>
      <input className="upd-input" style={{ width: 160 }} type={secret ? 'password' : 'text'} value={draft}
        onChange={e => { setDraft(e.target.value) }}
        onBlur={() => { void commit() }}
        onKeyDown={e => { if (e.key === 'Enter') { e.currentTarget.blur() } }} />
    </div>
  )
}

/** 下拉选择。 */
function SelectField({ label, hint, value, options, onChange }: {
  label: string; hint: string; value: string
  options: Array<{ value: string; label: string }>; onChange: (v: string) => void
}): JSX.Element {
  return (
    <div className="upd-cfg">
      <div><div>{label}</div><div className="upd-cfg-hint">{hint}</div></div>
      <select className="upd-input" style={{ width: 160 }} value={value} onChange={e => { onChange(e.target.value) }}>
        {options.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
      </select>
    </div>
  )
}

/** 顶部待重启卡片：按 failed / relaunching / pending(auto|manual) 四态展示。 */
function RestartCard({ restart, allowRestart, busy, onRestartNow, onDismiss }: {
  restart: NonNullable<StatusResponse['restart']>
  allowRestart: boolean
  busy: boolean
  onRestartNow: () => Promise<void>
  onDismiss: () => Promise<void>
}): JSX.Element {
  const items = Array.isArray(restart.items) && restart.items.length > 0
    ? restart.items
    : [{ packageName: restart.name, target: restart.target }]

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
          <button className="upd-btn primary" disabled={busy} onClick={() => { void onRestartNow() }}>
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
        <button className="upd-btn primary" disabled={busy} onClick={() => { void onRestartNow() }}>
          {busy ? '重启中…' : '立即重启 DSH'}
        </button>
      </div>
    </div>
  )
}

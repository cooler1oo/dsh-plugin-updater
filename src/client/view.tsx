/**
 * 插件更新台的面板视图。
 *
 * 四块界面：概览卡片、可更新列表、配置面板、播报阅读。
 */
import { useCallback, useEffect, useState } from 'react'
import type { HistoryEntry } from '../history.ts'
import type { Snapshot, UpdateItem, UpdaterConfig } from '../types.ts'
import { fetchStatus, fetchBroadcast, fetchLogs, fetchModels, updatePlugin, updateAll, rollbackPlugin, refresh, patchConfig } from './api.ts'
import type { ProviderCatalog } from '../llm.ts'
import { LiveLog, SuccessRecords } from './records.tsx'
import { formatLocalDate, formatLocalDateTime, formatLogLine } from './format.ts'

/** 侧栏图标。 */
export function UpdaterIcon(): JSX.Element {
  return <span title="插件更新台" style={{ fontSize: 15, lineHeight: 1 }}>⟳</span>
}

/** 顶部标签页。 */
type Tab = 'overview' | 'list' | 'config' | 'news' | 'logs'

/** 主面板。 */
export function UpdaterPanel(): JSX.Element {
  const [tab, setTab] = useState<Tab>('overview')
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null)
  const [config, setConfig] = useState<UpdaterConfig | null>(null)
  const [history, setHistory] = useState<HistoryEntry[]>([])
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [news, setNews] = useState<{ date: string; content: string } | null>(null)
  const [pending, setPending] = useState<{ name: string; note: string } | null>(null)
  const [restart, setRestart] = useState<{ name: string; target: string } | null>(null)
  const [logs, setLogs] = useState<string[]>([])
  const [models, setModels] = useState<ProviderCatalog[] | null>(null)
  const [notice, setNotice] = useState<string | null>(null)

  const load = useCallback(async (): Promise<void> => {
    try {
      const data = await fetchStatus()
      setSnapshot(data.snapshot)
      setConfig(data.config)
      setHistory(data.history ?? [])
      setPending(data.pending ?? null)
      setRestart(data.restart ?? null)
      setError(null)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    }
  }, [])

  useEffect(() => { void load() }, [load])

  // 切到诊断页时才去拉日志，避免每次打开面板都多打一次请求。
  useEffect(() => { if (tab === 'logs') void onLoadLogs() }, [tab])

  // 设置页要列举提供商与模型；读不到就当空列表，允许手动填写。
  useEffect(() => {
    if (tab !== 'config' || models !== null) return
    void fetchModels().then(r => { setModels(r.providers ?? []) }).catch(() => { setModels([]) })
  }, [tab, models])

  // 成功提示展示几秒后自动收起。
  useEffect(() => {
    if (notice === null) return
    const timer = setTimeout(() => { setNotice(null) }, 6000)
    return () => { clearTimeout(timer) }
  }, [notice])

  const onUpdate = async (name: string): Promise<void> => {
    setBusy(name)
    try {
      const res = await updatePlugin(name)
      if (!res.ok) setError(res.message ?? '更新失败')
      await load()
    } finally { setBusy(null) }
  }

  const onUpdateAll = async (): Promise<void> => {
    setBusy('__all__')
    try {
      const res = await updateAll()
      if (!res.ok) setError(res.message ?? '更新失败')
      await load()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally { setBusy(null) }
  }

  const onRollback = async (name: string): Promise<void> => {
    setBusy(name)
    try {
      const res = await rollbackPlugin(name)
      if (!res.ok) setError(res.message ?? '回退失败')
      await load()
    } finally { setBusy(null) }
  }

  const onRefresh = async (): Promise<void> => {
    setBusy('__refresh__')
    try {
      const res = await refresh()
      setSnapshot(res.snapshot)
    } finally { setBusy(null) }
  }

  const onChange = async (patch: Partial<UpdaterConfig>): Promise<void> => {
    const res = await patchConfig(patch)
    setConfig(res.config)
  }

  const onLoadLogs = async (): Promise<void> => {
    try {
      const data = await fetchLogs()
      setLogs(data.lines ?? [])
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    }
  }

  const onOpenNews = async (): Promise<void> => {
    const data = await fetchBroadcast()
    if (data === null) setError('还没有生成播报')
    else { setNews(data); setTab('news') }
  }

  if (error !== null && snapshot === null) {
    return <div className="upd-root upd-err">读取状态失败：{error}</div>
  }

  const items = snapshot?.items ?? []
  const count = items.length
  // 设置页的模型选项：没读到时只留「自定义」入口，不挡住手填。
  const providers = models ?? []
  const currentProvider = providers.find(p => p.id === config?.broadcastProvider) ?? null
  const checkedLabel = snapshot === null || snapshot.checkedAt.startsWith('1970')
    ? '尚未检测'
    : formatLocalDateTime(snapshot.checkedAt)
  const okCount = history.filter(h => h.result === 'succeeded').length
  const failCount = history.filter(h => h.result === 'failed').length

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
            onClick={() => { setTab(key) }}>{label}</button>
        ))}
      </div>

      {notice !== null ? <div className="upd-notice">{notice}</div> : null}
      {error !== null && snapshot !== null ? <div className="upd-notice err">{error}</div> : null}

      {restart !== null ? (
        <div className="upd-card" style={{ marginBottom: 14, borderColor: '#4a2a1b' }}>
          <div className="upd-label">需要重启 DSH 才能继续</div>
          <div className="upd-name" style={{ marginTop: 6 }}>{restart.name} → {restart.target}</div>
          <div className="upd-label" style={{ marginTop: 6 }}>
            这个插件正被运行中的会话占用，替换文件必须先结束 DSH。请关闭 DSH 再重新打开，
            更新台会在下次启动时自动接着做完剩下的步骤。
          </div>
        </div>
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
              <button className="upd-btn" onClick={() => { void onOpenNews() }}>
                查看今日播报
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
              onUpdate={onUpdate} onRollback={onRollback} />
          ))}
          {count === 0 ? <div className="upd-muted">没有可更新的插件</div> : null}
          <div className="upd-sec">更新成功记录</div>
          <SuccessRecords entries={history} onNotice={setNotice} onError={setError} onDone={load} />
        </div>
      ) : null}

      {tab === 'config' && config !== null ? (
        <div>
          <div className="upd-sec">基础设置</div>
          <Toggle label="自动更新" hint="开启后检测到新版本会自行安装" value={config.autoUpdate}
            onChange={(v) => { void onChange({ autoUpdate: v }) }} />
          <Toggle label="优先直装" hint="只覆盖目标插件自己的文件，不动其它插件（运行中更不容易失败）" value={config.preferDirect}
            onChange={(v) => { void onChange({ preferDirect: v }) }} />
          <NumberField label="检查间隔" hint="两次检查之间等待的秒数（最短 10 秒）" value={config.checkIntervalSeconds}
            onChange={(v) => { void onChange({ checkIntervalSeconds: v }) }} />
          <TextField label="活动时段" hint="该时段外不检查也不更新" value={config.activeWindow}
            onChange={(v) => { void onChange({ activeWindow: v }) }} />
          <RetentionField value={config.historyRetentionDays}
            onChange={(v) => { void onChange({ historyRetentionDays: v }) }} />

          <div className="upd-sec">高级设置</div>
          <Toggle label="允许自动重启 DSH" hint="部分插件被占用时只有重启才能替换" value={config.allowRestart}
            onChange={(v) => { void onChange({ allowRestart: v }) }} />
          <Toggle label="仅在无活跃会话时重启" hint="检测到有对话正在进行时跳过" value={config.restartWhenIdleOnly}
            onChange={(v) => { void onChange({ restartWhenIdleOnly: v }) }} />
          <Toggle label="重启时隐藏窗口" hint="尽量减少前台闪动" value={config.hideWindowOnRestart}
            onChange={(v) => { void onChange({ hideWindowOnRestart: v }) }} />
          <TextField label="播报生成时间" hint="每天在这个时刻撰写播报" value={config.broadcastTime}
            onChange={(v) => { void onChange({ broadcastTime: v }) }} />
          <SelectField label="模型提供商"
            hint={models === null ? '正在读取 DSH 可用的提供商…' : providers.length === 0 ? '没读到 DSH 的提供商，可直接填模型标识' : '列出 DSH 当前可用的提供商'}
            value={config.broadcastProvider}
            options={[
              { value: '', label: '默认（跟随 DSH 当前模型）' },
              ...providers.map(p => ({ value: p.id, label: p.name })),
              { value: 'custom', label: '自定义（OpenAI 兼容接口）' },
            ]}
            onChange={(v) => { void onChange({ broadcastProvider: v, broadcastModel: '' }) }} />
          {config.broadcastProvider === 'custom' ? (
            <>
              <TextField label="接口地址" hint="OpenAI 兼容的 base URL，如 https://api.openai.com/v1"
                value={config.broadcastCustomBaseUrl} onChange={(v) => { void onChange({ broadcastCustomBaseUrl: v }) }} />
              <TextField label="API 密钥" hint="只写进本机配置文件，不会提交到仓库"
                value={config.broadcastCustomApiKey} onChange={(v) => { void onChange({ broadcastCustomApiKey: v }) }} />
              <TextField label="模型标识" hint="接口那边登记的模型名，如 gpt-4o-mini"
                value={config.broadcastModel} onChange={(v) => { void onChange({ broadcastModel: v }) }} />
            </>
          ) : currentProvider !== null && currentProvider.models.length > 0 ? (
            <SelectField label="播报模型" hint="用于撰写播报的模型"
              value={config.broadcastModel}
              options={[{ value: '', label: '默认' }, ...currentProvider.models.map(m => ({ value: m.id, label: m.name }))]}
              onChange={(v) => { void onChange({ broadcastModel: v }) }} />
          ) : (
            <TextField label="播报模型" hint="没拿到模型清单，可直接填模型标识；留空则跟随默认"
              value={config.broadcastModel} onChange={(v) => { void onChange({ broadcastModel: v }) }} />
          )}
          <SelectField label="思考强度" hint="撰写播报属于改写任务，低即可"
            value={config.broadcastReasoningEffort}
            options={['off', 'low', 'medium', 'high', 'max'].map(v => ({ value: v, label: v }))}
            onChange={(v) => { void onChange({ broadcastReasoningEffort: v }) }} />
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

      {tab === 'news' ? (
        news === null
          ? <div className="upd-muted">还没有生成播报</div>
          : <div>
              <div className="upd-label" style={{ marginBottom: 8 }}>播报日期：{formatLocalDate(news.date)}</div>
              <div className="upd-news">
                {news.content.split('\n').map((line, i) => <NewsLine key={i} line={line} />)}
              </div>
            </div>
      ) : null}
    </div>
  )
}

/** 标签页定义。 */
const TABS: Array<[Tab, string]> = [['overview', '概览'], ['list', '列表'], ['config', '设置'], ['news', '播报'], ['logs', '诊断']]

/** 一条可更新项。 */
function ItemRow({ item, busy, onUpdate, onRollback }: {
  item: UpdateItem
  busy: boolean
  onUpdate: (name: string) => Promise<void>
  onRollback: (name: string) => Promise<void>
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
        <button className="upd-btn" disabled={busy} onClick={() => { void onRollback(item.name) }}>回退</button>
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

/** 数字输入。 */
function NumberField({ label, hint, value, onChange }: {
  label: string; hint: string; value: number; onChange: (v: number) => void
}): JSX.Element {
  return (
    <div className="upd-cfg">
      <div><div>{label}</div><div className="upd-cfg-hint">{hint}</div></div>
      <input className="upd-input" style={{ width: 80 }} type="number" value={value}
        onChange={e => { onChange(Number(e.target.value)) }} />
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

/** 文本输入。 */
function TextField({ label, hint, value, onChange }: {
  label: string; hint: string; value: string; onChange: (v: string) => void
}): JSX.Element {
  return (
    <div className="upd-cfg">
      <div><div>{label}</div><div className="upd-cfg-hint">{hint}</div></div>
      <input className="upd-input" style={{ width: 160 }} value={value}
        onChange={e => { onChange(e.target.value) }} />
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

/** 极简 Markdown 行渲染。 */
function NewsLine({ line }: { line: string }): JSX.Element {
  if (line.startsWith('#### ')) return <h4>{line.slice(5)}</h4>
  if (line.startsWith('### ')) return <h3>{line.slice(4)}</h3>
  if (line.startsWith('## ')) return <h2>{line.slice(3)}</h2>
  if (line.startsWith('# ')) return <h1>{line.slice(2)}</h1>
  if (line.startsWith('- ')) return <li>{line.slice(2)}</li>
  if (line.trim() === '') return <div style={{ height: 6 }} />
  if (line.startsWith('---')) return <hr style={{ border: 0, borderTop: '1px solid #1b3050', margin: '14px 0' }} />
  return <p>{line}</p>
}
/**
 * 插件更新台的面板视图。
 *
 * 五块界面：概览与实时日志、可更新与成功记录列表、配置面板、播报阅读、诊断日志。
 */
import { useCallback, useEffect, useState } from 'react'
import type { ReactNode } from 'react'
import type { HistoryEntry } from '../history.ts'
import type { Snapshot, UpdateItem, UpdaterConfig } from '../types.ts'
import {
  fetchStatus, fetchBroadcast, fetchBroadcastDates, fetchBroadcastUnread, markBroadcastRead,
  fetchLogs, fetchModels, updatePlugin, updateAll, rollbackPlugin, refresh, patchConfig,
  probeLlm, generateBroadcast,
} from './api.ts'
import type { ProviderCatalog } from '../llm.ts'
import { LiveLog, SuccessRecords } from './records.tsx'
import { formatLocalDate, formatLocalDateTime, formatLogLine } from './format.ts'

/** 侧栏图标。 */
export function UpdaterIcon(): JSX.Element {
  return <span title="插件更新台" style={{ fontSize: 15, lineHeight: 1 }}>⟳</span>
}

/** 顶部标签页。 */
type Tab = 'overview' | 'list' | 'config' | 'news' | 'logs'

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
  const [news, setNews] = useState<{ date: string; content: string } | null>(null)
  const [newsDates, setNewsDates] = useState<string[]>([])
  const [selectedNewsDate, setSelectedNewsDate] = useState<string>('')
  const [newsLoading, setNewsLoading] = useState(false)
  const [unreadNewsDate, setUnreadNewsDate] = useState<string | null>(null)
  const [pending, setPending] = useState<{ name: string; note: string } | null>(null)
  const [restart, setRestart] = useState<{ name: string; target: string } | null>(null)
  const [logs, setLogs] = useState<string[]>([])
  const [models, setModels] = useState<ProviderCatalog[] | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [probeResult, setProbeResult] = useState<string | null>(null)
  const [newsBusy, setNewsBusy] = useState(false)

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

  // 首次打开时检查当天是否有未读播报。
  useEffect(() => {
    void fetchBroadcastUnread()
      .then(res => { setUnreadNewsDate(res.unread && res.date !== null ? res.date : null) })
      .catch(() => undefined)
  }, [])

  const acknowledgeBroadcast = useCallback(async (date: string): Promise<void> => {
    setUnreadNewsDate(prev => (prev === date ? null : prev))
    try {
      await markBroadcastRead(date)
    } catch {
      // 标记已读失败不影响正常阅读。
    }
  }, [])

  /** 试调一次模型，把结果与流块类型显示在设置页。 */
  const onProbe = async (): Promise<void> => {
    setProbeResult('正在试调模型…')
    try {
      const res = await probeLlm()
      if (res.ok) {
        setProbeResult(`模型可用，回复：${(res.text ?? '').slice(0, 80)}`)
      } else {
        const types = (res.chunks ?? []).map(c => c.type).slice(0, 6).join(', ')
        setProbeResult(`模型不可用：${res.error ?? '原因未知'}（收到 ${(res.chunks ?? []).length} 块${types === '' ? '' : '：' + types}）`)
      }
    } catch (cause) {
      setProbeResult(cause instanceof Error ? cause.message : String(cause))
    }
  }

  /** 立即生成播报：先补今天，再看选中的日期。 */
  const onGenerateNews = async (): Promise<void> => {
    setNewsBusy(true)
    try {
      const target = selectedNewsDate === '' ? undefined : selectedNewsDate
      const res = await generateBroadcast(target)
      if (res.ok) {
        await loadBroadcastFor(target)
        setNotice(`播报已生成：${res.filename ?? ''}`)
        setError(null)
      } else {
        setError(`播报生成失败：${res.reason ?? '原因未知'}`)
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setNewsBusy(false)
    }
  }

  const loadBroadcastFor = useCallback(async (date?: string): Promise<void> => {
    setNewsLoading(true)
    try {
      const [datesRes, content] = await Promise.all([
        fetchBroadcastDates().catch(() => ({ dates: [] as string[] })),
        fetchBroadcast(date),
      ])
      setNewsDates(datesRes.dates ?? [])
      setNews(content)
      if (content !== null) {
        setSelectedNewsDate(content.date)
        if (unreadNewsDate === content.date) void acknowledgeBroadcast(content.date)
      } else if (date !== undefined) {
        setSelectedNewsDate(date)
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setNewsLoading(false)
    }
  }, [unreadNewsDate, acknowledgeBroadcast])

  // 切到诊断页时才去拉日志，避免每次打开面板都多打一次请求。
  useEffect(() => { if (tab === 'logs') void onLoadLogs() }, [tab])

  // 切到播报页时自动加载历史日期列表与最新播报。
  useEffect(() => {
    if (tab === 'news') void loadBroadcastFor(selectedNewsDate === '' ? undefined : selectedNewsDate)
  }, [tab])

  // 设置页要列举提供商与模型；读不到就当空列表，允许手动填写。
  useEffect(() => {
    if (tab !== 'config' || models !== null) return
    void fetchModels().then(r => { setModels(r.providers ?? []) }).catch(() => { setModels([]) })
  }, [tab, models])

  // 模型只认部分思考强度：当前值不被支持就换成它的默认值，免得设置里留着无效组合。
  useEffect(() => {
    if (config === null || models === null) return
    const provider = models.find(p => p.id === config.broadcastProvider) ?? null
    const model = provider?.models.find(m => m.id === config.broadcastModel) ?? null
    const efforts = model?.efforts ?? []
    if (efforts.length === 0 || efforts.includes(config.broadcastReasoningEffort)) return
    const next = model?.defaultEffort ?? efforts[0]
    if (next !== undefined) void onChange({ broadcastReasoningEffort: next as UpdaterConfig['broadcastReasoningEffort'] })
  }, [config?.broadcastProvider, config?.broadcastModel, config?.broadcastReasoningEffort, models])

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

  const onRollback = async (name: string): Promise<void> => {
    const confirmed = window.confirm('确定回退 ' + name + ' 到上一版本吗？已装版本会退回旧版，可能需要重启 DSH 才能生效。')
    if (!confirmed) return
    setBusy(name)
    setError(null)
    try {
      const res = await rollbackPlugin(name)
      if (!res.ok) {
        setError(res.message ?? '回退失败')
        await load(true)
      } else {
        showNotice(res.message ?? ('已回退 ' + name))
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

  const onChange = async (patch: Partial<UpdaterConfig>): Promise<void> => {
    try {
      const res = await patchConfig(patch)
      setConfig(res.config)
      setError(null)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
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

  const onOpenNews = async (date?: string): Promise<void> => {
    setTab('news')
    await loadBroadcastFor(date)
  }

  if (error !== null && snapshot === null) {
    return <div className="upd-root upd-err">读取状态失败：{error}</div>
  }

  const items = snapshot?.items ?? []
  const count = items.length
  const providers = models ?? []
  const currentProvider = providers.find(p => p.id === config?.broadcastProvider) ?? null
  // 思考强度是逐个模型声明的：选错强度会被适配器直接拒绝（hy4flash-free 只认 high）。
  const currentModel = currentProvider?.models.find(m => m.id === config?.broadcastModel) ?? null
  const effortChoices = currentModel?.efforts ?? []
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
            {label}{key === 'news' && unreadNewsDate !== null ? ' · 新' : ''}
          </button>
        ))}
      </div>

      {!silent && unreadNewsDate !== null ? (
        <div className="upd-card" style={{ marginBottom: 14, borderColor: '#ff3d6e' }}>
          <div className="upd-label">今日播报已生成</div>
          <div className="upd-name" style={{ marginTop: 4 }}>{formatLocalDate(unreadNewsDate)} 插件更新播报</div>
          <div style={{ display: 'flex', gap: 8, marginTop: 10 }}>
            <button className="upd-btn primary" onClick={() => { void onOpenNews(unreadNewsDate) }}>立即查看</button>
            <button className="upd-btn" onClick={() => { void acknowledgeBroadcast(unreadNewsDate) }}>知道了</button>
          </div>
        </div>
      ) : null}

      {!silent && notice !== null ? <div className="upd-notice">{notice}</div> : null}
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
            onChange={(v) => { void onChange({ checkIntervalSeconds: v }) }} />
          <TextField label="活动时段" hint="该时段外不检查也不更新（格式 HH:MM-HH:MM，失焦或回车生效）" value={config.activeWindow}
            onChange={(v) => { void onChange({ activeWindow: v }) }} />
          <RetentionField value={config.historyRetentionDays}
            onChange={(v) => { void onChange({ historyRetentionDays: v }) }} />
          <SelectField label="通知方式" hint="横幅展示操作与未读播报提醒；静默模式仅保留错误提示"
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
          <TextField label="每日收尾检查时刻" hint="播报会在每次更新完成后立即追加；到这时当天仍没有播报，就写一份「当日无更新」（24 小时制 HH:MM，不调用模型，失焦或回车生效）" value={config.broadcastTime}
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
              <TextField label="API 密钥" hint="只写进本机配置文件，不会提交到仓库（失焦或回车保存）" secret
                value={config.broadcastCustomApiKey} onChange={(v) => { void onChange({ broadcastCustomApiKey: v }) }} />
              <TextField label="模型标识" hint="接口那边登记的模型名，如 gpt-4o-mini"
                value={config.broadcastModel} onChange={(v) => { void onChange({ broadcastModel: v }) }} />
            </>
          ) : currentProvider !== null && currentProvider.models.length > 0 ? (
            <SelectField label="播报模型" hint="用于撰写播报的模型"
              value={config.broadcastModel}
              options={[{ value: '', label: '默认' }, ...currentProvider.models.map(m => ({ value: m.id, label: m.name }))]}
              onChange={(v) => {
                const picked = currentProvider.models.find(m => m.id === v) ?? null
                const efforts = picked?.efforts ?? []
                // 换了模型就把不支持的强度换成它的默认值，不让界面留着无效组合。
                const next = picked !== null && efforts.length > 0 && !efforts.includes(config.broadcastReasoningEffort)
                  ? picked.defaultEffort ?? efforts[0]
                  : config.broadcastReasoningEffort
                void onChange({ broadcastModel: v, broadcastReasoningEffort: next as UpdaterConfig['broadcastReasoningEffort'] })
              }} />
          ) : (
            <TextField label="播报模型" hint="没拿到模型清单，可直接填模型标识；留空则跟随默认"
              value={config.broadcastModel} onChange={(v) => { void onChange({ broadcastModel: v }) }} />
          )}
          <div style={{ margin: '10px 0 4px' }}>
            <button className="upd-btn" onClick={() => { void onProbe() }}>测试模型</button>
            {probeResult === null ? null : <div className="upd-muted" style={{ marginTop: 6 }}>{probeResult}</div>}
          </div>
          <SelectField label="思考强度"
            hint={effortChoices.length === 0
              ? '撰写播报属于改写任务，低即可'
              : effortChoices.includes(config.broadcastReasoningEffort)
                ? `该模型支持：${effortChoices.join(' / ')}`
                : `当前值不被该模型支持，请改选：${effortChoices.join(' / ')}`}
            value={config.broadcastReasoningEffort}
            options={(effortChoices.length > 0 ? effortChoices : ['off', 'low', 'medium', 'high', 'max']).map(v => ({ value: v, label: v }))}
            onChange={(v) => { void onChange({ broadcastReasoningEffort: v as UpdaterConfig['broadcastReasoningEffort'] }) }} />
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
        <div>
          {newsDates.length > 0 ? (
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 12 }}>
              <span className="upd-label">历史播报：</span>
              <select className="upd-input" value={selectedNewsDate}
                onChange={e => {
                  const next = e.target.value
                  setSelectedNewsDate(next)
                  void loadBroadcastFor(next)
                }}>
                {newsDates.map(d => <option key={d} value={d}>{formatLocalDate(d)}</option>)}
              </select>
            </div>
          ) : null}
          <button className="upd-btn" style={{ marginBottom: 10 }} disabled={newsBusy}
            onClick={() => { void onGenerateNews() }}>
            {newsBusy ? '正在生成…' : '立即生成播报'}
          </button>
          {newsLoading ? (
            <div className="upd-muted">正在读取播报…</div>
          ) : news === null ? (
            <div className="upd-muted">还没有生成播报</div>
          ) : (
            <div>
              <div className="upd-label" style={{ marginBottom: 8 }}>播报日期：{formatLocalDate(news.date)}</div>
              <div className="upd-news">
                {news.content.split('\n').map((line, i) => <NewsLine key={i} line={line} />)}
              </div>
            </div>
          )}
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

/** 数字输入：本地草稿态，失焦或按回车时提交，避免输入中途被夹取打断。 */
function NumberField({ label, hint, value, onChange }: {
  label: string; hint: string; value: number; onChange: (v: number) => void
}): JSX.Element {
  const [draft, setDraft] = useState(String(value))
  useEffect(() => { setDraft(String(value)) }, [value])

  const commit = (): void => {
    const parsed = Number(draft.trim())
    if (draft.trim() === '' || !Number.isFinite(parsed)) {
      setDraft(String(value))
      return
    }
    if (parsed !== value) onChange(parsed)
  }

  return (
    <div className="upd-cfg">
      <div><div>{label}</div><div className="upd-cfg-hint">{hint}</div></div>
      <input className="upd-input" style={{ width: 88 }} type="number" value={draft}
        onChange={e => { setDraft(e.target.value) }}
        onBlur={commit}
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

/** 文本输入：本地草稿态，失焦或按回车时提交；支持密钥遮罩。 */
function TextField({ label, hint, value, secret = false, onChange }: {
  label: string; hint: string; value: string; secret?: boolean; onChange: (v: string) => void
}): JSX.Element {
  const [draft, setDraft] = useState(value)
  useEffect(() => { setDraft(value) }, [value])

  const commit = (): void => {
    if (draft !== value) onChange(draft)
  }

  return (
    <div className="upd-cfg">
      <div><div>{label}</div><div className="upd-cfg-hint">{hint}</div></div>
      <input className="upd-input" style={{ width: 160 }} type={secret ? 'password' : 'text'} value={draft}
        onChange={e => { setDraft(e.target.value) }}
        onBlur={commit}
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

/** 渲染行内加粗（**text**）与行内代码（`code`）。 */
function renderInline(text: string): ReactNode[] {
  const parts = text.split(/(\*\*[^*]+\*\*|`[^`]+`)/g)
  return parts.map((part, idx) => {
    if (part.startsWith('**') && part.endsWith('**') && part.length > 4) {
      return <strong key={idx}>{part.slice(2, -2)}</strong>
    }
    if (part.startsWith('`') && part.endsWith('`') && part.length > 2) {
      return <code key={idx} style={{ background: '#11223d', padding: '1px 4px', borderRadius: 4 }}>{part.slice(1, -1)}</code>
    }
    return part
  })
}

/** 极简 Markdown 行渲染。 */
function NewsLine({ line }: { line: string }): JSX.Element {
  if (line.startsWith('#### ')) return <h4>{renderInline(line.slice(5))}</h4>
  if (line.startsWith('### ')) return <h3>{renderInline(line.slice(4))}</h3>
  if (line.startsWith('## ')) return <h2>{renderInline(line.slice(3))}</h2>
  if (line.startsWith('# ')) return <h1>{renderInline(line.slice(2))}</h1>
  if (line.startsWith('- ')) return <div style={{ paddingLeft: 12 }}>• {renderInline(line.slice(2))}</div>
  if (line.trim() === '') return <div style={{ height: 6 }} />
  if (line.startsWith('---')) return <hr style={{ border: 0, borderTop: '1px solid #1b3050', margin: '14px 0' }} />
  return <p>{renderInline(line)}</p>
}

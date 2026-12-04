/**
 * 列表页更新成功记录：支持按插件名筛选与 7 天回退入口。
 */
import { useEffect, useMemo, useState } from 'react'
import type { HistoryEntry, RollbackOption } from '../shared/types.ts'
import { extractPluginNames, filterHistoryEntries } from '../shared/history-export.ts'
import { canRollbackEntry } from '../shared/rollback-policy.ts'
import { fetchRollbackVersions, rollbackPlugin } from './api.ts'
import { formatLocalDateTime } from './format.ts'
import { Pager, newestFirst } from './pager.tsx'

/** 第二页：更新成功记录与回退入口。 */
export function SuccessRecords({ entries, onNotice, onError, onDone }: {
  entries: HistoryEntry[]
  onNotice: (message: string) => void
  onError: (message: string | null) => void
  onDone: () => Promise<void>
}): JSX.Element {
  const [plugin, setPlugin] = useState('all')
  const [size, setSize] = useState(20)
  const [page, setPage] = useState(1)

  const allSuccess = useMemo(
    () => newestFirst(entries).filter(h => h.result === 'succeeded'),
    [entries],
  )
  const pluginNames = useMemo(() => extractPluginNames(allSuccess), [allSuccess])
  const effectivePlugin = plugin !== 'all' && !pluginNames.includes(plugin) ? 'all' : plugin
  const rows = useMemo(
    () => filterHistoryEntries(allSuccess, { plugin: effectivePlugin }),
    [allSuccess, effectivePlugin],
  )

  const pages = Math.max(1, Math.ceil(rows.length / size))
  const current = Math.min(page, pages)

  useEffect(() => {
    if (plugin !== 'all' && !pluginNames.includes(plugin)) {
      setPlugin('all')
      setPage(1)
    }
  }, [plugin, pluginNames])

  useEffect(() => { if (page > pages) setPage(pages) }, [page, pages])

  if (allSuccess.length === 0) return <div className="upd-muted">还没有更新成功的记录</div>

  const hasFilter = effectivePlugin !== 'all'
  const visible = rows.slice((current - 1) * size, current * size)

  return (
    <div>
      <div className="upd-filter-bar">
        <select
          className="upd-input"
          aria-label="按插件筛选成功记录"
          value={effectivePlugin}
          onChange={e => { setPlugin(e.target.value); setPage(1) }}
        >
          <option value="all">全部插件</option>
          {pluginNames.map(name => <option key={name} value={name}>{name}</option>)}
        </select>
        <button
          className="upd-btn"
          disabled={!hasFilter}
          onClick={() => { setPlugin('all'); setPage(1) }}
        >
          重置
        </button>
        {hasFilter ? <span className="upd-muted">匹配 {rows.length} / {allSuccess.length} 条</span> : null}
      </div>

      {rows.length === 0 ? (
        <div className="upd-muted">当前筛选条件下没有更新成功的记录</div>
      ) : (
        <>
          {visible.map((entry, i) => (
            <div className="upd-row" key={entry.name + entry.finishedAt + String(i)}>
              <div style={{ minWidth: 0 }}>
                <div className="upd-name">{entry.name}</div>
                <div className="upd-ver">
                  <b>{entry.from === '' ? '?' : entry.from} → {entry.to}</b> · {formatLocalDateTime(entry.finishedAt)}
                </div>
                {entry.note === undefined ? null : <div className="upd-muted">{entry.note}</div>}
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 7 }}>
                {entry.rolledBackAt ? (
                  <span className="upd-badge idle">已回退到 {entry.rolledBackTo ?? '旧版本'}</span>
                ) : canRollbackEntry(entries, entry) ? (
                  <RollbackMenu name={entry.name} onNotice={onNotice} onError={onError} onDone={onDone} />
                ) : null}
              </div>
            </div>
          ))}
          <Pager page={current} size={size} total={rows.length}
            onPage={setPage}
            onSize={next => { setSize(next); setPage(1) }} />
        </>
      )}
    </div>
  )
}

/** 一条成功记录右侧的回退下拉；点开时才请求可回退版本。 */
function RollbackMenu({ name, onNotice, onError, onDone }: {
  name: string
  onNotice: (message: string) => void
  onError: (message: string | null) => void
  onDone: () => Promise<void>
}): JSX.Element {
  const [open, setOpen] = useState(false)
  const [options, setOptions] = useState<RollbackOption[] | null>(null)
  const [loading, setLoading] = useState(false)
  const [busy, setBusy] = useState(false)

  const toggle = (): void => {
    const next = !open
    setOpen(next)
    if (!next) return
    setLoading(true)
    setOptions(null)
    fetchRollbackVersions(name)
      .then(result => { setOptions(result.options) })
      .catch(cause => {
        setOptions([])
        onError(cause instanceof Error ? cause.message : String(cause))
      })
      .finally(() => { setLoading(false) })
  }

  const pick = async (option: RollbackOption): Promise<void> => {
    const version = option.version
    const ok = window.confirm('确定把 ' + name + ' 回退到 ' + version + ' 吗？已装版本会退回旧版，可能需要重启 DSH 才能生效。')
    if (!ok) return
    setOpen(false)
    setBusy(true)
    onError(null)
    try {
      const result = await rollbackPlugin(name, version)
      if (result.ok) {
        onNotice(result.message ?? ('已回退到 ' + version))
        await onDone()
      } else {
        onError(result.message ?? '回退失败')
      }
    } catch (cause) {
      onError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="upd-drop">
      <button className="upd-btn" disabled={busy} onClick={toggle}>{busy ? '回退中…' : '回退 ▾'}</button>
      {open ? (
        <div className="upd-menu">
          {loading ? <div className="upd-menu-tip">正在读取可回退版本…</div>
            : options === null || options.length === 0 ? <div className="upd-menu-tip">没有可回退的版本</div>
            : options.map(option => (
              <button key={option.version + option.at} className="upd-menu-item"
                onClick={() => { void pick(option) }}>
                <span>{option.version}</span>
                <span className="upd-muted">{formatLocalDateTime(option.at)}</span>
              </button>
            ))}
        </div>
      ) : null}
    </div>
  )
}

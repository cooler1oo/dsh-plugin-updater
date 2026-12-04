/**
 * 概览页实时更新日志：支持按插件名/状态筛选、日期定位联动分页与脱敏 Markdown 导出。
 */
import { useEffect, useMemo, useState } from 'react'
import type { ChangelogResult, ChangelogSource, HistoryEntry } from '../shared/types.ts'
import type { HistoryStatusFilter } from '../shared/history-export.ts'
import { describeFailure } from '../shared/failure-messages.ts'
import {
  buildHistoryMarkdown,
  extractPluginNames,
  filterHistoryEntries,
  formatExportTimestamp,
} from '../shared/history-export.ts'
import { fetchChangelog } from './api.ts'
import { dayLabel, downloadTextFile, formatLocalDateTime, localDayKey } from './format.ts'
import { Pager, badgeOf, newestFirst } from './pager.tsx'

/** 状态筛选项配置。 */
const STATUS_OPTIONS: ReadonlyArray<{ value: HistoryStatusFilter; label: string }> = [
  { value: 'all', label: '全部状态' },
  { value: 'succeeded', label: '仅成功' },
  { value: 'failed', label: '仅失败' },
  { value: 'deferred-or-skipped', label: '排队与跳过' },
]

/** 第一页：实时更新日志。 */
export function LiveLog({ entries }: { entries: HistoryEntry[] }): JSX.Element {
  const [plugin, setPlugin] = useState('all')
  const [status, setStatus] = useState<HistoryStatusFilter>('all')
  const [size, setSize] = useState(20)
  const [page, setPage] = useState(1)
  const [expanded, setExpanded] = useState<string | null>(null)
  const [showDays, setShowDays] = useState(false)

  const pluginNames = useMemo(() => extractPluginNames(entries), [entries])
  const effectivePlugin = plugin !== 'all' && !pluginNames.includes(plugin) ? 'all' : plugin
  const rows = useMemo(
    () => newestFirst(filterHistoryEntries(entries, { plugin: effectivePlugin, status })),
    [entries, effectivePlugin, status],
  )

  const pages = Math.max(1, Math.ceil(rows.length / size))
  const current = Math.min(page, pages)

  const resetSelection = (): void => {
    setPage(1)
    setExpanded(null)
    setShowDays(false)
  }

  useEffect(() => {
    if (plugin !== 'all' && !pluginNames.includes(plugin)) {
      setPlugin('all')
      resetSelection()
    }
  }, [plugin, pluginNames])

  useEffect(() => { if (page > pages) setPage(pages) }, [page, pages])

  // 严格基于当前筛选后的记录计算日期与条数，点击直接跳到筛选结果中的对应页。
  const days = useMemo(() => {
    const map = new Map<string, { count: number; index: number }>()
    rows.forEach((h, i) => {
      const key = localDayKey(h.finishedAt)
      const found = map.get(key)
      if (found === undefined) map.set(key, { count: 1, index: i })
      else found.count += 1
    })
    return [...map.entries()].map(([key, value]) => ({ key, ...value }))
  }, [rows])

  if (entries.length === 0) {
    return <div className="upd-muted">还没有更新记录。自动更新发现新版本后，这里会出现结果。</div>
  }

  const hasFilter = effectivePlugin !== 'all' || status !== 'all'
  const handlePluginChange = (next: string): void => {
    setPlugin(next)
    resetSelection()
  }
  const handleStatusChange = (next: HistoryStatusFilter): void => {
    setStatus(next)
    resetSelection()
  }
  const handleReset = (): void => {
    setPlugin('all')
    setStatus('all')
    resetSelection()
  }
  const handleExport = (): void => {
    const now = new Date()
    const md = buildHistoryMarkdown(rows, { plugin: effectivePlugin, status, exportedAt: now })
    downloadTextFile(`dsh-updater-history-${formatExportTimestamp(now)}.md`, md)
  }

  const visible = rows.slice((current - 1) * size, current * size)
  let lastDay: string | null = null

  return (
    <div>
      <div className="upd-filter-bar">
        <select
          className="upd-input"
          aria-label="按插件筛选"
          value={effectivePlugin}
          onChange={e => { handlePluginChange(e.target.value) }}
        >
          <option value="all">全部插件</option>
          {pluginNames.map(name => <option key={name} value={name}>{name}</option>)}
        </select>
        <select
          className="upd-input"
          aria-label="按状态筛选"
          value={status}
          onChange={e => { handleStatusChange(e.target.value as HistoryStatusFilter) }}
        >
          {STATUS_OPTIONS.map(opt => <option key={opt.value} value={opt.value}>{opt.label}</option>)}
        </select>
        <button className="upd-btn" disabled={!hasFilter} onClick={handleReset}>重置</button>
        <button className="upd-btn" disabled={rows.length === 0} onClick={handleExport}>导出 .md</button>
        {hasFilter ? <span className="upd-muted">匹配 {rows.length} / {entries.length} 条</span> : null}
      </div>

      {rows.length === 0 ? (
        <div className="upd-muted">当前筛选条件下没有匹配的更新记录。</div>
      ) : (
        <>
          {visible.map((entry, i) => {
            const index = (current - 1) * size + i
            const key = entry.name + '|' + entry.finishedAt + '|' + String(index)
            const day = localDayKey(entry.finishedAt)
            const separator = day !== lastDay
            lastDay = day
            return (
              <div key={key}>
                {separator ? <div className="upd-day">{dayLabel(day)}</div> : null}
                <LogEntry entry={entry} expanded={expanded === key}
                  onToggle={() => { setExpanded(expanded === key ? null : key) }} />
              </div>
            )
          })}
          <Pager page={current} size={size} total={rows.length}
            onPage={setPage}
            onSize={next => { setSize(next); setPage(1) }}>
            <div className="upd-locator">
              <button className="upd-btn" onClick={() => { setShowDays(!showDays) }}>日期定位</button>
              {showDays ? (
                <div className="upd-menu">
                  {days.length === 0 ? <div className="upd-menu-tip">没有日志</div> : null}
                  {days.map(d => (
                    <button key={d.key} className="upd-menu-item"
                      onClick={() => { setPage(Math.floor(d.index / size) + 1); setShowDays(false) }}>
                      <span>{dayLabel(d.key)}</span>
                      <span className="upd-muted">{d.count} 条</span>
                    </button>
                  ))}
                </div>
              ) : null}
            </div>
          </Pager>
        </>
      )}
    </div>
  )
}

/** 一条日志：一行摘要，点开看原因或版本发布说明。 */
const CHANGELOG_SOURCE_LABELS: Record<ChangelogSource, string> = {
  'github-release': 'GitHub Release',
  'repo-changelog': '仓库 CHANGELOG',
  'npm-cdn': 'npm 包说明',
  'local-package': '本地包说明',
}

function LogEntry({ entry, expanded, onToggle }: {
  entry: HistoryEntry
  expanded: boolean
  onToggle: () => void
}): JSX.Element {
  const [notes, setNotes] = useState<ChangelogResult | null>(null)
  const [notesLoading, setNotesLoading] = useState(false)

  // 依赖里不能放 notes / notesLoading：setNotesLoading(true) 会触发重跑并执行清理，
  // 把还在飞的请求标记成失效，结果永远停在「正在读取发布说明…」。
  useEffect(() => {
    if (!expanded || entry.result !== 'succeeded') return
    let alive = true
    setNotesLoading(true)
    fetchChangelog(entry.name, entry.to, entry.from)
      .then(result => { if (alive) setNotes(result) })
      .catch(() => { if (alive) setNotes({ kind: 'none', releases: [] }) })
      .finally(() => { if (alive) setNotesLoading(false) })
    return () => { alive = false }
  }, [expanded, entry.result, entry.name, entry.to, entry.from])

  const badge = badgeOf(entry.result)
  const from = entry.from === '' ? '?' : entry.from
  const releases = notes?.releases ?? []
  const sourceLabel = notes?.source !== undefined ? CHANGELOG_SOURCE_LABELS[notes.source] : null
  const summary = entry.result === 'failed'
    ? describeFailure(entry.failure)
    : entry.result === 'succeeded'
      ? from + ' → ' + entry.to + (releases.length > 0
        ? '，包含 ' + String(releases.length) + ' 个版本说明'
        : '')
      : entry.note ?? (entry.result === 'deferred' ? '已排队，等条件满足后执行' : '无需更新')

  return (
    <div>
      <div className="upd-row upd-log-row" role="button" tabIndex={0}
        onClick={onToggle}
        onKeyDown={event => {
          if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); onToggle() }
        }}>
        <div className="upd-log-main">
          <span className="upd-log-time">{formatLocalDateTime(entry.finishedAt)}</span>
          <span className="upd-name">{entry.name}</span>
          <span className={'upd-badge ' + badge.tone}>{badge.text}</span>
          <span className="upd-log-sum">{summary}</span>
        </div>
        <span className="upd-caret">{expanded ? '收起' : '展开'}</span>
      </div>
      {expanded ? (
        <div className="upd-detail">
          {entry.result === 'failed' ? (
            <>
              <div className="upd-label">{describeFailure(entry.failure)}</div>
              {entry.failure === undefined ? (
                <div className="upd-muted" style={{ marginTop: 6 }}>没有原始报错</div>
              ) : (
                <>
                  <pre className="upd-detail-pre">{entry.failure.message}</pre>
                  <div className="upd-muted" style={{ marginTop: 6 }}>失败码：{entry.failure.code}</div>
                </>
              )}
            </>
          ) : entry.result === 'succeeded' ? (
            <>
              {entry.note === undefined ? null : <div className="upd-muted">{entry.note}</div>}
              {notesLoading ? (
                <div className="upd-muted" style={{ marginTop: 6 }}>正在读取发布说明…</div>
              ) : releases.length === 0 ? (
                <div className="upd-muted" style={{ marginTop: 6 }}>该版本未提供发布说明</div>
              ) : (
                <div style={{ marginTop: 6 }}>
                  {sourceLabel !== null ? (
                    <div className="upd-label" style={{ marginBottom: 4 }}>来源：{sourceLabel}</div>
                  ) : null}
                  {releases.map((release, i) => (
                    <div className="upd-commit" key={release.tag + String(i)}>
                      <div>
                        <b>{release.tag !== '' ? release.tag : release.title}</b>
                        {release.title !== '' && release.title !== release.tag ? (
                          <span className="upd-muted"> · {release.title}</span>
                        ) : null}
                      </div>
                      {release.body !== '' ? (
                        <div className="upd-muted" style={{ marginTop: 3 }}>{release.body}</div>
                      ) : null}
                    </div>
                  ))}
                </div>
              )}
            </>
          ) : (
            <div className="upd-muted">{entry.note ?? '这次没有执行更新'}</div>
          )}
        </div>
      ) : null}
    </div>
  )
}

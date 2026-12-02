/**
 * 历史记录的两个区块：实时更新日志（概览页）与更新成功记录（列表页）。
 *
 * 两页共用同一份历史数据，只是过滤条件不同；时间统一走 format.ts 转本地时区。
 */
import { useEffect, useMemo, useState } from 'react'
import type { ReactNode } from 'react'
import type { ChangelogResult } from '../changelog.ts'
import { describeFailure } from '../failure-messages.ts'
import type { HistoryEntry } from '../history.ts'
import type { RollbackOption } from '../rollback.ts'
import { canRollbackEntry } from '../rollback.ts'
import { fetchChangelog, fetchRollbackVersions, rollbackPlugin } from './api.ts'
import { dayLabel, formatLocalDateTime, localDayKey } from './format.ts'

/** 每页条数选项。 */
const PAGE_SIZES = [20, 40, 60]

/** 解析时间；解析不了排到最后。 */
function timeOf(iso: string): number {
  const at = Date.parse(iso)
  return Number.isFinite(at) ? at : 0
}

/** 按完成时间倒序。 */
function newestFirst(entries: HistoryEntry[]): HistoryEntry[] {
  return entries.slice().sort((a, b) => timeOf(b.finishedAt) - timeOf(a.finishedAt))
}

/** 把更新结果翻译成徽章的文字与颜色。 */
function badgeOf(result: string): { text: string; tone: string } {
  if (result === 'succeeded') return { text: '成功', tone: 'ok' }
  if (result === 'skipped') return { text: '无需更新', tone: 'idle' }
  if (result === 'deferred') return { text: '排队中', tone: 'warn' }
  return { text: '失败', tone: 'err' }
}

/** 分页控件：每页条数 + 上一页 / 页码 / 下一页。 */
export function Pager({ page, size, total, onPage, onSize, children }: {
  page: number
  size: number
  total: number
  onPage: (page: number) => void
  onSize: (size: number) => void
  children?: ReactNode
}): JSX.Element {
  const pages = Math.max(1, Math.ceil(total / size))
  return (
    <div className="upd-pager">
      <select className="upd-input" value={size} onChange={e => { onSize(Number(e.target.value)) }}>
        {PAGE_SIZES.map(s => <option key={s} value={s}>{s} 条/页</option>)}
      </select>
      <button className="upd-btn" disabled={page <= 1} onClick={() => { onPage(page - 1) }}>上一页</button>
      <div className="upd-pages">
        {Array.from({ length: pages }, (_, i) => i + 1).map(p => (
          <button key={p} className={'upd-btn upd-page' + (p === page ? ' current' : '')}
            onClick={() => { onPage(p) }}>{p}</button>
        ))}
      </div>
      <button className="upd-btn" disabled={page >= pages} onClick={() => { onPage(page + 1) }}>下一页</button>
      <span className="upd-muted">第 {page} / {pages} 页</span>
      {children}
    </div>
  )
}

/** 第一页：实时更新日志。 */
export function LiveLog({ entries }: { entries: HistoryEntry[] }): JSX.Element {
  const rows = useMemo(() => newestFirst(entries), [entries])
  const [size, setSize] = useState(20)
  const [page, setPage] = useState(1)
  const [expanded, setExpanded] = useState<string | null>(null)
  const [showDays, setShowDays] = useState(false)

  const pages = Math.max(1, Math.ceil(rows.length / size))
  const current = Math.min(page, pages)

  useEffect(() => { if (page > pages) setPage(pages) }, [page, pages])

  // 保留期内每个有日志的日期，以及该日第一条日志在整份列表里的下标。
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

  if (rows.length === 0) {
    return <div className="upd-muted">还没有更新记录。自动更新发现新版本后，这里会出现结果。</div>
  }

  const visible = rows.slice((current - 1) * size, current * size)
  let lastDay: string | null = null

  return (
    <div>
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
    </div>
  )
}

/** 一条日志：一行摘要，点开看原因或版本发布说明。 */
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

/** 第二页：更新成功记录与回退入口。 */
export function SuccessRecords({ entries, onNotice, onError, onDone }: {
  entries: HistoryEntry[]
  onNotice: (message: string) => void
  onError: (message: string | null) => void
  onDone: () => Promise<void>
}): JSX.Element {
  const rows = useMemo(
    () => newestFirst(entries).filter(h => h.result === 'succeeded'),
    [entries],
  )
  const [size, setSize] = useState(20)
  const [page, setPage] = useState(1)
  const pages = Math.max(1, Math.ceil(rows.length / size))
  const current = Math.min(page, pages)

  useEffect(() => { if (page > pages) setPage(pages) }, [page, pages])

  if (rows.length === 0) return <div className="upd-muted">还没有更新成功的记录</div>

  const visible = rows.slice((current - 1) * size, current * size)
  return (
    <div>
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

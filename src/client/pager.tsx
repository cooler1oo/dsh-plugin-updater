/**
 * 历史记录共享分页控件与排序/徽章辅助函数。
 */
import type { ReactNode } from 'react'
import type { HistoryEntry } from '../shared/types.ts'

/** 每页条数选项。 */
export const PAGE_SIZES = [20, 40, 60]

/** 解析时间；解析不了排到最后。 */
export function timeOf(iso: string): number {
  const at = Date.parse(iso)
  return Number.isFinite(at) ? at : 0
}

/** 按完成时间倒序。 */
export function newestFirst(entries: readonly HistoryEntry[]): HistoryEntry[] {
  return entries.slice().sort((a, b) => timeOf(b.finishedAt) - timeOf(a.finishedAt))
}

/** 把更新结果翻译成徽章的文字与颜色。 */
export function badgeOf(result: string): { text: string; tone: string } {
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

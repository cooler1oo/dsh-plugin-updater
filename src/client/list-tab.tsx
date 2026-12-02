/**
 * 列表页视图组件：可更新插件列表 + 更新成功记录。
 */
import type { HistoryEntry, UpdateItem } from '../shared/types.ts'
import { SuccessRecords } from './records.tsx'

/** 列表标签页：可更新项 + 更新成功记录。 */
export function UpdatesListTab({ items, history, busy, onUpdate, onNotice, onError, onDone }: {
  items: UpdateItem[]
  history: HistoryEntry[]
  busy: string | null
  onUpdate: (name: string) => Promise<void>
  onNotice: (message: string) => void
  onError: (message: string | null) => void
  onDone: () => Promise<void>
}): JSX.Element {
  const count = items.length
  return (
    <div>
      <div className="upd-sec">可更新（{count}）</div>
      {items.map(item => (
        <ItemRow key={item.name} item={item} busy={busy === item.name} onUpdate={onUpdate} />
      ))}
      {count === 0 ? <div className="upd-muted">没有可更新的插件</div> : null}
      <div className="upd-sec">更新成功记录</div>
      <SuccessRecords entries={history} onNotice={onNotice} onError={onError} onDone={onDone} />
    </div>
  )
}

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

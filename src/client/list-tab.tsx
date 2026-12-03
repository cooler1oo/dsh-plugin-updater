/**
 * 列表页视图组件：可更新插件列表（含大版本护栏警示、二次确认与单插件策略快捷操作） + 更新成功记录。
 */
import type { PluginPolicies, PluginPolicy, PolicyPatch } from '../shared/policy.ts'
import { isMajorGuardBlocked, isMajorUpgrade, normalizeVersionString } from '../shared/policy.ts'
import type { HistoryEntry, UpdateItem, UpdateOptions } from '../shared/types.ts'
import { policyBusyKey } from './format.ts'
import { SuccessRecords } from './success-records.tsx'

/** 列表标签页：可更新项 + 更新成功记录。 */
export function UpdatesListTab({
  items, policies, history, busy, onUpdate, onUpdatePolicy, onNotice, onError, onDone,
}: {
  items: UpdateItem[]
  policies: PluginPolicies
  history: HistoryEntry[]
  busy: string | null
  onUpdate: (name: string, opts?: UpdateOptions) => Promise<void>
  onUpdatePolicy: (name: string, patch: PolicyPatch) => Promise<void>
  onNotice: (message: string) => void
  onError: (message: string | null) => void
  onDone: () => Promise<void>
}): JSX.Element {
  const count = items.length
  return (
    <div>
      <div className="upd-sec">可更新（{count}）</div>
      {items.map(item => (
        <ItemRow
          key={item.name}
          item={item}
          policy={policies[item.name]}
          busy={busy === item.name}
          policyBusy={busy === policyBusyKey(item.name)}
          onUpdate={onUpdate}
          onUpdatePolicy={onUpdatePolicy}
        />
      ))}
      {count === 0 ? <div className="upd-muted">没有可更新的插件</div> : null}
      <div className="upd-sec">更新成功记录</div>
      <SuccessRecords entries={history} onNotice={onNotice} onError={onError} onDone={onDone} />
    </div>
  )
}

/** 一条可更新项（跨主版本且未放行时展示警示按钮并弹窗二次确认；已放行重试不再重复弹窗）。 */
function ItemRow({ item, policy, busy, policyBusy, onUpdate, onUpdatePolicy }: {
  item: UpdateItem
  policy: PluginPolicy | undefined
  busy: boolean
  policyBusy: boolean
  onUpdate: (name: string, opts?: UpdateOptions) => Promise<void>
  onUpdatePolicy: (name: string, patch: PolicyPatch) => Promise<void>
}): JSX.Element {
  const isManualOnly = policy?.manualOnly === true
  const skipVersion = normalizeVersionString(policy?.skipVersion)
  const normTarget = normalizeVersionString(item.target)
  const skippedCurrent = skipVersion !== '' && normTarget !== '' && skipVersion === normTarget
  const isMajor = isMajorUpgrade(item.installed, item.target)
  const majorBlocked = isMajorGuardBlocked(item, policy)

  const handleUpdateClick = (): void => {
    if (majorBlocked) {
      const confirmed = window.confirm(
        `确认执行大版本升级：${item.name}（${item.installed} → ${item.target ?? '—'}）？\n\n跨主版本升级可能包含破坏性变更或配置不兼容，确认后将放行此次大版本并开始更新。`,
      )
      if (!confirmed) return
      void onUpdate(item.name, { confirmMajor: true })
      return
    }
    void onUpdate(item.name)
  }

  return (
    <div className="upd-row" style={{ flexWrap: 'wrap' }}>
      <div style={{ minWidth: 0 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
          <span className="upd-name">{item.name}</span>
          {isMajor ? <span className="upd-badge err">大版本升级</span> : null}
          {item.held ? <span className="upd-badge warn">发布未满期</span> : null}
          {isManualOnly ? <span className="upd-badge warn">仅手动</span> : null}
          {skipVersion !== '' ? <span className="upd-badge idle">已跳过 v{skipVersion}</span> : null}
        </div>
        <div className="upd-ver"><b>{item.installed} → {item.target ?? '—'}</b></div>
      </div>
      <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
        {item.target !== null ? (
          <button
            className="upd-btn"
            disabled={policyBusy}
            onClick={() => { void onUpdatePolicy(item.name, { skipVersion: skippedCurrent ? null : normTarget }) }}
          >
            {skippedCurrent ? '取消跳过' : '跳过此版本'}
          </button>
        ) : null}
        <button
          className="upd-btn"
          disabled={policyBusy}
          onClick={() => { void onUpdatePolicy(item.name, { manualOnly: !isManualOnly }) }}
        >
          {isManualOnly ? '恢复自动' : '仅手动'}
        </button>
        <button
          className={majorBlocked ? 'upd-btn warn' : 'upd-btn primary'}
          disabled={busy}
          onClick={handleUpdateClick}
        >
          {busy ? '处理中…' : majorBlocked ? '大版本升级' : '更新'}
        </button>
      </div>
    </div>
  )
}

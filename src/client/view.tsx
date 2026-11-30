/**
 * 插件更新台的面板视图。
 *
 * 当前是 T1 骨架：显示从 host 读到的快照数字。后续工单会替换为完整的
 * 卡片 / 详情 / 配置 / 播报四块界面。
 */
import { useEffect, useState } from 'react'
import type { Snapshot } from '../types.ts'
import { fetchStatus } from './api.ts'

/** 侧栏图标的落脚组件。 */
export function UpdaterIcon(): JSX.Element {
  return <span title="插件更新台" style={{ fontSize: 15, lineHeight: 1 }}>⟳</span>
}

/** 主面板。 */
export function UpdaterPanel(): JSX.Element {
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let alive = true
    fetchStatus()
      .then(result => { if (alive) setSnapshot(result.snapshot) })
      .catch((cause: unknown) => { if (alive) setError(cause instanceof Error ? cause.message : String(cause)) })
    return () => { alive = false }
  }, [])

  if (error !== null) return <div className="upd-root upd-error">读取状态失败：{error}</div>

  const count = snapshot?.items.length ?? 0
  return (
    <div className="upd-root">
      <div className="upd-card">
        <div className="upd-count">{count}</div>
        <div>
          <div className="upd-title">个插件可更新</div>
          <div className="upd-sub">{snapshot === null ? '正在读取…' : `已扫描 ${snapshot.total} 个插件`}</div>
        </div>
      </div>
      <div className="upd-list">
        {(snapshot?.items ?? []).map(item => (
          <div className="upd-row" key={item.name}>
            <div>
              <div className="upd-name">{item.name}</div>
              <div className="upd-ver">{item.installed} → {item.target ?? '—'}</div>
            </div>
            {item.held ? <span className="upd-badge">暂缓</span> : null}
          </div>
        ))}
        {snapshot !== null && count === 0 ? <div className="upd-muted">全部为最新版本</div> : null}
      </div>
    </div>
  )
}

/**
 * 更新检测器。
 *
 * 数据源是原生插件页自己用的 `/dsh-market/update-notifications`，而不是
 * v1 的 `updates/summary`：后者有 30 分钟缓存，且会把"发布年龄暂缓"的
 * 新版本记为不可更新而隐藏，导致漏报。
 *
 * 判定规则：已装版本 ≠ 可装版本即算可更新；`heldUpdate` 里的目标版本也算，
 * 因为原生插件页就是这么算的。
 */
import type { Snapshot, UpdateItem } from './types.ts'

/** 注入点：把网络访问换掉，测试就不必真的连 DSH。 */
export interface MarketClient {
  /** 读取更新通知快照。 */
  fetchNotifications(): Promise<unknown>
  /** 触发一次主动检查（让数据尽量新鲜）。 */
  requestCheck(): Promise<void>
}

/** 单条更新通知的原始形状（可能缺字段）。 */
interface RawUpdate {
  kind?: unknown
  version?: unknown
  current?: unknown
  latest?: unknown
  compatibleVersion?: unknown
  updateAvailable?: unknown
  heldUpdate?: { latest?: unknown; until?: unknown } | null
}

/** 从任意对象里安全取字符串。 */
function str(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null
}

/**
 * 算出一个包的目标版本。
 * @param raw - 原始通知条目。
 * @returns 目标版本；无需更新时为 null。
 */
function targetOf(raw: RawUpdate): string | null {
  const compatible = str(raw.compatibleVersion)
  if (compatible !== null) return compatible
  const held = raw.heldUpdate
  if (held !== null && held !== undefined) {
    const heldLatest = str(held.latest)
    if (heldLatest !== null) return heldLatest
  }
  const current = str(raw.current)
  const latest = str(raw.latest)
  if (latest !== null && latest !== current) return latest
  return null
}

/**
 * 把原始通知解析成结构化的可更新项列表。
 * @param payload - `update-notifications` 的响应体。
 * @returns 快照；解析失败时带 error 字段。
 */
export function parseNotifications(payload: unknown): Snapshot {
  const checkedAt = new Date().toISOString()
  const updates = (payload as { updates?: unknown } | null)?.updates
  if (updates === null || updates === undefined || typeof updates !== 'object') {
    return { checkedAt, items: [], total: 0, error: '响应缺少 updates 字段' }
  }
  const entries = Object.entries(updates as Record<string, RawUpdate>)
  const items: UpdateItem[] = []
  for (const [name, raw] of entries) {
    if (raw === null || typeof raw !== 'object') continue
    // link 安装（源码目录直连）的插件由开发者自己管版本；市场去"更新"它只会把
    // 已装的新版本降回旧版（实测 ponytail 5.3.3-dsh.8 → 5.3.3-dsh.6）。
    if (str(raw.kind) === 'linked') continue
    const target = targetOf(raw)
    if (target === null) continue
    const installed = str(raw.current) ?? str(raw.version) ?? ''
    if (installed === target) continue
    const held = raw.heldUpdate !== null && raw.heldUpdate !== undefined
    items.push({
      name,
      source: str(raw.kind) ?? 'npm',
      installed,
      target,
      held,
      heldUntil: held ? str(raw.heldUpdate?.until) : null,
    })
  }
  items.sort((a, b) => a.name.localeCompare(b.name))
  return { checkedAt, items, total: entries.length }
}

/**
 * 跑一次检测。
 * @param client - 市场客户端。
 * @returns 本次快照。
 */
export async function detect(client: MarketClient): Promise<Snapshot> {
  try {
    await client.requestCheck()
  } catch {
    // 主动检查失败不致命：已有快照仍然可用。
  }
  try {
    return parseNotifications(await client.fetchNotifications())
  } catch (error) {
    // 把底层原因一并带出来：undici 的 "fetch failed" 只是壳，
    // 真正的失败原因在 cause 里（DNS、代理、连接被拒等）。
    const cause = (error as { cause?: { message?: string; code?: string } } | null)?.cause
    const detail = cause === undefined ? '' : ` (${cause.code ?? ''} ${cause.message ?? ''})`.trim()
    const message = (error instanceof Error ? error.message : String(error)) + (detail === '' ? '' : ` ${detail}`)
    return { checkedAt: new Date().toISOString(), items: [], total: 0, error: message }
  }
}

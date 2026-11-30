/**
 * 更新说明（changelog）获取。
 *
 * 播报要写出"具体改了什么"，光有版本号是写不出来的——模型只能编造。
 * DSH 市场提供 `/dsh-market/changelog` 接口，返回该插件仓库最近的提交记录。
 *
 * 限制（实测确认）：接口的 `target` 参数不影响返回结果，拿到的始终是仓库
 * 最近若干条提交，无法保证正好覆盖"已装版本 → 目标版本"这个区间。例如
 * `dsh-connect-workbuddy` 要升到 5.35.0，返回的却是 5.34.x 的提交。
 *
 * 因此这些记录只能作为**参考上下文**传给模型，并明确告知可能不对应；
 * 拿不到或明显不对应时，播报就只写版本变化，绝不虚构改动。
 */

/** 一条提交记录。 */
export interface CommitNote {
  sha: string
  message: string
  date: string
}

/** 一次查询的结果。 */
export interface ChangelogResult {
  /** 说明类型：commits 表示拿到了提交记录，none 表示没有可用说明。 */
  kind: string
  /** 提交记录，按时间倒序。 */
  commits: CommitNote[]
}

/** 注入点：把网络访问换掉，测试不必真的连市场。 */
export interface ChangelogClient {
  fetch(name: string, target?: string): Promise<ChangelogResult>
}

/** 单条提交里 message 的最大长度，避免把超长正文塞进提示词。 */
const MAX_MESSAGE = 300

/** 最多取多少条提交，控制提示词体积。 */
const MAX_COMMITS = 12

/**
 * 解析 changelog 响应。
 * @param payload - 接口原始响应。
 * @returns 规整后的结果。
 */
export function parseChangelog(payload: unknown): ChangelogResult {
  const body = payload as {
    kind?: unknown
    commits?: { items?: unknown } | unknown
  } | null
  const kind = typeof body?.kind === 'string' ? body.kind : 'none'
  const rawItems = (body?.commits as { items?: unknown } | undefined)?.items
  if (!Array.isArray(rawItems)) return { kind, commits: [] }

  const commits: CommitNote[] = []
  for (const item of rawItems.slice(0, MAX_COMMITS)) {
    const record = item as { sha?: unknown; message?: unknown; date?: unknown } | null
    if (record === null || typeof record !== 'object') continue
    const sha = typeof record.sha === 'string' ? record.sha.slice(0, 8) : ''
    const message = typeof record.message === 'string' ? record.message.trim() : ''
    const date = typeof record.date === 'string' ? record.date : ''
    if (message === '') continue
    commits.push({ sha, message: message.slice(0, MAX_MESSAGE), date })
  }
  return { kind, commits }
}

/**
 * 把一次查询的提交记录压成提示词里用的一段文本。
 * @param result - 查询结果。
 * @returns 每行一条提交；没有记录时为空数组。
 */
export function describeChangelog(result: ChangelogResult): string[] {
  if (result.commits.length === 0) return []
  return result.commits.map(c => `${c.message}${c.sha === '' ? '' : ` (${c.sha})`}`)
}

/** 真实实现。 */
export function createChangelogClient(baseUrl: () => string): ChangelogClient {
  return {
    async fetch(name: string, target?: string): Promise<ChangelogResult> {
      const query = new URLSearchParams({ name })
      if (target !== undefined && target !== '') query.set('target', target)
      const controller = new AbortController()
      const timer = setTimeout(() => { controller.abort() }, 12000)
      try {
        const res = await fetch(`${baseUrl()}/dsh-market/changelog?${query.toString()}`, { signal: controller.signal })
        if (!res.ok) return { kind: 'none', commits: [] }
        return parseChangelog(await res.json())
      } catch {
        return { kind: 'none', commits: [] }
      } finally {
        clearTimeout(timer)
      }
    },
  }
}

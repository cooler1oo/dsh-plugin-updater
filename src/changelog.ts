/**
 * 更新说明（changelog）获取。
 *
 * 播报要写出"具体改了什么"，光有版本号是写不出来的——模型只能编造。
 *
 * 首选来源：插件自己 GitHub 仓库的发布说明（releases.atom）。
 * 原因：DSH 市场的 `/dsh-market/changelog` 接口实测返回的是市场自己的仓库提交
 * （响应里 found:false），与被升级的插件无关，target 参数也不影响结果。
 *
 * releases.atom 是公开订阅源：不占 GitHub API 每小时 60 次的配额，
 * 按 tag（如 v1.5.1）给出发布说明，能精确对上"这次升到了哪个版本"。
 * 仓库地址来自 npm 元数据：repository.url → homepage → bugs.url。
 *
 * 两条路都拿不到时返回 none，播报只写版本变化，绝不虚构改动。
 */
import { readRegistry } from './pnpm-update.ts'

/** 一条提交记录。 */
export interface CommitNote {
  sha: string
  message: string
  date: string
}

/** 一条发布说明（GitHub Release）。 */
export interface ReleaseNote {
  /** 版本 tag，如 v1.5.1。 */
  tag: string
  /** 发布标题。 */
  title: string
  /** 发布说明正文，已去掉 HTML。 */
  body: string
}

/** 一次查询的结果。 */
export interface ChangelogResult {
  /** 说明来源：releases 表示版本发布说明，commits 表示最近提交，none 表示没有。 */
  kind: string
  /** 提交记录，按时间倒序；仅 kind 为 commits 时非空。 */
  commits: CommitNote[]
  /** 发布说明；仅 kind 为 releases 时非空。 */
  releases?: ReleaseNote[]
}

/** 注入点：把网络访问换掉，测试不必真的连市场与 GitHub。 */
export interface ChangelogClient {
  /**
   * 查某个插件的更新说明。
   * @param name - 包名。
   * @param target - 目标版本。
   * @param from - 当前版本；给了才能把区间内多个版本的说明都带上。
   */
  fetch(name: string, target?: string, from?: string): Promise<ChangelogResult>
}

/** 单条提交里 message 的最大长度，避免把超长正文塞进提示词。 */
const MAX_MESSAGE = 300

/** 单条发布说明的最大长度。 */
const MAX_RELEASE_BODY = 600

/** 空结果。 */
function emptyResult(kind = 'none'): ChangelogResult {
  return { kind, commits: [], releases: [] }
}

/**
 * 解析市场接口的 changelog 响应。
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
  if (!Array.isArray(rawItems)) return emptyResult(kind)

  const commits: CommitNote[] = []
  for (const item of rawItems) {
    const record = item as { sha?: unknown; message?: unknown; date?: unknown } | null
    if (record === null || typeof record !== 'object') continue
    const sha = typeof record.sha === 'string' ? record.sha.slice(0, 8) : ''
    const message = typeof record.message === 'string' ? record.message.trim() : ''
    const date = typeof record.date === 'string' ? record.date : ''
    if (message === '') continue
    commits.push({ sha, message: message.slice(0, MAX_MESSAGE), date })
  }
  return { kind, commits, releases: [] }
}

/** 反转义 HTML 实体。 */
function decodeEntities(text: string): string {
  return text
    .replace(/&#(\d+);/g, (_all, code: string) => String.fromCodePoint(Number(code)))
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
}

/** 去掉 HTML 标签并压成单行；atom 正文是转义过的 HTML，先反转义再剥标签。 */
function stripHtml(html: string): string {
  const decoded = decodeEntities(html)
  return decodeEntities(decoded.replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim()
}

/**
 * 解析 GitHub 的 releases.atom 订阅源。
 * @param atom - XML 正文。
 * @returns 发布说明列表，按时间倒序。
 */
export function parseReleases(atom: string): ReleaseNote[] {
  const notes: ReleaseNote[] = []
  const entries = atom.match(/<entry>[\s\S]*?<\/entry>/g) ?? []
  for (const entry of entries) {
    const id = /<id>([\s\S]*?)<\/id>/.exec(entry)?.[1]?.trim() ?? ''
    const tag = id.includes('/') ? id.slice(id.lastIndexOf('/') + 1) : id
    const title = stripHtml(/<title>([\s\S]*?)<\/title>/.exec(entry)?.[1] ?? '')
    const body = stripHtml(/<content[^>]*>([\s\S]*?)<\/content>/.exec(entry)?.[1] ?? '')
    if (tag === '' && title === '') continue
    notes.push({ tag, title, body: body.slice(0, MAX_RELEASE_BODY) })
  }
  return notes
}

/** 从任意文本里取出第一个形如 1.5.1 的版本号。 */
function versionOf(text: string): string {
  return /(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)/.exec(text)?.[1] ?? ''
}

/** 比较两个版本号的大小；无法比较时按相等处理。 */
function compareVersions(a: string, b: string): number {
  const pa = a.split(/[.+-]/).map(part => Number(part) || 0)
  const pb = b.split(/[.+-]/).map(part => Number(part) || 0)
  for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0)
    if (diff !== 0) return diff
  }
  return 0
}

/**
 * 挑出覆盖 (from, to] 这个区间的发布说明。
 * @param releases - 全部发布说明。
 * @param from - 已装版本；省略表示只看目标版本。
 * @param to - 目标版本。
 * @returns 命中的发布说明；一条都没命中时为空数组。
 */
export function pickReleases(releases: ReleaseNote[], from?: string, to?: string): ReleaseNote[] {
  const target = to === undefined || to === '' ? '' : (versionOf(to) || to)
  if (target === '') return []
  const picked = releases.filter(note => {
    const version = versionOf(note.tag) || versionOf(note.title)
    if (version === '') return false
    if (compareVersions(version, target) > 0) return false
    if (from !== undefined && from !== '' && compareVersions(version, versionOf(from) || from) <= 0) return false
    return true
  })
  return picked
}

/**
 * 从 npm 元数据里找 GitHub 仓库（owner/repo）。
 * @param doc - npm 的包文档（packument 或单版本文档）。
 * @returns 形如 `owner/repo`；找不到返回 null。
 */
export function repoFromPackage(doc: unknown): string | null {
  const record = doc as {
    repository?: unknown
    homepage?: unknown
    bugs?: unknown
  } | null
  if (record === null || typeof record !== 'object') return null
  const repository = record.repository
  const repoUrl = typeof repository === 'string'
    ? repository
    : (repository as { url?: unknown } | null)?.url
  const bugs = record.bugs as { url?: unknown } | string | null | undefined
  const candidates = [
    typeof repoUrl === 'string' ? repoUrl : '',
    typeof record.homepage === 'string' ? record.homepage : '',
    typeof bugs === 'string' ? bugs : (typeof bugs?.url === 'string' ? bugs.url : ''),
  ]
  for (const candidate of candidates) {
    const match = /github\.com[/:]([^/\s]+)\/([^/#?\s]+)/.exec(candidate)
    if (match?.[1] !== undefined && match[2] !== undefined) {
      return `${match[1]}/${match[2].replace(/\.git$/, '')}`
    }
  }
  return null
}

/**
 * 把一次查询的说明压成提示词里用的一段文本。
 * @param result - 查询结果。
 * @returns 每行一条；没有说明时为空数组。
 */
export function describeChangelog(result: ChangelogResult): string[] {
  const releases = result.releases ?? []
  if (releases.length > 0) {
    return releases.map(note => {
      const head = note.tag === '' ? note.title : note.tag
      return note.body === '' ? head : `${head}：${note.body}`
    })
  }
  if (result.commits.length === 0) return []
  return result.commits.map(c => `${c.message}${c.sha === '' ? '' : ` (${c.sha})`}`)
}

/** 带超时地取一段文本；失败返回 null。 */
async function getText(url: string, timeoutMs: number): Promise<string | null> {
  const controller = new AbortController()
  const timer = setTimeout(() => { controller.abort() }, timeoutMs)
  try {
    const res = await fetch(url, { signal: controller.signal, headers: { 'user-agent': 'dsh-plugin-updater' } })
    if (!res.ok) return null
    return await res.text()
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

/**
 * 真实实现。
 *
 * 只认插件自己仓库的发布说明：市场接口回的"提交列表"是市场仓库自己的提交，
 * 与被升级的插件无关，宁可空着也不拿它凑数。
 * @param registryOf - npm 源地址；测试可注入。
 */
export function createChangelogClient(
  registryOf: () => Promise<string> = readRegistry,
): ChangelogClient {
  /** 包名 → GitHub 仓库；同一个包只查一次。 */
  const repoCache = new Map<string, string | null>()

  const repoOf = async (name: string, registry: string): Promise<string | null> => {
    if (repoCache.has(name)) return repoCache.get(name) ?? null
    const doc = await getText(`${registry}/${encodeURIComponent(name)}/latest`, 12000)
    let repo: string | null = null
    if (doc !== null) {
      try {
        repo = repoFromPackage(JSON.parse(doc))
      } catch {
        repo = null
      }
    }
    repoCache.set(name, repo)
    return repo
  }

  return {
    async fetch(name: string, target?: string, from?: string): Promise<ChangelogResult> {
      try {
        const registry = await registryOf()
        const repo = await repoOf(name, registry)
        if (repo !== null) {
          const atom = await getText(`https://github.com/${repo}/releases.atom`, 12000)
          if (atom !== null) {
            const picked = pickReleases(parseReleases(atom), from, target)
            if (picked.length > 0) return { kind: 'releases', commits: [], releases: picked }
          }
        }
      } catch {
        // 网络或解析失败：当作没有说明，播报里写明"未获取到"。
      }
      return emptyResult()
    },
  }
}

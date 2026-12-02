/**
 * 更新说明（changelog）获取。
 *
 * 只认插件自己 GitHub 仓库的发布说明（releases.atom）：
 * 仓库地址来自 npm 元数据（repository.url → homepage → bugs.url），
 * 镜像源解析函数由装配层经显式 seam 注入，避免耦合直装通道。
 */

/** 一条发布说明（GitHub Release）。 */
export interface ReleaseNote {
  /** 版本 tag，如 v1.5.1。 */
  tag: string
  /** 发布标题。 */
  title: string
  /** 发布说明正文，已去掉 HTML。 */
  body: string
}

/** 一次查询的结果：releases 为主数据，commits 仅作向后兼容的可选空字段。 */
export interface ChangelogResult {
  /** 说明来源：releases 表示版本发布说明，none 表示没有。 */
  kind: 'releases' | 'none'
  /** 发布说明列表；仅 kind 为 releases 时非空。 */
  releases: ReleaseNote[]
  /** 保留兼容字段，恒为空数组。 */
  commits?: Array<{ sha: string; message: string; date: string }>
}

/** 注入点：把网络访问换掉，测试不必真的连 npm 源与 GitHub。 */
export interface ChangelogClient {
  /**
   * 查某个插件的更新说明。
   * @param name - 包名。
   * @param target - 目标版本。
   * @param from - 当前版本；给了才能把区间内多个版本的说明都带上。
   */
  fetch(name: string, target?: string, from?: string): Promise<ChangelogResult>
}

/** 构造更新说明客户端所需的外部依赖 seam。 */
export interface ChangelogDeps {
  /** 解析 npm 镜像源地址（由装配层注入，避免耦合直装模块）。 */
  registryOf: () => Promise<string>
  /** 拉取文本内容（可选，测试可注入假网络实现）。 */
  fetchText?: (url: string, timeoutMs: number) => Promise<string | null>
}

/** 单条发布说明的最大长度。 */
const MAX_RELEASE_BODY = 600

/** 空结果。 */
function emptyResult(): ChangelogResult {
  return { kind: 'none', commits: [], releases: [] }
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
 */
export function pickReleases(releases: ReleaseNote[], from?: string, to?: string): ReleaseNote[] {
  const target = to === undefined || to === '' ? '' : (versionOf(to) || to)
  if (target === '') return []
  return releases.filter(note => {
    const version = versionOf(note.tag) || versionOf(note.title)
    if (version === '') return false
    if (compareVersions(version, target) > 0) return false
    if (from !== undefined && from !== '' && compareVersions(version, versionOf(from) || from) <= 0) return false
    return true
  })
}

/**
 * 从 npm 元数据里找 GitHub 仓库（owner/repo）。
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

/** 默认带超时的文本拉取实现。 */
async function defaultFetchText(url: string, timeoutMs: number): Promise<string | null> {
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
 * 构造更新说明客户端。
 * @param deps - 镜像源解析与可选网络拉取 seam。
 */
export function createChangelogClient(deps: ChangelogDeps): ChangelogClient {
  const getText = deps.fetchText ?? defaultFetchText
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
        const registry = await deps.registryOf()
        const repo = await repoOf(name, registry)
        if (repo !== null) {
          const atom = await getText(`https://github.com/${repo}/releases.atom`, 12000)
          if (atom !== null) {
            const picked = pickReleases(parseReleases(atom), from, target)
            if (picked.length > 0) return { kind: 'releases', commits: [], releases: picked }
          }
        }
      } catch {
        // 网络或解析失败：当作没有说明，界面显示"未获取到"。
      }
      return emptyResult()
    },
  }
}

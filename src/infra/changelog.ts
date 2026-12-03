/**
 * 更新说明（changelog）多源兜底获取（infra 层）。
 *
 * 按 4 级顺序降级查找 (from, to] 区间内的版本说明并标注来源：
 * 1. github-release：GitHub releases.atom；
 * 2. repo-changelog：raw.githubusercontent.com / jsDelivr 镜像上的仓库 CHANGELOG.md（支持 monorepo directory）；
 * 3. npm-cdn：公共 npm 源下按 jsDelivr → unpkg 探测包内 CHANGELOG.md（私有 registry 自动跳过）；
 * 4. local-package：本机已安装包目录下的 CHANGELOG.md 兜底。
 */
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { ChangelogResult, ChangelogSource, ReleaseNote } from '../shared/types.ts'
import { normalizeVersionString } from '../shared/policy.ts'
import {
  MAX_RELEASE_BODY,
  parseMarkdownChangelog,
  parseReleases,
  pickReleases,
} from '../domain/changelog-parser.ts'
import { safePackageDir } from './pnpm-update.ts'
import { profileDir, readDependency } from './profile-file.ts'

export type { ChangelogResult, ChangelogSource, ReleaseNote }
export { MAX_RELEASE_BODY, parseMarkdownChangelog, parseReleases, pickReleases }

/** 从 npm 包元数据中解析出的 GitHub 仓库与可选 monorepo 子目录。 */
export interface RepoInfo {
  repo: string
  directory?: string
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
  /** 读取本机已安装包的 CHANGELOG 文本（可选安全 seam，由装配层注入）。 */
  readLocalChangelog?: (name: string) => Promise<string | null> | string | null
  /** 读取本机已安装包的当前版本号（可选 seam，由装配层注入）。 */
  installedVersionOf?: (name: string) => Promise<string | null> | string | null
}

/** 允许启用公共 npm CDN 探测的公共 registry 主机名白名单。 */
const PUBLIC_NPM_REGISTRIES = new Set([
  'registry.npmjs.org',
  'registry.npmmirror.com',
  'registry.yarnpkg.com',
])

/** 仓库根目录及本地包目录候选变更日志文件名。 */
export const REPO_CHANGELOG_FILES = ['CHANGELOG.md', 'changelog.md', 'HISTORY.md'] as const

/** 单次远程请求默认超时（毫秒）。 */
const FETCH_TIMEOUT_MS = 12_000

/** 仓库 CHANGELOG 并发探测单源超时（毫秒），避免多候选路径串行超时放大。 */
const REPO_PROBE_TIMEOUT_MS = 5_000

/** 空结果。 */
function emptyResult(): ChangelogResult {
  return { kind: 'none', commits: [], releases: [] }
}

/** 构造命中结果。 */
function hitResult(source: ChangelogSource, releases: ReleaseNote[]): ChangelogResult {
  return { kind: 'releases', source, commits: [], releases }
}

/** 判断 registry 是否为公共 npm 源；私有源或非法地址返回 false。 */
function isPublicNpmRegistry(registry: string): boolean {
  try {
    const host = new URL(registry).hostname.toLowerCase()
    return PUBLIC_NPM_REGISTRIES.has(host)
  } catch {
    return false
  }
}

/** 归一化 monorepo repository.directory；拒绝包含路径穿越的片段。 */
function normalizeRepoDirectory(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim().replace(/^\/+|\/+$/g, '')
  if (trimmed === '') return undefined
  const parts = trimmed.split('/')
  if (parts.some(part => part === '' || part === '.' || part === '..')) return undefined
  return parts.join('/')
}

/**
 * 从 npm 元数据里提取 GitHub 仓库（owner/repo）与可选 monorepo 子目录。
 */
export function repoInfoFromPackage(doc: unknown): RepoInfo | null {
  const record = doc as {
    repository?: unknown
    homepage?: unknown
    bugs?: unknown
  } | null
  if (record === null || typeof record !== 'object') return null
  const repository = record.repository
  const repoObj = repository !== null && typeof repository === 'object'
    ? (repository as { url?: unknown; directory?: unknown })
    : null
  const repoUrl = typeof repository === 'string' ? repository : repoObj?.url
  const bugs = record.bugs as { url?: unknown } | string | null | undefined
  const candidates: Array<{ url: string; fromRepo: boolean }> = [
    { url: typeof repoUrl === 'string' ? repoUrl : '', fromRepo: true },
    { url: typeof record.homepage === 'string' ? record.homepage : '', fromRepo: false },
    {
      url: typeof bugs === 'string' ? bugs : (typeof bugs?.url === 'string' ? bugs.url : ''),
      fromRepo: false,
    },
  ]
  for (const candidate of candidates) {
    const match = /github\.com[/:]([^/\s]+)\/([^/#?\s]+)/.exec(candidate.url)
    if (match?.[1] !== undefined && match[2] !== undefined) {
      const repo = `${match[1]}/${match[2].replace(/\.git$/, '')}`
      const directory = candidate.fromRepo ? normalizeRepoDirectory(repoObj?.directory) : undefined
      return directory !== undefined ? { repo, directory } : { repo }
    }
  }
  return null
}

/**
 * 从 npm 元数据里找 GitHub 仓库（owner/repo），保留向后兼容导出。
 */
export function repoFromPackage(doc: unknown): string | null {
  return repoInfoFromPackage(doc)?.repo ?? null
}

/**
 * 读取本机已安装包的 CHANGELOG 文本（infra 层安全读取，校验包目录并复用 `REPO_CHANGELOG_FILES`）。
 */
export function readLocalPackageChangelog(pkgName: string): string | null {
  const dir = profileDir()
  if (dir === null) return null
  const pkgDir = safePackageDir(dir, pkgName)
  if (pkgDir === null) return null
  for (const file of REPO_CHANGELOG_FILES) {
    const target = join(pkgDir, file)
    if (existsSync(target)) {
      try { return readFileSync(target, 'utf8') } catch { return null }
    }
  }
  return null
}

/**
 * 读取本机已安装包的当前版本号（优先包内 `package.json`，兜底 profile 依赖声明）。
 */
export function readLocalPackageVersion(pkgName: string): string | null {
  const dir = profileDir()
  if (dir === null) return null
  const pkgDir = safePackageDir(dir, pkgName)
  if (pkgDir !== null) {
    const pkgJson = join(pkgDir, 'package.json')
    if (existsSync(pkgJson)) {
      try {
        const parsed = JSON.parse(readFileSync(pkgJson, 'utf8')) as { version?: unknown }
        if (typeof parsed.version === 'string' && parsed.version.trim() !== '') return parsed.version.trim()
      } catch { /* ignore */ }
    }
  }
  return readDependency(pkgName)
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

/** 安全调用 fetchText，确保网络异常不会中断后续降级源。 */
async function safeFetchText(
  getText: (url: string, timeoutMs: number) => Promise<string | null>,
  url: string,
  timeoutMs: number = FETCH_TIMEOUT_MS,
): Promise<string | null> {
  try {
    return await getText(url, timeoutMs)
  } catch {
    return null
  }
}

/** 构造仓库 CHANGELOG 候选路径列表（monorepo directory 优先）。 */
function repoChangelogPaths(info: RepoInfo): string[] {
  const paths: string[] = []
  if (info.directory !== undefined) paths.push(`${info.directory}/CHANGELOG.md`)
  for (const file of REPO_CHANGELOG_FILES) {
    if (!paths.includes(file)) paths.push(file)
  }
  return paths
}

/** 按候选路径优先级从并发探测结果中挑选首个命中的区间发布说明。 */
function pickFirstRepoHit(
  results: Array<string | null>,
  from?: string,
  target?: string,
): ChangelogResult | null {
  for (const md of results) {
    if (md === null) continue
    const picked = pickReleases(parseMarkdownChangelog(md), from, target)
    if (picked.length > 0) return hitResult('repo-changelog', picked)
  }
  return null
}

/**
 * 构造更新说明客户端。
 * @param deps - 镜像源解析、可选网络拉取与本地读取 seam。
 */
export function createChangelogClient(deps: ChangelogDeps): ChangelogClient {
  const getText = deps.fetchText ?? defaultFetchText
  /** 包名 → GitHub 仓库与子目录；同一个包只查一次。 */
  const repoCache = new Map<string, RepoInfo | null>()

  const repoOf = async (name: string, registry: string): Promise<RepoInfo | null> => {
    if (repoCache.has(name)) return repoCache.get(name) ?? null
    const base = registry.replace(/\/+$/, '')
    const doc = await safeFetchText(getText, `${base}/${encodeURIComponent(name)}/latest`)
    let info: RepoInfo | null = null
    if (doc !== null) {
      try {
        info = repoInfoFromPackage(JSON.parse(doc))
      } catch {
        info = null
      }
    }
    repoCache.set(name, info)
    return info
  }

  const tryGithubRelease = async (
    info: RepoInfo,
    from?: string,
    target?: string,
  ): Promise<ChangelogResult | null> => {
    const atom = await safeFetchText(getText, `https://github.com/${info.repo}/releases.atom`)
    if (atom === null) return null
    const picked = pickReleases(parseReleases(atom), from, target)
    return picked.length > 0 ? hitResult('github-release', picked) : null
  }

  const tryRepoChangelog = async (
    info: RepoInfo,
    from?: string,
    target?: string,
  ): Promise<ChangelogResult | null> => {
    const paths = repoChangelogPaths(info)
    const rawResults = await Promise.all(
      paths.map(path => safeFetchText(
        getText,
        `https://raw.githubusercontent.com/${info.repo}/HEAD/${path}`,
        REPO_PROBE_TIMEOUT_MS,
      )),
    )
    const rawHit = pickFirstRepoHit(rawResults, from, target)
    if (rawHit !== null) return rawHit

    const mirrorResults = await Promise.all(
      paths.map(path => safeFetchText(
        getText,
        `https://cdn.jsdelivr.net/gh/${info.repo}@HEAD/${path}`,
        REPO_PROBE_TIMEOUT_MS,
      )),
    )
    return pickFirstRepoHit(mirrorResults, from, target)
  }

  const tryNpmCdn = async (
    name: string,
    registry: string,
    from?: string,
    target?: string,
  ): Promise<ChangelogResult | null> => {
    if (!isPublicNpmRegistry(registry)) return null
    const ver = normalizeVersionString(target)
    if (ver === '') return null
    const urls = [
      `https://cdn.jsdelivr.net/npm/${name}@${ver}/CHANGELOG.md`,
      `https://unpkg.com/${name}@${ver}/CHANGELOG.md`,
    ]
    for (const url of urls) {
      const md = await safeFetchText(getText, url)
      if (md === null) continue
      const picked = pickReleases(parseMarkdownChangelog(md), from, target)
      if (picked.length > 0) return hitResult('npm-cdn', picked)
    }
    return null
  }

  const tryLocalPackage = async (
    name: string,
    from?: string,
    target?: string,
  ): Promise<ChangelogResult | null> => {
    if (deps.readLocalChangelog === undefined) return null
    try {
      const installed = deps.installedVersionOf !== undefined
        ? await deps.installedVersionOf(name)
        : null
      const effectiveTarget = target !== undefined && target !== ''
        ? target
        : (installed ?? undefined)
      const md = await deps.readLocalChangelog(name)
      if (md === null || md === '') return null
      const picked = pickReleases(parseMarkdownChangelog(md), from, effectiveTarget)
      return picked.length > 0 ? hitResult('local-package', picked) : null
    } catch {
      return null
    }
  }

  return {
    async fetch(name: string, target?: string, from?: string): Promise<ChangelogResult> {
      let registry: string | null = null
      try {
        registry = await deps.registryOf()
      } catch {
        registry = null
      }

      if (registry !== null) {
        const info = await repoOf(name, registry)
        if (info !== null) {
          const fromRelease = await tryGithubRelease(info, from, target)
          if (fromRelease !== null) return fromRelease

          const fromRepo = await tryRepoChangelog(info, from, target)
          if (fromRepo !== null) return fromRepo
        }

        const fromCdn = await tryNpmCdn(name, registry, from, target)
        if (fromCdn !== null) return fromCdn
      }

      const fromLocal = await tryLocalPackage(name, from, target)
      if (fromLocal !== null) return fromLocal

      return emptyResult()
    },
  }
}

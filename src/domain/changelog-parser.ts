/**
 * 更新说明纯解析与区间筛选（domain 层，零 I/O，仅依赖 ../shared/*）。
 *
 * 负责 Atom releases.atom 解析、Markdown CHANGELOG 逐行状态机解析与 SemVer (from, to] 区间筛选。
 */
import type { ReleaseNote } from '../shared/types.ts'
import { compareSemver } from '../shared/policy.ts'

/** 单条发布说明正文最大字符数；超出时截断并在末尾加省略号。 */
export const MAX_RELEASE_BODY = 1000

/** 严格锚定行首的 SemVer（支持可选 v/V 前缀、prerelease 与 +build）。 */
const SEMVER_CORE = '[vV]?\\d+\\.\\d+\\.\\d+(?:-[0-9A-Za-z.-]+)?(?:\\+[0-9A-Za-z.-]+)?'
const BRACKET_VERSION_RE = new RegExp(`^\\[(${SEMVER_CORE})\\](?:\\([^)]*\\))?(?:\\s+(.*)|\\s*)$`)
const BARE_VERSION_RE = new RegExp(`^(${SEMVER_CORE})(?:\\s+(.*)|\\s*)$`)
const UNRELEASED_RE = /^\[?\s*unreleased\s*\]?(?:\([^)]*\))?(?:\s|$)/i
const ATX_HEADING_RE = /^(#{1,6})\s+(.+?)\s*#*\s*$/
const SETEXT_UNDERLINE_RE = /^(={3,}|-{3,})\s*$/
const FENCE_OPEN_RE = /^\s*(`{3,}|~{3,})(.*)$/
const REF_LINK_DEF_RE = /^\s*\[[^\]]+\]:\s+\S+/

interface ActiveSection {
  tag: string
  title: string
  level: number
  lines: string[]
}

/** 截断超长正文，超出上限时末尾追加 `…`。 */
function truncateBody(body: string): string {
  if (body.length <= MAX_RELEASE_BODY) return body
  return `${body.slice(0, MAX_RELEASE_BODY)}…`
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
    notes.push({ tag, title, body: truncateBody(body) })
  }
  return notes
}

/** 从任意文本里取出第一个形如 1.5.1（含可选 prerelease/+build）的版本号。 */
function versionOf(text: string): string {
  return /(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)/.exec(text)?.[1] ?? ''
}

/** 比较两个版本号大小：优先使用严格 SemVer 2.0 比较，不可解析时回退数字分段比较。 */
function compareVersions(a: string, b: string): number {
  const semver = compareSemver(a, b)
  if (semver !== null) return semver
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
  const baseline = from === undefined || from === '' ? '' : (versionOf(from) || from)
  return releases.filter(note => {
    const version = versionOf(note.tag) || versionOf(note.title)
    if (version === '') return false
    if (compareVersions(version, target) > 0) return false
    if (baseline !== '' && compareVersions(version, baseline) <= 0) return false
    return true
  })
}

/** 从已剥离井号/下划线的标题文本解析严格行首 SemVer 版本标题；非版本标题返回 null。 */
function parseVersionHeading(rawHeading: string): { tag: string; title: string } | null {
  const cleaned = rawHeading.trim().replace(/^<a\b[^>]*>\s*<\/a>\s*/i, '')
  const bracket = BRACKET_VERSION_RE.exec(cleaned)
  if (bracket?.[1] !== undefined) {
    const tag = bracket[1]
    const rest = (bracket[2] ?? '').trim()
    return { tag, title: rest !== '' ? `${tag} ${rest}` : tag }
  }
  const bare = BARE_VERSION_RE.exec(cleaned)
  if (bare?.[1] !== undefined) {
    const tag = bare[1]
    const rest = (bare[2] ?? '').trim()
    return { tag, title: rest !== '' ? `${tag} ${rest}` : tag }
  }
  return null
}

/** 判断候选行是否可以作为 Setext 标题的文本行（排除空行、列表、引用、ATX 标题与代码围栏）。 */
function isSetextCandidate(trimmed: string): boolean {
  if (trimmed === '') return false
  if (/^(#{1,6}\s|[-*+>]\s|`{3,}|~{3,})/.test(trimmed)) return false
  return true
}

/** 把当前收集中的版本段收口成 ReleaseNote。 */
function finalizeSection(section: ActiveSection): ReleaseNote {
  const body = section.lines.join('\n').trim()
  return {
    tag: section.tag,
    title: section.title,
    body: truncateBody(body),
  }
}

/**
 * 逐行状态机解析 Markdown CHANGELOG（Keep a Changelog / Changesets / Conventional / Release Please / DSH / Setext）。
 * - 跳过围栏代码块（``` / ~~~）防止假标题误匹配（按 CommonMark 规范，反引号围栏 info-string 不得含反引号）；
 * - 严格锚定行首 SemVer 版本标题，排除非版本子标题；
 * - 遇 Unreleased 或同级/更高级非版本标题终止上一版本段；
 * - 剥离文末 `[1.2.3]: https://...` 引用链接定义，正文超 1000 字截断加 `…`。
 */
export function parseMarkdownChangelog(md: string): ReleaseNote[] {
  const lines = md.split(/\r?\n/)
  const notes: ReleaseNote[] = []
  let current: ActiveSection | null = null
  let fenceChar: '`' | '~' | null = null
  let fenceLen = 0

  const flush = (): void => {
    if (current !== null) {
      notes.push(finalizeSection(current))
      current = null
    }
  }

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? ''

    // 围栏代码块状态切换与保护
    if (fenceChar !== null) {
      if (current !== null) current.lines.push(line)
      const closeRe = new RegExp(`^\\s*${fenceChar}{${String(fenceLen)},}\\s*$`)
      if (closeRe.test(line)) {
        fenceChar = null
        fenceLen = 0
      }
      continue
    }

    const fenceOpen = FENCE_OPEN_RE.exec(line)
    if (fenceOpen?.[1] !== undefined) {
      const char = fenceOpen[1][0] as '`' | '~'
      const info = fenceOpen[2] ?? ''
      if (!(char === '`' && info.includes('`'))) {
        fenceChar = char
        fenceLen = fenceOpen[1].length
        if (current !== null) current.lines.push(line)
        continue
      }
    }

    // 剥离引用链接定义（如 `[1.2.3]: https://...`）
    if (REF_LINK_DEF_RE.test(line)) continue

    // 识别 ATX 或 Setext 标题
    let headingLevel = 0
    let headingText = ''
    let consumedNext = false

    const atx = ATX_HEADING_RE.exec(line)
    if (atx?.[1] !== undefined && atx[2] !== undefined) {
      headingLevel = atx[1].length
      headingText = atx[2].trim()
    } else if (i + 1 < lines.length && isSetextCandidate(line.trim())) {
      const underline = SETEXT_UNDERLINE_RE.exec(lines[i + 1] ?? '')
      if (underline?.[1] !== undefined) {
        headingLevel = underline[1].startsWith('=') ? 1 : 2
        headingText = line.trim()
        consumedNext = true
      }
    }

    if (headingLevel > 0) {
      const versionHeading = parseVersionHeading(headingText)
      if (versionHeading !== null) {
        flush()
        current = {
          tag: versionHeading.tag,
          title: versionHeading.title,
          level: headingLevel,
          lines: [],
        }
        if (consumedNext) i += 1
        continue
      }

      // 非版本标题：遇 Unreleased 或同级/更高级标题时终止上一版本段
      const isUnreleased = UNRELEASED_RE.test(headingText)
      if (current !== null && (isUnreleased || headingLevel <= current.level)) {
        flush()
        if (consumedNext) i += 1
        continue
      }

      // 子级非版本标题（如 ### Added / ### Fix bug in v1.2.3）保留在当前版本正文中
      if (current !== null) {
        current.lines.push(line)
        if (consumedNext) {
          i += 1
          current.lines.push(lines[i] ?? '')
        }
      } else if (consumedNext) {
        i += 1
      }
      continue
    }

    if (current !== null) {
      current.lines.push(line)
    }
  }

  flush()
  return notes
}

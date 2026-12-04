/**
 * 本机健康体检共享契约与 SemVer 范围满足度纯函数（shared 层，零外部依赖）。
 *
 * 前后端、领域层与健康修复控制器共用此契约，识别三类本机异常：
 * - missing-bundle：启用清单丢失
 * - broken-package：包目录残缺
 * - version-mismatch：已装版本与清单不一致
 */
import { compareSemver } from './policy.ts'

/** 本机健康体检异常类型。 */
export type HealthIssueKind = 'missing-bundle' | 'broken-package' | 'version-mismatch'

/** 单条本机健康异常。 */
export interface HealthIssue {
  kind: HealthIssueKind
  name: string
  /** profile package.json 中声明的版本或范围（如 `^1.2.0`）。 */
  declared?: string
  /** node_modules 中实际读取到的版本号；包目录残缺时为 null。 */
  installed?: string | null
  /** 面向用户的中文异常描述。 */
  message: string
  /** 是否支持通过一键修复自动处理。 */
  fixable: boolean
  /** 一键修复将采取的动作说明。 */
  fixHint: string
}

/** 一次本机健康体检的完整报告。 */
export interface HealthReport {
  /** 体检完成时间（ISO 字符串）。 */
  checkedAt: string
  /** 是否健康（无异常且无读取错误）。 */
  ok: boolean
  /** 扫描的插件总数。 */
  scannedCount: number
  /** 发现的异常明细。 */
  issues: HealthIssue[]
  /** 无法读取 profile 时的错误信息。 */
  error?: string
}

/** 单项修复执行结果。 */
export interface HealthRepairItemResult {
  name: string
  kind: HealthIssueKind
  ok: boolean
  message: string
}

/** 一键修复的完整返回结果。 */
export interface HealthRepairResult {
  ok: boolean
  repaired: number
  failed: number
  message: string
  items: HealthRepairItemResult[]
  report: HealthReport
  /** 命中并发互斥锁被拦截时为 true。 */
  busy?: boolean
}

/** 异常类型的中文标签。 */
export function healthIssueLabel(kind: HealthIssueKind): string {
  if (kind === 'missing-bundle') return '启用清单丢失'
  if (kind === 'broken-package') return '包目录残缺'
  return '已装版本与清单不一致'
}

interface ParsedVersion {
  major: number
  minor: number
  patch: number
  hasPrerelease: boolean
}

const STRICT_SEMVER_RE = /^[vV]?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/
const PARTIAL_SEMVER_RE = /^[vV]?(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/
const NON_SEMVER_PREFIXES = ['workspace:', 'file:', 'link:', 'portal:', 'patch:', 'git+', 'github:', 'http://', 'https://', 'npm:']

function parseStrict(raw: string): ParsedVersion | null {
  const m = STRICT_SEMVER_RE.exec(raw.trim())
  if (m === null) return null
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    hasPrerelease: m[4] !== undefined && m[4] !== '',
  }
}

function parsePartial(raw: string): { major: number; minor: number | null; patch: number | null; full: string; hasPrerelease: boolean } | null {
  const m = PARTIAL_SEMVER_RE.exec(raw.trim())
  if (m === null) return null
  const major = Number(m[1])
  const minor = m[2] !== undefined ? Number(m[2]) : null
  const patch = m[3] !== undefined ? Number(m[3]) : null
  const pre = m[4] !== undefined && m[4] !== '' ? `-${m[4]}` : ''
  return {
    major,
    minor,
    patch,
    full: `${major}.${minor ?? 0}.${patch ?? 0}${pre}`,
    hasPrerelease: pre !== '',
  }
}

function satisfiesSingleComparator(installed: string, inst: ParsedVersion, token: string): boolean {
  const comp = token.trim()
  if (comp === '' || comp === '*' || comp === 'x' || comp === 'X' || comp === 'latest') return true

  if (comp.startsWith('^')) {
    const base = parsePartial(comp.slice(1))
    if (base === null) return false
    const cmpLower = compareSemver(installed, base.full)
    if (cmpLower === null || cmpLower < 0) return false
    if (inst.hasPrerelease && !(base.hasPrerelease && inst.major === base.major && inst.minor === (base.minor ?? 0) && inst.patch === (base.patch ?? 0))) {
      return false
    }
    let upper: string
    if (base.major > 0) {
      upper = `${base.major + 1}.0.0`
    } else if (base.minor !== null && base.minor > 0) {
      upper = `0.${base.minor + 1}.0`
    } else if (base.minor === null) {
      upper = '1.0.0'
    } else if (base.patch !== null) {
      upper = `0.0.${base.patch + 1}`
    } else {
      upper = '0.1.0'
    }
    const cmpUpper = compareSemver(installed, upper)
    return cmpUpper !== null && cmpUpper < 0
  }

  if (comp.startsWith('~')) {
    const base = parsePartial(comp.slice(1))
    if (base === null) return false
    const cmpLower = compareSemver(installed, base.full)
    if (cmpLower === null || cmpLower < 0) return false
    if (inst.hasPrerelease && !(base.hasPrerelease && inst.major === base.major && inst.minor === (base.minor ?? 0) && inst.patch === (base.patch ?? 0))) {
      return false
    }
    const upper = base.minor === null ? `${base.major + 1}.0.0` : `${base.major}.${base.minor + 1}.0`
    const cmpUpper = compareSemver(installed, upper)
    return cmpUpper !== null && cmpUpper < 0
  }

  const opMatch = /^(>=|<=|>|<|=)\s*(.+)$/.exec(comp)
  if (opMatch !== null) {
    const op = opMatch[1]
    const base = parsePartial(opMatch[2] ?? '')
    if (base === null) return false
    const cmp = compareSemver(installed, base.full)
    if (cmp === null) return false
    if (op === '>=') return cmp >= 0
    if (op === '<=') return cmp <= 0
    if (op === '>') return cmp > 0
    if (op === '<') return cmp < 0
    return cmp === 0
  }

  const exact = parsePartial(comp)
  if (exact === null) return false
  if (exact.minor === null) return inst.major === exact.major && !inst.hasPrerelease
  if (exact.patch === null) return inst.major === exact.major && inst.minor === exact.minor && !inst.hasPrerelease
  const cmp = compareSemver(installed, exact.full)
  return cmp === 0
}

/**
 * 判定已装版本是否满足 profile package.json 中声明的版本或 SemVer 范围。
 *
 * 支持精确版本、`^`、`~`、比较符（`>=`/`>`/`<=`/`<`/`=`）、空格交集与 `||` 并集；
 * 对 `workspace:` / `file:` / `link:` / `git+` / `*` 等非固定 SemVer 声明保守放行，避免误报。
 */
export function satisfiesDeclaredRange(
  installed: string | null | undefined,
  declared: string | null | undefined,
): boolean {
  if (typeof installed !== 'string' || typeof declared !== 'string') return false
  const normInstalled = installed.trim()
  const normDeclared = declared.trim()
  if (normInstalled === '' || normDeclared === '') return false

  if (normDeclared === '*' || normDeclared === 'latest' || normDeclared === 'x' || normDeclared === 'X') {
    return true
  }
  const lowerDeclared = normDeclared.toLowerCase()
  if (NON_SEMVER_PREFIXES.some((prefix) => lowerDeclared.startsWith(prefix))) {
    return true
  }

  const inst = parseStrict(normInstalled)
  if (inst === null) {
    return normInstalled === normDeclared.replace(/^[vV]/, '')
  }

  const clauses = normDeclared.split('||').map((part) => part.trim()).filter((part) => part !== '')
  if (clauses.length === 0) return false

  return clauses.some((clause) => {
    const tokens = clause.split(/\s+/).filter((t) => t !== '')
    if (tokens.length === 0) return false
    return tokens.every((token) => satisfiesSingleComparator(normInstalled, inst, token))
  })
}

/**
 * 从清单声明中提取可用于 pnpm 修复安装的精确版本号；非固定 SemVer 声明返回 null。
 */
export function extractRepairVersion(declared: string | null | undefined): string | null {
  if (typeof declared !== 'string') return null
  const firstClause = declared.split('||')[0]?.trim() ?? ''
  if (firstClause === '') return null
  const lower = firstClause.toLowerCase()
  if (NON_SEMVER_PREFIXES.some((prefix) => lower.startsWith(prefix))) return null
  const stripped = firstClause.replace(/^[\^~=<>]+\s*/, '').trim()
  const parsed = parseStrict(stripped)
  if (parsed === null) return null
  return stripped.replace(/^[vV]/, '')
}

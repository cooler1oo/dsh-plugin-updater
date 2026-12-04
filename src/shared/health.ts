/**
 * 本机健康体检共享契约与 SemVer 范围满足度纯函数（shared 层，零外部依赖）。
 *
 * 前后端、领域层与健康修复控制器共用此契约，识别三类本机异常：
 * - missing-bundle：启用清单丢失
 * - broken-package：包目录残缺
 * - version-mismatch：已装版本与清单不一致
 */
import { compareSemver } from './policy.ts'
import type { HealthIssue, HealthIssueKind, HealthReport } from './types.ts'

export type { HealthIssue, HealthIssueKind, HealthReport }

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

interface ParsedPartial {
  major: number | null
  minor: number | null
  patch: number | null
  full: string
  hasPrerelease: boolean
}

interface PrimitiveComparator {
  op: '>=' | '<=' | '>' | '<' | '='
  target: string
  /** 仅原始声明带预发布标签时记录其 [major, minor, patch] 元组，用于同元组预发布隔离。 */
  prereleaseTuple?: readonly [number, number, number]
}

const STRICT_SEMVER_RE = /^[vV]?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/
const PARTIAL_SEMVER_RE = /^[vV]?(\d+|x|X|\*)(?:\.(\d+|x|X|\*))?(?:\.(\d+|x|X|\*))?(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/
const REPAIR_VERSION_RE = /^(?:\^|~|>=|<=|=)?\s*([vV]?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)$/
const NON_SEMVER_PREFIXES = ['workspace:', 'file:', 'link:', 'portal:', 'patch:', 'git+', 'github:', 'http://', 'https://', 'npm:']

function isWildcardSegment(segment: string | undefined): boolean {
  return segment === undefined || segment === 'x' || segment === 'X' || segment === '*'
}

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

function parsePartial(raw: string): ParsedPartial | null {
  const m = PARTIAL_SEMVER_RE.exec(raw.trim())
  if (m === null) return null
  const major = isWildcardSegment(m[1]) ? null : Number(m[1])
  const minor = major === null || isWildcardSegment(m[2]) ? null : Number(m[2])
  const patch = minor === null || isWildcardSegment(m[3]) ? null : Number(m[3])
  const pre = patch !== null && m[4] !== undefined && m[4] !== '' ? `-${m[4]}` : ''
  return {
    major,
    minor,
    patch,
    full: `${major ?? 0}.${minor ?? 0}.${patch ?? 0}${pre}`,
    hasPrerelease: pre !== '',
  }
}

function tupleOf(base: ParsedPartial): readonly [number, number, number] | undefined {
  if (!base.hasPrerelease || base.major === null) return undefined
  return [base.major, base.minor ?? 0, base.patch ?? 0]
}

/** 将单个 SemVer 令牌展开为基本比较符列表；无法解析时返回 null。 */
function expandToken(token: string): PrimitiveComparator[] | null {
  const comp = token.trim()
  if (comp === '' || comp === '*' || comp === 'x' || comp === 'X' || comp === 'latest') {
    return [{ op: '>=', target: '0.0.0' }]
  }

  if (comp.startsWith('^')) {
    const base = parsePartial(comp.slice(1))
    if (base === null) return null
    if (base.major === null) return [{ op: '>=', target: '0.0.0' }]
    const prereleaseTuple = tupleOf(base)
    const lower: PrimitiveComparator = { op: '>=', target: base.full, ...(prereleaseTuple ? { prereleaseTuple } : {}) }
    let upper: string
    if (base.major > 0) {
      upper = `${base.major + 1}.0.0-0`
    } else if (base.minor !== null && base.minor > 0) {
      upper = `0.${base.minor + 1}.0-0`
    } else if (base.minor === null) {
      upper = '1.0.0-0'
    } else if (base.patch !== null) {
      upper = `0.0.${base.patch + 1}-0`
    } else {
      upper = '0.1.0-0'
    }
    return [lower, { op: '<', target: upper }]
  }

  if (comp.startsWith('~')) {
    const base = parsePartial(comp.slice(1))
    if (base === null) return null
    if (base.major === null) return [{ op: '>=', target: '0.0.0' }]
    const prereleaseTuple = tupleOf(base)
    const lower: PrimitiveComparator = { op: '>=', target: base.full, ...(prereleaseTuple ? { prereleaseTuple } : {}) }
    const upper = base.minor === null
      ? `${base.major + 1}.0.0-0`
      : `${base.major}.${base.minor + 1}.0-0`
    return [lower, { op: '<', target: upper }]
  }

  const opMatch = /^(>=|<=|>|<|=)?(.+)$/.exec(comp)
  if (opMatch === null) return null
  const op = (opMatch[1] ?? '=') as '>=' | '<=' | '>' | '<' | '='
  const base = parsePartial(opMatch[2] ?? '')
  if (base === null) return null
  if (base.major === null) {
    if (op === '>' || op === '<') return [{ op: '<', target: '0.0.0-0' }]
    return [{ op: '>=', target: '0.0.0' }]
  }
  if (op === '=') {
    if (base.minor === null) return [{ op: '>=', target: `${base.major}.0.0` }, { op: '<', target: `${base.major + 1}.0.0-0` }]
    if (base.patch === null) return [{ op: '>=', target: `${base.major}.${base.minor}.0` }, { op: '<', target: `${base.major}.${base.minor + 1}.0-0` }]
    const prereleaseTuple = tupleOf(base)
    return [{ op: '=', target: base.full, ...(prereleaseTuple ? { prereleaseTuple } : {}) }]
  }
  if (op === '<=') {
    if (base.minor === null) return [{ op: '<', target: `${base.major + 1}.0.0-0` }]
    if (base.patch === null) return [{ op: '<', target: `${base.major}.${base.minor + 1}.0-0` }]
    const prereleaseTuple = tupleOf(base)
    return [{ op: '<=', target: base.full, ...(prereleaseTuple ? { prereleaseTuple } : {}) }]
  }
  if (op === '>') {
    if (base.minor === null) return [{ op: '>=', target: `${base.major + 1}.0.0` }]
    if (base.patch === null) return [{ op: '>=', target: `${base.major}.${base.minor + 1}.0` }]
    const prereleaseTuple = tupleOf(base)
    return [{ op: '>', target: base.full, ...(prereleaseTuple ? { prereleaseTuple } : {}) }]
  }
  if (op === '<') {
    if (base.minor === null) return [{ op: '<', target: `${base.major}.0.0-0` }]
    if (base.patch === null) return [{ op: '<', target: `${base.major}.${base.minor}.0-0` }]
    const prereleaseTuple = tupleOf(base)
    return [{ op: '<', target: base.full, ...(prereleaseTuple ? { prereleaseTuple } : {}) }]
  }
  // op === '>='
  const prereleaseTuple = tupleOf(base)
  return [{ op: '>=', target: base.full, ...(prereleaseTuple ? { prereleaseTuple } : {}) }]
}

function testPrimitive(installed: string, comp: PrimitiveComparator): boolean {
  const cmp = compareSemver(installed, comp.target)
  if (cmp === null) return false
  if (comp.op === '>=') return cmp >= 0
  if (comp.op === '<=') return cmp <= 0
  if (comp.op === '>') return cmp > 0
  if (comp.op === '<') return cmp < 0
  return cmp === 0
}

/**
 * 判定已装版本是否满足 profile package.json 中声明的版本或 SemVer 范围。
 *
 * 支持精确版本、`^`、`~`、比较符（`>=`/`>`/`<=`/`<`/`=` 及操作符空格）、`x`/`*` 通配段、
 * 部分版本上下界、比较符预发布隔离、空格交集与 `||` 并集；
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
    const normalizedClause = clause.replace(/(>=|<=|>|<|=|\^|~)\s+/g, '$1')
    const tokens = normalizedClause.split(/\s+/).filter((t) => t !== '')
    if (tokens.length === 0) return false

    const primitives: PrimitiveComparator[] = []
    for (const token of tokens) {
      const expanded = expandToken(token)
      if (expanded === null) return false
      primitives.push(...expanded)
    }

    if (!primitives.every((comp) => testPrimitive(normInstalled, comp))) return false

    // SemVer 预发布隔离：若已装版本含预发布标签，同一子句中必须存在同 [major, minor, patch] 元组的预发布比较符。
    if (inst.hasPrerelease) {
      const allowed = primitives.some(
        (comp) =>
          comp.prereleaseTuple !== undefined &&
          comp.prereleaseTuple[0] === inst.major &&
          comp.prereleaseTuple[1] === inst.minor &&
          comp.prereleaseTuple[2] === inst.patch,
      )
      if (!allowed) return false
    }
    return true
  })
}

/**
 * 从清单声明中提取可用于 pnpm 修复安装的精确版本号；
 * 禁止 `<` / `>` 提取违背范围的版本，非固定 SemVer 或无法满足原声明时返回 null。
 */
export function extractRepairVersion(declared: string | null | undefined): string | null {
  if (typeof declared !== 'string') return null
  const firstClause = declared.split('||')[0]?.trim() ?? ''
  if (firstClause === '') return null
  const lower = firstClause.toLowerCase()
  if (NON_SEMVER_PREFIXES.some((prefix) => lower.startsWith(prefix))) return null

  const match = REPAIR_VERSION_RE.exec(firstClause)
  if (match === null) return null
  const candidate = (match[1] ?? '').replace(/^[vV]/, '')
  if (parseStrict(candidate) === null) return null
  return satisfiesDeclaredRange(candidate, declared) ? candidate : null
}

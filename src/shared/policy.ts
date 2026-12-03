/**
 * 插件更新策略与大版本护栏的共享契约与纯辅助函数（shared 层，零外部依赖）。
 *
 * 前后端、领域层与调度层共用这一份策略定义、主版本判定与概览拆分统计规则。
 */
import type { UpdateItem } from './types.ts'

/** 单个插件的更新策略。 */
export interface PluginPolicy {
  /** 仅手动更新：后台自动巡查与手动「全部更新」均跳过，单条手动更新仍可执行。 */
  manualOnly?: boolean
  /** 跳过指定版本号：仅跳过该版本，出现更高版本或手动安装后自动失效。 */
  skipVersion?: string
  /** 已放行的跨大版本目标主版本号（正整数，安装成功或已升级至该主版本后自动清理）。 */
  approvedMajorVersion?: number
  /** 已忽略低稳定性建议的异常时间戳（合法 ISO 8601 字符串；后续再出现更新的异常时重新提示）。 */
  stabilityDismissedAt?: string
}

/** 全部带有持久化策略字段的插件映射（按插件名索引；无任何策略字段不保留空项）。 */
export type PluginPolicies = Record<string, PluginPolicy>

/** 更新单插件策略的补丁载荷。 */
export interface PolicyPatch {
  manualOnly?: boolean
  /** 传 null 或空串表示清除跳过版本；传非空字符串表示跳过该版本。 */
  skipVersion?: string | null
  /** 传正整数表示放行该目标主版本；传 null 表示清除已放行主版本。 */
  approvedMajorVersion?: number | null
  /** 传合法 ISO 时间戳表示忽略至该异常时间；传 null 或空串表示清除忽略记录。 */
  stabilityDismissedAt?: string | null
  /** 传 true 表示恢复默认（清除该插件全部策略）。 */
  reset?: boolean
}

/** 概览页待更新项拆分统计投影。 */
export interface UpdateSummary {
  /** 待更新项总数（恒等于 autoEligible + majorPending + restricted）。 */
  total: number
  /** 可由自动巡查或「全部更新」直接处理的项数。 */
  autoEligible: number
  /** 未受策略限制、但被大版本护栏拦截待手动确认的项数。 */
  majorPending: number
  /** 命中 manualOnly 或 skipVersion === target 的受限策略项数。 */
  restricted: number
}

interface ParsedSemver {
  major: number
  minor: number
  patch: number
  prerelease: string[]
}

const SEMVER_RE = /^[vV]?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/

/** 归一化版本号字符串：去首尾空白并剥离前导 v/V（如 'v1.2.0' → '1.2.0'）。 */
export function normalizeVersionString(raw: string | null | undefined): string {
  if (typeof raw !== 'string') return ''
  return raw.trim().replace(/^[vV]+/, '')
}

function parseSemver(raw: string): ParsedSemver | null {
  const match = SEMVER_RE.exec(raw.trim())
  if (match === null) return null
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] !== undefined && match[4] !== '' ? match[4].split('.') : [],
  }
}

function compareIdentifier(a: string, b: string): number {
  const aNum = /^\d+$/.test(a)
  const bNum = /^\d+$/.test(b)
  if (aNum && bNum) return Math.sign(Number(a) - Number(b))
  if (aNum) return -1
  if (bNum) return 1
  return a < b ? -1 : a > b ? 1 : 0
}

/**
 * 比较两个 semver 版本号；任一无法解析时返回 null。
 * 返回 -1（a < b）、0（相等）、1（a > b）。
 */
export function compareSemver(a: string, b: string): number | null {
  const pa = parseSemver(a)
  const pb = parseSemver(b)
  if (pa === null || pb === null) return null

  if (pa.major !== pb.major) return Math.sign(pa.major - pb.major)
  if (pa.minor !== pb.minor) return Math.sign(pa.minor - pb.minor)
  if (pa.patch !== pb.patch) return Math.sign(pa.patch - pb.patch)

  const aPre = pa.prerelease
  const bPre = pb.prerelease
  if (aPre.length === 0 && bPre.length === 0) return 0
  if (aPre.length === 0) return 1
  if (bPre.length === 0) return -1

  const len = Math.min(aPre.length, bPre.length)
  for (let i = 0; i < len; i += 1) {
    const cmp = compareIdentifier(aPre[i] ?? '', bPre[i] ?? '')
    if (cmp !== 0) return cmp
  }
  return Math.sign(aPre.length - bPre.length)
}

/** 判定候选版本是否严格高于基线版本；无法解析时保守返回 false。 */
export function isVersionNewer(candidate: string, baseline: string): boolean {
  const cmp = compareSemver(candidate, baseline)
  return cmp !== null && cmp > 0
}

/** 提取 semver 主版本号（第一位数字）；非法或空格式返回 null。 */
export function majorVersionOf(version: string | null | undefined): number | null {
  if (typeof version !== 'string') return null
  return parseSemver(version)?.major ?? null
}

/**
 * 判定 from -> to 是否为跨主版本升级。
 * 仅当两者均可解析且目标主版本号严格大于当前主版本号时返回 true；非法/空格式不误拦。
 */
export function isMajorUpgrade(
  from: string | null | undefined,
  to: string | null | undefined,
): boolean {
  const fromMajor = majorVersionOf(from)
  const toMajor = majorVersionOf(to)
  return fromMajor !== null && toMajor !== null && toMajor > fromMajor
}

function isValidApprovedMajor(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0
}

const ISO_TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/

/** 校验是否为合法可解析的 ISO 8601 时间戳字符串。 */
export function isValidIsoTimestamp(value: unknown): value is string {
  if (typeof value !== 'string') return false
  const trimmed = value.trim()
  return ISO_TIMESTAMP_RE.test(trimmed) && Number.isFinite(Date.parse(trimmed))
}

/** 归一化单条插件策略；若无任何有效持久化字段则返回 null（便于自动清理空项）。 */
export function normalizePolicy(raw: unknown): PluginPolicy | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null
  const obj = raw as Record<string, unknown>
  const out: PluginPolicy = {}
  if (obj.manualOnly === true) out.manualOnly = true
  if (typeof obj.skipVersion === 'string') {
    const normalized = normalizeVersionString(obj.skipVersion)
    if (normalized !== '') out.skipVersion = normalized
  }
  if (isValidApprovedMajor(obj.approvedMajorVersion)) {
    out.approvedMajorVersion = obj.approvedMajorVersion
  }
  if (isValidIsoTimestamp(obj.stabilityDismissedAt)) {
    out.stabilityDismissedAt = obj.stabilityDismissedAt.trim()
  }
  return hasAnyPolicy(out) ? out : null
}

/** 归一化整张策略映射；忽略非对象输入、空插件名与空策略项。 */
export function normalizePolicies(raw: unknown): PluginPolicies {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const out: PluginPolicies = {}
  for (const [rawName, value] of Object.entries(raw as Record<string, unknown>)) {
    const name = rawName.trim()
    if (name === '') continue
    const normalized = normalizePolicy(value)
    if (normalized !== null) out[name] = normalized
  }
  return out
}

/** 在当前策略上应用补丁并返回归一化结果；全部解除或 reset 时返回 null。 */
export function applyPolicyPatch(current: PluginPolicy | undefined, patch: PolicyPatch): PluginPolicy | null {
  if (patch.reset === true) return null
  const next: Record<string, unknown> = {
    ...(current?.manualOnly === true ? { manualOnly: true } : {}),
    ...(current?.skipVersion !== undefined ? { skipVersion: current.skipVersion } : {}),
    ...(current?.approvedMajorVersion !== undefined ? { approvedMajorVersion: current.approvedMajorVersion } : {}),
    ...(current?.stabilityDismissedAt !== undefined ? { stabilityDismissedAt: current.stabilityDismissedAt } : {}),
  }
  if (typeof patch.manualOnly === 'boolean') {
    if (patch.manualOnly) next.manualOnly = true
    else delete next.manualOnly
  }
  if (patch.skipVersion !== undefined) {
    const normalized = normalizeVersionString(patch.skipVersion)
    if (normalized === '') {
      delete next.skipVersion
    } else {
      next.skipVersion = normalized
    }
  }
  if (patch.approvedMajorVersion !== undefined) {
    if (patch.approvedMajorVersion === null || !isValidApprovedMajor(patch.approvedMajorVersion)) {
      delete next.approvedMajorVersion
    } else {
      next.approvedMajorVersion = patch.approvedMajorVersion
    }
  }
  if (patch.stabilityDismissedAt !== undefined) {
    if (patch.stabilityDismissedAt === null || patch.stabilityDismissedAt.trim() === '') {
      delete next.stabilityDismissedAt
    } else if (isValidIsoTimestamp(patch.stabilityDismissedAt)) {
      next.stabilityDismissedAt = patch.stabilityDismissedAt.trim()
    }
  }
  return normalizePolicy(next)
}

/** 判定一条策略是否包含用户受限策略（manualOnly 或 skipVersion，供设置页受限列表展示）。 */
export function hasRestrictedPolicy(policy: PluginPolicy | undefined): boolean {
  return policy !== undefined && (policy.manualOnly === true || normalizeVersionString(policy.skipVersion) !== '')
}

/** 判定一条策略是否包含任意持久化字段（含 approvedMajorVersion 与 stabilityDismissedAt，决定是否保留在 policies.json 中）。 */
export function hasAnyPolicy(policy: PluginPolicy | undefined): boolean {
  if (policy === undefined) return false
  return (
    hasRestrictedPolicy(policy)
    || isValidApprovedMajor(policy.approvedMajorVersion)
    || isValidIsoTimestamp(policy.stabilityDismissedAt)
  )
}

/** 判定插件在批量/自动更新时是否被用户策略拦截（命中 manualOnly 或 skipVersion === target）。 */
export function isPolicyBlocked(policy: PluginPolicy | undefined, target: string | null | undefined): boolean {
  if (policy === undefined) return false
  if (policy.manualOnly === true) return true
  const skip = normalizeVersionString(policy.skipVersion)
  const normTarget = normalizeVersionString(target)
  if (skip !== '' && normTarget !== '') {
    return skip === normTarget
  }
  return false
}

/** 判定某更新项是否被大版本护栏拦截（跨主版本升级且目标主版本尚未放行）。 */
export function isMajorGuardBlocked(
  item: Pick<UpdateItem, 'installed' | 'target'>,
  policy: PluginPolicy | undefined,
): boolean {
  if (!isMajorUpgrade(item.installed, item.target)) return false
  const targetMajor = majorVersionOf(item.target)
  return targetMajor !== null && policy?.approvedMajorVersion !== targetMajor
}

/** 判定新检测到的目标版本是否高于已跳过的 skipVersion（应自动失效）。 */
export function shouldClearSkipOnTarget(policy: PluginPolicy | undefined, target: string | null | undefined): boolean {
  const skip = normalizeVersionString(policy?.skipVersion)
  const normTarget = normalizeVersionString(target)
  if (skip === '' || normTarget === '') return false
  return isVersionNewer(normTarget, skip)
}

/** 判定已成功安装的版本是否已覆盖 skipVersion（相等或更高时自动清除）。 */
export function shouldClearSkipOnInstalled(policy: PluginPolicy | undefined, installedVersion: string | null | undefined): boolean {
  const skip = normalizeVersionString(policy?.skipVersion)
  const installed = normalizeVersionString(installedVersion)
  if (skip === '' || installed === '') return false
  return installed === skip || isVersionNewer(installed, skip)
}

/** 判定已装版本是否已达到或超过已放行的主版本（达到后自动清理 approvedMajorVersion）。 */
export function shouldClearApprovedMajor(
  policy: PluginPolicy | undefined,
  installedVersion: string | null | undefined,
): boolean {
  if (!isValidApprovedMajor(policy?.approvedMajorVersion)) return false
  const installedMajor = majorVersionOf(installedVersion)
  return installedMajor !== null && installedMajor >= policy.approvedMajorVersion
}

/**
 * 概览页拆分统计纯函数：
 * 1. 优先将命中 manualOnly 或 skipVersion === target 的项计入 restricted；
 * 2. 其余未受策略限制但被大版本护栏拦截的项计入 majorPending；
 * 3. 其余计入 autoEligible；三者之和恒等于 total。
 */
export function summarizeUpdates(
  items: ReadonlyArray<Pick<UpdateItem, 'name' | 'installed' | 'target'>>,
  policies: PluginPolicies = {},
): UpdateSummary {
  let autoEligible = 0
  let majorPending = 0
  let restricted = 0
  for (const item of items) {
    const policy = policies[item.name]
    if (isPolicyBlocked(policy, item.target)) {
      restricted += 1
    } else if (isMajorGuardBlocked(item, policy)) {
      majorPending += 1
    } else {
      autoEligible += 1
    }
  }
  return {
    total: items.length,
    autoEligible,
    majorPending,
    restricted,
  }
}

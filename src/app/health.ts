/**
 * 本机健康体检与受控一键修复控制器（app 层）。
 *
 * - 只读扫描：常规 /status 走短 TTL 缓存（默认 15s）避免高频轮询反复扫盘，
 *   显式体检入口可传 force: true 强刷；
 * - 受控修复：内存级并发互斥锁防重入，支持补回启用清单与 pnpm 重装修复，
 *   修复结束后立即失效缓存并重扫返回最新体检报告。
 */
import type { HealthRepairItemResult, HealthRepairResult, HealthReport } from '../shared/health.ts'
import { extractRepairVersion } from '../shared/health.ts'
import { diagnoseProfileHealth } from '../domain/health.ts'
import { logInfo } from '../infra/log.ts'

/** 状态轮询复用的默认体检缓存 TTL（毫秒）。 */
export const HEALTH_CACHE_TTL_MS = 15_000

/** 撞锁时返回给并发修复请求的友好提示。 */
export const BUSY_REPAIR_MESSAGE = '正在执行健康修复，请稍候'

/** 健康体检与修复所需的 profile 窄端口。 */
export interface HealthProfilePort {
  readDependencies(): Record<string, string> | null
  readBundles(): string[] | null
  readInstalledVersion(name: string): string | null
  restoreBundles(expected: string[], skip?: string): boolean
}

/** 健康修复所需的 pnpm 窄端口。 */
export interface HealthPnpmPort {
  install(name: string, target: string): Promise<{ ok: boolean; detail: string }>
  reinstall?(name: string, target: string): Promise<{ ok: boolean; detail: string }>
}

/** 健康控制器依赖。 */
export interface HealthControllerDeps {
  profile: HealthProfilePort
  pnpm: HealthPnpmPort
  ttlMs?: number
  now?: () => number
  log?: (message: string) => void
}

/** 健康控制器对外窄接口。 */
export interface HealthController {
  /** 只读扫描本机插件健康状态；force=false 时复用短 TTL 缓存。 */
  scan(options?: { force?: boolean }): HealthReport
  /** 主动失效缓存（如插件更新、回退或修复后调用）。 */
  invalidate(): void
  /** 带并发互斥锁的一键修复，修复后自动失效缓存并返回最新体检报告。 */
  repair(): Promise<HealthRepairResult>
}

/** 构造本机健康体检与一键修复控制器。 */
export function createHealthController(deps: HealthControllerDeps): HealthController {
  const { profile, pnpm } = deps
  const ttlMs = deps.ttlMs ?? HEALTH_CACHE_TTL_MS
  const now = deps.now ?? Date.now
  const log = deps.log ?? logInfo

  let cached: { report: HealthReport; at: number } | null = null
  let repairing = false

  const scan = (options?: { force?: boolean }): HealthReport => {
    const currentMs = now()
    if (options?.force !== true && cached !== null && currentMs - cached.at < ttlMs) {
      return cached.report
    }

    const dependencies = profile.readDependencies()
    const bundles = profile.readBundles()
    const installedVersions: Record<string, string | null> = {}

    if (dependencies !== null && bundles !== null) {
      const names = new Set([...Object.keys(dependencies), ...bundles])
      for (const name of names) {
        installedVersions[name] = profile.readInstalledVersion(name)
      }
    }

    const report = diagnoseProfileHealth({
      dependencies,
      bundles,
      installedVersions,
      checkedAt: new Date(currentMs).toISOString(),
    })
    cached = { report, at: currentMs }
    return report
  }

  const invalidate = (): void => {
    cached = null
  }

  const repair = async (): Promise<HealthRepairResult> => {
    if (repairing) {
      return {
        ok: false,
        busy: true,
        repaired: 0,
        failed: 0,
        message: BUSY_REPAIR_MESSAGE,
        items: [],
        report: scan(),
      }
    }

    repairing = true
    try {
      const before = scan({ force: true })
      if (before.error !== undefined) {
        return {
          ok: false,
          repaired: 0,
          failed: 0,
          message: before.error,
          items: [],
          report: before,
        }
      }
      if (before.issues.length === 0) {
        return {
          ok: true,
          repaired: 0,
          failed: 0,
          message: '本机插件健康状态正常，无需修复',
          items: [],
          report: before,
        }
      }

      const items: HealthRepairItemResult[] = []
      const missingBundles: string[] = []

      for (const issue of before.issues) {
        if (issue.kind === 'missing-bundle') {
          missingBundles.push(issue.name)
          continue
        }

        const target = extractRepairVersion(issue.declared)
        if (target === null) {
          items.push({
            name: issue.name,
            kind: issue.kind,
            ok: false,
            message: `${issue.name} 缺少可安装的具体版本号，请手动处理`,
          })
          continue
        }

        const runner = issue.kind === 'broken-package' && pnpm.reinstall !== undefined
          ? pnpm.reinstall
          : pnpm.install
        const res = await runner(issue.name, target)
        items.push({
          name: issue.name,
          kind: issue.kind,
          ok: res.ok,
          message: res.ok ? `已重新安装 ${issue.name}@${target}` : `重装 ${issue.name}@${target} 失败：${res.detail}`,
        })
      }

      if (missingBundles.length > 0) {
        const currentBundles = profile.readBundles() ?? []
        const expected = [...currentBundles]
        for (const name of missingBundles) {
          if (!expected.includes(name)) expected.push(name)
        }
        const restored = profile.restoreBundles(expected)
        for (const name of missingBundles) {
          items.push({
            name,
            kind: 'missing-bundle',
            ok: restored,
            message: restored ? `已将 ${name} 补回启用清单` : `补回 ${name} 到启用清单失败`,
          })
        }
      }

      invalidate()
      const after = scan({ force: true })
      const repaired = items.filter((item) => item.ok).length
      const failed = items.filter((item) => !item.ok).length
      const ok = failed === 0 && after.ok
      const message = ok
        ? `已完成本机健康修复（共修复 ${repaired} 项）`
        : `已修复 ${repaired} 项，仍有 ${Math.max(failed, after.issues.length)} 项异常需要关注`

      log(`本机健康修复完成：修复 ${repaired} 项，失败 ${failed} 项，剩余异常 ${after.issues.length} 项`)
      return { ok, repaired, failed, message, items, report: after }
    } finally {
      repairing = false
    }
  }

  return { scan, invalidate, repair }
}

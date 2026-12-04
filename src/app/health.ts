/**
 * 本机健康体检与受控一键修复控制器（app 层）。
 *
 * - 只读扫描：常规 /status 走短 TTL 缓存（默认 15s）并将排序后的待重启排除名单纳入缓存键，
 *   避免新建待重启待办后 15s 内返回陈旧的 missing-bundle；显式体检入口可传 force: true 强刷；
 * - 受控修复：支持注入跨控制器共享写锁（未注入时回退本地锁），对更新台自身纵深防御跳过重装，
 *   重装失败或本机不可读版本时严禁写回启用清单，finally 路径确保任意写盘/异常后缓存立即失效。
 */
import type { HealthRepairItemResult, HealthRepairResult, HealthReport } from '../shared/health.ts'
import { extractRepairVersion } from '../shared/health.ts'
import { diagnoseProfileHealth, SELF_PACKAGE_NAME } from '../domain/health.ts'
import { logInfo } from '../infra/log.ts'
import { createWriteLock, type WriteLock } from './write-lock.ts'

/** 状态轮询复用的默认体检缓存 TTL（毫秒）。 */
export const HEALTH_CACHE_TTL_MS = 15_000

/** 撞锁时返回给并发修复请求的友好提示。 */
export const BUSY_REPAIR_MESSAGE = '正在执行更新、回退或健康修复，请稍候'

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
  /** 读取当前正等待重启解锁的插件名列表（支持异步读取 restartStore）。 */
  pendingRestartNames?: () => Promise<readonly string[]> | readonly string[]
  /** 更新台自身包名（默认 dsh-plugin-updater）。 */
  selfPackageName?: string
  /** 可选跨控制器共享写锁；未注入时回退本地锁以兼容既有单测。 */
  writeLock?: WriteLock
  ttlMs?: number
  now?: () => number
  log?: (message: string) => void
}

/** 健康控制器对外窄接口。 */
export interface HealthController {
  /** 只读扫描本机插件健康状态；force=false 时复用短 TTL 缓存（含待重启排除名单缓存键）。 */
  scan(options?: { force?: boolean }): Promise<HealthReport>
  /** 主动失效缓存（如插件更新、回退、跨重启收尾或修复后调用）。 */
  invalidate(): void
  /** 带互斥锁的一键修复，修复结束或异常后在 finally 失效缓存并返回最新体检报告。 */
  repair(): Promise<HealthRepairResult>
}

function normalizeNames(raw: readonly string[]): string[] {
  return Array.from(
    new Set(raw.filter((name): name is string => typeof name === 'string' && name.trim() !== '').map((name) => name.trim())),
  ).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
}

/** 构造本机健康体检与一键修复控制器。 */
export function createHealthController(deps: HealthControllerDeps): HealthController {
  const { profile, pnpm } = deps
  const ttlMs = deps.ttlMs ?? HEALTH_CACHE_TTL_MS
  const now = deps.now ?? Date.now
  const log = deps.log ?? logInfo
  const selfPackageName = (deps.selfPackageName ?? SELF_PACKAGE_NAME).trim()
  const lock = deps.writeLock ?? createWriteLock()

  let cached: { report: HealthReport; at: number; key: string } | null = null

  const loadPendingRestartNames = async (): Promise<string[]> => {
    if (deps.pendingRestartNames === undefined) return []
    return normalizeNames(await deps.pendingRestartNames())
  }

  const scan = async (options?: { force?: boolean }): Promise<HealthReport> => {
    const pendingNames = await loadPendingRestartNames()
    const cacheKey = pendingNames.join('\0')
    const currentMs = now()
    if (options?.force !== true && cached !== null && cached.key === cacheKey && currentMs - cached.at < ttlMs) {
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
      pendingRestartNames: pendingNames,
      selfPackageName,
      checkedAt: new Date(currentMs).toISOString(),
    })
    cached = { report, at: currentMs, key: cacheKey }
    return report
  }

  const invalidate = (): void => {
    cached = null
  }

  const repair = async (): Promise<HealthRepairResult> => {
    const release = lock.tryAcquire()
    if (release === null) {
      return {
        ok: false,
        busy: true,
        repaired: 0,
        failed: 0,
        message: BUSY_REPAIR_MESSAGE,
        items: [],
        report: await scan(),
      }
    }

    let touched = false
    try {
      const before = await scan({ force: true })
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

      touched = true
      const pendingSet = new Set(await loadPendingRestartNames())
      const items: HealthRepairItemResult[] = []
      const missingBundles: string[] = []
      const brokenBundleFollowups: string[] = []
      const failedInstallNames = new Set<string>()
      let directInstalledCount = 0

      for (const issue of before.issues) {
        if (issue.kind === 'missing-bundle') {
          if (!missingBundles.includes(issue.name)) missingBundles.push(issue.name)
          continue
        }

        // 纵深防御：绝不对更新台自身执行 pnpm 清理/重装，避免运行中自毁。
        if (selfPackageName !== '' && issue.name === selfPackageName) {
          failedInstallNames.add(issue.name)
          items.push({
            name: issue.name,
            kind: issue.kind,
            ok: false,
            message: `${issue.name} 为更新台自身，跳过自动重装，请退出 DSH 后手动修复`,
          })
          continue
        }

        const target = extractRepairVersion(issue.declared)
        if (target === null) {
          failedInstallNames.add(issue.name)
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
        const installedAfter = res.ok ? profile.readInstalledVersion(issue.name) : null
        const verified = res.ok && installedAfter !== null && installedAfter.trim() !== ''

        if (!verified) {
          failedInstallNames.add(issue.name)
          items.push({
            name: issue.name,
            kind: issue.kind,
            ok: false,
            message: res.ok
              ? `重装 ${issue.name}@${target} 后仍无法读取本机版本，未写回启用清单`
              : `重装 ${issue.name}@${target} 失败：${res.detail}`,
          })
          continue
        }

        directInstalledCount += 1
        items.push({
          name: issue.name,
          kind: issue.kind,
          ok: true,
          message: `已重新安装 ${issue.name}@${target}，重启 DSH 后生效`,
        })

        // 残缺包原本未双报 missing-bundle；重装成功且本机可读版本后，如未在启用清单且非待重启项则顺手补回。
        if (issue.kind === 'broken-package' && !pendingSet.has(issue.name) && !brokenBundleFollowups.includes(issue.name)) {
          brokenBundleFollowups.push(issue.name)
        }
      }

      const bundleCandidates = [...missingBundles]
      for (const name of brokenBundleFollowups) {
        if (!bundleCandidates.includes(name)) bundleCandidates.push(name)
      }

      if (bundleCandidates.length > 0) {
        const currentBundles = profile.readBundles() ?? []
        const toRestore: string[] = []

        for (const name of bundleCandidates) {
          const isExplicitMissing = missingBundles.includes(name)
          const version = profile.readInstalledVersion(name)
          if (failedInstallNames.has(name) || pendingSet.has(name) || version === null || version.trim() === '') {
            if (isExplicitMissing) {
              items.push({
                name,
                kind: 'missing-bundle',
                ok: false,
                message: `${name} 本机包不可用或正在等待重启，未写回启用清单`,
              })
            }
            continue
          }
          if (currentBundles.includes(name)) {
            if (isExplicitMissing) {
              items.push({
                name,
                kind: 'missing-bundle',
                ok: true,
                message: `${name} 已在启用清单中`,
              })
            }
            continue
          }
          toRestore.push(name)
        }

        if (toRestore.length > 0) {
          const expected = [...currentBundles, ...toRestore]
          const restored = profile.restoreBundles(expected)
          const afterBundles = profile.readBundles() ?? []
          for (const name of toRestore) {
            const ok = restored || afterBundles.includes(name)
            if (missingBundles.includes(name) || !ok) {
              items.push({
                name,
                kind: 'missing-bundle',
                ok,
                message: ok ? `已将 ${name} 补回启用清单` : `补回 ${name} 到启用清单失败`,
              })
            }
          }
        }
      }

      invalidate()
      const after = await scan({ force: true })
      // 末尾已强制重扫并写入最新体检报告，清除待失效标记供紧邻状态查询直接复用；
      // 仅在修复写入后发生异常提前退出时，由 finally 兜底失效缓存。
      touched = false
      const repaired = items.filter((item) => item.ok).length
      const failed = items.filter((item) => !item.ok).length
      const ok = failed === 0 && after.ok
      const restartSuffix = directInstalledCount > 0 ? '，重装的插件需重启 DSH 后生效' : ''
      const message = ok
        ? `已完成本机健康修复（共修复 ${repaired} 项）${restartSuffix}`
        : `已修复 ${repaired} 项，仍有 ${Math.max(failed, after.issues.length)} 项异常需要关注${restartSuffix}`

      log(`本机健康修复完成：修复 ${repaired} 项，失败 ${failed} 项，剩余异常 ${after.issues.length} 项`)
      return { ok, repaired, failed, message, items, report: after }
    } finally {
      if (touched) invalidate()
      release()
    }
  }

  return { scan, invalidate, repair }
}

/**
 * 本机健康体检纯领域诊断模块（domain 层，零 I/O）。
 *
 * 输入 profile 依赖表、启用清单、本机 node_modules 实际版本映射与待重启排除名单，
 * 输出结构化三类异常（启用清单丢失、包目录残缺、已装版本与清单不一致）与修复建议。
 */
import type { HealthIssue, HealthReport } from '../shared/health.ts'
import { extractRepairVersion, satisfiesDeclaredRange } from '../shared/health.ts'

/** 更新台自身包名：命中包目录残缺或版本不一致时禁止自动清理/重装，防止运行中自毁。 */
export const SELF_PACKAGE_NAME = 'dsh-plugin-updater'

/** 纯只读健康体检输入快照。 */
export interface HealthScanInput {
  /** profile package.json 的 dependencies 映射；无法读取时为 null。 */
  dependencies: Record<string, string> | null
  /** dsh.profile.bundles 启用清单；无法读取时为 null。 */
  bundles: readonly string[] | null
  /** 各包在 node_modules/<name>/package.json 中的实际版本号；缺失或损坏时为 null/undefined。 */
  installedVersions: Record<string, string | null | undefined>
  /** 正等待重启解锁的插件名列表（处于停用态属于正常状态，不报 missing-bundle）。 */
  pendingRestartNames?: readonly string[]
  /** 更新台自身包名；缺省为 dsh-plugin-updater。 */
  selfPackageName?: string
  /** 扫描时间戳（ISO 字符串）；缺省取当前时间。 */
  checkedAt?: string
}

/**
 * 执行纯只读本机健康诊断，不产生任何磁盘或网络 I/O。
 */
export function diagnoseProfileHealth(input: HealthScanInput): HealthReport {
  const checkedAt = input.checkedAt ?? new Date().toISOString()

  if (input.dependencies === null || input.bundles === null) {
    return {
      checkedAt,
      ok: false,
      scannedCount: 0,
      issues: [],
      error: '无法读取本机 profile 配置（package.json 依赖表或 bundles 清单不可用）',
    }
  }

  const selfName = (input.selfPackageName ?? SELF_PACKAGE_NAME).trim()
  const bundleSet = new Set(input.bundles.filter((name) => typeof name === 'string' && name.trim() !== ''))
  const pendingRestartSet = new Set(
    (input.pendingRestartNames ?? [])
      .filter((name): name is string => typeof name === 'string' && name.trim() !== '')
      .map((name) => name.trim()),
  )
  const depEntries = Object.entries(input.dependencies).filter(
    ([name, spec]) => name.trim() !== '' && typeof spec === 'string' && spec.trim() !== '',
  )
  const depMap = new Map<string, string>(depEntries)

  const allNames = Array.from(new Set([...depMap.keys(), ...bundleSet])).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
  const issues: HealthIssue[] = []

  for (const name of allNames) {
    const declared = depMap.get(name)
    const rawInstalled = input.installedVersions[name]
    const installed = typeof rawInstalled === 'string' && rawInstalled.trim() !== '' ? rawInstalled.trim() : null
    const isSelf = selfName !== '' && name === selfName

    if (installed === null) {
      const target = extractRepairVersion(declared)
      const fixable = !isSelf && target !== null
      issues.push({
        kind: 'broken-package',
        name,
        ...(declared !== undefined ? { declared } : {}),
        installed: null,
        message: declared !== undefined
          ? `包目录残缺或缺少 package.json（清单声明 ${declared}）`
          : '包目录残缺或缺少 package.json，且依赖清单中未记录版本',
        fixable,
        fixHint: isSelf
          ? '更新台自身不支持一键清理/重装，请退出 DSH 后手动修复'
          : target !== null
            ? `清理残留目录并重新安装 ${name}@${target}`
            : '缺少可安装版本号，需手动重装',
      })
    } else if (declared !== undefined && !satisfiesDeclaredRange(installed, declared)) {
      const target = extractRepairVersion(declared)
      const fixable = !isSelf && target !== null
      issues.push({
        kind: 'version-mismatch',
        name,
        declared,
        installed,
        message: `已装版本 ${installed} 不满足清单声明 ${declared}`,
        fixable,
        fixHint: isSelf
          ? '更新台自身不支持一键重装，请退出 DSH 后手动修复'
          : target !== null
            ? `按清单重新安装 ${name}@${target}`
            : '清单版本格式特殊，需手动核对',
      })
    }

    // 残缺包（installed === null）不双报 missing-bundle；待重启解锁插件不报 missing-bundle。
    if (declared !== undefined && installed !== null && !bundleSet.has(name) && !pendingRestartSet.has(name)) {
      issues.push({
        kind: 'missing-bundle',
        name,
        declared,
        installed,
        message: '已安装但从启用清单（dsh.profile.bundles）丢失',
        fixable: true,
        fixHint: `将 ${name} 补回启用清单`,
      })
    }
  }

  return {
    checkedAt,
    ok: issues.length === 0,
    scannedCount: allNames.length,
    issues,
  }
}

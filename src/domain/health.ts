/**
 * 本机健康体检纯领域诊断模块（domain 层，零 I/O）。
 *
 * 输入 profile 依赖表、启用清单与本机 node_modules 实际版本映射，
 * 输出结构化三类异常（启用清单丢失、包目录残缺、已装版本与清单不一致）与修复建议。
 */
import type { HealthIssue, HealthReport } from '../shared/health.ts'
import { extractRepairVersion, satisfiesDeclaredRange } from '../shared/health.ts'

/** 纯只读健康体检输入快照。 */
export interface HealthScanInput {
  /** profile package.json 的 dependencies 映射；无法读取时为 null。 */
  dependencies: Record<string, string> | null
  /** dsh.profile.bundles 启用清单；无法读取时为 null。 */
  bundles: readonly string[] | null
  /** 各包在 node_modules/<name>/package.json 中的实际版本号；缺失或损坏时为 null/undefined。 */
  installedVersions: Record<string, string | null | undefined>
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

  const bundleSet = new Set(input.bundles.filter((name) => typeof name === 'string' && name.trim() !== ''))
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

    if (installed === null) {
      const target = extractRepairVersion(declared)
      issues.push({
        kind: 'broken-package',
        name,
        ...(declared !== undefined ? { declared } : {}),
        installed: null,
        message: declared !== undefined
          ? `包目录残缺或缺少 package.json（清单声明 ${declared}）`
          : '包目录残缺或缺少 package.json，且依赖清单中未记录版本',
        fixable: target !== null,
        fixHint: target !== null ? `清理残留目录并重新安装 ${name}@${target}` : '缺少可安装版本号，需手动重装',
      })
    } else if (declared !== undefined && !satisfiesDeclaredRange(installed, declared)) {
      const target = extractRepairVersion(declared)
      issues.push({
        kind: 'version-mismatch',
        name,
        declared,
        installed,
        message: `已装版本 ${installed} 不满足清单声明 ${declared}`,
        fixable: target !== null,
        fixHint: target !== null ? `按清单重新安装 ${name}@${target}` : '清单版本格式特殊，需手动核对',
      })
    }

    if (declared !== undefined && !bundleSet.has(name)) {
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

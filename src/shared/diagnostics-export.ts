/**
 * 脱敏综合诊断包 Markdown 构建纯模块（shared 层，零外部依赖）。
 *
 * 复用 `history-export.ts` 的格式化/转义/脱敏辅助函数与 `stability.ts` 的稳定性画像统计。
 */
import type { PluginPolicies, PluginPolicy } from './policy.ts'
import type { HistoryEntry, UpdaterConfig } from './types.ts'
import {
  detailTextOf,
  escapeCell,
  formatIsoLocal,
  formatLocalDateTime,
  redactSensitivePaths,
  resultLabel,
  triggerLabel,
} from './history-export.ts'
import {
  computePluginStability,
  STABILITY_WINDOW_DAYS,
  type PluginStability,
} from './stability.ts'

const MAX_DIAGNOSTICS_HISTORY = 50
const MAX_DIAGNOSTICS_LOGS = 200

/** 综合诊断包输入载荷。 */
export interface DiagnosticsBundleInput {
  config: UpdaterConfig | null
  policies: PluginPolicies
  history: readonly HistoryEntry[]
  stability?: readonly PluginStability[]
  logs: readonly string[]
  exportedAt?: Date
}

function parseTimestampMs(iso: string | undefined): number {
  if (typeof iso !== 'string' || iso.trim() === '') return 0
  const ms = Date.parse(iso)
  return Number.isFinite(ms) ? ms : 0
}

function describePolicyRules(policy: PluginPolicy): string {
  const parts: string[] = []
  if (policy.manualOnly === true) parts.push('仅手动更新')
  if (policy.skipVersion !== undefined && policy.skipVersion !== '') parts.push(`跳过版本 ${policy.skipVersion}`)
  if (policy.approvedMajorVersion !== undefined) parts.push(`已放行主版本 v${policy.approvedMajorVersion}`)
  if (policy.stabilityDismissedAt !== undefined && policy.stabilityDismissedAt !== '') {
    parts.push(`已忽略稳定性建议（截至 ${formatIsoLocal(policy.stabilityDismissedAt)}）`)
  }
  return parts.length === 0 ? '默认' : parts.join('；')
}

/**
 * 构建脱敏后的综合诊断包 Markdown。
 *
 * 包含导出时间、全局配置摘要、插件更新策略清单、插件稳定性画像（近 30 天）、
 * 最近更新记录摘要与最近运行日志，全文经 `redactSensitivePaths` 脱敏。
 */
export function buildDiagnosticsMarkdown(input: DiagnosticsBundleInput): string {
  const exportedAt = input.exportedAt ?? new Date()
  const stability = input.stability ?? computePluginStability(input.history, input.policies, exportedAt)
  const lines: string[] = [
    '# DSH 插件更新台综合诊断包',
    '',
    `- 导出时间：${formatLocalDateTime(exportedAt)}`,
    '',
    '## 全局配置摘要',
    '',
  ]

  if (input.config === null) {
    lines.push('未加载配置。', '')
  } else {
    const cfg = input.config
    lines.push(
      `- 自动更新：${cfg.autoUpdate ? '开启' : '关闭'}`,
      `- 优先直装（跳过市场）：${cfg.preferDirect ? '开启' : '关闭'}`,
      `- 检测间隔：${cfg.checkIntervalSeconds} 秒`,
      `- 活动时段：${cfg.activeWindow}`,
      `- 允许自动重启：${cfg.allowRestart ? '开启' : '关闭'}`,
      `- 仅空闲时重启：${cfg.restartWhenIdleOnly ? '开启' : '关闭'}`,
      `- 重启时隐藏窗口：${cfg.hideWindowOnRestart ? '开启' : '关闭'}`,
      `- 失败自动回退：${cfg.autoRollback ? '开启' : '关闭'}`,
      `- 提醒模式：${cfg.notifyMode}`,
      `- 更新记录保留期：${cfg.historyRetentionDays} 天`,
      '',
    )
  }

  lines.push('## 插件更新策略清单', '')
  const policyEntries = Object.entries(input.policies).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  if (policyEntries.length === 0) {
    lines.push('暂无自定义插件更新策略。', '')
  } else {
    lines.push('| 插件 | 策略详情 |', '| --- | --- |')
    for (const [name, policy] of policyEntries) {
      lines.push(`| ${escapeCell(name)} | ${escapeCell(describePolicyRules(policy))} |`)
    }
    lines.push('')
  }

  lines.push(`## 插件稳定性画像（近 ${STABILITY_WINDOW_DAYS} 天）`, '')
  if (stability.length === 0) {
    lines.push(`近 ${STABILITY_WINDOW_DAYS} 天内暂无有效更新统计。`, '')
  } else {
    lines.push(
      '| 插件 | 有效更新 | 成功 | 失败 | 回退 | 成功率 | 状态 | 最近异常时间 |',
      '| --- | ---: | ---: | ---: | ---: | ---: | --- | --- |',
    )
    for (const item of stability) {
      const rateText = item.successRate === null ? '—' : `${item.successRate}%`
      const statusText = item.isLowStability ? '稳定性偏低' : '正常'
      const incidentText = item.lastIncidentAt === null ? '—' : formatIsoLocal(item.lastIncidentAt)
      lines.push(
        `| ${escapeCell(item.name)} | ${item.effectiveUpdates} | ${item.succeededCount} | ${item.failedCount} | ${item.rollbackCount} | ${rateText} | ${statusText} | ${escapeCell(incidentText)} |`,
      )
    }
    lines.push('')
  }

  lines.push('## 最近更新记录摘要', '')
  if (input.history.length === 0) {
    lines.push('暂无更新记录。', '')
  } else {
    const sorted = [...input.history].sort((a, b) => parseTimestampMs(b.finishedAt) - parseTimestampMs(a.finishedAt))
    let succeeded = 0
    let failed = 0
    let deferred = 0
    let skipped = 0
    for (const entry of sorted) {
      if (entry.result === 'succeeded') succeeded += 1
      else if (entry.result === 'failed') failed += 1
      else if (entry.result === 'deferred') deferred += 1
      else skipped += 1
    }
    const recent = sorted.slice(0, MAX_DIAGNOSTICS_HISTORY)
    lines.push(
      `- 总计 ${sorted.length} 条（成功 ${succeeded} · 失败 ${failed} · 排队 ${deferred} · 无需更新 ${skipped}），以下展示最近 ${recent.length} 条：`,
      '',
      '| 时间 | 插件 | 版本变更 | 结果 | 触发方式 | 备注 / 失败原因 |',
      '| --- | --- | --- | --- | --- | --- |',
    )
    for (const entry of recent) {
      const from = entry.from === '' ? '?' : entry.from
      const to = entry.to === '' ? '—' : entry.to
      lines.push(
        `| ${escapeCell(formatIsoLocal(entry.finishedAt))} | ${escapeCell(entry.name)} | ${escapeCell(`${from} → ${to}`)} | ${resultLabel(entry.result)} | ${triggerLabel(entry.trigger)} | ${detailTextOf(entry)} |`,
      )
    }
    lines.push('')
  }

  lines.push('## 最近运行日志', '')
  if (input.logs.length === 0) {
    lines.push('暂无运行日志。', '')
  } else {
    const recentLogs = input.logs.slice(-MAX_DIAGNOSTICS_LOGS)
    lines.push('```text', ...recentLogs, '```', '')
  }

  return redactSensitivePaths(lines.join('\n'))
}

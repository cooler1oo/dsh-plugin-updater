/**
 * 设置页（基础 6 项 + 高级 4 项 + 插件更新策略集中管理）。
 */
import { useEffect, useState } from 'react'
import type { PluginPolicies, PolicyPatch } from '../shared/policy.ts'
import { hasRestrictedPolicy, normalizeVersionString } from '../shared/policy.ts'
import type { UpdaterConfig } from '../shared/types.ts'
import { policyBusyKey } from './format.ts'
import { NumberField, SelectField, TextField, Toggle } from './form-controls.tsx'

/** 设置标签页。 */
export function SettingsTab({ config, policies, busy, onChange, onUpdatePolicy }: {
  config: UpdaterConfig
  policies: PluginPolicies
  busy: string | null
  onChange: (patch: Partial<UpdaterConfig>) => Promise<UpdaterConfig | null>
  onUpdatePolicy: (name: string, patch: PolicyPatch) => Promise<void>
}): JSX.Element {
  const restricted = Object.entries(policies)
    .filter(([, policy]) => hasRestrictedPolicy(policy))
    .sort(([a], [b]) => a.localeCompare(b))

  return (
    <div>
      <div className="upd-sec">基础设置</div>
      <Toggle label="自动更新" hint="开启后检测到新版本会自行安装" value={config.autoUpdate}
        onChange={(v) => { void onChange({ autoUpdate: v }) }} />
      <Toggle label="优先直装" hint="只覆盖目标插件自己的文件，不动其它插件（运行中更不容易失败）" value={config.preferDirect}
        onChange={(v) => { void onChange({ preferDirect: v }) }} />
      <NumberField label="检查间隔" hint="两次检查之间等待的秒数（10–86400 秒，失焦或回车生效）" value={config.checkIntervalSeconds}
        onChange={async (v) => (await onChange({ checkIntervalSeconds: v }))?.checkIntervalSeconds ?? null} />
      <TextField label="活动时段" hint="该时段外不检查也不更新（格式 HH:MM-HH:MM，失焦或回车生效）" value={config.activeWindow}
        onChange={async (v) => (await onChange({ activeWindow: v }))?.activeWindow ?? null} />
      <RetentionField value={config.historyRetentionDays}
        onChange={(v) => { void onChange({ historyRetentionDays: v }) }} />
      <SelectField label="通知方式" hint="横幅展示操作结果；静默模式仅保留错误提示"
        value={config.notifyMode}
        options={[{ value: 'banner', label: '横幅提醒' }, { value: 'silent', label: '静默' }]}
        onChange={(v) => { void onChange({ notifyMode: v as UpdaterConfig['notifyMode'] }) }} />

      <div className="upd-sec">高级设置</div>
      <Toggle label="允许自动重启 DSH" hint="部分插件被占用时只有重启才能替换" value={config.allowRestart}
        onChange={(v) => { void onChange({ allowRestart: v }) }} />
      <Toggle label="仅在无活跃会话时重启" hint="检测到有对话正在进行时跳过" value={config.restartWhenIdleOnly}
        onChange={(v) => { void onChange({ restartWhenIdleOnly: v }) }} />
      <Toggle label="重启时隐藏窗口" hint="尽量减少前台闪动" value={config.hideWindowOnRestart}
        onChange={(v) => { void onChange({ hideWindowOnRestart: v }) }} />
      <Toggle label="异常时自动回退" hint="新版本无法加载时自动退回上一版本" value={config.autoRollback}
        onChange={(v) => { void onChange({ autoRollback: v }) }} />

      <div className="upd-sec">插件更新策略（{restricted.length}）</div>
      {restricted.length === 0 ? (
        <div className="upd-muted">当前没有受限插件，全部插件均按默认规则更新</div>
      ) : (
        restricted.map(([pluginName, policy]) => {
          const policyBusy = busy === policyBusyKey(pluginName)
          const skipVersion = normalizeVersionString(policy.skipVersion)
          return (
            <div key={pluginName} className="upd-row">
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', minWidth: 0 }}>
                <span className="upd-name">{pluginName}</span>
                {policy.manualOnly === true ? <span className="upd-badge warn">仅手动</span> : null}
                {skipVersion !== '' ? (
                  <span className="upd-badge idle">已跳过 v{skipVersion}</span>
                ) : null}
              </div>
              <button
                className="upd-btn"
                disabled={policyBusy}
                onClick={() => { void onUpdatePolicy(pluginName, { reset: true }) }}
              >
                {policyBusy ? '处理中…' : '恢复自动更新'}
              </button>
            </div>
          )
        })
      )}
    </div>
  )
}

/** 历史保留期：14 / 30 / 自定义（7–365 整数）。 */
function RetentionField({ value, onChange }: {
  value: number; onChange: (v: number) => void
}): JSX.Element {
  const [mode, setMode] = useState(value === 14 || value === 30 ? String(value) : 'custom')
  const [draft, setDraft] = useState(String(value))
  const [touched, setTouched] = useState(false)
  const parsed = Number(draft)
  const valid = Number.isInteger(parsed) && parsed >= 7 && parsed <= 365

  useEffect(() => {
    setMode(value === 14 || value === 30 ? String(value) : 'custom')
    setDraft(String(value))
  }, [value])

  const select = (next: string): void => {
    setMode(next)
    if (next === 'custom') { setDraft(String(value)); setTouched(false); return }
    onChange(Number(next))
  }

  return (
    <div className="upd-cfg">
      <div>
        <div>历史保留期</div>
        <div className="upd-cfg-hint">超过这些天的更新记录会被删除，不保留备份</div>
      </div>
      <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
        <select className="upd-input" style={{ width: 90 }} value={mode} onChange={e => { select(e.target.value) }}>
          <option value="14">14 天</option>
          <option value="30">30 天</option>
          <option value="custom">自定义</option>
        </select>
        {mode === 'custom' ? (
          <>
            <input className="upd-input" style={{ width: 70 }} value={draft} placeholder="7–365"
              onChange={e => { setDraft(e.target.value); setTouched(true) }} />
            <button className="upd-btn" disabled={!valid} onClick={() => { onChange(parsed); setTouched(false) }}>应用</button>
            {touched && !valid ? <span className="upd-err">请填 7–365 的整数</span> : null}
          </>
        ) : null}
      </div>
    </div>
  )
}

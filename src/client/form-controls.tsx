/**
 * 通用表单控件：开关、下拉选择，以及带非法输入自动回弹的数字框与文本框。
 */
import { useEffect, useState } from 'react'

/** 开关。 */
export function Toggle({ label, hint, value, onChange }: {
  label: string; hint: string; value: boolean; onChange: (v: boolean) => void
}): JSX.Element {
  return (
    <div className="upd-cfg">
      <div><div>{label}</div><div className="upd-cfg-hint">{hint}</div></div>
      <div className={'upd-sw' + (value ? ' on' : '')} onClick={() => { onChange(!value) }} />
    </div>
  )
}

/** 数字输入：本地草稿态，失焦或按回车时提交，非法或被夹取后立即回弹到当前有效值。 */
export function NumberField({ label, hint, value, onChange }: {
  label: string; hint: string; value: number; onChange: (v: number) => Promise<number | null>
}): JSX.Element {
  const [draft, setDraft] = useState(String(value))
  useEffect(() => { setDraft(String(value)) }, [value])

  const commit = async (): Promise<void> => {
    const trimmed = draft.trim()
    const parsed = Number(trimmed)
    if (trimmed === '' || !Number.isFinite(parsed)) {
      setDraft(String(value))
      return
    }
    if (parsed === value) {
      setDraft(String(value))
      return
    }
    const effective = await onChange(parsed)
    const next = effective ?? value
    if (String(next) !== draft) {
      setDraft(String(next))
    }
  }

  return (
    <div className="upd-cfg">
      <div><div>{label}</div><div className="upd-cfg-hint">{hint}</div></div>
      <input className="upd-input" style={{ width: 88 }} type="number" value={draft}
        onChange={e => { setDraft(e.target.value) }}
        onBlur={() => { void commit() }}
        onKeyDown={e => { if (e.key === 'Enter') { e.currentTarget.blur() } }} />
    </div>
  )
}

/** 文本输入：本地草稿态，失焦或按回车时提交；非法输入失焦后回弹到当前有效值。 */
export function TextField({ label, hint, value, onChange }: {
  label: string; hint: string; value: string; onChange: (v: string) => Promise<string | null>
}): JSX.Element {
  const [draft, setDraft] = useState(value)
  useEffect(() => { setDraft(value) }, [value])

  const commit = async (): Promise<void> => {
    if (draft === value) return
    const effective = await onChange(draft)
    const next = effective ?? value
    if (next !== draft) {
      setDraft(next)
    }
  }

  return (
    <div className="upd-cfg">
      <div><div>{label}</div><div className="upd-cfg-hint">{hint}</div></div>
      <input className="upd-input" style={{ width: 160 }} type="text" value={draft}
        onChange={e => { setDraft(e.target.value) }}
        onBlur={() => { void commit() }}
        onKeyDown={e => { if (e.key === 'Enter') { e.currentTarget.blur() } }} />
    </div>
  )
}

/** 下拉选择。 */
export function SelectField({ label, hint, value, options, onChange }: {
  label: string; hint: string; value: string
  options: Array<{ value: string; label: string }>; onChange: (v: string) => void
}): JSX.Element {
  return (
    <div className="upd-cfg">
      <div><div>{label}</div><div className="upd-cfg-hint">{hint}</div></div>
      <select className="upd-input" style={{ width: 160 }} value={value} onChange={e => { onChange(e.target.value) }}>
        {options.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
      </select>
    </div>
  )
}

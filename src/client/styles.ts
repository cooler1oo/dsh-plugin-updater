/** 插件更新台的样式注入；只需一次。 */
const STYLE_ID = 'dsh-plugin-updater-styles'

const CSS = `
.upd-root { padding: 16px; font-size: 13px; color: var(--text-primary, #e6e6e6); }
.upd-card { display: flex; align-items: center; gap: 12px; padding: 14px 16px; border-radius: 10px;
  background: var(--surface-secondary, #1f2126); border: 1px solid var(--border-default, #33363d); }
.upd-count { font-size: 26px; font-weight: 600; line-height: 1; }
.upd-title { font-size: 13px; opacity: .85; }
.upd-sub { font-size: 12px; opacity: .6; margin-top: 4px; }
.upd-list { margin-top: 14px; display: flex; flex-direction: column; gap: 8px; }
.upd-row { display: flex; justify-content: space-between; gap: 10px; padding: 10px 12px; border-radius: 8px;
  background: var(--surface-tertiary, #26282e); }
.upd-name { font-weight: 500; }
.upd-ver { font-size: 12px; opacity: .7; }
.upd-badge { font-size: 11px; padding: 1px 6px; border-radius: 999px; background: var(--accent-soft, #2b3b55);
  color: var(--accent-text, #8ab4f8); }
.upd-muted { opacity: .6; }
.upd-error { color: var(--danger-text, #f28b82); }
`

/** 把样式表插入文档；重复调用无副作用。 */
export function adoptStyles(): void {
  if (typeof document === 'undefined') return
  if (document.getElementById(STYLE_ID) !== null) return
  const el = document.createElement('style')
  el.id = STYLE_ID
  el.textContent = CSS
  document.head.append(el)
}

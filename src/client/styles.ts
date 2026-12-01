/** 插件更新台的样式；深蓝底 + 红粉强调，只注入一次。 */
const STYLE_ID = 'dsh-plugin-updater-styles'

const CSS = `
.upd-root { padding:14px; font-size:13px; color:#e8eef8; }
.upd-head { display:flex; align-items:center; justify-content:space-between; gap:10px; margin-bottom:14px; }
.upd-title { font-size:15px; font-weight:600; }
.upd-card { border-radius:11px; padding:16px 18px; margin-bottom:14px;
  background:linear-gradient(160deg,#0d1c30,#0a1526); border:1px solid #1b3050;
  transition:box-shadow .25s,border-color .25s,transform .25s; }
.upd-card:hover { border-color:#2b4a72; box-shadow:0 0 0 1px rgba(255,61,110,.28),0 8px 26px rgba(0,0,0,.45); transform:translateY(-1px); }
.upd-num { font-size:32px; font-weight:700; line-height:1;
  background:linear-gradient(180deg,#fff,#ff7a9c); -webkit-background-clip:text; background-clip:text; -webkit-text-fill-color:transparent; }
.upd-label { color:#5d7396; font-size:12px; }
.upd-row { display:flex; align-items:center; justify-content:space-between; gap:12px;
  padding:11px 13px; border-radius:9px; background:#102036; border:1px solid transparent;
  transition:background .2s,border-color .2s,transform .2s; }
.upd-row + .upd-row { margin-top:7px; }
.upd-row:hover { background:#16294a; border-color:#24405f; transform:translateX(2px); }
.upd-name { font-weight:600; font-size:13px; }
.upd-ver { color:#94a7c4; font-size:11.5px; margin-top:2px; }
.upd-ver b { color:#ff7a9c; }
.upd-badge { font-size:10.5px; padding:2px 8px; border-radius:999px; white-space:nowrap;
  background:rgba(91,155,240,.13); color:#5b9bf0; border:1px solid rgba(91,155,240,.22); }
.upd-badge.warn { background:rgba(251,191,36,.13); color:#fbbf24; border-color:rgba(251,191,36,.25); }
.upd-badge.ok { background:rgba(52,211,153,.13); color:#34d399; border-color:rgba(52,211,153,.25); }
.upd-badge.err { background:rgba(255,61,110,.14); color:#ff7a9c; border-color:rgba(255,61,110,.3); }
.upd-badge.idle { background:rgba(148,167,196,.1); color:#94a7c4; border-color:rgba(148,167,196,.22); }
.upd-logs { margin:0; padding:11px 13px; border-radius:9px; background:#0a1526; border:1px solid #1b3050;
  color:#94a7c4; font-size:11px; line-height:1.65; max-height:360px; overflow:auto; white-space:pre-wrap; word-break:break-all; }
.upd-btn { padding:5px 12px; border-radius:7px; border:1px solid #24405f; background:#102036;
  color:#e8eef8; cursor:pointer; font-size:12px; transition:all .18s; }
.upd-btn:hover { background:#16294a; border-color:#ff3d6e; }
.upd-btn.primary { background:linear-gradient(135deg,#ff3d6e,#d92a55); border-color:transparent; color:#fff; font-weight:600; }
.upd-btn.primary:hover { filter:brightness(1.1); }
.upd-btn:disabled { opacity:.45; cursor:default; }
.upd-sec { font-size:10.5px; letter-spacing:.1em; color:#5d7396; margin:18px 0 8px; }
.upd-muted { color:#5d7396; }
.upd-err { color:#ff7a9c; }
.upd-cfg { display:flex; align-items:center; justify-content:space-between; gap:16px;
  padding:10px 0; border-bottom:1px solid #1b3050; }
.upd-cfg:last-child { border-bottom:none; }
.upd-cfg-hint { color:#5d7396; font-size:11px; margin-top:2px; }
.upd-input { background:#102036; border:1px solid #24405f; color:#e8eef8;
  padding:5px 9px; border-radius:6px; font-size:12px; }
.upd-input:focus { outline:none; border-color:#ff3d6e; }
.upd-sw { width:38px; height:21px; border-radius:999px; background:#16294a; position:relative;
  cursor:pointer; transition:background .25s; flex:0 0 auto; }
.upd-sw::after { content:''; position:absolute; top:2px; left:2px; width:17px; height:17px;
  border-radius:50%; background:#5d7396; transition:all .25s; }
.upd-sw.on { background:rgba(255,61,110,.7); }
.upd-sw.on::after { left:19px; background:#fff; }
.upd-news { background:linear-gradient(180deg,#0c1a2d,#091425); border:1px solid #1b3050;
  border-radius:11px; padding:20px 24px; line-height:1.7; }
.upd-news h1,.upd-news h2 { font-size:15px; margin:0 0 4px; }
.upd-news h3 { font-size:13px; color:#ff7a9c; margin:16px 0 6px; }
.upd-news h4 { font-size:12.5px; margin:14px 0 4px; font-family:ui-monospace,Consolas,monospace; }
.upd-news p,.upd-news li { color:#94a7c4; font-size:12.5px; margin:6px 0; }
.upd-news b { color:#e8eef8; }
.upd-news code { background:rgba(91,155,240,.1); color:#5b9bf0; padding:1px 4px; border-radius:3px; font-size:11.5px; }
.upd-news ul { padding-left:18px; margin:6px 0; }
`

/** 注入样式；重复调用无副作用。 */
export function adoptStyles(): void {
  if (typeof document === 'undefined') return
  if (document.getElementById(STYLE_ID) !== null) return
  const el = document.createElement('style')
  el.id = STYLE_ID
  el.textContent = CSS
  document.head.append(el)
}

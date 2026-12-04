/**
 * 插件更新台 —— client 侧入口（浏览器）。
 *
 * 在 DSH 侧栏注册入口与面板，并优先通过 `shell.overlay` 挂载内置悬浮推送卡片
 * （宿主不支持 `shell.overlay` 时由 `UpdaterIcon` 自动降级到 `createPortal(..., document.body)`）。
 */
import type { ClientContext } from '@deepseek-ai/dsh-client-runtime/client'
import { UpdaterIcon, UpdaterOverlay } from './alert-ui.tsx'
import { UpdaterPanel } from './view.tsx'
import { adoptStyles } from './styles.ts'

/** 需要的客户端服务：槽位。 */
export const inject = ['slots']

/** 侧栏面板标识。 */
const PANEL_ID = 'dsh-plugin-updater'

/** 挂载侧栏入口与内置悬浮覆盖层。 */
export function apply(ctx: ClientContext): void {
  adoptStyles()
  ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: PANEL_ID }, UpdaterPanel))
  ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
    name: 'sidebar.panellist', id: PANEL_ID, order: 45, label: '插件更新台',
  }, UpdaterIcon))
  try {
    ctx.slots.inject('shell.overlay', () => ctx.slots.register({
      name: 'shell.overlay', id: `${PANEL_ID}-overlay`, key: `${PANEL_ID}-overlay`,
    }, UpdaterOverlay))
  } catch {
    // 宿主版本未开放 shell.overlay 时静默忽略，由 UpdaterIcon 的 createPortal(z-index: 900) 平滑降级。
  }
}

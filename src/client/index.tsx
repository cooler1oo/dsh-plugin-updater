/**
 * 插件更新台 —— client 侧入口（浏览器）。
 *
 * 在 DSH 侧栏注册一个入口，点开后显示插件更新台面板。
 */
import type { ClientContext } from '@deepseek-ai/dsh-client-runtime/client'
import { UpdaterPanel, UpdaterIcon } from './view.tsx'
import { adoptStyles } from './styles.ts'

/** 需要的客户端服务：槽位。 */
export const inject = ['slots']

/** 侧栏面板标识。 */
const PANEL_ID = 'dsh-plugin-updater'

/** 挂载侧栏入口。 */
export function apply(ctx: ClientContext): void {
  adoptStyles()
  ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: PANEL_ID }, UpdaterPanel))
  ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
    name: 'sidebar.panellist', id: PANEL_ID, order: 45, label: '插件更新台',
  }, UpdaterIcon))
}

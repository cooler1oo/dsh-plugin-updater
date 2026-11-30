/**
 * 插件更新台 —— host 侧入口。
 *
 * 声明校验后的配置、挂载 HTTP 路由供前端读取状态，并在后续工单里加入
 * 定时检测、更新执行、播报生成等逻辑。
 */
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { UpdaterState } from './state.ts'
import type { UpdaterConfig } from './types.ts'
import { mountRoutes } from './routes.ts'

/** Cordis 插件名，必须与 package.json `name` 和 cordis.patch.yml 一致。 */
export const name = 'dsh-plugin-updater'

/** 依赖的宿主服务。 */
export const inject = ['webServer']

/** 用户可配置项；键名与 spec 的配置契约一致。 */
export const Config = z.object({
  autoUpdate: z.boolean().default(true),
  checkIntervalMinutes: z.number().min(1).max(1440).default(10),
  activeWindow: z.string().default('08:00-23:10'),
  allowRestart: z.boolean().default(true),
  restartWhenIdleOnly: z.boolean().default(true),
  hideWindowOnRestart: z.boolean().default(true),
  broadcastTime: z.string().default('23:10'),
  broadcastProvider: z.string().default(''),
  broadcastModel: z.string().default(''),
  broadcastReasoningEffort: z.string().default('low'),
  autoRollback: z.boolean().default(true),
  notifyMode: z.union([z.const('banner'), z.const('silent')]).default('banner'),
})

/** 挂载插件。 */
export function apply(ctx: Context, config?: Partial<UpdaterConfig>): void {
  const resolved = Config(config ?? {}) as UpdaterConfig
  const state = new UpdaterState(resolved)
  const webCtx = ctx as Context & { webServer: { register(route: unknown): () => void; port: number } }
  ctx.effect(() => {
    const dispose = mountRoutes(webCtx, state)
    return () => { dispose() }
  }, 'dsh-plugin-updater: routes')
}

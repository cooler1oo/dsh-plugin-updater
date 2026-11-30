/**
 * 插件更新台 —— host 侧入口。
 *
 * 声明校验后的配置、挂载 HTTP 路由供前端读取状态，并按配置的间隔做定时检测。
 */
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { UpdaterState } from './state.ts'
import type { UpdaterConfig } from './types.ts'
import { mountRoutes } from './routes.ts'
import { detect } from './detector.ts'
import { createMarketClient } from './market.ts'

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

/**
 * 判断当前是否落在配置的活动时段内。
 * @param window - 形如 `08:00-23:10` 的时段。
 * @param now - 当前时间。
 * @returns 是否应工作。
 */
export function inActiveWindow(window: string, now: Date = new Date()): boolean {
  const match = /^(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})$/.exec(window.trim())
  if (match === null) return true
  const [, sh, sm, eh, em] = match
  const start = Number(sh) * 60 + Number(sm)
  const end = Number(eh) * 60 + Number(em)
  const current = now.getHours() * 60 + now.getMinutes()
  return start <= end ? current >= start && current < end : current >= start || current < end
}

/** 挂载插件。 */
export function apply(ctx: Context, config?: Partial<UpdaterConfig>): void {
  const resolved = Config(config ?? {}) as UpdaterConfig
  const state = new UpdaterState(resolved)
  const client = createMarketClient()

  ctx.effect(() => {
    const dispose = mountRoutes(ctx as never, state, async () => {
      const snapshot = await detect(client)
      state.setSnapshot(snapshot)
      return snapshot
    })
    return () => { dispose() }
  }, 'dsh-plugin-updater: routes')

  ctx.effect(() => {
    const tick = async (): Promise<void> => {
      if (!inActiveWindow(state.config.activeWindow)) return
      state.setSnapshot(await detect(client))
    }
    void tick()
    const timer = setInterval(() => { void tick() }, Math.max(1, state.config.checkIntervalMinutes) * 60_000)
    return () => { clearInterval(timer) }
  }, 'dsh-plugin-updater: scheduler')
}

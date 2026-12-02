/** 冒烟测试：验证 apply 走 ctx.inject 拿 webServer 的路径。 */
const mod = await import(new URL('../lib/index.js', import.meta.url).href)

const routes = []
let injectCalls = 0
const webServer = {
  port: 25120,
  register(r) { routes.push(r.path); return () => {} },
}
const makeCtx = () => ({
  effect(fn) { fn(); return () => {} },
  inject(deps, fn) {
    injectCalls += 1
    console.log('inject deps:', JSON.stringify(deps))
    fn({ webServer, effect(f) { f(); return () => {} } })
  },
  get() { return undefined },
  logger: { info(m) { console.log('[log]', m) } },
})

try {
  mod.apply(makeCtx(), { checkIntervalSeconds: 600 })
  console.log('APPLY OK; inject 调用次数:', injectCalls)
  console.log('routes:', routes.join(', '))
  if (routes.length === 0) process.exitCode = 1
} catch (error) {
  console.log('APPLY FAIL:', error.message)
  console.log(error.stack.split('\n').slice(0, 5).join('\n'))
  process.exitCode = 1
}
process.exit(process.exitCode ?? 0)

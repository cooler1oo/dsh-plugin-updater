/**
 * 冒烟测试：用假上下文调用插件的 apply()，确认路由注册与定时器不抛错。
 * 不接触真实 DSH，只验证代码能在加载后正常运行一轮。
 */
const mod = await import('file:///D:/deepseek/project/更新插件/lib/index.js')

const routes = []
let effects = 0
const ctx = {
  effect(fn) { effects += 1; const d = fn(); return d },
  get() { return undefined },
  remote: undefined,
  llm: undefined,
  webServer: {
    port: 25120,
    register(r) { routes.push(r.path); return () => {} },
  },
}

try {
  mod.apply(ctx, { checkIntervalMinutes: 600 })
  console.log('APPLY OK')
  console.log('routes:', routes.join(', '))
  console.log('effects:', effects)
} catch (error) {
  console.log('APPLY FAIL:', error.message)
  console.log(error.stack.split('\n').slice(0, 5).join('\n'))
}
process.exit(0)

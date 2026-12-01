/**
 * 严格模拟宿主行为的冒烟测试。
 *
 * DSH 的 ctx 是严格 getter：读取未声明的服务会抛异常而不是返回 undefined。
 * 早先正是这个行为让 apply() 中断、路由一条都没注册（界面 HTTP 404）。
 * 这里用一个会抛错的 Proxy 复现，确认现在的代码不会崩。
 */
const mod = await import('file:///D:/deepseek/project/更新插件/lib/index.js')

const registered = []

/** 造一个"读未声明属性就抛错"的上下文，模拟宿主。 */
function strictCtx(available) {
  const handler = {
    get(target, prop) {
      if (prop in target) return target[prop]
      if (typeof prop === 'symbol') return undefined
      // 宿主行为：未注入的服务直接抛。
      throw new Error(`service "${String(prop)}" is not injected`)
    },
  }
  return new Proxy(available, handler)
}

const webServer = {
  port: 25979,
  register(route) {
    registered.push(route.path)
    return () => {}
  },
}

const ctx = strictCtx({
  effect(fn) { const d = fn(); return d ?? (() => {}) },
  inject(deps, fn) {
    // 只提供 webServer；llm 等其它服务一律缺失（会抛错）。
    fn(strictCtx({ webServer, effect(fn2) { const d = fn2(); return d ?? (() => {}) } }))
  },
})

try {
  mod.apply(ctx, { checkIntervalMinutes: 600 })
  console.log('APPLY OK（严格 getter 下不崩溃）')
  console.log('注册路由数:', registered.length)
  console.log(registered.join(', '))
} catch (error) {
  console.log('APPLY FAIL:', error.message)
  console.log(error.stack.split('\n').slice(0, 6).join('\n'))
  process.exitCode = 1
}
process.exit(0)

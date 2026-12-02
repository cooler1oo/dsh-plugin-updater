/**
 * 严格模拟宿主行为的冒烟测试。
 *
 * DSH 的 ctx 是严格 getter：读取未声明的服务会抛异常而不是返回 undefined。
 */
const mod = await import(new URL('../lib/index.js', import.meta.url).href)

const registered = []

function strictCtx(available) {
  const handler = {
    get(target, prop) {
      if (prop in target) return target[prop]
      if (typeof prop === 'symbol') return undefined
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
    fn(strictCtx({ webServer, effect(fn2) { const d = fn2(); return d ?? (() => {}) } }))
  },
})

try {
  mod.apply(ctx, { checkIntervalSeconds: 600 })
  console.log('APPLY OK（严格 getter 下不崩溃）')
  console.log('注册路由数:', registered.length)
  console.log(registered.join(', '))
  if (registered.length === 0) process.exitCode = 1
} catch (error) {
  console.log('APPLY FAIL:', error.message)
  console.log(error.stack.split('\n').slice(0, 6).join('\n'))
  process.exitCode = 1
}
process.exit(process.exitCode ?? 0)

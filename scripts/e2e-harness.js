/**
 * 浏览器端到端测试的挂载入口。
 *
 * DSH 的插件前端在宿主里靠 __ModuleLoader__ 加载；这里造一个同样的加载器，
 * 把 react / react-dom 递给插件 bundle，再把面板渲染到 #root。
 */
import * as React from 'react'
import { createRoot } from 'react-dom/client'

const jsxRuntime = {
  jsx: (type, props, key) => React.createElement(type, props === undefined ? null : { ...props, key }),
  jsxs: (type, props, key) => React.createElement(type, props === undefined ? null : { ...props, key }),
  Fragment: React.Fragment,
}
const modules = {
  react: React,
  'react/jsx-runtime': jsxRuntime,
  'react-dom': { createPortal: () => null },
  'react-dom/client': { createRoot },
  scheduler: {},
}
let plugin = null
window.__ModuleLoader__ = {
  load({ id, factory }) {
    plugin = { id, exports: factory((name) => {
      if (!(name in modules)) throw new Error('unexpected require: ' + name)
      return modules[name]
    }) }
  },
}

await new Promise((resolve, reject) => {
  const script = document.createElement('script')
  script.src = '/client.js'
  script.onload = () => resolve()
  script.onerror = () => reject(new Error('client.js 加载失败'))
  document.body.append(script)
})

const slots = {}
plugin.exports.apply({
  slots: {
    inject(_name, factory) { factory() },
    register(slot, component) { slots[slot.name] = component; return { dispose() {} } },
  },
})
createRoot(document.getElementById('root')).render(React.createElement(slots.main))

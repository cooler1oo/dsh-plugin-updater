/** 验证 client bundle：用假的 window.__ModuleLoader__ 加载，确认能导出 apply。 */
import { readFileSync } from 'node:fs'

const code = readFileSync('D:/deepseek/project/更新插件/lib/client.js', 'utf8')

let captured = null
globalThis.window = {
  __ModuleLoader__: {
    load({ id, factory }) {
      const requireFn = (name) => {
        if (name === 'react') {
          return {
            useState: () => [null, () => {}],
            useEffect: () => {},
            useCallback: (f) => f,
            createElement: (type, props, ...children) => ({ type, props, children }),
          }
        }
        if (name === 'react/jsx-runtime') {
          return {
            jsx: (type, props) => ({ type, props }),
            jsxs: (type, props) => ({ type, props }),
            Fragment: 'Fragment',
          }
        }
        throw new Error('unexpected require: ' + name)
      }
      captured = { id, exports: factory(requireFn) }
    },
  },
}
globalThis.document = {
  getElementById: () => null,
  createElement: () => ({ id: '', textContent: '' }),
  head: { append: () => {} },
}

new Function(code)()

if (captured === null) {
  console.log('加载器未被调用')
  process.exit(1)
}
console.log('module id:', captured.id)
console.log('exports:', Object.keys(captured.exports).join(', '))
console.log('inject:', JSON.stringify(captured.exports.inject))

// 用假 ctx 跑一遍 apply，确认槽位注册不报错
const slots = []
captured.exports.apply({
  slots: {
    inject(name, factory) { factory() },
    register(slot, component) { slots.push(slot.name + ':' + (slot.key ?? slot.id)); return {} },
  },
})
console.log('slots:', slots.join(', '))
console.log('CLIENT OK')

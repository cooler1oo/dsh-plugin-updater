/**
 * 插件更新台构建脚本。
 *
 * 产出两个 bundle：
 *   - lib/index.js   host 侧（ESM，Node 22+），由 cordis.patch.yml 的条目加载
 *   - lib/client.js  client 侧（CJS，浏览器），由 DSH Web 的模块加载器加载
 *
 * @deepseek-ai/* 与 react 外部化：运行期由宿主提供。其余（本插件源码）打进 bundle。
 */
import { build } from 'esbuild'
import { mkdirSync } from 'node:fs'

mkdirSync('lib', { recursive: true })
const hostExternal = ['@deepseek-ai/cordis', '@deepseek-ai/schemastery', '@deepseek-ai/dsh-*']

await build({
  entryPoints: ['src/index.ts'], outfile: 'lib/index.js', bundle: true, format: 'esm',
  platform: 'node', target: ['node22'], sourcemap: true, external: hostExternal, logLevel: 'info',
})

await build({
  entryPoints: ['src/client/index.tsx'], outfile: 'lib/client.js', bundle: true, format: 'cjs',
  platform: 'browser', target: ['es2022'], sourcemap: true, jsx: 'automatic',
  external: [...hostExternal, 'react', 'react-dom', 'react-dom/client', 'react/jsx-runtime', 'react/jsx-dev-runtime', 'scheduler'],
  banner: { js: "window.__ModuleLoader__.load({ id: 'dsh-plugin-updater', factory: (require) => { var module = { exports: {} }; var exports = module.exports;" },
  footer: { js: 'return module.exports; } });' },
  logLevel: 'info',
})

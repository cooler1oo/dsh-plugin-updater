/**
 * 把测试要用的 TypeScript 源码编译到 `lib/test/`。
 *
 * 只做转译不做打包：测试直接 import 编译产物，避免在测试里再引入
 * 一套 TypeScript 运行时。
 */
import { build } from 'esbuild'
import { mkdirSync, readdirSync } from 'node:fs'

mkdirSync('lib/test', { recursive: true })
const entries = readdirSync('src')
  .filter(f => f.endsWith('.ts') && !f.endsWith('.d.ts'))
  .map(f => 'src/' + f)

await build({
  entryPoints: entries, outdir: 'lib/test', bundle: false, format: 'esm',
  platform: 'node', target: ['node22'], logLevel: 'info',
})

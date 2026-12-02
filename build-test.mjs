/**
 * 把测试要用的 TypeScript 源码编译到 `lib/test/`。
 *
 * 源码的相对 import 带 `.ts` 后缀（TypeScript 需要它来定位），但 Node 只能
 * 解析 `.js`，所以在 esbuild 读取源码时先把后缀改写成 `.js`，产物即可直接运行。
 */
import { build } from 'esbuild'
import { mkdirSync, readdirSync, readFileSync } from 'node:fs'

mkdirSync('lib/test', { recursive: true })

/** 在解析前改写相对 import 的 `.ts` 后缀。 */
const rewriteTsExtensions = {
  name: 'rewrite-ts-extensions',
  setup(build) {
    build.onLoad({ filter: /\.ts$/ }, args => ({
      contents: readFileSync(args.path, 'utf8').replace(/(from\s+['"]\.{1,2}\/[^'"]+)\.ts(['"])/g, '$1.js$2'),
      loader: 'ts',
    }))
  },
}

const entries = readdirSync('src')
  .filter(f => f.endsWith('.ts') && !f.endsWith('.d.ts'))
  .map(f => 'src/' + f)

await build({
  entryPoints: entries, outdir: 'lib/test', bundle: false, format: 'esm',
  platform: 'node', target: ['node22'], logLevel: 'error',
  plugins: [rewriteTsExtensions],
})

await build({
  entryPoints: ['src/client/format.ts'], outfile: 'lib/test/client-format.js', bundle: false, format: 'esm',
  platform: 'node', target: ['node22'], logLevel: 'error',
})

await build({
  entryPoints: ['src/client/api.ts'], outfile: 'lib/test/client-api.js', bundle: false, format: 'esm',
  platform: 'node', target: ['node22'], logLevel: 'error',
})

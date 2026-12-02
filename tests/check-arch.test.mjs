/** 架构守卫脚本（scripts/check-arch.mjs）的正反行为测试。 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { checkArchitecture } from '../scripts/check-arch.mjs'

/** 在临时目录中写入一组文件并自动清理。 */
function withTempRepo(files, fn) {
  const root = mkdtempSync(join(tmpdir(), 'check-arch-'))
  try {
    for (const [relPath, content] of Object.entries(files)) {
      const fullPath = join(root, relPath)
      mkdirSync(dirname(fullPath), { recursive: true })
      writeFileSync(fullPath, content, 'utf8')
    }
    return fn(root)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

test('合规的四层单向架构与 client→shared 依赖通过守卫', () => {
  withTempRepo({
    'src/shared/types.ts': 'export interface Item { name: string }\n',
    'src/shared/views.ts': "import type { Item } from './types.ts'\nexport const view = (i: Item) => i.name\n",
    'src/domain/policy.ts': "import type { Item } from '../shared/types.ts'\nexport const ok = (i: Item) => i.name !== ''\n",
    'src/infra/store.ts': "import { ok } from '../domain/policy.ts'\nimport { readFileSync } from 'node:fs'\nexport const load = (p: string) => ok({ name: readFileSync(p, 'utf8') })\n",
    'src/app/index.ts': "import { load } from '../infra/store.ts'\nimport { view } from '../shared/views.ts'\nexport const run = () => ({ load, view })\n",
    'src/client/view.tsx': "import type { Item } from '../shared/types.ts'\nimport React from 'react'\nexport const View = (p: Item) => React.createElement('div', null, p.name)\n",
  }, (root) => {
    const result = checkArchitecture(root)
    assert.equal(result.ok, true, JSON.stringify(result.violations))
    assert.deepEqual(result.violations, [])
  })
})

test('拦截值导入与 import type 构成的循环依赖', () => {
  withTempRepo({
    'src/domain/a.ts': "import { b } from './b.ts'\nexport const a = () => b()\n",
    'src/domain/b.ts': "import type { a } from './a.ts'\nexport const b = (): typeof a => b as unknown as typeof a\n",
  }, (root) => {
    const result = checkArchitecture(root)
    assert.equal(result.ok, false)
    assert.ok(result.violations.some(v => v.rule === 'no-cycle'), JSON.stringify(result.violations))
  })
})

test('拦截跨三文件的间接循环依赖', () => {
  withTempRepo({
    'src/domain/a.ts': "import { b } from './b.ts'\nexport const a = b\n",
    'src/domain/b.ts': "import { c } from './c.ts'\nexport const b = c\n",
    'src/domain/c.ts': "export { a } from './a.ts'\nexport const c = 1\n",
  }, (root) => {
    const result = checkArchitecture(root)
    assert.equal(result.ok, false)
    assert.ok(result.violations.some(v => v.rule === 'no-cycle'), JSON.stringify(result.violations))
  })
})

test('拦截逆向跨层依赖（shared→domain、domain→infra、infra→app）', () => {
  withTempRepo({
    'src/shared/bad.ts': "import { x } from '../domain/ok.ts'\nexport const y = x\n",
    'src/domain/ok.ts': "import { s } from '../infra/store.ts'\nexport const x = s\n",
    'src/infra/store.ts': "import { app } from '../app/main.ts'\nexport const s = app\n",
    'src/app/main.ts': 'export const app = 1\n',
  }, (root) => {
    const result = checkArchitecture(root)
    assert.equal(result.ok, false)
    const layerViolations = result.violations.filter(v => v.rule === 'layer-direction')
    assert.equal(layerViolations.length, 3, JSON.stringify(result.violations))
  })
})

test('拦截 src/shared/ 导入任何 Node 内置模块或 React 等外部依赖', () => {
  withTempRepo({
    'src/shared/a.ts': "import { readFileSync } from 'node:fs'\nexport const x = readFileSync\n",
    'src/shared/b.ts': "import React from 'react'\nexport const y = React\n",
    'src/shared/c.ts': "import path from 'path'\nexport const z = path\n",
  }, (root) => {
    const result = checkArchitecture(root)
    assert.equal(result.ok, false)
    const forbidden = result.violations.filter(v => v.rule === 'shared-no-external')
    assert.equal(forbidden.length, 3, JSON.stringify(result.violations))
  })
})

test('拦截 src/domain/ 导入 node:fs / http / child_process / net / os / path 等副作用模块', () => {
  withTempRepo({
    'src/domain/a.ts': [
      "import 'node:fs'",
      "import 'node:http'",
      "import 'node:https'",
      "import 'node:child_process'",
      "import 'node:net'",
      "import 'node:os'",
      "import 'node:path'",
      "import fs from 'fs'",
      'export const x = fs',
    ].join('\n') + '\n',
  }, (root) => {
    const result = checkArchitecture(root)
    assert.equal(result.ok, false)
    const forbidden = result.violations.filter(v => v.rule === 'domain-no-io')
    assert.equal(forbidden.length, 8, JSON.stringify(result.violations))
  })
})

test('拦截 src/domain/ 导入 @deepseek-ai/cordis 及任意外部/Node 裸模块（白名单守卫）', () => {
  withTempRepo({
    'src/domain/cordis-leak.ts': [
      "import type { Context } from '@deepseek-ai/cordis'",
      "import { randomUUID } from 'node:crypto'",
      "import url from 'url'",
      "import esbuild from 'esbuild'",
      'export type BadCtx = Context',
      'export const bad = [randomUUID, url, esbuild]',
    ].join('\n') + '\n',
  }, (root) => {
    const result = checkArchitecture(root)
    assert.equal(result.ok, false)
    const forbidden = result.violations.filter(v => v.rule === 'domain-no-io')
    assert.equal(forbidden.length, 4, JSON.stringify(result.violations))
    assert.ok(
      forbidden.some(v => v.target === '@deepseek-ai/cordis'),
      JSON.stringify(forbidden),
    )
  })
})

test('拦截 src/client/ 导入 src/domain/、src/infra/ 或 src/app/', () => {
  withTempRepo({
    'src/domain/d.ts': 'export type D = string\n',
    'src/infra/i.ts': 'export const i = 1\n',
    'src/app/a.ts': 'export const a = 2\n',
    'src/client/bad.tsx': [
      "import type { D } from '../domain/d.ts'",
      "import { i } from '../infra/i.ts'",
      "import { a } from '../app/a.ts'",
      'export const x: D = String(i + a)',
    ].join('\n') + '\n',
  }, (root) => {
    const result = checkArchitecture(root)
    assert.equal(result.ok, false)
    const clientViolations = result.violations.filter(v => v.rule === 'client-boundary')
    assert.equal(clientViolations.length, 3, JSON.stringify(result.violations))
  })
})

test('拦截超过 450 行的源码文件，450 行整允许通过', () => {
  const exact450 = Array.from({ length: 450 }, (_, idx) => `// line ${idx + 1}`).join('\n') + '\n'
  const over451 = Array.from({ length: 451 }, (_, idx) => `// line ${idx + 1}`).join('\n') + '\n'

  withTempRepo({ 'src/shared/ok.ts': exact450 }, (root) => {
    const res = checkArchitecture(root)
    assert.equal(res.ok, true, JSON.stringify(res.violations))
  })

  withTempRepo({ 'src/shared/too-long.ts': over451 }, (root) => {
    const res = checkArchitecture(root)
    assert.equal(res.ok, false)
    assert.ok(res.violations.some(v => v.rule === 'max-lines' && v.file === 'src/shared/too-long.ts'))
  })
})

test('命令行直接运行 node scripts/check-arch.mjs 返回正确退出码', () => {
  const scriptPath = join(process.cwd(), 'scripts', 'check-arch.mjs')

  withTempRepo({ 'src/shared/ok.ts': 'export const ok = true\n' }, (root) => {
    const run = spawnSync(process.execPath, [scriptPath, root], { encoding: 'utf8' })
    assert.equal(run.status, 0, run.stderr || run.stdout)
  })

  withTempRepo({ 'src/shared/bad.ts': "import 'node:fs'\n" }, (root) => {
    const run = spawnSync(process.execPath, [scriptPath, root], { encoding: 'utf8' })
    assert.notEqual(run.status, 0)
    assert.match(run.stderr + run.stdout, /shared-no-external|node:fs/)
  })
})

test('src/ 根目录仅允许 index.ts 与 *.d.ts，拦截残留转发壳或未分层源码', () => {
  withTempRepo({
    'src/index.ts': "export const name = 'ok'\n",
    'src/host-shims.d.ts': 'declare module "x" {}\n',
    'src/shared/types.ts': 'export type A = string\n',
  }, (root) => {
    const res = checkArchitecture(root)
    assert.equal(res.ok, true, JSON.stringify(res.violations))
  })

  withTempRepo({
    'src/index.ts': "export const name = 'ok'\n",
    'src/legacy-shim.ts': 'export const old = 1\n',
  }, (root) => {
    const res = checkArchitecture(root)
    assert.equal(res.ok, false)
    assert.ok(
      res.violations.some(v => v.rule === 'root-allowlist' && v.file === 'src/legacy-shim.ts'),
      JSON.stringify(res.violations),
    )
  })
})

/** 市场失败后补回被删插件的测试：只在依赖行或文件真的没了时才动 pnpm。 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { repairRemoved } from '../lib/test/update-flow.js'

/** 造一对最小适配器桩，记录 pnpm 调用。 */
function setup(dependency, packagePresent) {
  const installed = []
  return {
    installed,
    deps: {
      profile: { readDependency: () => dependency, hasPackage: () => packagePresent },
      pnpm: { install: async (name, target) => { installed.push([name, target]); return { ok: true, detail: 'stub' } } },
    },
  }
}

test('依赖行与文件都在时不装', async () => {
  const { deps, installed } = setup('1.0.0', true)
  assert.equal(await repairRemoved(deps, 'dsh-x', '1.0.0', () => {}), false)
  assert.deepEqual(installed, [])
})

test('目录被清空时按原版本装回', async () => {
  const { deps, installed } = setup('1.0.0', false)
  assert.equal(await repairRemoved(deps, 'dsh-x', '1.0.0', () => {}), true)
  assert.deepEqual(installed, [['dsh-x', '1.0.0']])
})

test('依赖行被删掉时也装回', async () => {
  const { deps, installed } = setup(null, true)
  assert.equal(await repairRemoved(deps, 'dsh-x', '1.0.0', () => {}), true)
  assert.deepEqual(installed, [['dsh-x', '1.0.0']])
})

test('不知道原版本时不乱装', async () => {
  const { deps, installed } = setup(null, false)
  assert.equal(await repairRemoved(deps, 'dsh-x', null, () => {}), false)
  assert.deepEqual(installed, [])
})

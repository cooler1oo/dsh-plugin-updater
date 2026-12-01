/**
 * 模型清单列举的单元测试：宿主服务各种返回形态都要能兜住，不能抛。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { listModelProviders } from '../lib/test/llm.js'

test('没有模型服务时返回空表', async () => {
  assert.deepEqual(await listModelProviders(null), [])
  assert.deepEqual(await listModelProviders({}), [])
})

test('按 listProviders + listModels 列出提供商与模型', async () => {
  const service = {
    listProviders: () => [{ id: 'bailian', displayName: '阿里云百炼' }],
    listModels: (id) => (id === 'bailian' ? [{ id: 'qwen3.8-max' }, { id: 'kimi-k3', name: 'Kimi K3' }] : []),
  }
  assert.deepEqual(await listModelProviders(service), [{
    id: 'bailian', name: '阿里云百炼',
    models: [{ id: 'qwen3.8-max', name: 'qwen3.8-max' }, { id: 'kimi-k3', name: 'Kimi K3' }],
  }])
})

test('listProviders 为空时退回 listConfigurableProviders', async () => {
  const service = {
    listProviders: () => [],
    listConfigurableProviders: () => [{ provider: 'openai', displayName: 'OpenAI' }],
    listModels: () => [],
  }
  assert.deepEqual(await listModelProviders(service), [{ id: 'openai', name: 'OpenAI', models: [] }])
})

test('列举失败的提供商和没有 id 的条目都跳过，不抛异常', async () => {
  const service = {
    listProviders: () => [{ id: 'a' }, { name: '无 id' }, null, 'x'],
    listModels: () => { throw new Error('boom') },
  }
  assert.deepEqual(await listModelProviders(service), [{ id: 'a', name: 'a', models: [] }])
})

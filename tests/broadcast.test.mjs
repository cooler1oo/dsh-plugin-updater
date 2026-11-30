/** 播报生成的单元测试：断言提示词约束与输出形状，不真的调模型。 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { buildPrompt, generateBroadcast, broadcastFileName } from '../lib/test/broadcast.js'

const input = {
  date: '2026年11月30日',
  updates: [
    { name: 'billion-context', from: '0.1.217', to: '0.1.218', result: 'succeeded', finishedAt: '2026-11-30T14:00:00Z' },
  ],
  total: 25,
  generatedAt: '23:10',
  modelLabel: 'workbuddy / hy4flash-free',
}

test('提示词禁止写待办与失败项', () => {
  const prompt = buildPrompt(input)
  assert.match(prompt, /不要写待办事项、失败项、下一步计划/)
})

test('提示词要求列出具体改动且不许编造', () => {
  const prompt = buildPrompt(input)
  assert.match(prompt, /列出真实的改动/)
  assert.match(prompt, /不许推测或编造/)
})

test('提示词要求解释术语而不是打比方', () => {
  const prompt = buildPrompt(input)
  assert.match(prompt, /解释机制，不要用比喻/)
})

test('提示词包含日期与更新条目', () => {
  const prompt = buildPrompt(input)
  assert.match(prompt, /2026年11月30日/)
  assert.match(prompt, /billion-context: 0\.1\.217 → 0\.1\.218/)
})

test('当天无更新时提示词明确要求写"当日无插件更新"', () => {
  const prompt = buildPrompt({ ...input, updates: [] })
  assert.match(prompt, /当日无插件更新/)
})

test('生成的正文末尾带数据来源元信息', async () => {
  const llm = { complete: async () => '# 2026年11月30日 · 插件更新播报\n\n正文' }
  const body = await generateBroadcast(llm, input)
  assert.match(body, /数据来源：DSH 插件市场更新接口/)
  assert.match(body, /撰写模型：workbuddy/)
})

test('文件名区分有无更新', () => {
  assert.equal(broadcastFileName('2026年11月30日', true), '2026年11月30日-插件更新播报.md')
  assert.match(broadcastFileName('2026年11月30日', false), /当日无更新内容/)
})

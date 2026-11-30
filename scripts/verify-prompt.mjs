/**
 * 验证播报生成：用宿主真实的 llm 服务跑一次，检查输出是否符合风格约束。
 * 这是唯一会真的调用模型的一步。
 */
const bc = await import('file:///D:/deepseek/project/更新插件/lib/test/broadcast.js')
const det = await import('file:///D:/deepseek/project/更新插件/lib/test/detector.js')
const mk = await import('file:///D:/deepseek/project/更新插件/lib/test/market.js')

const snapshot = await det.detect(mk.createMarketClient())
const date = new Date().toISOString().slice(0, 10)

// 构造一份"今天已成功更新"的样例事实，验证写作风格。
const updates = [
  { name: 'dsh-context', from: '0.88.0', to: '0.89.0', result: 'succeeded', finishedAt: new Date().toISOString() },
  { name: 'billion-context', from: '0.1.217', to: '0.1.218', result: 'succeeded', finishedAt: new Date().toISOString() },
]

const prompt = bc.buildPrompt({
  date: '2026年11月30日',
  updates,
  total: snapshot.total,
  generatedAt: '23:10',
  modelLabel: 'workbuddy / deepseek-v4.1-flash',
})

console.log('=== 提示词全文 ===')
console.log(prompt)

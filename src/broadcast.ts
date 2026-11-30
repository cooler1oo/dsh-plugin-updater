/**
 * 播报生成器。
 *
 * 每天由插件自己调用模型，把当天"已成功更新"的事实写成中文播报。
 *
 * 写作约束（来自与用户的确认）：
 * - 只写今天已完成的更新，不写待办、失败、下一步——那些属于插件 UI 的提醒区；
 * - 每条要列出具体改了什么，不要只说"修复了若干问题"这类空话；
 * - 术语出现时解释机制，不要打比方哄人；
 * - 要有一句"对你的影响"，讲现象不讲比喻。
 */
import type { UpdateOutcome } from './updater.ts'

/** 注入点：模型调用；测试用假实现。 */
export interface LlmClient {
  /** 流式生成文本，返回拼接后的完整结果。 */
  complete(prompt: string): Promise<string>
}

/** 播报输入：当天成功更新的记录。 */
export interface BroadcastInput {
  /** 日期，形如 `2026年11月30日`。 */
  date: string
  /** 成功更新的条目。 */
  updates: UpdateOutcome[]
  /** 扫描的插件总数。 */
  total: number
  /** 生成的时刻。 */
  generatedAt: string
  /** 使用的模型标识。 */
  modelLabel: string
}

/**
 * 组装给模型的提示词。
 * @param input - 播报输入。
 * @returns 提示词。
 */
export function buildPrompt(input: BroadcastInput): string {
  const lines = input.updates.map(u => `- ${u.name}: ${u.from} → ${u.to}`)
  return [
    '你是 DSH 插件的更新播报撰写者。读者是编程新手，但不是外行。',
    '',
    '写作要求：',
    '1. 只写"今天已经完成更新"的插件。不要写待办事项、失败项、下一步计划。',
    '2. 每个插件必须列出具体改动（修了什么、加了什么），不要说"修复了若干问题"。',
    '3. 每个插件后面加一句"对你的影响"，讲用户会观察到的现象。',
    '4. 出现技术术语时解释机制，不要用比喻或哄小孩的语气。',
    '5. 当天没有更新时，明确写"当日无插件更新"。',
    '',
    `日期：${input.date}`,
    `已扫描插件数：${input.total}`,
    `今日完成的更新：`,
    ...(lines.length > 0 ? lines : ['（无）']),
    '',
    '请输出 Markdown 正文，一级标题为"日期 · 插件更新播报"。',
  ].join('\n')
}

/**
 * 生成播报正文。
 * @param llm - 模型客户端。
 * @param input - 播报输入。
 * @returns Markdown 正文。
 */
export async function generateBroadcast(llm: LlmClient, input: BroadcastInput): Promise<string> {
  const body = await llm.complete(buildPrompt(input))
  if (body.trim() === '') throw new Error('模型返回空内容')
  const meta = [
    '',
    '---',
    '',
    `数据来源：DSH 插件市场更新接口 · 检测时刻：${input.generatedAt} · 撰写模型：${input.modelLabel}`,
  ].join('\n')
  return body.trim() + '\n' + meta
}

/**
 * 生成播报文件名。
 * @param date - 形如 `2026年11月30日` 的日期。
 * @param hasUpdates - 当天是否有更新。
 * @returns 文件名。
 */
export function broadcastFileName(date: string, hasUpdates: boolean): string {
  return hasUpdates ? `${date}-插件更新播报.md` : `${date}-插件更新播报（当日无更新内容）.md`
}

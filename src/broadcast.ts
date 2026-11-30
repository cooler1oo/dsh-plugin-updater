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

/** 一条更新的事实：版本变化 + 真实的变更说明。 */
export interface UpdateFact {
  name: string
  from: string
  to: string
  /** 该版本区间的真实提交说明；拿不到时为空数组。 */
  notes: string[]
}

/** 播报输入：当天成功更新的记录。 */
export interface BroadcastInput {
  /** 日期，形如 `2026年11月30日`。 */
  date: string
  /** 成功更新的条目。 */
  updates: UpdateOutcome[]
  /** 每个插件的变更说明，按包名索引；缺失表示没有可用说明。 */
  notes?: Record<string, string[]>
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
  const lines: string[] = []
  for (const u of input.updates) {
    lines.push(`- ${u.name}: ${u.from} → ${u.to}`)
    const notes = input.notes?.[u.name] ?? []
    if (notes.length === 0) {
      lines.push('  （没有拿到该版本的提交说明）')
    } else {
      lines.push('  （以下是该插件仓库最近的提交，不保证正好对应本次版本升级）')
      for (const note of notes) lines.push(`  · ${note}`)
    }
  }
  return [
    '你是 DSH 插件的更新播报撰写者。读者是编程新手，但不是外行。',
    '',
    '写作要求：',
    '1. 只写"今天已经完成更新"的插件。不要写待办事项、失败项、下一步计划。',
    '2. 每个插件下面列出真实的改动。改动只能来自我给你的提交说明，不许推测或编造。',
    '   提交说明可能并不对应本次升级（我会标注），遇到这种情况只写版本变化，不要硬套。',
    '   如果某个插件完全没有提交说明，就写"本次为版本更新，未获取到具体改动说明"。',
    '3. 提交说明是开发者写的英文提交信息，请翻译成中文并说明它在功能上意味着什么；',
    '   不要把提交原文直接贴出来，也不要逐条翻译报流水账，挑对用户有感知的几条讲。',
    '   如果某条提交明显是"版本号提升"这类没有信息量的内容，直接略过。',
    '4. 每个插件后面加一句"对你的影响"，讲用户会观察到的现象。',
    '5. 出现技术术语时解释机制，不要用比喻或哄小孩的语气。',
    '6. 当天没有更新时，明确写"当日无插件更新"。',
    '',
    `日期：${input.date}`,
    `已扫描插件数：${input.total}`,
    '今日完成的更新（格式：插件: 版本变化，随后是该区间的提交说明）：',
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

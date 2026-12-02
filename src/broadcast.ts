/**
 * 播报生成器。
 *
 * 每天由插件自己调用模型，把当天"已成功更新"的事实写成中文播报。
 *
 * 写作约束（来自与用户的确认）：
 * - 只写今天已完成的更新，不写待办、失败、下一步——那些属于插件 UI 的提醒区；
 * - 每条要列出具体改了什么，不要只说"修复了若干问题"这类空话；
 * - 术语出现时解释机制，不要打比方哄人；
 * - 不再单列"对你的影响"：它只是把上一段换个说法，用户明确要求删掉。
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
  /** 每个插件的说明来源，按包名索引：releases 表示版本发布说明，commits 表示最近提交。 */
  sources?: Record<string, string>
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
      lines.push(input.sources?.[u.name] === 'releases'
        ? '  （以下是该插件对应版本的发布说明）'
        : '  （以下是该插件仓库最近的提交，不保证正好对应本次版本升级）')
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
    '4. 出现技术术语时解释机制，不要用比喻或哄小孩的语气。',
    '5. 当天没有更新时，明确写"当日无插件更新"。',
    '6. 不要写"对你的影响"这类总结段，把变化讲清楚就够了。',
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
  const body = stripImpact(await llm.complete(buildPrompt(input)))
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

/** 播报正文的标题行。 */
export function broadcastTitle(date: string): string {
  return `# ${date} · 插件更新播报`
}

/** 播报末尾的元信息；每次落盘按当时的模型重写。 */
export function broadcastFooter(at: string, modelLabel: string): string {
  return `---\n\n数据来源：DSH 插件市场更新接口 · 最后更新：${at} · 撰写模型：${modelLabel}`
}

/** 当天没有任何更新时的正文，直接拼出来，不调用模型。 */
export function emptyBroadcast(date: string): string {
  return `${broadcastTitle(date)}\n\n当日无插件更新。\n`
}

/** 一条新增更新的播报输入：每次更新只让模型写这一条。 */
export interface EntryInput {
  /** 更新记录。 */
  update: UpdateOutcome
  /** 该版本的说明；空数组表示没有。 */
  notes: string[]
  /** 说明来源：releases 或 commits。 */
  source: string
}

/**
 * 组装"只写一条新增更新"的提示词。
 * @param input - 单条更新的输入。
 * @returns 提示词。
 */
export function buildEntryPrompt(input: EntryInput): string {
  const u = input.update
  const notes = input.notes
  const noteBlock = notes.length === 0
    ? '（没有拿到该版本的说明）'
    : [
      input.source === 'releases'
        ? '（以下是该插件对应版本的发布说明）'
        : '（以下是该插件仓库最近的提交，不保证正好对应本次版本升级）',
      ...notes.map(note => `· ${note}`),
    ].join('\n')
  return [
    '你是 DSH 插件的更新播报撰写者。读者是编程新手，但不是外行。',
    '现在只写一个插件的一条更新，它会接在今天的播报里，所以不要重复写"今日更新"这类总述。',
    '',
    '写作要求：',
    `1. 第一行固定为：## ${u.name}：${u.from} → ${u.to}`,
    '2. 接着一段说明改了什么。改动只能来自下面给你的说明，不许推测或编造；',
    '   完全没有说明时写"本次为版本更新，未获取到具体改动说明"。',
    '3. 说明是开发者写的提交信息或发布说明，请翻译成中文并讲清功能上意味着什么，',
    '   挑对用户有感知的几条讲，不要逐条翻译报流水账；明显只是"版本号提升"的略过。',
    '4. 出现技术术语时解释机制。',
    '5. 不要写"对你的影响"这类总结段，把变化讲清楚就够了。',
    '6. 不要输出一级标题、分隔线、数据来源，也不要写其它插件或待办。',
    '',
    `插件：${u.name}`,
    `版本：${u.from} → ${u.to}`,
    noteBlock,
  ].join('\n')
}

/**
 * 让模型写一条新增更新的播报段落。
 * @param llm - 模型客户端。
 * @param input - 单条更新的输入。
 * @returns Markdown 片段。
 */
export async function generateEntry(llm: LlmClient, input: EntryInput): Promise<string> {
  const body = stripImpact(await llm.complete(buildEntryPrompt(input)))
  if (body.trim() === '') throw new Error('模型返回空内容')
  return body.trim()
}

/**
 * 去掉模型爱加的"对你的影响"段落：它往往只是把上一句换个说法，用户要求剔除。
 * @param text - 模型输出。
 * @returns 去掉该段落后再收尾的文本。
 */
export function stripImpact(text: string): string {
  return text
    .split(/\n\s*\n/)
    .filter(paragraph => !/^(\*\*)?\s*对你的影响\s*(\*\*)?\s*[：:]/.test(paragraph.trim()))
    .join('\n\n')
    .trim()
}

/**
 * 把一条新段落接进当日播报：旧内容一字不动，只替换末尾的元信息。
 * @param existing - 已有的当天正文；没有则为 null。
 * @param date - 日期。
 * @param section - 新段落。
 * @param footer - 新的元信息。
 * @returns 完整正文。
 */
export function upsertEntry(existing: string | null, date: string, section: string, footer: string): string {
  const body = (existing ?? '').split('\n---\n').at(0)?.trim() ?? ''
  const parsed = sectionBlocks(body)
  const title = parsed.head.find(line => line.trim().startsWith('# '))?.trim() ?? broadcastTitle(date)
  const fresh = sectionNameOf(section.split('\n')[0] ?? '') ?? ''
  // 同一个插件只保留最新一段：旧格式的 `## 名：版本` 与更早的 `**名**：版本` 都按名字替换。
  const kept = parsed.blocks.filter(block => block.name !== fresh).map(block => block.text)
  return [title, ...kept, section.trim()].join('\n\n') + '\n\n' + footer.trim() + '\n'
}

/** 旧版播报里"没有说明"的固定说法；出现这些句子说明那段是旧内容，拿到真实说明后要重写。 */
const LEGACY_MARKERS = [
  '未获取到具体改动说明',
  '无法确认对应本次升级',
  '本次只记录版本变化',
  '本次未提供可确认对应该版本',
  '没有可归入本次版本的具体改动说明',
  '对你的影响',
]

/** 这段文字是不是旧版"没拿到说明"的写法。 */
export function isLegacySection(text: string): boolean {
  return LEGACY_MARKERS.some(marker => text.includes(marker))
}

/** 一行如果是段落标题，返回其中的插件名（`## 名：版本` 或 `**名**：版本`）。 */
function sectionNameOf(line: string): string | null {
  const bold = /^\*\*(.+?)\*\*[：:]/.exec(line.trim())
  if (bold !== null) return bold[1]?.trim() ?? null
  const heading = /^##\s+(.+?)[：:]/.exec(line.trim())
  if (heading !== null) return heading[1]?.trim() ?? null
  return null
}

/** 把正文按插件段落切开；标题之前的行放进 head。 */
function sectionBlocks(body: string): { head: string[], blocks: Array<{ name: string, text: string }> } {
  const head: string[] = []
  const blocks: Array<{ name: string, text: string }> = []
  for (const line of body.split('\n')) {
    const name = sectionNameOf(line)
    if (name !== null) {
      blocks.push({ name, text: line })
      continue
    }
    const last = blocks.at(-1)
    if (last === undefined) head.push(line)
    else last.text += '\n' + line
  }
  for (const block of blocks) block.text = block.text.trim()
  return { head, blocks }
}

/** 取某个插件当前在播报里的那一段；没有返回 null。 */
export function sectionOf(text: string, name: string): string | null {
  const body = text.split('\n---\n').at(0) ?? ''
  return sectionBlocks(body).blocks.find(block => block.name === name)?.text ?? null
}

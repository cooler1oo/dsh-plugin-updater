/**
 * 发布年龄豁免。
 *
 * DSH 会暂缓安装刚发布的插件版本。要让某个版本立刻可装，需要把它写进
 * profile 的 `pnpm-workspace.yaml` 里 `minimumReleaseAgeExclude` 列表。
 *
 * 关键约束：pnpm 对同一个包**只读第一条**匹配的排除行（pnpm#883）。因此
 * 必须把新版本合并进已有的同名行，用 ` || 版本` 的形式追加；另起一行无效。
 * 带引号的行要把版本加在引号**里面**。
 */

/** 注入点：把文件读写换掉，测试就不必碰真实配置。 */
export interface ConfigFile {
  read(): string
  write(content: string): void
}

/** 合并结果。 */
export interface MergeResult {
  /** 合并后的完整文本。 */
  content: string
  /** 是否真的改动了内容。 */
  changed: boolean
  /** 无法处理时的原因。 */
  reason?: string
}

/** 从排除行里取出 `name@version` 部分（去掉引号与 `||` 之后的内容）。 */
function lineHead(line: string): string | null {
  const match = /^\s*-\s*(.+?)\s*$/.exec(line)
  if (match === null) return null
  const raw = match[1]
  if (raw === undefined) return null
  const unquoted = raw.replace(/^['"]|['"]$/g, '')
  const [head] = unquoted.split('||')
  return head === undefined ? null : head.trim()
}

/**
 * 把目标版本合并进同名排除行；没有同名行时在列表末尾新增一行。
 * @param content - `pnpm-workspace.yaml` 的原文。
 * @param name - 包名。
 * @param version - 要加入的版本。
 * @returns 合并结果。
 */
export function mergeExemption(content: string, name: string, version: string): MergeResult {
  const lines = content.split(/\r?\n/)
  const anchor = lines.findIndex(line => line.trim() === 'minimumReleaseAgeExclude:')
  if (anchor < 0) {
    return { content, changed: false, reason: '配置里没有 minimumReleaseAgeExclude 列表' }
  }

  // 找出该列表的结束位置（下一个顶层键或文件末尾）。
  let listEnd = anchor + 1
  while (listEnd < lines.length) {
    const line = lines[listEnd]
    if (line === undefined) break
    const trimmed = line.trim()
    if (trimmed === '') { listEnd += 1; continue }
    if (!line.startsWith(' ') && !line.startsWith('\t')) break
    listEnd += 1
  }

  const inList = lines.slice(anchor + 1, listEnd)
  const matchIndex = inList.findIndex(line => {
    const head = lineHead(line)
    return head !== null && (head === `${name}@${version}` || head.startsWith(`${name}@`))
  })

  if (matchIndex >= 0) {
    const absolute = anchor + 1 + matchIndex
    const line = lines[absolute]
    if (line === undefined) return { content, changed: false, reason: '定位排除行失败' }
    const itemMatch = /^\s*-\s*(.+?)\s*$/.exec(line)
    const rawItem = itemMatch?.[1]?.replace(/^['"]|['"]$/g, '') ?? ''
    const existingVersions = rawItem
      .split('||')
      .map((part, idx) => {
        const trimmed = part.trim()
        return idx === 0 && trimmed.startsWith(`${name}@`) ? trimmed.slice(name.length + 1) : trimmed
      })
    if (existingVersions.includes(version)) return { content, changed: false }
    const quote = line.includes("'") ? "'" : (line.includes('"') ? '"' : null)
    if (quote !== null) {
      const closing = line.lastIndexOf(quote)
      lines[absolute] = `${line.slice(0, closing)} || ${version}${line.slice(closing)}`
    } else {
      lines[absolute] = `${line.trimEnd()} || ${version}`
    }
    return { content: lines.join('\n'), changed: true }
  }

  // 没有同名行：追加到列表最后一条真实条目之后，不要落到尾部空行下面。
  let insertAt = anchor + 1
  for (let i = anchor + 1; i < listEnd; i += 1) {
    const line = lines[i]
    if (line !== undefined && line.trim() !== '') insertAt = i + 1
  }
  // 带 @ 的包名在 YAML 里不能裸写（pnpm 会报 unexpected character: @ 并拒绝加载整个配置）。
  lines.splice(insertAt, 0, name.startsWith('@') ? `  - '${name}@${version}'` : `  - ${name}@${version}`)
  return { content: lines.join('\n'), changed: true }
}

/**
 * 对文件执行豁免合并。
 * @param file - 配置文件读写接口。
 * @param name - 包名。
 * @param version - 目标版本。
 * @returns 合并结果。
 */
export function applyExemption(file: ConfigFile, name: string, version: string): MergeResult {
  const result = mergeExemption(file.read(), name, version)
  if (result.changed) file.write(result.content)
  return result
}

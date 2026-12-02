/**
 * 自动化架构守卫脚本（ADR-0004）。
 *
 * 校验单向四层架构（shared ← domain ← infra ← app + client → shared）：
 * 1. 零循环依赖（含值导入、import type 与 export ... from）
 * 2. 零逆向跨层依赖
 * 3. shared 零外部依赖；domain 仅允许相对导入 ./* 与 ../shared/*，严禁任何外部裸模块与宿主模块
 * 4. client 仅允许依赖 shared 与同层，禁止导入 domain / infra / app
 * 5. src/ 下任意源码文件不超过 450 行
 * 6. src/ 根目录仅允许 index.ts 与 *.d.ts（禁止残留未分层源码或转发壳）
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join, posix, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/** 默认单文件最大行数。 */
export const DEFAULT_MAX_LINES = 450

/** 每层允许依赖的目标层集合（同层与向下层）。 */
const ALLOWED_LAYERS = {
  shared: new Set(['shared']),
  domain: new Set(['shared', 'domain']),
  infra: new Set(['shared', 'domain', 'infra']),
  app: new Set(['shared', 'domain', 'infra', 'app']),
  client: new Set(['shared', 'client']),
}

/** 递归收集目录下所有 .ts / .tsx 文件（返回相对 rootDir 的 POSIX 路径）。 */
function collectSourceFiles(rootDir, srcDir) {
  if (!existsSync(srcDir)) return []
  const out = []
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        walk(full)
      } else if (entry.isFile() && (entry.name.endsWith('.ts') || entry.name.endsWith('.tsx'))) {
        out.push(relative(rootDir, full).split('\\').join('/'))
      }
    }
  }
  walk(srcDir)
  out.sort()
  return out
}

/** 统计源码行数（按换行符计数，末尾换行不额外多算一行）。 */
function countLines(content) {
  if (content === '') return 0
  return content.replace(/\r?\n$/, '').split(/\r?\n/).length
}

/** 剥离块注释与行注释，避免注释里的示例代码触发误报。 */
function stripComments(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:\\])\/\/[^\n]*/g, '$1')
}

/** 提取文件中所有静态与动态 import / export ... from 的模块说明符（严格线性正则，避免回溯）。 */
function extractSpecifiers(source) {
  const clean = stripComments(source)
  const specifiers = []
  const patterns = [
    /(?:^|[;\n])\s*import\s+['"]([^'"]+)['"]/g,
    /(?:^|[;\n])\s*(?:import|export)\s+(?:type\s+)?(?:\*(?:\s+as\s+[$\w]+)?|\{[^}]*\}|[$\w]+)(?:\s*,\s*(?:\*\s+as\s+[$\w]+|\{[^}]*\}|[$\w]+))*\s+from\s+['"]([^'"]+)['"]/g,
    /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
  ]
  for (const re of patterns) {
    let match
    while ((match = re.exec(clean)) !== null) {
      if (match[1]) specifiers.push(match[1])
    }
  }
  return specifiers
}

/** 根据相对 rootDir 的路径判定所属架构层。 */
function layerOf(relPath) {
  const parts = relPath.split('/')
  if (parts[0] !== 'src') return 'other'
  const second = parts[1]
  if (second === 'shared' || second === 'domain' || second === 'infra' || second === 'app' || second === 'client') {
    return second
  }
  return 'root'
}

/** 把相对 import 说明符解析为存在于文件集合中的 POSIX 相对路径。 */
function resolveRelativeImport(fromRelPath, specifier, fileSet) {
  const baseDir = posix.dirname(fromRelPath)
  const rawTarget = posix.normalize(posix.join(baseDir, specifier))
  const candidates = [rawTarget]

  if (rawTarget.endsWith('.js')) {
    candidates.push(rawTarget.slice(0, -3) + '.ts', rawTarget.slice(0, -3) + '.tsx')
  } else if (rawTarget.endsWith('.jsx')) {
    candidates.push(rawTarget.slice(0, -4) + '.tsx', rawTarget.slice(0, -4) + '.ts')
  } else if (!rawTarget.endsWith('.ts') && !rawTarget.endsWith('.tsx')) {
    candidates.push(
      rawTarget + '.ts',
      rawTarget + '.tsx',
      posix.join(rawTarget, 'index.ts'),
      posix.join(rawTarget, 'index.tsx'),
    )
  }

  for (const candidate of candidates) {
    if (fileSet.has(candidate)) return candidate
  }
  return rawTarget
}

/** 检测有向图中的所有简单环，返回去重后的环路径列表。 */
function findCycles(files, graph) {
  const state = new Map() // 0=未访, 1=栈中, 2=完成
  const stack = []
  const seen = new Set()
  const cycles = []

  const dfs = (node) => {
    state.set(node, 1)
    stack.push(node)
    for (const next of graph.get(node) ?? []) {
      const nextState = state.get(next) ?? 0
      if (nextState === 1) {
        const idx = stack.indexOf(next)
        const cycleNodes = stack.slice(idx)
        // 按字典序最小节点归一化去重，避免同一个环重复报告。
        const minNode = [...cycleNodes].sort()[0]
        const minIdx = cycleNodes.indexOf(minNode)
        const rotated = [...cycleNodes.slice(minIdx), ...cycleNodes.slice(0, minIdx)]
        const key = rotated.join(' -> ')
        if (!seen.has(key)) {
          seen.add(key)
          cycles.push([...rotated, rotated[0]])
        }
      } else if (nextState === 0) {
        dfs(next)
      }
    }
    stack.pop()
    state.set(node, 2)
  }

  for (const file of files) {
    if ((state.get(file) ?? 0) === 0) dfs(file)
  }
  return cycles
}

/**
 * 扫描指定根目录下的 `src/`，执行全部架构守卫规则。
 *
 * @param {string} [rootDir=process.cwd()] - 待检查仓库根目录。
 * @param {{ maxLines?: number }} [options] - 可选阈值覆盖。
 * @returns {{ ok: boolean; scannedFiles: number; violations: Array<{ rule: string; file: string; message: string; target?: string }> }}
 */
export function checkArchitecture(rootDir = process.cwd(), options = {}) {
  const maxLines = options.maxLines ?? DEFAULT_MAX_LINES
  const srcDir = join(rootDir, 'src')
  const files = collectSourceFiles(rootDir, srcDir)
  const fileSet = new Set(files)
  const graph = new Map()
  const violations = []

  for (const file of files) {
    const fullPath = join(rootDir, file)
    if (!statSync(fullPath).isFile()) continue
    const content = readFileSync(fullPath, 'utf8')
    const lines = countLines(content)

    if (lines > maxLines) {
      violations.push({
        rule: 'max-lines',
        file,
        message: `文件共 ${lines} 行，超过上限 ${maxLines} 行`,
      })
    }

    const fromLayer = layerOf(file)
    if (fromLayer === 'root') {
      const parts = file.split('/')
      const allowedRootFile = parts.length === 2 && (parts[1] === 'index.ts' || parts[1].endsWith('.d.ts'))
      if (!allowedRootFile) {
        violations.push({
          rule: 'root-allowlist',
          file,
          message: 'src/ 根目录仅允许 index.ts 与 *.d.ts，其余源码必须归入 shared/domain/infra/app/client',
        })
      }
    }

    const specifiers = extractSpecifiers(content)
    const deps = []

    for (const specifier of specifiers) {
      if (!specifier.startsWith('.') && !specifier.startsWith('/')) {
        if (fromLayer === 'shared') {
          violations.push({
            rule: 'shared-no-external',
            file,
            target: specifier,
            message: `src/shared/ 禁止导入外部或宿主模块：${specifier}`,
          })
        } else if (fromLayer === 'domain') {
          violations.push({
            rule: 'domain-no-io',
            file,
            target: specifier,
            message: `src/domain/ 仅允许相对导入 ./* 与 ../shared/*，禁止导入外部或宿主模块：${specifier}`,
          })
        }
        continue
      }

      const target = resolveRelativeImport(file, specifier, fileSet)
      if (fileSet.has(target)) deps.push(target)

      const targetLayer = layerOf(target)
      if (fromLayer === 'client' && (targetLayer === 'domain' || targetLayer === 'infra' || targetLayer === 'app')) {
        violations.push({
          rule: 'client-boundary',
          file,
          target,
          message: `src/client/ 禁止导入 src/${targetLayer}/（${target}），仅允许依赖 src/shared/`,
        })
      } else if (fromLayer in ALLOWED_LAYERS && !ALLOWED_LAYERS[fromLayer].has(targetLayer)) {
        violations.push({
          rule: fromLayer === 'client' ? 'client-boundary' : 'layer-direction',
          file,
          target,
          message: `禁止跨层依赖：${fromLayer} (${file}) → ${targetLayer} (${target})`,
        })
      }
    }

    graph.set(file, deps)
  }

  for (const cycle of findCycles(files, graph)) {
    violations.push({
      rule: 'no-cycle',
      file: cycle[0],
      target: cycle[1],
      message: `检测到循环依赖：${cycle.join(' -> ')}`,
    })
  }

  return {
    ok: violations.length === 0,
    scannedFiles: files.length,
    violations,
  }
}

const isMain = process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)

if (isMain) {
  const targetDir = process.argv[2] ? resolve(process.argv[2]) : process.cwd()
  const result = checkArchitecture(targetDir)
  if (!result.ok) {
    console.error(`架构守卫未通过（共 ${result.violations.length} 项违规）：`)
    for (const v of result.violations) {
      console.error(`  [${v.rule}] ${v.file}: ${v.message}`)
    }
    process.exit(1)
  }
  console.log(`架构守卫通过：已检查 ${result.scannedFiles} 个源码文件，0 项违规。`)
}

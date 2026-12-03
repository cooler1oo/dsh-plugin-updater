# M2 调研：插件仓库 CHANGELOG.md 与 npm/本地包内变更日志格式与读取方案

- **关联工单**：[#52](https://github.com/cooler1oo/dsh-plugin-updater/issues/52)（父地图：[#50](https://github.com/cooler1oo/dsh-plugin-updater/issues/50)）
- **调研日期**：2026-12-03
- **调研范围**：`src/infra/changelog.ts` 现有实现、13 个真实 DSH 插件的 npm/GitHub 一手实测、`raw.githubusercontent.com` 实测、四大主流 CHANGELOG 工具一手源码与规范、本地 `node_modules` 与 `npmmirror` / `unpkg` / `jsDelivr` 读取方案。

---

## 0. 核心结论速览

| 维度 | 一手实测结论 | M2 设计建议 |
| --- | --- | --- |
| **GitHub `raw` `HEAD` 拉取** | `raw.githubusercontent.com/<owner>/<repo>/HEAD/<path>` 对 `main`、`master` 及自定义默认分支（如 `v1.x`）均直接返回 `200 OK`（无 302 重定向，`Cache-Control: max-age=300`）；路径**严格区分大小写**；无官方公开限流文档，社区实测约 5000 req/h/IP，无 `X-RateLimit-*` 头。 | 直接用 `HEAD`，**无需**轮询 `main`/`master`。同时必须提取 npm 元数据中的 `repository.directory`，对 monorepo 优先尝试 `<directory>/CHANGELOG.md` 再回退根目录 `CHANGELOG.md`。 |
| **DSH 插件真实分布**（13 个样本） | 11/13 有 GitHub 仓库（其中 3 个为 monorepo）；7/11 仓库有 `CHANGELOG.md`；**仅 3/13** 在 npm tarball 内打包了 `CHANGELOG.md`；`releases.atom` 固定上限 **10 条**。 | GitHub `CHANGELOG.md` 的覆盖率显著高于 npm 包内文件（7/13 vs 3/13），且能补齐跨超过 10 个版本的 `releases.atom` 截断缺口。 |
| **Markdown 版本段落解析** | 四大主流工具与真实 DSH 插件覆盖 `## [1.2.3] - date`、`## 1.2.3 — date`、`## 1.2.3 (date)`、`## [1.2.3](url) (date)`、`## v1.2.3`、`## 1.2.3`、`### 1.2.3` 及 Setext 标题（`5.3.0\n=====`）。 | 采用「**状态机跳过围栏代码块 + 严格锚定行首 SemVer 标题 + 剥离文末引用链接**」解析器；同步修复现有 `compareVersions` 将预发布版判为大于正式版的 bug。 |
| **本地 `node_modules` 读取** | DSH profile 下 `join(profileDir(), 'node_modules', name, ...)` 可直接读取（见 `src/infra/profile-file.ts`），但**仅包含当前已装版本（`from`），更新前不含目标版本（`to`）**。 | 仅适用于**更新完成后查看已装版本说明 / 离线降级兜底**，不能作为「更新前预览 `(from, to]` 变更」的主渠道。 |
| **npm 镜像 / CDN 读取** | npm 官方规则默认**不自动打包** `CHANGELOG.md`（仅默认含 `package.json`/`README`/`LICENSE`/`main`）；`unpkg`（大小写不敏感）与 `jsDelivr`（大小写敏感）可直接按版本号读包内文件；tarball 普遍 200KB–15.7MB。 | **不建议**为读变更日志专门下载整包 tarball（10/13 插件包内无此文件且单包可达 15MB）；可把 `cdn.jsdelivr.net/npm`（对国内网络友好）或 `unpkg` 作为「无 GitHub 仓库或 GitHub 不可达」的轻量级兜底，并可用 `cdn.jsdelivr.net/gh/<owner>/<repo>@HEAD/...` 作为 `raw.githubusercontent.com` 的镜像兜底。 |

---

## 1. 现状与真实 DSH 插件抽样实测

### 1.1 现有实现局限（`src/infra/changelog.ts`）

- 仅从 `${registry}/${encodeURIComponent(name)}/latest` 提取 `owner/repo`（**忽略了 `repository.directory`**），然后仅拉取 `https://github.com/${repo}/releases.atom`。
- 实测 GitHub `releases.atom` 最多只返回**最近 10 条 Release**：高频迭代插件（如 `billion-context`、`dsh-mobile-plugin`）跨越多版本更新时，旧区间会被截断；未发布 GitHub Release 但维护 `CHANGELOG.md` 的仓库则完全返回 `none`。
- 现有 `compareVersions()`（`src/infra/changelog.ts:82-90`）用 `a.split(/[.+-]/).map(part => Number(part) || 0)` 逐段比较，导致 `1.2.0-rc.1`（`[1,2,0,0,1]`）被误判为**大于** `1.2.0`（`[1,2,0]`），违反 SemVer 2.0.0 规范。

### 1.2 13 个真实 DSH 插件一手实测（2026-12-03）

对 npm 上检索到的 13 个真实 DSH 插件包，分别检查了 `registry.npmjs.org/<pkg>/latest` 元数据、tarball 根目录文件清单、`github.com/<repo>/releases.atom` 条数，以及 `raw.githubusercontent.com/<repo>/HEAD/...` 的 `CHANGELOG.md`：

| 包名 | 最新版 | GitHub 仓库 | `repository.directory` | `releases.atom` 条数 | GitHub `HEAD` 命中路径 | 标题样式样本 | tarball 内含 CHANGELOG | tarball 体积 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `@tt-a1i/archify-dsh` | `1.2.0` | `tt-a1i/archify` | `integrations/deepseek-harness` | 10 | `integrations/deepseek-harness/CHANGELOG.md` | `## 1.2.0 — 2026-11-23` | **是** (`package/CHANGELOG.md`) | 4.51 MB |
| `billion-context` | `0.1.218` | `ranxianglei/billion-context` | — | 10 | `CHANGELOG.md` | `## [Unreleased]` / Keep a Changelog | 否 | 15.75 MB |
| `billion-context-dsh` | `0.2.27` | *无* | — | — | — | — | 否 | 514 KB |
| `dsh-plugin-upgrader` | `1.10.0` | `zuwenyin/dsh-plugin-upgrader` | — | 10 | `CHANGELOG.md` | `## 1.12.0 — 2026-12-03` | **是** (`package/CHANGELOG.md`) | 213 KB |
| `dsh-plugin-guide` | `0.5.12` | `PerryLink/dsh-plugin-guide` | — | 10 | `CHANGELOG.md` | `## 0.5.8 — 2026-11-14` | 否 | 400 KB |
| `dsh-plugin-trim` | `0.5.11` | `Starlit-Sky-code/dsh-plugin-trim` | `packages/plugin-trim` | 9 | `CHANGELOG.md`（根目录） | `## [0.5.11] - 2026-11-29` | 否 | 252 KB |
| `dsh-plugin-debugging` | `0.8.3` | `dsh-plugin-lab/dsh-plugin-debugging` | — | 10 | 无 | — | 否 | 411 KB |
| `dsh-mobile-plugin` | `0.5.157` | `WNLUO/dsh-mobile-plugin` | — | 10 | 无 | — | 否 | 2.50 MB |
| `@stardustlc/dsh-updates` | `0.2.11` | `STARDUSTLC666/dsh-suite` | `packages/updates` | 10 | `packages/updates/CHANGELOG.md` | `## 0.2.11 (2026-11-28)` | **是** (`package/CHANGELOG.md`) | 46 KB |
| `@kadaliao/dsh-archify` | `0.4.5` | `kadaliao/dsh-archify` | — | 0 | 无 | — | 否 | 2.22 MB |
| `dsh-cloudflare-access` | `2.0.0` | `Luawig/dsh-cloudflare-access` | — | 3 | `CHANGELOG.md` | `## Unreleased` / `## 2.0.0` | 否 | 27 KB |
| `dsh-diagram-gallery` | `0.2.0` | *无* | — | — | — | — | 否 | 4.49 MB |
| `dsh-plugin-book-deconstruct` | `1.3.1` | `zmz123612/dsh-plugin-book-deconstruct` | — | 0 | 无 | — | 否 | 980 KB |

**关键洞察**：
1. **Monorepo 路径分化**：`@tt-a1i/archify-dsh` 和 `@stardustlc/dsh-updates` 的 `CHANGELOG.md` 位于 `repository.directory` 下，而 `dsh-plugin-trim` 虽然声明了 `directory: "packages/plugin-trim"`，其 `CHANGELOG.md` 仍在仓库根目录。因此必须**先试 `<directory>/<file>`，再回退根目录 `<file>`**。
2. **CHANGELOG 与 npm 版本可能存在轻微漂移**：如 `dsh-plugin-upgrader` npm `latest` 为 `1.10.0`，但仓库 `HEAD` 已有 `1.12.0`；`dsh-plugin-guide` npm `latest` 为 `0.5.12`，仓库 `CHANGELOG.md` 停留在 `0.5.8`。解析器按 `(from, to]` 过滤时，高于 `to` 的版本自然被忽略，不会误报未发布内容。

---

## 2. 问题一：GitHub 仓库 `CHANGELOG.md` 无 Token 获取方案

### 2.1 `HEAD` 引用实测行为

使用 `raw.githubusercontent.com/<owner>/<repo>/HEAD/<path>` 对三种默认分支仓库实测（2026-12-03）：

| 仓库 | 默认分支 | 请求 URL | HTTP 状态 | `Cache-Control` | 是否重定向 | `ETag` 与显式默认分支一致 |
| --- | --- | --- | --- | --- | --- | --- |
| `cooler1oo/dsh-plugin-updater` | `main` | `.../HEAD/CHANGELOG.md` | `200 OK` | `max-age=300` | 否 | 是 |
| `expressjs/express` | `master` | `.../HEAD/History.md` | `200 OK` | `max-age=300` | 否 | 是 |
| `axios/axios` | `v1.x` | `.../HEAD/CHANGELOG.md` | `200 OK` | `max-age=300` | 否 | 是 |

**结论**：`HEAD` 直接指向仓库默认分支，无需消耗额外请求去猜 `main` / `master` / `v1.x`。

### 2.2 文件名与大小写敏感性

实测 `raw.githubusercontent.com` **严格区分大小写**：
- `cooler1oo/dsh-plugin-updater/HEAD/CHANGELOG.md` → `200 OK`；`.../HEAD/changelog.md` → `404 Not Found`
- `expressjs/express/HEAD/History.md` → `200 OK`；`.../HEAD/HISTORY.md` → `404 Not Found`

**建议候选清单（严格收敛，避免请求放大）**：
- 若存在 `repository.directory`：先探测 `${dir}/CHANGELOG.md`（绝大多数 monorepo 工具如 Changesets / Release Please 固定生成全大写 `CHANGELOG.md`）。
- 根目录按命中率排序：`CHANGELOG.md` → `changelog.md` → `HISTORY.md`（若需兼容 Express 系可再加 `History.md`）。
- 单个包最多发起 3–4 次探测，且按需触发（**仅在 `releases.atom` 未命中或区间不完整时，或用户点击展开更新说明时触发**），并对每个 `(name, target)` 做内存/磁盘短缓存。

### 2.3 限流与国内网络可达性风险

- **限流**：GitHub 官方文档仅说明 `raw.githubusercontent.com` 提供原始文件访问（[Repository limits - GitHub Docs](https://docs.github.com/en/repositories/creating-and-managing-repositories/repository-limits)），并未公开具体配额（见 [github/docs#8031](https://github.com/github/docs/issues/8031)）。实测响应头不包含 `X-RateLimit-*`。社区在共享出口 IP（如 CI 环境）观测到约 **5,000 次/小时/IP** 的隐性阈值，远高于单个桌面用户的插件检查频次（几十个插件、按需查看）；但需避免在后台定时全量扫描时对所有插件并发轮询多个文件名。
- **国内网络可达性**：`raw.githubusercontent.com` 在中国大陆部分网络环境下常发生 DNS 污染或连接超时。实测 `https://cdn.jsdelivr.net/gh/<owner>/<repo>@HEAD/CHANGELOG.md` 返回 `200 OK`（`Cache-Control: public, max-age=604800, s-maxage=43200`，即边缘缓存 12 小时）。当 `raw.githubusercontent.com` 发生网络超时/连接失败（非 404）时，可用 `cdn.jsdelivr.net/gh/<owner>/<repo>@HEAD/<path>` 作为同源镜像兜底。

---

## 3. 问题二：主流 Markdown 变更日志格式与 `(from, to]` 解析规则

### 3.1 四大主流规范/工具的一手标题模式

| 规范 / 工具 | 一手来源 | 版本标题模式 | 段落子标题 | 特殊边界 |
| --- | --- | --- | --- | --- |
| **Keep a Changelog (1.1.0 / 2.0.0)** | [keepachangelog.com/en/1.1.0/](https://keepachangelog.com/en/1.1.0/)；[keep-a-changelog/CHANGELOG.md](https://raw.githubusercontent.com/olivierlacan/keep-a-changelog/HEAD/CHANGELOG.md) | `## [1.1.2] - 2024-09-27`、`## [2.0.0] - 2026-06-07`、`## [1.0.0] - 2024-01-01 [YANKED]` | `### Added` / `Changed` / `Deprecated` / `Removed` / `Fixed` / `Security` | 顶部有 `## [Unreleased]`；文末有 `[1.1.2]: https://...` 引用链接定义块 |
| **Changesets** | [get-changelog-entry.ts:L111,L132](https://raw.githubusercontent.com/changesets/changesets/HEAD/packages/apply-release-plan/src/get-changelog-entry.ts)；[@changesets/cli CHANGELOG.md](https://github.com/changesets/changesets/blob/main/packages/cli/CHANGELOG.md) | ``## ${release.newVersion}``（如 `## 3.1.0`、`## 1.0.0-next.2`） | `### Major Changes` / `Minor Changes` / `Patch Changes` | 无日期、无 `v` 前缀、无方括号；首行常为 `# @scope/pkg` |
| **Conventional Changelog** | [conventional-changelog-angular/CHANGELOG.md](https://github.com/conventional-changelog/conventional-changelog/blob/master/packages/conventional-changelog-angular/CHANGELOG.md) | `## [9.4.0](https://.../compare/...) (2026-08-18)`；旧版 preset 对 patch 版本用 `### [1.2.3](...) (date)` | `### Features` / `### Bug Fixes` / `### BREAKING CHANGES` | 版本号在 Markdown 链接文本中；`##` 与 `###` 可能混用 |
| **Release Please** | [src/updaters/changelog.ts:L22](https://raw.githubusercontent.com/googleapis/release-please/HEAD/src/updaters/changelog.ts)；[release-please/CHANGELOG.md](https://raw.githubusercontent.com/googleapis/release-please/HEAD/CHANGELOG.md) | 同 Conventional Changelog；其源码自带版本头正则 `const DEFAULT_VERSION_HEADER_REGEX = '\n###? v?[0-9[]'` | `### Features` / `### Bug Fixes` | 同上；也支持 `## v1.2.3` 形式 |
| **真实 DSH 插件 & 社区变体** | 1.2 节实测 + `axios` / `expressjs/express` | `## 1.2.0 — 2026-11-23`（长破折号 `—`）、`## 0.2.11 (2026-11-28)`、`## v1.21.0 — October 21, 2026`、`## 2.0.0`、Setext 标题 `5.3.0\n=====` | 自由（中英文均有） | 含 `\r\n` CRLF 换行；中文或英文 `## Unreleased` |

### 3.2 准确截取 `(from, to]` 且避免误匹配正文的设计

**核心原则**：绝不能在全文直接做正则 `match`，必须逐行扫描并维护最小状态机。

1. **统一换行**：先 `text.replace(/\r\n?/g, '\n')` 处理 Windows/CRLF 文件（实测 `axios` 即为 `\r\n`）。
2. **跳过围栏代码块**：维护 `inFence` 状态，遇到行首 `^(\`\`\`|~~~)` 切换状态；在代码块内部忽略所有标题匹配。
3. **严格锚定版本标题（不误匹配正文与分类子标题）**：
   - **ATX 版本标题**（限定 1–3 级 `#`，且版本号必须紧跟在标题起始位置，不允许前面出现任意英文/中文词，从而天然排除 `### Added`、`### Fix bug in v1.2.3`、`### Upgrade Node to 20.10.0`）：
     ```ts
     // 匹配如：
     // ## [1.2.3] - 2026-11-23
     // ## [1.2.3](https://...) (2026-11-23)
     // ### v1.2.3-rc.1 — 2026-11-23
     // ## @scope/pkg@1.2.3
     // ## 1.2.3
     const ATX_VERSION_RE =
       /^#{1,3}\s+(?:\[)?(?:(?:@[a-z0-9._-]+\/)?[a-z0-9._-]+@)?v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)(?:\](?:\([^)]*\))?)?(?=$|\s|[-–—:(/\[])/i
     ```
   - **Unreleased 边界标题**（用于正确截断下方版本，自身不作为版本产出）：
     ```ts
     const UNRELEASED_RE = /^#{1,3}\s+\[?unreleased\]?(?=$|\s|[-–—:(])/i
     ```
   - **Setext 版本标题（可选兼容）**：当当前行匹配 `^v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)(?:\s|$|[/—–-])` 且下一行匹配 `^={3,}\s*$` 或 `^-{3,}\s*$` 时视为版本标题（兼容 `expressjs/express` 等 `History.md`）。
4. **分段切分规则**：
   - 每个命中的版本标题或 `Unreleased` 标题开启新段，同时结束上一段。
   - **同级/高级非版本标题终止规则**：仅当遇到与当前版本标题**级别相同或更高**的非版本标题（例如版本是 `## 1.2.0`，后方出现 `## Footnotes` 或 `# Appendix`）时也终止当前段；而 `### Added` / `### Bug Fixes` 级别低于 `##`，自然归属当前版本正文。
   - 若版本本身是 `### 1.2.3`（旧版 Conventional Changelog 的 patch 标题），其后的 `#### Bug Fixes` 归属该段，遇到下一个 `##` 或 `###` 版本标题时终止。
5. **剥离文末 Markdown 引用链接定义**：
   - Keep a Changelog 末尾常附带 `[1.2.3]: https://github.com/.../compare/...` 列表。清洗每段正文时移除匹配 `/^\[[^\]]+\]:\s+https?:\/\/\S+\s*$/gm` 的独立定义行，防止污染最早一个版本的正文。
6. **精确 SemVer 2.0.0 区间过滤 `(from, to]`**：
   - 将版本拆分为 `[major, minor, patch, prereleaseParts]`，按 SemVer 2.0.0 §11 比较：无预发布标识 > 有预发布标识；预发布标识逐段比较（纯数字按数值，含字母按字典序，数字 < 非数字）；忽略 `+build` 元数据。
   - 仅保留满足 `compareSemver(ver, from) > 0 && compareSemver(ver, to) <= 0`（无 `from` 时仅取 `ver === to`）的段落，并按版本号降序输出，适配现有 `ReleaseNote[]` 契约。

---

## 4. 问题三：npm / 本地包内变更日志兜底方案

### 4.1 本机 `node_modules/<pkg>/CHANGELOG.md` 的可行性与边界

- **目录结构可行**：核对 `src/infra/profile-file.ts:146-149` 与 `src/infra/pnpm-update.ts:108-114`，DSH 桌面端在 `<profileDir>/node_modules/<pkg>/` 下存在直接依赖包目录（带 scope 的包如 `@tt-a1i/archify-dsh` 为 `node_modules/@tt-a1i/archify-dsh/`，pnpm 通过软链指向 `.pnpm` store，Node `fs.readFileSync` 会透明跟随软链；直装通道则是直接解压到该目录）。可复用 `safePackageDir(dir, name)` 防止路径穿越。
- **核心局限（必须明确区分场景）**：
  1. **版本错位**：用户在「待更新列表」点开更新说明时，目标版本 `to` **尚未安装**，本机 `node_modules/<pkg>/CHANGELOG.md` 里只有旧版本 `<= from` 的记录，**不可能包含 `(from, to]` 的新版本说明**！
  2. **包内缺失率高**：npm 官方 [`package.json` 文档](https://docs.npmjs.com/files/package.json/) 明确规定，无论 `files` 白名单如何配置，npm 仅强制包含 `package.json`、`README`、`LICENSE`/`LICENCE` 与 `main` 入口文件，**不会自动包含 `CHANGELOG.md`**。1.2 节实测中 13 个真实 DSH 插件仅有 3 个（23%）在 npm 包内保留了 `CHANGELOG.md`。
- **定位结论**：本地 `node_modules/<pkg>/CHANGELOG.md` **不适合作为更新前预览 `(from, to]` 的数据源**，但适合作为「**更新完成后的历史记录查看 / 离线环境下查看已装版本说明**」的零延迟本地兜底。

### 4.2 远端 npm 包内读取方案对比（npm 镜像 tarball vs jsDelivr vs unpkg）

| 方案 | 访问示例 | 离线/私有源/镜像兼容 | 国内网络可达性 | 带宽与延迟 | 大小写敏感 | 适用评价 |
| --- | --- | --- | --- | --- | --- | --- |
| **用户配置 registry 的 tarball**（如 `registry.npmmirror.com`） | `${registry}/${pkg}/-/${base}-${ver}.tgz`（实测 npmmirror 支持 `/{pkg}/{ver}` 返回 `dist.tarball`） | **最佳**：完全遵循 `readRegistry()`，兼容企业私服与国内镜像 | **极佳**（npmmirror 国内直连） | **差**：必须下载完整 `.tgz`（实测 27KB–15.75MB）再解压查找，而 77% 的包里根本没有 `CHANGELOG.md` | N/A（解压后可不区分大小写匹配） | **不推荐作为常规兜底**；若未来直装通道已下载 tarball，可顺手在内存中提取，否则仅应在 `unpackedSize` 或 `Content-Length` 极小（如 `< 512KB`）时才考虑。 |
| **jsDelivr npm CDN** | `https://cdn.jsdelivr.net/npm/<pkg>@<ver>/CHANGELOG.md`（及目录 API `https://data.jsdelivr.com/v1/packages/npm/<pkg>@<ver>`） | **差**：仅同步公共 npm 官方源，不支持私有源与自定义镜像 | **较好**（多 CDN 含近中国节点，[jsdelivr.com](https://www.jsdelivr.com/)） | **极佳**：单文件直读，版本锁定后长期缓存（`max-age=31536000`） | **严格区分**（实测 `changelog.md` 返回 404） | **推荐作为无 GitHub 仓库或 GitHub 不可达时的轻量兜底**；支持 scoped 包（如 `@tt-a1i/archify-dsh@1.2.0`）。 |
| **UNPKG** | `https://unpkg.com/<pkg>@<ver>/CHANGELOG.md`（及 `?meta` 目录清单，[unpkg.com/guides](https://unpkg.com/guides)） | **差**：仅公共 npm 官方源 | **一般/偶发超时**（Cloudflare 节点，国内波动较大） | **极佳**：单文件直读，实测 `max-age=31536000` | **不区分大小写**（实测 `changelog.md` 返回 200） | 可作为 jsDelivr 之后的次级 CDN 备选，但不宜作为首选（国内稳定性弱于 jsDelivr）。 |

---

## 5. 推荐的 M2 多源兜底链路与工程落地建议

综合命中率、网络成本、国内可用性与隐私/镜像兼容性，建议 M2 的 `ChangelogClient` 按以下优先级串行降级（遇到首个产出非空 `(from, to]` 区间的结果即短路返回）：

1. **源 1：GitHub `releases.atom`（现有主源）**
   - `https://github.com/<owner>/<repo>/releases.atom`
   - 优点：发布者手写摘要质量高，不依赖 `CHANGELOG.md` 格式。
   - **改进点**：若 `(from, to]` 区间内有命中但 `releases.atom` 返回满 10 条且最早一条仍晚于 `from`（疑似截断），可继续走源 2 补齐或优先用源 2 完整区间。
2. **源 2：GitHub `raw.githubusercontent.com` `CHANGELOG.md`（新增主力兜底）**
   - 从 npm 元数据同时提取 `repo` 与 `directory`（如 `integrations/deepseek-harness`）。
   - 使用 `HEAD` 引用，候选路径顺序：
     1. 若有 `directory`：`${directory}/CHANGELOG.md`
     2. 根目录：`CHANGELOG.md` → `changelog.md` → `HISTORY.md`
   - 若 `raw.githubusercontent.com` 发生**网络错误/超时**（非 HTTP 404），自动切换到同路径的 `https://cdn.jsdelivr.net/gh/<owner>/<repo>@HEAD/<path>` 重试一次（解决国内直连 `raw.githubusercontent.com` 失败问题）。
3. **源 3：npm CDN 包内 `CHANGELOG.md`（轻量次级兜底）**
   - 仅在前两步均未命中（例如包未填写 `repository` 字段，或目标版本只在 npm 发布而仓库未推送）时触发：
   - 依次探测 `https://cdn.jsdelivr.net/npm/<pkg>@<target>/CHANGELOG.md` → `https://unpkg.com/<pkg>@<target>/CHANGELOG.md`（利用 unpkg 大小写不敏感特性，单次请求即可覆盖 `changelog.md` / `Changelog.md`）。
   - 若检测到用户配置了非公共私有 registry（非 `registry.npmjs.org` 且非 `registry.npmmirror.com`），跳过公共 CDN 以免泄漏私有包名。
4. **源 4：本机 `node_modules/<pkg>/CHANGELOG.md`（仅限已装版本查看 / 离线模式）**
   - 仅当请求的 `target` 等于本机 `installedVersion(profileDir, name)` 时启用（例如在「更新历史」页查看已安装版本的更新说明，或离线回退查看）。
   - 用 `safePackageDir` + 不区分大小写扫描根目录 `CHANGELOG.md` / `HISTORY.md`。

### 对 `ChangelogResult` 契约的最小影响建议

- 可保持 `releases: ReleaseNote[]` 数据结构不变（将 `CHANGELOG.md` 截取出的每个版本段映射为 `{ tag: version, title: heading, body }`），或在 `kind` 上扩展 `'releases' | 'changelog' | 'none'` 以便 UI 标注来源（如「来自 GitHub Releases」/「来自仓库 CHANGELOG.md」/「来自 npm 包内 CHANGELOG.md」）。
- 同步修复 `src/infra/changelog.ts` 中 `compareVersions` 的 SemVer 预发布版本比较逻辑，并把解析与版本比较下沉为 `src/domain/` 下的纯函数模块（符合 PR #49 的分层架构约定），便于单元测试覆盖 Keep a Changelog / Changesets / Conventional Changelog / Release Please / Setext / 代码块干扰等全部样例。

---

## 6. 参考来源（一手资料）

1. GitHub Docs — *Repository limits* (`raw.githubusercontent.com`): https://docs.github.com/en/repositories/creating-and-managing-repositories/repository-limits
2. GitHub Docs Issue #8031 — *Document raw.githubusercontent.com*: https://github.com/github/docs/issues/8031
3. Keep a Changelog 1.1.0 规范 & 2.0.0 变更记录: https://keepachangelog.com/en/1.1.0/ 与 https://raw.githubusercontent.com/olivierlacan/keep-a-changelog/HEAD/CHANGELOG.md
4. Changesets 一手源码 (`get-changelog-entry.ts`): https://raw.githubusercontent.com/changesets/changesets/HEAD/packages/apply-release-plan/src/get-changelog-entry.ts
5. Conventional Changelog 实际产出 (`conventional-changelog-angular/CHANGELOG.md`): https://github.com/conventional-changelog/conventional-changelog/blob/master/packages/conventional-changelog-angular/CHANGELOG.md
6. Release Please 一手源码 (`src/updaters/changelog.ts`): https://raw.githubusercontent.com/googleapis/release-please/HEAD/src/updaters/changelog.ts
7. npm Docs — *package.json `files` field*: https://docs.npmjs.com/files/package.json/
8. UNPKG 官方指南: https://unpkg.com/guides
9. jsDelivr 官网与 npm Package API: https://www.jsdelivr.com/ 与 https://data.jsdelivr.com/v1/packages/npm/@tt-a1i/archify-dsh@1.2.0
10. 本仓库源码：`src/infra/changelog.ts`、`src/infra/profile-file.ts`、`src/infra/pnpm-update.ts`、`src/shared/types.ts`

# 本项目长期记忆（仅限本目录）

本目录是 **DSH 插件更新台（dsh-plugin-updater）** 的开发仓库。

## 项目定位

开发一个可视化 DSH 插件，取代旧的黑箱看门狗机制。插件负责：定时检测本机 DSH 插件的可更新项、按批次与插件策略/大版本护栏安全执行更新（含发布年龄豁免、市场通道与直装兜底、bundle-in-use 批量重启链路）、在 DSH 内提供可视化控制台（概览与实时日志 / 列表与成功记录 / 设置与策略管理 / 诊断与稳定性画像）。

## 当前架构原则与产品决策

- **角色与自动化**：可视化控制台，自动更新为主，默认打开；所有全局配置项通过 `ConfigStore` 统一校验、归一化与落盘（共 10 项：基础 6 项 + 高级 4 项），非法值保留原值且前端自动回弹。
- **插件更新策略与大版本护栏**：
  - 按插件粒度的策略（`manualOnly`、`skipVersion`、`approvedMajorVersion`、`stabilityDismissedAt`）独立存于 `policies.json`（不污染 `config.json`），由 `PolicyRepository` 统一管理内存视图、快照对账、更新成功收口与落盘；
  - 后台自动巡查与手动「全部更新」跳过受限策略项及未放行的跨主版本更新（仅当主版本号第一位严格升高时拦截），**不写刷屏跳过历史**，且在 `maybeAutoRestartAfterBatch` 中排除拦截项，避免卡死自动重启；`stabilityDismissedAt` 仅用于抑制低稳定性建议，不计入受限策略且不阻塞批量更新；
  - 单条手动更新（`POST /update`）可突破 `manualOnly`/`skipVersion`，跨大版本未带 `confirmMajor: true` 时返回 `requiresMajorConfirm: true`，确认后按目标主版本落盘放行并在装上后自动清理 `approvedMajorVersion` 与失效的 `skipVersion`。
- **历史记录上限与保留期解耦**：日常完全按配置保留期（7–365 天，默认 14 天）清理，取消原 200 条硬截断，仅保留 `HISTORY_SAFETY_LIMIT = 5000` 条安全兜底上限防止磁盘无限膨胀；支持当日调小保留期即时裁剪。
- **零 Windows 系统通知红线**：全插件严禁弹 Windows 系统级 Toast / 托盘通知；统一采用 DSH 窗口左上角内置悬浮推送卡片 + 侧栏红点 + 面板顶部告警卡，并砍掉工作日/周末差异化活动时段（保留单一活动时段 + 持久化临时勿扰 2 小时，M3 落地，详见 `docs/adr/0005-in-app-notifications.md`）。
- **深调度模块（`UpdateScheduler`）**：将单条更新、整批更新、策略与大版本门控、手动与自动互斥、30 分钟失败冷静期、活动时段门控、分阶段重启推进收拢为单一深模块；生产入口 `src/index.ts` 与端到端假宿主 `scripts/e2e-host.mjs` 共用同一套调度实现。
- **手动与自动重启解耦**：
  - 手动单条更新、手动「全部更新」、直装回退登记 `mode = 'manual'` 重启待办，**绝不自动重启**，由顶部待重启卡片的「立即重启 DSH」一键按钮（二次确认）触发；
  - 后台自动更新批次登记 `mode = 'auto'`，整批可更新插件全部装完后统一触发一次重启（受 `allowRestart`、活动时段、`restartWhenIdleOnly` 约束）；
  - 分阶段收尾：重启前门控仅作用于 `pending` 阶段；一旦跨过重启边界进入 `relaunching`/`updating`/`reenabling`，收尾与整批插件重新启用无条件完成。
- **批量重启状态**：`restart-state.json` 支持记录整批待重启插件（向后兼容旧版单包文件），重启后全部自动恢复启用；前端顶部卡片按真实状态展示「等手动重启」「等对话结束自动重启」「重启中」「重启或收尾失败（带重试与忽略清除）」。
- **优先直装占用短路**：开启 `preferDirect` 且直装失败命中文件占用（`restart`）时，直接记为 `restart-required` 并登记重启待办，不再回退调用市场通道。
- **多源更新说明与两页分工**：`src/domain/changelog-parser.ts` 负责 Atom 与多格式 Markdown 状态机解析及严格 SemVer 2.0 `(from, to]` 区间过滤（单条正文上限 `MAX_RELEASE_BODY = 1000`）；`src/infra/changelog.ts` 按 4 级顺序降级（`github-release` → `repo-changelog` → `npm-cdn` → `local-package`）拉取并标注 `source`；第一页「实时日志」支持按插件/状态筛选、日期定位联动分页、脱敏 `.md` 一键导出与展开查看带来源标注的发布说明；第二页「更新成功记录」支持按插件筛选，仅保留版本号变更、本地时间与合法可回退下拉。
- **稳定性画像与脱敏综合诊断包**：`src/shared/stability.ts` 基于近 30 天记录统计有效更新/成功/失败/回退与成功率（排除排队、跳过与回退操作本身），失败 ≥ 3 或回退 ≥ 1 判定低稳定性，支持一键转仅手动或写入 `stabilityDismissedAt` 忽略（新异常自动复现）；诊断页通过 `src/shared/diagnostics-export.ts` 一键导出经 `redactSensitivePaths` 将本机用户名脱敏为 `<USER>` 的综合诊断包 Markdown。
- **单一数据源与统一回退**：移除 `UpdaterState` 历史浅镜像，路由直接读取 `HistoryRepository`；异常自动回退与手动回退统一收口到 `src/app/rollback.ts` 的 `RollbackController`，按 7 天窗口规则过滤入口、排除回退记录本身，直装回退写入「重启 DSH 后生效」并挂出手动重启待办。
- **本地数据与仓库边界**：所有运行数据（`config.json`、`policies.json`、`history.json`、`pending-update.json`、`restart-state.json`、`logs/host.log`、`web-port.txt`）仅存本机数据目录，不进 Git 仓库。仓库 `cooler1oo/dsh-plugin-updater` 仅保留插件源码、测试与文档；暂缓或远期需求统一收纳至 `docs/功能池.md`。

## 真实模块结构

采用单向四层高内聚低耦合架构（`shared ← domain ← infra ← app`，`client → shared`，详见 `docs/adr/0004-layered-architecture.md`），共 57 个源码文件，`src/` 根目录仅保留 `index.ts` 与 `host-shims.d.ts`：

- `src/shared/`（零外部依赖）：`types.ts`、`config.ts`（10 项纯配置规格与活动时段判定）、`policy.ts`（插件策略模型、semver/主版本判定、大版本护栏、稳定性忽略时间戳与概览拆分统计）、`failure-rules.ts`（共享失败码表与纯分类规则）、`failure-messages.ts`（中文失败短语表）、`rollback-policy.ts`（7 天回退窗口纯策略）、`history-export.ts`（更新记录筛选、`<USER>` 路径脱敏与 Markdown 导出）、`stability.ts`（近 30 天插件稳定性画像）、`diagnostics-export.ts`（脱敏综合诊断包 Markdown 构建）、`views.ts`（待办状态投影与重启项提取）。
- `src/domain/`（纯业务逻辑，白名单仅允许相对导入 `./*` 与 `../shared/*`，严禁任何外部或宿主模块）：`changelog-parser.ts`（Atom/Markdown 多格式更新说明解析与 SemVer `(from, to]` 区间筛选）、`detector.ts`、`exemption.ts`、`failure.ts`、`history.ts`（`HistoryRepository` 与 `HISTORY_SAFETY_LIMIT = 5000`）、`policy.ts`（`PolicyRepository`）、`deferred.ts`、`restart-machine.ts`、`rollback.ts`（纯回退策略与自动回退判定）、`state.ts`（`UpdaterState`）。
- `src/infra/`（全部文件系统/网络/子进程 I/O）：`storage.ts`、`config-store.ts`（`ConfigStore`）、`policy-store.ts`（`policies.json` 原子存储）、`history-store.ts`、`deferred-store.ts`、`log.ts`、`market.ts`、`pnpm-update.ts`、`profile-file.ts`、`host-actions.ts`、`changelog.ts`（4 级多源降级更新说明客户端）。
- `src/app/`（应用编排与接口装配）：`adapters.ts`、`updater.ts`、`repair.ts`、`rollback.ts`（`RollbackController`）、`update-flow.ts`、`deferred-coordinator.ts`、`scheduler.ts`（`UpdateScheduler`）、`routes.ts`（13 条同源回环 HTTP 路由）。
- `src/index.ts`：Cordis 插件纯装配入口，组装四层依赖、挂载路由与定时巡查。
- `src/client/`（React 四标签前端，仅允许依赖 `src/shared/`）：`index.tsx`、`view.tsx`、`overview-tab.tsx`、`list-tab.tsx`、`diagnostics-tab.tsx`、`stability-panel.tsx`、`settings-tab.tsx`、`form-controls.tsx`、`pager.tsx`、`live-log.tsx`、`success-records.tsx`、`restart-card.tsx`、`api.ts`、`format.ts`、`styles.ts`、`dsh-shims.d.ts`。
- `scripts/check-arch.mjs`：自动化架构守卫（`npm run arch` / `npm run check` 门禁），校验零循环依赖、零逆向跨层、白名单层隔离、单文件 ≤ 450 行与 `src/` 根目录白名单（57 个源码文件 0 违规）。
- `scripts/e2e-host.mjs` & `scripts/e2e-run.mjs`：复用 `UpdateScheduler` 与 `createChangelogClient` 的自动化端到端测试宿主与 16 项全链路校验（327 条单元测试 + 13 条路由冒烟 + 16/16 E2E）。

## 关键技术依据（查证过）

- **检测**：读 `/dsh-market/update-notifications`，按「已装版本 ≠ 可装版本」计数并把 `heldUpdate` 算入（v1 summary 有 30 分钟缓存且隐藏暂缓版）。
- **发布年龄豁免**：合并进 `pnpm-workspace.yaml` 同名现有行，用 `" || 版本"` 追加；pnpm 只读第一行，带 `@` 的包名必须加引号。
- **bundle-in-use**：宿主 `removeBundle`/`updateBundle` 遇 fiber 引用即拒绝，没有进程内释放办法，必须通过停用 → 重启 → 更新 → 重新启用完成。
- **宿主上下文约束**：`ctx.webServer` 端口必须在挂载阶段读取缓存，请求阶段异常统一兜底返回 500 JSON。

## 工作约定

- 向小白用户解释术语，保持客观理性；常规技术实现自主决策，重大方向/数据移除/产品决策先问用户。
- 领域术语以 `GLOSSARY.md` 为准；历史初版规格见 `docs/规格-插件更新台.md`（已归档）。
- 本记忆只属于本项目，不是全局长期记忆。

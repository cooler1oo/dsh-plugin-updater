# 本项目长期记忆（仅限本目录）

本目录是 **DSH 插件更新台（dsh-plugin-updater）** 的开发仓库。

## 项目定位

开发一个可视化 DSH 插件，取代旧的黑箱看门狗机制。插件负责：定时检测本机 DSH 插件的可更新项、按批次执行更新（含发布年龄豁免、市场通道与直装兜底、bundle-in-use 批量重启链路）、在 DSH 内提供可视化控制台（概览与实时日志 / 列表与成功记录 / 设置 / 诊断）。

## 当前架构原则与产品决策

- **角色与自动化**：可视化控制台，自动更新为主，默认打开；所有配置项通过 `ConfigStore` 统一校验、归一化与落盘（共 10 项：基础 6 项 + 高级 4 项），非法值保留原值且前端自动回弹。
- **深调度模块（`UpdateScheduler`）**：将单条更新、整批更新、手动与自动互斥、30 分钟失败冷静期、活动时段门控、分阶段重启推进收拢为单一深模块；生产入口 `src/index.ts` 与端到端假宿主 `scripts/e2e-host.mjs` 共用同一套调度实现。
- **手动与自动重启解耦**：
  - 手动单条更新、手动「全部更新」、直装回退登记 `mode = 'manual'` 重启待办，**绝不自动重启**，由顶部待重启卡片的「立即重启 DSH」一键按钮（二次确认）触发；
  - 后台自动更新批次登记 `mode = 'auto'`，整批可更新插件全部装完后统一触发一次重启（受 `allowRestart`、活动时段、`restartWhenIdleOnly` 约束）；
  - 分阶段收尾：重启前门控仅作用于 `pending` 阶段；一旦跨过重启边界进入 `relaunching`/`updating`/`reenabling`，收尾与整批插件重新启用无条件完成。
- **批量重启状态**：`restart-state.json` 支持记录整批待重启插件（向后兼容旧版单包文件），重启后全部自动恢复启用；前端顶部卡片按真实状态展示「等手动重启」「等对话结束自动重启」「重启中」「重启或收尾失败（带重试与忽略清除）」。
- **优先直装占用短路**：开启 `preferDirect` 且直装失败命中文件占用（`restart`）时，直接记为 `restart-required` 并登记重启待办，不再回退调用市场通道。
- **更新说明与两页分工**：`src/changelog.ts` 从 npm 元数据提取插件原 GitHub 仓库并拉取 `releases.atom`，按 `(from, to]` 区间过滤版本发布说明；第一页「实时日志」展开展示发布说明与中文失败原因，第二页「更新成功记录」仅保留版本号变更、本地时间与合法可回退下拉。
- **单一数据源与统一回退**：移除 `UpdaterState` 历史浅镜像，路由直接读取 `HistoryRepository`；异常自动回退与手动回退统一收口到 `RollbackController`，按 7 天窗口规则过滤入口、排除回退记录本身，直装回退写入「重启 DSH 后生效」并挂出手动重启待办。
- **本地数据与仓库边界**：所有运行数据（`config.json`、`history.json`、`pending-update.json`、`restart-state.json`、`logs/host.log`、`web-port.txt`）仅存本机数据目录，不进 Git 仓库。仓库 `cooler1oo/dsh-plugin-updater` 仅保留插件源码、测试与文档；暂缓或远期需求统一收纳至 `docs/功能池.md`。

## 真实模块结构

- `src/index.ts`：插件入口，装配适配器与 `UpdateScheduler`，挂载路由与定时巡查。
- `src/scheduler.ts`：深调度模块，统一单条/整批更新、并发互斥、冷却期、活动时段与分阶段重启推进。
- `src/update-flow.ts`：单插件更新编排（守卫、豁免、市场/直装、补装、自动回退、历史写入）。
- `src/adapters.ts` / `src/market.ts` / `src/pnpm-update.ts` / `src/profile-file.ts` / `src/host-actions.ts`：外部依赖适配器与宿主/市场/直装/profile 操作。
- `src/deferred.ts` / `src/deferred-coordinator.ts` / `src/restart-machine.ts` / `src/state-file.ts`：排队与批量重启统一状态机、协调器与磁盘存储。
- `src/history.ts` / `src/rollback.ts` / `src/config.ts` / `src/changelog.ts`：历史仓储、回退控制器、配置存储、GitHub Releases 更新说明。
- `src/failure.ts` / `src/failure-messages.ts` / `src/detector.ts` / `src/exemption.ts` / `src/updater.ts` / `src/log.ts` / `src/state.ts` / `src/types.ts`：失败归类与中文短语、检测、豁免、日志与状态类型。
- `src/routes.ts` & `src/client/*`：12 条同源回环 HTTP 路由与 React 四标签前端（`api.ts`、`format.ts`、`records.tsx`、`styles.ts`、`view.tsx`、`index.tsx`）。
- `scripts/e2e-host.mjs` & `scripts/e2e-run.mjs`：复用 `UpdateScheduler` 的自动化端到端测试宿主与 9 项全链路校验。

## 关键技术依据（查证过）

- **检测**：读 `/dsh-market/update-notifications`，按「已装版本 ≠ 可装版本」计数并把 `heldUpdate` 算入（v1 summary 有 30 分钟缓存且隐藏暂缓版）。
- **发布年龄豁免**：合并进 `pnpm-workspace.yaml` 同名现有行，用 `" || 版本"` 追加；pnpm 只读第一行，带 `@` 的包名必须加引号。
- **bundle-in-use**：宿主 `removeBundle`/`updateBundle` 遇 fiber 引用即拒绝，没有进程内释放办法，必须通过停用 → 重启 → 更新 → 重新启用完成。
- **宿主上下文约束**：`ctx.webServer` 端口必须在挂载阶段读取缓存，请求阶段异常统一兜底返回 500 JSON。

## 工作约定

- 向小白用户解释术语，保持客观理性；常规技术实现自主决策，重大方向/数据移除/产品决策先问用户。
- 领域术语以 `GLOSSARY.md` 为准；历史初版规格见 `docs/规格-插件更新台.md`（已归档）。
- 本记忆只属于本项目，不是全局长期记忆。

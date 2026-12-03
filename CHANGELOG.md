# 变更记录

## [Unreleased]

- **M1：历史记录上限解耦、插件更新策略与大版本护栏（#57–#60）**：
  - **历史记录上限与保留期解耦（#57）**：解除写入时的 200 条硬截断，日常完全按配置保留期（7–365 天）清理，仅保留 `HISTORY_SAFETY_LIMIT = 5000` 条安全兜底上限防止磁盘无限膨胀；支持当日调小保留期即时裁剪且兼容旧版历史文件零迁移读取
  - **按插件更新策略全链路（#58）**：新增独立持久化文件 `policies.json`（不污染 `config.json`），支持按插件配置「仅手动更新（`manualOnly`）」「跳过当前版本（`skipVersion`）」与恢复默认（`reset`）；新增 `POST /policy`（总路由增至 13 条）并在 `GET /status` 透出 `policies`；自动巡查与「全部更新」跳过受限插件且不写刷屏跳过历史、不阻塞自动重启收口；出现更高版本或单条手动安装成功后自动清除 `skipVersion`；列表页新增策略快捷操作，设置页新增受限策略集中管理区
  - **大版本护栏与概览拆分统计（#59）**：仅当目标主版本号第一位严格升高时拦截自动巡查与「全部更新」（不刷实时日志）；`POST /update` 新增 `confirmMajor` 参数，未确认时返回 `requiresMajorConfirm: true`，列表页二次确认后按具体目标主版本放行（`approvedMajorVersion`）并在装上后自动清理；概览页拆分为「可自动更新 / 大版本待确认 / 已设受限策略」三项计数
  - **端到端回归与文档收口（#60）**：`scripts/e2e-run.mjs` 扩充至 13/13 场景（覆盖历史超 200 条不截断、插件更新策略全链路、大版本护栏全链路），单元测试增至 298 条（50 个源码文件 0 项架构违规）；同步 `GLOSSARY.md`（补充 5 个新术语）、落地 `docs/adr/0005-in-app-notifications.md`（明确全插件零 Windows 系统通知红线与内置推送/临时勿扰方案）并同步全仓活跃文档与 `docs/功能池.md`
- **拆除播报子系统**：移除每日中文播报生成、`ctx.llm` 模型调用、播报页、相关配置项及旧视觉原型 `demo/index.html`，将未来重启构想收纳至 `docs/功能池.md`
- **深模块重构**：收拢深调度模块 `src/scheduler.ts` 与协调器 `src/deferred-coordinator.ts`；拆除 `config-file.ts`、`history-prune.ts`、`resume-restart.ts`、`rollback-plan.ts`、`window.ts` 5 个浅模块与 `UpdaterState` 历史镜像，`HistoryRepository`、`ConfigStore`、`RollbackController` 各自成为唯一数据源
- **批次调度与手动一键重启**：手动单条/全部更新与直装回退不再自动重启，顶部待重启卡片新增「立即重启 DSH」一键按钮及「等待手动重启 / 等待对话结束自动重启 / 重启中 / 失败重试与忽略」完整视图；后台自动更新整批装完后统一重启；批量重启待办记录整批插件并在重启后无条件收敛与恢复启用；新增 `POST /restart` 与 `POST /restart-dismiss`；开启 `preferDirect` 遇文件占用时直接短路登记重启待办
- **更新说明区间修复**：打通 `(name, from, to) -> releases` 全链路，在第一页实时日志展开展示插件原 GitHub 仓库的 `(from, to]` 版本发布说明；第二页成功记录仅保留版本变化、本地时间与回退入口，消除两页重复
- **回退收口与设置回弹**：移除列表页可更新行冗余回退按钮，统一 7 天窗口与排除回退记录本身；直装回退写入「重启 DSH 后生效」并登记手动重启待办；设置页非法输入自动回弹为当前有效值
- **单向四层高内聚低耦合架构重构**：按 `shared ← domain ← infra ← app`（`client → shared`）重构全部源码目录，彻底清理 24 个根目录转发壳（`src/` 根目录仅保留 `index.ts` 与 `host-shims.d.ts`）；拆分 `src/infra/` 持久化子模块与 `src/client/` 视图子组件，消除 `deferred-coordinator ↔ update-flow` 循环依赖并抽离 `src/shared/rollback-policy.ts` 消除回退策略重复；正式启用 `scripts/check-arch.mjs` 自动化架构守卫（接入 `npm run arch` 与 `npm run check`），落地 `docs/adr/0004-layered-architecture.md`

## 0.1.0

首个公开版本。

- 检测：读市场更新通知，把"已装版本 ≠ 可装版本"的插件列出来，暂缓版也算在内
- 更新：走市场 API 执行，市场失败时用 pnpm 直装兜底；被占用时排进重启后队列
- 重启链路：重启后从 restart-state.json 续做"停用 → 更新 → 重新启用"
- 失败防复发：更新前后比对启用清单并补回被市场摘掉的插件；link 安装的插件不参与更新；永久失败不再每轮重试
- 豁免：把暂缓版本追加进 pnpm-workspace.yaml 的 minimumReleaseAgeExclude
- 回退：手动回退上一版
- 历史：每次更新的结果、失败原因、操作 id 都留档
- 播报：每天一次用模型生成中文更新播报，写本地文件，首次打开 DSH 时推送
- 配置：11 项开关（自动更新、重启策略、播报模型与时间、巡查间隔等）
- 数据只在本地：播报、历史、配置、日志都不进仓库

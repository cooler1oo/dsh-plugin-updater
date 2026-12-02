# 变更记录

## [Unreleased]

- **拆除播报子系统**：移除每日中文播报生成、`ctx.llm` 模型调用、播报页、相关配置项及旧视觉原型 `demo/index.html`，将未来重启构想收纳至 `docs/功能池.md`
- **深模块重构**：收拢深调度模块 `src/scheduler.ts` 与协调器 `src/deferred-coordinator.ts`；拆除 `config-file.ts`、`history-prune.ts`、`resume-restart.ts`、`rollback-plan.ts`、`window.ts` 5 个浅模块与 `UpdaterState` 历史镜像，`HistoryRepository`、`ConfigStore`、`RollbackController` 各自成为唯一数据源
- **批次调度与手动一键重启**：手动单条/全部更新与直装回退不再自动重启，顶部待重启卡片新增「立即重启 DSH」一键按钮及「等待手动重启 / 等待对话结束自动重启 / 重启中 / 失败重试与忽略」完整视图；后台自动更新整批装完后统一重启；批量重启待办记录整批插件并在重启后无条件收敛与恢复启用；新增 `POST /restart` 与 `POST /restart-dismiss`（共 12 条路由）；开启 `preferDirect` 遇文件占用时直接短路登记重启待办
- **更新说明区间修复**：打通 `(name, from, to) -> releases` 全链路，在第一页实时日志展开展示插件原 GitHub 仓库的 `(from, to]` 版本发布说明；第二页成功记录仅保留版本变化、本地时间与回退入口，消除两页重复
- **回退收口与设置回弹**：移除列表页可更新行冗余回退按钮，统一 7 天窗口与排除回退记录本身；直装回退写入「重启 DSH 后生效」并登记手动重启待办；设置页非法输入自动回弹为当前有效值
- **单向四层高内聚低耦合架构重构**：按 `shared ← domain ← infra ← app`（`client → shared`）重构全部源码目录，彻底清理 24 个根目录转发壳（`src/` 根目录仅保留 `index.ts` 与 `host-shims.d.ts`）；拆分 `src/infra/` 持久化子模块与 `src/client/` 视图子组件，消除 `deferred-coordinator ↔ update-flow` 循环依赖并抽离 `src/shared/rollback-policy.ts` 消除回退策略重复；正式启用 `scripts/check-arch.mjs` 自动化架构守卫（接入 `npm run arch` 与 `npm run check`，42 个源码文件 0 项违规），落地 `docs/adr/0004-layered-architecture.md`
- **验证与文档清理**：假宿主复用 `UpdateScheduler`，迁移全部测试与脚本导入至四层精确路径，打通 10/10 自动化 E2E 与 265 条单元测试；同步更新全仓活跃文档与 `dsh.plugin.json`，归档初版规格 `docs/规格-插件更新台.md` 并落地 `docs/功能池.md`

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

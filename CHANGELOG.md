# 变更记录

## [Unreleased]

- **Post-M3 轻量加固与架构纯化（#84，#85–#87；首次验收返工 #88，#89–#91；二轮返工 #92，#94–#95）**：
  - **前端状态桥单调代际与写后强刷（#85）**：`src/client/alert-bridge.ts` 引入单调递增状态代际号与 `refreshStatus(fetcher, { force?: boolean })` 强刷通道，彻底阻断 20s 后台轮询在途响应覆写局部补丁或强刷结果；`src/client/view.tsx` 写操作完成后统一传 `force: true`；`src/client/alert-ui.tsx` 悬浮卡片立即重启成功后强刷状态桥；`src/client/health-panel.tsx` 二次确认框按 `fixableCount > 0` 门控并自动收起
  - **后端边界防御、启动卸载守卫与回环请求体加固（#86）**：`src/app/update-flow.ts` 排队守卫同包结算成功后立即裁剪内存快照并早退，避免重复安装与双写历史；`src/index.ts` 启动协程在关键异步等待点后检查 `disposed` 卸载标志，且延后至启动完成后暴露 `rescheduleTick`；`src/app/deferred-coordinator.ts` 跨重启续做调用 `detect()` 返回带 `error` 快照时不覆写既有内存快照（严守 `installed === target` 精确等值红线）；`src/app/routes.ts` 请求体增加 64KB 上限（超限 `413`）并显式校验普通 JSON 对象（畸形 JSON 或数组返回 `400`，空载荷继续兼容 `{}`）；修正 `tests/m3-r2.test.mjs` 注释与测试标题漂移
  - **全仓架构接缝纯化（D1–D3）与门禁复跑（#87）**：删除 `src/app/rollback.ts` 废弃旧导出（`RollbackApi`、`rollbackOne`、`maybeRollbackAfterUpdate`）并将既有回退测试等价迁移至 `RollbackController`；窄化 `src/infra/host-actions.ts` 返回类型为 `HostLifecycleActions = Omit<MachineActions, 'runUpdate'>` 并移除不可达市场直连代码；`src/infra/changelog.ts` 与 `src/infra/pnpm-update.ts` 统一复用 `src/infra/profile-file.ts` 的 `readInstalledVersion`，清理 `writePackageDep`/`reinstall` 零调用薄转发；同步活跃文档并复跑全量门禁（16 条路由 / 68 个源码文件 0 项架构违规 / 376 条单测 / 21/21 E2E 全部通过）
  - **首次验收返工与边界收口（#88，#89–#91）**：`src/app/rollback.ts` 手动回退捕获 `market.rollback` 抛错返回结构化失败且严禁自动降级直装，`src/client/api.ts` 在 `!res.ok` 时优先透传 JSON `error`/`message`；`src/app/deferred-coordinator.ts` 提取 `reconcileSnapshotAfterDrain` 供后台 `settleDrain()` 与 `src/app/update-flow.ts` 排队守卫共用（支持快照目标升级时不误删/不早退并刷新局部变量 `installed`），`settleDrainItem` 返回实际落盘记录供早退复用，跨重启续做 `detect()` 报错时保快照、写日志并透传 `检测失败：…`（仍先执行 `installed === target` 精确等值短路）；`src/client/alert-bridge.ts` 在 `onStatus()` 递增代际后清空 `inflight`；`src/app/routes.ts` 补齐 `content-length` 预检与 413 `connection: 'close'`；`src/index.ts` 在 `historyRepo.load()` 后补 `disposed` 守卫并延后挂载 `pendingTimer`；收口微卫生项并复跑全量门禁（16 条路由 / 68 个源码文件 0 项架构违规 / 384 条单测 / 21/21 E2E 全部通过）
  - **二轮轻量返工与边界单测收口（#92，#94–#95）**：`src/app/deferred-coordinator.ts` 引入共享层 `compareSemver` 导出 `isTargetSatisfied` 并在 `reconcileSnapshotAfterDrain` 与 `src/app/update-flow.ts` 排队守卫早退中复用，根治市场排队装成更高版本被旧快照反降级漏洞（非法 SemVer 回退精确等值），同时彻底删除零调用残留导出 `settleDeferred`；`src/client/api.ts` 错误透传对 `error`/`message` 先 `.trim()` 兜底纯空白串；`tests/post-m3.test.mjs` 补齐反降级/非法 SemVer、跨重启场景 C、状态桥 `p1.finally` 去重与前端空白错误 4 处边界单测；还原 `docs/功能与预期效果.md` 无关单字改动并同步活跃文档与门禁（16 条路由 / 68 个源码文件 0 项架构违规 / 386 条单测 / 21/21 E2E 全部通过）；另建独立 Backlog Issue `#93` 追踪 `src/domain/restart-machine.ts` 存量异常捕获缺口

- **M3：本机健康体检修复、持久化临时勿扰与三位一体内置推送提醒（#69–#72，首轮返工 #74–#77，二轮返工 #79–#82）**：
  - **本机健康体检与二次确认一键修复（#69）**：新增 `src/shared/health.ts`（三类异常契约与 `^`/`~` SemVer 范围满足度纯判定）、`src/domain/health.ts`（只读诊断启用清单丢失、包目录残缺、已装版本与清单不一致）与 `src/app/health.ts`（`/status` 15s 短 TTL 缓存、显式 `GET /health` 强刷、`POST /health-repair` 要求 `confirm: true` 二次确认并加并发互斥锁，修复后自动失效缓存）；诊断页新增 `src/client/health-panel.tsx`
  - **持久化「临时勿扰 2 小时」与调度/启动重启门控（#70）**：新增 `src/shared/snooze.ts`、`src/domain/snooze.ts` 与 `src/infra/snooze-store.ts`，将 `snoozeUntil` 独立原子落盘至 `snooze-state.json`（重启仍有效、到期自动恢复、损坏安全回退）；调度器、延迟协调器与 `pendingTimer` 在勿扰期间暂停自动更新、`settleDrain` 与 `pending` 阶段自动重启；启动恢复先等 `snoozeRepo.load()` 完成再执行 `advanceRestart(true)`，且绝不阻断跨重启收尾阶段；新增 `POST /snooze` 与面板一键勿扰/解除控制
  - **三位一体内置推送提醒（#71）**：服务端下发整秒归一化 `bootStartedAt`；共享层 `src/shared/alerts.ts` 按优先级汇总健康异常、未解决更新失败（仅被更新的终态 `succeeded` 消除，不被 `skipped`/`deferred` 提前消除）与等待手动重启；前端 `src/client/alert-bridge.ts` 与 `src/client/alert-ui.tsx` 实现 `shell.overlay` 优先 + `createPortal(..., document.body)`（`z-index: 900`）降级悬浮卡片、侧栏 `⟳` 红点与面板顶部告警卡，单键 `localStorage` 每启动最多弹 1 次，打开面板或开启勿扰隐去后本次会话锁定不回弹；全插件严守零 Windows 系统通知红线
  - **端到端回归与活跃文档同步（#72）**：`scripts/e2e-host.mjs` 与 `scripts/e2e-run.mjs` 扩充至 19/19 场景（新增 M3 健康体检互斥修复、持久化 2 小时勿扰与跨重启收尾放行、整秒 `bootStartedAt` 与告警消除契约），单元测试增至 345 条（67 个源码文件 0 项架构违规、16 条路由冒烟通过）；同步全仓活跃文档并保持归档文档零改动
  - **首次返工与跨控制器写锁闭环（#73，#74–#77）**：引入跨控制器共享写互斥锁 `src/app/write-lock.ts` 保护更新/修复/回退/重启；补齐路径安全校验、SemVer 5 类范围边界、待重启插件防误报/防写回、更新台自身保护、健康修复缓存失效闭环、持久化勿扰原子语义、跨重启短路补写历史与前端状态桥会话锁/单路轮询，并将 E2E 扩充至 21/21 场景、单测扩至 358 条（68 个源码文件 0 项架构违规）
  - **二轮微型返工与架构深化（#78，#79–#82）**：将市场排队（drain）单条结算收拢为 `settleDrainItem` 单一权威入口，补齐排队守卫与 `forceRestart` 同进程收敛的策略/健康收口回调；将启动跨重启恢复并入调度器启动协程并由调度器持锁窄入口保护启动恢复与 60 秒排队收尾（避免非重入写锁死锁）；精确保留健康修复末尾新鲜缓存；深化 `src/client/alert-bridge.ts` 为客户端唯一状态源（在途状态请求去重、删除主面板 8 组镜像状态与双发请求、根治策略保存回滚、静默模式显式隐藏已弹出悬浮卡、重修前清空旧提示）；移除 `safePackageDir` 无增益转导出并统一复用共享层本地时间格式化、`STRICT_SEMVER_RE` 与适配器外部历史仓库注入；修正活跃文档并复跑全量门禁（16 条路由 / 68 个源码文件 0 项架构违规 / 368 条单测 / 21/21 E2E 全部通过）

- **M2：多源更新说明兜底、更新记录筛选导出与插件稳定性画像（#63–#66）**：
  - **更新说明 4 级多源兜底与来源标注（#63）**：抽离纯解析器 `src/domain/changelog-parser.ts`（支持 Atom `releases.atom`、Keep a Changelog / Changesets / Conventional / Release Please / DSH / Setext 多格式 Markdown 状态机解析、严格 SemVer 2.0 `(from, to]` 区间过滤与 `MAX_RELEASE_BODY = 1000` 截断）；`src/infra/changelog.ts` 实现 4 级顺序降级（`github-release` → `repo-changelog`（支持 monorepo `directory` 与 jsDelivr 镜像）→ `npm-cdn`（公共源 jsDelivr → unpkg，私有 registry 自动跳过）→ `local-package`（经安全路径校验读取本机已安装包 `CHANGELOG.md`））；`GET /changelog` 透出 `source` 字段，前端实时日志展开时清晰标注来源
  - **更新记录筛选、日期定位联动与脱敏导出（#64）**：将超长 `src/client/records.tsx` 拆分为 `pager.tsx`、`live-log.tsx`、`success-records.tsx`，筛选/脱敏/导出纯函数下沉至 `src/shared/history-export.ts`；实时日志支持按插件名与结果状态（全部 / 仅成功 / 仅失败 / 排队与跳过）筛选、日期定位基于筛选结果联动跳页，并提供一键导出 `.md` 报告；成功记录支持按插件名筛选；导出内容自动将 Windows / macOS / Linux 本机用户目录用户名脱敏为 `<USER>`
  - **插件稳定性画像与脱敏综合诊断包（#65）**：新增共享纯模块 `src/shared/stability.ts` 与前端组件 `src/client/stability-panel.tsx`，基于近 30 天记录统计有效更新/成功/失败/回退与成功率（排除排队、跳过与回退操作本身），失败 ≥ 3 或回退 ≥ 1 触发低稳定性提示；`policies.json` 与 `POST /policy` 兼容扩展 `stabilityDismissedAt`（校验合法 ISO 时间戳，不影响受限策略列表与批量更新门控），支持一键「改为仅手动更新」或「忽略此建议」（后续出现更新异常自动复现）；诊断页新增一键导出脱敏综合诊断包（配置、策略、稳定性画像、历史摘要与运行日志）
  - **端到端回归与文档收口（#66）**：`scripts/e2e-host.mjs` 接入真实多源 `createChangelogClient` 并扩展 `/e2e/seed-history` 支持多状态与自定义路径造数；`scripts/e2e-run.mjs` 扩充至 16/16 场景（新增多源更新说明、稳定性画像与忽略时间戳持久化、筛选与 `<USER>` 脱敏导出），单元测试增至 323 条（56 个源码文件 0 项架构违规）；同步全仓活跃文档与 `docs/功能池.md`
- **M1：历史记录上限解耦、插件更新策略与大版本护栏（#57–#60）**：
  - **历史记录上限与保留期解耦（#57）**：解除写入时的 200 条硬截断，日常完全按配置保留期（7–365 天）清理，仅保留 `HISTORY_SAFETY_LIMIT = 5000` 条安全兜底上限防止磁盘无限膨胀；支持当日调小保留期即时裁剪且兼容旧版历史文件零迁移读取
  - **按插件更新策略全链路（#58）**：新增独立持久化文件 `policies.json`（不污染 `config.json`），支持按插件配置「仅手动更新（`manualOnly`）」「跳过当前版本（`skipVersion`）」与恢复默认（`reset`）；新增 `POST /policy`（总路由增至 13 条）并在 `GET /status` 透出 `policies`；自动巡查与「全部更新」跳过受限插件且不写刷屏跳过历史、不阻塞自动重启收口；出现更高版本或单条手动安装成功后自动清除 `skipVersion`；列表页新增策略快捷操作，设置页新增受限策略集中管理区
  - **大版本护栏与概览拆分统计（#59）**：仅当目标主版本号第一位严格升高时拦截自动巡查与「全部更新」（不刷实时日志）；`POST /update` 新增 `confirmMajor` 参数，未确认时返回 `requiresMajorConfirm: true`，列表页二次确认后按目标主版本放行（`approvedMajorVersion`）并在装上后自动清理；概览页拆分为「可自动更新 / 大版本待确认 / 已设受限策略」三项计数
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

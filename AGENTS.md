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
- **零 Windows 系统通知红线与三位一体内置推送提醒（M3 已落地）**：全插件严禁弹 Windows 系统级 Toast / 托盘通知；服务端下发整秒归一化的 `bootStartedAt`，共享层 `src/shared/alerts.ts` 汇总「健康体检异常 / 未解决更新失败（仅被更新的终态 `succeeded` 消除，不被 `skipped`/`deferred` 提前消除）/ 等待手动重启」，前端通过 `src/client/alert-bridge.ts` 统一托管 `shownForBoot`、会话抑制锁（打开面板或开启勿扰隐去后锁定本次会话不回弹）与 `localStorage` 单键去重（每启动最多弹 1 次），按 `shell.overlay` 优先、`UpdaterIcon` + `createPortal(..., document.body)`（`z-index: 900`）降级渲染，详见 `docs/adr/0005-in-app-notifications.md`。
- **本机健康体检与受控一键修复（M3 已落地）**：`src/shared/health.ts` + `src/domain/health.ts` 提供三类本机异常（启用清单丢失、包目录残缺、已装版本与清单不一致）的纯只读诊断与 `^`/`~` SemVer 范围满足度判定；`src/app/health.ts` 对 `/status` 提供 15s 短 TTL 缓存、显式 `GET /health` 支持强刷、`POST /health-repair` 要求 `confirm: true` 二次确认并加并发互斥锁，修复成功后主动失效缓存。
- **持久化「临时勿扰 2 小时」（M3 已落地）**：独立落盘至 `snooze-state.json`（不污染 `config.json` / `policies.json`），勿扰期间暂停后台自动更新、`settleDrain` 与 `pending` 阶段自动重启；启动恢复先等 `snoozeRepo.load()` 完成再执行 `advanceRestart(true)`，但绝不阻断已跨重启边界的收尾阶段（`relaunching`/`updating`/`reenabling`）。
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
- **本地数据与仓库边界**：所有运行数据（`config.json`、`policies.json`、`snooze-state.json`、`history.json`、`pending-update.json`、`restart-state.json`、`logs/host.log`、`web-port.txt`）仅存本机数据目录，不进 Git 仓库。仓库 `cooler1oo/dsh-plugin-updater` 仅保留插件源码、测试与文档；暂缓或远期需求统一收纳至 `docs/功能池.md`。

## 真实模块结构

采用单向四层高内聚低耦合架构（`shared ← domain ← infra ← app`，`client → shared`，详见 `docs/adr/0004-layered-architecture.md`），共 68 个源码文件，`src/` 根目录仅保留 `index.ts` 与 `host-shims.d.ts`：

- `src/shared/`（零外部依赖）：`types.ts`、`config.ts`、`policy.ts`、`health.ts`（本机健康体检契约与 `^`/`~` SemVer 范围满足度）、`snooze.ts`（临时勿扰 2 小时契约与时间判定）、`alerts.ts`（三位一体内置告警汇总、失败消除规则与整秒 `bootStartedAt` 频控）、`failure-rules.ts`、`failure-messages.ts`、`rollback-policy.ts`、`history-export.ts`、`stability.ts`、`diagnostics-export.ts`、`views.ts`。
- `src/domain/`（纯业务逻辑，白名单仅允许相对导入 `./*` 与 `../shared/*`，严禁任何外部或宿主模块）：`changelog-parser.ts`、`detector.ts`、`exemption.ts`、`failure.ts`、`health.ts`（三类本机异常纯只读诊断）、`history.ts`（`HistoryRepository` 与 `HISTORY_SAFETY_LIMIT = 5000`）、`policy.ts`（`PolicyRepository`）、`snooze.ts`（`SnoozeRepository`）、`deferred.ts`、`restart-machine.ts`、`rollback.ts`、`state.ts`。
- `src/infra/`（全部文件系统/网络/子进程 I/O）：`storage.ts`、`config-store.ts`、`policy-store.ts`、`snooze-store.ts`（`snooze-state.json` 独立原子存储）、`history-store.ts`、`deferred-store.ts`、`log.ts`、`market.ts`、`pnpm-update.ts`、`profile-file.ts`（含只读 `readDependencies`/`readInstalledVersion`）、`host-actions.ts`、`changelog.ts`。
- `src/app/`（应用编排与接口装配）：`write-lock.ts`（跨控制器共享写互斥锁）、`adapters.ts`、`updater.ts`、`repair.ts`、`health.ts`（`HealthController`：短 TTL 缓存与并发互斥修复）、`rollback.ts`、`update-flow.ts`、`deferred-coordinator.ts`、`scheduler.ts`、`routes.ts`（16 条同源回环 HTTP 路由）。
- `src/index.ts`：Cordis 插件纯装配入口，组装四层依赖、挂载路由与定时巡查。
- `src/client/`（React 四标签前端，仅允许依赖 `src/shared/`）：`index.tsx`、`view.tsx`、`alert-bridge.ts`、`alert-ui.tsx`、`health-panel.tsx`、`overview-tab.tsx`、`list-tab.tsx`、`diagnostics-tab.tsx`、`stability-panel.tsx`、`settings-tab.tsx`、`form-controls.tsx`、`pager.tsx`、`live-log.tsx`、`success-records.tsx`、`restart-card.tsx`、`api.ts`、`format.ts`、`styles.ts`、`dsh-shims.d.ts`。
- `scripts/check-arch.mjs`：自动化架构守卫（`npm run arch` / `npm run check` 门禁），校验零循环依赖、零逆向跨层、白名单层隔离、单文件 ≤ 450 行与 `src/` 根目录白名单（68 个源码文件 0 违规）。
- `scripts/e2e-host.mjs` & `scripts/e2e-run.mjs`：复用 `UpdateScheduler`、`createChangelogClient` 与真实 `createAlertBridge` 的自动化端到端测试宿主与 21 项全链路校验（368 条单元测试 + 16 条路由冒烟 + 21/21 E2E）。

## 关键技术依据（查证过）

- **检测**：读 `/dsh-market/update-notifications`，按「已装版本 ≠ 可装版本」计数并把 `heldUpdate` 算入（v1 summary 有 30 分钟缓存且隐藏暂缓版）。
- **发布年龄豁免**：合并进 `pnpm-workspace.yaml` 同名现有行，用 `" || 版本"` 追加；pnpm 只读第一行，带 `@` 的包名必须加引号。
- **bundle-in-use**：宿主 `removeBundle`/`updateBundle` 遇 fiber 引用即拒绝，没有进程内释放办法，必须通过停用 → 重启 → 更新 → 重新启用完成。
- **宿主上下文约束**：`ctx.webServer` 端口必须在挂载阶段读取缓存，请求阶段异常统一兜底返回 500 JSON。

## 工作约定

- 向小白用户解释术语，保持客观理性；常规技术实现自主决策，重大方向/数据移除/产品决策先问用户。
- 领域术语以 `GLOSSARY.md` 为准；历史初版规格见 `docs/规格-插件更新台.md`（已归档）。
- 本记忆只属于本项目，不是全局长期记忆。

---

## 一、代码规范（同步自模板仓库，强制遵守）

### 1. 架构与优先级裁决

- 代码架构以**高内聚、低耦合**为底层原则设计。
- 优先级排序：**正确性 = 安全 > 简单性 > 可维护性 > 性能**。
- 出现冲突时严格按此优先级裁决，绝不为满足低优先级而静默跳过验证。

### 2. 门禁与提示词分工

- 可机械拦截的问题一律固化为门禁（lint、类型检查、SAST、secret scanning、架构测试、CI）；提示词只保留无法机械化的判断。
- 本仓库已具备自动化门禁基线（`npm run check` 覆盖 TypeScript 严格类型检查、`scripts/check-arch.mjs` 架构守卫、单元测试与构建，`npm run smoke` 路由冒烟，`node scripts/verify-client.mjs` 前端产物校验，`node scripts/e2e-run.mjs` 端到端回归，以及 `.github/workflows/ci.yml`）；后续新增 lint、SAST、secret scanning 或架构规则，也应优先固化进脚本与 CI。

### 3. 真实性校验

- 所有 `import`、函数、SDK 方法、CLI 参数、配置键必须在当前仓库真实存在；写入前先查源码或构建验证，绝不凭记忆编造。
- 新增依赖须确认来源与用途，并同步维护 `package.json`（及锁文件）中的依赖声明。

### 4. 范围控制与死代码清理边界

- **日常开发/修复任务**：只修改被要求的文件与行为，不重构、格式化或清理无关代码；范围外发现的问题（含疑似死代码）只报告、不擅自修改。
- 未理解原因的代码不删除或替换；不因 `TODO` 重写所在文件。
- **显式重构/清理或确认废弃**：当明确执行重构/仓库清理任务，或当前受控变更直接导致旧代码/文档确认废弃且已理解其原用途时，应彻底删除死代码、废弃分支/文档与无用文件，不留备份文件或转发垫片。

### 5. 需求与冲突处理

- 实现必须对应工单（Issue/Ticket）或规格（Spec）的明确验收标准，不以猜测替代明确要求。
- 需求冲突或不明确时，**逐字引用冲突原文并停下提问**；任何新增假设须显式列出。

### 6. 验证与测试铁律

- 以可运行的验收命令定义“完成”并在交付前跑通（如 `npm run check`、`npm run smoke`、`node scripts/verify-client.mjs`、`node scripts/e2e-run.mjs`）；交付须附实际运行过的验证结果并核对用户可见行为，“看起来正确”不算完成。
- 不强制红→绿（TDD）顺序，但必须有验证行为的测试；绝不为让流水线通过而删除、注释或弱化测试与断言（若测试本身可疑，按需求冲突上报）。
- 测试应验证外部行为而非镜像实现结构，并覆盖空输入、`null`/`undefined`、边界条件与异常路径。

### 7. 安全与错误处理

- 每个新端点与数据访问须包含授权检查（本项目 HTTP 路由须经过同源回环校验）。
- 错误路径必须显式处理：不允许空 `catch`、不允许静默吞异常、不允许忽略返回值。
- 密钥、token、个人数据与注入防控交给 SAST / secret scanning 门禁，提示词仅作兜底。

### 8. 克制与演进规范

- **YAGNI**：只实现当前需求，不添加面向未来需求的抽象、配置项或功能，不写炫技或压缩表达式。
- 重构前先用 characterization test 锁定现有行为；稳定输出场景使用 golden fixture 快照。
- 改动 API 行为前，评估所有可观察行为的既有依赖。
- 变更控制在可评审大小，一个 PR / 提交只做一件事。
- 架构决策与取舍以 ADR（`docs/adr/`）记录，文档与代码同步更新。

---

## 二、工作流规范（同步自模板仓库，强制遵守）

执行项目级研发任务时，默认按以下标准顺序推进，无需询问是否开启下一步；接缝、工单拆分粒度、架构深化候选、决策地图绘制等技术性选择请择优自主决策、不许从简，然后按流程继续推进即可，无需反问用户是否合适。

### 会话前置与交接红线

- **【最高优先】会话初检查 GitHub 连接**：在每次会话开始时，立刻调用 `@GitHub MCP Server` 检查工具是否可用、目标仓库是否可达、权限是否完备。正常则继续推进指令；若异常，**立即暂停**并提醒用户重新配置 GitHub 连接。
- **【高优先】谨慎编写 `handoff` 交接提示词**：交接提示词须用词严谨，明确要求新会话严格按照本工作流执行、只在自身负责的边界内推进，并提醒其在正确的节点再次 `handoff` 切换新会话。

### 标准六步流程

1. **设计阶段**
   `grill-with-docs` →（视情况可选）`wayfinder` → `to-spec` → `to-tickets`
2. **开发阶段（切换全新会话）**
   `handoff` 切换会话 → `implement-spec`
   - *大工程分批提醒*：若工程本身量大、Spec 长、Tickets 多，单个开发会话不足以让模型以完全能力完成任务，**必须主动提醒用户分批次新开开发会话**，中间通过 `handoff` 及实时更新 GitHub 仓库交接开发进度。注意，“工作量大”须结合具体项目情景仔细评估，切勿一看到 Spec 或 Tickets 分了阶段/步骤就盲目分批，以免拖慢工程效率并浪费开发会话本身的能力与缓存。
3. **首次验收（切换全新会话）**
   `handoff` 切换会话 → 全仓范围 `improve-codebase-architecture` + **至少三轮对抗性子代理审查**（主代理与子代理立场对立，互相抨击对抗观点，不可附和、不可迁就、不可顺从，以客观独立立场找出真正问题）→ 将 Bug、偏离计划、架构深化候选等问题合并成清单。
4. **返工阶段（切换全新会话）**
   `handoff` 切换会话 → `grill-with-docs` → `to-spec` → `to-tickets` → `implement-spec`
5. **再验收（切换全新会话）**
   `handoff` 切换会话 → 全仓范围 `improve-codebase-architecture` + 三轮对抗性子代理审查（对抗要求同上）。
6. **收尾决策**
   若仍需返工，重复第 4–5 步；若无需返工，执行 `pr`。

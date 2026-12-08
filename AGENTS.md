# AGENTS.md — dsh-plugin-updater

DSH 插件更新台（`cooler1oo/dsh-plugin-updater`）的常驻工程护栏。目录布局与检查脚本以 `package.json`、`scripts/check-arch.mjs` 与 `.github/workflows/ci.yml` 为准，不在此复述。

## 项目入口与架构边界

- **领域术语与文档**：术语以 `GLOSSARY.md` 为准；架构与内置提醒决策见 `docs/adr/0004-layered-architecture.md`、`docs/adr/0005-in-app-notifications.md`；暂缓需求收纳在 `docs/功能池.md`。
- **单向四层架构**：`shared ← domain ← infra ← app`（`client → shared`，`src/domain/` 仅允许相对导入 `./*` 与 `../shared/*`，单文件 ≤ 450 行），由 `npm run arch`（`scripts/check-arch.mjs`）机械锁死。
- **数据边界**：运行态文件（`config.json`、`policies.json`、`snooze-state.json`、`history.json`、`pending-update.json`、`restart-state.json`、`logs/host.log`、`web-port.txt`）仅存本机数据目录，严禁提交进 Git。

## 硬性产品与安全红线

- **零 Windows 系统通知**：严禁弹系统级 Toast / 托盘通知，仅走内置提醒链路（详见 ADR-0005）。
- **重启安全边界**：手动单条/全部更新与直装回退登记 `mode = 'manual'`，**绝不自动重启**；进入 `relaunching`/`updating`/`reenabling` 收尾阶段后无条件完成，不受勿扰或活动时段阻断。
- **路由鉴权**：所有 HTTP 路由须经过同源回环校验。

## 关键技术暗坑（查证过，勿回退）

- **检测接口**：读 `/dsh-market/update-notifications` 并计入 `heldUpdate`（v1 summary 有 30 分钟缓存且隐藏暂缓版）。
- **发布年龄豁免**：合并进 `pnpm-workspace.yaml` 同名现有行并用 `" || 版本"` 追加；pnpm 只读第一行，带 `@` 的包名必须加引号。
- **bundle-in-use**：宿主遇 fiber 引用无法进程内释放，必须走停用 → 重启 → 更新 → 重新启用；开启 `preferDirect` 且命中占用时直接记为 `restart-required`，不回退市场通道。
- **宿主上下文**：`ctx.webServer` 端口须在挂载阶段读取缓存，请求异常统一返回 500 JSON。

## 工作流与不可机械化底线（同步自模板仓库）

- **入口与自主边界**：工程任务走 `eng-flow`（S/M/L 自动分档、实证门禁、阶段 `handoff`）；技术方案自主择优，仅在产品意图访谈、阶段 `handoff`/真机验收、不可逆安全闸门或 2 次熔断时停顿。
- **GitHub**：仅远程 Issue/PR/分支操作前检查 `@GitHub` MCP Server（不可用且无本地替代时再暂停）；纯本地或离线任务直接推进。
- **优先级**：**正确性 = 安全 > 简单性 > 可维护性 > 性能**，不为低优先级跳过验证。
- **需求冲突**：逐字引用冲突原文并停顿提问；新增假设显式列出。
- **实证完成**：交付前跑通 `npm run check`、`npm run smoke`、`node scripts/verify-client.mjs`（必要时含 `node scripts/e2e-run.mjs`）并核对可观察行为；绝不为绿灯删除、注释或弱化断言。
- **范围纪律**：日常只改目标行为，范围外只报告；显式重构或确认废弃时彻底删除死代码，不留备份或转发垫片。

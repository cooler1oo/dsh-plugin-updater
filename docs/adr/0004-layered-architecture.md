# 0004 单向四层架构与自动化架构守卫

- 状态：已采纳（已完成落地）
- 日期：2026-12-02
- 相关：主规格 #42、T1 #43（架构重构：高内聚低耦合分层）

## 背景

1. `src/` 根目录平铺了 26 个服务端文件，纯业务规则（如失败分类、延迟更新状态机、回退窗口）、磁盘与网络 I/O 适配器、调度编排与 HTTP 路由混在一起，难以判断某个改动是否会意外引入副作用或跨层耦合。
2. `src/client/` 直接向上导入多个服务端文件（`../types.ts`、`../history.ts`、`../rollback.ts`、`../changelog.ts`、`../state-file.ts`、`../failure-messages.ts`），前端与后端没有唯一的共享契约边界。
3. 单个文件缺少体积门禁（如 `src/client/view.tsx` 已增长至 547 行），且缺少自动化工具拦截循环依赖、逆向跨层依赖与纯逻辑层的 I/O 污染。

## 决策

### 1. 单向四层架构 + 独立前端视图层

```
src/shared/  ←  src/domain/  ←  src/infra/  ←  src/app/
    ↑
src/client/  （仅允许依赖 src/shared/ 与同层）
```

各层职责、允许依赖方向与最终模块清单（共 47 个源码文件，`src/` 根目录仅保留 `index.ts` 与 `host-shims.d.ts`）：

- **`src/shared/`（共享契约层，零外部依赖）**：前后端唯一共享契约，仅允许依赖 `src/shared/` 内部文件，禁止导入任何 Node 内置模块、第三方包、React 或其他层。
  - 模块：`types.ts`、`config.ts`、`failure-rules.ts`、`failure-messages.ts`、`rollback-policy.ts`、`views.ts`。
- **`src/domain/`（领域层，白名单隔离）**：纯业务规则、状态机、策略判定、版本区间筛选、回退窗口复用与自动回退判定、豁免合并逻辑。**仅允许相对导入 `./*` 与 `../shared/*`**，严禁任何外部裸模块、Node 内置模块或宿主包（含 `node:*`、Node 内置裸名、`@deepseek-ai/cordis`、`react` 等）。
  - 模块：`deferred.ts`、`detector.ts`、`exemption.ts`、`failure.ts`、`history.ts`、`restart-machine.ts`、`rollback.ts`、`state.ts`。
- **`src/infra/`（基础设施与适配器层）**：磁盘 JSON/YAML 读写、市场与 GitHub Release（`changelog.ts`）HTTP 客户端、pnpm 直装、profile 修改、宿主生命周期操作与日志落盘。仅允许依赖 `src/shared/`、`src/domain/` 与同层。
  - 模块：`storage.ts`、`config-store.ts`、`history-store.ts`、`deferred-store.ts`、`log.ts`、`market.ts`、`pnpm-update.ts`、`profile-file.ts`、`host-actions.ts`、`changelog.ts`。
- **`src/app/`（应用编排与入口层）**：深调度模块（`UpdateScheduler`）、单插件更新编排、回退编排控制器（`RollbackController`）、延迟队列协调器、缺失补装与同源回环 HTTP 路由。可依赖 `src/shared/`、`src/domain/`、`src/infra/` 与同层。
  - 模块：`adapters.ts`、`updater.ts`、`repair.ts`、`rollback.ts`、`update-flow.ts`、`deferred-coordinator.ts`、`scheduler.ts`、`routes.ts`（以及根目录入口 `src/index.ts`）。
- **`src/client/`（前端视图层）**：React 四标签控制台 UI 与前端 HTTP 封装。**仅允许依赖 `src/shared/` 与同层**，严禁导入 `src/domain/`、`src/infra/`、`src/app/`。
  - 模块：`index.tsx`、`view.tsx`、`overview-tab.tsx`、`list-tab.tsx`、`diagnostics-tab.tsx`、`settings-tab.tsx`、`form-controls.tsx`、`records.tsx`、`restart-card.tsx`、`api.ts`、`format.ts`、`styles.ts`、`dsh-shims.d.ts`。

### 2. 自动化架构守卫与门禁红线

`scripts/check-arch.mjs`（配套行为测试 `tests/check-arch.test.mjs`）已接入 `npm run arch` 与 `npm run check`，静态扫描 `src/` 下全部 `.ts`/`.tsx` 源码并强制拦截以下六类违规：

1. **零循环依赖**：对所有相对导入（含值导入、`import type`、`export ... from` 与动态 `import()`）构图做环检测，拒绝直接与间接环。
2. **零逆向跨层依赖**：严格校验 `shared ← domain ← infra ← app` 单向边界，禁止向下以外的任何跨层引用。
3. **纯逻辑层白名单隔离**：`src/shared/` 禁止一切外部与宿主模块；`src/domain/` 采用白名单约束，仅允许相对导入 `./*` 与 `../shared/*`，拦截所有 `node:*`、Node 内置裸模块及 `@deepseek-ai/cordis` 等宿主/第三方包。
4. **前后端隔离**：`src/client/` 禁止导入 `src/domain/`、`src/infra/`、`src/app/`（含仅类型导入）。
5. **单文件 ≤ 450 行**：`src/` 下任意源码文件超过 450 行即阻断。
6. **`src/` 根目录白名单**：`src/` 根目录仅允许 `index.ts` 与 `*.d.ts`，禁止残留未分层源码或转发壳。

### 3. Expand-Contract 渐进迁移与零功能变更红线

- 整次分层重构拆分为 T1–T6 逐步落地，严守**零功能变更红线**（对外 HTTP 路由、持久化 JSON 契约、前端交互与业务语义保持 100% 一致）。
- 迁移期间临时保留根目录转发壳以保证每个子工单可独立验证；T6 已彻底清理全部旧根目录转发壳，并将 `scripts/check-arch.mjs` 正式接入 `npm run check` 强制门禁。

## 备选方案与取舍权衡

1. **单仓库目录分层 vs 多包 Monorepo（`packages/shared` / `server` / `client`）**
   - 本项目是单个 DSH 插件包，对外仅产出 `lib/index.js` 与 `lib/client.js` 两个 bundle。引入多包 workspace 会显著增加构建、路径解析、发版与测试成本；采用单仓库目录分层配合静态守卫脚本，可在零构建复杂度增量下获得同等边界约束。
2. **自研轻量守卫脚本 vs ESLint / `dependency-cruiser`**
   - 仓库当前无 ESLint 体系，引入整套 lint 插件与规则集维护成本高。自研无第三方依赖的 `scripts/check-arch.mjs` 逻辑透明、执行耗时毫秒级，并能直接用 `node:test` 做临时目录正反行为测试。代价是静态提取依赖基于词法规则而非完整 TypeScript 类型检查器，但结合 `tsc --noEmit` 已足以覆盖全部真实导入形式。
3. **单文件 450 行上限**
   - 现有核心深模块（如 `update-flow.ts`、`deferred.ts`、`rollback.ts`）均在 450 行以内；将门禁定在 450 行既不会把高内聚深模块切碎成浅碎片，又能强制拆分失控的大文件（如原 `src/client/view.tsx` 547 行）。

## 后果

- `build-test.mjs` 递归编译 `src/` 下子目录到 `lib/test/` 并保持目录层级，使分层模块可直接被 `node:test` 导入测试。
- 后续所有新增或重构模块必须先归位到对应层，并满足 `scripts/check-arch.mjs` 的全部六项规则。

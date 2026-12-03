# M3 技术调研：DSH 客户端槽位机制与内置悬浮推送卡片 / 侧栏红点挂载方案

> 关联工单：[`cooler1oo/dsh-plugin-updater#53`](https://github.com/cooler1oo/dsh-plugin-updater/issues/53)  
> 调研日期：2026-12-03  
> 遵循红线：[`docs/adr/0005-in-app-notifications.md`](../adr/0005-in-app-notifications.md)（一律不使用 Windows 系统通知，统一采用 DSH 内置悬浮推送卡片 + 侧栏图标红点 + 面板顶部告警卡，未处理问题每次启动 DSH 合并推送最多 1 次）  
> 查证基线：
> - 本仓库 `cooler1oo/dsh-plugin-updater` `main`（`6eca679`）
> - DSH 宿主源码 [`deepseek-ai/deepseek-harness`](https://github.com/deepseek-ai/deepseek-harness/tree/841f76d3c51966375ebed9b25512ebce4ac02079)（`841f76d3`）

---

## 核心结论速览

| 调研问题 | 结论摘要 | 关键一级来源 |
|---|---|---|
| 1. 常驻组件生命周期 & 共享状态轮询 | `UpdaterIcon`（`sidebar.panellist`）在切换面板、收起侧栏及窄屏抽屉下均**保持挂载**，但**被用户 Unpin 进「更多」菜单时会卸载**；推荐将悬浮卡片注册到根级常驻槽位 `shell.overlay`（兼容降级到 `UpdaterIcon`），并新增模块级单例 `status-store.ts`（引用计数 + 单定时器 + 自适应周期 + in-flight 合并）供图标/浮层/面板共享。 | `AppFrame.tsx:283-341`, `SidebarRoot.tsx:387-404`, `ui-layout/src/client/index.ts:98-107`, `src/client/view.tsx:61-65` |
| 2. Portal 样式隔离、`z-index` 与 `adoptStyles()` | DSH 前端全链路为 Light DOM（**无 Shadow DOM**），官方 `Toast` 自身即使用 `createPortal(..., document.body)`。`adoptStyles()` 注入 `document.head` 可**直接覆盖** Portal 节点，但 Portal 脱离 `.upd-root`，须自包含基础字体/色值/盒模型与 `-webkit-app-region: no-drag`。推荐 `z-index: 900`（高于全屏右侧栏 `40`、侧栏抽屉 `71`、普通 Tooltip `100`，低于 Modal/Lightbox `1000` 与官方 Toast `1100`）。 | `mount.ts`, `Toast.tsx:78-99`, `Toast.module.css:10-12`, `AppFrame.module.css:220-240,318,341,394`, `Modal.module.css:10`, `src/client/styles.ts:88-95` |
| 3. 点击「去处理」跳转更新台 | **可直接编程切换！** DSH 宿主 `ui-layout` 通过 `ctx.reflect.provide('layout', layout)` 暴露原生服务 `ctx.layout`，调用 `ctx.layout.selectPanel('dsh-plugin-updater')` 即可在不切换当前会话的前提下直接打开更新台面板，且 `ctx.layout.panelInfo` 可感知当前是否已在更新台（避免面板内重复弹窗）。建议可选注入 + 三级降级（L1 `ctx.layout.selectPanel` → L2 DOM `button[aria-label="插件更新台"].click()` → L3 卡片内引导文案）。 | `ui-layout/src/client/service.ts:27-79`, `ui-layout/src/client/index.ts:36-41,193-196`, `SidebarRoot.tsx:74-84` |
| 4. 每次启动仅推 1 次的去重键 | **发现代码缺口**：`src/index.ts:42` 已计算 `bootStartedAt` 并传入 `mountRoutes()`，但 `GET /plugins/dsh-plugin-updater/status`（`src/app/routes.ts:158-165`）**尚未将该字段返回给前端**。建议后端按整秒归一化后在 `/status` 透出 `bootStartedAt`（避免热重载 ±1–2 ms 漂移），前端用 `localStorage` 单键覆写 `dsh-plugin-updater:push-seen-boot`（存 `{ v, bootKey, shownAt, dismissedAt, digest }`），并在卡片**弹出瞬间立即写入**（不依赖点击关闭），静默/勿扰/已在面板内时不弹且不消耗额度。 | `src/index.ts:42,104`, `src/app/routes.ts:158-165`, `docs/adr/0005-in-app-notifications.md`, `docs/插件说明.md:220` |

---

## 一、常驻组件生命周期与 `/status` 共享轮询方案

### 1.1 宿主槽位挂载生命周期实证

通过查证 DSH 宿主 `ui-layout` 与 `ui-sidebar` 源码，本插件当前在 `src/client/index.tsx:19-22` 注册的两个槽位生命周期如下：

1. **`main`（keyed slot，`UpdaterPanel`）—— 切换即卸载**  
   `AppFrame.tsx:55-60` 中 `MainPanel` 通过 `renderSlot('main', {}, { entryKey: panelId ?? 'conversation' })` 仅渲染当前激活的 `entryKey`。用户切回会话或切往其他插件面板时，`UpdaterPanel` 立即卸载，组件内 `useEffect` 与定时器销毁。
2. **`sidebar.panellist`（list slot，`UpdaterIcon`）—— 常规常驻，但 Unpin 时会卸载**  
   - `AppFrame.tsx:283-288, 325-329` 中 `sidebar` 列始终挂载；即使在桌面收起态（56px 图标轨）或窄屏抽屉收起态（通过 `visibility: hidden` + `inert` 隐藏而非卸载），`SidebarRoot` 保持挂载。
   - 侧栏图标容器 `.panelGlyph`（`SidebarRoot.module.css`）定义为 `flex: none; display: inline-flex; align-items: center; justify-content: center;`，**没有 `overflow: hidden`**。因此在 `UpdaterIcon` 内部使用 `position: relative` 包裹图标并绝对定位红点（如 `top: -2px; right: -3px`）不会被容器裁剪。
   - **关键边界风险**：`SidebarRoot.tsx:389` 对面板列表做了固定态过滤：
     ```tsx
     panels.filter(({ id }) => id === FIXED_PANEL_ID || !hasEntryActions || !unpinned.includes(id))
     ```
     只有 `plugins`（`FIXED_PANEL_ID`）永久保留；一旦用户在侧栏点击「取消固定（Unpin）」将「插件更新台」收纳进「更多」菜单，其 `PanelRow` 及内部的 `UpdaterIcon` 将被**卸载**（仅在打开「更多」菜单时临时渲染图标）。
3. **`shell.overlay`（root list slot）—— 官方声明的全局常驻浮层槽位**  
   `packages/client/ui-layout/src/client/index.ts:98-107` 明确定义了根级累加槽位 `shell.overlay`（`{ kind: 'list', scope: 'root' }`），注释指出：
   > Frame-wide floating layer, above every column and outside their scroll containers. Deliberately generic and unowned by any feature: a badge, a toast stack or a status pill all belong here, and entries order among themselves.

   `AppFrame.tsx:292, 339-341` 无条件挂载 `shell.overlay`，**完全不受切换主面板、折叠侧栏或 Unpin 插件影响**。

> **架构建议（双保险挂载）**：
> - `sidebar.panellist`（`UpdaterIcon`）：专注渲染图标 + 红点角标（展开态、收起 56px 图标轨均清晰可见）。
> - `shell.overlay`（新增 `UpdaterPushOverlay`）：作为悬浮推送卡片的常驻挂载宿主；若需向后兼容极早期不含 `shell.overlay` 的宿主版本，在 `apply(ctx)` 中用 `try { ctx.slots.inject('shell.overlay', ...) } catch {}` 探测，并配合模块级标记，仅在 `shell.overlay` 不可用时降级由 `UpdaterIcon` 承载推送卡片，保证任何场景下卡片只挂载 1 份。

### 1.2 避免重复轮询的轻量共享方案：模块级单例 `status-store.ts`

当前 `src/client/view.tsx:31, 46-65` 在 `UpdaterPanel` 内直接持有 `snapshot/config/history/pending/restart` 状态并以 `STATUS_POLL_MS = 15_000` 轮询 `fetchStatus()`。若 `UpdaterIcon` / `UpdaterPushOverlay` 也各自拉取 `/status`，会出现双倍 HTTP 请求、面板操作后红点延迟 15 秒才消退、以及请求乱序覆盖等问题。

推荐在 `src/client/` 新增零外部依赖的模块级单例 `src/client/status-store.ts`（完全符合 `scripts/check-arch.mjs` 的 `client → shared/client` 约束）：

```ts
// 设计草图（src/client/status-store.ts）
export interface StatusStoreState {
  data: StatusResponse | null
  error: string | null
  lastFetchedAt: number
}

// 1. 订阅者分两类：'passive'（侧栏红点 / 悬浮推送）与 'active'（主面板展开）
//    - 仅 passive 订阅时：60_000 ms（或 30_000 ms）低频轮询
//    - 存在 active 订阅时：自动提速到 15_000 ms 保持实时日志同步
//    - 订阅者归零时：clearInterval 彻底停止轮询
// 2. inFlight Promise 合并 + 单调 seq 序号防乱序覆盖
// 3. 监听 document.visibilitychange：窗口隐藏时暂停轮询，恢复可见且距上次拉取 > 15s 时立即补拉一次
// 4. 暴露 reload(opts?) / applySnapshot(snapshot) / applyConfig(config) 供 UpdaterPanel 操作后即时写回，
//    让侧栏红点与悬浮卡片零延迟同步消退
```

**React 绑定方式与单测兼容**：
- React 18 原生提供 `useSyncExternalStore(subscribe, getSnapshot)`，可直接消除并发渲染撕裂；
- 若使用 `useSyncExternalStore`，需同步在 `scripts/verify-client.mjs:13-21` 的 `react` mock 中补齐 `useSyncExternalStore: (_sub, get) => get()`；
- 若希望最小改动测试垫片，使用 `useState(() => store.getSnapshot())` + `useEffect(() => store.subscribe(...))` 同样完全可行且无额外 React API 依赖。

---

## 二、`createPortal(..., document.body)` 样式隔离、`z-index` 与 `adoptStyles()` 兼容性

### 2.1 无 Shadow DOM 与 `adoptStyles()` 覆盖性

1. **宿主全链路为 Light DOM**：`packages/client/web/src/mount.ts` 将 React 应用直接挂载到普通 `HTMLElement`（`#root`），`AppFrame`、`SidebarRoot`、`ui-renderer` 均未使用 Shadow DOM。
2. **官方先例一致**：DSH 官方 `Toast` 组件（`packages/client/ui-primitives/src/client/Toast.tsx:78-99`）本身即采用 `import { createPortal } from 'react-dom'` 并挂载到 `document.body`。`AppFrame.module.css:99-100` 注释也明确提到 CSS 变量声明在 `html` 上以便「overlays portalled to `document.body` inherit it too」。
3. **`adoptStyles()` 完全生效，但须注意脱离 `.upd-root` 的继承差异**：
   - `src/client/styles.ts:88-95` 将 `<style id="dsh-plugin-updater-styles">` 追加到 `document.head`，作用域覆盖整个文档（含 `document.body` 下的 Portal 节点）。
   - 然而现有 `.upd-root` 定义了 `font-size: 13px; color: #e8eef8; box-sizing: border-box;`（`src/client/styles.ts:5`）。Portal 节点直接挂在 `document.body` 下，**不在 `.upd-root` 内部**，因此悬浮卡片根类名（如 `.upd-push-card`）必须显式自包含：
     - `box-sizing: border-box; font-size: 13px; line-height: 1.5; color: #e8eef8; font-family: inherit;`
     - `pointer-events: auto;`
     - `-webkit-app-region: no-drag;`（防止 Electron 桌面端窗口拖拽区吞掉按钮点击；`AppFrame.module.css:223-231` 明确指出 Electron `app-region` 按几何区域生效，挂载在 `#root` 之后的 `document.body` 节点配合 `no-drag` 最可靠）
     - 所有选择器严格使用 `.upd-push-*` 前缀，禁止裸标签选择器，杜绝污染宿主界面。

### 2.2 DSH 宿主完整 `z-index` 阶梯与推荐值

从 `deepseek-ai/deepseek-harness`（`841f76d3`）样式源码逐项核对的 `z-index` 分层如下：

| 层级 | `z-index` | 宿主元素与源码来源 |
|---|---|---|
| 右侧常规栏 | `10` | `AppFrame.module.css:246` |
| 列宽拖拽条 `.handle` | `11` | `AppFrame.module.css:256` |
| 顶栏折叠入口 `.leadingSeat` | `15` | `AppFrame.module.css:236` |
| 浮层槽位 `.overlayLayer`（`shell.overlay`） | `20` | `AppFrame.module.css:394` |
| 全屏右侧栏 | `40` | `AppFrame.module.css:230` |
| 窄屏抽屉遮罩 `.drawerMask` | `70` | `AppFrame.module.css:341` |
| 窄屏抽屉侧栏 `.sidebarCol` | `71` | `AppFrame.module.css:318` |
| 非 Portal Tooltip | `100` | `Tooltip.module.css:6` |
| 模态框 `Modal` / 图片灯箱 `ImageLightbox` | `1000` | `Modal.module.css:10`, `Toast.module.css:10` |
| 系统 `Toast` / Portal `Tooltip[data-portal]` | `1100` | `Toast.module.css:12`, `Tooltip.module.css:28` |

**关键结论**：
- **为什么不能只靠 `shell.overlay` 直接渲染而不走 Portal？** 因为 `.overlayLayer` 的 `z-index` 仅为 `20`（形成独立层叠上下文），会被全屏右侧栏（`40`）和窄屏侧栏抽屉（`70/71`）直接盖住。
- **最佳实践**：将组件注册在 `shell.overlay`（享受根级常驻生命周期），内部通过 `createPortal(..., document.body)` 输出固定定位卡片，设置 **`z-index: 900`**（定位 `position: fixed; right: 20px; bottom: 20px; width: min(360px, calc(100vw - 32px));`）。`900` 高于一切主界面、抽屉与普通 Tooltip（≤ 100），但低于宿主模态确认框/灯箱（`1000`）与瞬时系统 Toast（`1100`），绝不抢占高优先级弹窗。

### 2.3 构建与验证脚本的配套检查（实测发现的坑）

1. **打包与运行期已就绪**：
   - `build.mjs:24` 已将 `'react-dom'` 列入 `external`；
   - DSH 宿主 `packages/client/web/src/seed.ts:37` 已向 `window.__ModuleLoader__` 静态播种 `'react-dom'`。
2. **开发期两处需同步补齐**：
   - **TypeScript 类型**：`package.json:48-55` 安装了 `react-dom: ^18.3.1` 与 `@types/react`，但**未安装 `@types/react-dom`**。实现时应在 `src/client/dsh-shims.d.ts` 中补一行最小模块声明（延续仓库零冗余依赖风格），或添加 `@types/react-dom`：
     ```ts
     declare module 'react-dom' {
       export function createPortal(children: unknown, container: Element): JSX.Element
     }
     ```
   - **客户端冒烟脚本**：`scripts/verify-client.mjs:12-30` 的 `requireFn` 当前只 mock 了 `'react'` 和 `'react/jsx-runtime'`，且 `document` mock 缺少 `body`。引入 `react-dom` 后需在 `verify-client.mjs` 中补齐：
     - `if (name === 'react-dom') return { createPortal: (node) => node }`
     - `document.body = {}`

---

## 三、点击「去处理」切换到 `dsh-plugin-updater` 面板的可行性与降级链

### 3.1 原生 API 实证：`ctx.layout.selectPanel()`

查证 `packages/client/ui-layout/src/client/index.ts:36-41, 193-196` 与 `service.ts:27-79`：

- DSH 宿主在客户端 Cordis 上下文通过 `ctx.reflect.provide('layout', layout)` 注册了 `layout` 服务（接口 `ILayout`）：
  ```ts
  export interface ILayout {
    readonly panelInfo: HostObservable<{ readonly activePanelId: string | null }>
    selectPanel(panelId: string | null): void
    toggleSidebar(): void
    // ...
  }
  ```
- 调用 `ctx.layout.selectPanel('dsh-plugin-updater')` 会校验 `main` 槽位是否已注册对应 `key`，随后直接将中央视图切换到 `UpdaterPanel`，且**保留当前会话不被重置**。
- `SidebarRoot.tsx:83`（点击侧栏面板行）以及官方 `ui-plugin-manager` 的 `pluginNavigation.openList()` 底层调用的正是同一个 `layout.selectPanel(id)`。
- **附带收益**：通过 `ctx.layout.panelInfo.getSnapshot().activePanelId === 'dsh-plugin-updater'`（以及订阅 `panelInfo.subscribe(...)`），客户端可以准确判断「用户当前是否已经身处更新台面板」——若已经在面板内，直接抑制右下角悬浮推送卡片，只展示面板顶部告警卡，避免重复打扰。

### 3.2 安全接入方式与三级降级策略

**注意不要把 `'layout'` 写入 `export const inject = ['slots']`**：在缺失 `layout` 服务或极简测试环境（如 `verify-client.mjs`）中，硬声明依赖会导致插件挂起。应参考 DSH 官方 `ui-entry-customization/README.md` 的可选读取模式，在 `apply(ctx)` 阶段可选捕获 `layout` 服务，并实现三级降级：

1. **L1（首选：宿主原生 API）**  
   在 `apply(ctx)` 中读取 `(ctx.get?.('layout') ?? (ctx as Record<string, unknown>).layout)`，若存在 `selectPanel` 方法，点击「去处理」时在 `try/catch` 内调用 `layout.selectPanel('dsh-plugin-updater')`，并立即收起悬浮卡片。
2. **L2（可靠降级：无障碍属性精准定位侧栏按钮）**  
   若旧版宿主未暴露 `ctx.layout.selectPanel`（或 L1 抛错），利用 `SidebarRoot.tsx:74-80` 源码确认的稳定无障碍属性（不依赖哈希 CSS 类名）：
   ```ts
   const btn =
     document.querySelector<HTMLButtonElement>('nav button[aria-label="插件更新台"]') ??
     document.querySelector<HTMLButtonElement>('button[aria-label="插件更新台"]')
   if (btn !== null) {
     btn.click()
     return true
   }
   ```
   `aria-label` 直接来自插件注册的 `label: '插件更新台'`（`src/client/index.tsx:21`），在展开态与收起 56px 图标轨均稳定存在；仅当插件被用户 Unpin 进「更多」菜单时 DOM 中不存在该按钮。
3. **L3（兜底交互：卡片内明确指引）**  
   若 L1 与 L2 均未成功，不静默无反应，而是将卡片内操作区切换为清晰中文提示：**「未能自动跳转，请点击左侧栏（或「更多」菜单）中的「插件更新台」查看详情」**，并保留「知道了」关闭按钮。

---

## 四、基于 `bootStartedAt` 与存储实现「每次启动最多推 1 次」的精确去重设计

### 4.1 后端现状缺口与热重载漂移防护

查证本仓库后端代码发现两处必须提前处理的问题：

1. **接口缺口**：`src/index.ts:42` 已计算 `bootStartedAt` 并通过 `src/index.ts:104` 传入 `mountRoutes()`，但 `src/app/routes.ts:158-165` 的 `GET /plugins/dsh-plugin-updater/status` 当前仅返回 `{ snapshot, config, history, pending, restart, build }`，**尚未透出 `bootStartedAt`**。M3 实现时需在 `/status` 响应中补齐 `bootStartedAt: deps.bootStartedAt`（并同步更新 `src/client/api.ts` 的 `StatusResponse`）。
2. **热重载毫秒抖动陷阱**：`src/index.ts:42` 当前写法为：
   ```ts
   const bootStartedAt = new Date(Date.now() - process.uptime() * 1000).toISOString()
   ```
   由于 `process.uptime()` 是高精度浮点秒数而 `Date.now()` 为整数毫秒，若同一次 DSH 进程内插件触发 Cordis 热重载重新执行 `apply()`，两次计算结果可能相差 ±1–2 ms。  
   **修复建议**：
   - 在 `src/index.ts` 将 `bootStartedAt` 向下取整到整秒：`new Date(Math.floor((Date.now() - process.uptime() * 1000) / 1000) * 1000).toISOString()`（兼容既有 `markEffective` 比较语义）；
   - 前端构造去重键时同样取整秒切片 `bootKey = bootStartedAt.slice(0, 19)`（格式 `YYYY-MM-DDTHH:mm:ss`），确保热重载绝不误判为新启动，而真正重启 DSH 必然跨秒。

### 4.2 `localStorage` vs `sessionStorage` 对比与选型

| 场景 | `sessionStorage` | `localStorage`（推荐） |
|---|---|---|
| 切换面板 / 折叠侧栏 | 保留（不重复弹） | 保留（不重复弹） |
| 当前窗口 F5 刷新 | 保留（不重复弹） | 保留（不重复弹） |
| DSH Web 新开标签页（宿主未重启） | **清空 → 会重复弹窗** | **同 origin 共享 → 不重复弹** |
| Electron 重建窗口（宿主未重启） | **清空 → 会重复弹窗** | **保留 → 不重复弹** |
| DSH 真正重启（动态端口 / 固定端口） | 新会话重新弹 | **`bootKey` 变化（或端口换 origin）→ 精确重新弹 1 次** |

> 注：`docs/插件说明.md:220` 说明 `web-port.txt` 每次重启端口都会变化。动态端口下重启本身就会切换 origin；而固定端口（如 `dsh web --port 3100`）或 Electron 固定 origin 下，则完全依靠 `bootKey` 区分启动周期。**`localStorage` + `bootKey` 在全部场景下均精确成立**。同时所有 `localStorage` 访问需包裹 `try/catch`，异常时自动降级到模块级内存变量 `lastSeenBootKey`。

### 4.3 精确去重键与额度消耗状态机

为避免 `localStorage` 随重启次数无限堆积历史键，采用**单键覆写**而非按 `bootStartedAt` 建多键：

- **存储键名**：`dsh-plugin-updater:push-seen-boot`
- **存储结构（JSON）**：
  ```json
  {
    "v": 1,
    "bootKey": "2026-12-03T11:00:00",
    "shownAt": "2026-12-03T11:00:18.420Z",
    "dismissedAt": null,
    "digest": "health:1|failed:2|restart:1"
  }
  ```

**精确判定规则（严格对齐 ADR-0005）**：

1. **前置门控（不满足时不弹窗、且不消耗本次启动额度）**：
   - `/status` 尚未返回或 `bootStartedAt` 为空；
   - `config.notifyMode === 'silent'`，或处于静默时段 / 临时勿扰期；
   - 当前已在 `dsh-plugin-updater` 面板（`activePanelId === 'dsh-plugin-updater'`）；
   - 当前三类未处理问题（健康体检异常 / 更新失败 / 等待手动重启）汇总数量为 `0`。
2. **去重判定**：
   - 读取 `dsh-plugin-updater:push-seen-boot`，若 `record?.bootKey === currentBootKey`，说明本次 DSH 启动周期已推送过 1 次 → **绝不再弹**（仅维持侧栏红点与面板顶部告警卡）。
3. **合并弹出与立即落盘**：
   - 首次满足条件时，将当前全部未处理问题合并为 **1 张**悬浮卡片弹出；
   - **在弹出瞬间立即写入 `localStorage`**（而非等到用户点关闭才写），防止卡片展示期间用户直接按 F5 刷新或新开标签页导致二次弹出；
   - 用户点击「去处理」或「知道了 / 关闭」时，关闭卡片并更新 `dismissedAt`；
   - 真正重启 DSH 后 `bootKey` 更新，若上次未处理的问题依然存在，则在新的启动周期重新合并推送 1 次。

---

## 五、M3 落地实施清单（供后续拆票参考）

1. **后端最小改动（`src/index.ts`, `src/app/routes.ts`）**：
   - `bootStartedAt` 整秒归一化，并在 `GET /plugins/dsh-plugin-updater/status` 中透出 `bootStartedAt`。
2. **前端共享状态层（新增 `src/client/status-store.ts`）**：
   - 模块级单例状态订阅、自适应轮询节拍（面板开 15s / 后台常驻 30–60s）、`visibilitychange` 节流、in-flight 合并与操作后即时写回。
3. **前端导航与去重工具（新增 `src/client/inapp-notify.ts` 或拆分模块）**：
   - 封装 `openUpdaterPanel()`（L1 `ctx.layout.selectPanel` → L2 `aria-label` DOM 点击 → L3 文案兜底）；
   - 封装 `localStorage` 单键覆写去重状态机与静默/勿扰门控。
4. **UI 组件与样式（`src/client/index.tsx`, `src/client/view.tsx`, `src/client/styles.ts`, 新增 `src/client/push-card.tsx`）**：
   - `UpdaterIcon` 消费单例状态渲染未处理问题红点；
   - 注册 `shell.overlay`（带降级防重）承载 `UpdaterPushOverlay`，内部 `createPortal(..., document.body)` 渲染 `z-index: 900`、自包含样式与 `-webkit-app-region: no-drag` 的右下角悬浮卡片。
5. **类型与验证垫片（`src/client/dsh-shims.d.ts`, `scripts/verify-client.mjs`）**：
   - 补齐 `react-dom` 的 `createPortal` 与 `ctx.layout` 最小类型声明；
   - `verify-client.mjs` 补齐 `react-dom` mock、`document.body` 及 `shell.overlay` 注册校验。

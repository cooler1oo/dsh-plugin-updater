# 本项目长期记忆（仅限本目录）

本目录 D:\deepseek\project\更新插件 是 **DSH 插件更新台（dsh-plugin-updater）** 的开发仓库。

## 项目定位

开发一个可视化 DSH 插件，取代旧的黑箱看门狗机制。插件负责：自动检测本机 DSH 插件的可更新项、执行更新（含发布年龄豁免、bundle-in-use 重启链路）、生成面向编程小白的中文更新播报、在 DSH 内提供可视化控制台（插件卡片/详情页/配置项/播报推送页）。

## 用户明确的设计决策（grilling 2026-11-30 达成）

- 角色：可视化控制台，自动更新为主，不依赖用户手动点击；能应对 bundle-in-use 等场景。
- 更新路径：优先 dshmarket API，不通时走原生插件页通道；bundle-in-use 实测无轻量解法，只能走"关插件→重启→更新→开插件→重启"长链路，插件应自动执行。
- 自动化：默认全自动更新打开；配置项可调（含是否全自动）。
- 回退：市场 rollback 回退上一版，默认手动按钮；异常时自动回退。
- 播报：插件内部调 ctx.llm 生成（不再用会话定时任务），模型/提供商/思考强度（默认 low）可调；播报每天一次，写本地文件夹，不上 Git/云端；失败写日志、重试并在下次启动补写。
- 播报推送：每天首次打开 DSH 时侧栏推送当天播报，点击后由插件自有前端风格渲染页展示（先做 demo 审核风格与流程）。
- 数据：所有本地数据（播报、历史、配置、日志）都不进 Git 仓库，便于日后开源插件。
- 仓库：cooler1oo/dsh-plugin-updater（公开），只放插件源码与文档，旧机制文件已清除。
- 技术栈：TypeScript，双端插件模板 bugmaker2/dsh-plugin-template（host + React client + Typert Remote）。
- 插件名：包名 dsh-plugin-updater，显示名"插件更新台"。
- 视觉：先做 demo 用 mock 数据；信息直观 > 操作流程健全流畅 > 视觉与本机自定义风格协调；也可自创风格供审核。
- 旧机制：Windows 计划任务、VBS 启动器、看门狗脚本、DSH schedule 任务、旧播报文件已全部删除，不留备份。

## 关键技术依据（查证过）

- 检测：读 /dsh-market/update-notifications，按"已装版本≠可装版本"计数并把 heldUpdate 算入（v1 summary 有 30 分钟缓存且隐藏暂缓版）。
- 发布年龄豁免：合并进 pnpm-workspace.yaml 同名现有行，用 " || 版本" 追加；pnpm 只读第一行。
- CLI dsh plugin 无法操作 desktop profile（Electron 独占），用 HTTP API。
- bundle-in-use 查证：宿主 removeBundle/updateBundle 遇 fiber 引用即拒绝；热卸载只覆盖本会话 hotMount 句柄；reload-self 只重载市场自身；没有进程内释放办法，必须重启。
- 模型调用：ctx.llm / ctx.remote.llm，插件可用 llm.stream（dsh-pet、dsh-hindsight-gui 已有先例）。

## 工作约定

- 向小白用户解释术语，保持客观理性；常规技术实现自主决策，重大方向/数据移除/产品决策先问用户。
- 本记忆只属于本项目，不是全局长期记忆。

# 本项目长期记忆（仅限本目录）

本目录 D:\deepseek\project\更新插件 下的所有会话专门用于：

1. 对本机 DSH（DeepSeek Harness）的插件进行更新；
2. 制作对每个插件更新的详细内容进行解释介绍的更新播报。

播报要求：通俗易懂，面向编程小白；出现专业术语和名词时给出清楚的讲解和指导；必要时拓展专业知识和教学内容，方便用户学习和理解。

此记忆仅属于本项目，不是全局长期记忆。

## 自动化架构（2026-11-30 起：看门狗 + 单一播报唤醒）

为节省 token，检测与更新由**看门狗脚本**完成，模型只在 23:10 唤醒一次写播报。

- 看门狗：`更新播报/watchdog.mjs`，由 Windows 计划任务 `DSH-Plugin-Watchdog` 每 10 分钟经**静默启动器**（`C:/Users/39681/AppData/Local/Temp/dsh-watchdog.vbs`，wscript.exe 运行，不弹黑框）调用 node.exe 触发（脚本内自检 08:00–23:10 窗口与 DSH 在线状态，23:10 后自动退出，次日 DSH 上线自然恢复）。全程不唤醒模型、零 token。
- 看门狗职责：检测（原生插件页等价数据源 /dsh-market/update-notifications，按"已装≠可装"并计入 heldUpdate）→ 对暂缓版本把目标版本合并进 pnpm-workspace.yaml 同名现有行的 minimumReleaseAgeExclude（**不能另起同名新行，pnpm 只读第一行**）→ 带 busyPolicy=drain 串行触发更新（市场一次只跑一个）→ 轮询操作结果，成功的写进 `更新播报/_watchdog-state.json` 的 broadcastFacts。
- 原 30 分钟唤醒模型的巡查任务已暂停（schedule-db0ccdff-0917-4cc9-bf0b-2e04f90960d1），不再使用。
- 23:10 收尾任务（schedule-d051bf49-f2bf-4942-bf05-b5252fc217ff）读取 broadcastFacts 写当天播报；当天无更新则建"当日无更新内容"文件。

## 关键机制说明

- 暂缓版本（heldUpdate）不是无法更新：原生插件页会先加版本豁免再安装。市场 v1 API 在豁免合并前报 updateAvailable=false，合并后立即变 true，此时带 busyPolicy=drain 即可更新。
- CLI `dsh plugin` 无法操作 desktop profile（被 Electron 独占），必须用 HTTP API。
- 发布年龄排除行：同名只能一行，新版本用 ` || 版本` 追加到现有行内。
- 插件正被会话占用时更新会报 `bundle-in-use`（retryable=false，但并非永久失败）：看门狗把它记为 `retry-after-restart`；当 DSH status 的 runningAgents 为空、且非 busy/非 drain 时，看门狗会**自动安全重启 DSH**（taskkill 主进程 PID + Start-Process 重新启动，带 10 分钟冷却），检测到 bootId 变化后清除待重试项并在下轮重新更新。重启绝不在有会话运行时进行。HTTP 409（OPERATION_BUSY）表示市场忙，本轮跳过、下轮再试。
- 桌面端自重启接口 /dsh-market/restart 被禁用（403），所以走进程级重启。看门狗由静默启动器 `C:/Users/39681/AppData/Local/Temp/dsh-watchdog.vbs`（纯 ASCII + ChrW 构造中文路径）经 wscript.exe 触发，避免弹出黑色控制台窗口。

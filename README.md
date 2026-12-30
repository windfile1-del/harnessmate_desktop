# HarnessMate Desktop

开放式、极简内核 + 平级插件驱动的多 AI Coding Harness 桌面工作台。统一管理多实例 `Codex CLI`、`Antigravity CLI (agy)`、`Claude Code CLI`、ACP 兼容 CLI 与隔离第三方引擎插件，支持无损跨引擎上下文接力、多引擎并行编排、`HM-Remote v1`（HTTPS/WSS）移动远程控制，以及内置 AI Plugin Builder（插件工坊）。

## 架构概览（极简内核 + 平级插件）

除极简内核外，应用布局、聊天、会话存储/运行时、历史导入、全文搜索、Git 检查点与工作树、终端、审批中心、插件管理、开发工具与远程访问均作为**平级插件**按组合配置动态加载：

- `packages/protocol`: 统一规范事件模型（`CanonicalEvent`、`TurnBlock`）、原生上下文占用快照（`contextSnapshot`）、运行中追加回执（`steeringTarget` / `checkSendReceipt`）与 `HM-Remote v1` 协议定义。
- `packages/plugin-api` & `packages/plugin-sdk`: Plugin SDK V4/V5 公共契约、`@harnessmate/plugin-sdk/testing` 离线测试夹具库与脚手架模板。契约变更需通过 `pnpm contracts:generate` 与 `pnpm contracts:check`。
- `packages/daemon`: 极简 Node.js 22+ 守护进程内核（仅初始化 `KernelDatabase` 6 张内核表、`KernelAuthRegistry`、`KernelHttpRouter`、`WsGateway` 与 `PluginManager`），各领域插件在 `apply(ctx)` 中按 `ctx.db` 独立管理自身 SQL 表与启动恢复。内核与全部预装插件均受构建期静态可达图与 SQL/符号审计保护（`daemon-kernel-metafile.json` / `bundled-plugins-metafile.json`）。
- `packages/web`: React 19 + Tailwind v4 极简应用入口宿主（`ApplicationEntryHost`）与独立恢复页（`#kernel-recovery`）；默认桌面布局为 **Blue V10 原样工作台**（`hm.plugin.v10-html-native`），并内置管理页、插件工坊与远程访问 UI 插件。
- `packages/electron`: 轻量桌面壳（自动托管本地 Daemon、安全模式 `--safe-mode`、系统托盘保活、原生桌面视图与本地目录桥接，以及 Windows 便携 `.exe` 隔离打包）。
- `plugins/bundled/`: 49 个平级预装插件（涵盖 Codex / AGY / Claude / ACP 驱动、`hm.plugin.codex-workbench`、`hm.plugin.agy-workbench-default`、`hm.plugin.v10-html-native`、`hm.plugin.approval-center`、`hm.plugin.multi-harness-orchestrator`、`hm.plugin.context-compression`、`hm.plugin.terminal-workspace`、`hm.plugin.triage-inbox`、`hm.plugin.legacy-compat` 等）。

## 核心特性

- **统一多实例 Harness 架构**：通过 `HarnessDriverV2` 能力声明、环境变量/目录隔离（`CODEX_HOME` / `CLAUDE_CONFIG_DIR` / AGY 独立 profile）与运行中追加（Codex / 满足版本与生命周期条件的 AGY），支持原生上下文窗口占用计量（[docs/native-context-occupancy.md](docs/native-context-occupancy.md)）。
- **Blue V10 原样工作台 & 可替换应用壳**：默认通过 `application.view.v1` 绑定 **Blue V10 原样工作台**（`hm.plugin.v10-html-native`），也支持按组合替换为外部布局插件（如 `hm.plugin.liquid-studio`）；任何布局异常或空组合均回落到独立 `KernelRecoveryView` 恢复组合。
- **Context Handoff Protocol v2 & 结构化任务账本**：自动沉淀任务目标、步骤清单、修改文件与验证结果（同步落盘 `.harnessmate/task-ledger.md`），支持敏感信息出站脱敏与跨引擎续接。
- **Git 检查点、Worktree 与安全回滚**：隐藏 Git Ref 每轮零污染快照、回滚前重新校验文件树、基于 Git 2.38+ 预检结果的 Worktree 合并与非强制删除保护。
- **HTTPS/WSS 移动远程控制（`core.remote-mobile`）**：默认桌面仅监听 loopback，远程访问强制使用 HTTPS/WSS 并校验服务端证书，禁止明文 HTTP/WS 局域网监听（详见 [docs/remote-https.md](docs/remote-https.md)）。
- **插件工坊（`hm.plugin.developer-tools`）与真实插件生态**：支持受信任本地目录热重载、沙箱权限授权、逐文件审阅与版本回退。

## 对话命令与历史导入

在会话输入框输入 `/`，菜单会跟随当前引擎。原生命令由内置的 `core.harness-commands` 插件提供，可在插件中心启停：

| 指令 | 用法 |
| --- | --- |
| `/model` | 查看模型，或用 `/model <ID>` 选择模型；用 `/model default` 恢复 CLI 默认。 |
| `/plan` | 进入计划模式，可附任务直接启动一轮；用 `/plan off` 回到手动权限模式。 |
| `/usage` | 查看 Codex 订阅用量、Claude 原生用量输出，或 AGY 本地已记录用量与官方客户端引导（**不执行主动 AGY 额度探测**）。 |
| `/compact` | 压缩当前原生会话的模型上下文。Claude 支持附加摘要重点。 |
| `/goal` | 使用底层引擎的目标模式。Codex 支持 `status`、`pause`、`resume`、`clear`。 |
| `/plugin` | 查看原生插件，或用 `/plugin install <插件[@市场]>` 安装。Claude 支持 `/plugin reload`。 |
| `/skills` 和 `/skill <名称> [参数]` | 查看或调用当前环境提供的技能。 |

> **合规边界说明**：AGY 集成不执行任何主动额度/配额探测，仅保留被动 ACP 事件与本地已记录用量；原生命令执行要求受信任入口传递的运行时来源证明（provenance）。

历史导入支持 Codex 桌面端/CLI、AGY 桌面端/CLI 与 Claude Code 的本地记录，保留用户/助手文本历史及原生会话绑定，重复导入同一来源与原生 ID 会直接打开已有会话。

## 快速启动

```bash
pnpm install
pnpm build
```

### 方式一：带构建指纹校验的一键源码启动（Windows 推荐）

开发插件时，双击 `Start-HarnessMate-Dev.cmd` 或运行 `pnpm dev:plugins`。
启动器会检查源码和已有产物，必要时先做一次源码构建。随后保存插件源码即可增量构建并热重载，无需生成 EXE。
普通桌面和便携版可直接[创建插件、关联目录或修改内置功能](docs/plugin-api/desktop-plugin-customization.md)。仓库源码的自动编译见[插件开发与热重载](docs/plugin-api/plugin-development-watch.md)。

双击根目录 `Start-HarnessMate.cmd`，或运行：

```bash
node scripts/start-desktop.mjs
# 仅构建并刷新指纹：node scripts/start-desktop.mjs --build-only
# 强制重建：node scripts/start-desktop.mjs --rebuild
# 软件渲染：node scripts/start-desktop.mjs --software-rendering
```

### 方式二：打包独立 Windows 便携 `.exe`

```bash
pnpm pack:exe
# 自动在独立临时目录执行 electron-builder（规避 pnpm 工作区依赖扫描冲突）
# 输出位于 packages/electron/release/HarnessMate-Desktop-0.6.2-portable.exe
```

### 方式三：独立 Daemon + 前端开发模式

```bash
# 终端 1：启动本地守护服务（默认 127.0.0.1:4789）
pnpm dev:daemon

# 终端 2：启动前端 Vite 开发服务器（http://localhost:5173，需设置 HARNESSMATE_DEV=1 允许开发来源）
pnpm dev:web
```

## 质量检查与测试

```bash
pnpm contracts:check
pnpm typecheck
pnpm build
pnpm --filter @harnessmate/electron run stage
pnpm test
```

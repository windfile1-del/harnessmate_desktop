# HarnessMate Desktop — 文档索引

> **上下文精简规则**：查阅文档时**先读本文件**，只打开任务相关的单篇文档。除非任务明确追溯历史，否则**不要**递归扫描 `docs/`，也不要加载 `archive/`、`plugin-decoupling-batch-*`、`phase-agy-native-parity/`、`overnight-qa-*/` 或往期 `changelog/*.md`。

## 必读入口

| 文档 | 用途 | 体积控制 |
| --- | --- | --- |
| [../AGENTS.md](../AGENTS.md) | 架构铁律、插件边界、合规约束与文档维护规则 | 核心规范 |
| [../README.md](../README.md) | 仓库概览、启动/打包/测试命令、指令速查 | 总览 |
| [CHANGELOG.md](CHANGELOG.md) | 变更日志总索引（按月分片，只链最新月） | ≤ 50 行 |
| [changelog/2026-12.md](changelog/2026-12.md) | 当月功能/修复/发布记录（每条 ≤ 3 行） | 按月分片 |
| [KNOWN-ISSUES.md](KNOWN-ISSUES.md) | 当前**尚未修复**的问题与待办（修完即删） | ≤ 120 行 |

## 自动生成契约文档（受 `pnpm contracts:check` 约束）

仅在修改 `packages/plugin-api/src` 或开发插件时按需读取：

- [plugin-api/plugin-api.api.md](plugin-api/plugin-api.api.md) — 公共 API 签名总表
- [plugin-api/services.md](plugin-api/services.md) — 公共服务契约列表
- [plugin-api/slots.md](plugin-api/slots.md) — UI 插槽清单
- [plugin-api/events.md](plugin-api/events.md) — 事件清单
- [plugin-api/ai-builder-context.md](plugin-api/ai-builder-context.md) — 插件工坊上下文摘要
- [plugin-api/manifest-v4.schema.json](plugin-api/manifest-v4.schema.json) — 清单 JSON Schema

## 专题文档（按需单篇读取）

| 主题 | 文档 | 说明 |
| --- | --- | --- |
| 个人 Agent | [personal-agent.md](personal-agent.md) | 专属会话、任务、手机与 Android 接入及复现 |
| 插件自定义与热更新 | [plugin-api/desktop-plugin-customization.md](plugin-api/desktop-plugin-customization.md) | `plugin-inbox` 一键热更新（`pnpm publish:plugin-update`）及 `hm_plugin_project` 定制/回退 |
| 插件源码监听热重载 | [plugin-api/plugin-development-watch.md](plugin-api/plugin-development-watch.md) | `--watch-plugins` / `Start-HarnessMate-Dev.cmd` 自动增量构建 |
| 插件管理与开发工具 | [plugin-api/management-development.md](plugin-api/management-development.md) | Management / Developer Tools API 与示例 |
| 极简内核与远程解耦 | [plugin-api/remote-and-kernel.md](plugin-api/remote-and-kernel.md) | 远程解耦、认证与内核边界参考 |
| AGY 官方 ACP Worker | [plugin-api/agy-official-acp-worker.md](plugin-api/agy-official-acp-worker.md) | Windows 签名验证与启用策略 |
| 会话交互与审批 | [plugin-api/session-interactions.md](plugin-api/session-interactions.md) | 审批/提问/权限交互契约 |
| 会话续接与进度 | [plugin-api/session-continuity-and-progress.md](plugin-api/session-continuity-and-progress.md) | 续接进度契约 |
| 跨引擎上下文续接 | [session-continuity.md](session-continuity.md) | Handoff / 增量同步 / 任务账本机制 |
| 原生上下文占用 | [native-context-occupancy.md](native-context-occupancy.md) | `contextSnapshot` 计量规则 |
| 账号与用量 | [account-usage.md](account-usage.md) | 多账号额度与用量统计 |
| 远程 HTTPS/WSS | [remote-https.md](remote-https.md) | 移动远程 TLS 配对与安全策略 |
| HM CLI P0 | [hm-cli-p0.md](hm-cli-p0.md) | 内置 `@harnessmate/hm-cli` 说明 |
| HM CLI 调研 | [harnessmate-cli-research.md](harnessmate-cli-research.md) | 调研记录（已完成 P0 后仅按需查阅） |
| 桌面运行时评审 | [desktop-runtime-review-2026-12-12.md](desktop-runtime-review-2026-12-12.md) | 2026-12-12 桌面端快照评审 |
| V10 前端评审 | [v10-frontend-review.md](v10-frontend-review.md) | 2026-12-12 Blue V10 评审 |

## 历史与归档（默认禁止预加载）

- [archive/README.md](archive/README.md) — 已废弃草案、早期调研、合规审计与旧计划
- `plugin-decoupling-batch-1/` ~ `plugin-decoupling-batch-6/` — B1–B6 解耦批次报告（已闭环）
- `phase-agy-native-parity/` — AGY 原生对等阶段报告与证据
- `overnight-qa-2026-12-19/` — 2026-12-19 全栈 QA 验收记录

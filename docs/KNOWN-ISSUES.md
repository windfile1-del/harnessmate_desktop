# 已知问题与待修清单

> **只保留当前未修复项**（保持 ≤ 120 行）。修复后必须立刻从此文件删除，并在当月 `docs/changelog/YYYY-MM.md` 写入 1–3 行摘要。已修复的历史项 `#1–#8` 见 [changelog/2026-12.md](changelog/2026-12.md)。

## #9 Codex 同一 HarnessMate 会话被拆分成多个 Codex 桌面端原生线程

- **范围**：`hm.plugin.session-runtime-default` + `hm.plugin.session-handoff-default`（确认于 `2026-12-26`）
- **根因**：`sess_15a5d9414387` 在 `compression.chunk_ready` → `usage.updated (contextSnapshot: null)` 后触发 `compiled?.forceFreshNativeSession && !expectedNativeHandle`（[session-runtime-default/index.ts](../packages/daemon/src/plugins/session-runtime-default/index.ts#L2563-L2577)、[L1864-L1880](../packages/daemon/src/plugins/session-runtime-default/index.ts#L1864-L1880)），清空 `nativeSessionId` 并新建 `thread/start`；并非 `thread/resume` 失败回退（`md阅读器` 的 4 条空标题线程是 `spawn_agent` 原生子代理，非拆分）。
- **方向**：复核 `session-handoff-default/index.ts` 置位 `forceFreshNativeSession` 的条件，确保同引擎持续对话（含压缩后续聊）不无故重开原生线程。

## #10 账号与用量插件统计字段不全且 `session_runs.usage_json` 为空

- **范围**：`core.harness.codex` + `hm.plugin.v10-html-native` + `hm.plugin.session-runtime-default` / `session-data-default`（确认于 `2026-12-26`）
- **根因**：
  - [codex-adapter.ts](../packages/daemon/src/harnesses/codex-adapter.ts#L352-L449) 丢弃了 `rateLimitsByLimitId`、`credits`、`spendControlReached`、`ordinaryUsageAllowed`、`rateLimitReachedType`、`accountId`/`workspaceName`、`longestRunningTurnSec`、`longestStreakDays`，将 `dailyUsageBuckets` 截断为 `slice(-14)`，且 `account/usage/read` 超时仅 `2_000ms`。
  - [UsageAccounts.tsx](../packages/web/src/plugins/v10-html-native/UsageAccounts.tsx) 未渲染 `lifetimeTokens`/`peakDailyTokens`/`currentStreakDays`/`credits`/`local*Tokens` 等已有字段。
  - 实测 `harnessmate.db` 中 `419 / 419` 条 `session_runs.usage_json` 均为空；仅 4 个适配器实现 `readUsageLimits()`。
- **方向**：补全 Codex 限额与统计解析、放宽超时、完善 UI 展示，并修复轮次最终用量落盘 `session_runs.usage_json`。

## #11 Codex 无法经 `harnessmate_session_tools` 正常调用子代理

- **范围**：`core.harness.codex` + `core.session-model-tools`（确认于 `2026-12-26`）
- **根因**：`auto` 模式未设 `default_tools_approval_mode` 报错 `approval policy is never`；`accept_edits` 模式下 `mcpServer/elicitation/request` 非简单表单静默 `decline`；`mcpToolCall` 丢弃 `item.error?.message`；缺少委派引导导致 Codex 回退去 shell 调用无头 `agy`。

## #12 Codex 外部切换账号 / 工作区 / `config.toml` 后长驻进程不同步

- **范围**：`core.harness.codex`（确认于 `2026-12-26`）
- **根因**：未监听 `CODEX_HOME\auth.json` 与 `config.toml` 变化，长驻 `codex app-server` 继续缓存旧工作区凭据与网关地址；尚未接入 `codex-cli 0.180.0` 已支持的 `accountSession/list`、`accountSession/switch`。

## #13 Codex `turn` 阶段 `invalid_encrypted_content` 缺少提示与恢复路径

- **范围**：`core.harness.codex`（确认于 `2026-12-26`）
- **根因**：[codex-adapter.ts](../packages/daemon/src/harnesses/codex-adapter.ts#L940-L950) 仅在 `thread/resume` 失败时回退 `thread/start`；`turn` 阶段遇到 `magpie1:` 等不可解密压缩块返回 400 时直接吐原始 JSON，缺少中文原因提示与重建/交接引导。

## #14 HM CLI 热更新后刷新模型列表仍只返回 1 个

- **范围**：`core.harness.hm`（排查未收尾于 `2026-12-26`）
- **根因**：产物已含 `fetchCompatibleModels` 且独立 Node 请求 `http://127.0.0.1:3425/v1/models` 可返回 63 个模型，但 Electron daemon 内 `GET /api/v1/harnesses?refresh=1` 仍返回兜底 `modelCount: 1`，待排查回退分支。

## #15 受限 Linux 环境中读取网络接口失败

- 受限容器禁止 uv_interface_addresses 时，远程插件读取网卡地址会抛错，移动配对和 TLS 设置可能返回 500。仅在个人 Agent 测试进程中将无权枚举的网卡列表置空。正式环境需要允许宿主读取网卡，未改动原有远程插件。

## #16 个人 Agent 尚未接入私有 Android 主工程

- 独立伴侣和原生配对协议已交付。缺少当前私有移动端源码，原 App 聊天入口、历史适配和升级签名仍需在该工程接入。参考 [personal-agent.md](personal-agent.md)。

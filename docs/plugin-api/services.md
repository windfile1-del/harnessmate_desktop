# 宿主服务与配置

由 `pnpm contracts:generate` 生成。插件 API 4.0.0。

第一方服务按名称注册。第三方 V4 隔离插件可在声明 `service:provide:<name>` 或 `harness:driver:register` 并获授权后提供公共契约、`harness.driver.<driverId>.v1` 同类驱动（含 `codex`/`claude`/`acp`/`agy`）、`agy.runtime.v1`、`agy.accounts.v1`、`agy.workbench.v1` 或自定义命名空间服务。公开契约见下表。

- `agy.accounts.v1`
- `agy.runtime.internal`
- `agy.runtime.v1`
- `agy.workbench.v1`
- `application.view.v1`
- `approval-center`
- `approval.policy.v1`
- `attachments`
- `browser.v1`
- `chat.view.v1`
- `checkpoints`
- `codex.runtime.v1`
- `compressor`
- `developer.tools.v1`
- `failover`
- `filePreview.v1`
- `files`
- `git`
- `git.checkpoint.v1`
- `git.workspace.v1`
- `handoff`
- `harness.acp`
- `harness.agy`
- `harness.claude`
- `harness.codebuddy`
- `harness.codex`
- `harness.copilot`
- `harness.deepseekharness`
- `harness.driver.acp.v1`
- `harness.driver.agy.v1`
- `harness.driver.claude.v1`
- `harness.driver.codebuddy.v1`
- `harness.driver.codex.v1`
- `harness.driver.copilot.v1`
- `harness.driver.deepseekharness.v1`
- `harness.driver.gemini.v1`
- `harness.driver.goose.v1`
- `harness.driver.hm.v1`
- `harness.driver.kimicode.v1`
- `harness.driver.kiro.v1`
- `harness.driver.opencode.v1`
- `harness.driver.qwen.v1`
- `harness.driver.v1`
- `harness.driver.zcode.v1`
- `harness.gemini`
- `harness.goose`
- `harness.hm`
- `harness.kimicode`
- `harness.kiro`
- `harness.mcp-config.v1`
- `harness.model-catalog.v1`
- `harness.opencode`
- `harness.qwen`
- `harness.usage.v1`
- `harness.zcode`
- `history.import-adapter.internal`
- `history.import.v1`
- `history.source.v1`
- `hm.session-data.v1`
- `interaction.web.v1`
- `interaction.windows.v1`
- `ledger`
- `legacy.compat.v1`
- `management.view.v1`
- `native-commands`
- `orchestrator`
- `remote.access.v1`
- `remote.internal`
- `rules`
- `runtime.request-delivery.v1`
- `runtime.requests.internal`
- `runtime.requests.v1`
- `runtime.requests.view.v1`
- `session-search`
- `session.attachments.v1`
- `session.change-feed.internal`
- `session.collaboration.v1`
- `session.command-output-hub.internal`
- `session.compression.v1`
- `session.data.v1`
- `session.failover.v1`
- `session.handoff.v1`
- `session.inbox.v1`
- `session.interaction.internal`
- `session.ledger.v1`
- `session.manager.internal`
- `session.model-tools.v1`
- `session.notifications.v1`
- `session.orchestration.v1`
- `session.outbox.internal`
- `session.runtime.v1`
- `session.search.v1`
- `session.snooze.v1`
- `session.studio.v1`
- `session.summary.v1`
- `terminal`
- `terminal-workspace`
- `terminal.runner.v1`
- `terminal.workspace.v1`
- `triage-inbox`
- `usage`
- `workspace.files.v1`
- `workspace.rules.v1`

## 交接配置

```ts
z.object({
  budgetTokens: z.number().int().min(2_000).max(48_000).default(12_000),
  autoAttach: z.boolean().default(true),
}).strict()
```

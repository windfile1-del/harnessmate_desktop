# HarnessMate Batch 6 方法、字段与调用方归属清单 (`method-ownership.md`)

> 维护人：B6-W1 起表并关闭 W1 项；B6-W2 逐域迁移并关闭其余领域项；B6-W3 已彻底删除生产 `HarnessMateStoreView` / `_kernel-runtime.getStoreView` / `db/sqlite.ts` / `db/sqlite-view.ts` 生产可达路径，全部归零关闭。
>
> 审计基准：`c36d6bebeb855348a03b91e9f2e244f8f9d09581`（源码起点 `091fe3f2f96bb398b2bc9d794de09bab3eba3bea`）；锁定前置 W1 SHA `b222ab46ec3b876d13161d8bdd6d045d1301802e`、W2 SHA `4085b136927830a8cb5c083ab90be0cbf7d4a3be`。

---

## 1. 运行时导入 vs 纯类型引用区分（`packages/daemon/src`）

### 1.1 实际运行时导入（初始 6 处；W2 清除 2 处，W3 清除最后 3 处，**当前剩余 0 处**）

| 文件与行号 | 导入语句 | 说明 | 状态与关闭责任人 |
| --- | --- | --- | --- |
| `packages/daemon/src/db/sqlite-view.ts:1` | ~~`import { ApprovalRepository } from './approval-queries.js'`~~ | 审批领域实现被总 view 静态导入 | **W2 已关闭**（`db/approval-queries.ts` 已删除） |
| `packages/daemon/src/plugins/requests-default/persistence.ts:2` | ~~`export { ApprovalRepository } from '../../db/approval-queries.js'`~~ | 审批持久化透传旧 `db/approval-queries.ts` | **W2 已关闭**（`ApprovalRepository` 实体已迁入 `plugins/requests-default/persistence.ts`） |
| `packages/daemon/src/db/sqlite.ts:12,14` | ~~`import { HarnessMateStoreView } from './sqlite-view.js'; export * from './sqlite-view.js'`~~ | 单元测试兼容拼装器 | **W3 已关闭**（已删除 `src/db/sqlite.ts` 与 `src/db/sqlite-view.ts`，单测兼容夹具迁至 `packages/daemon/tests/support/compat-store.ts` 与 `test-daemon.ts`） |
| `packages/daemon/src/plugins/bundled-entries/_kernel-runtime.ts:7` | ~~`import { HarnessMateStore } from '../../db/sqlite.js'`~~ | 过渡 `getStoreViewFromKernelDb` 构造回落与缓存 | **W3 已关闭**（已彻底删除 `getStoreView` / `getStoreViewFromKernelDb` / 缓存与回落） |
| `packages/daemon/src/server/app.ts:36` | ~~`import { HarnessMateStoreView, type HarnessMateStoreView as HarnessMateStore } from '../db/sqlite-view.js'`~~ | 宿主启动构造 `storeView` 并注入 `getStoreView` | **W3 已关闭**（已删除 `storeView` 构造、`getStoreView` 注入与 `DaemonInstance.store`） |

> 最终核对：`git grep -n "HarnessMateStore\|db/sqlite" packages/*/src/` 零运行时导入、零类型导入（仅 3 处历史说明注释）。

### 1.2 纯类型引用（初始基线 53 处，W1/W2/W3 全部清零，**当前剩余 0 处**）

- **W1 解除纯类型引用的内核与会话数据文件（10 处）**：
  - `plugin-host/permissions/permissions.ts` → 改用 `KernelPermissionStore` / `KernelDatabase`
  - `plugin-host/composition/bindings.ts` → 改用 `KernelCapabilityBindingStore` / `KernelDatabase`
  - `core/session-peer-router.ts` → 改用 `KernelResourceOwnerStore` / `KernelDatabase`
  - `core/agy-peer-router.ts` → 改用 `KernelResourceOwnerStore` / `KernelDatabase`
  - `core/driver-peer-router.ts` → 改用 `KernelResourceOwnerStore` / `KernelDatabase`
  - `core/session-change-feed.ts` → 改用 `SessionChangeFeedSource` 窄接口
  - `core/history-import-adapter.ts` → 改用 `HistoryImportRepository` 窄接口
  - `plugins/session-data-default/index.ts` → 改用自有 `SessionDataRepository`
- **W2 解除纯类型引用的领域服务与插件文件（35 处）**：
  - `core/checkpoint-service.ts`、`core/context-compiler.ts`、`core/context-compression-service.ts`、`core/effect-outbox.ts`、`core/failover-service.ts`、`core/git-service.ts`、`core/host-runtime-ports.ts`、`core/orchestrator-service.ts`、`core/session-explorer-service.ts`、`core/session-manager.ts`、`core/session-search-engine.ts`、`core/task-ledger-projection.ts`、`core/task-ledger-service.ts`、`core/terminal-workspace-service.ts`、`core/triage-inbox-service.ts`、`core/usage-service.ts`、`core/w1-service-helpers.ts`
  - `harnesses/agy/native/wiring/{persistence,registry,routes,ws-feed}.ts`
  - `plugins/bundled-entries/core.git-inspector.ts`、`plugins/context-compression-default/index.ts`、`plugins/harness-agy-default/index.ts`、`plugins/orchestrator-default/index.ts`、`plugins/requests-default/{index,rules}.ts`、`plugins/session-collaboration-default/index.ts`、`plugins/session-handoff-default/index.ts`
  - `plugin-host/builtin/{harness-integration,session-assistance}.ts`
  - `server/routes/{checkpoints,files-attachments-rules,git-worktrees,harness-integration,history-import,session-assistance,terminal}-compat.ts`
- **W3 已解除纯类型引用的宿主/隔离/工具文件（8 处，全部清零）**：
  - `plugin-host/isolation/{cli-process-manager,isolated-manager,rpc-router}.ts` → 改用 `KernelDatabase` 窄接口 + `SessionDataClient` + 公开 `session.runtime.v1` / `session.collaboration.v1`
  - `plugins/{plugin-capabilities,plugin-manager,plugin-mcp,plugin-panels}.ts` → 改用 `KernelDatabase` + `SessionDataClient` / 窄数据端口
  - `server/app.ts` → 彻底移除 `HarnessMateStore` / `HarnessMateStoreView` 类型别名与 `DaemonInstance.store`

---

## 2. 原子事务组（Transaction Groups）定义

| 事务组 ID | 原子写集内容 | 实现位置 | 提交后通知语义 |
| --- | --- | --- | --- |
| `TX-WS-CREATE` | `workspaces` INSERT + `resource_owners('workspace', id, 'session.data.v1')` UPSERT | `SessionDataRepository` / `session-data-default` | 最外层提交后发布 `workspace_changed` |
| `TX-WS-DELETE` | 查该工作区 `sessions` + `workspaces` DELETE (CASCADE) + `session_change_log('delete_session')` + `resource_owners` DELETE | `SessionDataRepository` / `session-data-default` | 最外层提交后通过通用 `onCommit` 触发变更通知与 `workspace_changed` |
| `TX-SESS-CREATE` | `sessions` INSERT + 初始 `session_harness_bindings` UPSERT + `resource_owners('session' & 'workspace')` UPSERT + `session_change_log('upsert_session')` | `SessionDataRepository` / `session-data-default` | 最外层提交后触发变更通知与 `session_changed`；回滚不留部分行、不发事件 |
| `TX-SESS-UPDATE` | `sessions` UPDATE + `session_change_log('upsert_session')` | `SessionDataRepository` | 最外层提交后触发变更通知与 `session_changed` |
| `TX-SESS-DELETE` | `sessions` DELETE (CASCADE) + `session_change_log('delete_session')` + `resource_owners` DELETE | `SessionDataRepository` / `session-data-default` | 最外层提交后触发变更通知与 `session_deleted` |
| `TX-EVENT-APPEND` | 读 `sessions.last_seq` + `session_events` INSERT (`seq = last_seq + 1`) + `sessions.last_seq` UPDATE | `SessionDataRepository` | 最外层提交后发布 `events_committed` |
| `TX-ITEM-UPSERT` | `session_turn_items` UPSERT + 非 secret 非空文本写 `session_change_log('upsert_item')` | `SessionDataRepository` | 最外层提交后触发变更通知 |
| `TX-ITEM-DELETE` | `session_turn_items` DELETE + `session_change_log('delete_item')` | `SessionDataRepository` | 最外层提交后触发变更通知 |
| `TX-COMMIT-BATCH` | `sessions` PATCH + `session_runs` start/finish + `session_harness_bindings` UPSERT/exact + `settleRunningTurnItems` + `session_events` 批量追加 + `session_turn_items` 批量 UPSERT + `session_turn_receipts` UPSERT + `session_change_log('upsert_session')` | `SessionDataRepository.commitBatch` | 单一 `BEGIN IMMEDIATE`；失败全回滚，最外层提交后记录 `committedAt` 并发布通道事件 |
| `TX-IMPORT-NATIVE` | `history_import_receipts` 幂等查重 + `history_import_mappings`/`native_history_imports` 去重 + `workspaces` 解析/创建 + `sessions` + `session_events` + `session_turn_items` + `history_import_mappings` + `native_history_imports` + `history_import_receipts` + `resource_owners` | `HistoryImportAdapter` + `SessionDataRepository` | 单一 `BEGIN IMMEDIATE`；冲突返回 `conflict`，重试返回 `reused` 不重复建会话 |
| `TX-IMPORT-BUNDLE` | `history_import_receipts` 幂等查重 + `workspaces` + `sessions` + `session_events` + `session_turn_items` + 可选 `taskState` 回调 + `history_import_receipts` + `resource_owners` | `HistoryImportAdapter` + `SessionDataRepository` | 单一 `BEGIN IMMEDIATE`；失败全回滚 |
| `TX-RECOVER-DATA` | `session_turn_items` pending/running→interrupted + `session_runs` running→interrupted + `session_turn_receipts` running→unknown + `sessions` running→error（保留无运行 awaiting_approval） | `SessionDataRepository.recoverCrashState` | 单一 `BEGIN IMMEDIATE`；提交后对受影响会话发 `session_changed` |
| `TX-APPROVAL` | 审批创建/注解/并发条件结算 (`WHERE status = 'pending'`) / 超时过期 | W2 迁至 `hm.plugin.requests-default` | W2 细化 |
| `TX-OUTBOX` | `effect_outbox` claim/complete/fail/recover | W2 迁至 `hm.plugin.session-runtime-default` | W2 细化 |

---

## 3. `HarnessMateStoreView` (`db/sqlite-view.ts`) 全部 125 个公开成员归属表

### 3.1 内核数据库与通用事务（24 项 → 最终所有者：`KernelDatabase`）

| 成员名 | 类型 | 生产调用方（基线） | 最终所有者 | 事务组 | W1 状态与过渡适配 | 删除责任人 |
| --- | --- | --- | --- | --- | --- | --- |
| `kernelDb` | 字段 | `lifecycle.ts`, `_kernel-runtime.ts`, `plugin-manager.ts`, 各插件 | `KernelDatabase` | — | 保留在内核 | W3（随 view 退出） |
| `fromKernel` | 静态方法 | `_kernel-runtime.ts`, `server/app.ts` | 废弃 | — | W1 过渡保留 | W3 |
| `isOpen` | 方法 | `task-ledger-projection.ts`, `task-ledger-service.ts`, `requests-default/index.ts` | `KernelDatabase` | — | 代理 `kernelDb.isOpen()` | W3 |
| `close` | 方法 | `server/app.ts`（仅 `ownsKernelDb` 时） | `KernelDatabase` | — | 代理 `kernelDb.close()` | W3 |
| `runInImmediateTransaction` | 方法 | `history-import-adapter.ts`, `task-ledger-projection.ts`, `triage-inbox-service.ts`, `agy/persistence.ts`, `requests-default/index.ts` | `KernelDatabase` / `ctx.db.runImmediate` | 通用 | 代理 `kernelDb.runInImmediateTransaction` | W3 |
| `runInReadTransaction` | 方法 | 无外部生产调用方（内部使用） | `KernelDatabase` / `ctx.db.runRead` | 通用 | 代理 `kernelDb.runInReadTransaction` | W3 |
| `getDatabaseSync` | 方法 | `agy/persistence.ts`, `requests-default/index.ts` | `KernelDatabase`（内核内部）/ 插件改用 `ctx.db` | — | W1 保留过渡 | W2/W3 |
| `getSqlTransactionAccess` | 方法 | `session-data-default/index.ts` | 废弃（由 `ctx.db` + `onCommit` 替代） | — | W1 已从 `session-data-default` 移除调用 | W3 |
| `onSessionChangeCommitted` | 方法 | `core/session-change-feed.ts` | `SessionDataRepository`（基于通用 `ctx.db.onCommit`） | `TX-COMMIT-BATCH` 等 | W1 改为代理 `sessionDataRepo.onSessionChangeCommitted`，`KernelDatabase` 去掉会话专属语义 | W3 |
| `getPluginPermissions` | 方法 | `plugin-host/permissions/permissions.ts` | `KernelDatabase` | 内核 | W1 代理 `kernelDb`，`permissions.ts` 直连 `KernelDatabase` | W3 |
| `getGlobalPluginPermissions` | 方法 | `plugin-host/permissions/permissions.ts` | `KernelDatabase` | 内核 | W1 代理 `kernelDb`，`permissions.ts` 直连 `KernelDatabase` | W3 |
| `setPluginPermission` | 方法 | `plugin-host/permissions/permissions.ts` | `KernelDatabase` | 内核 | W1 代理 `kernelDb`，`permissions.ts` 直连 `KernelDatabase` | W3 |
| `setGlobalPluginPermission` | 方法 | `plugin-host/permissions/permissions.ts` | `KernelDatabase` | 内核 | W1 代理 `kernelDb`，`permissions.ts` 直连 `KernelDatabase` | W3 |
| `clearPluginPermissions` | 方法 | `server/app.ts`（已直调 `kernelDb`） | `KernelDatabase` | 内核 | W1 代理 `kernelDb` | W3 |
| `getPluginStorageValue` | 方法 | `rpc-router.ts`, `context-compression`, `failover`, `git`, `task-ledger`, `triage-inbox`, `requests/rules` | `KernelDatabase` | 内核 | W1 代理 `kernelDb`，`rpc-router` KV 直连 `kernelDb` | W2/W3 |
| `setPluginStorageValue` | 方法 | 同上 | `KernelDatabase` | 内核 | W1 代理 `kernelDb`，`rpc-router` KV 直连 `kernelDb` | W2/W3 |
| `deletePluginStorageValue` | 方法 | `rpc-router.ts`, `context-compression`, `git`, `task-ledger`, `triage-inbox` | `KernelDatabase` | 内核 | W1 代理 `kernelDb`，`rpc-router` KV 直连 `kernelDb` | W2/W3 |
| `listPluginStorageKeys` | 方法 | `rpc-router.ts`, `context-compression`, `triage-inbox` | `KernelDatabase` | 内核 | W1 代理 `kernelDb`，`rpc-router` KV 直连 `kernelDb` | W2/W3 |
| `getCapabilityBinding` | 方法 | `plugin-host/composition/bindings.ts` | `KernelDatabase` | 内核 | W1 代理 `kernelDb`，`bindings.ts` 直连 `KernelDatabase` | W3 |
| `listCapabilityBindings` | 方法 | `server/app.ts`（已直调 `kernelDb`） | `KernelDatabase` | 内核 | W1 代理 `kernelDb` | W3 |
| `setCapabilityBinding` | 方法 | `plugins/plugin-manager.ts` | `KernelDatabase` | 内核 | W1 代理 `kernelDb`，`plugin-manager.ts` 直连 `kernelDb` | W3 |
| `deleteCapabilityBindingsForScope` | 方法 | 无生产调用方 | `KernelDatabase` | 内核 | W1 代理 `kernelDb` | W3 |
| `upsertResourceOwner` | 方法 | `agy-peer-router.ts`, `driver-peer-router.ts`, `session-peer-router.ts`, `rpc-router.ts` | `KernelDatabase` | 内核 | W1 代理 `kernelDb`，上述路由改窄接口/直连 `kernelDb` | W3 |
| `getResourceOwner` | 方法 | `agy-peer-router.ts`, `driver-peer-router.ts`, `bindings.ts`, `permissions.ts`, `plugin-manager.ts`, `app.ts` | `KernelDatabase` | 内核 | W1 代理 `kernelDb`，上述内核消费者直连 `kernelDb` | W3 |
| `deleteResourceOwner` | 方法 | `session-peer-router.ts` | `KernelDatabase` | 内核 | W1 代理 `kernelDb`，`session-peer-router.ts` 改窄接口 | W3 |
| `listResourceOwners` | 方法 | 无生产调用方 | `KernelDatabase` | 内核 | W1 代理 `kernelDb` | W3 |

### 3.2 会话数据领域（47 项 → 最终所有者：`hm.plugin.session-data-default` / `SessionDataRepository`）

> 以下全部 SQL 与行映射在 W1 迁入 `packages/daemon/src/plugins/session-data-default/repository.ts`（仅依赖公开 `ctx.db: PluginSqlResourceV1`）。`sqlite-view.ts` 中不再保留第二套 SQL，仅作 W2/W3 过渡代理（标注删除责任人）。

| 成员名 | 生产调用方（基线） | 最终所有者 | 事务组 | W1 过渡适配 | 删除责任人 |
| --- | --- | --- | --- | --- | --- |
| `listWorkspaces` | `context-compression`, `history-import-adapter`, `session-explorer`, `session-manager`, `cli-process-manager`, `rpc-router`, `session-data-default` | `SessionDataRepository` | — | `sqlite-view` 代理 `sessionDataRepo` | W3 |
| `getWorkspace` | `history-import-adapter`, `orchestrator`, `session-explorer`, `session-manager`, `session-peer-router`, `terminal-workspace`, `cli-process-manager`, `rpc-router`, `permissions`, `core.git-inspector`, `orchestrator-default`, `plugin-manager`, `session-data-default`, `app.ts`, `git-worktrees-compat`, `terminal-compat` | `SessionDataRepository` | — | `sqlite-view` 代理 `sessionDataRepo` | W3 |
| `getWorkspaceByPath` | `history-import-adapter`, `session-explorer`, `session-manager`, `bundled/session-data-default`, `bundled/session-explorer`, `session-data-default` | `SessionDataRepository` | — | `sqlite-view` 代理 `sessionDataRepo` | W3 |
| `createWorkspace` | `history-import-adapter`, `session-explorer`, `session-manager`, `bundled/session-data-default`, `bundled/session-explorer`, `session-data-default` | `SessionDataRepository` | `TX-WS-CREATE` | `sqlite-view` 代理 `sessionDataRepo` | W3 |
| `updateWorkspaceGit` | `session-manager`, `session-data-default` | `SessionDataRepository` | — | `sqlite-view` 代理 `sessionDataRepo` | W3 |
| `deleteWorkspace` | `session-manager`, `legacy-compat`, `session-data-default` | `SessionDataRepository` | `TX-WS-DELETE` | `sqlite-view` 代理 `sessionDataRepo` | W3 |
| `listSessions` | `session-manager`, `session-search-engine`, `terminal-workspace`, `triage-inbox`, `rpc-router`, `core.git-inspector`, `requests-default`, `session-data-default`, `git-worktrees-compat`, `session-assistance-compat` | `SessionDataRepository` | — | `sqlite-view` 代理 `sessionDataRepo` | W3 |
| `getSession` | `context-compression`, `driver-peer-router`, `history-import-adapter`, `orchestrator`, `session-explorer`, `session-manager`, `session-peer-router`, `task-ledger-projection`, `triage-inbox`, `usage-service`, `agy/*`, `session-assistance`, `bindings`, `rpc-router`, `core.git-inspector`, `core.task-ledger`, `desktop-notifications`, `triage-inbox`, `plugin-capabilities`, `plugin-manager`, `plugin-mcp`, `plugin-panels`, `requests-default`, `session-data-default`, `session-handoff-default`, `session-runtime-default`, `app.ts`, `routes/*` | `SessionDataRepository` | — | `sqlite-view` 代理 `sessionDataRepo` | W3 |
| `listSessionIds` | `task-ledger-projection`, `triage-inbox`, `session-assistance-compat` | `SessionDataRepository` | — | `sqlite-view` 代理 `sessionDataRepo` | W3 |
| `createSession` | `context-compression`, `history-import-adapter`, `session-explorer`, `session-manager`, `rpc-router`, `legacy-compat`, `orchestrator-default`, `session-collaboration-default`, `session-data-default` | `SessionDataRepository` | `TX-SESS-CREATE` | `sqlite-view` 代理 `sessionDataRepo`（过渡兼容：若 `session_task_state` 表存在则初始化空账本行，W2 移交 `core.task-ledger`） | W3 |
| `updateSession` | `context-compiler`, `session-manager`, `agy/composition`, `rpc-router`, `legacy-compat`, `requests-default`, `session-data-default`, `session-handoff-default`, `session-runtime-default` | `SessionDataRepository` | `TX-SESS-UPDATE` | `sqlite-view` 代理 `sessionDataRepo` | W3 |
| `deleteSession` | `session-manager`, `legacy-compat`, `session-data-default` | `SessionDataRepository` | `TX-SESS-DELETE` | `sqlite-view` 代理 `sessionDataRepo`（过渡兼容：若 `session_search_fts` 表存在则顺带清理，W2 移交搜索插件变更消费） | W3 |
| `updateSessionForkMeta` | `session-explorer-service` | `SessionDataRepository` | — | `sqlite-view` 代理 `sessionDataRepo` | W3 |
| `getUsageAggregatesByHarness` | 无生产调用方 | `SessionDataRepository` | — | `sqlite-view` 代理 `sessionDataRepo` | W2/W3 |
| `getUsageAggregatesByInstance` | `usage-service`, `session-data-default` | `SessionDataRepository`（基础汇总）/ `core.account-usage`（消费契约） | — | `sqlite-view` 代理 `sessionDataRepo` | W2/W3 |
| `appendEvent` | `history-import-adapter`, `session-explorer`, `session-manager`, `rpc-router`, `core.task-ledger`, `context-compression-default`, `orchestrator-default`, `requests-default`, `session-collaboration-default`, `session-data-default` | `SessionDataRepository` | `TX-EVENT-APPEND` | `sqlite-view` 代理 `sessionDataRepo` | W3 |
| `insertEventsBatchInTx` | `history-import-adapter` | `SessionDataRepository` | `TX-IMPORT-NATIVE` | `sqlite-view` 代理 `sessionDataRepo` | W3 |
| `getEventsAfter` | `orchestrator`, `session-explorer`, `session-manager`, `rpc-router`, `session-data-default` | `SessionDataRepository` | — | `sqlite-view` 代理 `sessionDataRepo` | W3 |
| `getEventsInRange` | `session-data-default` | `SessionDataRepository` | — | `sqlite-view` 代理 `sessionDataRepo` | W3 |
| `getEventsBefore` | `session-data-default` | `SessionDataRepository` | — | `sqlite-view` 代理 `sessionDataRepo` | W3 |
| `hasEventsBefore` | `session-data-default` | `SessionDataRepository` | — | `sqlite-view` 代理 `sessionDataRepo` | W3 |
| `iterateEvents` | `context-compiler`, `context-compression`, `failover`, `session-manager`, `task-ledger-service` | `SessionDataRepository` | — | `sqlite-view` 代理 `sessionDataRepo` | W2/W3 |
| `getLatestCompletedTurnSeq` | `triage-inbox-service`, `session-data-default` | `SessionDataRepository` | — | `sqlite-view` 代理 `sessionDataRepo` | W2/W3 |
| `getLastHandoffReceipt` | `context-compiler` | `SessionDataRepository`（查 `session_events`） / W2 `session-handoff-default` 消费数据契约 | — | `sqlite-view` 代理 `sessionDataRepo` | W2/W3 |
| `readCommittedLedgerEvents` | `task-ledger-projection` | `SessionDataRepository`（查 `session_events`） / W2 `core.task-ledger` 消费数据契约 | — | `sqlite-view` 代理 `sessionDataRepo` | W2/W3 |
| `readPluginTurns` | `plugin-panels` | `SessionDataRepository`（查 `sessions`+`session_events`） / W3 经数据契约 | — | `sqlite-view` 代理 `sessionDataRepo` | W3 |
| `getPluginTurnToolEvents` | `plugin-panels` | `SessionDataRepository`（查 `session_events`） / W3 经数据契约 | — | `sqlite-view` 代理 `sessionDataRepo` | W3 |
| `upsertTurnItem` | `history-import-adapter`, `orchestrator`, `session-explorer`, `session-manager`, `plugin-mcp`, `requests-default`, `session-data-default` | `SessionDataRepository` | `TX-ITEM-UPSERT` | `sqlite-view` 代理 `sessionDataRepo` | W3 |
| `deleteTurnItem` | 无生产调用方 | `SessionDataRepository` | `TX-ITEM-DELETE` | `sqlite-view` 代理 `sessionDataRepo` | W3 |
| `getTurnItem` | `orchestrator`, `session-manager`, `rpc-router`, `plugin-mcp`, `session-data-default`, `session-runtime-default` | `SessionDataRepository` | — | `sqlite-view` 代理 `sessionDataRepo` | W3 |
| `listTurnItems` | `context-compiler`, `orchestrator`, `session-explorer`, `session-manager`, `session-search-engine`, `rpc-router`, `plugin-mcp`, `session-data-default` | `SessionDataRepository` | — | `sqlite-view` 代理 `sessionDataRepo` | W3 |
| `settleRunningTurnItems` | `session-manager`, `session-data-default` | `SessionDataRepository` | `TX-COMMIT-BATCH` / `TX-RECOVER-DATA` | `sqlite-view` 代理 `sessionDataRepo` | W3 |
| `getLatestSessionChangeSeq` | `session-change-feed`, `session-data-default` | `SessionDataRepository` | — | `sqlite-view` 代理 `sessionDataRepo` | W3 |
| `listSnapshotTurnItems` | `session-change-feed` | `SessionDataRepository` | — | `sqlite-view` 代理 `sessionDataRepo` | W3 |
| `listCommittedSessionChanges` | `session-change-feed` | `SessionDataRepository` | — | `sqlite-view` 代理 `sessionDataRepo` | W3 |
| `getImportedSession` | `session-explorer`, `session-manager` | `SessionDataRepository` | — | `sqlite-view` 代理 `sessionDataRepo` | W2/W3 |
| `getImportedSessionBySourceId` | `history-import-adapter` | `SessionDataRepository` | — | `sqlite-view` 代理 `sessionDataRepo` | W3 |
| `getHistoryImportReceipt` | `history-import-adapter` | `SessionDataRepository` | — | `sqlite-view` 代理 `sessionDataRepo` | W3 |
| `recordHistoryImportReceipt` | `history-import-adapter` | `SessionDataRepository` | `TX-IMPORT-NATIVE` / `TX-IMPORT-BUNDLE` | `sqlite-view` 代理 `sessionDataRepo` | W3 |
| `upsertHistoryImportMapping` | `history-import-adapter` | `SessionDataRepository` | `TX-IMPORT-NATIVE` | `sqlite-view` 代理 `sessionDataRepo` | W3 |
| `insertLegacyNativeImportIgnore` | `history-import-adapter` | `SessionDataRepository` | `TX-IMPORT-NATIVE` | `sqlite-view` 代理 `sessionDataRepo` | W3 |
| `getNativeHistory` | `session-manager`, `bundled/session-runtime-default` | `SessionDataRepository` | — | `sqlite-view` 代理 `sessionDataRepo` | W2/W3 |
| `importSession` | `session-explorer`, `session-manager` | `SessionDataRepository` | `TX-IMPORT-NATIVE` | `sqlite-view` 代理 `sessionDataRepo` | W2/W3 |
| `listSessionBindings` | `rpc-router`, `session-data-default` | `SessionDataRepository` | — | `sqlite-view` 代理 `sessionDataRepo` | W3 |
| `getSessionBinding` | `session-manager`, `rpc-router`, `session-data-default`, `session-handoff-default` | `SessionDataRepository` | — | `sqlite-view` 代理 `sessionDataRepo` | W3 |
| `upsertSessionBinding` | `session-manager`, `rpc-router`, `session-data-default` | `SessionDataRepository` | `TX-SESS-CREATE` / `TX-COMMIT-BATCH` | `sqlite-view` 代理 `sessionDataRepo` | W3 |
| `setSessionBindingExact` | `context-compiler`, `rpc-router`, `session-data-default`, `session-handoff-default` | `SessionDataRepository` | `TX-COMMIT-BATCH` | `sqlite-view` 代理 `sessionDataRepo` | W3 |
| `startSessionRun` | `session-manager`, `session-data-default` | `SessionDataRepository`（`session.data.v1` 契约拥有） | `TX-COMMIT-BATCH` | `sqlite-view` 代理 `sessionDataRepo` | W3 |
| `finishSessionRun` | `session-manager`, `session-data-default` | `SessionDataRepository`（`session.data.v1` 契约拥有） | `TX-COMMIT-BATCH` | `sqlite-view` 代理 `sessionDataRepo` | W3 |
| `listSessionRuns` | `session-manager`, `plugin-mcp`, `requests-default`, `session-data-default` | `SessionDataRepository`（`session.data.v1` 契约拥有） | — | `sqlite-view` 代理 `sessionDataRepo` | W3 |
| `getSessionTurnReceipt` | `session-data-default` | `SessionDataRepository`（`session.data.v1` 契约拥有） | — | `sqlite-view` 代理 `sessionDataRepo` | W3 |
| `upsertSessionTurnReceipt` | `session-data-default` | `SessionDataRepository`（`session.data.v1` 契约拥有） | `TX-COMMIT-BATCH` | `sqlite-view` 代理 `sessionDataRepo` | W3 |
| `updateSessionTurnReceiptStatus` | 无生产调用方 | `SessionDataRepository`（`session.data.v1` 契约拥有） | `TX-RECOVER-DATA` | `sqlite-view` 代理 `sessionDataRepo` | W3 |

### 3.3 其余业务领域方法（54 项 → W2 已全部迁入各自领域仓库，零原始 SQL 残留于 `sqlite-view.ts`）

| 领域 / 最终所有者 | 成员名列表 | W2 迁移与删除状态 | 事务组 / 恢复入口 |
| --- | --- | --- | --- |
| **任务账本** (`core.task-ledger`) | `getTaskState`, `upsertTaskState` | **W2 已迁入 `TaskLedgerRepository`**；`sqlite-view.ts` 删原始 SQL 仅留单行过渡代理（供 W3 `rpc-router`），移除 `createSession` 隐式初始化 | 账本单表写；`startTaskLedgerProjection` 消费 `SessionDataClient` |
| **审批/请求** (`hm.plugin.requests-default`) | `ApprovalRepository` 全部 11 项 + `mapApproval` | **W2 已关闭并从 `sqlite-view.ts` 完全删除**；`db/approval-queries.ts` 已删除；`ApprovalRepository(ctx.db)` 归 `plugins/requests-default/persistence.ts` | `TX-APPROVAL`；`RequestBroker` 自有启动恢复 |
| **远程设备** (`core.remote-mobile`) | `createPairedDevice`, `listPairedDevices`, `findActiveDeviceByTokenHash`, `revokePairedDevice` | **W2 已关闭并从 `sqlite-view.ts` 彻底删除**（保留 `RemoteDeviceRepository(ctx.db)`） | — |
| **运行命令收据 & Outbox** (`hm.plugin.session-runtime-default`) | `recordCommandReceipt`, `getCommandReceiptByKey`, `enqueueOutboxEffect`, `claimPendingOutboxEffects`, `completeOutboxEffect`, `failOutboxEffect`, `listOutboxEffects`, `recoverCrashStateOnStartup` | **W2 已关闭并从 `sqlite-view.ts` 完全删除**；迁入 `RuntimeOutboxRepository(ctx.db)`；跨领域总恢复已删除 | `TX-OUTBOX`；`RuntimeOutboxRepository.recoverCrashState()` |
| **交接** (`core.context-bridge`) | `createHandoffRecord`, `updateHandoffDeliveryStatus`, `getLatestHandoffRecord`, `listHandoffRecords` | **W2 已迁入 `HandoffRepository(ctx.db)`**；`sqlite-view.ts` 删原始 SQL 仅留单行过渡代理（供 W3 `plugin-mcp`） | `HandoffRepository.recoverPendingHandoffs()` |
| **Git 检查点** (`core.git-inspector`) | `createCheckpointRecord`, `listCheckpointRecords`, `getCheckpointRecord`, `deleteCheckpointRecords` | **W2 已迁入 `CheckpointRepository(ctx.db)`**；`sqlite-view.ts` 删原始 SQL 仅留单行过渡代理 | 检查点单表写 |
| **多引擎子任务编排** (`hm.plugin.multi-harness-orchestrator`) | `createSubagentRun`, `getSubagentRun`, `getSubagentRunByChildSession`, `listSubagentRuns`, `updateSubagentRun`, `settleActiveSubagentRuns`, `hasRunningSubagents` | **W2 已迁入 `OrchestratorRepository(ctx.db)`**；`sqlite-view.ts` 删原始 SQL 仅留单行过渡代理 | `OrchestratorRepository.settleActiveSubagentRuns()` |
| **全文搜索 FTS** (`hm.plugin.session-search-fts`) | `indexSearchItem`, `deleteSessionSearchIndex`, `listUnindexedTurnItems`, `searchSessionFts`, `searchSessionFtsV2` + `escapeFts5Query`/`escapeHtml`/高亮辅助 | **W2 已关闭并从 `sqlite-view.ts` 完全删除**；迁入 `SearchFtsRepository(ctx.db)`；移除 `session-data-default` `commitBatch`/`deleteSession` 中的 FTS 写入；`SessionSearchEngineInstance` 新增 `stream_key` 切源校验 | 快照 + 提交变更流投影；无默认库扫描依赖 |
| **AGY 原生模式版本检查** (`core.harness.agy`) | `getNativeRuntimeSchemaStatus`, `NativeRuntimeSchemaStatus` | **W2 已关闭并从 `sqlite-view.ts` 完全删除**；迁入 `plugins/harness-agy-default/persistence.ts` | 读 `component_schema_migrations` |

---

## 4. 导出类型、辅助函数与内部行映射归属

| 符号 | 原位置 | 最终所有者 | W1 状态 | 删除责任人 |
| --- | --- | --- | --- | --- |
| `KernelDatabase`, `KERNEL_TABLES`, `ResourceOwnerRecord`, `StoredPluginPermission` | `db/kernel-db.ts`（`sqlite-view.ts` 再导出） | `KernelDatabase` (`db/kernel-db.ts`) | 内核消费者改为直引 `db/kernel-db.ts` | W3 移除 `sqlite-view.ts` 再导出 |
| `SqlTransactionAccess`, `SqlTransactionContext` | `db/kernel-db.ts` | 废弃（由 `PluginSqlResourceV1` / `PluginSqlTxV1` 替代） | W1 从 `session-data-default` 移除 | W3 |
| `SessionTurnReceiptRecord`, `LocalHarnessUsageAggregate`, `LocalInstanceUsageAggregate`, `SessionChangeKind`, `HistoryImportMappingRecord`, `HistoryImportReceiptRecord`, `SnapshotTurnItemRow`, `CommittedChangeRawRow` | `db/sqlite-view.ts` | `plugins/session-data-default/repository.ts` | W1 迁入 `repository.ts`，`sqlite-view.ts` 仅过渡再导出 | W3 |
| `mapWorkspace`, `mapSession`, `mapBinding`, `mapTurnItem`, `mapSessionRun`, `isSecretTurnBlock` | `db/sqlite-view.ts` | `plugins/session-data-default/repository.ts` | W1 迁入 `repository.ts`，无双份实现 | W3 |
| `NativeRuntimeSchemaStatus` | `db/sqlite-view.ts` | `core.harness.agy` | W1 保留过渡 | W2 |
| `escapeFts5Query`, `escapeHtml`, `buildSafeFts5Query`, `extractSearchTerms`, `escapeLikePattern`, `buildSafeHighlightedSnippet` | `db/sqlite-view.ts` | `hm.plugin.session-search-fts` | W1 保留过渡 | W2 |
| `mapTaskState`, `mapDevice`, `mapOutboxRow`, `mapHandoffRow`, `mapCheckpointRow`, `mapSubagentRunRow` | `db/sqlite-view.ts` | 对应领域插件仓库 | W1 保留过渡 | W2 |
| `ApprovalRepository`, `mapApproval` | `db/approval-queries.ts` | `hm.plugin.requests-default` | W1 保留过渡 | W2 |
| `HarnessMateStore` | `db/sqlite.ts` | 测试兼容夹具 (`tests/support`) | W1 保留单测兼容 | W3 |

---

## 5. 过渡代理归零状态（B6-W3 全部关闭，剩余 0 项）

以下全部 W1/W2 过渡代理已在 **B6-W3** 彻底删除，生产代码与构建产物中零残留：

1. ~~`packages/daemon/src/db/sqlite-view.ts` 中的 47 个会话数据方法与 24 个内核方法过渡代理~~ → **W3 已彻底删除 `src/db/sqlite-view.ts` 与 `src/db/sqlite.ts`**；全部 125 个公开成员均已归属 `KernelDatabase`、各自领域插件仓库或 `packages/daemon/tests/support/compat-store.ts`（仅测试夹具，构建审计明令禁止进入内核及任一生产插件包）。
2. ~~`packages/daemon/src/db/sqlite-view.ts` 中的 `createSession`/`deleteSession` 跨领域兼容钩子~~ → **W2 已移除，W3 随文件删除**。
3. ~~`packages/daemon/src/plugins/bundled-entries/_kernel-runtime.ts` 中的 `getStoreView` / `getStoreViewFromKernelDb` / cache~~ → **W3 已彻底删除**（`_kernel-runtime.ts` 不再导出任何 store-view 工厂）。
4. ~~`packages/daemon/src/server/app.ts:120` 的 `HarnessMateStoreView.fromKernel(kernelDb)` 及 `DaemonInstance.store`~~ → **W3 已彻底删除**；`packages/electron/scripts/stage-bundle.mjs`（41 条模块路径规则 + 16 条产物内容/SQL/符号规则）与 `scripts/build-bundled-plugins.mjs`（30 个预装插件 metafile 审计）双重验证 0 违规。

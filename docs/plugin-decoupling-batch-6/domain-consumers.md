# HarnessMate Batch 6 领域仓库与跨插件消费者清单 (`domain-consumers.md`)

> 维护人：B6-W2 建立并关闭所有领域仓库与跨插件业务消费者；B6-W3 已彻底清除 `app.ts` / `_kernel-runtime.ts` / `rpc-router.ts` 与最后 4 处宿主/兼容入口，**全部归零关闭（剩余 0 处）**。
>
> 前置锁定 SHA：W1 `b222ab46ec3b876d13161d8bdd6d045d1301802e`；W2 `4085b136927830a8cb5c083ab90be0cbf7d4a3be`。

---

## 1. 领域仓库清单（全部基于公开 `ctx.db: PluginSqlResourceV1`）

| 领域插件 | 仓库类与路径 | 拥有表 | 启动恢复策略（独立所有权） |
| --- | --- | --- | --- |
| `hm.plugin.session-data-default` (W1) | `SessionDataRepository` (`plugins/session-data-default/repository.ts`) | `workspaces`, `sessions`, `session_events`, `session_turn_items`, `session_harness_bindings`, `session_change_log`, `history_import_*`, `native_history_imports`, `session_runs`, `session_turn_receipts` | `recoverCrashState()`：收敛残留 `running` run / `pending,running` items / `running` turn receipts |
| `hm.plugin.approval-center` (`requests-default`) | `ApprovalRepository` (`plugins/requests-default/persistence.ts`) | `approvals`, `request_facts`, `request_commits`, `request_modes`, `request_delivery_attempts`, `request_tool_results`, `request_mode_history` | `adoptLegacyApprovals()` + `RequestBroker` 构造期收敛 `pending` → `expired/cancelled`、`sending` → `unknown`，不重发副作用；补发遗漏的 `approval.resolved` |
| `hm.plugin.session-runtime-default` | `RuntimeOutboxRepository` (`plugins/session-runtime-default/persistence.ts`) | `command_receipts`, `effect_outbox`（`session_runs` 与 `session_turn_receipts` 归 `session.data.v1`，不双写） | `recoverCrashState()`：`PROCESS_BOUND` → `cancelled`，`REPLAY_SAFE(running)` → `pending` |
| `core.task-ledger` | `TaskLedgerRepository` (`plugins/task-ledger/persistence.ts`) | `session_task_state` | 按需 `getOrCreate` + `startTaskLedgerProjection` 追补已提交事件；删除旧 `createSession` 隐式初始化 |
| `core.context-bridge` (`session-handoff-default`) | `HandoffRepository` (`plugins/session-handoff-default/persistence.ts`) | `session_handoffs` | `recoverPendingHandoffs()`：将跨重启遗留 `pending` 交接标记为 `uncertain` |
| `core.git-inspector` | `CheckpointRepository` (`plugins/git-inspector/persistence.ts`) | `session_checkpoints` | 只管理检查点记录与 Git 隐藏 ref，不触碰业务会话表 |
| `hm.plugin.multi-harness-orchestrator` | `OrchestratorRepository` (`plugins/orchestrator-default/persistence.ts`) | `subagent_runs` | `settleActiveSubagentRuns()`：将 `queued/running/awaiting_approval` 收敛为 `stopped`，100% 保留 `worktree_path` 与 `branch_name` |
| `hm.plugin.session-search-fts` | `SearchFtsRepository` (`plugins/session-search-fts/persistence.ts`) + `SessionSearchEngineInstance` (`core/session-search-engine.ts`) | `session_search_fts`（及独立投影库 `search_items`/`search_fts`/`search_sync_state`） | 通过 `readSearchSnapshot` + `readCommittedChanges` 追补停用期增量；校验 `stream_key`（`providerInstanceId::streamId`），切数据源自动清投影并全量重建，不扫描默认库 |
| `core.remote-mobile` | `RemoteDeviceRepository` (`plugins/remote-mobile/persistence.ts`) | `paired_devices` | 保留已有仓库；删除 `sqlite-view.ts` 中 4 个无人使用的重复设备方法 |
| `core.harness.agy` | `NativeRuntimePersistence` (`harnesses/agy/native/wiring/persistence.ts`) + `getNativeRuntimeSchemaStatus` (`plugins/harness-agy-default/persistence.ts`) | `native_runtime_*` | 保持既有 AGY 原生持久化，仅依赖 `AgyNativeSqlStore`（`KernelDatabase`）与自有版本检查 |

---

## 2. 跨插件消费者迁移与成本控制策略

| 消费者插件 | 迁移前依赖 | 迁移后依赖 | 批量 / 缓存 / 订阅策略 | 外部数据源兼容性 |
| --- | --- | --- | --- | --- |
| `hm.plugin.approval-center` | `getStoreView()` + `getDatabaseSync()` | `ApprovalRepository(ctx.db)` + `KernelKvStore` + `SessionDataClient` | 按 `sessionId` 串行队列异步同步事件/状态投影；`sessionCache` 避免重复查询 | 移除 `approvals.session_id` 外键强约束，支持无 SQLite `sessions` 表的外部数据提供者 |
| `core.task-ledger` | `getStoreView()` | `TaskLedgerRepository(ctx.db)` + `KernelDatabase` + `SessionDataClient` | 订阅 `session.data.v1` 频道 + `SessionChangeFeedService`，分页 `listEvents(limit: 500)` | 遍历所有活跃 `session.data.v1` 提供者，不要求默认 SQLite 表 |
| `core.context-bridge` | `getStoreView()` | `HandoffRepository(ctx.db)` + `SessionDataClient` + `session.ledger.v1` | 分页 `listEvents(limit: 500)` / `listTurnItems(limit: 2000)`；按需编译 | 完整支持外部 `session.data.v1` |
| `core.git-inspector` | `getStoreView()` | `CheckpointRepository(ctx.db)` + `KernelKvStore` + `SessionDataClient` | 仅在 `cwd` 缺失时按需查 `getSession`/`getWorkspace` | 完整支持外部 `session.data.v1` |
| `hm.plugin.multi-harness-orchestrator` | `getStoreView()` + `store.listPendingApprovals` | `OrchestratorRepository(ctx.db)` + `activeRequestBrokers` + `SessionDataClient` | 缓存会话/工作区元信息 + 实时 `getSessionSync` 桥接 | 子任务创建走 `resolveSessionDataProvider` |
| `core.account-usage` | `getStoreView()` | `SessionDataServiceV1.getUsageAggregatesByInstance()`（60s TTL 缓存） | 单次批量聚合 RPC + 60s 缓存，不逐事件/逐会话查询 | 汇总全部活跃 `session.data.v1` 提供者 |
| `core.auto-failover` | `getStoreView()` | `KernelKvStore` + `eventBus.subscribeEvents` | 事件流实时缓存最近失败轮次输入，零历史全扫 RPC | 不依赖默认 SQLite 表 |
| `hm.plugin.terminal-workspace` | `getStoreView()` | `SessionDataClient` | 仅在 `validateAuthorizedCwd` 校验工作区/会话目录时批量 `listSessions` | 完整支持外部 `session.data.v1` |
| `hm.plugin.triage-inbox` | `getStoreView()` + `store.hasRunningSubagents` | `KernelDatabase` (KV) + `SessionDataClient` + `orchestrator` 服务 | 启动批量 `listSessions` 水合内存缓存 + 订阅 `session.data.v1` 与 `eventBus` 增量刷新；`list()` O(1) 内存投影 | 汇总全部活跃 `session.data.v1` 提供者，零 N+1 RPC |
| `hm.plugin.context-compression` | `getStoreView()` | `KernelKvStore` + `SessionDataClient`（工作区缓存） | 订阅 `workspace_changed` 维护工作区列表缓存；KV 直走 `KernelDatabase` | 兼容多提供者工作区 |
| `hm.plugin.desktop-notifications` | `getStoreView()` | `SessionDataClient` | 仅在触发通知时单次 `getSession` | 完整支持外部 `session.data.v1` |
| `core.harness.agy` | `getStoreView()` | `KernelDatabase` (`AgyNativeSqlStore` / `KernelResourceOwnerStore`) + `RuntimeOutboxRepository(ctx.db)` | 保留既有 AGY native persistence 与 WS feed | 不依赖总 store |

---

## 3. B6-W3 已收口的最后 4 处过渡入口与宿主/隔离清理（**当前剩余 0 处**）

以下 4 处过渡入口及宿主/隔离/RPC 层已全部在 **B6-W3** 收口关闭，零 `getStoreView` / `HarnessMateStoreView` / `db/sqlite*` 残留：

1. **`packages/daemon/src/plugins/bundled-entries/hm.plugin.session-runtime-default.ts`** — **已关闭**：`SessionManager` 已彻底移除 `HarnessMateStore` 依赖，改为 `KernelDatabase` + `SessionDataClient`；`session.runtime.v1` 新增公开 `switchHarness` / `postSystemNotice` 方法；`session-runtime-default` 不再读取任何旧 storeView。
2. **`packages/daemon/src/plugins/bundled-entries/hm.plugin.session-explorer.ts`** — **已关闭**：`SessionExplorerService` 与 `session-collaboration-default` 改用 `SessionExplorerDataPort`（由 `SessionDataClient` + `TaskLedgerService.upsertRaw` 驱动，分页 `getEventsAfter` + `commitBatch` 批量导入/分叉），不再依赖 `HarnessMateStore` 或 `getStoreView`。
3. **`packages/daemon/src/plugins/bundled-entries/core.session-model-tools.ts`** — **已关闭**：通用工具注册/租约留内核（`PluginCapabilities` 仅用 `KernelDatabase`）；会话/驱动/审批编排（`plugin-mcp.ts`）改为消费 `SessionDataClient`、公开 `session.handoff.v1` 与请求协调端口。
4. **`packages/daemon/src/plugins/legacy-compat/index.ts` 及宿主/隔离层** — **已关闭**：
   - `legacy-compat/index.ts`、`plugin-panels.ts` 与所有 `routes/*-compat.ts` 全部改为消费 `SessionDataClient` 与公开领域服务；插件停用时按 Batch 6 归属返回 `409 E_PLUGIN_DISABLED` / 空视图，零默认 SQLite 旁路。
   - `server/app.ts`、`plugins/bundled-entries/_kernel-runtime.ts`、`plugin-host/isolation/{rpc-router,isolated-manager,cli-process-manager,isolated-process}.ts`、`plugins/plugin-manager.ts` 全部解除 `HarnessMateStoreView` 依赖；隔离 SDK 的 `sessions.*`/`workspaces.*`/`fork`/`switch`/`postNotice`/`events.query`/`runtime.spawnCli` 统一按资源归属委托所选 `session.data.v1` / `session.runtime.v1` / `session.collaboration.v1` 提供者，缺服务明确返回 `E_PLUGIN_DISABLED` / `E_SERVICE_UNAVAILABLE`。
   - `isolated-process.ts` 为隔离插件提供受 Node `--permission` 沙箱约束的实例私有 `dataDirectory`（`<dataDir>/plugin-data/<instanceId>`），使外部独立数据提供者（如 `hm.plugin.session-data-json`）可独立读写而不触碰宿主 SQLite。

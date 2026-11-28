# HarnessMate Desktop — Agent Development Guide

This repository uses a minimal-kernel, peer-plugin architecture. All product UI and domain capabilities must be built as peer plugins using public contracts (`@harnessmate/plugin-api` / `@harnessmate/protocol`).

## Frontend Kernel & Application Entry Rules (Batch 5 W1+)

1. **Minimal Kernel Root (`packages/web/src/App.tsx`, `kernel/`, `stores/kernel-store.ts`)**:
   - `App.tsx` ONLY mounts the explicitly bound `application.view.v1` layout plugin through `ApplicationEntryHost`, runs `KernelSlotSync`, and installs `installKernelContributionRuntime()`.
   - NEVER import business/layout components (`Sidebar`, `InspectorDrawer`, `Modals`, `CommandPalette`, `TriageInbox`, `ChatStage`, `plugins/shell-default`) or `stores/app-store.ts` into `App.tsx`, `KernelRecoveryView.tsx`, `kernel/*`, `stores/kernel-store.ts`, `slots/TrustedPluginModuleHost.tsx`, `slots/SandboxedPluginFrame.tsx`, `slots/BoundSessionSurface.tsx`, `slots/KernelSlotSync.tsx`, `slots/shell-bridge.ts`, or `slots/sandbox-bridge-handler.ts`.
   - This invariant is enforced both at build time (`kernel-root-ownership-check` in `packages/web/vite.config.ts`) and in unit tests (`packages/web/tests/b5-w1-shell-decoupling.test.tsx`).

2. **Peer Application Layouts (`application.view.v1` + `application.shell`)**:
   - Default layout (`plugins/bundled/hm.plugin.shell-default`) and external layouts (such as `plugins/examples/hm.plugin.shell-lite`) load through the exact same `ApplicationEntryHost` loader (`TrustedPluginModuleHost` / `SandboxedPluginFrame`), sharing `window.__HARNESSMATE_PLUGIN_RUNTIME__`.
   - Do NOT add official ID whitelists, default-component branches, or implicit host layout fallbacks. When `application.view.v1` is unbound, disabled, unavailable, or fails to load/render, `ApplicationEntryHost` enters `KernelRecoveryView`.

3. **Navigation, Contributions & Surface Mounting**:
   - Use `bridge.navigation.navigate(...)` / `ui.navigate` (`NavigationRequestV1` -> `NavigationResultV1`) for cross-plugin navigation; layouts register handlers via `bridge.navigation.registerHandler(...)` and interpret `placement`.
   - Register pages, regions, commands, shortcuts, menus, tray actions, and settings via `bridge.contributions.register(...)`. All registrations are scoped to `{ instanceId, runId }` and auto-revoked on unload.
   - Shortcuts must respect IME composition (`isImeComposing`) and editable focus guards (`allowInInput`).
   - Application layout plugins mount child plugin views (`chat.view.v1`, `workspace.pages`, etc.) via `bridge.surfaces.mountBoundSurface(...)` and `bridge.surfaces.mountSlotItem(...)`.

4. **Standalone Recovery (`KernelRecoveryView`)**:
   - Must depend ONLY on `packages/web/src/kernel/recovery-client.ts` and minimal local state.
   - Must NEVER import `useAppStore`, `ModalHost`, `Sidebar`, or chat modules, and must remain operable without management/marketplace plugins.

5. **Transitional W2/W3 Adapters**:
   - Remaining transitional `shell-bridge` actions are explicitly tracked in `LEGACY_SHELL_BRIDGE_ADAPTERS` (`packages/web/src/slots/shell-bridge.ts`) and `docs/plugin-decoupling-batch-5/reports/W1.md`. Do not expand the permanent whitelist; migrate callers in W2/W3 and remove adapters as owners complete.

6. **Contracts & Temp Files**:
   - Any change under `packages/plugin-api/src` requires running `pnpm contracts:generate` and passing `pnpm contracts:check`.
   - Place all temporary files, test data directories, and caches on drive `D:` (e.g., `D:/HarnessMate/b5-tmp/`).

## Management & Developer Tools (Batch 5 W2)

- Management UI belongs to `plugins/bundled/hm.plugin.management-default` and `packages/web/src/plugins/management`; developer UI/workflows belong to `hm.plugin.developer-tools` and `packages/daemon/src/plugins/developer-tools`. Never recreate Authoring/Builder in `server/app.ts`, expose a permanent host singleton, or import private `stores/app-store` into either UI module (Vite checks transitive ownership).
- Navigate through W1 `bridge.navigation` / capability-bound pages; read slots/contributions using `bridge.surfaces` and `bridge.contributions`. Default package IDs are distribution metadata, never public API authorization rules. Keep management optional; `#kernel-recovery` must work while it is disabled or broken.
- Configuration is instance-owned `pluginConfig[instanceId]` plus explicit composition overrides. Schemas live in provider manifests, or providers contribute settings views. `legacy-config-migration.ts` is only a B4 field adapter; retain its B4 write mirrors and existing IDs/bindings. Do not add central vendor configuration fields. Startup port/data-root use generic host configuration, and data-root changes require the returned new-process launch parameters.
- Trusted-local `runtime.requestHost` is generic same-process HTTP, scoped to current instance/run; it never carries private stores or credentials to plugins. Keep existing first-source trust and runtime identity checks. Do not create new per-business permission gates for arbitrary public service names.
- Developer tasks belong to instance/run, persist bounded diagnostics/results, and use idempotent task IDs. Page close cancels by default (explicit background mode survives page close); explicit cancellation and plugin disable always stop work. Re-enable/restart marks interrupted work cancelled rather than resuming it. Never append the SDK brief to normal conversation/system prompts.
- Build backend and both UI modules with `pnpm build`; this emits package assets, not a desktop installer. W3 owns final EXE packaging. W2 examples and public API walkthrough: `docs/plugin-api/management-development.md`. Scoped UI evidence runner: `node scripts/b5-w2-ui-smoke.mjs D:/HarnessMate/b5-tmp/w2/ui-smoke` (set TEMP/TMP to D first).

## Minimal Kernel, Remote Decoupling & Per-Domain Persistence (Batch 5 W3)

1. **Minimal Backend Kernel (`packages/daemon/src/server/app.ts`, `auth.ts`, `ws.ts`, `kernel-http-router.ts`, `db/kernel-db.ts`)**:
   - The backend kernel initializes ONLY `KernelDatabase` (6 kernel tables: `capability_bindings`, `component_schema_migrations`, `plugin_global_permissions`, `plugin_kv_storage`, `plugin_permissions`, `resource_owners`), `KernelAuthRegistry`, `KernelHttpRouter`, `WsGateway`, and `PluginManager`.
   - NEVER re-introduce `plugin-host/builtin/services.ts`, `PluginManager.firstParty`, `bootstrapFirstPartySync()`, or static domain factory imports into `app.ts` / `daemon.cjs`. All bundled plugins are ordinary packages under `plugins/bundled/<id>/harnessmate-plugin.json` whose compiled entries (`runtime/index.mjs`, built by `scripts/build-bundled-plugins.mjs`) load dynamically ONLY when enabled in composition.
   - This invariant is enforced at build/staging time by `FORBIDDEN_DAEMON_KERNEL_MODULES` in `packages/electron/scripts/stage-bundle.mjs` (emitting `daemon-kernel-metafile.json` with `violations: []`) and at runtime via `GET /api/v1/diagnostics/kernel`.

2. **Per-Domain SQL Ownership (`KernelDatabase` + `ctx.db.runMigration`)**:
   - Fresh empty composition (`profile.json: { bundles: [] }`) MUST create ONLY the 6 kernel tables, load 0 in-process plugin entries, spawn 0 isolated instances, and register 0 domain HTTP routes or auth providers.
   - Each domain plugin owns its own DDL/migrations in `packages/daemon/src/plugins/<domain>/persistence.ts` and runs them inside `apply(ctx)` via `ctx.db.runMigration(...)`. Existing DB domain tables, IDs, sequences, native bindings, watermarks, and settled approvals MUST be preserved untouched when empty composition runs or when plugins are disabled.
   - Production kernel code imports query-only `HarnessMateStoreView` (`packages/daemon/src/db/sqlite-view.ts`, zero domain DDL imports). `packages/daemon/src/db/sqlite.ts` (`HarnessMateStore`) is strictly a standalone unit-test compat wrapper.

3. **Remote Decoupling (`core.remote-mobile` & `remote.access.v1`)**:
   - Pairing codes, paired devices, device revocation, remote config/status, remote UI (`packages/web/src/plugins/remote-mobile`, verified free of `stores/app-store.ts` via `vite.remote.config.ts`), and legacy remote routes belong to `core.remote-mobile` (replaceable via `remote.access.v1`, e.g. `plugins/examples/hm.plugin.remote-lite`).
   - `KernelAuthRegistry` MUST NEVER allow loopback auto-auth to mask an explicitly supplied invalid or revoked `Authorization: Bearer <token>` (or WS `?token=`). Revoking a device immediately closes active WS sessions (`4001`); unloading the auth provider closes its WS sessions (`4002`). Never leak `config.localToken` to remote endpoints or pages.

4. **Disableable Legacy Compat (`hm.plugin.legacy-compat`) & Retired Shell Bridge Adapters**:
   - All B1–B4 legacy `/api/v1/*` domain routes and legacy WS frames (`subscribe`, `subscribe_attention`, `subscribe_command_output`, `subscribe_terminal`, etc.) live in the ordinary disableable plugin `hm.plugin.legacy-compat`. Disabling it cleanly revokes legacy routes (404) and WS frame handlers.
   - `LEGACY_SHELL_BRIDGE_ADAPTERS` and `legacyDomainShellFields` in `packages/web/src/slots/shell-bridge.ts` are completely retired (`[]`); do not re-add legacy host adapters.

5. **Cross-Bundle Safety & Performance Budgets**:
   - Because bundled plugins compile into independent ESM entries (`runtime/index.mjs`), cross-plugin singletons (`perfDiagnostics`, `handoffRedactionMap`, AGY `provenance.ts` proof set) must be `globalThis`-backed using `Symbol.for(...)`, and cross-bundle error classes (`PluginApiError`, `AgyConsumerProvenanceError`, `OrchestratorError`) must guard `static [Symbol.hasInstance]` with `if (this !== Class) return Function.prototype[Symbol.hasInstance].call(this, instance)` so subclasses (`PluginRevisionConflictError`) are never falsely matched.
   - Performance verification uses `scripts/b5-w3/run-formal-perf.mjs` and `scripts/b5-w3/summarize.mjs` (all 9 `comparableMetrics` participate in the ≤10% vs B2 verdict, preserving B2/B3/B4 raw evidence). SDK reference: `docs/plugin-api/remote-and-kernel.md`.

## Domain Repository Ownership & Generic Commit Hooks (Batch 6 W1+)

1. **Kernel Storage Narrow Interfaces (`packages/daemon/src/db/kernel-db.ts`)**:
   - Kernel consumers (`PluginPermissionService`, `bindings.ts`, `PluginManager`, peer routers, isolated KV storage) depend on `KernelDatabase` or its narrow structural interfaces (`KernelPermissionStore`, `KernelKvStore`, `KernelCapabilityBindingStore`, `KernelResourceOwnerStore`), NOT `HarnessMateStore`.
   - `KernelDatabase` provides ONLY domain-agnostic transaction commit notifications via `PluginSqlTxV1.recordCommitMeta(meta)` and `PluginSqlResourceV1.onCommit(({ tags }) => ...)`. Never re-add session-specific fields (`onSessionChangeCommitted`, `markPendingCommitSeq`) to `KernelDatabase`.
2. **Owned Session-Data Repository (`packages/daemon/src/plugins/session-data-default/repository.ts`)**:
   - `hm.plugin.session-data-default` constructs `SessionDataRepository(ctx.db)` directly over public `ctx.db` (zero `kernel.getStoreView()` dependency) and owns all SQL for workspaces, sessions, canonical events, turn items, imports/dedup/receipts, harness resume bindings, change log, and `session.data.v1` runs/turn receipts.
   - `sqlite-view.ts` MUST NEVER retain a second copy of session-data or kernel SQL; its transitional W1/W2 methods strictly delegate to `SessionDataRepository` / `KernelDatabase` and are tracked in `docs/plugin-decoupling-batch-6/method-ownership.md` for W2/W3 removal.
   - Cross-plugin consumers should use `SessionDataClient` (`packages/daemon/src/core/session-data-client.ts`) or `session.data.v1` public service calls, never falling back to default SQLite when a bound provider is disabled. External independent-storage sample: `plugins/examples/hm.plugin.session-data-json/`.
3. **Per-Domain Repositories, Recovery & Cross-Plugin Consumers (Batch 6 W2)**:
   - Each domain plugin owns its own SQL repository over public `ctx.db` and its own startup recovery: `ApprovalRepository` (`requests-default/persistence.ts`; `db/approval-queries.ts` deleted), `RuntimeOutboxRepository` (`session-runtime-default/persistence.ts`), `TaskLedgerRepository` (`task-ledger/persistence.ts`), `HandoffRepository` (`session-handoff-default/persistence.ts`), `CheckpointRepository` (`git-inspector/persistence.ts`), `OrchestratorRepository` (`orchestrator-default/persistence.ts`), `SearchFtsRepository` (`session-search-fts/persistence.ts`), `RemoteDeviceRepository` (`remote-mobile/persistence.ts`; duplicate device methods removed from `sqlite-view.ts`), and `getNativeRuntimeSchemaStatus` (`harness-agy-default/persistence.ts`).
   - NEVER re-introduce cross-domain `recoverCrashStateOnStartup` into `sqlite-view.ts` or write `session_task_state` / `session_search_fts` from `session-data-default`.
   - Cross-plugin consumers (`account-usage`, `auto-failover`, `terminal-workspace`, `triage-inbox`, `context-compression`, `desktop-notifications`, `task-ledger`, `context-bridge`, `git-inspector`, `multi-harness-orchestrator`, `harness-agy`) consume `SessionDataClient`, `KernelDatabase` narrow interfaces, and peer services using batching/caching/subscriptions (see `docs/plugin-decoupling-batch-6/domain-consumers.md`). When a plugin needs to persist final terminal state during disable teardown, register its SQL fencing disposer BEFORE `plugin.apply(...)` so LIFO teardown commits before fencing.
# Remote Access, Minimal Kernel Primitives & Per-Domain SQL Guide (Batch 5 W3)

HarnessMate Desktop's backend and frontend run on a **minimal-kernel, peer-plugin architecture**. In an empty composition (`profile.json: { "bundles": [] }`), the kernel starts with zero business modules, zero isolated plugin processes, zero domain HTTP routes, zero auth providers, and only the 6 kernel SQLite tables.

## 1. Public Remote Access Contract (`remote.access.v1`)

Remote pairing, paired device management, token verification, and remote session sync are implemented as replaceable peer plugins providing `remote.access.v1` (`REMOTE_ACCESS_CONTRACT` from `@harnessmate/plugin-api`).

- Default bundled provider: `core.remote-mobile` (`plugins/bundled/core.remote-mobile/`, UI built via `packages/web/vite.remote.config.ts`).
- External pure-SDK example: `hm.plugin.remote-lite` (`plugins/examples/hm.plugin.remote-lite/`).

### Public Kernel Primitives Used by Remote Plugins

1. **Revocable Auth Providers (`ctx.auth`)**:
   ```ts
   const disposeAuth = ctx.auth.registerProvider({
     async authenticate(token, authCtx) {
       // Validate token against plugin-owned storage/table.
       // Return AuthPrincipalV1 or null.
       return { kind: 'device', principalId: device.id, device };
     },
   });

   // Immediately drop all active WebSocket connections for a revoked device (WS close 4001)
   ctx.auth.revokePrincipal(deviceId, 'Device revoked');
   ```
   - All registrations are bound to `{ instanceId, runId }` and automatically revoked when the plugin stops or crashes (closing that provider's active WebSocket sessions with close code `4002`).
   - **Loopback Anti-Masking Invariant**: When a client sends an explicit `Authorization: Bearer <token>` header (or WS `?token=...`), `KernelAuthRegistry` strictly validates that bearer token even from `127.0.0.1` / `::1`. An invalid or revoked bearer token ALWAYS returns `401` and is never silently upgraded to local desktop authority.
   - `config.localToken` is strictly kernel-private and is never returned by remote pairing/status endpoints or exposed to plugin pages.

2. **Plugin Route Auth Modes (`ctx.routes.register`)**:
   - `{ auth: 'local' }` (default): local desktop / loopback without device token only.
   - `{ auth: 'authenticated' }`: local desktop OR any valid `AuthPrincipalV1` authenticated by an active `ctx.auth` provider (request receives `req.principal`).
   - `{ auth: 'public' }`: unauthenticated (e.g., `/pair/exchange` for exchanging a one-time pairing code).

3. **Filtered Service Subscriptions (`subscribe_service`)**:
   - Local desktop clients can pass `filter: { sessionId }` on `subscribe_service` frames so the kernel `WsGateway` filters `session.data.v1` broadcasts server-side per connection and performs a leading-edge priority flush for the first assistant delta of a turn.

   - Paired devices use the authenticated, workspace-scoped legacy `subscribe` frame or `GET /api/v1/sessions/:id/events?afterSeq=…` instead. These expose a bounded projection of messages and progress, not raw tool output. The generic service bus and static kernel administration are desktop-only. See [secure remote access](../remote-https.md) for the pairing and review boundaries.

## 2. Per-Domain SQL Ownership & Generic Commit Hook (`ctx.db`, Batch 5 W3 + Batch 6 W1)

The kernel initializes **only** 6 kernel tables in `KernelDatabase` (`packages/daemon/src/db/kernel-db.ts`):

- `component_schema_migrations`
- `capability_bindings`
- `resource_owners`
- `plugin_kv_storage`
- `plugin_permissions`
- `plugin_global_permissions`

Domain plugins that require relational tables register idempotent transactional migrations during `apply(ctx)` using `ctx.db.runMigration(...)` (backed by `component_schema_migrations`) and own their own repository class constructed directly over public `ctx.db` (e.g., `SessionDataRepository(ctx.db)` in `packages/daemon/src/plugins/session-data-default/repository.ts`, `RemoteDeviceRepository(ctx.db)` in `packages/daemon/src/plugins/remote-mobile/persistence.ts`).

- Migration failures roll back the transaction cleanly; half-migrated schemas are never committed.
- Disabling a domain plugin stops its routes, services, tasks, and auth providers while preserving all existing SQLite tables and rows (including session IDs, sequences, native bindings, watermarks, and settled approvals).
- **Generic Outermost Commit Hook (`PluginSqlTxV1.recordCommitMeta` + `PluginSqlResourceV1.onCommit`)**:
  - Inside `ctx.db.runImmediate((tx) => ...)`, plugins may attach opaque metadata via `tx.recordCommitMeta?.(tag)`.
  - `ctx.db.onCommit?.(({ tags }) => ...)` fires **strictly after the outermost `BEGIN IMMEDIATE` transaction commits** — nested `runImmediate` calls never trigger premature notifications, rollbacks discard all pending tags, listener exceptions never roll back committed data, and listeners are automatically revoked when the owning plugin run generation stops.
  - The kernel never inspects tag payloads or tracks domain-specific cursors/sequences. Session change streams (`session_change_log`, `streamIdentity`, `changeSeq`, watermarks) are owned exclusively by the session-data plugin.
- **Cross-Plugin Consumer Boundary**:
  - Repositories are internal to their owning plugin. Cross-plugin consumers call public async contracts (`session.data.v1` / `hm.session-data.v1`) via `SessionDataClient` (`packages/daemon/src/core/session-data-client.ts`) or `ctx.services.call(...)`, never passing `DatabaseSync` handles, prepared statements, or long-lived transactions across IPC.
  - External providers (such as `plugins/examples/hm.plugin.session-data-json/` backed by an independent JSON file) implement the exact same `session.data.v1` contract without touching host SQLite; bound workspaces never fall back to the default database when their bound provider is disabled.

## 3. Disableable Legacy Compatibility (`hm.plugin.legacy-compat`)

Legacy B1–B4 REST endpoints (`/api/v1/sessions`, `/api/v1/workspaces`, `/api/v1/approvals`, `/api/v1/plugins/generate`, etc.) and legacy WebSocket frames (`subscribe`, `subscribe_attention`, `subscribe_command_output`, `subscribe_terminal`, etc.) are owned by the ordinary bundled plugin `hm.plugin.legacy-compat` via `ctx.http` and `ctx.ws` revocable hooks.

- Disabling `hm.plugin.legacy-compat` immediately removes all legacy REST routes (`404`) and legacy WS frame handlers while leaving kernel routes (`/api/v1/health`, `/api/v1/plugins/*`, `/api/v1/diagnostics/kernel`) and plugin instance routes (`/api/v1/plugin-instances/:id/routes/*`) unaffected.

## 4. Verifying Kernel Purity (Batch 6 W3 Final State)

- **Zero Production Legacy Store**: `packages/daemon/src/db/sqlite.ts`, `packages/daemon/src/db/sqlite-view.ts`, `packages/daemon/src/db/approval-queries.ts`, `_kernel-runtime.getStoreView*`, and `DaemonInstance.store` have all been removed from production code. Unit-test compatibility fixtures live exclusively under `packages/daemon/tests/support/` (`compat-store.ts`, `test-daemon.ts`).
- **Build-time reachability & emitted content/SQL/symbol audit**:
  - `node packages/electron/scripts/stage-bundle.mjs` bundles `daemon.cjs` with `metafile: true`, enforces 41 forbidden module path rules AND 16 emitted-bundle content/SQL/symbol rules (catching renamed bypasses of `HarnessMateStore*`, domain repositories, and domain table SQL), and emits `packages/electron/resources/daemon/daemon-kernel-metafile.json`.
  - `node scripts/build-bundled-plugins.mjs` bundles all 30 bundled plugin runtime entries with `metafile: true`, enforces zero reachability of `tests/support`, `db/sqlite*`, `approval-queries`, `HarnessMateStore*`, or `getStoreViewFromKernelDb`, and emits `packages/daemon/dist/bundled-plugins-metafile.json`.
  - `packages/web/vite.config.ts` enforces `kernel-root-ownership-check` for the frontend kernel root.
- **Runtime diagnostics**: `GET /api/v1/diagnostics/kernel` (loopback-only) reports `emptyComposition`, `tables`, `loadedInProcessEntries`, `activeIsolatedInstances`, `authProviders`, and `httpRoutes`. Note that `0 loaded instances` or `no domain DDL` alone does NOT prove absence of business code; both static bundle audits AND runtime diagnostics must pass.
- **Isolated Plugin Data Directory & SDK Delegation**: Isolated plugins receive a per-instance sandboxed `ctx.runtime.dataDirectory` (`<dataDir>/plugin-data/<instanceId>`, scoped with `--allow-fs-read` and `--allow-fs-write`) so external independent data providers (such as `plugins/examples/hm.plugin.session-data-json/`) can persist data without touching host SQLite. Legacy isolated SDK calls (`ctx.sessions.*`, `ctx.runtime.spawnCli`, `events.query`) delegate strictly through resource ownership and the bound `session.data.v1` / `session.runtime.v1` / `session.collaboration.v1` providers, returning `E_PLUGIN_DISABLED` / `E_SERVICE_UNAVAILABLE` with zero default-SQLite fallback when the selected provider is unavailable.
- **Per-Domain Repositories & Cross-Plugin Consumers**: Each domain plugin owns its own SQL repository over public `ctx.db` (`SessionDataRepository`, `ApprovalRepository`, `RuntimeOutboxRepository`, `TaskLedgerRepository`, `HandoffRepository`, `CheckpointRepository`, `OrchestratorRepository`, `SearchFtsRepository`, `RemoteDeviceRepository`, `NativeRuntimePersistence`) and runs its own startup recovery. See `docs/plugin-decoupling-batch-6/method-ownership.md` and `docs/plugin-decoupling-batch-6/domain-consumers.md`.

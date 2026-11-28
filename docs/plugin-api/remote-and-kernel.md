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
   - Clients can pass `filter: { sessionId }` on `subscribe_service` frames so the kernel `WsGateway` filters `session.data.v1` broadcasts server-side per connection and performs a leading-edge priority flush for the first assistant delta of a turn.

## 2. Per-Domain SQL Ownership (`ctx.db`)

The kernel initializes **only** 6 kernel tables in `KernelDatabase` (`packages/daemon/src/db/kernel-db.ts`):

- `component_schema_migrations`
- `capability_bindings`
- `resource_owners`
- `plugin_kv_storage`
- `plugin_permissions`
- `plugin_global_permissions`

Domain plugins that require relational tables register idempotent transactional migrations during `apply(ctx)` using `ctx.db.runMigration(...)` (backed by `component_schema_migrations`).

- Migration failures roll back the transaction cleanly; half-migrated schemas are never committed.
- Disabling a domain plugin stops its routes, services, tasks, and auth providers while preserving all existing SQLite tables and rows (including session IDs, sequences, native bindings, watermarks, and settled approvals).

## 3. Disableable Legacy Compatibility (`hm.plugin.legacy-compat`)

Legacy B1–B4 REST endpoints (`/api/v1/sessions`, `/api/v1/workspaces`, `/api/v1/approvals`, `/api/v1/plugins/generate`, etc.) and legacy WebSocket frames (`subscribe`, `subscribe_attention`, `subscribe_command_output`, `subscribe_terminal`, etc.) are owned by the ordinary bundled plugin `hm.plugin.legacy-compat` via `ctx.http` and `ctx.ws` revocable hooks.

- Disabling `hm.plugin.legacy-compat` immediately removes all legacy REST routes (`404`) and legacy WS frame handlers while leaving kernel routes (`/api/v1/health`, `/api/v1/plugins/*`, `/api/v1/diagnostics/kernel`) and plugin instance routes (`/api/v1/plugin-instances/:id/routes/*`) unaffected.

## 4. Verifying Kernel Purity

- **Build-time reachability**: `node packages/electron/scripts/stage-bundle.mjs` bundles `daemon.cjs` with `metafile: true` and asserts zero matches against `FORBIDDEN_DAEMON_KERNEL_MODULES`, writing `daemon-kernel-metafile.json`. `packages/web/vite.config.ts` enforces `kernel-root-ownership-check` for the frontend kernel root.
- **Runtime diagnostics**: `GET /api/v1/diagnostics/kernel` (loopback-only) reports `emptyComposition`, `tables`, `loadedInProcessEntries`, `activeIsolatedInstances`, `authProviders`, and `httpRoutes`.

# `hm.plugin.remote-lite`

External peer remote access example demonstrating how any third-party plugin can implement `remote.access.v1` using only public HarnessMate kernel primitives:

- `ctx.auth.registerProvider({ authenticate })` — registers a revocable bearer token authenticator bound to `{ instanceId, runId }`.
- `ctx.auth.revokePrincipal(deviceId)` — immediately closes all active WebSocket connections authenticated by that device.
- `ctx.routes.register(prefix, handler, { auth: 'public' | 'authenticated' | 'local' })` — exposes public one-time pairing exchange (`/pair/exchange`), authenticated device sync (`/sync/sessions`, `/status`), and desktop-only management (`/pair/create`, `DELETE /devices/:id`).
- `ctx.storage.plugin` — stores hashed device tokens (never stores plaintext tokens or leaks local desktop `localToken`).
- `ctx.services.resolve/call('session.data.v1', ...)` — reads bounded session snapshots for remote sync.

# Native context occupancy

`usage.updated.payload.usage` remains the existing cumulative usage aggregate. The chat meter reads only `usage.updated.payload.contextSnapshot`.

```ts
type ContextSnapshot = null | {
  harnessId: string;
  nativeSessionId: string;
  requestedModel: string | null;
  actualModel: string | null;
  contextTokens: number;
  modelContextWindow: number;
};
```

The counts are safe integers from one report: used is nonnegative (including zero), and window is positive. The daemon does not clamp an over-window reading. The native ID must match both the live handle and the persisted binding of the current application session. The canonical event envelope supplies application session, cursor, and turn. A missing or null snapshot is unavailable, not zero. Do not skip a more recent unavailable snapshot to reuse an older value.

- **Antigravity:** a live [ACP usage update](https://agentclientprotocol.com/protocol/v1/prompt-turn#session-usage-updates) with matching `params.sessionId` supplies `update.used` and `update.size`. Partial, background, or history replay updates cannot produce a snapshot.
- **Codex:** an [App Server token usage notification](https://learn.chatgpt.com/docs/app-server#turn-events) with matching `threadId` and `turnId` supplies `tokenUsage.last.totalTokens` and `tokenUsage.modelContextWindow`. The [Codex TUI](https://github.com/openai/codex/blob/rust-v0.172.0-alpha.2/codex-rs/tui/src/chatwidget.rs#L1142-L1174) also uses the last response for a known window, not lifetime `total`. HarnessMate exposes the raw counts, without [Codex's subtraction of its base reserve when displaying remaining percentage](https://github.com/openai/codex/blob/rust-v0.172.0-alpha.2/codex-rs/protocol/src/protocol.rs#L2609-L2629).
- **Claude and other drivers:** billing or capacity-only usage does not define a live occupancy pair. Show unavailable.

The canonical event stream backs live display and replay. No storage migration or account access is required. A change of requested model or clearing/replacement of a native binding invalidates the meter. Consumers also invalidate on a harness switch, changed confirmed model, or checkpoint rollback. When no compatible reading is available in the loaded event tail, show unavailable until a new report arrives.

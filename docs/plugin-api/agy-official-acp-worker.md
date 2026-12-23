# Official Antigravity ACP worker on Windows

HarnessMate keeps automated dispatch distinct from human input. This opt-in route runs the installed Google-signed Antigravity CLI through its native ACP driver, without moving credentials to the controlling engine. See the [Antigravity terms](https://antigravity.google/terms/) and [FAQ](https://antigravity.google/docs/faq/). Vendor quotas, authentication, and approvals still apply.

1. Keep the normal Antigravity login inside the official CLI. On Windows, the Google-signed official ACP worker route is enabled by default; set **HM_ENABLE_AGY_ACP_WORKER=0** to opt out explicitly. (**Start-HarnessMate.cmd --rebuild --agy-acp-worker** remains supported as an explicit flag.) Restart only your intended instance after saving ongoing work; the existing daemon will not pick up an environment change.
2. In a controlled Git workspace, use a different main engine with the HarnessMate local MCP orchestration tools enabled. Call **hm_list_harnesses** for the exact AGY instance/model. It must be healthy and marked delegatable.
3. Delegate through **hm_delegate_task** using **worktree_write** and request manual approval. The existing worktree, approval ceiling, concurrency, cancellation, result and explicit merge-back rules still apply. Do not call an adapter read-only unless it advertises strict read-only enforcement.
4. Review the child log, approvals and patch separately; use explicit merge-back only after review.

This flag does not enable external plugins acting as the user, bypass automatic failover restrictions, or allow automatic injections into a personal AGY parent. If the executable is missing, not verified as Google-signed, or its path cannot be resolved, the personal worker remains blocked. No claim is made about live-account compatibility without testing that exact local CLI and plan.

## Coordinator workspace choice and return state

hm_delegate_task accepts read_only, worktree_write, and shared_write. shared_write uses the current coordinator workspace directly and applies its existing permission ceiling. A second shared writer in that workspace is refused while the first is active. This is not a lock on the user, the lead engine, or other applications: do not edit the same files in parallel. Use worktrees when independent concurrent edits or merge preview are needed. Shared changes are already in the checkout; review the working-tree diff rather than calling merge-back. Dedicated-worktree-only repo policy and manual review still require isolation.

hm_list_subagents reports cohorts and continuation: waiting, queued/sending, acknowledged, manual, or unconfirmed. An automatic follow-up counts only when the parent runtime acknowledges dispatch, not when requested. An unconfirmed delivery keeps the stored results available without automatically resending a possibly accepted turn.

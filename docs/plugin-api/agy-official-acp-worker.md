# Official Antigravity ACP worker on Windows

HarnessMate keeps automated dispatch distinct from human input. This route runs the installed Google-signed Antigravity CLI through its native ACP driver, without moving credentials to the controlling engine. See the [Antigravity terms](https://antigravity.google/terms/) and [FAQ](https://antigravity.google/docs/faq/). Vendor quotas, authentication, and approvals still apply.

1. Keep the normal Antigravity login inside the official CLI. On Windows, the Google-signed official ACP worker route is enabled by default; set **HM_ENABLE_AGY_ACP_WORKER=0** to opt out explicitly. (**Start-HarnessMate.cmd --rebuild --agy-acp-worker** remains supported as an explicit flag.) Restart only your intended instance after saving ongoing work; the existing daemon will not pick up an environment change.
2. In a controlled Git workspace, use a different main engine with the HarnessMate local MCP orchestration tools enabled. Call **hm_list_harnesses** for the exact AGY instance/model. It must be healthy and marked delegatable.
3. Delegate through **hm_delegate_task** using **worktree_write** and request manual approval. The existing worktree, approval ceiling, concurrency, cancellation, result and explicit merge-back rules still apply. Do not call an adapter read-only unless it advertises strict read-only enforcement.
4. Review the child log, approvals and patch separately; use explicit merge-back only after review.

This flag does not enable external plugins acting as the user (`plugin_automated`), bypass automatic failover restrictions (`auto_failover`), allow unverified/forged provenance (`unverified_forged`), or allow general orchestrator delegation (`hm_orchestrator_delegation`) outside the verified `hm_official_acp_worker` route. If the executable is missing, not verified as Google-signed, or its path cannot be resolved, the personal worker remains blocked. No claim is made about live-account compatibility without testing that exact local CLI and plan.

## Targeted cohort wakeup for AGY parent sessions

When an official consumer-OAuth AGY parent session initiates HarnessMate subtasks (`subagent_runs`) and returns to `idle`, HarnessMate delivers a single aggregated completion wakeup turn to that same parent instance using a sealed `hm_orchestrator_wakeup` provenance proof bound to `actor: 'system'` and `targetInstanceId === parent.harnessId`.

- Set **HM_ENABLE_AGY_COHORT_WAKEUP=0** to opt out explicitly. When opted out, automatic wakeup is blocked with `wakeupSkippedReason: 'consumer_agy_policy'`, the persisted `ext:orchestrator.cohort` card records the skip reason, and the UI surfaces a notification plus a one-click manual continuation action.
- Cohorts created with `parentContinuation: 'manual'` never auto-wakeup regardless of this setting.
- Mismatched `targetInstanceId`, non-`system` actors, forged objects, `auto_failover`, `plugin_automated`, and unverified `hm_orchestrator_delegation` remain strictly blocked.

## Windows signature checks

When the AGY plugin registers an enabled personal OAuth profile, it schedules a local Authenticode check in the background. This step does not start an AGY session or query an account. Concurrent requests for the same executable share one check. A request arriving before the check finishes waits for its result.

A successful result stays in memory for up to 30 minutes. The plugin schedules a refresh one minute before expiry and stops scheduling when the profile is removed, disabled or unloaded, or if the background check fails. Each request resolves the binary again and checks its file identity and timestamps. A changed executable or expired result requires verification. A failed verification blocks dispatch. The next request can retry a transient error. Invalid signatures are cached for five seconds.

Set **HM_AGY_SIGNATURE_PREWARM=0** to skip background checks and verify on demand. This setting does not disable signature enforcement. The opt-in Windows test with **HM_VERIFY_INSTALLED_AGY_SIGNATURE=1** checks the installed executable without sending a prompt.

## Coordinator workspace choice and return state

hm_delegate_task accepts read_only, worktree_write, and shared_write. shared_write uses the current coordinator workspace directly and applies its existing permission ceiling. A second shared writer in that workspace is refused while the first is active. This is not a lock on the user, the lead engine, or other applications: do not edit the same files in parallel. Use worktrees when independent concurrent edits or merge preview are needed. Shared changes are already in the checkout; review the working-tree diff rather than calling merge-back. Dedicated-worktree-only repo policy and manual review still require isolation.

hm_list_subagents reports cohorts and continuation: waiting, queued/sending, acknowledged, manual, or unconfirmed. An automatic follow-up counts only when the parent runtime acknowledges dispatch, not when requested. An unconfirmed delivery keeps the stored results available without automatically resending a possibly accepted turn.

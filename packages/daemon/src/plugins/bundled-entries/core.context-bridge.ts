import { PEER_CONTRACTS, PluginApiError, type GitWorkspaceServiceV1 } from '@harnessmate/plugin-api';
import type { GitStatusSummary } from '@harnessmate/protocol';
import type { HostPluginContext } from '../../plugin-host/runtime/lifecycle.js';
import type { GitService } from '../git-inspector/git-service-facade.js';
import { createSessionHandoffPlugin, SESSION_HANDOFF_DEFAULT_PLUGIN_ID } from '../session-handoff-default/index.js';
import { requireKernelRuntime } from './_kernel-runtime.js';

async function lookupOptionalGitStatusFromCtx(
  ctx: { get<T>(name: string): T | undefined },
  cwd: string,
): Promise<GitStatusSummary | undefined> {
  try {
    const peer = ctx.get<GitWorkspaceServiceV1>(PEER_CONTRACTS.gitWorkspace);
    if (peer && typeof peer.getStatus === 'function') {
      const res = await peer.getStatus({ workspaceId: '', cwd });
      if (res && typeof res === 'object' && 'ok' in res && res.ok && res.value.available && res.value.status) {
        const git = res.value.status;
        const codes: Record<string, GitStatusSummary['changes'][number]['status']> = {
          '?': 'untracked', A: 'added', D: 'deleted', R: 'renamed', C: 'conflicted', U: 'conflicted',
        };
        return {
          ...git,
          diff: '', // The public status contract omits raw diffs.
          changes: git.changes.map(change => ({
            path: change.path,
            staged: Boolean(change.indexStatus.trim()) && !change.untracked,
            status: change.untracked ? 'untracked' : codes[change.indexStatus.trim() || change.worktreeStatus.trim()] ?? 'modified',
          })),
        };
      }
      return undefined;
    }
  } catch {
    // optional git peer unavailable
  }
  try {
    return await ctx.get<GitService>('git')?.status(cwd);
  } catch {
    return undefined;
  }
}

export function apply(ctx: HostPluginContext, config: Readonly<Record<string, unknown>>): void {
  if (!ctx.db) {
    throw new PluginApiError('E_SERVICE_UNAVAILABLE', `${SESSION_HANDOFF_DEFAULT_PLUGIN_ID} requires public ctx.db`);
  }
  const kernel = requireKernelRuntime(ctx, SESSION_HANDOFF_DEFAULT_PLUGIN_ID);
  const plugin = createSessionHandoffPlugin({
    db: ctx.db,
    kernelDb: kernel.kernelDb,
    registry: kernel.registry,
    assistance: {
      plugins: () => kernel.pluginManager,
      changes: ctx.host?.get('session.change-feed.internal') as never,
      events: kernel.eventBus,
      readLedger: async (session) => {
        const svc = kernel.pluginManager.host.getServiceByInstance<{ get(id: string): Promise<import('@harnessmate/protocol').SessionTaskState | null> }>(
          kernel.pluginManager.resolveServiceSelection('session.ledger.v1', {
            sessionId: session.id,
            workspaceId: session.workspaceId,
            allowSingleCandidate: true,
          }).instanceId ?? '',
          'session.ledger.v1',
        );
        if (svc) {
          try {
            return await svc.get(session.id);
          } catch {
            // ledger unavailable
          }
        }
        return null;
      },
      ledgerUpdated: () => {},
      inboxUpdated: () => {},
      report: kernel.report,
    },
    events: () => kernel.pluginManager.host.events,
    lookupGitStatus: (pluginCtx, cwd) => lookupOptionalGitStatusFromCtx(pluginCtx, cwd),
    collectIsolatedSections: async (event) => (await kernel.pluginManager.isolated?.collectHandoffSections(event)) ?? [],
    getPluginManager: () => kernel.pluginManager,
  });
  plugin.apply(ctx, config);
}

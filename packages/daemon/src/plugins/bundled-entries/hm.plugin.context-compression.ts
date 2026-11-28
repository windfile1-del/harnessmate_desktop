import type { CanonicalEvent, Session, Workspace } from '@harnessmate/protocol';
import type { ContextCompressionStorePort } from '../../core/context-compression-service.js';
import { SessionDataClient } from '../../core/session-data-client.js';
import type { SessionManager } from '../../core/session-manager.js';
import type { HostPluginContext } from '../../plugin-host/runtime/lifecycle.js';
import {
  CONTEXT_COMPRESSION_PLUGIN_ID,
  createContextCompressionPlugin,
} from '../context-compression-default/index.js';
import { requireKernelRuntime } from './_kernel-runtime.js';

export function apply(ctx: HostPluginContext, config: Readonly<Record<string, unknown>>): void {
  const kernel = requireKernelRuntime(ctx, CONTEXT_COMPRESSION_PLUGIN_ID);
  const dataClient = new SessionDataClient(kernel.pluginManager);
  const getSm = () => ctx.host?.get<SessionManager>('session.manager.internal');

  const workspaceCache = new Map<string, Workspace>();
  const refreshWorkspaces = async () => {
    for (const provider of dataClient.listActiveProviders()) {
      const res = await provider.service.listWorkspaces().catch(() => null);
      if (!res?.ok) continue;
      for (const ws of res.value.workspaces) {
        workspaceCache.set(ws.id, {
          id: ws.id,
          name: ws.name,
          rootPath: ws.rootPath,
          isGitRepo: ws.isGitRepo,
          gitBranch: ws.gitBranch ?? null,
          createdAt: ws.createdAt,
        });
      }
    }
  };
  void refreshWorkspaces();
  const unsub = dataClient.subscribeChanges(({ payload }) => {
    if (payload.kind === 'workspace_changed') {
      void refreshWorkspaces();
    }
  });
  ctx.effect(() => unsub);

  const storePort: ContextCompressionStorePort = {
    getPluginStorageValue: (s, p, k) => kernel.kernelDb.getPluginStorageValue(s, p, k),
    setPluginStorageValue: (s, p, k, v) => kernel.kernelDb.setPluginStorageValue(s, p, k, v),
    deletePluginStorageValue: (s, p, k) => kernel.kernelDb.deletePluginStorageValue(s, p, k),
    listPluginStorageKeys: (s, p) => kernel.kernelDb.listPluginStorageKeys(s, p),
    listWorkspaces: () => [...workspaceCache.values()],
    getSession: (id): Session | null => getSm()?.getSession(id) ?? null,
    iterateEvents: (sessionId, afterSeq = 0): Iterable<CanonicalEvent> =>
      getSm()?.iterateSessionEvents(sessionId, afterSeq) ?? [],
  };

  const plugin = createContextCompressionPlugin({
    store: storePort,
    registry: kernel.registry,
    emitCanonical: (sessionId, type, payload, turnId) => {
      const sm = getSm();
      if (!sm) throw new Error('Session runtime is unavailable');
      return sm.emitCanonical(sessionId, type, payload, turnId ?? null);
    },
    getPluginManager: () => kernel.pluginManager,
  });
  plugin.apply(ctx, config);
}

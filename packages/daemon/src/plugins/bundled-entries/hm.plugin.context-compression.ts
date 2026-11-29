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
  const sessionCache = new Map<string, Session>();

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
    getSession: (id): Session | null => sessionCache.get(id) ?? null,
    getSessionAsync: async (id): Promise<Session | null> => {
      const sm = getSm();
      if (sm) {
        const s = await sm.getSessionAsync(id).catch(() => null);
        if (s) {
          sessionCache.set(s.id, s);
          return s;
        }
      }
      const dto = await dataClient.getSession(id).catch(() => null);
      if (!dto) return null;
      const model: Session = {
        id: dto.id,
        workspaceId: dto.workspaceId,
        harnessId: dto.harnessId,
        harnessKind: dto.harnessKind,
        nativeSessionId: dto.nativeSessionId,
        parentSessionId: dto.parentSessionId ?? null,
        forkedFromTurnSeq: dto.forkedFromTurnSeq ?? null,
        forkMode: dto.forkMode === 'clean_fork' ? 'native' : dto.forkMode === 'with_context' ? 'portable' : null,
        importMode: dto.importMode ?? null,
        importSource: dto.importSource ?? null,
        participatingHarnesses: dto.participatingHarnesses ?? [dto.harnessId],
        contextSyncMode: dto.contextSyncMode ?? 'auto',
        cwd: dto.cwd,
        worktreeBranch: dto.worktreeBranch ?? null,
        title: dto.title,
        status: dto.status as Session['status'],
        model: dto.model,
        actualModel: dto.actualModel ?? null,
        modelReroutedReason: dto.modelReroutedReason ?? null,
        reasoningEffort: (dto.reasoningEffort as Session['reasoningEffort']) ?? null,
        permissionMode: dto.permissionMode as Session['permissionMode'],
        lastSeq: dto.lastSeq,
        usage: dto.usage ?? null,
        pendingApprovalCount: dto.pendingApprovalCount,
        createdAt: dto.createdAt,
        updatedAt: dto.updatedAt,
      };
      sessionCache.set(model.id, model);
      return model;
    },
    iterateEvents: (): Iterable<CanonicalEvent> => [],
    listEventsAsync: async (sessionId, afterSeq = 0, throughSeq?: number): Promise<CanonicalEvent[]> => {
      const out: CanonicalEvent[] = [];
      let cursor = afterSeq;
      for (let i = 0; i < 40; i++) {
        const page = await dataClient.listEvents({ sessionId, afterSeq: cursor, limit: 1000 }).catch(() => null);
        if (!page || page.events.length === 0) break;
        for (const ev of page.events) {
          if (throughSeq !== undefined && ev.seq > throughSeq) return out;
          out.push({
            sessionId: ev.sessionId,
            seq: ev.seq,
            turnId: ev.turnId,
            type: ev.type as CanonicalEvent['type'],
            payload: ev.payload,
            createdAt: ev.createdAt,
          });
        }
        const last = page.events[page.events.length - 1]!.seq;
        if (!page.hasMore || last <= cursor) break;
        cursor = last;
      }
      return out;
    },
  };

  const plugin = createContextCompressionPlugin({
    store: storePort,
    registry: kernel.registry,
    emitCanonical: (sessionId, type, payload, turnId) => {
      const sm = getSm();
      if (sm) {
        void sm.emitCanonicalAsync(sessionId, type, payload, turnId ?? null).catch(() => {});
      }
      return { sessionId, seq: 0, turnId: turnId ?? null, type, payload, createdAt: Date.now() };
    },
    getPluginManager: () => kernel.pluginManager,
  });
  plugin.apply(ctx, config);
}

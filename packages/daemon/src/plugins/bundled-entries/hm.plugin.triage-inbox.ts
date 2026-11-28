import { PLUGIN_EVENT_VERSION, type SessionRecordDto } from '@harnessmate/plugin-api';
import {
  TRIAGE_INBOX_PLUGIN_ID,
  type PermissionMode,
  type ReasoningEffort,
  type Session,
  type SessionStatus,
  type SessionTriageState,
  type TriageSnoozeExpired,
} from '@harnessmate/protocol';
import type { OrchestratorService } from '../../core/orchestrator-service.js';
import type { SessionChangeFeedService } from '../../core/session-change-feed.js';
import { SessionDataClient } from '../../core/session-data-client.js';
import { TriageInboxService, type TriageInboxStorePort } from '../../core/triage-inbox-service.js';
import { INBOX, SNOOZE } from '../../plugin-host/builtin/session-assistance.js';
import type { HostPluginContext } from '../../plugin-host/runtime/lifecycle.js';
import { requireKernelRuntime } from './_kernel-runtime.js';

function toSessionModel(dto: SessionRecordDto): Session {
  return {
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
    status: dto.status as SessionStatus,
    model: dto.model,
    actualModel: dto.actualModel ?? null,
    modelReroutedReason: dto.modelReroutedReason ?? null,
    reasoningEffort: (dto.reasoningEffort as ReasoningEffort | null) ?? null,
    permissionMode: dto.permissionMode as PermissionMode,
    lastSeq: dto.lastSeq,
    usage: dto.usage ?? null,
    pendingApprovalCount: dto.pendingApprovalCount,
    createdAt: dto.createdAt,
    updatedAt: dto.updatedAt,
  };
}

export function apply(ctx: HostPluginContext): void {
  const kernel = requireKernelRuntime(ctx, TRIAGE_INBOX_PLUGIN_ID);
  const plugins = kernel.pluginManager;
  const dataClient = new SessionDataClient(plugins);
  const instanceId = ctx.instanceId ?? TRIAGE_INBOX_PLUGIN_ID;

  // Batched in-memory session projection refreshed on change stream & events (avoids N+1 RPCs).
  const sessionCache = new Map<string, Session>();
  const latestTurnSeqCache = new Map<string, number>();
  let hydrated = false;

  const refreshAllSessions = async () => {
    const providers = dataClient.listActiveProviders();
    if (providers.length === 0) return;
    const seen = new Set<string>();
    for (const provider of providers) {
      const res = await provider.service.listSessions({ includeArchived: false }).catch(() => null);
      if (!res?.ok) continue;
      for (const dto of res.value.sessions) {
        const model = toSessionModel(dto);
        sessionCache.set(model.id, model);
        seen.add(model.id);
      }
    }
    hydrated = true;
    for (const id of sessionCache.keys()) {
      if (!seen.has(id)) {
        sessionCache.delete(id);
        latestTurnSeqCache.delete(id);
      }
    }
  };

  const refreshSession = async (sessionId: string) => {
    const dto = await dataClient.getSession(sessionId).catch(() => null);
    if (!dto) {
      sessionCache.delete(sessionId);
      latestTurnSeqCache.delete(sessionId);
      return;
    }
    sessionCache.set(sessionId, toSessionModel(dto));
    const seq = await dataClient.getLatestCompletedTurnSeq(sessionId).catch(() => null);
    if (typeof seq === 'number') latestTurnSeqCache.set(sessionId, seq);
  };

  const storePort: TriageInboxStorePort = {
    getPluginStorageValue: (s, p, k) => kernel.kernelDb.getPluginStorageValue(s, p, k),
    setPluginStorageValue: (s, p, k, v) => kernel.kernelDb.setPluginStorageValue(s, p, k, v),
    deletePluginStorageValue: (s, p, k) => kernel.kernelDb.deletePluginStorageValue(s, p, k),
    listPluginStorageKeys: (s, p) => kernel.kernelDb.listPluginStorageKeys(s, p),
    runInImmediateTransaction: (fn) => kernel.kernelDb.runInImmediateTransaction(() => fn()),
    getSession: (id) => sessionCache.get(id) ?? null,
    listSessions: () => [...sessionCache.values()],
    listSessionIds: () => (hydrated ? [...sessionCache.keys()] : kernel.kernelDb.listPluginStorageKeys('__global__', instanceId)),
    getLatestCompletedTurnSeq: (id) => latestTurnSeqCache.get(id) ?? 0,
    hasRunningSubagents: (id) => {
      const orch = ctx.host?.get<OrchestratorService>('orchestrator');
      if (!orch) return false;
      return orch.listSubagents(id).some((r) => r.status === 'running' || r.status === 'awaiting_approval');
    },
  };

  const selected = (contract: string, session?: Session) =>
    plugins.resolveServiceSelection(contract, {
      sessionId: session?.id,
      workspaceId: session?.workspaceId,
      allowSingleCandidate: true,
    });
  const owns = (contract: string, instId: string, session: Session) => {
    const resolution = selected(contract, session);
    return resolution.status === 'ready' && resolution.instanceId === instId;
  };

  const inboxUpdated = (session: SessionTriageState, event?: TriageSnoozeExpired) => {
    ctx.ws?.broadcastLocal({ op: 'triage_updated', session, ...(event ? { event } : {}) });
    if (event) {
      void plugins.dispatchLifecycleEvent(
        {
          version: PLUGIN_EVENT_VERSION,
          type: event.type,
          sessionId: event.sessionId,
          turnId: null,
          seq: null,
          createdAt: event.createdAt,
          data: { snoozedUntilMs: event.snoozedUntilMs },
        },
        sessionCache.get(event.sessionId)?.workspaceId,
      );
    }
  };

  const service = new TriageInboxService(
    storePort,
    inboxUpdated,
    instanceId,
    (session) => owns(INBOX, instanceId, session),
    (session) => selected(SNOOZE, session).status === 'ready',
  );
  ctx.provide('triage-inbox', service);
  ctx.provide(INBOX, {
    list: async () => {
      await refreshAllSessions();
      return service.list();
    },
    update: async (sessionId: string, patch: Parameters<TriageInboxService['update']>[1]) => {
      await refreshSession(sessionId);
      return service.update(sessionId, patch);
    },
    markViewed: async (sessionId: string, req?: Parameters<TriageInboxService['markViewed']>[1]) => {
      await refreshSession(sessionId);
      return service.markViewed(sessionId, req);
    },
  });

  ctx.effect(() => {
    void refreshAllSessions().then(() => {
      if (hydrated) service.collectOrphans();
    });
    const unsubData = dataClient.subscribeChanges(({ payload }) => {
      const sid = typeof payload.sessionId === 'string' ? payload.sessionId : '';
      const kind = typeof payload.kind === 'string' ? payload.kind : '';
      if (sid && kind === 'session_deleted') {
        sessionCache.delete(sid);
        latestTurnSeqCache.delete(sid);
      } else if (sid) {
        void refreshSession(sid);
      } else {
        void refreshAllSessions();
      }
    });
    const unsubEv = kernel.eventBus.subscribeEvents((ev) => {
      if (ev.type === 'turn.completed') {
        latestTurnSeqCache.set(ev.sessionId, Math.max(latestTurnSeqCache.get(ev.sessionId) ?? 0, ev.seq));
      }
      if (ev.type === 'session.status' || ev.type === 'approval.requested' || ev.type === 'approval.resolved') {
        void refreshSession(ev.sessionId);
      }
    });
    let stop: (() => void) | undefined;
    const attach = () => {
      if (stop) return;
      const changes = ctx.host?.get<SessionChangeFeedService>('session.change-feed.internal');
      stop = service.start(kernel.eventBus, changes);
    };
    attach();
    const unsubSvc = ctx.host?.onServicesChanged(() => attach());
    return () => {
      unsubData();
      unsubEv();
      unsubSvc?.();
      stop?.();
    };
  });
}

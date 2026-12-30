import { PluginApiError, type SessionRecordDto } from '@harnessmate/plugin-api';
import type {
  CanonicalEvent,
  CanonicalEventType,
  PermissionMode,
  ReasoningEffort,
  Session,
  SessionStatus,
  SessionTaskState,
  UpdateTaskStateRequest,
} from '@harnessmate/protocol';
import type { SessionChangeFeedService } from '../../core/session-change-feed.js';
import { SessionDataClient } from '../../core/session-data-client.js';
import { startTaskLedgerProjection } from '../../core/task-ledger-projection.js';
import { TaskLedgerService, type TaskLedgerStorePort } from '../../core/task-ledger-service.js';
import { lookupOptionalGitStatus } from '../../core/w1-service-helpers.js';
import { LEDGER, SUMMARY } from '../../plugin-host/builtin/session-assistance.js';
import type { HostPluginContext } from '../../plugin-host/runtime/lifecycle.js';
import { createTaskLedgerInputComparer } from '../task-ledger/compare-inputs.js';
import { TaskLedgerRepository } from '../task-ledger/persistence.js';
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
  if (!ctx.db) {
    throw new PluginApiError('E_SERVICE_UNAVAILABLE', 'core.task-ledger requires public ctx.db');
  }
  const kernel = requireKernelRuntime(ctx, 'core.task-ledger');
  const ledgerRepo = new TaskLedgerRepository(ctx.db);
  ledgerRepo.ensureMigrated();
  const plugins = kernel.pluginManager;
  const dataClient = new SessionDataClient(plugins);
  const instanceId = ctx.instanceId ?? 'ledger';
  const dataId = instanceId === 'ledger' ? 'core.task-ledger' : `ledger-instance:${instanceId}`;

  const storePort: TaskLedgerStorePort = {
    getTaskState: (sessionId) => ledgerRepo.getTaskState(sessionId),
    upsertTaskState: (state) => ledgerRepo.upsertTaskState(state),
    getPluginStorageValue: (scope, pluginId, key) => kernel.kernelDb.getPluginStorageValue(scope, pluginId, key),
    setPluginStorageValue: (scope, pluginId, key, val) => kernel.kernelDb.setPluginStorageValue(scope, pluginId, key, val),
    isOpen: () => kernel.kernelDb.isOpen(),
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

  const ledgerUpdated = (state: SessionTaskState) => {
    const payload = {
      version: state.version,
      objective: state.objective,
      stepsCount: state.steps.length,
      doneStepsCount: state.steps.filter(({ status }) => status === 'done').length,
      touchedFilesCount: state.touchedFiles.length,
      ledgerFilePath: state.ledgerFilePath ?? null,
    };
    if (!plugins.hasLoadedRegistry()) return;
    void dataClient
      .appendEvent({
        sessionId: state.sessionId,
        type: 'task.state_updated',
        turnId: null,
        payload,
      })
      .then((ev) => {
        kernel.eventBus.publishEvent({
          sessionId: ev.sessionId,
          seq: ev.seq,
          turnId: ev.turnId,
          type: ev.type as CanonicalEvent['type'],
          payload: ev.payload,
          createdAt: ev.createdAt,
        });
      })
      .catch((error) => kernel.report(error));
  };

  const ledger = new TaskLedgerService(
    storePort,
    async (cwd, session) => {
      const result = await lookupOptionalGitStatus(plugins, {
        cwd,
        workspaceId: session.workspaceId,
        sessionId: session.id,
      });
      return result.status;
    },
    dataId,
  );
  ctx.provide('ledger', ledger);

  const resolveSession = async (id: string): Promise<Session | undefined> => {
    if (!plugins.hasLoadedRegistry()) return undefined;
    const dto = await dataClient.getSession(id).catch(() => null);
    return dto ? toSessionModel(dto) : undefined;
  };

  const requireSession = async (id: string) => {
    const session = await resolveSession(id);
    if (!session || !owns(LEDGER, instanceId, session)) throw new Error('Session ledger is unavailable');
    return session;
  };

  const readExistingLedger = (sessionId: string): SessionTaskState | null => {
    if (!storePort.isOpen()) return null;
    if (dataId === 'core.task-ledger') {
      return storePort.getTaskState(sessionId);
    }
    const stored = storePort.getPluginStorageValue(sessionId, dataId, 'task-state');
    return stored && typeof stored === 'object' ? (stored as SessionTaskState) : null;
  };

  const inputComparer = createTaskLedgerInputComparer({
    requireSession,
    readExistingLedger,
  });

  ctx.provide(LEDGER, {
    get: async (id: string) => ledger.getOrCreate(await requireSession(id)),
    update: async (id: string, patch: UpdateTaskStateRequest) => {
      const state = ledger.updateManual(await requireSession(id), patch);
      ledgerUpdated(state);
      return state;
    },
    compareInputs: async (id: string) => inputComparer.compareInputs(id),
    summarize: async (id: string) => {
      const session = await requireSession(id);
      if (selected(SUMMARY, session).status !== 'ready') throw new Error('会话任务摘要已停用');
      const events: CanonicalEvent[] = [];
      let cursor = 0;
      while (cursor < session.lastSeq) {
        const page = await dataClient.listEvents({ sessionId: session.id, afterSeq: cursor, limit: 500 });
        if (!page.events.length) break;
        for (const ev of page.events) {
          events.push({
            sessionId: ev.sessionId,
            seq: ev.seq,
            turnId: ev.turnId ?? null,
            type: ev.type as CanonicalEventType,
            payload: ev.payload,
            createdAt: ev.createdAt,
          });
          cursor = ev.seq;
        }
        if (!page.hasMore) break;
      }
      const state = ledger.generateDeterministicDigest(session, events);
      ledgerUpdated(state);
      return state;
    },
  });

  const host = ctx.host;
  ctx.effect(() => startTaskLedgerProjection({
    kernelDb: kernel.kernelDb,
    dataClient,
    ledgerRepo,
    changeFeed: host && {
      get: () => host.get<SessionChangeFeedService>('session.change-feed.internal'),
      subscribe: (listener) => host.onServicesChanged(listener),
    },
    events: kernel.eventBus,
    instanceId: dataId,
    ledger,
    publish: ledgerUpdated,
    report: kernel.report,
    owns: (session) => owns(LEDGER, instanceId, session),
  }));
}

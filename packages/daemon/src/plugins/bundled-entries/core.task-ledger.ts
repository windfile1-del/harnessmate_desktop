import type { SessionRecordDto } from '@harnessmate/plugin-api';
import type {
  CanonicalEvent,
  PermissionMode,
  ReasoningEffort,
  Session,
  SessionStatus,
  SessionTaskState,
  UpdateTaskStateRequest,
} from '@harnessmate/protocol';
import type { SessionChangeFeedService } from '../../core/session-change-feed.js';
import { findSessionWithProvider } from '../../core/session-peer-router.js';
import { startTaskLedgerProjection } from '../../core/task-ledger-projection.js';
import { TaskLedgerService } from '../../core/task-ledger-service.js';
import { lookupOptionalGitStatus } from '../../core/w1-service-helpers.js';
import { LEDGER, SUMMARY } from '../../plugin-host/builtin/session-assistance.js';
import type { HostPluginContext } from '../../plugin-host/runtime/lifecycle.js';
import { taskLedgerMigration } from '../task-ledger/persistence.js';
import { requireKernelRuntime } from './_kernel-runtime.js';

export function apply(ctx: HostPluginContext): void {
  const kernel = requireKernelRuntime(ctx, 'core.task-ledger');
  ctx.db?.runMigration(taskLedgerMigration);
  const store = kernel.getStoreView();
  const plugins = kernel.pluginManager;
  const instanceId = ctx.instanceId ?? 'ledger';
  const dataId = instanceId === 'ledger' ? 'core.task-ledger' : `ledger-instance:${instanceId}`;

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
    if (store.getSession(state.sessionId)) {
      kernel.eventBus.publishEvent(store.appendEvent(state.sessionId, 'task.state_updated', payload));
      return;
    }
    if (!plugins.hasLoadedRegistry()) return;
    void findSessionWithProvider(plugins, state.sessionId)
      .then(async (found) => {
        if (!found) return;
        const appended = await found.provider.service.appendEvent({
          sessionId: state.sessionId,
          type: 'task.state_updated',
          turnId: null,
          payload,
        });
        if (appended.ok) {
          const ev = appended.value.event;
          kernel.eventBus.publishEvent({
            sessionId: ev.sessionId,
            seq: ev.seq,
            turnId: ev.turnId,
            type: ev.type as CanonicalEvent['type'],
            payload: ev.payload,
            createdAt: ev.createdAt,
          });
        }
      })
      .catch((error) => kernel.report(error));
  };

  const ledger = new TaskLedgerService(
    store,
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
    const local = store.getSession(id);
    if (local) return local;
    if (!plugins.hasLoadedRegistry()) return undefined;
    const found = await findSessionWithProvider(plugins, id);
    if (!found) return undefined;
    const dto: SessionRecordDto = found.session;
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
  };

  const requireSession = async (id: string) => {
    const session = await resolveSession(id);
    if (!session || !owns(LEDGER, instanceId, session)) throw new Error('Session ledger is unavailable');
    return session;
  };

  ctx.provide(LEDGER, {
    get: async (id: string) => ledger.getOrCreate(await requireSession(id)),
    update: async (id: string, patch: UpdateTaskStateRequest) => {
      const state = ledger.updateManual(await requireSession(id), patch);
      ledgerUpdated(state);
      return state;
    },
    summarize: async (id: string) => {
      const session = await requireSession(id);
      if (selected(SUMMARY, session).status !== 'ready') throw new Error('会话任务摘要已停用');
      const state = ledger.generateDeterministicDigest(session);
      ledgerUpdated(state);
      return state;
    },
  });

  ctx.effect(() => {
    let stopProjection: (() => void) | undefined;
    const attach = () => {
      if (stopProjection) return;
      const changes = ctx.host?.get<SessionChangeFeedService>('session.change-feed.internal');
      if (!changes) return;
      stopProjection = startTaskLedgerProjection({
        store,
        changes,
        events: kernel.eventBus,
        instanceId: dataId,
        ledger,
        publish: ledgerUpdated,
        report: kernel.report,
        owns: (session) => owns(LEDGER, instanceId, session),
      });
    };
    attach();
    const unsubSvc = ctx.host?.onServicesChanged(() => attach());
    return () => {
      unsubSvc?.();
      stopProjection?.();
    };
  });
}

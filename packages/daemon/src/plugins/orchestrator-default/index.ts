import { ReasoningEffortSchema } from '@harnessmate/protocol';
import type { SessionManager } from '../../core/session-manager.js';
import type { AgyDispatchProvenance } from '../../harnesses/agy/native/wiring/provenance.js';
import crypto from 'node:crypto';
import {
  PluginApiError,
  PEER_CONTRACTS,
  SESSION_ORCHESTRATION_CONTRACT,
  SESSION_ORCHESTRATION_CONTRACT_VERSION,
  type PluginSqlResourceV1,
  type ServiceMethodResult,
  type SessionOrchestrationServiceV1,
  type SessionRecordDto,
} from '@harnessmate/plugin-api';

const SESSION_LEDGER_CONTRACT = 'session.ledger.v1';
import type {
  ApprovalRequest,
  AttentionItem,
  CanonicalEvent,
  PermissionMode,
  ReasoningEffort,
  Session,
  SubagentStatus,
} from '@harnessmate/protocol';
import { recordDriverOwner, resolveDriverForScope } from '../../core/driver-peer-router.js';
import {
  ORCHESTRATOR_PLUGIN_ID,
  OrchestratorError,
  OrchestratorService,
  isReadOnlySubagent,
  recordReadOnlySubagent,
  type OrchestratorStorePort,
  type OrchestratorWorktreePolicy,
} from '../../core/orchestrator-service.js';
import {
  findSessionWithProvider,
  findWorkspaceWithProvider,
  recordResourceOwner,
  resolveSessionDataProvider,
  resolveSessionRuntimeProvider,
} from '../../core/session-peer-router.js';
import { SessionDataClient } from '../../core/session-data-client.js';
import { SESSION_RUNTIME_DEFAULT_PLUGIN_ID } from '../session-runtime-default/index.js';
import type { TaskLedgerService } from '../../core/task-ledger-service.js';
import { resolveOptionalGitWorkspaceProvider, unwrapPeerServiceResult } from '../../core/w1-service-helpers.js';
import type { KernelDatabase } from '../../db/kernel-db.js';
import type { HarnessRegistry } from '../../harnesses/registry.js';
import { gitService as defaultGitService, type GitService } from '../git-inspector/git-service-facade.js';
import { activeRequestBrokers } from '../requests-default/index.js';
import { OrchestratorRepository } from './persistence.js';
import { sessionPluginEvent } from '../../plugin-host/runtime/events.js';
import type { HostPlugin } from '../../plugin-host/runtime/lifecycle.js';
import type { PluginManager } from '../plugin-manager.js';

export { ORCHESTRATOR_PLUGIN_ID };

function peerOk<T>(value: T): ServiceMethodResult<T> {
  return { ok: true, value };
}

function peerErr<T = never>(
  code: 'invalid_request' | 'permission_denied' | 'not_found' | 'conflict' | 'busy' | 'plugin_disabled',
  message: string,
): ServiceMethodResult<T> {
  return { ok: false, error: { code, message } };
}

function mapOrchestratorErrCode(code: string): 'invalid_request' | 'permission_denied' | 'not_found' | 'conflict' | 'busy' | 'plugin_disabled' {
  switch (code) {
    case 'E_PLUGIN_DISABLED':
      return 'plugin_disabled';
    case 'E_SUBAGENT_NOT_FOUND':
    case 'E_SESSION_NOT_FOUND':
    case 'E_WORKSPACE_NOT_FOUND':
    case 'E_TARGET_INSTANCE_NOT_FOUND':
      return 'not_found';
    case 'E_SUBAGENT_BUSY':
    case 'E_OFFICIAL_ACP_UNVERIFIED':
      return 'busy';
    case 'E_CONSUMER_PROVENANCE_BLOCKED':
    case 'E_READ_ONLY_UNSUPPORTED':
      return 'permission_denied';
    case 'E_MERGE_CONFLICT':
    case 'E_SUBAGENT_ACTIVE':
    case 'E_GIT_REPO_REQUIRED':
      return 'conflict';
    default:
      return 'invalid_request';
  }
}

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
    status: dto.status as Session['status'],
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

export interface OrchestratorRuntimeBridge {
  commitCohort?: (sessionId: string, payload: Record<string, unknown>) => Promise<void>;
  getSessionSync?: (sessionId: string) => Session | null;
  getWorkspaceSync?: (workspaceId: string) => { id: string; rootPath: string; name: string } | null;
  emitCanonical?: (
    sessionId: string,
    type: CanonicalEvent['type'],
    payload: Record<string, unknown>,
    turnId?: string | null,
  ) => CanonicalEvent;
  publishAttention?: (item: AttentionItem) => void;
  sendTurn?: (
    sessionId: string,
    text: string,
    opts?: { omitHandoff?: boolean; literalText?: boolean; dispatchProvenance?: AgyDispatchProvenance },
  ) => Promise<{ turnId: string }>;
  interruptSession?: (sessionId: string) => Promise<void>;
  disposeSessionHandles?: (sessionId: string) => Promise<void>;
}

/**
 * Resolves a safe initial `reasoningEffort` for a delegated child session.
 * When `requestedEffort` is explicitly supplied, honors it (or `null` for target default)
 * after validating against target model/adapter capabilities.
 * Otherwise only inherits the parent session's effort when targeting the same harness family
 * and the effort is supported by both the target adapter and chosen model (if known).
 */
export function resolveChildReasoningEffort(params: {
  parentHarnessKind: string;
  parentEffort: ReasoningEffort | null;
  targetKind: string;
  supportedEfforts?: readonly string[];
  modelSupportedEfforts?: readonly string[];
  requestedEffort?: ReasoningEffort | null;
}): ReasoningEffort | null {
  const {
    parentHarnessKind,
    parentEffort,
    targetKind,
    supportedEfforts,
    modelSupportedEfforts,
    requestedEffort,
  } = params;
  if (requestedEffort !== undefined) {
    if (requestedEffort === null) return null;
    if (modelSupportedEfforts && modelSupportedEfforts.length > 0 && !modelSupportedEfforts.includes(requestedEffort)) {
      throw new OrchestratorError(
        'E_INVALID_REQUEST',
        `Requested reasoningEffort "${requestedEffort}" is not supported by the target model (supported: ${modelSupportedEfforts.join(', ')})`,
      );
    }
    if (supportedEfforts && supportedEfforts.length > 0 && !supportedEfforts.includes(requestedEffort)) {
      throw new OrchestratorError(
        'E_INVALID_REQUEST',
        `Requested reasoningEffort "${requestedEffort}" is not supported by ${targetKind} (supported: ${supportedEfforts.join(', ')})`,
      );
    }
    return requestedEffort;
  }
  if (!parentEffort) return null;
  if (parentHarnessKind !== targetKind) return null;
  if (supportedEfforts && supportedEfforts.length > 0 && !supportedEfforts.includes(parentEffort)) {
    return null;
  }
  if (modelSupportedEfforts && modelSupportedEfforts.length > 0 && !modelSupportedEfforts.includes(parentEffort)) {
    return null;
  }
  return parentEffort;
}

export function createOrchestratorPlugin(params: {
  db?: PluginSqlResourceV1;
  kernelDb?: KernelDatabase;
  /** Optional standalone unit-test compat store */
  store?: OrchestratorStorePort & {
    kernelDb: KernelDatabase;
    createSession?(session: Session): Session;
    appendEvent?(sessionId: string, type: CanonicalEvent['type'], payload: Record<string, unknown>, turnId?: string | null): CanonicalEvent;
  };
  registry: HarnessRegistry;
  getPluginManager?: () => PluginManager;
  bridge?: OrchestratorRuntimeBridge;
}): Omit<HostPlugin, 'id' | 'enabled' | 'revision'> {
  return {
    provides: [SESSION_ORCHESTRATION_CONTRACT, 'orchestrator'],
    inject: ['git'],
    apply(ctx, settings) {
      let active = true;
      const sqlResource: PluginSqlResourceV1 =
        params.db ??
        ctx.db ??
        (params.kernelDb ?? params.store?.kernelDb)?.createScopedSqlResource(() => {
          if (!active) throw new PluginApiError('E_STALE_RUN', '多引擎并行编排插件已停用');
        }) ??
        (() => {
          throw new PluginApiError('E_SERVICE_UNAVAILABLE', '多引擎并行编排插件缺少公开数据库句柄 ctx.db');
        })();
      const kernelDb = params.kernelDb ?? params.store?.kernelDb;
      const repo = new OrchestratorRepository(sqlResource);
      repo.ensureMigrated();
      // Migrate old read-only children too; restart/disable must not loosen their policy.
      if (kernelDb) {
        for (const run of repo.listSubagentRuns({})) {
          if (run.isolation !== 'read_only' || isReadOnlySubagent(kernelDb, run.childSessionId)) continue;
          const dataOwner = kernelDb.getResourceOwner('session', run.childSessionId, PEER_CONTRACTS.sessionData);
          if (dataOwner?.workspaceId) recordReadOnlySubagent(kernelDb, run.childSessionId, dataOwner.workspaceId);
        }
      }
      const cfg = (settings ?? {}) as {
        maxDepth?: number;
        maxConcurrent?: number;
        defaultTimeoutMs?: number;
        worktreePolicy?: OrchestratorWorktreePolicy;
      };
      const sessionCache = new Map<string, Session>();
      const workspaceCache = new Map<string, { id: string; rootPath: string; name: string }>();
      const orchestratorStorePort: OrchestratorStorePort = {
        createSubagentRun: (r) => repo.createSubagentRun(r),
        getSubagentRun: (id) => repo.getSubagentRun(id),
        getSubagentRunByChildSession: (id) => repo.getSubagentRunByChildSession(id),
        listSubagentRuns: (f) => repo.listSubagentRuns(f),
        updateSubagentRun: (id, p) => repo.updateSubagentRun(id, p),
        settleActiveSubagentRuns: (reason) => repo.settleActiveSubagentRuns(reason),
        hasRunningSubagents: (id) => repo.hasRunningSubagents(id),
        deleteSubagentRun: (id) => repo.deleteSubagentRun(id),
        getSession: (id) => params.bridge?.getSessionSync?.(id) ?? params.store?.getSession?.(id) ?? sessionCache.get(id) ?? null,
        getWorkspace: (id) => params.bridge?.getWorkspaceSync?.(id) ?? params.store?.getWorkspace?.(id) ?? workspaceCache.get(id) ?? null,
        getTurnItem: (id) => params.store?.getTurnItem?.(id) ?? null,
        upsertTurnItem: (item) => {
          if (params.store?.upsertTurnItem) {
            params.store.upsertTurnItem(item);
            return;
          }
          const pm = params.getPluginManager?.();
          if (pm?.host) {
            void new SessionDataClient(pm)
              .commitBatch({ sessionId: item.sessionId, turnItems: [item as never] })
              .catch(() => {});
          }
        },
        listTurnItems: (sessionId, opts) => params.store?.listTurnItems?.(sessionId, opts) ?? [],
        getEventsAfter: (sessionId, afterSeq, limit) => params.store?.getEventsAfter?.(sessionId, afterSeq, limit) ?? [],
      };
      const orchestrator = new OrchestratorService(orchestratorStorePort, params.registry, {
        maxDepth: typeof cfg.maxDepth === 'number' ? cfg.maxDepth : undefined,
        maxConcurrent: typeof cfg.maxConcurrent === 'number' ? cfg.maxConcurrent : undefined,
        defaultTimeoutMs: typeof cfg.defaultTimeoutMs === 'number' ? cfg.defaultTimeoutMs : undefined,
        worktreePolicy: cfg.worktreePolicy,
      });

      const resolvePluginManager = () => params.getPluginManager?.();

      orchestrator.attachHooks({
        isOrchestratorEnabled: () => active,
        listPendingApprovals: (sessionId) => {
          const pm = resolvePluginManager();
          if (pm?.host) {
            return activeRequestBrokers(pm)
              .flatMap((broker) => broker.list(sessionId))
              .map((f) => f.approval as unknown as ApprovalRequest);
          }
          return params.store?.listPendingApprovals?.(sessionId) ?? [];
        },
        resolveTargetAdapter: (targetInstanceId, parentSession) => {
          const pm = resolvePluginManager();
          if (!pm) return params.registry.get(targetInstanceId);
          return resolveDriverForScope(pm, params.registry, {
            harnessId: targetInstanceId,
            workspaceId: parentSession.workspaceId,
            sessionId: parentSession.id,
            currentHarnessId: parentSession.harnessId,
            store: kernelDb,
          }).adapter;
        },
        getSession: async (sessionId) => {
          const pm = resolvePluginManager();
          if (pm) {
            const found = await findSessionWithProvider(pm, sessionId).catch(() => null);
            if (found) {
              const model = toSessionModel(found.session);
              sessionCache.set(sessionId, model);
              return model;
            }
          }
          return params.store?.getSession?.(sessionId) ?? sessionCache.get(sessionId) ?? null;
        },
        getWorkspace: async (workspaceId) => {
          const pm = resolvePluginManager();
          if (pm) {
            const found = await findWorkspaceWithProvider(pm, workspaceId).catch(() => null);
            if (found) {
              workspaceCache.set(workspaceId, found.workspace);
              return found.workspace;
            }
          }
          return params.store?.getWorkspace?.(workspaceId) ?? workspaceCache.get(workspaceId) ?? null;
        },
        getLatestChildReply: params.getPluginManager ? async (sessionId) => {
          const pm = resolvePluginManager();
          if (!pm) return null;
          const client = new SessionDataClient(pm);
          let beforeSeq: number | undefined;
          for (;;) {
            const page = await client.listEvents({ sessionId, beforeSeq, tail: true, limit: 200 });
            for (const event of page.events.slice().reverse()) {
              if (event.type === 'message.assistant.completed' && typeof event.payload.text === 'string' &&
                  event.payload.text.trim()) return event.payload.text.trim();
              // A failed follow-up must not claim the previous turn's result.
              if (event.type === 'message.user') return null;
            }
            const first = page.events[0]?.seq;
            if (!page.hasEarlier || !first || (beforeSeq !== undefined && first >= beforeSeq)) return null;
            beforeSeq = first;
          }
        } : undefined,
        listTurnItems: async (sessionId, opts) => {
          const pm = resolvePluginManager();
          if (pm?.host) {
            const res = await new SessionDataClient(pm)
              .listTurnItems({ sessionId, blockTypes: opts?.blockTypes, limit: opts?.limit })
              .catch(() => null);
            if (res) return res.items;
          }
          return params.store?.listTurnItems?.(sessionId, opts) ?? [];
        },
        getEventsAfter: async (sessionId, afterSeq, limit) => {
          const pm = resolvePluginManager();
          if (pm?.host) {
            const res = await new SessionDataClient(pm)
              .listEvents({ sessionId, afterSeq, limit })
              .catch(() => null);
            if (res) {
              return res.events.map((ev) => ({
                sessionId: ev.sessionId,
                seq: ev.seq,
                turnId: ev.turnId,
                type: ev.type as CanonicalEvent['type'],
                payload: ev.payload,
                createdAt: ev.createdAt,
              }));
            }
          }
          return params.store?.getEventsAfter?.(sessionId, afterSeq, limit) ?? [];
        },
        createChildSession: async ({
          parentSession,
          targetInstanceId,
          roleTitle,
          cwd,
          worktreeBranch,
          permissionMode,
          strictReadOnly,
          driverProviderInstanceId,
          model,
          reasoningEffort,
        }) => {
          const pm = resolvePluginManager();
          const driverSelection = pm
            ? resolveDriverForScope(pm, params.registry, {
                harnessId: targetInstanceId,
                workspaceId: parentSession.workspaceId,
                sessionId: parentSession.id,
                currentHarnessId: parentSession.harnessId,
                driverProviderInstanceId,
                store: kernelDb,
              })
            : null;
          const adapter = driverSelection?.adapter ?? params.registry.get(targetInstanceId);
          if (!adapter) {
            throw new Error(`Target harness instance not registered: ${targetInstanceId}`);
          }
          if (strictReadOnly && (!kernelDb || adapter.supportsStrictReadOnly !== true)) {
            throw new OrchestratorError('E_READ_ONLY_UNSUPPORTED', 'Cannot guarantee a read-only sandbox for this delegation');
          }
          const resolvedHarnessId = driverSelection?.harnessId ?? adapter.id;
          const providerId = driverSelection?.providerInstanceId ?? adapter.providerInstanceId;
          const recordChildIsolation = (id: string) => {
            if (!kernelDb) return;
            if (strictReadOnly) recordReadOnlySubagent(kernelDb, id, parentSession.workspaceId);
            if (providerId) recordDriverOwner(kernelDb, id, providerId, parentSession.workspaceId);
          };
          const childId = `sess_${crypto.randomBytes(6).toString('hex')}`;
          const now = Date.now();
          let modelSupportedEfforts: readonly string[] | undefined;
          if ((parentSession.harnessKind === adapter.kind || reasoningEffort !== undefined) && adapter.probePassive) {
            const info = await adapter.probePassive().catch(() => null);
            modelSupportedEfforts = info?.models?.find((m) => m.id === (model ?? info?.defaultModelId))?.supportedEfforts;
          }
          const childReasoningEffort = resolveChildReasoningEffort({
            parentHarnessKind: parentSession.harnessKind,
            parentEffort: parentSession.reasoningEffort ?? null,
            targetKind: adapter.kind,
            supportedEfforts: adapter.capabilities?.reasoningEfforts,
            modelSupportedEfforts,
            requestedEffort: reasoningEffort,
          });

          recordChildIsolation(childId);
          if (pm) {
            try {
              const dataProvider = resolveSessionDataProvider(pm, {
                workspaceId: parentSession.workspaceId,
                sessionId: parentSession.id,
              });
              const createdRes = unwrapPeerServiceResult(
                await dataProvider.service.createSession({
                  session: {
                    id: childId,
                    workspaceId: parentSession.workspaceId,
                    harnessId: resolvedHarnessId,
                    harnessKind: adapter.kind,
                    nativeSessionId: null,
                    parentSessionId: parentSession.id,
                    participatingHarnesses: [resolvedHarnessId],
                    contextSyncMode: parentSession.contextSyncMode,
                    cwd,
                    worktreeBranch,
                    title: `[子任务] ${roleTitle}`.slice(0, 160),
                    status: 'idle',
                    model: model ?? null,
                    actualModel: null,
                    modelReroutedReason: null,
                    reasoningEffort: childReasoningEffort,
                    permissionMode,
                    lastSeq: 0,
                    usage: null,
                    pendingApprovalCount: 0,
                    createdAt: now,
                    updatedAt: now,
                  },
                }),
              );
              if (kernelDb) {
                recordResourceOwner(kernelDb, 'session', createdRes.session.id, dataProvider.instanceId, parentSession.workspaceId);
              }
              const childModel = toSessionModel(createdRes.session);
              sessionCache.set(childModel.id, childModel);
              if (params.bridge?.emitCanonical) {
                params.bridge.emitCanonical(childModel.id, 'session.status', { status: 'idle' });
              }
              await pm.dispatchLifecycleEvent(
                sessionPluginEvent('session.created', childModel),
                childModel.workspaceId,
              );
              return childModel;
            } catch (err) {
              if (err instanceof OrchestratorError || !params.store?.createSession) throw err;
            }
          }

          const child = params.store!.createSession!({
            id: childId,
            workspaceId: parentSession.workspaceId,
            harnessId: resolvedHarnessId,
            harnessKind: adapter.kind,
            nativeSessionId: null,
            parentSessionId: parentSession.id,
            participatingHarnesses: [resolvedHarnessId],
            contextSyncMode: parentSession.contextSyncMode,
            cwd,
            worktreeBranch,
            title: `[子任务] ${roleTitle}`.slice(0, 160),
            status: 'idle',
            model: model ?? null,
            actualModel: null,
            modelReroutedReason: null,
            reasoningEffort: childReasoningEffort,
            permissionMode,
            lastSeq: 0,
            usage: null,
            pendingApprovalCount: 0,
            createdAt: now,
            updatedAt: now,
          });
          sessionCache.set(child.id, child);
          params.bridge?.emitCanonical?.(child.id, 'session.status', { status: 'idle' });
          if (pm) {
            await pm.dispatchLifecycleEvent(sessionPluginEvent('session.created', child), child.workspaceId);
          }
          return params.store?.getSession?.(child.id) ?? child;
        },
        sendTurn: async (sessionId, text, opts) => {
          if (params.bridge?.sendTurn) {
            return params.bridge.sendTurn(sessionId, text, opts);
          }
          const pm = resolvePluginManager();
          if (pm) {
            if (
              opts?.dispatchProvenance?.channel === 'hm_official_acp_worker' ||
              opts?.dispatchProvenance?.channel === 'hm_orchestrator_wakeup'
            ) {
              // Host-only proof cannot cross the public peer DTO or plugin boundary.
              const manager = pm.host.get<SessionManager>('session.manager.internal');
              if (!manager) throw new OrchestratorError('E_ORCHESTRATOR_NOT_READY', 'Trusted AGY dispatch requires the local session runtime');
              return manager.sendTurn(sessionId, text, undefined, opts);
            }
            const session = (await findSessionWithProvider(pm, sessionId).catch(() => null))?.session;
            const runtimeProvider = resolveSessionRuntimeProvider(pm, {
              sessionId,
              workspaceId: session?.workspaceId,
            });
            if (kernelDb && isReadOnlySubagent(kernelDb, sessionId) &&
                runtimeProvider.instanceId !== SESSION_RUNTIME_DEFAULT_PLUGIN_ID) {
              throw new OrchestratorError('E_READ_ONLY_UNSUPPORTED', 'Read-only delegation requires the built-in session runtime');
            }
            const receipt = unwrapPeerServiceResult(
              await runtimeProvider.service.sendTurn({
                sessionId,
                text,
                omitHandoff: opts?.omitHandoff ?? true,
                literalText: opts?.literalText ?? true,
              }),
            );
            return { turnId: receipt.turnId };
          }
          throw new OrchestratorError('E_ORCHESTRATOR_NOT_READY', 'sendTurn bridge is unavailable');
        },
        interruptSession: async (sessionId) => {
          if (params.bridge?.interruptSession) {
            return params.bridge.interruptSession(sessionId);
          }
          const pm = resolvePluginManager();
          if (pm) {
            const session = (await findSessionWithProvider(pm, sessionId).catch(() => null))?.session;
            const runtimeProvider = resolveSessionRuntimeProvider(pm, {
              sessionId,
              workspaceId: session?.workspaceId,
            });
            await runtimeProvider.service.interrupt({ sessionId });
          }
        },
        disposeSessionHandles: async (sessionId) => {
          if (params.bridge?.disposeSessionHandles) {
            return params.bridge.disposeSessionHandles(sessionId);
          }
        },
        commitCohort: params.bridge?.commitCohort,
        emitCanonical: (sessionId, type, payload, turnId) => {
          if (params.bridge?.emitCanonical) {
            return params.bridge.emitCanonical(sessionId, type, payload, turnId ?? null);
          }
          if (params.store?.appendEvent) {
            return params.store.appendEvent(sessionId, type, payload, turnId ?? null);
          }
          const pm = resolvePluginManager();
          if (pm?.host) {
            void new SessionDataClient(pm).appendEvent({ sessionId, type, payload, turnId: turnId ?? null }).catch(() => {});
          }
          return { sessionId, seq: 0, turnId: turnId ?? null, type, payload, createdAt: Date.now() };
        },
        publishAttention: (item) => {
          params.bridge?.publishAttention?.(item);
        },
        getGitService: () => {
          const pm = resolvePluginManager();
          if (pm) {
            const gitProvider = resolveOptionalGitWorkspaceProvider(pm, {});
            if (gitProvider) return gitProvider as unknown as GitService;
          }
          return ctx.get<GitService>('git') ?? defaultGitService;
        },
        getTaskLedger: () => {
          const pm = resolvePluginManager();
          if (pm) {
            const sel = pm.resolveServiceSelection(SESSION_LEDGER_CONTRACT, { allowSingleCandidate: true });
            if (sel.status === 'ready' && sel.instanceId) {
              const svc = pm.host.getServiceByInstance<TaskLedgerService>(sel.instanceId, 'ledger');
              if (svc) return svc;
            }
            return pm.host.get<TaskLedgerService>('ledger');
          }
          try {
            return ctx.get<TaskLedgerService>('ledger');
          } catch {
            return undefined;
          }
        },
      });

      orchestrator.recoverOrphanedRuns();

      const serviceV1: SessionOrchestrationServiceV1 = {
        async getLimits() {
          if (!active) return peerErr('plugin_disabled', '多引擎并行编排插件已停用');
          return peerOk(orchestrator.getLimits());
        },
        async getBoard(request) {
          if (!active) return peerErr('plugin_disabled', '多引擎并行编排插件已停用');
          return peerOk(orchestrator.getBoard(request.parentSessionId) as unknown as Record<string, unknown>);
        },
        async listSubagents(request) {
          if (!active) return peerErr('plugin_disabled', '多引擎并行编排插件已停用');
          const subagents = orchestrator.listSubagents(request.parentSessionId, {
            cohortId: request.cohortId,
            status: request.status as SubagentStatus | undefined,
          });
          return peerOk({ subagents: subagents as unknown as Array<Record<string, unknown>> });
        },
        async getSubagentResult(request) {
          if (!active) return peerErr('plugin_disabled', '多引擎并行编排插件已停用');
          try {
            return peerOk(orchestrator.getSubagentResult(request.subagentId) as unknown as Record<string, unknown>);
          } catch (err) {
            if (err instanceof OrchestratorError) {
              return peerErr(mapOrchestratorErrCode(err.code), err.message);
            }
            return peerErr('invalid_request', err instanceof Error ? err.message : String(err));
          }
        },
        async delegateTask(request) {
          if (!active) return peerErr('plugin_disabled', '多引擎并行编排插件已停用');
          try {
            const subagent = await orchestrator.delegateTask(request.parentSessionId, {
              targetInstanceId: request.targetInstanceId,
              roleTitle: request.roleTitle,
              prompt: request.prompt,
              isolation: request.isolation ?? 'worktree_write',
              cohortId: request.cohortId,
              requestedApprovalPolicy: request.requestedApprovalPolicy as PermissionMode | undefined,
              model: request.model,
              reasoningEffort: ReasoningEffortSchema.nullable().optional().parse(request.reasoningEffort),
              timeoutMs: request.timeoutMs,
              failFast: request.failFast,
              baseBranch: request.baseBranch,
            });
            return peerOk({ subagent: subagent as unknown as Record<string, unknown> });
          } catch (err) {
            if (err instanceof OrchestratorError) {
              return peerErr(mapOrchestratorErrCode(err.code), err.message);
            }
            return peerErr('invalid_request', err instanceof Error ? err.message : String(err));
          }
        },
        async sendToSubagent(request) {
          if (!active) return peerErr('plugin_disabled', '多引擎并行编排插件已停用');
          try {
            const res = await orchestrator.sendToSubagent(request.subagentId, request.text);
            return peerOk({
              subagent: res.subagent as unknown as Record<string, unknown>,
              turnId: res.turnId,
            });
          } catch (err) {
            if (err instanceof OrchestratorError) {
              return peerErr(mapOrchestratorErrCode(err.code), err.message);
            }
            return peerErr('invalid_request', err instanceof Error ? err.message : String(err));
          }
        },
        async stopSubagent(request) {
          if (!active) return peerErr('plugin_disabled', '多引擎并行编排插件已停用');
          try {
            const subagent = await orchestrator.stopSubagent(request.subagentId, request.reason, {
              suppressWakeup: request.suppressWakeup,
            });
            return peerOk({ subagent: subagent as unknown as Record<string, unknown> });
          } catch (err) {
            if (err instanceof OrchestratorError) {
              return peerErr(mapOrchestratorErrCode(err.code), err.message);
            }
            return peerErr('invalid_request', err instanceof Error ? err.message : String(err));
          }
        },
        async dryRunMergeSubagent(request) {
          if (!active) return peerErr('plugin_disabled', '多引擎并行编排插件已停用');
          try {
            const res = await orchestrator.dryRunMergeSubagent(request.subagentId, request.baseBranch);
            return peerOk(res as unknown as Record<string, unknown>);
          } catch (err) {
            if (err instanceof OrchestratorError) {
              return peerErr(mapOrchestratorErrCode(err.code), err.message);
            }
            return peerErr('invalid_request', err instanceof Error ? err.message : String(err));
          }
        },
        async mergeSubagent(request) {
          if (!active) return peerErr('plugin_disabled', '多引擎并行编排插件已停用');
          try {
            const res = await orchestrator.mergeBackSubagent(request.subagentId, {
              baseBranch: request.baseBranch,
              confirmMerge: Boolean(request.confirmMerge),
              cleanupWorktree: request.cleanupWorktree ?? false,
              deleteBranch: request.deleteBranch ?? false,
              commitMessage: request.commitMessage,
            });
            return peerOk(res as unknown as Record<string, unknown>);
          } catch (err) {
            if (err instanceof OrchestratorError) {
              return peerErr(mapOrchestratorErrCode(err.code), err.message);
            }
            return peerErr('invalid_request', err instanceof Error ? err.message : String(err));
          }
        },
        async cleanupSubagentWorktree(request) {
          if (!active) return peerErr('plugin_disabled', '多引擎并行编排插件已停用');
          try {
            const res = await orchestrator.cleanupSubagentWorktree(request.subagentId, {
              force: request.force,
              deleteBranch: request.deleteBranch,
            });
            return peerOk(res as unknown as Record<string, unknown>);
          } catch (err) {
            if (err instanceof OrchestratorError) {
              return peerErr(mapOrchestratorErrCode(err.code), err.message);
            }
            return peerErr('invalid_request', err instanceof Error ? err.message : String(err));
          }
        },
        async notifyChildTurnCompleted(childSessionId) {
          if (!active) return;
          await orchestrator.handleChildTurnCompleted(childSessionId);
        },
        async notifyChildTurnCancelled(childSessionId) {
          if (!active) return;
          await orchestrator.handleChildTurnCancelled(childSessionId);
        },
        async notifyChildTurnFailed(childSessionId, message) {
          if (!active) return;
          await orchestrator.handleChildTurnFailed(childSessionId, message);
        },
        notifyParentSessionIdle(parentSessionId) {
          if (!active) return;
          orchestrator.onParentSessionIdle(parentSessionId);
        },
        notifyChildApproval(childSessionId, approvalId, toolName) {
          if (!active) return;
          orchestrator.handleChildApprovalRequested(childSessionId, approvalId, toolName);
        },
        async recoverOrphanedRuns() {
          const settledCount = orchestrator.recoverOrphanedRuns();
          return peerOk({ settledCount });
        },
      };

      ctx.provide('orchestrator', orchestrator);
      ctx.provide(SESSION_ORCHESTRATION_CONTRACT, serviceV1, {
        version: SESSION_ORCHESTRATION_CONTRACT_VERSION,
        metadata: { title: '多引擎并行编排中心' },
      });

      ctx.effect(() => () => {
        active = false;
        void orchestrator.onPluginDisabled().catch(() => {});
      });
    },
  };
}

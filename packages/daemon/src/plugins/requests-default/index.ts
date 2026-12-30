import crypto from 'node:crypto';
import {
  PluginApiError,
  RUNTIME_REQUESTS_CONTRACT,
  REQUEST_DELIVERY_CONTRACT,
  type PluginSqlResourceV1,
  type RequestDeliveryServiceV1,
  type RuntimeRequestsServiceV1,
  type RuntimeRequestDto,
  type RequestCreateDto,
  type RequestResolveDto,
  type RequestPolicyInputDto,
  type RequestPolicyDecisionDto,
  type RequestModeReceiptDto,
} from '@harnessmate/plugin-api';
import {
  ApprovalRequestSchema,
  type ApprovalRequest,
  type CanonicalEvent,
  type CanonicalEventType,
  type Session,
  type SessionRunRecord,
  type TurnBlockRecord,
} from '@harnessmate/protocol';
import type { KernelDatabase, KernelKvStore } from '../../db/kernel-db.js';
import { SessionDataClient } from '../../core/session-data-client.js';
import type { PluginManager } from '../plugin-manager.js';
import type { HostPlugin } from '../../plugin-host/runtime/lifecycle.js';
import type { DaemonEventBus } from '../../core/event-bus.js';
import { ApprovalRepository } from './persistence.js';
import { ApprovalCenterService, type ExternalApprovalAnnotator } from './rules.js';

export const REQUESTS_PLUGIN_ID = 'hm.plugin.approval-center'; // preserve installed instance and rule KV
export const REQUESTS_INTERNAL = 'runtime.requests.internal';
type Delivery = (input: RequestResolveDto) => Promise<RuntimeRequestDto['delivery']>;
type Resource = { deliver: Delivery; validate?: (input: RequestResolveDto) => void | Promise<void>; release?: () => void };

/** Optional synchronous session-data port for standalone unit tests without a running plugin host. */
export interface RequestSyncSessionDataPort {
  getSession(sessionId: string): Session | null;
  listSessions(filter?: { includeArchived?: boolean }): Session[];
  updateSession(sessionId: string, patch: Partial<Pick<Session, 'status'>>): Session | null;
  appendEvent(
    sessionId: string,
    type: CanonicalEventType,
    payload: Record<string, unknown>,
    turnId?: string | null,
  ): CanonicalEvent;
  upsertTurnItem(item: TurnBlockRecord): void;
  listSessionRuns(sessionId: string): SessionRunRecord[];
}

export interface RequestPluginDeps {
  db?: PluginSqlResourceV1;
  kv?: KernelKvStore;
  /** Optional standalone unit-test compat input (tests constructing RequestBroker directly without ctx.db). */
  store?: RequestSyncSessionDataPort & KernelKvStore & { kernelDb: KernelDatabase };
  sessionData?: RequestSyncSessionDataPort;
  eventBus: DaemonEventBus;
  getPluginManager: () => PluginManager;
  config?: Readonly<Record<string, unknown>>;
}

const ok = <T>(value: T) => ({ ok: true as const, value });

function sessionDtoToMinimalSession(dto: import('@harnessmate/plugin-api').SessionRecordDto): Session {
  return {
    id: dto.id,
    workspaceId: dto.workspaceId,
    harnessId: dto.harnessId,
    harnessKind: dto.harnessKind as Session['harnessKind'],
    nativeSessionId: dto.nativeSessionId ?? null,
    cwd: dto.cwd,
    worktreeBranch: dto.worktreeBranch ?? null,
    title: dto.title,
    status: dto.status as Session['status'],
    model: dto.model ?? null,
    reasoningEffort: (dto.reasoningEffort as Session['reasoningEffort']) ?? null,
    permissionMode: dto.permissionMode as Session['permissionMode'],
    lastSeq: dto.lastSeq,
    createdAt: dto.createdAt,
    updatedAt: dto.updatedAt,
    parentSessionId: dto.parentSessionId ?? null,
    forkedFromTurnSeq: dto.forkedFromTurnSeq ?? null,
    participatingHarnesses: dto.participatingHarnesses ?? [dto.harnessId],
    contextSyncMode: (dto.contextSyncMode as Session['contextSyncMode']) ?? undefined,
    usage: dto.usage ?? null,
    pendingApprovalCount: dto.pendingApprovalCount,
  };
}

/**
 * All decisions and outbox transitions are committed on this plugin's own `ApprovalRepository` (`ctx.db`).
 * Cross-plugin session reads/projections go through public `session.data.v1` (`SessionDataClient`).
 * Native protocol receipts remain the driver's execution ledger, never a second decision store.
 */
export class RequestBroker {
  readonly rules: ApprovalCenterService;
  readonly repo: ApprovalRepository;
  private timers = new Map<string, ReturnType<typeof setTimeout>>();
  private resources = new Map<string, Resource>();
  private publicRefs = new Map<string, NonNullable<RequestCreateDto['deliveryResource']>>();
  private committedEvents: CanonicalEvent[] = [];
  private publish?: (payload: Record<string, unknown>) => void;
  private active = true;
  private seenPolicies = new Set<string>();
  private unsubscribePolicy?: () => void;
  private readonly db: PluginSqlResourceV1;
  private readonly syncSessionData?: RequestSyncSessionDataPort;
  private readonly sessionSyncQueues = new Map<string, Promise<void>>();
  private readonly sessionCache = new Map<string, Session>();
  private readonly notifiedApprovals = new Set<string>();
  private startupReconciled = false;

  constructor(
    private deps: RequestPluginDeps,
    readonly instanceId: string,
    publish?: (payload: Record<string, unknown>) => void,
  ) {
    this.db =
      deps.db ??
      (deps.store
        ? deps.store.kernelDb.createScopedSqlResource(() => {
            if (!this.active) throw new PluginApiError('E_STALE_RUN', '请求提供方已停止');
          })
        : (() => {
            throw new PluginApiError('E_SERVICE_UNAVAILABLE', '请求提供方缺少公开数据库句柄 ctx.db');
          })());
    const kv: KernelKvStore =
      deps.kv ??
      deps.store ??
      (() => {
        throw new PluginApiError('E_SERVICE_UNAVAILABLE', '请求提供方缺少内核 KV 存储');
      })();
    this.syncSessionData = deps.sessionData ?? deps.store;
    this.repo = new ApprovalRepository(this.db);
    this.repo.ensureMigrated();
    this.rules = new ApprovalCenterService(kv, instanceId, deps.config);
    this.publish = publish;

    // 1. Domain-owned startup recovery on approvals + request_facts + delivery_attempts
    this.repo.adoptLegacyApprovals(instanceId);
    for (const fact of this.list(undefined, true)) {
      if (fact.status === 'pending') {
        this.terminate(fact.requestId, fact.deadlineAtMs <= Date.now() ? 'expired' : 'cancelled', 'restart_connection_lost', false);
      }
    }

    // 2. Replay missing approval.resolved events for legacy pre-expired approvals adopted on startup
    const unpublished = this.repo.listUnpublishedExpiredApprovals();
    if (this.syncSessionData) {
      for (const a of unpublished) {
        this.event(a, 'approval.resolved');
        this.committedEvents.splice(0);
      }
      for (const session of this.syncSessionData.listSessions({ includeArchived: true })) {
        this.project(session.id);
      }
      this.startupReconciled = true;
    } else {
      this.tryAsyncStartupReconciliation();
    }

    const pm = deps.getPluginManager();
    this.unsubscribePolicy = pm.host?.onServicesChanged(() => {
      if (!this.active) return;
      if (!this.startupReconciled) {
        this.tryAsyncStartupReconciliation();
      }
      for (const [id, ref] of this.publicRefs) {
        if (pm.host.getServiceRecordByInstance(ref.instanceId, REQUEST_DELIVERY_CONTRACT)?.runId !== ref.runId) {
          this.terminate(id, 'cancelled', 'origin_resource_stopped', false);
        }
      }
      for (const f of this.list()) {
        if (!f.policyInstanceId) continue;
        const policyRecord = pm.host.listServiceProviders('approval.policy.v1').find((p) => p.instanceId === f.policyInstanceId);
        const isolated = pm.isolated?.getActive(f.policyInstanceId);
        const revision = policyRecord?.runId ?? policyRecord?.version ?? isolated?.runId;
        const alive = !!pm.host.getServiceByInstance(f.policyInstanceId, 'approval.policy.v1') || !!isolated?.process.alive;
        if (alive) this.seenPolicies.add(f.policyInstanceId);
        if ((!alive && this.seenPolicies.has(f.policyInstanceId)) || (f.policyRevision && revision && f.policyRevision !== revision)) {
          this.terminate(f.requestId, 'cancelled', 'policy_provider_stopped');
        }
      }
    });
  }

  private getDataClient(): SessionDataClient | null {
    const pm = this.deps.getPluginManager();
    if (!pm?.host) return null;
    return new SessionDataClient(pm);
  }

  private enqueueSessionSync(sessionId: string, fn: () => Promise<void>): void {
    const prev = this.sessionSyncQueues.get(sessionId);
    const run = prev
      ? prev.then(fn)
      : (() => {
          try {
            return fn();
          } catch (error) {
            return Promise.reject(error);
          }
        })();
    const next = run
      .catch(() => {
        /* Bound session data provider may be disabled or unavailable during background projection */
      })
      .finally(() => {
        if (this.sessionSyncQueues.get(sessionId) === next) {
          this.sessionSyncQueues.delete(sessionId);
        }
      });
    this.sessionSyncQueues.set(sessionId, next);
  }

  private async flushSessionSync(sessionId: string): Promise<void> {
    const pending = this.sessionSyncQueues.get(sessionId);
    if (pending) await pending;
  }

  tryAsyncStartupReconciliation(): void {
    if (!this.active || this.startupReconciled) return;
    const dataClient = this.getDataClient();
    if (!dataClient) return;
    try {
      dataClient.resolveProvider({ allowSingleCandidate: true });
    } catch {
      return;
    }
    this.startupReconciled = true;
    const unpublished = this.repo.listUnpublishedExpiredApprovals();
    for (const a of unpublished) {
      this.event(a, 'approval.resolved');
    }
    const affectedSessionIds = new Set<string>();
    for (const fact of this.list(undefined, true)) {
      affectedSessionIds.add(fact.sessionId);
    }
    for (const sessionId of affectedSessionIds) {
      this.enqueueSessionSync(sessionId, async () => {
        await this.projectAsync(sessionId, dataClient);
      });
    }
  }

  private async readSession(sessionId: string): Promise<Session | null> {
    if (this.syncSessionData) {
      return this.syncSessionData.getSession(sessionId);
    }
    const dataClient = this.getDataClient();
    if (!dataClient) return this.sessionCache.get(sessionId) ?? null;
    try {
      const dto = await dataClient.getSession(sessionId);
      if (!dto) return null;
      const model = sessionDtoToMinimalSession(dto);
      this.sessionCache.set(sessionId, model);
      return model;
    } catch {
      return this.sessionCache.get(sessionId) ?? null;
    }
  }

  get(id: string): RuntimeRequestDto | null {
    return this.repo.getFact(id, this.instanceId);
  }

  list(sessionId?: string, history = false): RuntimeRequestDto[] {
    return this.repo.listFacts(this.instanceId, sessionId, history);
  }

  register(input: RequestCreateDto, resource?: Resource, sessionHint?: Session | null): RuntimeRequestDto {
    if (!this.active) throw new PluginApiError('E_PLUGIN_DISABLED', '请求提供方已停止');
    const priorId = this.repo.findFactIdByIdempotencyKey(this.instanceId, input.idempotencyKey);
    if (priorId) return this.get(priorId)!;
    if (!resource && input.deliveryResource) resource = this.publicResource(input.deliveryResource);
    const approval = ApprovalRequestSchema.parse(input.approval);
    if (approval.status !== 'pending') throw new PluginApiError('E_INVALID_INPUT', '新请求必须处于待处理状态');
    const session = sessionHint ?? this.syncSessionData?.getSession(approval.sessionId) ?? this.sessionCache.get(approval.sessionId) ?? null;
    if (session) this.sessionCache.set(session.id, session);
    const initialRisk = approval.riskLevel;
    if (session && approval.kind !== 'secret_request') {
      const additionalTrustedDirs = this.rules.editGrants.verifiedDirectories(session.id);
      const notes = this.rules.evaluateLocalRules({
        approvalId: approval.id,
        sessionId: session.id,
        workspaceId: session.workspaceId,
        cwd: session.cwd,
        additionalTrustedDirs,
        kind: approval.kind ?? 'command_approval',
        toolName: approval.toolName,
        toolKind: approval.toolKind,
        summary: approval.summary,
        input: approval.input,
        diffPreview: approval.diffPreview,
        riskLevel: approval.riskLevel,
      });
      approval.annotations = [...(approval.annotations ?? []), ...notes];
      const ranks = { low: 0, medium: 1, high: 2, critical: 3 };
      for (const n of notes) if (n.risk && ranks[n.risk] > ranks[approval.riskLevel]) approval.riskLevel = n.risk;
    }
    if (!approval.id || !approval.sessionId || !input.origin.driverGeneration) throw new Error('请求缺少稳定身份');
    if (approval.kind === 'secret_request') {
      approval.input = {};
      approval.comment = null;
      approval.questionAnswer = null;
    }
    this.transaction(() => {
      this.repo.createApproval(approval);
      const pm = this.deps.getPluginManager();
      const policy = pm.resolveCapabilityBinding('approval.policy.v1', {
        sessionId: approval.sessionId,
        workspaceId: input.workspaceId,
      });
      const policyRecord = pm.host?.listServiceProviders?.('approval.policy.v1').find((p) => p.instanceId === policy.instanceId);
      const isolatedPolicy = policy.instanceId ? pm.isolated?.getActive(policy.instanceId) : undefined;
      const revision = policyRecord?.runId ?? policyRecord?.version ?? isolatedPolicy?.runId;
      if (policy.instanceId && (policyRecord || isolatedPolicy?.process.alive)) this.seenPolicies.add(policy.instanceId);
      this.repo.insertFact({
        requestId: approval.id,
        owner: this.instanceId,
        workspaceId: input.workspaceId,
        origin: input.origin,
        idempotencyKey: input.idempotencyKey,
        deadlineAtMs: input.deadlineAtMs,
        delivery: resource ? 'pending' : 'unavailable',
        presentation: input.presentation,
        policyInstanceId: policy.instanceId ?? null,
        policyRevision: revision ?? null,
      });
      this.commit(approval.id);
      this.project(approval.sessionId);
      this.event(approval, 'approval.requested');
    });
    if (resource) this.resources.set(approval.id, resource);
    if (input.deliveryResource) this.publicRefs.set(approval.id, input.deliveryResource);
    const timer = setTimeout(() => this.terminate(approval.id, 'expired', 'deadline_expired'), Math.max(0, input.deadlineAtMs - Date.now()));
    timer.unref();
    this.timers.set(approval.id, timer);
    this.changed(approval.id);
    if (input.deadlineAtMs <= Date.now()) {
      this.terminate(approval.id, 'expired', 'deadline_expired');
    } else {
      queueMicrotask(() => {
        void this.applyPolicy(approval.id, initialRisk).catch((err) => {
          /* unavailable policy leaves visible pending; no fallback */
          console.warn(
            `[requests-default] 审批策略评估失败 (${approval.id}):`,
            err instanceof Error ? err.message : String(err),
          );
          void this.notifyApprovalNeeded(approval.id);
        });
      });
    }
    return this.get(approval.id)!;
  }

  private publicResource(ref: NonNullable<RequestCreateDto['deliveryResource']>): Resource {
    const locate = () => {
      const pm = this.deps.getPluginManager();
      const record = pm.host.getServiceRecordByInstance(ref.instanceId, REQUEST_DELIVERY_CONTRACT);
      if (!record || record.runId !== ref.runId) throw new PluginApiError('E_STALE_RUN', '原请求执行资源已失效');
      const service = pm.host.getServiceByInstance<RequestDeliveryServiceV1>(ref.instanceId, REQUEST_DELIVERY_CONTRACT);
      if (!service) throw new PluginApiError('E_SERVICE_UNAVAILABLE', '原请求执行提供方不可用');
      return service;
    };
    locate();
    return {
      validate: async (response) => {
        const result = await locate().validate({ resourceId: ref.resourceId, response });
        if (!result.ok || !result.value.valid) throw new PluginApiError('E_INVALID_INPUT', '原请求执行提供方拒绝此回复');
      },
      deliver: async (response) => {
        let service: RequestDeliveryServiceV1;
        try {
          service = locate();
        } catch {
          return 'unavailable';
        }
        const result = await service.deliver({ resourceId: ref.resourceId, response });
        return result.ok ? result.value.delivery : 'unknown';
      },
      release: () => {
        try {
          void locate().release?.({ resourceId: ref.resourceId }).catch(() => {});
        } catch {
          // ignore
        }
      },
    };
  }

  createCli(params: Parameters<import('../../core/runtime-ports.js').RuntimeRequestPort['createAndEmitApproval']>[0]) {
    const { session, harnessId, nativeRequestId, kind, onTimeoutDeny: _onTimeoutDeny, deliver, driverGeneration, providerInstanceId, ...fields } = params;
    const approval: ApprovalRequest = {
      ...fields,
      id: `appr_${crypto.randomBytes(8).toString('hex')}`,
      sessionId: session.id,
      parentSessionId: session.parentSessionId ?? null,
      instanceId: harnessId,
      nativeRequestId,
      kind,
      input: kind === 'secret_request' ? {} : fields.input ?? {},
      diffPreview: fields.diffPreview ?? null,
      status: 'pending',
      resolvedBy: null,
      decision: null,
      comment: null,
      createdAt: Date.now(),
      resolvedAt: null,
    };
    const fact = this.register(
      {
        approval: approval as unknown as Record<string, unknown>,
        workspaceId: session.workspaceId,
        origin: {
          providerInstanceId: providerInstanceId ?? harnessId,
          driverGeneration,
          nativeRequestId,
          turnId: params.turnId,
        },
        deadlineAtMs:
          Date.now() +
          (typeof this.deps.config?.timeoutMs === 'number' ? Math.max(1, this.deps.config.timeoutMs) : 120_000),
        idempotencyKey: `${session.id}:${driverGeneration}:${nativeRequestId}`,
      },
      { deliver },
      session,
    );
    return fact.approval as unknown as ApprovalRequest;
  }

  private transaction(fn: () => void) {
    const queued = this.committedEvents.length;
    try {
      this.repo.runImmediate(() => {
        fn();
      });
    } catch (error) {
      this.committedEvents.splice(queued);
      throw error;
    }
  }

  private commit(id: string) {
    const f = this.get(id)!;
    this.repo.recordCommit(id, f.version);
  }

  private event(a: ApprovalRequest, type: 'approval.requested' | 'approval.resolved') {
    const turnId = this.get(a.id)?.origin.turnId ?? null;
    const payload =
      type === 'approval.requested'
        ? { approval: a }
        : {
            approvalId: a.id,
            status: a.status,
            decision: a.decision,
            resolvedBy: a.resolvedBy,
            receipt: this.rules.buildReceiptSummary(a),
          };
    if (this.syncSessionData) {
      const event = this.syncSessionData.appendEvent(a.sessionId, type, payload, turnId);
      this.committedEvents.push(event);
      if (a.status !== 'pending') {
        const receipt = this.rules.buildReceiptSummary(a);
        const session = this.syncSessionData.getSession(a.sessionId);
        if (session) {
          this.syncSessionData.upsertTurnItem({
            itemId: `rtreq:${a.id}`,
            schemaVersion: 2,
            sessionId: a.sessionId,
            turnId: turnId ?? `rtreq_${event.seq}`,
            seq: event.seq,
            instanceId: a.instanceId ?? session.harnessId,
            driverId: session.harnessKind,
            blockType: 'runtime_request',
            status: a.status === 'expired' || a.status === 'cancelled' ? 'cancelled' : 'completed',
            title: receipt.title,
            textBody: receipt.textBody,
            payload: receipt.payload,
            outputOmitted: false,
            omittedBytes: 0,
            createdAt: a.createdAt,
            updatedAt: event.createdAt,
          });
        }
      }
      return;
    }

    const dataClient = this.getDataClient();
    if (!dataClient) return;
    this.enqueueSessionSync(a.sessionId, async () => {
      const eventDto = await dataClient.appendEvent({
        sessionId: a.sessionId,
        type,
        payload,
        turnId,
      });
      this.deps.eventBus.publishEvent({
        sessionId: eventDto.sessionId,
        seq: eventDto.seq,
        turnId: eventDto.turnId ?? null,
        type: eventDto.type as CanonicalEventType,
        payload: eventDto.payload,
        createdAt: eventDto.createdAt,
      });
      if (a.status !== 'pending') {
        const receipt = this.rules.buildReceiptSummary(a);
        const session = await this.readSession(a.sessionId);
        if (session) {
          await dataClient.commitBatch({
            sessionId: a.sessionId,
            turnItems: [
              {
                itemId: `rtreq:${a.id}`,
                schemaVersion: 2,
                turnId: turnId ?? `rtreq_${eventDto.seq}`,
                seq: eventDto.seq,
                instanceId: a.instanceId ?? session.harnessId,
                driverId: session.harnessKind,
                blockType: 'runtime_request',
                status: a.status === 'expired' || a.status === 'cancelled' ? 'cancelled' : 'completed',
                title: receipt.title,
                textBody: receipt.textBody,
                payload: receipt.payload,
                outputOmitted: false,
                omittedBytes: 0,
                createdAt: a.createdAt,
                updatedAt: eventDto.createdAt,
              },
            ],
          });
        }
      }
    });
  }

  private async projectAsync(sessionId: string, dataClient: SessionDataClient): Promise<Session['status'] | null> {
    const s = await this.readSession(sessionId);
    if (!s) return null;
    const pending = this.repo.listPendingApprovals(sessionId).length;
    let status = s.status;
    if (pending > 0) {
      status = 'awaiting_approval';
    } else if (s.status === 'awaiting_approval') {
      const runs = await dataClient.listSessionRuns(sessionId);
      status = runs.some((r) => r.status === 'running') ? 'running' : 'idle';
    }
    if (status !== s.status) {
      await dataClient.updateSession(sessionId, { status });
      this.sessionCache.set(sessionId, { ...s, status });
    }
    return status;
  }

  private project(sessionId: string) {
    if (this.syncSessionData) {
      const s = this.syncSessionData.getSession(sessionId);
      if (!s) return;
      const pending = this.repo.listPendingApprovals(sessionId).length;
      const status = pending
        ? 'awaiting_approval'
        : s.status === 'awaiting_approval'
          ? this.syncSessionData.listSessionRuns(sessionId).some((r) => r.status === 'running')
            ? 'running'
            : 'idle'
          : s.status;
      if (status !== s.status) this.syncSessionData.updateSession(sessionId, { status });
      return;
    }
    const dataClient = this.getDataClient();
    if (!dataClient) return;
    this.enqueueSessionSync(sessionId, async () => {
      await this.projectAsync(sessionId, dataClient);
    });
  }

  private changed(id: string) {
    const f = this.get(id);
    if (!f) return;
    if (this.syncSessionData) {
      for (const ev of this.committedEvents.splice(0)) this.deps.eventBus.publishEvent(ev);
      const ev = this.syncSessionData.appendEvent(f.sessionId, 'runtime_request.updated', {
        request: f.approval,
        fact: f,
        requestVersion: f.version,
      });
      this.deps.eventBus.publishEvent(ev);
      const s = this.syncSessionData.getSession(f.sessionId);
      if (s) {
        this.deps.eventBus.publishEvent(
          this.syncSessionData.appendEvent(f.sessionId, 'session.status', { status: s.status }),
        );
      }
      this.publish?.({ requestId: id, version: f.version, sessionId: f.sessionId });
      return;
    }
    const dataClient = this.getDataClient();
    if (dataClient) {
      this.enqueueSessionSync(f.sessionId, async () => {
        const evDto = await dataClient.appendEvent({
          sessionId: f.sessionId,
          type: 'runtime_request.updated',
          payload: { request: f.approval, fact: f, requestVersion: f.version },
        });
        this.deps.eventBus.publishEvent({
          sessionId: evDto.sessionId,
          seq: evDto.seq,
          turnId: evDto.turnId ?? null,
          type: evDto.type as CanonicalEventType,
          payload: evDto.payload,
          createdAt: evDto.createdAt,
        });
        const s = await this.readSession(f.sessionId);
        if (s) {
          const statusEv = await dataClient.appendEvent({
            sessionId: f.sessionId,
            type: 'session.status',
            payload: { status: s.status },
          });
          this.deps.eventBus.publishEvent({
            sessionId: statusEv.sessionId,
            seq: statusEv.seq,
            turnId: statusEv.turnId ?? null,
            type: statusEv.type as CanonicalEventType,
            payload: statusEv.payload,
            createdAt: statusEv.createdAt,
          });
        }
      });
    }
    this.publish?.({ requestId: id, version: f.version, sessionId: f.sessionId });
  }

  async evaluate(
    input: RequestPolicyInputDto,
    pinnedPolicy?: string,
  ): Promise<RequestPolicyDecisionDto & { policyInstanceId: string; policyRevision: string }> {
    const pm = this.deps.getPluginManager();
    const binding = pinnedPolicy ? { instanceId: pinnedPolicy } : pm.resolveCapabilityBinding('approval.policy.v1', input);
    if (!binding.instanceId) throw new PluginApiError('E_SERVICE_UNAVAILABLE', '未绑定审批策略');
    const record = pm.host.listServiceProviders('approval.policy.v1').find((p) => p.instanceId === binding.instanceId);
    const policyRevision = record?.runId ?? record?.version ?? pm.isolated?.getActive(binding.instanceId)?.runId ?? 'unavailable';
    const host = pm.host.getServiceByInstance<import('@harnessmate/plugin-api').ApprovalPolicyServiceV1>(
      binding.instanceId,
      'approval.policy.v1',
    );
    let result: RequestPolicyDecisionDto;
    if (host) {
      result = await (host.evaluateRequest ? host.evaluateRequest(input) : host.evaluateToolCall({ ...input }));
    } else {
      const target = pm.isolated?.getActive(binding.instanceId);
      if (!target?.process.alive) throw new PluginApiError('E_SERVICE_UNAVAILABLE', `策略实例 ${binding.instanceId} 不可用`);
      result = await pm.isolated!.invokeApprovalPolicy(binding.instanceId, {
        ...input,
        args: input.args ?? {},
        pluginId: 'runtime.requests',
        instanceId: this.instanceId,
      });
    }
    this.seenPolicies.add(binding.instanceId);
    if (!result || !['allow', 'deny', 'ask'].includes(result.decision)) {
      throw new PluginApiError('E_INVALID_INPUT', '策略返回了无效决策');
    }
    if (input.kind === 'user_question' || input.kind === 'secret_request') result = { decision: 'ask' };
    return { ...result, policyInstanceId: binding.instanceId, policyRevision };
  }

  private findInteractionProvider(toolName: string | undefined) {
    if (!toolName) return undefined;
    const match = /\b(hm_web_use|hm_computer_use)\b/.exec(toolName);
    if (!match) return undefined;
    const normalized = match[1]!;
    const pm = this.deps.getPluginManager();
    for (const { instanceId } of pm.host.listServiceProviders('session.interaction.internal')) {
      const svc = pm.host.getServiceByInstance<import('../interaction/tools.js').InteractionProvider>(
        instanceId,
        'session.interaction.internal',
      );
      if (svc?.describeDescriptor?.().name === normalized) return { name: normalized, service: svc };
    }
    return undefined;
  }

  private async notifyApprovalNeeded(id: string) {
    if (this.notifiedApprovals.has(id)) return;
    const fact = this.get(id);
    if (!fact || fact.status !== 'pending' || fact.deadlineAtMs <= Date.now()) return;
    const session = await this.readSession(fact.sessionId);
    if (!session) return;
    this.notifiedApprovals.add(id);
    while (this.notifiedApprovals.size > 512) {
      const oldest = this.notifiedApprovals.values().next().value;
      if (oldest === undefined) break;
      this.notifiedApprovals.delete(oldest);
    }
    this.deps.eventBus.publishAttention({
      kind: 'approval_needed',
      sessionId: session.id,
      sessionTitle: session.title,
      harnessId: session.harnessId,
      approvalId: id,
      summary: String(fact.approval.summary ?? ''),
      timestamp: Date.now(),
    });
  }

  private async applyPolicy(id: string, initialRisk: ApprovalRequest['riskLevel']) {
    let fact = this.get(id);
    if (!fact || fact.status !== 'pending') return;
    const external = this.legacyAnnotators(fact.workspaceId);
    if (external.length && fact.approval.kind !== 'secret_request') {
      const session = await this.readSession(fact.sessionId);
      if (session) await this.annotate(session, fact.approval as unknown as ApprovalRequest, external);
      fact = this.get(id);
      if (!fact || fact.status !== 'pending') return;
    }
    const a = fact.approval as unknown as ApprovalRequest;
    const s = await this.readSession(a.sessionId);
    if (!s) return;
    const interactionMatch = this.findInteractionProvider(a.toolName);
    const interactionGrantActive = interactionMatch
      ? Boolean(interactionMatch.service.hasActiveGrant?.(a.sessionId))
      : undefined;
    // A directory grant only removes the workspace-boundary escalation. All other
    // annotations, native warnings, permission modes and policy denials still apply.
    const scopedEdit = (s.permissionMode==='auto' || s.permissionMode==='accept_edits')
      && (initialRisk==='low'||initialRisk==='medium') && a.riskLevel==='high'
      && a.annotations?.some(n=>n.label==='越界路径访问 (工作区外部)' && n.pluginId===REQUESTS_PLUGIN_ID)
      && a.annotations.every(n=> (n.pluginId===REQUESTS_PLUGIN_ID && n.label==='越界路径访问 (工作区外部)')
        || ![n.risk,n.severity].some(level=>level==='high'||level==='critical'))
      && this.rules.editGrants.covers(a);
    const policyInput = {
      requestId: id,
      sessionId: a.sessionId,
      workspaceId: s.workspaceId,
      mode: s.permissionMode,
      kind: a.kind ?? 'command_approval',
      toolName: a.toolName,
      toolKind: a.toolKind,
      readOnly: a.toolKind === 'file_read' || a.toolKind === 'search',
      riskLevel: scopedEdit ? initialRisk : a.riskLevel,
      supportedDecisions: a.supportedDecisions ?? ['allow_once', 'deny'],
      source: fact.origin.runtimeId ? 'native' : fact.origin.connectionId === 'model_tool' ? 'model_tool' : 'cli',
      args: a.kind === 'secret_request' ? undefined : (a.input as Record<string, unknown>),
      ...(interactionGrantActive !== undefined ? { interactionGrantActive } : {}),
    } as import('@harnessmate/plugin-api').RequestPolicyInputDto;
    const result = await this.evaluate(policyInput, fact.policyInstanceId);
    const current = this.get(id);
    if (!current || current.status !== 'pending') return;
    if (current.version !== fact.version) {
      await this.notifyApprovalNeeded(id);
      return;
    }
    this.transaction(() => {
      this.repo.updateFactPolicy(id, this.instanceId, result.policyInstanceId, result.policyRevision);
      this.commit(id);
    });
    this.changed(id);
    if (result.decision === 'ask' || (scopedEdit && result.decision==='allow' && !this.rules.editGrants.covers(a))) {
      await this.notifyApprovalNeeded(id);
      return;
    }
    const decision = result.decision === 'deny' ? 'deny' : result.scope === 'session' ? 'allow_session' : 'allow_once';
    if (!(a.supportedDecisions ?? ['allow_once', 'deny']).includes(decision)) {
      await this.notifyApprovalNeeded(id);
      return;
    }
    await this.resolve({
      requestId: id,
      expectedVersion: this.get(id)!.version,
      actor: 'auto',
      decision,
      comment: result.reason,
    });
  }

  async resolve(input: RequestResolveDto) {
    let fact = this.get(input.requestId);
    if (!fact) throw new Error('Request not found');
    if (fact.status !== 'pending' || (input.expectedVersion !== undefined && fact.version !== input.expectedVersion)) {
      return { accepted: false, conflict: true, request: fact };
    }
    if (Date.now() >= fact.deadlineAtMs) {
      this.terminate(fact.requestId, 'expired', 'late_reply');
      await this.flushSessionSync(fact.sessionId);
      return { accepted: false, conflict: true, request: this.get(fact.requestId)! };
    }
    const a = fact.approval as unknown as ApprovalRequest;
    const secret = a.kind === 'secret_request';
    if (input.actor === 'auto' && (secret || a.kind === 'user_question')) throw new Error('问题与凭据要求用户输入');
    const native = input.native;
    const selectedOption =
      native?.outcome === 'selected'
        ? (
            fact.presentation?.options as
              | { optionId: string; kind: string; scope?: 'once' | 'session' | 'persistent' | 'unknown' }[]
              | undefined
          )?.find((o) => o.optionId === native.optionId)
        : undefined;
    const nativeDecision =
      native?.outcome === 'cancelled' || selectedOption?.kind?.startsWith('reject') || selectedOption?.kind === 'decline'
        ? 'deny'
        : selectedOption?.kind === 'allow_always' && selectedOption.scope === 'session'
          ? 'allow_session'
          : selectedOption?.kind === 'allow_once'
            ? 'allow_once'
            : null;
    const decision = native ? nativeDecision : input.decision ?? (secret || a.kind === 'user_question' ? 'allow_once' : undefined);
    if (!decision && !native) throw new Error('缺少审批决策');
    if ((secret || a.kind === 'user_question') && decision === 'allow_session') throw new Error('输入请求不支持会话授权范围');
    if (
      !input.native &&
      decision &&
      a.kind !== 'user_question' &&
      a.kind !== 'secret_request' &&
      a.supportedDecisions &&
      !a.supportedDecisions.includes(decision)
    ) {
      throw new Error('驱动不支持该授权范围');
    }
    if (secret && decision !== 'deny' && !input.secretValue) throw new Error('请提供凭据内容或选择拒绝');
    if (native && String(native.generation) !== String(fact.origin.driverGeneration)) throw new Error('STALE_BINDING');
    const resource = this.resources.get(a.id);
    await resource?.validate?.(input); // preflight before decision CAS; recheck the version after await
    if (Date.now() >= fact.deadlineAtMs) {
      this.terminate(fact.requestId, 'expired', 'late_reply');
      await this.flushSessionSync(fact.sessionId);
      return { accepted: false, conflict: true, request: this.get(fact.requestId)! };
    }
    let accepted = false;
    this.transaction(() => {
      const current = this.get(a.id)!;
      if (current.status !== 'pending' || current.version !== fact!.version) return;
      accepted = this.repo.resolveApprovalIfPending(a.id, decision ?? null, input.actor, secret ? undefined : input.comment, {
        statusOverride: (secret || a.kind === 'user_question') && decision !== 'deny' ? 'resolved' : undefined,
        secretProvided: secret && decision !== 'deny',
        questionAnswer: secret ? undefined : input.questionAnswer,
      }).updated;
      if (!accepted) return;
      const receipt: RuntimeRequestDto['decisionReceipt'] = {
        actor: input.actor,
        decision: decision ?? undefined,
        ...(native
          ? {
              nativeOutcome: String(native.outcome),
              optionId: selectedOption?.optionId,
              scope: selectedOption?.scope ?? (selectedOption?.kind === 'allow_once' ? 'once' : 'unknown'),
            }
          : { scope: decision === 'allow_session' ? 'session' : 'once' }),
      };
      this.repo.updateFactDecision(a.id, this.instanceId, resource ? 'pending' : 'unavailable', receipt);
      this.event(this.repo.getApproval(a.id)!, 'approval.resolved');
      this.commit(a.id);
      this.project(a.sessionId);
    });
    if (!accepted) return { accepted: false, conflict: true, request: this.get(a.id)! };
    if (decision && decision !== 'deny' && input.actor !== 'auto') {
      const interactionMatch = this.findInteractionProvider(a.toolName);
      if (interactionMatch && !interactionMatch.service.hasActiveGrant?.(a.sessionId)) {
        try {
          interactionMatch.service.grantFromApproval?.(a.sessionId, a.input as Record<string, unknown> | undefined);
        } catch (err) {
          console.warn(
            `[requests-default] 创建交互授权失败 (${interactionMatch.name}):`,
            err instanceof Error ? err.message : String(err),
          );
        }
      }
    }
    this.clearTimer(a.id);
    this.changed(a.id);
    await this.deliver(a.id, { ...input, decision: decision ?? undefined });
    input.secretValue = undefined;
    await this.flushSessionSync(a.sessionId);
    fact = this.get(a.id)!;
    return { accepted: true, conflict: false, request: fact };
  }

  private async deliver(id: string, input: RequestResolveDto) {
    const resource = this.resources.get(id);
    if (!resource) return;
    this.transaction(() => {
      this.repo.markDeliverySending(id, this.instanceId);
      this.commit(id);
    });
    this.changed(id);
    let result: RuntimeRequestDto['delivery'] = 'unknown';
    try {
      result = await resource.deliver(input);
    } catch {
      /* bytes may have reached driver: never retry */
    } finally {
      this.resources.delete(id);
      this.publicRefs.delete(id);
      resource.release?.();
      input.secretValue = undefined;
    }
    if (!this.active) return;
    try {
      this.transaction(() => {
        this.repo.markDeliveryFinished(id, this.instanceId, result);
        this.commit(id);
      });
      this.changed(id);
    } catch {
      // DB may have closed during shutdown
    }
  }

  terminate(id: string, status: 'expired' | 'cancelled', reason: string, send = true) {
    const f = this.get(id);
    if (!f || f.status !== 'pending') return false;
    let accepted = false;
    this.transaction(() => {
      const current = this.get(id);
      if (!current || current.status !== 'pending' || current.version !== f.version) return;
      accepted = this.repo.resolveApprovalIfPending(id, 'deny', 'auto', reason, { statusOverride: status }).updated;
      if (!accepted) return;
      this.repo.markFactTerminated(id, this.instanceId, reason, send && this.resources.has(id) ? 'pending' : 'unavailable');
      this.event(this.repo.getApproval(id)!, 'approval.resolved');
      this.commit(id);
      this.project(f.sessionId);
    });
    if (!accepted) return false;
    this.clearTimer(id);
    this.changed(id);
    if (send) {
      void this.deliver(id, { requestId: id, actor: 'auto', decision: 'deny', comment: reason });
    } else {
      this.resources.get(id)?.release?.();
      this.resources.delete(id);
      this.publicRefs.delete(id);
    }
    return true;
  }

  cancelSession(sessionId: string | undefined, reason: string, generation?: string) {
    let count = 0;
    for (const f of this.list(sessionId)) {
      if ((!generation || f.origin.driverGeneration === generation) && this.terminate(f.requestId, 'cancelled', reason)) {
        count++;
      }
    }
    return count;
  }

  private clearTimer(id: string) {
    clearTimeout(this.timers.get(id));
    this.timers.delete(id);
  }

  close(id: string) {
    const f = this.get(id);
    if (!f || f.status === 'pending') return false;
    if (f.closed) return true;
    this.repo.markFactClosed(id, this.instanceId);
    this.commit(id);
    this.changed(id);
    return true;
  }

  async annotate(
    session: Session,
    approval: ApprovalRequest,
    extra: readonly ExternalApprovalAnnotator[] = this.legacyAnnotators(session.workspaceId),
  ) {
    if (approval.kind === 'secret_request') return approval;
    const result = await this.rules.evaluateWithPlugins(
      {
        approvalId: approval.id,
        sessionId: session.id,
        workspaceId: session.workspaceId,
        cwd: session.cwd,
        kind: approval.kind ?? 'command_approval',
        toolName: approval.toolName,
        toolKind: approval.toolKind,
        summary: approval.summary,
        input: approval.input,
        diffPreview: approval.diffPreview,
        riskLevel: approval.riskLevel,
      },
      extra,
    );
    this.transaction(() => {
      this.repo.setApprovalAnnotationsAndRisk(approval.id, result.annotations, result.highestRisk);
      this.repo.bumpFactVersion(approval.id, this.instanceId);
      this.commit(approval.id);
    });
    this.changed(approval.id);
    await this.flushSessionSync(approval.sessionId);
    return this.repo.getApproval(approval.id);
  }

  private legacyAnnotators(workspaceId: string): ExternalApprovalAnnotator[] {
    const pm = this.deps.getPluginManager();
    return (pm.listInstalled?.() ?? []).flatMap((info) => {
      const entry = pm.isolated?.getActive(info.instanceId ?? info.id);
      if (!entry?.hasApprovalAnnotate || !entry.process.alive || !pm.permissions?.isGranted(info, 'approvals:annotate', workspaceId)) {
        return [];
      }
      return [
        {
          pluginId: entry.pluginId,
          annotate: async (context: Parameters<ExternalApprovalAnnotator['annotate']>[0]) => {
            const result = await entry.process.call<{ annotations?: import('@harnessmate/protocol').ApprovalAnnotationDto[] }>(
              'host.approval.annotate',
              {
                event: {
                  approvalId: context.approvalId,
                  sessionId: context.sessionId,
                  workspaceId,
                  toolName: context.toolName,
                  toolKind: context.toolKind,
                  summary: context.summary,
                  riskLevel: context.riskLevel,
                },
              },
              typeof this.deps.config?.annotatorTimeoutMs === 'number' ? Math.max(1, this.deps.config.annotatorTimeoutMs) : 300,
              entry.runId,
            );
            return (result.annotations ?? []).map((note) => ({ ...note, pluginId: entry.pluginId }));
          },
        },
      ];
    });
  }

  addAnnotation(id: string, pluginId: string, note: { label?: unknown; detail?: unknown; risk?: unknown }) {
    const fact = this.get(id);
    if (!fact) throw new PluginApiError('E_INVALID_INPUT', '请求不存在');
    if (fact.approval.kind === 'secret_request') return;
    if (typeof note.label !== 'string' || !note.label.trim()) throw new PluginApiError('E_INVALID_INPUT', '审批标注缺少 label');
    const risk = ['low', 'medium', 'high', 'critical'].includes(String(note.risk))
      ? (note.risk as ApprovalRequest['riskLevel'])
      : undefined;
    this.transaction(() => {
      this.repo.addApprovalAnnotation(id, {
        pluginId,
        risk,
        label: String(note.label).trim().slice(0, 120),
        detail: typeof note.detail === 'string' ? note.detail.slice(0, 500) : undefined,
      });
      this.repo.bumpFactVersion(id, this.instanceId);
      this.commit(id);
    });
    this.changed(id);
  }

  recordExecution(id: string, state: 'succeeded' | 'failed') {
    if (!this.active) return;
    try {
      if (!this.get(id)) return;
      this.transaction(() => {
        this.repo.recordToolResult(id, this.instanceId, state);
        this.commit(id);
      });
      this.changed(id);
    } catch {
      // DB may have closed during shutdown
    }
  }

  stop() {
    this.publish = undefined;
    this.unsubscribePolicy?.();
    try {
      this.cancelSession(undefined, 'request_provider_stopped');
    } catch {
      // ignore if DB already closed
    }
    this.active = false;
    for (const id of this.timers.keys()) this.clearTimer(id);
  }

  service: RuntimeRequestsServiceV1 = {
    create: async (input) => {
      const approvalObj = input.approval as Record<string, unknown> | undefined;
      const sessionId = typeof approvalObj?.sessionId === 'string' ? approvalObj.sessionId : undefined;
      const session = sessionId ? await this.readSession(sessionId) : null;
      const fact = this.register(input, undefined, session);
      if (sessionId) await this.flushSessionSync(sessionId);
      return ok(fact);
    },
    snapshot: async (input) => {
      for (const f of this.list(input.sessionId)) {
        if (f.deadlineAtMs <= Date.now()) this.terminate(f.requestId, 'expired', 'deadline_expired');
      }
      if (input.sessionId) await this.flushSessionSync(input.sessionId);
      return ok({
        requests: this.list(input.sessionId, input.includeHistory),
        version: this.repo.getLatestCommitSeq(),
      });
    },
    resolve: async (input) => ok(await this.resolve(input)),
    cancel: async (input) => {
      const cancelled = this.cancelSession(input.sessionId, input.reason);
      if (input.sessionId) await this.flushSessionSync(input.sessionId);
      return ok({ cancelled });
    },
    close: async (input) => ok({ closed: this.close(input.requestId) }),
    evaluate: async (input) => ok(await this.evaluate(input)),
    recordMode: async (input) => {
      const providers = this.deps.getPluginManager().host?.listServiceProviders('approval.policy.v1') ?? [];
      const policy = providers.find((p) => p.instanceId === input.policyInstanceId);
      const receipt = { ...input, policyRevision: input.policyRevision ?? policy?.runId ?? policy?.version ?? null };
      this.repo.recordModeReceipt(input.sessionId, receipt);
      this.publish?.({ sessionId: input.sessionId, mode: receipt });
      return ok(receipt);
    },
    listRules: async () => ok({ rules: this.rules.listRules() }),
    addRule: async (input) => {
      this.rules.addCustomRule(input as unknown as Parameters<ApprovalCenterService['addCustomRule']>[0]);
      return ok({ rules: this.rules.listRules() });
    },
    deleteRule: async (input) => {
      this.rules.deleteCustomRule(input.id);
      return ok({ rules: this.rules.listRules() });
    },
    getMode: async (input) => ok(this.repo.getModeReceipt(input.sessionId)),
  };
}

export function activeRequestBrokers(pm: PluginManager): RequestBroker[] {
  return pm.host
    .listServiceProviders(REQUESTS_INTERNAL)
    .map((p) => pm.host.getServiceByInstance<RequestBroker>(p.instanceId, REQUESTS_INTERNAL))
    .filter((v): v is RequestBroker => !!v);
}

export function getRequestBroker(pm: PluginManager, sessionId?: string, requestId?: string): RequestBroker {
  // Existing requests stay pinned to their owning instance across binding edits.
  const providers = pm.host.listServiceProviders(REQUESTS_INTERNAL);
  if (requestId) {
    for (const provider of providers) {
      const broker = pm.host.getServiceByInstance<RequestBroker>(provider.instanceId, REQUESTS_INTERNAL);
      if (broker?.get(requestId)) return broker;
    }
    throw new PluginApiError('E_PLUGIN_DISABLED', '原请求提供方不可用或请求不存在');
  }
  const selected = pm.resolveCapabilityBinding(RUNTIME_REQUESTS_CONTRACT, { sessionId });
  const broker = selected.instanceId
    ? pm.host.getServiceByInstance<RequestBroker>(selected.instanceId, REQUESTS_INTERNAL)
    : undefined;
  if (!broker) throw new PluginApiError('E_PLUGIN_DISABLED', '所选请求提供方未启用');
  return broker;
}

export function createRequestsPlugin(deps: RequestPluginDeps): Omit<HostPlugin, 'id' | 'enabled'> {
  return {
    provides: [RUNTIME_REQUESTS_CONTRACT, REQUESTS_INTERNAL, 'approval-center'],
    apply(ctx, config) {
      const broker = new RequestBroker(
        { ...deps, db: deps.db ?? ctx.db, config },
        ctx.instanceId ?? REQUESTS_PLUGIN_ID,
        (payload) => ctx.services?.publish(RUNTIME_REQUESTS_CONTRACT, payload),
      );
      ctx.provide(RUNTIME_REQUESTS_CONTRACT, broker.service, { version: '1.0.0' });
      ctx.provide(REQUESTS_INTERNAL, broker);
      ctx.provide('approval-center', broker.rules);
      ctx.on('plugin.state', () => {
        broker.tryAsyncStartupReconciliation();
      });
      ctx.effect(() => () => broker.stop());
    },
  };
}

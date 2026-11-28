import {
  PEER_CONTRACTS,
  PluginApiError,
  type ResolveServiceSelectionOptions,
  type ServiceMethodResult,
  type SessionCanonicalEventDto,
  type SessionCommittedChangesResponseV1,
  type SessionDataCommitBatchRequest,
  type SessionDataCommitBatchResult,
  type SessionDataServiceV1,
  type SessionEventsPageResponseV1,
  type SessionHarnessBindingDto,
  type SessionRecordDto,
  type SessionRunRecordDto,
  type SessionSearchSnapshotResponseV1,
  type SessionTurnReceiptDto,
  type SessionUpdatePatchDto,
  type SessionUsageAggregateDto,
  type SessionWorkspaceDto,
  type PublicTurnBlock,
} from '@harnessmate/plugin-api';
import type { PluginManager } from '../plugins/plugin-manager.js';
import {
  findSessionWithProvider,
  findWorkspaceWithProvider,
  listActiveSessionDataProviders,
  resolveSessionDataProvider,
  type ResolvedSessionDataProvider,
} from './session-peer-router.js';

function unwrapPeerResult<T>(res: ServiceMethodResult<T>, context: string): T {
  if (res.ok) return res.value;
  switch (res.error.code) {
    case 'plugin_disabled':
      throw new PluginApiError('E_PLUGIN_DISABLED', res.error.message);
    case 'permission_denied':
      throw new PluginApiError('E_PERMISSION_DENIED', res.error.message);
    case 'conflict':
      throw new PluginApiError('E_CONFLICT', res.error.message);
    case 'invalid_request':
      throw new PluginApiError('E_INVALID_INPUT', res.error.message);
    case 'not_supported':
      throw new PluginApiError('E_NOT_SUPPORTED', res.error.message);
    case 'not_found':
      throw new PluginApiError('E_INVALID_INPUT', res.error.message);
    default:
      throw new PluginApiError('E_SERVICE_UNAVAILABLE', `${context}: ${res.error.message}`);
  }
}

export interface SessionDataScopeOptions {
  explicitInstanceId?: string;
  workspaceId?: string;
  sessionId?: string;
  allowSingleCandidate?: boolean;
}

/**
 * Narrow async client for cross-plugin and host consumers (W2/W3) to access
 * `session.data.v1` providers via public contracts and resource ownership.
 *
 * Strictly enforces bound provider selection: when a bound provider is disabled,
 * unavailable, or unconfigured, throws `PluginApiError` and NEVER falls back to
 * the default SQLite store.
 */
export class SessionDataClient {
  constructor(private readonly pluginManager: PluginManager) {}

  resolveProvider(scope?: SessionDataScopeOptions): ResolvedSessionDataProvider {
    const opts: Omit<ResolveServiceSelectionOptions, 'allowSingleCandidate'> & { allowSingleCandidate?: boolean } = {
      explicitInstanceId: scope?.explicitInstanceId,
      workspaceId: scope?.workspaceId,
      sessionId: scope?.sessionId,
      allowSingleCandidate: scope?.allowSingleCandidate ?? true,
    };
    return resolveSessionDataProvider(this.pluginManager, opts);
  }

  listActiveProviders(): ResolvedSessionDataProvider[] {
    return listActiveSessionDataProviders(this.pluginManager);
  }

  async listWorkspaces(scope?: SessionDataScopeOptions): Promise<SessionWorkspaceDto[]> {
    const { service } = this.resolveProvider(scope);
    const val = unwrapPeerResult(await service.listWorkspaces(), 'session.data.v1.listWorkspaces');
    return val.workspaces;
  }

  async getWorkspace(workspaceId: string, scope?: SessionDataScopeOptions): Promise<SessionWorkspaceDto | null> {
    if (scope?.explicitInstanceId) {
      const { service } = this.resolveProvider(scope);
      const val = unwrapPeerResult(await service.getWorkspace({ workspaceId }), 'session.data.v1.getWorkspace');
      return val.workspace;
    }
    const found = await findWorkspaceWithProvider(this.pluginManager, workspaceId);
    return found?.workspace ?? null;
  }

  async createWorkspace(
    req: Parameters<SessionDataServiceV1['createWorkspace']>[0],
    scope?: SessionDataScopeOptions,
  ): Promise<{ workspace: SessionWorkspaceDto; created: boolean; instanceId: string }> {
    const { instanceId, service } = this.resolveProvider(scope);
    const val = unwrapPeerResult(await service.createWorkspace(req), 'session.data.v1.createWorkspace');
    return { ...val, instanceId };
  }

  async listSessions(
    filter?: { workspaceId?: string; harnessId?: string; includeArchived?: boolean },
    scope?: SessionDataScopeOptions,
  ): Promise<SessionRecordDto[]> {
    const { service } = this.resolveProvider({
      ...scope,
      workspaceId: scope?.workspaceId ?? filter?.workspaceId,
    });
    const val = unwrapPeerResult(await service.listSessions(filter), 'session.data.v1.listSessions');
    return val.sessions;
  }

  async getSession(sessionId: string, explicitInstanceId?: string): Promise<SessionRecordDto | null> {
    const found = await findSessionWithProvider(this.pluginManager, sessionId, explicitInstanceId);
    return found?.session ?? null;
  }

  async createSession(
    req: Parameters<SessionDataServiceV1['createSession']>[0],
    scope?: SessionDataScopeOptions,
  ): Promise<{ session: SessionRecordDto; instanceId: string }> {
    const { instanceId, service } = this.resolveProvider({
      ...scope,
      workspaceId: scope?.workspaceId ?? req.session.workspaceId,
    });
    const val = unwrapPeerResult(await service.createSession(req), 'session.data.v1.createSession');
    return { session: val.session, instanceId };
  }

  async updateSession(
    sessionId: string,
    patch: SessionUpdatePatchDto,
    scope?: SessionDataScopeOptions,
  ): Promise<SessionRecordDto | null> {
    const { service } = this.resolveProvider({ ...scope, sessionId });
    const val = unwrapPeerResult(await service.updateSession({ sessionId, patch }), 'session.data.v1.updateSession');
    return val.session;
  }

  async deleteSession(sessionId: string, scope?: SessionDataScopeOptions): Promise<boolean> {
    const { service } = this.resolveProvider({ ...scope, sessionId });
    const val = unwrapPeerResult(await service.deleteSession({ sessionId }), 'session.data.v1.deleteSession');
    return val.deleted;
  }

  async listEvents(
    req: Parameters<SessionDataServiceV1['listEvents']>[0],
    scope?: SessionDataScopeOptions,
  ): Promise<SessionEventsPageResponseV1> {
    const { service } = this.resolveProvider({ ...scope, sessionId: req.sessionId });
    return unwrapPeerResult(await service.listEvents(req), 'session.data.v1.listEvents');
  }

  async appendEvent(
    req: Parameters<SessionDataServiceV1['appendEvent']>[0],
    scope?: SessionDataScopeOptions,
  ): Promise<SessionCanonicalEventDto> {
    const { service } = this.resolveProvider({ ...scope, sessionId: req.sessionId });
    const val = unwrapPeerResult(await service.appendEvent(req), 'session.data.v1.appendEvent');
    return val.event;
  }

  async listTurnItems(
    req: Parameters<SessionDataServiceV1['listTurnItems']>[0],
    scope?: SessionDataScopeOptions,
  ): Promise<{ items: PublicTurnBlock[]; nextSeq: number | null }> {
    const { service } = this.resolveProvider({ ...scope, sessionId: req.sessionId });
    const val = unwrapPeerResult(await service.listTurnItems(req), 'session.data.v1.listTurnItems');
    return { items: val.items, nextSeq: val.nextSeq };
  }

  async getTurnItem(
    req: Parameters<SessionDataServiceV1['getTurnItem']>[0],
    scope?: SessionDataScopeOptions,
  ) {
    const { service } = this.resolveProvider({ ...scope, sessionId: req.sessionId });
    return unwrapPeerResult(await service.getTurnItem(req), 'session.data.v1.getTurnItem');
  }

  async commitBatch(
    req: SessionDataCommitBatchRequest,
    scope?: SessionDataScopeOptions,
  ): Promise<SessionDataCommitBatchResult> {
    const { service } = this.resolveProvider({ ...scope, sessionId: req.sessionId });
    return unwrapPeerResult(await service.commitBatch(req), 'session.data.v1.commitBatch');
  }

  async listHarnessBindings(sessionId: string, scope?: SessionDataScopeOptions): Promise<SessionHarnessBindingDto[]> {
    const { service } = this.resolveProvider({ ...scope, sessionId });
    const val = unwrapPeerResult(await service.listHarnessBindings({ sessionId }), 'session.data.v1.listHarnessBindings');
    return val.bindings;
  }

  async upsertHarnessBinding(
    binding: SessionHarnessBindingDto,
    scope?: SessionDataScopeOptions,
  ): Promise<SessionHarnessBindingDto> {
    const { service } = this.resolveProvider({ ...scope, sessionId: binding.sessionId });
    const val = unwrapPeerResult(await service.upsertHarnessBinding({ binding }), 'session.data.v1.upsertHarnessBinding');
    return val.binding;
  }

  async listSessionRuns(
    sessionId: string,
    limit?: number,
    scope?: SessionDataScopeOptions,
  ): Promise<SessionRunRecordDto[]> {
    const { service } = this.resolveProvider({ ...scope, sessionId });
    const val = unwrapPeerResult(await service.listSessionRuns({ sessionId, limit }), 'session.data.v1.listSessionRuns');
    return val.runs;
  }

  async getTurnReceipt(
    sessionId: string,
    requestId: string,
    scope?: SessionDataScopeOptions,
  ): Promise<SessionTurnReceiptDto | null> {
    const { service } = this.resolveProvider({ ...scope, sessionId });
    const val = unwrapPeerResult(
      await service.getTurnReceipt({ sessionId, requestId }),
      'session.data.v1.getTurnReceipt',
    );
    return val.receipt;
  }

  async readSearchSnapshot(
    req?: Parameters<SessionDataServiceV1['readSearchSnapshot']>[0],
    scope?: SessionDataScopeOptions,
  ): Promise<SessionSearchSnapshotResponseV1> {
    const { service } = this.resolveProvider({ ...scope, workspaceId: scope?.workspaceId ?? req?.workspaceId });
    return unwrapPeerResult(await service.readSearchSnapshot(req), 'session.data.v1.readSearchSnapshot');
  }

  async readCommittedChanges(
    req?: Parameters<SessionDataServiceV1['readCommittedChanges']>[0],
    scope?: SessionDataScopeOptions,
  ): Promise<SessionCommittedChangesResponseV1> {
    const { service } = this.resolveProvider({ ...scope, workspaceId: scope?.workspaceId ?? req?.workspaceId });
    return unwrapPeerResult(await service.readCommittedChanges(req), 'session.data.v1.readCommittedChanges');
  }

  async getUsageAggregatesByInstance(scope?: SessionDataScopeOptions): Promise<SessionUsageAggregateDto[]> {
    const { service } = this.resolveProvider(scope);
    const val = unwrapPeerResult(
      await service.getUsageAggregatesByInstance(),
      'session.data.v1.getUsageAggregatesByInstance',
    );
    return val.aggregates;
  }

  async getLatestCompletedTurnSeq(sessionId: string, scope?: SessionDataScopeOptions): Promise<number> {
    const { service } = this.resolveProvider({ ...scope, sessionId });
    const val = unwrapPeerResult(
      await service.getLatestCompletedTurnSeq({ sessionId }),
      'session.data.v1.getLatestCompletedTurnSeq',
    );
    return val.seq;
  }

  subscribeChanges(listener: (event: { instanceId: string; payload: Record<string, unknown> }) => void): () => void {
    return this.pluginManager.host.subscribeServiceChannel(PEER_CONTRACTS.sessionData, (ev) => {
      listener({ instanceId: ev.instanceId, payload: ev.payload });
    });
  }
}

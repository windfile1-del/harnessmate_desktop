import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  ApprovalDecision,
  ApprovalRequest,
  Attachment,
  CanonicalEvent,
  CheckpointRevertResult,
  ContextPreview,
  ContextSyncMode,
  CreateSessionRequest,
  FailoverRequest,
  ForkSessionRequest,
  ForkSessionResult,
  SummaryForkSessionRequest,
  GcCheckpointsRequest,
  HarnessKind,
  HarnessCommandInfo,
  HarnessCommandResult,
  ImportNativeSessionRequest,
  ImportSessionBundleRequest,
  MergeBackRequest,
  MergeBackResult,
  PermissionMode,
  ReasoningEffort,
  ResolveApprovalRequest,
  RevertCheckpointRequest,
  RunHarnessCommandRequest,
  RunPluginActionRequest,
  RuntimeBinding,
  Session,
  SessionCheckpointRecord,
  SessionPluginAction,
  SessionRunRecord,
  SessionSearchResponse,
  SessionStatus,
  SideChatMessage,
  SideChatPromoteRequest,
  SideChatRequest,
  SwitchHarnessRequest,
  TerminalContextChip,
  TurnBlockRecord,
  TurnOptionsMap,
  UpdateSessionRequest,
  UpdateWorkspaceSettingsRequest,
  Workspace,
} from '@harnessmate/protocol';
import type { KernelDatabase } from '../db/kernel-db.js';
import { AgyAdapter } from '../harnesses/agy/agy-driver.js';
import {
  assertAgyConsumerProvenance,
  mintAgyDispatchProvenance,
  type AgyDispatchProvenance,
} from '../harnesses/agy/native/wiring/provenance.js';
import type { AgyNativeRuntimeRegistry } from '../harnesses/agy/native/wiring/registry.js';
import type { TurnSettlement } from '../harnesses/agy/native/wiring/types.js';
import type { HarnessRegistry } from '../harnesses/registry.js';
import type {
  AdapterSessionHandle,
  HarnessAdapter,
} from '../harnesses/types.js';
import type { PluginManager } from '../plugins/plugin-manager.js';
import type { PluginCapabilities } from '../plugins/plugin-capabilities.js';
import {
  failoverContract,
  modelCatalogContract,
  modelToolsContract,
  selectedHarnessService,
  type FailoverContract,
  type ModelCatalog,
  type ModelToolRouter,
} from '../plugin-host/builtin/harness-integration.js';
import type { ApprovalCenterService, ExternalApprovalAnnotator } from './approval-center-service.js';
import { activeRequestBrokers, getRequestBroker } from '../plugins/requests-default/index.js';
import {
  ContextCompressionError,
  ContextCompressionService,
} from './context-compression-service.js';
import { isReadOnlySubagent, ORCHESTRATOR_READ_ONLY_CONTRACT, OrchestratorError, OrchestratorService } from './orchestrator-service.js';
import { CheckpointError, type CheckpointDiffResult, type CheckpointRevertHooks } from './checkpoint-service.js';
import { CommandOutputHub } from './command-output-hub.js';
import { clearContextSnapshot } from './context-occupancy.js';
import type { DaemonEventBus } from './event-bus.js';
import { SessionExplorerService, type SessionExplorerQueryOptions } from './session-explorer-service.js';
import type { TaskLedgerService } from './task-ledger-service.js';
import type { TerminalWorkspaceService } from './terminal-workspace-service.js';
import {
  AGY_RUNTIME_CONTRACT,
  PEER_CONTRACTS,
  PluginApiError,
  type PublicTurnBlock,
  type SessionCanonicalEventDto,
  type SessionDataStreamIdentity,
  type SessionRecordDto,
  type SessionRunRecordDto,
  type SessionWorkspaceDto,
} from '@harnessmate/plugin-api';
import {
  AGY_RUNTIME_INTERNAL_SERVICE,
  type AgyRuntimeInternalHandle,
} from '../plugins/harness-agy-default/index.js';
import { resolveOptionalAgyRuntimeProvider } from './agy-peer-router.js';
import type { NativeCommandsService } from './harness-commands.js';
import { sessionPluginEvent } from '../plugin-host/runtime/events.js';
import {
  SESSION_RUNTIME_DEFAULT_PLUGIN_ID,
  type SessionRuntimeDefaultController,
} from '../plugins/session-runtime-default/index.js';
import {
  canUseNativeBinding,
  getRecordedDriverOwner,
  recordDriverOwner,
  recordNativeBindingOwner,
  resolveDriverForScope,
} from './driver-peer-router.js';
import {
  resolveOptionalSessionHandoffProvider,
  resolveOptionalSessionOrchestrationProvider,
  resolveSessionCollaborationProvider,
  resolveSessionCompressionProvider,
  resolveSessionHandoffProvider,
  resolveSessionOrchestrationProvider,
} from './collaboration-peer-router.js';
import {
  findSessionWithProvider,
  findWorkspaceWithProvider,
  listActiveSessionDataProviders,
  recordResourceOwner,
  removeResourceOwner,
  resolveSessionDataProvider,
  resolveSessionRuntimeProvider,
} from './session-peer-router.js';
import {
  releaseTerminalsUsingPath,
  resolveGitCheckpointProvider,
  resolveGitWorkspaceProvider,
  resolveOptionalGitWorkspaceProvider,
  unwrapPeerServiceResult,
} from './w1-service-helpers.js';
import { SessionDataClient } from './session-data-client.js';

function projectPathsOverlap(a: string, b: string): boolean {
  const inside = (root: string, candidate: string) => {
    const rel = path.relative(root,candidate);
    return !rel || (rel !== '..' && !rel.startsWith('..'+path.sep) && !path.isAbsolute(rel));
  };
  return inside(a,b)||inside(b,a);
}

function workspaceDtoToModel(dto: SessionWorkspaceDto): Workspace {
  return {
    id: dto.id,
    name: dto.name,
    rootPath: dto.rootPath,
    isGitRepo: dto.isGitRepo,
    gitBranch: dto.gitBranch,
    createdAt: dto.createdAt,
  };
}

function sessionDtoToModel(dto: SessionRecordDto): Session {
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

function eventDtoToModel(dto: SessionCanonicalEventDto): CanonicalEvent {
  return {
    sessionId: dto.sessionId,
    seq: dto.seq,
    turnId: dto.turnId,
    type: dto.type as CanonicalEvent['type'],
    payload: dto.payload,
    createdAt: dto.createdAt,
  };
}

function turnBlockDtoToModel(dto: PublicTurnBlock): TurnBlockRecord {
  return {
    itemId: dto.itemId,
    schemaVersion: 2,
    sessionId: dto.sessionId,
    turnId: dto.turnId,
    seq: dto.seq,
    instanceId: dto.instanceId,
    driverId: dto.driverId,
    blockType: dto.blockType as TurnBlockRecord['blockType'],
    status: dto.status as TurnBlockRecord['status'],
    title: dto.title,
    textBody: dto.textBody,
    payload: dto.payload,
    outputOmitted: dto.outputOmitted,
    omittedBytes: dto.omittedBytes,
    createdAt: dto.createdAt,
    updatedAt: dto.updatedAt,
  };
}

function runDtoToModel(dto: SessionRunRecordDto): SessionRunRecord {
  return {
    runId: dto.runId,
    sessionId: dto.sessionId,
    turnId: dto.turnId,
    instanceId: dto.instanceId,
    driverId: dto.driverId,
    model: dto.model ?? null,
    status: dto.status as SessionRunRecord['status'],
    failureClass: dto.failureClass ?? null,
    usage: dto.usage ?? null,
    startedAt: dto.startedAt,
    endedAt: dto.endedAt ?? null,
  };
}

type TurnOptions = {
  expectedTurnId?: string;
  requestId?: string;
  harnessId?: string;
  requireCurrentHarness?: boolean;
  /** Internal paired-origin policy. Never inferred from untrusted CLI text. */
  pairedOrigin?: 'model' | 'human';
  driverProviderInstanceId?: string;
  model?: string | null;
  turnOptions?: TurnOptionsMap;
  omitHandoff?: boolean;
  literalText?: boolean;
  mode?: 'plugin_development';
  terminalContexts?: TerminalContextChip[];
  dispatchProvenance?: AgyDispatchProvenance;
  expectedNativeHandle?: AdapterSessionHandle;
  verifyNativeDispatch?: () => void;
  cliCommand?: string;
  nativeSkill?: { name: string; path: string };
};

export class SessionManager {
  readonly commandOutputHub: CommandOutputHub;
  private readonly dataClient: SessionDataClient;
  private readonly startingSessions = new Set<string>();
  private runtimeController: SessionRuntimeDefaultController | null = null;

  constructor(
    private readonly kernelDb: KernelDatabase,
    private readonly registry: HarnessRegistry,
    private readonly eventBus: DaemonEventBus,
    private readonly pluginManager: PluginManager,
    private readonly pluginCapabilities?: PluginCapabilities,
    commandOutputHub?: CommandOutputHub,
    private readonly terminalWorkspace?: TerminalWorkspaceService,
    private readonly explicitNativeRegistry?: AgyNativeRuntimeRegistry,
  ) {
    this.commandOutputHub = commandOutputHub ?? new CommandOutputHub();
    this.dataClient = new SessionDataClient(pluginManager);
    // Stale running/turn crash recovery is owned by session.runtime.v1 & session.data.v1 plugins.
    // AGY native binding recovery is owned by core.harness.agy on plugin activation.
    this.explicitNativeRegistry?.persistence.markAttachedBindingsReconcilingOnStartup();
    this.bindSettlementSinkToActiveAgy();
  }

  createSettlementSink() {
    return {
      settleTurn: (params: {
        readonly binding: RuntimeBinding;
        readonly turnId: string;
        readonly settlement: Extract<TurnSettlement, { kind: 'eligible' | 'disconnected' }>;
      }) => {
        if (this.runtimeController?.isActive()) {
          return this.runtimeController.settleHeldNativeTurn(params);
        }
        return { settled: false, reason: 'runtime_inactive' };
      },
    };
  }

  bindSettlementSinkToActiveAgy(): void {
    const sink = this.createSettlementSink();
    this.explicitNativeRegistry?.bindTurnSettlementSink(sink);
    for (const prov of this.pluginManager.host.listServiceProviders(AGY_RUNTIME_CONTRACT)) {
      const internal = this.pluginManager.host.getServiceByInstance<AgyRuntimeInternalHandle>(
        prov.instanceId,
        AGY_RUNTIME_INTERNAL_SERVICE,
      );
      internal?.bindTurnSettlementSink(sink);
    }
  }

  attachRuntimeController(controller: SessionRuntimeDefaultController | null): void {
    this.runtimeController = controller;
  }

  getRuntimeController(): SessionRuntimeDefaultController | null {
    return this.runtimeController;
  }

  attachCompressorForRuntime(): void {
    // Compression lifecycle and hooks are self-owned by hm.plugin.context-compression on activation.
  }

  getOrchestratorIfEnabled(): OrchestratorService | undefined {
    return this.getActiveOrchestrator() ?? undefined;
  }

  private async withSessionStartup<T>(sessionId: string, operation: () => Promise<T>): Promise<T> {
    if (this.startingSessions.has(sessionId)) throw new Error('此会话正在启动另一项操作');
    this.startingSessions.add(sessionId);
    try {
      return await operation();
    } finally {
      this.startingSessions.delete(sessionId);
    }
  }

  getNativeRegistry(sessionId?: string): AgyNativeRuntimeRegistry | undefined {
    if (this.explicitNativeRegistry) return this.explicitNativeRegistry;
    const resolved = resolveOptionalAgyRuntimeProvider(this.pluginManager, {
      sessionId,
      store: this.kernelDb,
      allowSingleCandidate: true,
    });
    if (!resolved) return undefined;
    return this.pluginManager.host.getServiceByInstance<AgyRuntimeInternalHandle>(
      resolved.instanceId,
      AGY_RUNTIME_INTERNAL_SERVICE,
    )?.nativeRegistry;
  }

  async getSessionTurnItemsAsync(
    sessionId: string,
    opts?: { afterSeq?: number; turnId?: string; blockTypes?: string[]; limit?: number },
  ): Promise<TurnBlockRecord[]> {
    await this.pluginManager.ensureBootstrapped();
    const found = await findSessionWithProvider(this.pluginManager, sessionId);
    if (!found) return [];
    const res = unwrapPeerServiceResult(
      await found.provider.service.listTurnItems({ sessionId, ...opts }),
    );
    return res.items.map(turnBlockDtoToModel);
  }

  async getSessionTurnItemSliceAsync(
    sessionId: string,
    itemId: string,
    opts: { textOffset: number; maxChars: number },
  ): Promise<{
    item: TurnBlockRecord;
    text: string;
    totalChars: number;
    textOffset: number;
    nextTextOffset: number | null;
    hasMore: boolean;
  } | null> {
    await this.pluginManager.ensureBootstrapped();
    const found = await findSessionWithProvider(this.pluginManager, sessionId);
    if (!found) return null;
    const sliceRes = unwrapPeerServiceResult(await found.provider.service.getTurnItem({ sessionId, itemId }));
    if (!sliceRes) return null;
    const item = turnBlockDtoToModel(sliceRes.item);
    let fullText = item.textBody;
    const toolCallId =
      typeof item.payload?.toolCallId === 'string'
        ? item.payload.toolCallId
        : item.itemId.startsWith('tool:')
          ? item.itemId.slice(5)
          : undefined;
    if (toolCallId) {
      const liveSnap = this.commandOutputHub.getSnapshot(sessionId, toolCallId);
      if (liveSnap && liveSnap.text.length > fullText.length) {
        fullText = liveSnap.text;
      }
    }
    const totalChars = fullText.length;
    const start = Math.min(Math.max(0, opts.textOffset), totalChars);
    const end = Math.min(start + Math.max(1, opts.maxChars), totalChars);
    const text = fullText.slice(start, end);
    const hasMore = end < totalChars;
    return {
      item: { ...item, textBody: text },
      text,
      totalChars,
      textOffset: start,
      nextTextOffset: hasMore ? end : null,
      hasMore,
    };
  }

  async getSessionRunsAsync(sessionId: string, limit = 100): Promise<SessionRunRecord[]> {
    await this.pluginManager.ensureBootstrapped();
    const found = await findSessionWithProvider(this.pluginManager, sessionId);
    if (!found) return [];
    const res = unwrapPeerServiceResult(
      await found.provider.service.listSessionRuns({ sessionId, limit }),
    );
    return res.runs.map(runDtoToModel);
  }

  // ── Session Checkpoints & Atomic Revert ──────────────────────────────

  async listSessionCheckpointsAsync(sessionId: string, limit = 100): Promise<SessionCheckpointRecord[]> {
    const session = await this.getSessionAsync(sessionId);
    const { provider } = resolveGitCheckpointProvider(this.pluginManager, {
      sessionId,
      workspaceId: session?.workspaceId,
    });
    return await provider.list(sessionId, limit);
  }

  async captureManualCheckpoint(sessionId: string): Promise<SessionCheckpointRecord> {
    const session = await this.getSessionAsync(sessionId);
    if (!session) throw new CheckpointError('E_SESSION_NOT_FOUND', `Session not found: ${sessionId}`);
    const { provider } = resolveGitCheckpointProvider(this.pluginManager, {
      sessionId,
      workspaceId: session.workspaceId,
    });
    const latest = (await provider.list(sessionId, 1))[0];
    const record = await provider.capture({
      sessionId,
      cwd: session.cwd,
      turnSeq: session.lastSeq,
      phase: 'manual',
      compareAgainstTreeSha: latest?.treeSha ?? null,
    });
    if (!record) {
      throw new CheckpointError('E_NOT_GIT_REPO', '当前工作区不是有效的 Git 仓库，无法捕获检查点');
    }
    await this.emitCanonicalAsync(sessionId, 'checkpoint.captured', {
      checkpoint: record,
      phase: record.phase,
    });
    return record;
  }

  async diffSessionCheckpoints(
    sessionId: string,
    opts: { fromCheckpointId?: string; toCheckpointId?: string; fromSeq?: number; toSeq?: number },
  ): Promise<CheckpointDiffResult> {
    const session = await this.getSessionAsync(sessionId);
    if (!session) throw new CheckpointError('E_SESSION_NOT_FOUND', `Session not found: ${sessionId}`);
    const { provider } = resolveGitCheckpointProvider(this.pluginManager, {
      sessionId,
      workspaceId: session.workspaceId,
    });
    return provider.diff({
      sessionId,
      cwd: session.cwd,
      ...opts,
    });
  }

  async revertSessionCheckpoint(
    sessionId: string,
    req: RevertCheckpointRequest,
  ): Promise<CheckpointRevertResult> {
    const session = await this.getSessionAsync(sessionId);
    if (!session) throw new CheckpointError('E_SESSION_NOT_FOUND', `Session not found: ${sessionId}`);
    if (session.status === 'running' || session.status === 'awaiting_approval') {
      throw new CheckpointError('E_SESSION_BUSY', '请先等待或中止当前运行中的轮次后再执行回滚');
    }

    const { provider } = resolveGitCheckpointProvider(this.pluginManager, {
      sessionId,
      workspaceId: session.workspaceId,
    });
    const adapter = this.registry.get(session.harnessId);
    const supportsNativeRollback = Boolean(adapter?.capabilitiesV2?.supportsNativeRollback);

    const allCheckpoints = await provider.list(sessionId, 500);
    const targetRecord = req.checkpointId ? await provider.get(req.checkpointId) : undefined;
    const targetSeq =
      req.targetTurnSeq ??
      targetRecord?.turnSeq ??
      0;
    const turnsSinceTarget = Math.max(
      1,
      allCheckpoints.filter((c) => c.phase === 'turn_pre' && c.turnSeq >= targetSeq).length,
    );

    const hooks: CheckpointRevertHooks = {
      supportsNativeRollback,
      turnsToRollback: turnsSinceTarget,
      performNativeRollback: async (numTurns: number) => {
        const runtimeProvider = resolveSessionRuntimeProvider(this.pluginManager, {
          sessionId,
          workspaceId: session.workspaceId,
        });
        if (runtimeProvider.instanceId !== SESSION_RUNTIME_DEFAULT_PLUGIN_ID || !this.runtimeController?.isActive()) {
          throw new CheckpointError(
            'E_NATIVE_ROLLBACK_FAILED',
            '当前会话未绑定默认运行时插件，无法执行原生对话回滚',
          );
        }
        const handle = this.runtimeController.getLiveHandle(sessionId, session.harnessId);
        if (!handle?.runNativeCommand) {
          throw new CheckpointError(
            'E_NATIVE_ROLLBACK_FAILED',
            `当前驱动 (${session.harnessId}) 未暴露原生回滚接口，已中止回滚且未修改任何工作区文件`,
          );
        }
        try {
          await handle.runNativeCommand('rollback', String(numTurns));
        } catch (err) {
          throw new CheckpointError(
            'E_NATIVE_ROLLBACK_FAILED',
            `原生对话回滚失败，已中止回滚且未修改任何工作区文件：${err instanceof Error ? err.message : String(err)}`,
          );
        }
      },
      resetNativeBinding: async () => {
        await this.disposeSessionHandles(sessionId);
        await this.dataClient.updateSession(sessionId, { nativeSessionId: null });
        const existingBinding = await this.dataClient.getHarnessBinding(sessionId, session.harnessId);
        await this.dataClient.upsertHarnessBinding({
          sessionId,
          harnessId: session.harnessId,
          harnessKind: session.harnessKind,
          nativeSessionId: null,
          lastModel: existingBinding?.lastModel ?? session.model,
          lastActualModel: existingBinding?.lastActualModel ?? session.actualModel ?? null,
          lastEffort: existingBinding?.lastEffort ?? session.reasoningEffort,
          syncedUpToSeq: targetSeq,
          driverUsed: null,
          updatedAt: Date.now(),
        });
      },
      onReverted: async (revertResult: CheckpointRevertResult, target: SessionCheckpointRecord) => {
        const ev = await this.emitCanonicalAsync(sessionId, 'checkpoint.reverted', {
          ...revertResult,
          checkpointId: target.checkpointId,
          gitRef: target.gitRef,
          treeSha: target.treeSha,
          harnessId: session.harnessId,
        });
        const modeLabel =
          revertResult.modeUsed === 'native_and_files'
            ? '原生对话与工作区文件已同步回滚'
            : revertResult.modeUsed === 'fork_new_branch'
              ? '工作区文件已还原，并已重置原生会话绑定以新分支续跑'
              : '仅还原了工作区文件（对话上下文保留原状，未伪造对话回滚）';
        await this.dataClient.upsertTurnItem({
          itemId: `${sessionId}:revert:${ev.seq}`,
          schemaVersion: 2,
          sessionId,
          turnId: `revert_${ev.seq}`,
          seq: ev.seq,
          instanceId: session.harnessId,
          driverId: session.harnessKind,
          blockType: 'system_notice',
          status: 'completed',
          title: '检查点回滚完成',
          textBody: `${modeLabel}（还原 ${revertResult.filesRestored} 个文件，清理 ${revertResult.untrackedRemoved} 个新增文件；已自动保存撤销点 ${revertResult.preRevertCheckpointId}）。`,
          payload: { ...revertResult },
          outputOmitted: false,
          omittedBytes: 0,
          createdAt: ev.createdAt,
          updatedAt: ev.createdAt,
        });
        const refreshed = await this.getSessionAsync(sessionId);
        if (refreshed) {
          this.pluginManager.host.get<TaskLedgerService>('ledger')?.syncSession(refreshed);
        }
      },
    };

    if (this.pluginManager.host.getServiceByInstance(provider.instanceId, 'checkpoints')) {
      return await provider.revert({
        sessionId,
        cwd: session.cwd,
        checkpointId: req.checkpointId,
        targetTurnSeq: req.targetTurnSeq,
        mode: req.mode,
        hooks,
      });
    }

    // External providers cannot invoke host-owned native hooks in the checkpoint
    // transaction. Never mutate the native conversation first and hope the file
    // restore or its protective snapshot succeeds afterwards.
    if (req.mode !== 'files_only') {
      throw new CheckpointError(
        'E_NATIVE_ROLLBACK_UNSUPPORTED',
        '此外部检查点提供方只支持“仅还原文件”；对话未修改。请切换至内置提供方再执行联合回滚。',
      );
    }
    const result = await provider.revert({
      sessionId,
      cwd: session.cwd,
      checkpointId: req.checkpointId,
      targetTurnSeq: req.targetTurnSeq,
      mode: req.mode,
      hooks: { supportsNativeRollback: false },
    });
    const fallbackTarget = targetRecord ?? (await provider.get(result.revertedToCheckpointId)) ?? {
      checkpointId: result.revertedToCheckpointId,
      sessionId,
      turnSeq: result.targetTurnSeq,
      phase: 'turn_pre' as const,
      gitRef: `refs/harnessmate/checkpoints/${sessionId}/${result.revertedToCheckpointId}`,
      treeSha: '',
      baseHeadSha: null,
      filesChanged: result.filesRestored,
      insertions: 0,
      deletions: 0,
      skippedLargeFiles: result.skippedLargeFiles ?? [],
      createdAt: Date.now(),
    };
    await hooks.onReverted?.(result, fallbackTarget);
    return result;
  }

  async gcSessionCheckpoints(
    sessionId: string,
    req: GcCheckpointsRequest,
  ): Promise<{ deletedCount: number; deletedRefs: string[] }> {
    const session = await this.getSessionAsync(sessionId);
    if (!session) throw new CheckpointError('E_SESSION_NOT_FOUND', `Session not found: ${sessionId}`);
    const { provider } = resolveGitCheckpointProvider(this.pluginManager, {
      sessionId,
      workspaceId: session.workspaceId,
    });
    return provider.gcCheckpoints({
      sessionId,
      cwd: session.cwd,
      keepLast: req.keepLast,
      olderThanDays: req.olderThanDays,
    });
  }

  getExplorerService(sessionId?: string): SessionExplorerService {
    const resolved = resolveSessionCollaborationProvider(this.pluginManager, {
      sessionId,
      allowSingleCandidate: true,
    });
    const svc =
      this.pluginManager.host.getServiceByInstance<SessionExplorerService>(resolved.instanceId, 'session-search') ??
      this.pluginManager.host.get<SessionExplorerService>('session-search');
    if (!svc) {
      throw new PluginApiError('E_PLUGIN_DISABLED', '会话分叉与协作插件当前未启用或不可用');
    }
    return svc;
  }

  getRequestBroker(sessionId?: string, requestId?: string) {
    return getRequestBroker(this.pluginManager, sessionId, requestId);
  }
  getApprovalCenter(): ApprovalCenterService {
    return this.getRequestBroker().rules;
  }

  getOrchestratorService(parentSessionId?: string): OrchestratorService {
    try {
      const resolved = resolveSessionOrchestrationProvider(this.pluginManager, {
        sessionId: parentSessionId,
        allowSingleCandidate: true,
      });
      const svc =
        this.pluginManager.host.getServiceByInstance<OrchestratorService>(resolved.instanceId, 'orchestrator') ??
        this.pluginManager.host.get<OrchestratorService>('orchestrator');
      if (svc) return svc;
    } catch (err) {
      if (err instanceof PluginApiError && err.code === 'E_PLUGIN_DISABLED') {
        throw new OrchestratorError('E_PLUGIN_DISABLED', err.message);
      }
      throw new OrchestratorError('E_PLUGIN_DISABLED', err instanceof Error ? err.message : String(err));
    }
    throw new OrchestratorError(
      'E_PLUGIN_DISABLED',
      'Multi-Harness Parallel Orchestrator 插件当前未启用，请先在插件管理中启用后再试。',
    );
  }

  private getActiveOrchestrator(): OrchestratorService | null {
    const resolved = resolveOptionalSessionOrchestrationProvider(this.pluginManager, {
      allowSingleCandidate: true,
    });
    if (!resolved) return null;
    return (
      this.pluginManager.host.getServiceByInstance<OrchestratorService>(resolved.instanceId, 'orchestrator') ??
      this.pluginManager.host.get<OrchestratorService>('orchestrator') ??
      null
    );
  }

  getContextCompressionService(sessionId?: string): ContextCompressionService {
    try {
      const resolved = resolveSessionCompressionProvider(this.pluginManager, {
        sessionId,
        allowSingleCandidate: true,
      });
      const svc =
        this.pluginManager.host.getServiceByInstance<ContextCompressionService>(resolved.instanceId, 'compressor') ??
        this.pluginManager.host.get<ContextCompressionService>('compressor');
      if (svc && svc.isEnabled()) {
        return svc;
      }
    } catch (err) {
      if (err instanceof PluginApiError && err.code === 'E_PLUGIN_DISABLED') {
        throw new ContextCompressionError('E_PLUGIN_DISABLED', err.message);
      }
      throw new ContextCompressionError('E_PLUGIN_DISABLED', err instanceof Error ? err.message : String(err));
    }
    throw new ContextCompressionError(
      'E_PLUGIN_DISABLED',
      '上下文压缩与符号索引插件当前未启用，请先在插件管理中启用。',
    );
  }

  searchSessions(opts: SessionExplorerQueryOptions): SessionSearchResponse {
    return this.getExplorerService().query(opts);
  }

  async rebuildSearchIndex(): Promise<{ indexedCount: number }> {
    return this.getExplorerService().rebuildBacklogIndex(20);
  }

  async discoverExternalSessions(opts?: { limit?: number; forceRefresh?: boolean }) {
    return this.getExplorerService().discoverExternal(opts);
  }

  async importExternalSession(req: ImportNativeSessionRequest) {
    return this.getExplorerService().importExternal(req);
  }

  async forkSession(sessionId: string, req: ForkSessionRequest): Promise<ForkSessionResult> {
    return this.getExplorerService(sessionId).forkSession(sessionId, req);
  }

  async forkSessionFromSummary(sessionId: string, req: SummaryForkSessionRequest): Promise<ForkSessionResult> {
    return this.getExplorerService(sessionId).forkSessionFromSummary(sessionId, req);
  }

  async mergeBackSession(childSessionId: string, req: MergeBackRequest): Promise<MergeBackResult> {
    return await this.getExplorerService(childSessionId).mergeBack(childSessionId, req);
  }

  getSideChat(sessionId: string): SideChatMessage[] {
    return this.getExplorerService(sessionId).getSideChat(sessionId);
  }

  clearSideChat(sessionId: string): void {
    this.getExplorerService(sessionId).clearSideChat(sessionId);
  }

  async sendSideChat(sessionId: string, req: SideChatRequest) {
    return this.getExplorerService(sessionId).sendSideChat(sessionId, req);
  }

  async promoteSideChatToFork(sessionId: string, req?: SideChatPromoteRequest): Promise<ForkSessionResult> {
    return this.getExplorerService(sessionId).promoteSideChatToFork(sessionId, req);
  }

  async exportSession(
    sessionId: string,
    format: 'markdown' | 'json_bundle',
    opts?: { redact?: boolean },
  ) {
    return await this.getExplorerService(sessionId).exportSession(sessionId, format, opts);
  }

  async importSessionBundle(req: ImportSessionBundleRequest): Promise<Session> {
    return this.getExplorerService().importSessionBundle(req);
  }

  private service<Service>(name: string): Service {
    const service = this.pluginManager.host.get<Service>(name);
    if (!service) throw new PluginApiError('E_SERVICE_UNAVAILABLE', `服务 ${name} 当前不可用`);
    return service;
  }

  private getLocalLedger(session: Session): TaskLedgerService | undefined {
    const selection = this.pluginManager.resolveServiceSelection('session.ledger.v1', {
      sessionId: session.id,
      allowSingleCandidate: true,
    });
    if (selection.status === 'ready') {
      return this.pluginManager.host.getServiceByInstance<TaskLedgerService>(selection.instanceId, 'ledger');
    }
  }

  // ── Workspaces ───────────────────────────────────────────────────────

  async addWorkspace(rootPath: string, name?: string, dataInstanceId?: string): Promise<Workspace> {
    await this.pluginManager.ensureBootstrapped();
    const resolved = path.resolve(rootPath);
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
      throw new Error(`Workspace directory does not exist: ${resolved}`);
    }

    const provider = resolveSessionDataProvider(
      this.pluginManager,
      dataInstanceId ? { explicitInstanceId: dataInstanceId } : undefined,
    );
    const existingRes = unwrapPeerServiceResult(await provider.service.getWorkspaceByPath({ rootPath: resolved }));
    if (existingRes.workspace) {
      const existing = existingRes.workspace;
      recordResourceOwner(this.kernelDb, 'workspace', existing.id, provider.instanceId, existing.id);
      if (dataInstanceId) {
        await this.pluginManager.setWorkspaceBinding(existing.id, PEER_CONTRACTS.sessionData, provider.instanceId).catch(() => {});
      }
      const gitProvider = resolveOptionalGitWorkspaceProvider(this.pluginManager, { workspaceId: existing.id });
      const git = await gitProvider?.inspect(resolved, existing.id).catch(() => undefined);
      if (git) {
        const updatedRes = unwrapPeerServiceResult(
          await provider.service.updateWorkspaceGit({
            workspaceId: existing.id,
            isGitRepo: git.isGitRepo,
            gitBranch: git.branch,
          }),
        );
        if (updatedRes.workspace) return workspaceDtoToModel(updatedRes.workspace);
      }
      return workspaceDtoToModel(existing);
    }

    const gitProvider = resolveOptionalGitWorkspaceProvider(this.pluginManager);
    const git = (await gitProvider?.inspect(resolved).catch(() => undefined)) ?? { isGitRepo: false, branch: null };
    const createdRes = unwrapPeerServiceResult(
      await provider.service.createWorkspace({
        id: `ws_${crypto.randomBytes(6).toString('hex')}`,
        name: name?.trim() || path.basename(resolved) || resolved,
        rootPath: resolved,
        isGitRepo: git.isGitRepo,
        gitBranch: git.branch,
        createdAt: Date.now(),
      }),
    );
    recordResourceOwner(
      this.kernelDb,
      'workspace',
      createdRes.workspace.id,
      provider.instanceId,
      createdRes.workspace.id,
    );
    if (dataInstanceId) {
      await this.pluginManager.setWorkspaceBinding(
        createdRes.workspace.id,
        PEER_CONTRACTS.sessionData,
        provider.instanceId,
      ).catch(() => {});
    }
    return workspaceDtoToModel(createdRes.workspace);
  }

  async listWorkspacesAsync(): Promise<Workspace[]> {
    await this.pluginManager.ensureBootstrapped();
    const providers = listActiveSessionDataProviders(this.pluginManager);
    if (providers.length === 0) {
      throw new PluginApiError('E_SERVICE_UNAVAILABLE', '当前没有可用的会话数据插件实例');
    }
    const seen = new Map<string, Workspace>();
    for (const provider of providers) {
      const res = await provider.service.listWorkspaces();
      if (!res.ok) continue;
      for (const ws of res.value.workspaces) {
        if (!seen.has(ws.id)) seen.set(ws.id, workspaceDtoToModel(ws));
      }
    }
    return [...seen.values()].sort((a, b) => b.createdAt - a.createdAt);
  }

  async getWorkspaceAsync(id: string): Promise<Workspace | null> {
    await this.pluginManager.ensureBootstrapped();
    const found = await findWorkspaceWithProvider(this.pluginManager, id);
    return found ? workspaceDtoToModel(found.workspace) : null;
  }

  private currentLocalProjectDirectory(input: string): string {
    if (!path.isAbsolute(input) || /[\x00-\x1f\x7f]/.test(input) || /^[\\/]{2}/.test(input)) {
      throw new PluginApiError('E_INVALID_INPUT', '请选择已有的本地绝对目录，不支持网络共享路径。');
    }
    const requested = path.resolve(input);
    let real: string;
    try {
      real = fs.realpathSync.native(requested);
      if (!fs.statSync(real).isDirectory()) throw Error('not a directory');
    } catch {
      throw new PluginApiError('E_INVALID_INPUT', '目录不存在或不能访问。');
    }
    if (path.relative(requested, real)) {
      throw new PluginApiError('E_INVALID_INPUT', '不支持通过符号链接或目录联接重指向，请填写实际目录。');
    }
    const profile = path.dirname(this.kernelDb.dbPath);
    const profileReal = fs.existsSync(profile) ? fs.realpathSync.native(profile) : path.resolve(profile);
    if (!path.relative(path.parse(real).root, real) || projectPathsOverlap(real, profileReal)) {
      throw new PluginApiError('E_INVALID_INPUT', '不能将项目重指向磁盘根目录或应用数据目录。');
    }
    return real;
  }

  private async requireWorkspaceRootEditable(id: string, workspace: SessionWorkspaceDto) {
    const providers = listActiveSessionDataProviders(this.pluginManager);
    if (providers.length !== 1) {
      throw new PluginApiError('E_CONFLICT', '多个会话数据源共存时不能安全重指向项目。');
    }
    const res = unwrapPeerServiceResult(await providers[0]!.service.listSessions({workspaceId:id,includeArchived:true}));
    const requireNoBindings = () => {
      if (this.kernelDb.listCapabilityBindings('workspace', id).length) {
        throw new PluginApiError('E_CONFLICT', '项目已有独立服务绑定，不能更改目录。');
      }
      if (this.terminalWorkspace?.listTerminals(id).length) {
        throw new PluginApiError('E_CONFLICT', '项目仍有打开的终端，不能更改目录。');
      }
    };
    if (res.sessions.length) {
      throw new PluginApiError('E_CONFLICT', '项目已有会话（包括归档和镜像），不能更改目录。');
    }
    requireNoBindings();
    const cwd = this.currentLocalProjectDirectory(workspace.rootPath);
    const git = resolveOptionalGitWorkspaceProvider(this.pluginManager, { workspaceId:id });
    if (!git) throw new PluginApiError('E_CONFLICT', '无法核对 Git 工作树，暂不能更改目录。');
    await this.inspectMovableWorkspaceDirectory(git, cwd, workspace.isGitRepo);
    requireNoBindings();
    return {git,requireNoBindings};
  }

  private async inspectMovableWorkspaceDirectory(
    git: NonNullable<ReturnType<typeof resolveOptionalGitWorkspaceProvider>>,root: string,wasGit=false,
  ) {
    try {
      const gitStatus = await git.inspect(root);
      if (gitStatus.isGitRepo || wasGit) {
        const worktrees = await git.listWorktrees(root);
        const only = worktrees[0];
        if (!gitStatus.isGitRepo || worktrees.length !== 1 || !only?.isMain || only.isBare || path.relative(root,only.path)) {
          throw new PluginApiError('E_CONFLICT', '目录存在外部工作树、不是仓库根目录，或无法确认 Git 工作树。');
        }
      }
      return gitStatus;
    } catch (error) {
      if (error instanceof PluginApiError) throw error;
      throw new PluginApiError('E_CONFLICT', '无法安全核对目录的 Git 工作树。');
    }
  }

  async getWorkspaceSettings(id: string) {
    await this.pluginManager.ensureBootstrapped();
    const found = await findWorkspaceWithProvider(this.pluginManager,id);
    if (!found) return null;
    const workspace = workspaceDtoToModel(found.workspace);
    if (!found.provider.service.updateWorkspaceSettings) return {workspace,canRename:false,canChangeRoot:false,rootChangeReason:'当前数据插件只支持查看。'};
    try {
      await this.requireWorkspaceRootEditable(id,found.workspace);
      return {workspace,canRename:true,canChangeRoot:true};
    } catch (error) {
      return {workspace,canRename:true,canChangeRoot:false,rootChangeReason:error instanceof Error?error.message:'不能安全更改目录。'};
    }
  }

  async updateWorkspaceSettings(id: string, input: UpdateWorkspaceSettingsRequest): Promise<Workspace|null> {
    await this.pluginManager.ensureBootstrapped();
    const found = await findWorkspaceWithProvider(this.pluginManager,id);
    if (!found) return null;
    const {provider,workspace} = found;
    if (!provider.service.updateWorkspaceSettings) throw new PluginApiError('E_SERVICE_UNAVAILABLE', '当前数据插件不支持项目设置保存。');
    if (input.expectedRootPath !== workspace.rootPath) throw new PluginApiError('E_CONFLICT', '项目目录已更改，请重新打开项目设置。');
    let root: {path:string;isGitRepo:boolean;gitBranch:string|null}|undefined;
    if (input.rootPath !== undefined && input.rootPath !== workspace.rootPath) {
      const target = this.currentLocalProjectDirectory(input.rootPath);
      if (path.relative(workspace.rootPath,target)) {
        const {git,requireNoBindings} = await this.requireWorkspaceRootEditable(id,workspace);
        const all = unwrapPeerServiceResult(await provider.service.listWorkspaces());
        if (all.workspaces.some((other)=>other.id!==id && projectPathsOverlap(other.rootPath,target))) {
          throw new PluginApiError('E_CONFLICT', '目标目录与另一项目的目录重叠。');
        }
        const gitStatus = await this.inspectMovableWorkspaceDirectory(git,target);
        if (this.currentLocalProjectDirectory(input.rootPath)!==target) throw new PluginApiError('E_CONFLICT', '目标目录已经改变，请重试。');
        requireNoBindings();
        root = {path:target,isGitRepo:gitStatus.isGitRepo,gitBranch:gitStatus.branch};
      }
    }
    const result = unwrapPeerServiceResult(await provider.service.updateWorkspaceSettings({workspaceId:id,expectedRootPath:input.expectedRootPath,name:input.name,root}));
    return result.workspace?workspaceDtoToModel(result.workspace):null;
  }

  async deleteWorkspace(id: string): Promise<boolean> {
    await this.pluginManager.ensureBootstrapped();
    const found = await findWorkspaceWithProvider(this.pluginManager, id);
    if (!found) return false;
    const { provider, workspace: ws } = found;
    await this.terminalWorkspace?.closeWorkspaceTerminals(id);
    await releaseTerminalsUsingPath(this.pluginManager, ws.rootPath, id).catch(() => {});
    const sessRes = unwrapPeerServiceResult(
      await provider.service.listSessions({ workspaceId: id, includeArchived: true }),
    );
    for (const s of sessRes.sessions) {
      if (s.cwd) {
        await releaseTerminalsUsingPath(this.pluginManager, s.cwd, id).catch(() => {});
      }
      await this.disposeSessionHandles(s.id);
      removeResourceOwner(this.kernelDb, 'session', s.id);
    }
    const deletedRes = unwrapPeerServiceResult(await provider.service.deleteWorkspace({ workspaceId: id }));
    if (deletedRes.deleted) {
      removeResourceOwner(this.kernelDb, 'workspace', id);
    }
    return deletedRes.deleted;
  }

  async recordTerminalEventAsync(
    sessionId: string,
    type: 'terminal.opened' | 'terminal.exited' | 'terminal.context_attached',
    payload: Record<string, unknown>,
  ): Promise<void> {
    const session = await this.getSessionAsync(sessionId).catch(() => null);
    if (!session) return;
    await this.emitCanonicalAsync(sessionId, type, payload, null);
  }

  // ── Sessions ─────────────────────────────────────────────────────────

  private withDriverProvider(session: Session): Session {
    const providerInstanceId =
      getRecordedDriverOwner(this.kernelDb, session.id)
      ?? session.driverProviderInstanceId
      ?? this.registry.getEntry(session.harnessId)?.providerInstanceId;
    return providerInstanceId ? { ...session, driverProviderInstanceId: providerInstanceId } : session;
  }

  async listSessionsAsync(filter?: {
    workspaceId?: string;
    harnessId?: string;
    includeArchived?: boolean;
  }): Promise<Session[]> {
    await this.pluginManager.ensureBootstrapped();
    if (filter?.workspaceId) {
      const wsFound = await findWorkspaceWithProvider(this.pluginManager, filter.workspaceId);
      if (!wsFound) return [];
      const res = unwrapPeerServiceResult(await wsFound.provider.service.listSessions(filter));
      return res.sessions.map((s) => this.withDriverProvider(sessionDtoToModel(s)));
    }
    const providers = listActiveSessionDataProviders(this.pluginManager);
    if (providers.length === 0) {
      throw new PluginApiError('E_SERVICE_UNAVAILABLE', '当前没有可用的会话数据插件实例');
    }
    const seen = new Map<string, Session>();
    for (const provider of providers) {
      const res = await provider.service.listSessions(filter ?? {});
      if (!res.ok) continue;
      for (const s of res.value.sessions) {
        if (!seen.has(s.id)) seen.set(s.id, this.withDriverProvider(sessionDtoToModel(s)));
      }
    }
    return [...seen.values()].sort((a, b) => b.updatedAt - a.updatedAt);
  }

  async getSessionAsync(id: string): Promise<Session | null> {
    await this.pluginManager.ensureBootstrapped();
    const found = await findSessionWithProvider(this.pluginManager, id);
    return found ? this.withDriverProvider(sessionDtoToModel(found.session)) : null;
  }

  async getSessionEventsAsync(sessionId: string, afterSeq = 0): Promise<CanonicalEvent[]> {
    const page = await this.getSessionEventsPageAsync(sessionId, afterSeq);
    return page.events;
  }

  async getSessionEventsPageAsync(
    sessionId: string,
    afterSeq = 0,
    options?: { beforeSeq?: number; tail?: boolean; limit?: number },
  ): Promise<{
    events: CanonicalEvent[];
    lastSeq: number;
    hasMore: boolean;
    earliestSeq: number | null;
    hasEarlier: boolean;
    stream: SessionDataStreamIdentity | null;
  }> {
    await this.pluginManager.ensureBootstrapped();
    const found = await findSessionWithProvider(this.pluginManager, sessionId);
    if (!found) {
      return { events: [], lastSeq: 0, hasMore: false, earliestSeq: null, hasEarlier: false, stream: null };
    }
    const res = unwrapPeerServiceResult(
      await found.provider.service.listEvents({
        sessionId,
        afterSeq,
        ...(options?.beforeSeq !== undefined ? { beforeSeq: options.beforeSeq } : {}),
        ...(options?.tail ? { tail: true } : {}),
        ...(options?.limit !== undefined ? { limit: options.limit } : {}),
      }),
    );
    return {
      events: res.events.map(eventDtoToModel),
      lastSeq: res.lastSeq,
      hasMore: res.hasMore,
      earliestSeq: res.earliestSeq ?? (res.events.length > 0 ? res.events[0]!.seq : null),
      hasEarlier: res.hasEarlier ?? afterSeq > 0,
      stream: res.stream,
    };
  }

  listPendingApprovals(sessionId?: string): ApprovalRequest[] {
    return activeRequestBrokers(this.pluginManager)
      .flatMap((broker) => broker.list(sessionId))
      .map((f) => f.approval as unknown as ApprovalRequest);
  }

  async createSession(
    req: CreateSessionRequest,
    beforePersist?: (session: Readonly<Session>) => void,
  ): Promise<Session> {
    await this.pluginManager.ensureBootstrapped();
    const wsFound = await findWorkspaceWithProvider(this.pluginManager, req.workspaceId);
    if (!wsFound) {
      throw new Error(`Workspace not found: ${req.workspaceId}`);
    }
    const session = await this.buildSessionFromWorkspace(req, workspaceDtoToModel(wsFound.workspace));
    const driverProviderInstanceId = session.driverProviderInstanceId;
    // A paired create can persist an opaque receipt before the first durable
    // side effect. The session ID always originates here, not on the phone.
    beforePersist?.(session);
    const createdRes = unwrapPeerServiceResult(
      await wsFound.provider.service.createSession({
        expectedWorkspaceRootPath: wsFound.workspace.rootPath,
        session: {
          id: session.id,
          workspaceId: session.workspaceId,
          harnessId: session.harnessId,
          harnessKind: session.harnessKind,
          nativeSessionId: session.nativeSessionId,
          parentSessionId: session.parentSessionId ?? null,
          forkedFromTurnSeq: session.forkedFromTurnSeq ?? null,
          forkMode:
            session.forkMode === 'native'
              ? 'clean_fork'
              : session.forkMode === 'portable'
                ? 'with_context'
                : null,
          importMode: session.importMode ?? null,
          importSource: session.importSource ?? null,
          participatingHarnesses: session.participatingHarnesses,
          contextSyncMode: session.contextSyncMode,
          cwd: session.cwd,
          worktreeBranch: session.worktreeBranch ?? null,
          title: session.title,
          status: session.status,
          model: session.model,
          actualModel: session.actualModel ?? null,
          modelReroutedReason: session.modelReroutedReason ?? null,
          reasoningEffort: session.reasoningEffort ?? null,
          permissionMode: session.permissionMode,
          createdAt: session.createdAt,
          updatedAt: session.updatedAt,
        },
      }),
    );
    const created = {
      ...sessionDtoToModel(createdRes.session),
      ...(driverProviderInstanceId ? { driverProviderInstanceId } : {}),
    };
    recordResourceOwner(this.kernelDb, 'session', created.id, wsFound.provider.instanceId, created.workspaceId);
    if (driverProviderInstanceId) {
      recordDriverOwner(this.kernelDb, created.id, driverProviderInstanceId, created.workspaceId);
      if (created.nativeSessionId) {
        recordNativeBindingOwner(this.kernelDb, created.id, created.harnessId, driverProviderInstanceId, created.workspaceId);
      }
    }

    const statusEvRes = unwrapPeerServiceResult(
      await wsFound.provider.service.appendEvent({
        sessionId: created.id,
        type: 'session.status',
        turnId: null,
        payload: { status: 'idle' },
      }),
    );
    const statusEv = eventDtoToModel(statusEvRes.event);
    this.eventBus.publishEvent(statusEv);
    this.pluginManager?.notifyEvent(statusEv, created.workspaceId);

    await this.pluginManager.dispatchLifecycleEvent(sessionPluginEvent('session.created', created), created.workspaceId);

    const latestRes = unwrapPeerServiceResult(await wsFound.provider.service.getSession({ sessionId: created.id }));
    const model = latestRes.session ? sessionDtoToModel(latestRes.session) : created;
    return this.withDriverProvider({
      ...model,
      ...(driverProviderInstanceId ? { driverProviderInstanceId } : {}),
    });
  }

  private async buildSessionFromWorkspace(req: CreateSessionRequest, ws: Workspace): Promise<Session> {
    let resolvedHarnessId = req.harnessId?.trim();
    let adapter: HarnessAdapter | undefined;
    let driverProviderInstanceId: string | undefined;

    if (resolvedHarnessId || req.driverProviderInstanceId) {
      const targetKey = resolvedHarnessId || 'codex';
      const resolved = resolveDriverForScope(this.pluginManager, this.registry, {
        harnessId: targetKey,
        driverProviderInstanceId: req.driverProviderInstanceId,
        workspaceId: ws.id,
        store: this.kernelDb,
      });
      adapter = resolved.adapter;
      driverProviderInstanceId = resolved.providerInstanceId;
      resolvedHarnessId = resolved.harnessId || resolvedHarnessId;
    } else {
      const adapters = this.registry.listAdapters();
      adapter = adapters[0];
      if (adapter) {
        resolvedHarnessId = adapter.id;
        driverProviderInstanceId = adapter.providerInstanceId;
      }
    }
    if (!adapter || !resolvedHarnessId) {
      throw new Error(`Harness not registered: ${req.harnessId ?? '(none available)'}`);
    }

    let cwd = ws.rootPath;
    let worktreeBranch: string | null = null;
    if (req.createWorktree && ws.isGitRepo) {
      const branch = req.worktreeBranch?.trim() || `hm/task-${Date.now().toString(36)}`;
      const wt = await resolveGitWorkspaceProvider(this.pluginManager, {
        workspaceId: ws.id,
      }).provider.createWorktree(ws.rootPath, branch);
      cwd = wt.worktreePath;
      worktreeBranch = wt.branch;
    }

    const now = Date.now();
    return {
      id: `sess_${crypto.randomBytes(6).toString('hex')}`,
      workspaceId: ws.id,
      harnessId: resolvedHarnessId,
      harnessKind: adapter.kind,
      ...(driverProviderInstanceId ? { driverProviderInstanceId } : {}),
      nativeSessionId: req.nativeSessionId ?? null,
      participatingHarnesses: [resolvedHarnessId],
      contextSyncMode: req.contextSyncMode ?? 'auto',
      cwd,
      worktreeBranch,
      title: req.title?.trim() || `任务 · ${ws.name}`,
      status: 'idle',
      model: req.model ?? null,
      actualModel: null,
      modelReroutedReason: null,
      reasoningEffort: req.reasoningEffort ?? null,
      permissionMode: req.permissionMode,
      lastSeq: 0,
      usage: null,
      pendingApprovalCount: 0,
      createdAt: now,
      updatedAt: now,
    };
  }

  async updateSession(id: string, req: UpdateSessionRequest, configAlreadyApplied = false): Promise<Session> {
    await this.pluginManager.ensureBootstrapped();
    const found = await findSessionWithProvider(this.pluginManager, id);
    if (!found) throw new Error(`Session not found: ${id}`);
    const { provider, session: currentDto } = found;
    const current = sessionDtoToModel(currentDto);
    if (isReadOnlySubagent(this.kernelDb, id) && req.permissionMode !== undefined && req.permissionMode !== 'plan') {
      throw new PluginApiError('E_PERMISSION_DENIED', '只读委派的沙箱不能切换为可写');
    }

    const modelChanged = req.model !== undefined && req.model !== current.model;
    const configChanged =
      modelChanged ||
      (req.reasoningEffort !== undefined && req.reasoningEffort !== current.reasoningEffort) ||
      (req.permissionMode !== undefined && req.permissionMode !== current.permissionMode);
    const patch = {
      title: req.title,
      model: req.model,
      reasoningEffort: req.reasoningEffort,
      permissionMode: req.permissionMode,
      contextSyncMode: req.contextSyncMode,
      ...(modelChanged ? { actualModel: null, modelReroutedReason: null } : {}),
      status: req.archived === true ? 'archived' : req.archived === false ? 'idle' : undefined,
    } as const;
    // Persist the invalidation with the model change, including A → B → A while
    // the desktop is closed, so history hydration cannot revive the old meter.
    const modelUpdate = modelChanged
      ? unwrapPeerServiceResult(await provider.service.commitBatch({
          sessionId: id,
          sessionPatch: patch,
          events: [clearContextSnapshot(current.harnessId, current.usage)],
        }))
      : null;
    const updatedRes = modelUpdate ?? unwrapPeerServiceResult(await provider.service.updateSession({ sessionId: id, patch }));
    if (!updatedRes.session) throw new Error(`Failed to update session: ${id}`);
    const updated = sessionDtoToModel(updatedRes.session);
    if (modelUpdate) {
      for (const dto of modelUpdate.committedEvents) {
        const event = eventDtoToModel(dto);
        this.eventBus.publishEvent(event);
        this.pluginManager.notifyEvent(event, updated.workspaceId);
      }
    }

    // Mirror model/effort preference into active harness binding
    const prevBinding = unwrapPeerServiceResult(
      await provider.service.getHarnessBinding({ sessionId: id, harnessId: updated.harnessId }),
    ).binding;
    unwrapPeerServiceResult(
      await provider.service.upsertHarnessBinding({
        binding: {
          sessionId: id,
          harnessId: updated.harnessId,
          harnessKind: updated.harnessKind,
          nativeSessionId: updated.nativeSessionId,
          lastModel: updated.model,
          lastActualModel: updated.actualModel ?? null,
          lastEffort: updated.reasoningEffort,
          syncedUpToSeq: prevBinding?.syncedUpToSeq ?? 0,
          driverUsed: null,
          updatedAt: Date.now(),
        },
      }),
    );

    if (req.archived !== undefined) {
      if (req.archived === true) {
        await this.getActiveOrchestrator()?.cascadeStopChildren(id, 'Parent session archived');
      }
      await this.disposeSessionHandles(id);
    } else if (configChanged) {
      const runtimeRes = this.pluginManager.resolveServiceSelection(PEER_CONTRACTS.sessionRuntime, {
        sessionId: id,
        workspaceId: updated.workspaceId,
        allowSingleCandidate: true,
      });
      if (runtimeRes.status === 'ready' && runtimeRes.instanceId) {
        const runtimeSvc = this.pluginManager.host.getServiceByInstance<
          import('@harnessmate/plugin-api').SessionRuntimeServiceV1
        >(runtimeRes.instanceId, PEER_CONTRACTS.sessionRuntime);
        if (runtimeSvc) {
          unwrapPeerServiceResult(
            await runtimeSvc.applyConfig({
              sessionId: id,
              configAlreadyApplied,
              patch: {
                model: updated.model,
                reasoningEffort: updated.reasoningEffort,
                permissionMode: updated.permissionMode,
              },
            }),
          );
        }
      }
    }

    this.eventBus.publishAttention({
      kind: 'session_updated',
      sessionId: updated.id,
      sessionTitle: updated.title,
      harnessId: updated.harnessId,
      summary: 'Session updated',
      timestamp: Date.now(),
    });
    const refreshed = unwrapPeerServiceResult(await provider.service.getSession({ sessionId: id })).session;
    return refreshed ? sessionDtoToModel(refreshed) : updated;
  }

  async deleteSession(id: string): Promise<boolean> {
    await this.pluginManager.ensureBootstrapped();
    const found = await findSessionWithProvider(this.pluginManager, id);
    if (!found) return false;
    const session = sessionDtoToModel(found.session);
    await this.getActiveOrchestrator()?.cascadeStopChildren(id, 'Parent session deleted');
    await this.pluginManager.dispatchLifecycleEvent(sessionPluginEvent('session.closing', session), session.workspaceId);
    await this.disposeSessionHandles(id);
    const deletedRes = unwrapPeerServiceResult(await found.provider.service.deleteSession({ sessionId: id }));
    if (deletedRes.deleted) {
      removeResourceOwner(this.kernelDb, 'session', id);
      this.kernelDb.deleteResourceOwner('session', id, ORCHESTRATOR_READ_ONLY_CONTRACT);
      this.getActiveOrchestrator()?.onSessionDeleted(id);
    }
    return deletedRes.deleted;
  }

  // ── Seamless In-Session Harness Switching & Context Bridge ───────────

  async getContextPreview(
    sessionId: string,
    targetHarnessId?: string,
    syncMode?: ContextSyncMode,
  ): Promise<ContextPreview> {
    const session = await this.getSessionAsync(sessionId);
    if (!session) throw new Error(`Session not found: ${sessionId}`);

    const targetId = targetHarnessId || session.harnessId;
    const handoff = resolveSessionHandoffProvider(this.pluginManager, {
      sessionId,
      workspaceId: session.workspaceId,
    });
    const res = unwrapPeerServiceResult(
      await handoff.service.preview({
        sessionId,
        targetHarnessId: targetId,
        syncMode,
      }),
    );
    return res.preview as unknown as ContextPreview;
  }

  private async getContextPreviewOptional(
    session: Session,
    targetHarnessId: string,
    targetHarnessKind: HarnessKind,
    syncMode: ContextSyncMode,
    isWarmBinding: boolean,
    discardStaleBinding = false,
  ): Promise<ContextPreview> {
    const handoff = resolveOptionalSessionHandoffProvider(this.pluginManager, {
      sessionId: session.id,
      workspaceId: session.workspaceId,
    });
    if (!handoff) {
      return {
        sessionId: session.id,
        targetHarnessId,
        targetHarnessKind,
        currentLastSeq: session.lastSeq,
        syncedUpToSeq: 0,
        unsyncedTurnCount: 0,
        estimatedTokens: 0,
        budgetTokens: 12_000,
        driverPlanned: 'native_warm',
        isWarmBinding,
        syncNeeded: false,
        compiledMarkdown: '(交接插件已停用)',
        ledgerMarkdown: '',
        deltaTurnSummary: [],
      };
    }
    if (discardStaleBinding) {
      const { packet } = unwrapPeerServiceResult(await handoff.service.compile({
        sessionId: session.id, targetHarnessId, targetHarnessKind, binding: null, syncMode,
      }));
      return packet.preview as unknown as ContextPreview;
    }
    const res = unwrapPeerServiceResult(
      await handoff.service.preview({ sessionId: session.id, targetHarnessId, syncMode }),
    );
    return res.preview as unknown as ContextPreview;
  }

  async switchHarness(
    sessionId: string,
    req: SwitchHarnessRequest,
  ): Promise<{ session: Session; contextPreview: ContextPreview }> {
    return this.withSessionStartup(sessionId, () => {
      const change = () => this.switchHarnessInternal(sessionId, req);
      const controller = this.runtimeController;
      return controller?.isActive() && controller.withSessionOperation
        ? controller.withSessionOperation(sessionId, change)
        : change();
    });
  }

  private async switchHarnessInternal(
    sessionId: string,
    req: SwitchHarnessRequest,
  ): Promise<{ session: Session; contextPreview: ContextPreview }> {
    const found = await findSessionWithProvider(this.pluginManager, sessionId);
    if (!found) throw new Error(`Session not found: ${sessionId}`);
    const current = this.withDriverProvider(sessionDtoToModel(found.session));
    if (current.status === 'running' || current.status === 'awaiting_approval') {
      throw new Error('Cannot switch harness while a turn is active or awaiting approval.');
    }

    const targetResolved = resolveDriverForScope(this.pluginManager, this.registry, {
      harnessId: req.targetHarnessId,
      currentHarnessId: current.harnessId,
      driverProviderInstanceId: req.driverProviderInstanceId,
      sessionId,
      workspaceId: current.workspaceId,
      store: this.kernelDb,
    });
    const targetAdapter = targetResolved.adapter;
    const targetHarnessId = targetResolved.harnessId || req.targetHarnessId;
    const targetProvider = targetResolved.providerInstanceId;
    if (isReadOnlySubagent(this.kernelDb, sessionId) && targetAdapter.supportsStrictReadOnly !== true) {
      throw new PluginApiError('E_PERMISSION_DENIED', '该驱动无法提供这个委派所需的只读沙箱');
    }
    const sameDriver = current.harnessId === targetHarnessId && current.driverProviderInstanceId === targetProvider;
    const changingProviderForSameId = current.harnessId === targetHarnessId && !sameDriver;
    const bindingTrusted = !changingProviderForSameId &&
      canUseNativeBinding(this.kernelDb, this.registry, sessionId, targetHarnessId, targetProvider, current.harnessId);
    const storedBinding = unwrapPeerServiceResult(
      await found.provider.service.getHarnessBinding({ sessionId, harnessId: targetHarnessId }),
    ).binding;
    const existingBinding = bindingTrusted ? storedBinding : null;
    const resolvedModel =
      req.targetModel !== undefined
        ? req.targetModel
        : existingBinding?.lastModel ?? null;
    const resolvedEffort =
      req.reasoningEffort !== undefined
        ? req.reasoningEffort
        : (existingBinding?.lastEffort as ReasoningEffort | null) ?? null;
    const resolvedSyncMode = req.syncMode ?? current.contextSyncMode ?? 'auto';

    // If same harness and only updating model/effort/syncMode
    if (sameDriver && bindingTrusted && current.status !== 'error') {
      const updatedSame = await this.updateSession(sessionId, {
        model: resolvedModel,
        reasoningEffort: resolvedEffort,
        contextSyncMode: resolvedSyncMode,
      });
      const preview = await this.getContextPreviewOptional(
        updatedSame,
        targetHarnessId,
        targetAdapter.kind,
        resolvedSyncMode,
        Boolean(existingBinding?.nativeSessionId),
      );
      return { session: this.withDriverProvider(updatedSame), contextPreview: preview };
    }

    const fromHarnessId = current.harnessId;
    const fromHarnessKind = current.harnessKind;

    const previewBefore = await this.getContextPreviewOptional(
      current,
      targetHarnessId,
      targetAdapter.kind,
      resolvedSyncMode,
      Boolean(existingBinding?.nativeSessionId),
      !bindingTrusted,
    );

    const participating = Array.from(
      new Set([...(current.participatingHarnesses ?? []), fromHarnessId, targetHarnessId]),
    );

    if (!bindingTrusted) {
      const runtime = this.pluginManager.resolveServiceSelection(PEER_CONTRACTS.sessionRuntime, {
        sessionId,
        workspaceId: current.workspaceId,
        allowSingleCandidate: true,
      });
      if (runtime.status === 'ready' && runtime.instanceId === SESSION_RUNTIME_DEFAULT_PLUGIN_ID &&
          this.runtimeController?.isActive()) {
        // A stale target binding must never carry its handle across provider
        // changes, but unrelated providers' valid handles remain warm.
        await this.runtimeController.disposeLiveHandle(sessionId, targetHarnessId);
      } else {
        // External runtimes expose session-wide close only; preserve their fence.
        await this.disposeSessionHandles(sessionId);
      }
    }
    // Switch the visible harness and its persisted binding together. A failed
    // data mutation must not change which provider owns the session.
    const updatedRes = unwrapPeerServiceResult(
      await found.provider.service.commitBatch({
        sessionId,
        sessionPatch: {
          harnessId: targetHarnessId,
          harnessKind: targetAdapter.kind,
          nativeSessionId: existingBinding?.nativeSessionId ?? null,
          participatingHarnesses: participating,
          contextSyncMode: resolvedSyncMode,
          model: resolvedModel,
          actualModel: existingBinding?.lastActualModel ?? null,
          modelReroutedReason: null,
          reasoningEffort: resolvedEffort,
          status: current.status === 'error' ? 'idle' : current.status,
        },
        bindingUpsert: {
          sessionId,
          harnessId: targetHarnessId,
          harnessKind: targetAdapter.kind,
          nativeSessionId: existingBinding?.nativeSessionId ?? null,
          lastModel: resolvedModel,
          lastActualModel: existingBinding?.lastActualModel ?? null,
          lastEffort: resolvedEffort,
          syncedUpToSeq: existingBinding?.syncedUpToSeq ?? 0,
          driverUsed: existingBinding?.driverUsed ?? null,
          updatedAt: Date.now(),
        },
      }),
    );
    if (!updatedRes.session) throw new Error(`Failed to switch harness for session: ${sessionId}`);
    const updated = sessionDtoToModel(updatedRes.session);
    if (targetProvider) {
      recordDriverOwner(this.kernelDb, sessionId, targetProvider, current.workspaceId);
      if (existingBinding?.nativeSessionId) {
        recordNativeBindingOwner(this.kernelDb, sessionId, targetHarnessId, targetProvider, current.workspaceId);
      }
    } else if (current.driverProviderInstanceId) {
      this.kernelDb.deleteResourceOwner('session', sessionId, PEER_CONTRACTS.harnessDriver);
    }

    let gitAnchor: string | null = null;
    try {
      const gitProvider = resolveOptionalGitWorkspaceProvider(this.pluginManager, {
        workspaceId: updated.workspaceId,
        sessionId: updated.id,
      });
      const git = await gitProvider?.status(updated.cwd, {
        workspaceId: updated.workspaceId,
        sessionId: updated.id,
      });
      if (git?.isGitRepo) {
        const dirty = git.changes.filter((c) => !c.path.startsWith('.harnessmate/')).length;
        gitAnchor = `${git.branch || 'detached'}${dirty > 0 ? ` · ${dirty} 个改动文件` : ' · clean'}`;
      }
    } catch {
      // ignore
    }

    await this.emitCanonicalAsync(sessionId, 'session.harness_switched', {
      fromHarnessId,
      fromHarnessKind,
      toHarnessId: targetHarnessId,
      toHarnessKind: targetAdapter.kind,
      toModel: resolvedModel,
      syncedUpToSeq: previewBefore.syncedUpToSeq,
      currentLastSeq: previewBefore.currentLastSeq,
      unsyncedTurnCount: previewBefore.unsyncedTurnCount,
      estimatedTokens: previewBefore.estimatedTokens,
      driverPlanned: previewBefore.driverPlanned,
      isWarmBinding: previewBefore.isWarmBinding,
      syncMode: resolvedSyncMode,
      gitAnchor,
    });

    const warmHandle = this.runtimeController?.getLiveHandle(sessionId, targetHarnessId);
    if (warmHandle && warmHandle.updateConfig) {
      try {
        await warmHandle.updateConfig({
          model: resolvedModel,
          reasoningEffort: resolvedEffort,
          permissionMode: updated.permissionMode,
        });
      } catch {
        // will be applied cleanly on next sendTurn
      }
    }

    this.eventBus.publishAttention({
      kind: 'harness_switched',
      sessionId,
      sessionTitle: updated.title,
      harnessId: targetHarnessId,
      summary: `已从 ${fromHarnessId} 切换至 ${targetHarnessId}（待同步 ${previewBefore.unsyncedTurnCount} 轮增量上下文）`,
      timestamp: Date.now(),
    });

    const refreshed = (await this.getSessionAsync(sessionId)) ?? updated;
    return {
      session: {
        ...refreshed,
        ...(targetResolved.providerInstanceId ? { driverProviderInstanceId: targetResolved.providerInstanceId } : {}),
      },
      contextPreview: previewBefore,
    };
  }

  async failoverSession(
    sessionId: string,
    req: FailoverRequest,
    provenance?: AgyDispatchProvenance,
  ): Promise<{ session: Session; retriedTurnId: string | null }> {
    const current = await this.getSessionAsync(sessionId);
    if (!current) throw new Error(`Session not found: ${sessionId}`);
    const target = resolveDriverForScope(this.pluginManager, this.registry, {
      harnessId: req.targetHarnessId, currentHarnessId: current.harnessId,
      sessionId, workspaceId: current.workspaceId, store: this.kernelDb,
    });
    this.assertDispatchTarget(target.harnessId, target.adapter.kind, provenance, current.workspaceId, sessionId,
      current.harnessId, target.providerInstanceId);

    const failover = selectedHarnessService<FailoverContract>(this.pluginManager, failoverContract, { sessionId });
    const retry = req.retryLastFailedTurn === false ? undefined : await failover?.retryInput(sessionId);

    const { session: switched } = await this.switchHarness(sessionId, {
      targetHarnessId: target.harnessId,
      targetModel: req.targetModel,
      driverProviderInstanceId: target.providerInstanceId,
    });

    if (retry) {
      const { turnId } = await this.sendTurn(sessionId, retry.text, retry.attachments, {
        harnessId: switched.harnessId,
        driverProviderInstanceId: target.providerInstanceId,
        requireCurrentHarness: true,
        dispatchProvenance: provenance,
      });
      return { session: (await this.getSessionAsync(sessionId)) ?? switched, retriedTurnId: turnId };
    }
    return { session: switched, retriedTurnId: null };
  }

  async handoffSession(
    sourceSessionId: string,
    targetHarnessId: string,
    targetModel?: string | null,
  ): Promise<{ session: Session; handoffPrompt: string }> {
    const source = await this.getSessionAsync(sourceSessionId);
    if (!source) throw new Error(`Source session not found: ${sourceSessionId}`);

    // The destination is a new session. Resolve it in the workspace's target
    // scope, not against the source session's pinned driver or its native handle.
    const target = resolveDriverForScope(this.pluginManager, this.registry, {
      harnessId: targetHarnessId,
      workspaceId: source.workspaceId,
      store: this.kernelDb,
    });

    const handoffSvc = resolveSessionHandoffProvider(this.pluginManager, {
      sessionId: sourceSessionId,
      workspaceId: source.workspaceId,
    }).service;
    const { packet } = unwrapPeerServiceResult(
      await handoffSvc.compile({
        sessionId: sourceSessionId,
        targetHarnessId: target.harnessId,
        targetHarnessKind: target.adapter.kind,
        binding: null,
        syncMode: 'full_ledger',
      }),
    );

    const newSession = await this.createSession({
      workspaceId: source.workspaceId,
      harnessId: target.harnessId,
      driverProviderInstanceId: target.providerInstanceId,
      title: `分支 · ${source.title}`,
      model: targetModel ?? null,
      permissionMode: source.permissionMode,
    });

    const sourceLedger = this.getLocalLedger(source)?.getOrCreate(source);
    if (sourceLedger) {
      this.getLocalLedger(newSession)?.updateManual(newSession, {
        objective: sourceLedger.objective,
        steps: sourceLedger.steps,
        decisions: sourceLedger.decisions,
        touchedFiles: sourceLedger.touchedFiles,
        verifications: sourceLedger.verifications,
        blockers: sourceLedger.blockers,
        pinnedFacts: sourceLedger.pinnedFacts,
        rollingSummary: sourceLedger.rollingSummary,
      });
    }

    const handoffPrompt = [
      `[Cross-Harness Handoff from ${source.harnessId} · Session "${source.title}"]`,
      packet.deltaMarkdown,
      '',
      '请基于以上任务状态与历史上下文继续推进任务。',
    ].join('\n');
    return { session: (await this.getSessionAsync(newSession.id))!, handoffPrompt };
  }

  // ── Turn Execution & Commands ────────────────────────────────────────

  private resolveAdapterForSession(session: Session): HarnessAdapter | undefined {
    try {
      return resolveDriverForScope(this.pluginManager, this.registry, {
        harnessId: session.harnessId,
        currentHarnessId: session.harnessId,
        driverProviderInstanceId: session.driverProviderInstanceId,
        sessionId: session.id,
        workspaceId: session.workspaceId,
        store: this.kernelDb,
      }).adapter;
    } catch {
      return undefined;
    }
  }

  async getHarnessCommandsAsync(session: Session): Promise<HarnessCommandInfo[]> {
    const service = this.pluginManager.host.get<NativeCommandsService>('native-commands');
    if (!service) return [];
    const nativeHistory = session.nativeSessionId
      ? await this.dataClient.getNativeHistory(session.id, session.nativeSessionId).catch(() => null)
      : null;
    const source = nativeHistory?.source;
    const adapter = this.resolveAdapterForSession(session);
    const base: HarnessCommandInfo[] = (
      service.list as (kind: HarnessKind, agyDesktop: boolean, adapter?: HarnessAdapter) => HarnessCommandInfo[]
    )(session.harnessKind, source === 'agy_desktop', adapter).map((cmd) => ({
      ...cmd,
      source: cmd.source ?? ('builtin' as const),
    }));
    if (adapter instanceof AgyAdapter) {
      const seen = new Set(base.map((c) => c.command));
      for (const liveCmd of adapter.getAdvertisedCommands()) {
        if (!liveCmd.name || seen.has(liveCmd.name)) continue;
        seen.add(liveCmd.name);
        base.push({
          command: liveCmd.name,
          description: liveCmd.description ?? `AGY 原生命令 /${liveCmd.name}`,
          ...(liveCmd.argumentHint ? { argumentHint: liveCmd.argumentHint } : {}),
          supported: true,
          source: 'native_advertised' as const,
        });
      }
    }
    return base;
  }

  private async nativeActionReasonAsync(
    session: Session,
    command: RunHarnessCommandRequest['command'],
  ): Promise<string | undefined> {
    if (!this.resolveAdapterForSession(session)) return '当前 Harness 适配器不可用';
    const cmdEntry = (await this.getHarnessCommandsAsync(session)).find((entry) => entry.command === command);
    if (!cmdEntry) return '当前 Harness 或会话来源未开放此命令';
    if (cmdEntry.supported === false) return cmdEntry.reason ?? '当前驱动不支持此命令';
    if (command === 'compact' && !session.nativeSessionId && session.harnessKind !== 'claude') {
      return '此会话尚无可压缩的原生上下文';
    }
  }

  async listPluginActionsAsync(session: Session): Promise<SessionPluginAction[]> {
    const raw = this.pluginCapabilities?.listActions(session) ?? [];
    return await Promise.all(
      raw.map(async ({ plugin, action, granted }) => ({
        ...action,
        pluginId: plugin.id,
        pluginName: plugin.name,
        reason:
          session.status === 'archived'
            ? '会话已归档'
            : !granted
              ? '请在插件中心授权当前工作区'
              : action.kind === 'harness'
                ? await this.nativeActionReasonAsync(session, action.nativeCommand)
                : undefined,
      })),
    );
  }

  getModelPluginTools(session: Session) {
    const router = this.getModelToolRouter(session.id);
    const tools = router?.list(session) ?? [];
    const count = tools.length;
    if (!count) return { count, status: 'none' as const };
    if (!this.registry.get(session.harnessId)?.pluginMcpTransport) return { count, status: 'unsupported' as const };
    const handleInfo = this.runtimeController?.getLiveHandleInfo(session.id, session.harnessId);
    if (!handleInfo || handleInfo.pluginToolKey !== this.pluginToolKey(router, tools)) return { count, status: 'next_turn' as const };
    if (!handleInfo.pluginToolLease) return { count, status: 'unsupported' as const };
    if (!this.pluginCapabilities?.isLeaseActive(handleInfo.pluginToolLease)) return { count, status: 'next_turn' as const };
    return { count, status: handleInfo.pluginToolLease.discovered ? ('connected' as const) : ('configured' as const) };
  }

  getModelToolActiveTurnId(sessionId: string): string | undefined {
    return this.runtimeController?.getActiveTurnId(sessionId);
  }

  getModelPluginToolEvidence(session: Session, callerInstanceId: string): import('@harnessmate/plugin-api').PublicModelToolsEvidence {
    const router=this.getModelToolRouter(session.id);
    const owned=(router?.list(session)??[]).filter(tool=>tool.kind==='isolated'&&tool.instanceId===callerInstanceId);
    const toolCount=owned.length;
    const result=(status: import('@harnessmate/plugin-api').PublicModelToolsEvidence['status'], reason:string,
      extra:Partial<import('@harnessmate/plugin-api').PublicModelToolsEvidence>={})=>({status,reason,toolCount,transport:'unknown' as const,
      discoveredToolCount:0,imageResult:'unavailable' as const,modelImageUnderstanding:'unverified' as const,...extra});
    const adapter=this.registry.get(session.harnessId);
    if(!adapter)return result('unknown','driver_not_resolved');
    if(!adapter.pluginMcpTransport)return result('unsupported','driver_has_no_session_mcp',{transport:'none'});
    if(!toolCount)return result('none','plugin_tools_not_granted_or_registered');
    const live=this.runtimeController?.getLiveHandleInfo(session.id,session.harnessId);
    if(!live)return result('next_turn','no_live_driver_handle');
    if(!live.pluginToolLease){
      // If tool membership changed since that handle was created, this is a
      // pending refresh rather than proof the newly requested setup failed.
      if(live.pluginToolKey!==this.pluginToolKey(router,router?.list(session)??[]))return result('next_turn','tool_configuration_changed');
      return result('unsupported','actual_session_mcp_not_attached',{transport:'none'});
    }
    const lease=live.pluginToolLease;
    if(!this.pluginCapabilities?.isLeaseActive(lease))return result('next_turn','stale_session_mcp_lease');
    const leased=this.pluginCapabilities.filterAuthorizedLeaseTools(lease,{workspaceId:session.workspaceId});
    if(!owned.every(tool=>leased.some(candidate=>candidate.name===tool.name&&candidate.permission.digest===tool.permission.digest&&candidate.kind==='isolated'&&tool.kind==='isolated'&&candidate.runId===tool.runId)))
      return result('next_turn','plugin_tools_not_in_current_lease');
    const discoveredToolCount=owned.filter(t=>lease.discoveredToolNames?.has(t.name)).length;
    const observed=owned.map(t=>lease.imageResponseAtByTool?.get(t.name)??0);
    const lastImageResultAt=Math.max(0,...observed);
    const transport=live.handle.pluginMcpDelivery ?? (adapter.pluginMcpTransport==='http'?'http':'unknown');
    return result(discoveredToolCount>0||lastImageResultAt>0?'connected':'configured',discoveredToolCount>0?'tool_catalog_observed':lastImageResultAt>0?'tool_image_response_prepared':'awaiting_tool_discovery',{
      transport,discoveredToolCount,imageResult:lastImageResultAt>0?'host_response_prepared':'not_observed',...(lastImageResultAt?{lastImageResultAt}:{})
    });
  }

  async runPluginAction(sessionId: string, req: RunPluginActionRequest): Promise<HarnessCommandResult> {
    return this.withSessionStartup(sessionId, async () => {
      const session = await this.getSessionAsync(sessionId);
      const capabilities = this.pluginCapabilities;
      if (!session || !capabilities) throw new Error('会话或插件动作服务不存在');
      if (isReadOnlySubagent(this.kernelDb, sessionId)) {
        throw new PluginApiError('E_PERMISSION_DENIED', '只读委派不能执行插件动作');
      }
      if (session.harnessId !== req.harnessId) throw new Error('当前引擎已切换，请重试');
      if (session.status === 'archived') throw new Error('会话已归档');
      const provenance = mintAgyDispatchProvenance('plugin_automated', 'plugin', 'SessionManager.runPluginAction');
      const entry = capabilities.listActions(session).find(({ action, plugin }) =>
        action.command === req.command && (!req.pluginId || plugin.id === req.pluginId));
      if (entry) {
        if (!entry.granted) throw new Error('请在插件中心授权当前工作区');
        const { action, plugin } = entry;
        if (action.kind === 'program') return { output: capabilities.executeProgramAction(plugin, action, req.args), session };
        const unavailable = await this.nativeActionReasonAsync(session, action.nativeCommand);
        if (unavailable) throw new Error(unavailable);
        if (action.args !== undefined && req.args.trim()) throw new Error(`请单独发送 /${action.command}，该动作使用插件配置的参数`);
        return this.executeHarnessCommand(sessionId, { command: action.nativeCommand, args: (action.args ?? req.args).trim(), harnessId: req.harnessId }, provenance);
      }
      const isolatedCmd = this.pluginManager.isolated?.listCommands().find(({ command, pluginId }) =>
        command === req.command && (!req.pluginId || pluginId === req.pluginId));
      if (!isolatedCmd) throw new Error('找不到已启用的插件动作');
      const result = await this.pluginManager.isolated!.runCommand(session, req.command, req.args, isolatedCmd.runId, isolatedCmd.pluginId);
      if (result.kind === 'message') return { output: result.text, session };
      if (result.kind === 'compose') return { output: result.text, session };
      if (result.kind === 'native') {
        const nativeCmd = result.command as RunHarnessCommandRequest['command'];
        const unavailable = await this.nativeActionReasonAsync(session, nativeCmd);
        if (unavailable) throw new Error(unavailable);
        return this.executeHarnessCommand(sessionId, { command: nativeCmd, args: (result.args ?? '').trim(), harnessId: req.harnessId }, provenance);
      }
      return { output: '', session };
    });
  }

  async runHarnessCommand(
    sessionId: string,
    req: RunHarnessCommandRequest,
    provenance?: AgyDispatchProvenance,
  ): Promise<HarnessCommandResult> {
    return this.withSessionStartup(sessionId, () => this.executeHarnessCommand(sessionId, req, provenance));
  }

  private assertDispatchTarget(
    instanceId: string,
    fallbackKind: string,
    provenance?: AgyDispatchProvenance,
    workspaceId?: string,
    sessionId?: string,
    currentHarnessId?: string,
    driverProviderInstanceId?: string,
  ): void {
    const resolved =
      workspaceId || sessionId
        ? resolveDriverForScope(this.pluginManager, this.registry, {
            harnessId: instanceId,
            workspaceId,
            sessionId,
            currentHarnessId,
            driverProviderInstanceId,
            store: this.kernelDb,
          })
        : null;
    const adapter = resolved?.adapter ?? this.registry.get(instanceId);
    assertAgyConsumerProvenance(
      {
        instanceId,
        driverId: adapter?.driverId ?? adapter?.kind ?? fallbackKind,
        profile: adapter instanceof AgyAdapter ? adapter.getProfile() : null,
      },
      provenance,
    );
  }

  private async executeHarnessCommand(
    sessionId: string,
    req: RunHarnessCommandRequest,
    provenance?: AgyDispatchProvenance,
  ): Promise<HarnessCommandResult> {
    const session = await this.getSessionAsync(sessionId);
    if (!session) throw new Error(`Session not found: ${sessionId}`);
    if (session.harnessId !== req.harnessId) throw new Error('当前引擎已切换，请重试');
    if (isReadOnlySubagent(this.kernelDb, sessionId)) {
      throw new PluginApiError('E_PERMISSION_DENIED', '只读委派不能执行原生命令');
    }
    const cmdEntry = (await this.getHarnessCommandsAsync(session)).find((entry) => entry.command === req.command);
    if (!cmdEntry) {
      throw new Error('当前 Harness 或会话来源未开放此命令');
    }
    if (cmdEntry.supported === false) {
      return {
        output: cmdEntry.reason ?? `当前驱动不支持 /${req.command}`,
        session,
        receipt: {
          command: req.command,
          status: 'unsupported',
          reason: cmdEntry.reason ?? 'unsupported_by_driver',
        },
      };
    }
    const busy = session.status === 'running' || session.status === 'awaiting_approval';
    const goalControl =
      session.harnessKind === 'codex' &&
      req.command === 'goal' &&
      ['', 'status', 'pause', 'clear'].includes(req.args);
    if ((busy && !goalControl) || session.status === 'archived') {
      throw new Error('请在会话空闲时运行原生命令');
    }
    const resolvedDriver = resolveDriverForScope(this.pluginManager, this.registry, {
      harnessId: session.harnessId,
      currentHarnessId: session.harnessId,
      driverProviderInstanceId: session.driverProviderInstanceId,
      sessionId: session.id,
      workspaceId: session.workspaceId,
      store: this.kernelDb,
    });
    const adapter = resolvedDriver.adapter;
    this.assertDispatchTarget(session.harnessId, session.harnessKind, provenance, session.workspaceId,
      session.id, session.harnessId, resolvedDriver.providerInstanceId);
    const turnOpts = { dispatchProvenance: provenance };
    const tools = this.service<NativeCommandsService>('native-commands').tools;

    const result = async (
      output: string,
      turnId?: string,
      receipt?: HarnessCommandResult['receipt'],
    ): Promise<HarnessCommandResult> => ({
      output,
      turnId,
      session: (await this.getSessionAsync(sessionId)) ?? session,
      ...(receipt ? { receipt } : {}),
    });
    const rawCommand = async (text: string) => {
      const { turnId } = await this.sendTurn(sessionId, text, undefined, { ...turnOpts, cliCommand: text });
      return result('', turnId, { command: req.command, status: 'queued_turn' });
    };
    const getHandle = async () => {
      const existing = this.runtimeController?.getLiveHandle(sessionId, session.harnessId);
      if (existing) return existing;
      if (!this.runtimeController?.isActive()) {
        throw new PluginApiError('E_SERVICE_UNAVAILABLE', '默认会话运行时插件未启用，无法打开原生句柄');
      }
      return await this.runtimeController.ensureLiveHandleForCommand(sessionId, session.harnessId);
    };
    const { command, args } = req;
    switch (command) {
      case 'model': {
        if (!args) {
          const catalog = selectedHarnessService<ModelCatalog>(this.pluginManager, modelCatalogContract, { sessionId: session.id });
          const info =
            catalog && !resolvedDriver.providerInstanceId
              ? await catalog.listModels({ sessionId: session.id, harnessInstanceId: session.harnessId })
              : await this.registry.probeInstance(
                  resolvedDriver.harnessId,
                  false,
                  resolvedDriver.providerInstanceId,
                );
          const models = info?.models.map((model) => `${model.id} · ${model.displayName}`) ?? [];
          return result(
            [`当前模型 ${session.model || session.actualModel || info?.defaultModelId || 'CLI 默认'}`, ...models].join('\n'),
            undefined,
            { command: 'model', status: 'executed', confirmed: { model: session.model || session.actualModel || info?.defaultModelId || null } },
          );
        }
        if (!/^[a-z0-9][a-z0-9_.:/\[\]-]*$/i.test(args)) throw new Error('请输入一个有效的模型 ID');
        const nextModel = args === 'default' ? null : args;
        const runtimeProvider = resolveSessionRuntimeProvider(this.pluginManager, {
          sessionId,
          workspaceId: session.workspaceId,
        });
        const cfgRes = unwrapPeerServiceResult(
          await runtimeProvider.service.applyConfig({
            sessionId,
            patch: { model: nextModel, reasoningEffort: null },
          }),
        );
        if (cfgRes.status === 'rejected' || cfgRes.status === 'unsupported') {
          return result(
            cfgRes.note ?? `驱动拒绝或不支持模型 ${args}`,
            undefined,
            {
              command: 'model',
              status: cfgRes.status,
              confirmed: cfgRes.confirmed as Record<string, unknown>,
              reason: cfgRes.note,
            },
          );
        }
        return result(
          `已选择 ${args === 'default' ? 'CLI 默认模型' : args}`,
          undefined,
          { command: 'model', status: 'executed', confirmed: cfgRes.confirmed as Record<string, unknown> },
        );
      }
      case 'plan': {
        if (args === 'off' || (!args && session.harnessKind === 'codex' && session.permissionMode === 'plan')) {
          const wasPlanning = session.permissionMode === 'plan';
          const permissionMode = wasPlanning ? 'manual' : session.permissionMode;
          if (wasPlanning) await this.updateSession(sessionId, { permissionMode });
          return result(wasPlanning ? '下一条消息将使用执行模式（手动确认）' : '当前会话已处于执行模式',
            undefined, { command: 'plan', status: 'executed', confirmed: { permissionMode } });
        }
        if (
          adapter.capabilities.permissionModes.length > 0 &&
          !adapter.capabilities.permissionModes.includes('plan')
        ) {
          return result(
            `驱动 ${adapter.id} 不支持计划模式`,
            undefined,
            { command: 'plan', status: 'unsupported', reason: 'plan_mode_unsupported' },
          );
        }
        await this.updateSession(sessionId, { permissionMode: 'plan' });
        const turn = args ? await this.sendTurn(sessionId, args, undefined, turnOpts) : undefined;
        return result(
          session.harnessKind === 'codex' && !turn ? '下一条消息将使用 Codex 计划模式' : '已启用计划模式',
          turn?.turnId,
          { command: 'plan', status: turn?.turnId ? 'queued_turn' : 'executed', confirmed: { permissionMode: 'plan' } },
        );
      }
      case 'compact': {
        if (args && session.harnessKind !== 'claude') throw new Error('请使用 /compact');
        if (!session.nativeSessionId && session.harnessKind !== 'claude') throw new Error('此会话尚无可压缩的原生上下文');
        return rawCommand(args ? `/compact ${args}` : '/compact');
      }
      case 'usage': {
        if (args) throw new Error('用法 /usage');
        if (session.harnessKind === 'claude') {
          return rawCommand('/usage');
        }
        if (adapter.readUsageLimits) {
          const limits = await adapter.readUsageLimits();
          const windows = limits.rateLimits.map(
            (item) =>
              `${item.label} · 剩余 ${(100 - item.usedPercent).toFixed(1)}%` +
              (item.resetsAt ? ` · ${new Date(item.resetsAt).toLocaleString()} 重置` : ''),
          );
          const text = [
            ...(limits.accountLabel ? [`账号 ${limits.accountLabel}`] : []),
            ...windows,
            ...(windows.length === 0 ? [`${adapter.displayName} 未返回订阅额度`] : []),
            ...(limits.error ? [limits.error] : []),
          ].join('\n');
          return result(text, undefined, {
            command: 'usage',
            status: 'executed',
            confirmed: { loggedIn: limits.loggedIn, accountLabel: limits.accountLabel },
          });
        }
        return result(await tools.getUsage(session), undefined, { command: 'usage', status: 'executed' });
      }
      case 'goal': {
        if (session.harnessKind === 'codex') {
          const handle = await getHandle();
          if (!handle.runNativeCommand) {
            return result('此 Codex 适配器未提供目标接口', undefined, {
              command: 'goal',
              status: 'unsupported',
              reason: 'no_run_native_command',
            });
          }
          const rawOut = await handle.runNativeCommand('goal', args);
          if (typeof rawOut === 'string') {
            return result(rawOut, undefined, { command: 'goal', status: 'executed' });
          }
          return result(rawOut.output, rawOut.turnId, {
            command: rawOut.command,
            status: rawOut.status,
            confirmed: rawOut.confirmed,
            reason: rawOut.reason,
          });
        }
        if (session.harnessKind === 'agy' && !args) throw new Error('用法 /goal <目标>');
        return rawCommand(args ? `/goal ${args}` : '/goal');
      }
      case 'plugin': {
        if (args === 'reload' && session.harnessKind === 'claude') return rawCommand('/reload-plugins');
        const output = await tools.runPluginCommand(session, args);
        if (args.startsWith('install ')) {
          await this.runtimeController?.disposeLiveHandle(sessionId, session.harnessId);
        }
        return result(output, undefined, { command: 'plugin', status: 'executed' });
      }
      case 'skills':
      case 'skill': {
        const skills =
          session.harnessKind === 'agy'
            ? await tools.listAgySkillsForSession(session)
            : (await (await getHandle()).listSkills?.()) ?? [];
        const availableSkills = skills.filter((skill) => skill.enabled !== false);
        if (command === 'skills') {
          if (args) throw new Error('用法 /skills');
          return result(
            availableSkills
              .map((skill) => `${skill.name}${skill.description ? ` · ${skill.description}` : ''}`)
              .join('\n') || '未发现可调用技能',
            undefined,
            { command: 'skills', status: 'executed', confirmed: { count: availableSkills.length } },
          );
        }
        const [name = '', ...words] = args.split(/\s+/);
        if (!/^[a-z0-9][a-z0-9_.:-]*$/i.test(name)) throw new Error('用法 /skill <名称> [参数]');
        const skill = availableSkills.find((entry) => entry.name === name);
        if (!skill) throw new Error(`未找到技能 ${name}，可用 /skills 查看列表`);
        const skillArgs = words.join(' ');
        if (session.harnessKind === 'codex') {
          if (!skill.path) throw new Error('Codex 未返回技能路径');
          const { turnId } = await this.sendTurn(sessionId, skillArgs || `调用技能 ${name}`, undefined, {
            ...turnOpts,
            nativeSkill: { name, path: skill.path },
          });
          return result('', turnId, { command: 'skill', status: 'queued_turn', confirmed: { skill: name } });
        }
        return rawCommand(`/${name}${skillArgs ? ` ${skillArgs}` : ''}`);
      }
    }
  }

  withIdleNativeHandle<T>(
    binding: RuntimeBinding,
    handle: AdapterSessionHandle,
    apply: () => Promise<T>,
  ): Promise<T> {
    const runtimeProvider = resolveSessionRuntimeProvider(this.pluginManager, { sessionId: binding.sessionId });
    if (runtimeProvider.instanceId !== SESSION_RUNTIME_DEFAULT_PLUGIN_ID || !this.runtimeController?.isActive()) {
      throw new PluginApiError('E_SERVICE_UNAVAILABLE', '当前会话未绑定默认运行时插件，无法附着 AGY 原生句柄');
    }
    return this.withSessionStartup(binding.sessionId, async () => {
      const session = await this.getSessionAsync(binding.sessionId);
      if (
        session?.status !== 'idle' ||
        session.harnessId !== binding.instanceId ||
        !this.runtimeController?.hasLiveHandle(binding.sessionId, binding.instanceId, handle)
      ) {
        throw new Error('The bound AGY session is no longer idle and attached');
      }
      return await apply();
    });
  }

  async sendTurn(
    sessionId: string,
    text: string,
    attachments?: Attachment[],
    turnOpts?: TurnOptions,
  ): Promise<{
    turnId: string;
    runId?: string;
    requestId?: string;
    deduplicated?: boolean;
    status: import('@harnessmate/plugin-api').SendTurnRuntimeReceipt['status'];
    steerStatus?: import('@harnessmate/plugin-api').SendTurnRuntimeReceipt['steerStatus'];
    dataInstanceId?: string;
    runtimeInstanceId?: string;
  }> {
    await this.pluginManager.ensureBootstrapped();
    const found = await findSessionWithProvider(this.pluginManager, sessionId);
    if (!found) throw new Error(`Session not found: ${sessionId}`);
    const targetHarnessId =
      found.session.status === 'running'
        ? found.session.harnessId
        : turnOpts?.harnessId ?? found.session.harnessId;
    this.assertDispatchTarget(targetHarnessId, found.session.harnessKind, turnOpts?.dispatchProvenance,
      found.session.workspaceId, sessionId, found.session.harnessId);
    const runtimeProvider = resolveSessionRuntimeProvider(this.pluginManager, {
      sessionId,
      workspaceId: found.session.workspaceId,
    });
    if (isReadOnlySubagent(this.kernelDb, sessionId) && runtimeProvider.instanceId !== SESSION_RUNTIME_DEFAULT_PLUGIN_ID) {
      throw new PluginApiError('E_PERMISSION_DENIED', '只读委派需要内置会话运行插件');
    }
    const req: import('@harnessmate/plugin-api').SendTurnRuntimeRequest = {
      sessionId,
      requestId: turnOpts?.requestId,
      expectedTurnId: turnOpts?.expectedTurnId,
      text,
      attachments: attachments as import('@harnessmate/plugin-api').PublicDriverTurnInput['attachments'],
      harnessId: turnOpts?.harnessId,
      requireCurrentHarness: turnOpts?.requireCurrentHarness,
      driverProviderInstanceId: turnOpts?.driverProviderInstanceId,
      model: turnOpts?.model,
      turnOptions: turnOpts?.turnOptions as Record<string, string | number | boolean> | undefined,
      omitHandoff: turnOpts?.omitHandoff,
      literalText: turnOpts?.literalText,
      mode: turnOpts?.mode,
      terminalContexts: turnOpts?.terminalContexts as import('@harnessmate/plugin-api').SendTurnRuntimeRequest['terminalContexts'],
      cliCommand: turnOpts?.cliCommand,
      nativeSkill: turnOpts?.nativeSkill,
    };
    if (turnOpts?.expectedNativeHandle || turnOpts?.verifyNativeDispatch || turnOpts?.dispatchProvenance || turnOpts?.pairedOrigin) {
      if (runtimeProvider.instanceId === SESSION_RUNTIME_DEFAULT_PLUGIN_ID && this.runtimeController?.isActive()) {
        const receipt = await this.runtimeController.sendTurnWithLegacyOptions(req, {
          dispatchProvenance: turnOpts.dispatchProvenance,
          pairedOrigin: turnOpts.pairedOrigin,
          expectedNativeHandle: turnOpts.expectedNativeHandle,
          verifyNativeDispatch: turnOpts.verifyNativeDispatch,
        });
        return {
          turnId: receipt.turnId,
          runId: receipt.runId,
          requestId: receipt.requestId,
          status: receipt.status,
          steerStatus: receipt.steerStatus,
          deduplicated: receipt.disposition === 'reused',
          dataInstanceId: receipt.dataInstanceId,
          runtimeInstanceId: receipt.runtimeInstanceId,
        };
      }
      if (turnOpts?.pairedOrigin) {
        throw new PluginApiError('E_SERVICE_UNAVAILABLE', '远程任务需要启用支持移动端审批校验的默认会话运行插件');
      }
      if (turnOpts?.expectedNativeHandle || turnOpts?.verifyNativeDispatch) {
        throw new PluginApiError('E_SERVICE_UNAVAILABLE', 'AGY 原生直发要求默认会话运行插件处于启用状态');
      }
    }
    const receipt = unwrapPeerServiceResult(await runtimeProvider.service.sendTurn(req));
    return {
      turnId: receipt.turnId,
      runId: receipt.runId,
      requestId: receipt.requestId,
      status: receipt.status,
      steerStatus: receipt.steerStatus,
      deduplicated: receipt.disposition === 'reused',
      dataInstanceId: receipt.dataInstanceId,
      runtimeInstanceId: receipt.runtimeInstanceId,
    };
  }

  async previewTurnSuggestionAsync(sessionId: string, text: string, attachments?: Attachment[]) {
    const session = await this.getSessionAsync(sessionId);
    if (!session) throw new Error(`Session not found: ${sessionId}`);
    return this.pluginManager.suggestBeforeTurn({
      sessionId,
      harnessId: session.harnessId,
      cwd: session.cwd,
      text,
      attachments,
    });
  }

  async interruptSession(sessionId: string): Promise<void> {
    await this.pluginManager.ensureBootstrapped();
    const found = await findSessionWithProvider(this.pluginManager, sessionId);
    if (!found) throw new Error(`Session not found: ${sessionId}`);
    const runtimeProvider = resolveSessionRuntimeProvider(this.pluginManager, {
      sessionId,
      workspaceId: found.session.workspaceId,
    });
    unwrapPeerServiceResult(
      await runtimeProvider.service.interrupt({
        sessionId,
        reason: '用户手动中断',
      }),
    );
  }

  async resolveRuntimeRequest(
    approvalId: string,
    req: ResolveApprovalRequest,
    resolvedBy: 'desktop' | 'mobile',
  ) {
    await this.pluginManager.ensureBootstrapped();
    const result = await getRequestBroker(this.pluginManager, undefined, approvalId).resolve({
      requestId: approvalId,
      ...req,
      actor: resolvedBy,
    });
    return {
      updated: result.accepted,
      conflict: result.conflict,
      approval: result.request.approval as unknown as ApprovalRequest,
    };
  }

  async resolveApproval(
    approvalId: string,
    decision: ApprovalDecision,
    resolvedBy: 'desktop' | 'mobile' | 'auto',
    comment?: string,
  ): Promise<ApprovalRequest> {
    const result = await getRequestBroker(this.pluginManager, undefined, approvalId).resolve({
      requestId: approvalId,
      decision,
      actor: resolvedBy,
      comment,
    });
    return result.request.approval as unknown as ApprovalRequest;
  }

  private expireSessionApprovals(sessionId?: string): void {
    for (const broker of activeRequestBrokers(this.pluginManager)) {
      broker.cancelSession(sessionId, 'turn_ended');
    }
  }

  async shutdown(): Promise<void> {
    await this.terminalWorkspace?.disposeAll();
    const runtimeProviders = this.pluginManager.host.listServiceProviders(PEER_CONTRACTS.sessionRuntime);
    for (const prov of runtimeProviders) {
      if (this.pluginManager.isInstanceKnownDisabled(prov.instanceId)) continue;
      const svc = this.pluginManager.host.getServiceByInstance<
        import('@harnessmate/plugin-api').SessionRuntimeServiceV1
      >(prov.instanceId, PEER_CONTRACTS.sessionRuntime);
      if (svc) {
        await svc.drainAndStop({ reason: 'daemon_shutdown' }).catch(() => {});
      }
    }
  }

  private getModelToolRouter(sessionId: string) {
    const router = selectedHarnessService<ModelToolRouter>(this.pluginManager, modelToolsContract, { sessionId });
    return typeof router?.generation === 'string' ? router : undefined;
  }

  private pluginToolKey(router: ModelToolRouter | undefined, tools: ReturnType<PluginCapabilities['getTools']>): string {
    const toolKey = tools
      .map((tool) =>
        tool.kind === 'isolated'
          ? `${tool.name}:${tool.permission.digest}:${tool.runId}`
          : `${tool.name}:${tool.permission.digest}`,
      )
      .join(',');
    return router ? `${router.instanceId}:${router.generation}:${toolKey}` : '';
  }

  async closeSessionsForHarness(harnessId: string): Promise<void> {
    const runtimeProviders = this.pluginManager.host.listServiceProviders(PEER_CONTRACTS.sessionRuntime);
    for (const prov of runtimeProviders) {
      if (this.pluginManager.isInstanceKnownDisabled(prov.instanceId)) continue;
      const svc = this.pluginManager.host.getServiceByInstance<
        import('@harnessmate/plugin-api').SessionRuntimeServiceV1
      >(prov.instanceId, PEER_CONTRACTS.sessionRuntime);
      if (svc) {
        await svc.closeHarnessSessions({ harnessId }).catch(() => {});
      }
    }
    if (this.runtimeController?.isActive()) {
      await this.runtimeController.closeSessionsForHarness(harnessId);
    }
  }

  async disposeSessionHandles(sessionId: string): Promise<void> {
    this.expireSessionApprovals(sessionId);
    const runtimeRes = this.pluginManager.resolveServiceSelection(PEER_CONTRACTS.sessionRuntime, {
      sessionId,
      allowSingleCandidate: true,
    });
    if (runtimeRes.status === 'ready' && runtimeRes.instanceId) {
      const svc = this.pluginManager.host.getServiceByInstance<
        import('@harnessmate/plugin-api').SessionRuntimeServiceV1
      >(runtimeRes.instanceId, PEER_CONTRACTS.sessionRuntime);
      if (svc) {
        await svc.closeSession({ sessionId, reason: 'handle_disposed' }).catch(() => {});
      }
    }
    if (this.runtimeController?.isActive()) {
      await this.runtimeController.disposeSessionHandles(sessionId);
    }
  }

  private async setSessionStatusAsync(sessionId: string, status: SessionStatus): Promise<void> {
    const found = await findSessionWithProvider(this.pluginManager, sessionId);
    if (!found || found.session.status === status) return;
    unwrapPeerServiceResult(await found.provider.service.updateSession({ sessionId, patch: { status } }));
    const ev = unwrapPeerServiceResult(
      await found.provider.service.appendEvent({
        sessionId,
        type: 'session.status',
        turnId: null,
        payload: { status },
      }),
    ).event;
    const modelEv = eventDtoToModel(ev);
    this.eventBus.publishEvent(modelEv);
    this.pluginManager?.notifyEvent(modelEv, found.session.workspaceId);
  }

  async annotatePendingApproval(
    session: Session,
    approval: ApprovalRequest,
    extraAnnotators?: readonly ExternalApprovalAnnotator[],
  ) {
    return this.getRequestBroker(session.id).annotate(session, approval, extraAnnotators);
  }

  async evaluateHandoffOffer(session: Session, harnessId: string, message?: string | null) {
    const reason = message && /rate.?limit|quota|429/i.test(message) ? ('rate_limit' as const) : ('turn_failed' as const);
    const hostDecision = this.pluginManager.host.events.bail('handoff.shouldOffer', []);
    if (hostDecision !== undefined) return hostDecision;
    return this.pluginManager.isolated?.shouldOfferHandoff({
      sessionId: session.id,
      workspaceId: session.workspaceId,
      harnessId,
      reason,
      message: message ?? null,
    });
  }

  async emitCanonicalAsync(
    sessionId: string,
    type: CanonicalEvent['type'],
    payload: Record<string, unknown>,
    turnId: string | null = null,
  ): Promise<CanonicalEvent> {
    const found = await findSessionWithProvider(this.pluginManager, sessionId);
    if (!found) {
      throw new PluginApiError('E_INVALID_INPUT', `Session not found: ${sessionId}`);
    }
    const evDto = unwrapPeerServiceResult(
      await found.provider.service.appendEvent({
        sessionId,
        type,
        payload,
        turnId,
      }),
    ).event;
    const event = eventDtoToModel(evDto);
    this.eventBus.publishEvent(event);
    this.pluginManager?.notifyEvent(event, found.session.workspaceId);
    return event;
  }
}

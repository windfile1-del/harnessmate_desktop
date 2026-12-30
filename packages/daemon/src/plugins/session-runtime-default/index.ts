import { createProviderRecovery } from './provider-recovery.js';
import { TextToolTurn } from '../interaction/text-tools.js';
import { modelToolsContract, selectedHarnessService, type ModelToolRouter } from '../../plugin-host/builtin/harness-integration.js';
import crypto from 'node:crypto';
import {
  PluginApiError,
  SESSION_DATA_CONTRACT,
  SESSION_RUNTIME_CONTRACT,
  SESSION_RUNTIME_CONTRACT_VERSION,
  type PluginManifest,
  type RuntimeActiveTurnStateDto,
  type RuntimePendingRecoveryDto,
  type SendTurnRuntimeReceipt,
  type SendTurnRuntimeRequest,
  type ServiceMethodResult,
  type SessionConfigReceiptDto,
  type SessionDataServiceV1,
  type SessionRecordDto,
  type SessionRuntimeServiceV1,
  type SessionTurnReceiptDto,
} from '@harnessmate/plugin-api';
import type {
  ApprovalDecision,
  CanonicalEventType,
  HarnessKind,
  PermissionMode,
  ReasoningEffort,
  RuntimeBinding,
  Session,
  SessionStatus,
  TokenUsage,
} from '@harnessmate/protocol';
import type { CommandOutputHub } from '../../core/command-output-hub.js';
import { parseCommandEvidence } from '../../core/command-evidence.js';
import { clearContextSnapshot, readNativeContextReport } from '../../core/context-occupancy.js';
import { dispatchTurn } from '../../core/outbound-gate.js';
import type {
  CollaborationBridgePort,
  LegacyRuntimeTurnOptions,
  NativeRuntimePort,
  RuntimeDriverPort,
  RuntimeRequestPort,
} from '../../core/runtime-ports.js';
import {
  findSessionWithProvider,
  listActiveSessionDataProviders,
  resolveSessionDataProvider,
} from '../../core/session-peer-router.js';
import { TextDeltaCoalescer } from '../../core/text-delta-coalescer.js';
import { perfDiagnostics } from '../../core/perf-diagnostics.js';
import { classifyTerminalFailure, FAILOVER_TRIGGER_CLASSES } from '../../core/failover-service.js';
import type {
  AdapterSessionConfig,
  AdapterSessionHandle,
  ConfirmedInterruptResult,
  HarnessAdapter,
  NormalizedAdapterEvent,
} from '../../harnesses/types.js';
import type { HostPlugin } from '../../plugin-host/runtime/lifecycle.js';
import type { PluginToolLease } from '../../plugins/plugin-capabilities.js';
import type { PluginManager } from '../../plugins/plugin-manager.js';
import { sessionRuntimeMigration } from './persistence.js';

export const SESSION_RUNTIME_DEFAULT_PLUGIN_ID = 'hm.plugin.session-runtime-default';

export const SESSION_RUNTIME_DEFAULT_MANIFEST: PluginManifest = {
  id: SESSION_RUNTIME_DEFAULT_PLUGIN_ID,
  name: '默认会话运行插件',
  version: '1.0.0',
  description: '负责会话活动句柄池、轮次启动互斥、请求幂等、未知结果保护、增量流合批、配置回执与崩溃恢复的默认运行时实现。',
  author: 'HarnessMate Core',
  category: 'workflow',
  provides: [SESSION_RUNTIME_CONTRACT],
  contributes: {},
};

const MAX_WARM_HANDLES = 6;
const MAX_STORED_TOOL_OUTPUT_CHARS = 16_384;
const MAX_TURN_ITEM_TEXT_CHARS = 512_000;
const DEFAULT_CONFIRMED_STOP_HOST_TIMEOUT_MS = 15_000;
const MIN_CONFIRMED_STOP_HOST_TIMEOUT_MS = 50;
const CONFIRMED_STOP_COMMIT_DRAIN_TIMEOUT_MS = 5_000;
const CONFIRMED_STOP_DISPOSE_TIMEOUT_MS = 3_000;

function peerOk<T>(value: T): ServiceMethodResult<T> {
  return { ok: true, value };
}

function peerErr<T = never>(
  code: 'invalid_request' | 'permission_denied' | 'not_found' | 'conflict' | 'busy' | 'plugin_disabled' | 'not_supported',
  message: string,
): ServiceMethodResult<T> {
  return { ok: false, error: { code, message } };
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

function hashSendRequest(req: SendTurnRuntimeRequest, resolvedHarnessId: string): string {
  return crypto
    .createHash('sha256')
    .update(
      JSON.stringify({
        sessionId: req.sessionId,
        text: req.text,
        harnessId: resolvedHarnessId,
        ...(req.expectedTurnId ? { expectedTurnId: req.expectedTurnId } : {}),
        ...(req.attachments?.length ? { attachments: req.attachments } : {}),
        ...(req.terminalContexts?.length ? { terminalContexts: req.terminalContexts } : {}),
        ...(req.literalText ? { literalText: true } : {}),
        ...(req.mode ? { mode: req.mode } : {}),
        ...(req.omitHandoff ? { omitHandoff: true } : {}),
        ...(req.requireCurrentHarness ? { requireCurrentHarness: true } : {}),
        ...(req.renewDriverConnection ? { renewDriverConnection: true } : {}),
        ...(req.driverProviderInstanceId ? { driverProviderInstanceId: req.driverProviderInstanceId } : {}),
        model: req.model ?? null,
        turnOptions: req.turnOptions ?? null,
        cliCommand: req.cliCommand ?? null,
        nativeSkill: req.nativeSkill ?? null,
      }),
    )
    .digest('hex');
}

// A separate requestId in the data provider's receipt journal, never the parent's receipt.
// Use the existing crash-safe running -> unknown transition for unacknowledged dispatches.
function steerOutcome(receipt: SessionTurnReceiptDto): NonNullable<SendTurnRuntimeReceipt['steerStatus']> {
  if (receipt.status === 'completed') return 'accepted';
  if (receipt.status === 'running') return 'pending';
  return receipt.status === 'unknown' ? 'unknown' : 'failed';
}

interface LiveHandleEntry {
  key: string;
  sessionId: string;
  harnessId: string;
  harnessKind: HarnessKind;
  providerPluginId?: string;
  providerInstanceId?: string;
  providerRunId?: string;
  adapter: HarnessAdapter;
  handle: AdapterSessionHandle;
  unsubscribe: () => void;
  nativeToGlobalApprovalId: Map<string, string>;
  lastUsedAt: number;
  pluginToolKey: string;
  pluginToolLease?: PluginToolLease;
  pluginMcpAttemptedAt?: number;
  mcpRefreshPending?: boolean;
  lastContextTokens?: number;
  nativeBinding?: RuntimeBinding;
  dataInstanceId: string;
  generation: number;
  disposed: boolean;
  requestedPermissionMode: PermissionMode;
  strictReadOnly: boolean;
  lastConfirmedConfig?: {
    model?: string | null;
    thoughtLevel?: string | null;
    modeId?: string | null;
    permissionEnforcement?: 'native' | 'client_guard' | null;
    actualModel?: string | null;
  };
}

interface ActiveTurnMeta {
  textTools?: TextToolTurn;
  interrupting?: boolean;
  confirmedInterruptPromise?: Promise<ServiceMethodResult<{ interrupted: boolean }>>;
  runId: string;
  turnId: string;
  harnessId: string;
  harnessKind: HarnessKind;
  providerInstanceId?: string;
  providerRunId?: string;
  model: string | null;
  actualModel: string | null;
  turnSeq?: number;
  preTurnTreeSha?: string | null;
  advanceWatermark?: boolean;
  coveredThrough?: number;
  handoffDriver?: string;
  consumedFullLedger?: boolean;
  reloadHandle?: boolean;
  maintenance?: boolean;
  requestId?: string;
  requestHash?: string;
  dataInstanceId: string;
  turnGeneration: number;
  startedAt: number;
  settled: boolean;
  terminalStatus?: Exclude<SessionTurnReceiptDto['status'], 'running'>;
  turnUsage?: TokenUsage;
}

export interface SessionRuntimeDefaultController {
  isActive(): boolean;
  withSessionOperation?<T>(sessionId: string, operation: () => Promise<T>): Promise<T>;
  sendTurnWithLegacyOptions(
    req: SendTurnRuntimeRequest,
    legacyOpts?: LegacyRuntimeTurnOptions,
  ): Promise<SendTurnRuntimeReceipt>;
  hasLiveHandle(sessionId: string, harnessId: string, expectedHandle?: AdapterSessionHandle): boolean;
  getLiveHandle(sessionId: string, harnessId: string): AdapterSessionHandle | undefined;
  ensureLiveHandleForCommand(sessionId: string, harnessId: string): Promise<AdapterSessionHandle>;
  resolveApprovalOnLiveHandle(
    sessionId: string,
    nativeRequestId: string,
    decision: ApprovalDecision,
    comment?: string,
    secretPayload?: string,
    questionAnswer?: Parameters<NonNullable<AdapterSessionHandle['resolveQuestion']>>[1],
  ): Promise<boolean>;
  settleHeldNativeTurn(params: Parameters<import('../../harnesses/agy/native/wiring/types.js').NativeTurnSettlementSink['settleTurn']>[0]): { readonly settled: boolean; readonly reason?: string };
  disposeSessionHandles(sessionId: string): Promise<void>;
  disposeLiveHandle(sessionId: string, harnessId: string): Promise<void>;
  closeSessionsForHarness(harnessId: string): Promise<void>;
  listActiveTurnSessionIds(): string[];
  listActiveTurnContexts?(): Array<{
    sessionId: string;
    harnessId: string;
    providerInstanceId?: string;
    dataInstanceId: string;
  }>;
  hasActiveTurn(sessionId: string): boolean;
  getActiveTurnId(sessionId: string): string | undefined;
  flushSessionDeltas(sessionId: string): void;
  getLiveHandleInfo(sessionId: string, harnessId: string): {
    handle: AdapterSessionHandle;
    pluginToolKey: string;
    pluginToolLease?: PluginToolLease;
  } | undefined;
}

export interface DefaultSessionRuntimeDeps {
  getPluginManager: () => PluginManager;
  driverPort: RuntimeDriverPort;
  nativePort: NativeRuntimePort;
  requestPort: RuntimeRequestPort;
  collabPort: CollaborationBridgePort;
  commandOutputHub: CommandOutputHub;
  resolveHistorySourceMetadata?: (
    sessionId: string,
    nativeSessionId: string | null,
  ) => { source?: string; sourcePath?: string } | null;
  onControllerReady?: (controller: SessionRuntimeDefaultController | null) => void;
}

export function createDefaultSessionRuntimePlugin(
  deps: DefaultSessionRuntimeDeps,
): Omit<HostPlugin, 'id' | 'enabled' | 'revision'> {
  return {
    provides: [SESSION_RUNTIME_CONTRACT],
    apply(ctx) {
      ctx.db?.runMigration(sessionRuntimeMigration);
      const pluginManager = deps.getPluginManager();
      const runtimeInstanceId = ctx.instanceId ?? SESSION_RUNTIME_DEFAULT_PLUGIN_ID;
      const runtimeRunId = crypto.randomUUID();
      let active = true;
      let acceptingTurns = true;
      let generationCounter = 0;

      const liveHandles = new Map<string, LiveHandleEntry>();
      const activeTurnMeta = new Map<string, ActiveTurnMeta>();
      const startingSessions = new Set<string>();
      const pendingRecoveries = new Map<string, RuntimePendingRecoveryDto>();
      const settledTurnIds = new Set<string>();
      const sessionCommitQueues = new Map<string, Promise<unknown>>();
      const activeDataInstances = new Set<string>(
        listActiveSessionDataProviders(pluginManager).map((p) => p.instanceId),
      );

      const { recoveryResults, recoverProvider, forget } = createProviderRecovery();

      const handleKey = (sessionId: string, harnessId: string): string => `${sessionId}::${harnessId}`;

      const recordSettledTurn = (turnId: string) => {
        settledTurnIds.add(turnId);
        if (settledTurnIds.size > 2_000) {
          const oldest = settledTurnIds.values().next().value;
          if (oldest) settledTurnIds.delete(oldest);
        }
      };

      const resolveData = (sessionId: string, preferredInstanceId?: string): {
        instanceId: string;
        service: SessionDataServiceV1;
      } => {
        const resolved = resolveSessionDataProvider(pluginManager, {
          explicitInstanceId: preferredInstanceId,
          sessionId,
        });
        return { instanceId: resolved.instanceId, service: resolved.service };
      };

      const enqueueSessionCommit = <T>(sessionId: string, fn: () => Promise<T>): Promise<T> => {
        const enqueuedAt = Date.now();
        perfDiagnostics.adjustQueueDepth('runtimeCommit', 1);
        const prev = sessionCommitQueues.get(sessionId) ?? Promise.resolve();
        const run = async () => {
          const startedAt = Date.now();
          try {
            return await fn();
          } finally {
            const depthAfter = perfDiagnostics.adjustQueueDepth('runtimeCommit', -1);
            perfDiagnostics.recordBatchFlush('runtimeCommit', {
              batchSize: 1,
              backlogMs: startedAt - enqueuedAt,
              queueDepthAfter: depthAfter,
            });
          }
        };
        const next = prev.then(run, run);
        const settled = next.then(() => undefined, () => undefined);
        sessionCommitQueues.set(sessionId, settled);
        void settled.finally(() => {
          if (sessionCommitQueues.get(sessionId) === settled) {
            sessionCommitQueues.delete(sessionId);
          }
        });
        return next;
      };

      const publishCommitted = (
        session: Session | SessionRecordDto | null | undefined,
        committedEvents: Array<{
          sessionId: string;
          seq: number;
          type: string;
          turnId: string | null;
          payload: Record<string, unknown>;
          createdAt: number;
        }>,
      ) => {
        for (const ev of committedEvents) {
          deps.collabPort.publishCanonicalEvent({
            sessionId: ev.sessionId,
            seq: ev.seq,
            type: ev.type as CanonicalEventType,
            turnId: ev.turnId,
            payload: ev.payload,
            createdAt: ev.createdAt,
          });
        }
        if (session && committedEvents.length > 0 && typeof ctx.services?.publish === 'function') {
          try {
            ctx.services.publish(SESSION_RUNTIME_CONTRACT, {
              kind: 'events_committed',
              sessionId: session.id,
              runtimeInstanceId,
              runtimeRunId,
              lastSeq: committedEvents[committedEvents.length - 1]!.seq,
            });
          } catch {
            // Best-effort runtime channel notify
          }
        }
      };

      const commitToData = async (
        sessionId: string,
        dataInstanceId: string | undefined,
        batch: Parameters<SessionDataServiceV1['commitBatch']>[0],
      ) => {
        const { instanceId, service } = resolveData(sessionId, dataInstanceId);
        const res = await service.commitBatch(batch);
        if (!res.ok) {
          throw new PluginApiError(
            res.error.code === 'plugin_disabled' ? 'E_PLUGIN_DISABLED' : 'E_SERVICE_UNAVAILABLE',
            res.error.message,
          );
        }
        publishCommitted(res.value.session, res.value.committedEvents);
        return { instanceId, ...res.value };
      };

      const pendingDeltaBatches = new Map<string, Promise<unknown>>();

      interface PendingToolDelta {
        sessionId: string;
        dataInstanceId?: string;
        turnId: string;
        toolCallId: string;
        outputDelta: string;
        diffDelta?: string;
        summary?: string;
        command?: string;
        status?: string;
        firstReceivedAt: number;
        timer: ReturnType<typeof setTimeout> | null;
      }

      const TOOL_DELTA_WINDOW_MS = 220;
      const MAX_TOOL_DELTA_PERSIST_CHARS = 32_768;
      const pendingToolDeltas = new Map<string, PendingToolDelta>();
      const persistedToolDeltaChars = new Map<string, number>();

      const toolDeltaKey = (sessionId: string, toolCallId: string): string => `${sessionId}::${toolCallId}`;

      const flushToolDeltaKey = (key: string): void => {
        const entryDelta = pendingToolDeltas.get(key);
        if (!entryDelta) return;
        pendingToolDeltas.delete(key);
        if (entryDelta.timer) clearTimeout(entryDelta.timer);
        if (!active) return;

        const usedChars = persistedToolDeltaChars.get(key) ?? 0;
        const remaining = Math.max(0, MAX_TOOL_DELTA_PERSIST_CHARS - usedChars);
        let outputDelta = entryDelta.outputDelta;
        if (outputDelta.length > remaining) {
          outputDelta = remaining > 0 ? outputDelta.slice(0, remaining) : '';
        }
        const diffDelta = entryDelta.diffDelta
          ? entryDelta.diffDelta.slice(0, 8_192)
          : undefined;
        const hasMeta = Boolean(entryDelta.summary || entryDelta.command || entryDelta.status);
        if (!outputDelta && !diffDelta && !hasMeta) return;

        persistedToolDeltaChars.set(key, usedChars + outputDelta.length);
        const meta = activeTurnMeta.get(entryDelta.sessionId);
        const targetDataInstanceId = entryDelta.dataInstanceId ?? meta?.dataInstanceId;
        const payload: Record<string, unknown> = {
          toolCallId: entryDelta.toolCallId,
          outputDelta,
        };
        if (diffDelta) payload.diffDelta = diffDelta;
        if (entryDelta.summary) payload.summary = entryDelta.summary;
        if (entryDelta.command) payload.command = entryDelta.command;
        if (entryDelta.status) payload.status = entryDelta.status;

        const task = enqueueSessionCommit(entryDelta.sessionId, async () => {
          if (!active) return;
          try {
            await commitToData(entryDelta.sessionId, targetDataInstanceId, {
              sessionId: entryDelta.sessionId,
              events: [{ type: 'tool.call.delta', turnId: entryDelta.turnId, payload }],
              trace: { runtimeReceivedAt: entryDelta.firstReceivedAt },
            });
          } catch {
            // Best-effort live tool progress delivery
          }
        });
        pendingDeltaBatches.set(entryDelta.sessionId, task);
        void task.finally(() => {
          if (pendingDeltaBatches.get(entryDelta.sessionId) === task) {
            pendingDeltaBatches.delete(entryDelta.sessionId);
          }
        });
      };

      const pushToolDelta = (params: {
        sessionId: string;
        dataInstanceId?: string;
        turnId: string;
        toolCallId: string;
        outputDelta?: string;
        diffDelta?: string;
        summary?: string;
        command?: string;
        status?: string;
        receivedAt: number;
      }): void => {
        if (!params.toolCallId) return;
        const key = toolDeltaKey(params.sessionId, params.toolCallId);
        const existing = pendingToolDeltas.get(key);
        if (existing) {
          if (params.outputDelta) {
            existing.outputDelta = (existing.outputDelta + params.outputDelta).slice(-4_096);
          }
          if (params.diffDelta) {
            existing.diffDelta = ((existing.diffDelta ?? '') + params.diffDelta).slice(-8_192);
          }
          if (params.summary) existing.summary = params.summary;
          if (params.command) existing.command = params.command;
          if (params.status) existing.status = params.status;
          if (params.command || params.summary || existing.outputDelta.length >= 4_096) {
            flushToolDeltaKey(key);
          }
          return;
        }
        const created: PendingToolDelta = {
          sessionId: params.sessionId,
          dataInstanceId: params.dataInstanceId,
          turnId: params.turnId,
          toolCallId: params.toolCallId,
          outputDelta: (params.outputDelta ?? '').slice(-4_096),
          diffDelta: params.diffDelta?.slice(-8_192),
          summary: params.summary,
          command: params.command,
          status: params.status,
          firstReceivedAt: params.receivedAt,
          timer: null,
        };
        pendingToolDeltas.set(key, created);
        // Metadata enrichment (command/summary) flushes promptly so live status updates immediately
        if (created.command || created.summary) {
          flushToolDeltaKey(key);
          return;
        }
        created.timer = setTimeout(() => flushToolDeltaKey(key), TOOL_DELTA_WINDOW_MS);
        created.timer.unref?.();
      };

      const flushSessionToolDeltas = (sessionId: string, clearCounters = false): void => {
        const prefix = `${sessionId}::`;
        for (const key of [...pendingToolDeltas.keys()]) {
          if (key.startsWith(prefix)) flushToolDeltaKey(key);
        }
        if (clearCounters) {
          for (const key of [...persistedToolDeltaChars.keys()]) {
            if (key.startsWith(prefix)) persistedToolDeltaChars.delete(key);
          }
        }
      };

      const disposeToolDeltas = (): void => {
        for (const key of [...pendingToolDeltas.keys()]) {
          const item = pendingToolDeltas.get(key);
          if (item?.timer) clearTimeout(item.timer);
        }
        pendingToolDeltas.clear();
        persistedToolDeltaChars.clear();
      };

      const deltaCoalescer = new TextDeltaCoalescer({
        windowMs: 20,
        onFlush: (batch) => {
          const meta = activeTurnMeta.get(batch.sessionId);
          const targetDataInstanceId = meta?.dataInstanceId;
          const evType: CanonicalEventType = batch.channel === 'assistant' ? 'message.assistant.delta' : 'thinking.delta';
          const payload = batch.channel === 'assistant'
            ? {
                text: batch.text,
                messageId: batch.messageId,
                parentToolUseId: batch.parentToolUseId,
                harnessId: batch.harnessId,
                actualModel: batch.actualModel,
              }
            : { text: batch.text };

          const task = enqueueSessionCommit(batch.sessionId, async () => {
            if (!active) return;
            try {
              await commitToData(batch.sessionId, targetDataInstanceId, {
                sessionId: batch.sessionId,
                events: [{ type: evType, turnId: batch.turnId, payload }],
                trace: { runtimeReceivedAt: batch.firstReceivedAt },
              });
            } catch {
              // Data plugin unavailable during delta flush: recorded via handle disconnect/data disable handler
            }
          });
          pendingDeltaBatches.set(batch.sessionId, task);
          void task.finally(() => {
            if (pendingDeltaBatches.get(batch.sessionId) === task) {
              pendingDeltaBatches.delete(batch.sessionId);
            }
          });
        },
      });

      const flushSessionDeltasAndWait = async (sessionId: string): Promise<void> => {
        deltaCoalescer.flushSession(sessionId);
        flushSessionToolDeltas(sessionId, false);
        const pending = pendingDeltaBatches.get(sessionId);
        if (pending) await pending.catch(() => {});
      };

      const drainSessionCommits = async (
        sessionId: string,
        timeoutMs = CONFIRMED_STOP_COMMIT_DRAIN_TIMEOUT_MS,
      ): Promise<void> => {
        const deadline = Date.now() + Math.max(1, timeoutMs);
        await Promise.resolve();
        await Promise.race([
          flushSessionDeltasAndWait(sessionId),
          new Promise<void>((r) => {
            const t = setTimeout(r, Math.max(1, deadline - Date.now()));
            t.unref?.();
          }),
        ]);
        while (Date.now() < deadline) {
          const pending = sessionCommitQueues.get(sessionId);
          if (!pending) break;
          let timedOut = false;
          await Promise.race([
            pending.catch(() => {}),
            new Promise<void>((r) => {
              const t = setTimeout(() => {
                timedOut = true;
                r();
              }, Math.max(1, deadline - Date.now()));
              t.unref?.();
            }),
          ]);
          if (timedOut) break;
          if (sessionCommitQueues.get(sessionId) === pending) break;
        }
      };

      const disposeEntryBounded = async (
        entry: LiveHandleEntry,
        timeoutMs = CONFIRMED_STOP_DISPOSE_TIMEOUT_MS,
      ): Promise<void> => {
        if (entry.disposed && liveHandles.get(entry.key) !== entry) return;
        const disposePromise = disposeLiveHandleEntry(entry).catch(() => {});
        let timer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([
          disposePromise,
          new Promise<void>((r) => {
            timer = setTimeout(r, timeoutMs);
            timer.unref?.();
          }),
        ]);
        if (timer) clearTimeout(timer);
      };

      const withSessionStartup = async <T>(sessionId: string, fn: () => Promise<T>): Promise<T> => {
        if (startingSessions.has(sessionId)) {
          throw new PluginApiError('E_CONFLICT', 'Session operation already in progress. Please retry in a moment.');
        }
        startingSessions.add(sessionId);
        try {
          return await fn();
        } finally {
          startingSessions.delete(sessionId);
        }
      };

      const handleDriverGeneration = (entry: LiveHandleEntry): string =>
        `${entry.providerRunId ?? 'local'}:${runtimeRunId}:${entry.generation}`;

      const disposeLiveHandleEntry = async (entry: LiveHandleEntry): Promise<void> => {
        if (entry.disposed) return;
        try { deps.requestPort.cancelSessionApprovals(entry.sessionId, 'driver_connection_stopped', undefined, handleDriverGeneration(entry)); } catch {}
        entry.disposed = true;
        if (liveHandles.get(entry.key) === entry) {
          liveHandles.delete(entry.key);
        }
        try { entry.unsubscribe(); } catch {}
        try { entry.pluginToolLease?.release(); } catch {}
        await entry.handle.dispose().catch(() => {});
      };

      const disposeLiveHandle = async (sessionId: string, harnessId: string): Promise<void> => {
        const entry = liveHandles.get(handleKey(sessionId, harnessId));
        if (entry) await disposeLiveHandleEntry(entry);
      };

      const disposeSessionHandles = async (sessionId: string): Promise<void> => {
        const targets = [...liveHandles.values()].filter((e) => e.sessionId === sessionId);
        await Promise.all(targets.map((e) => disposeLiveHandleEntry(e)));
      };

      const closeSessionsForHarness = async (harnessId: string): Promise<void> => {
        const targets = [...liveHandles.values()].filter((e) => e.harnessId === harnessId);
        await Promise.all(targets.map((e) => disposeLiveHandleEntry(e)));
      };

      const evictOldestIdleHandle = async (): Promise<void> => {
        let oldest: LiveHandleEntry | undefined;
        for (const entry of liveHandles.values()) {
          const meta = activeTurnMeta.get(entry.sessionId);
          if (meta && meta.harnessId === entry.harnessId) continue;
          if (!oldest || entry.lastUsedAt < oldest.lastUsedAt) oldest = entry;
        }
        if (oldest) await disposeLiveHandleEntry(oldest);
      };

      const steeringEnabled = (entry: LiveHandleEntry) =>
        Boolean(entry.adapter.capabilitiesV2?.supportsActiveSteering && entry.handle.steerTurn && !entry.disposed);

      const handleAdapterEvent = async (
        entry: LiveHandleEntry,
        rawEv: NormalizedAdapterEvent,
        opts?: { bypassNativeHold?: boolean; settledTurnOverride?: string },
      ): Promise<void> => {
        // Generation & handle-ownership fence: ignore callbacks from disposed or replaced handles
        if (!active || entry.disposed || liveHandles.get(entry.key) !== entry) return;
        const runtimeReceivedAt = Date.now();

        const sessionId = entry.sessionId;
        const eventHarnessId = entry.harnessId;
        const eventHarnessKind = entry.harnessKind;
        const ev = rawEv;
        const evTurnId = 'turnId' in ev && typeof ev.turnId === 'string' ? ev.turnId : undefined;

        const currentMeta = activeTurnMeta.get(sessionId);
        if (evTurnId && settledTurnIds.has(evTurnId) && !(opts?.bypassNativeHold && ev.type === 'turn.completed')) {
          return;
        }
        if (currentMeta && evTurnId && currentMeta.turnId !== evTurnId && ev.type !== 'usage.updated') {
          return;
        }
        if (!currentMeta && !opts?.bypassNativeHold && (
          ev.type === 'message.assistant.delta' ||
          ev.type === 'message.assistant.completed' ||
          ev.type === 'thinking.delta' ||
          ev.type === 'tool.call.started' ||
          ev.type === 'tool.call.completed' ||
          ev.type === 'turn.completed' ||
          ev.type === 'turn.failed' ||
          ev.type === 'turn.cancelled'
        )) {
          return;
        }

        const dataServiceRef = (() => {
          try {
            return resolveData(sessionId, entry.dataInstanceId);
          } catch {
            return null;
          }
        })();
        if (!dataServiceRef) {
          if (currentMeta) {
            pendingRecoveries.set(sessionId, {
              sessionId,
              turnId: currentMeta.turnId,
              runId: currentMeta.runId,
              dataInstanceId: entry.dataInstanceId,
              reason: `数据实例 ${entry.dataInstanceId} 不可用或已停用`,
              recordedAt: Date.now(),
            });
          }
          await disposeLiveHandleEntry(entry);
          return;
        }

        if (ev.type === 'message.assistant.delta') {
          const turnId = currentMeta?.turnId ?? ev.turnId;
          deltaCoalescer.push({
            sessionId,
            turnId,
            channel: 'assistant',
            text: ev.text,
            messageId: ev.messageId ?? null,
            parentToolUseId: ev.parentToolUseId ?? null,
            harnessId: currentMeta?.harnessId ?? eventHarnessId,
            actualModel: currentMeta?.actualModel ?? null,
            receivedAt: runtimeReceivedAt,
          });
          return;
        }

        if (ev.type === 'thinking.delta') {
          deltaCoalescer.push({
            sessionId,
            turnId: currentMeta?.turnId ?? ev.turnId,
            channel: 'thinking',
            text: ev.text,
            harnessId: currentMeta?.harnessId ?? eventHarnessId,
            receivedAt: runtimeReceivedAt,
          });
          return;
        }

        if (ev.type === 'tool.call.delta') {
          if (ev.outputDelta) deps.commandOutputHub.append(sessionId, ev.toolCallId, ev.outputDelta, 'stdout');
          if (currentMeta || opts?.bypassNativeHold) {
            pushToolDelta({
              sessionId,
              dataInstanceId: entry.dataInstanceId,
              turnId: currentMeta?.turnId ?? ev.turnId,
              toolCallId: ev.toolCallId,
              outputDelta: ev.outputDelta,
              diffDelta: ev.diffDelta,
              summary: ev.summary,
              command: ev.command,
              status: ev.status,
              receivedAt: runtimeReceivedAt,
            });
          }
          return;
        }

        if (ev.type === 'command.output.delta') {
          deps.commandOutputHub.append(sessionId, ev.toolCallId, ev.chunk, ev.stream ?? 'stdout');
          if (currentMeta || opts?.bypassNativeHold) {
            pushToolDelta({
              sessionId,
              dataInstanceId: entry.dataInstanceId,
              turnId: currentMeta?.turnId ?? ev.turnId,
              toolCallId: ev.toolCallId,
              outputDelta: ev.chunk,
              receivedAt: runtimeReceivedAt,
            });
          }
          return;
        }

        if (ev.type === 'tool.call.completed') {
          flushToolDeltaKey(toolDeltaKey(sessionId, ev.toolCallId));
          persistedToolDeltaChars.delete(toolDeltaKey(sessionId, ev.toolCallId));
        }

        if (ev.type === 'model.confirmed') {
          entry.lastConfirmedConfig = {
            ...(entry.lastConfirmedConfig ?? {}),
            actualModel: ev.actualModel,
            model: ev.actualModel,
          };
        } else if (ev.type === 'config.confirmed') {
          entry.lastConfirmedConfig = {
            model: ev.model ?? null,
            thoughtLevel: ev.thoughtLevel ?? null,
            modeId: ev.modeId ?? null,
            permissionEnforcement: ev.permissionEnforcement ?? 'native',
          };
          const current = (await findSessionWithProvider(deps.getPluginManager(), sessionId))?.session;
          if (current) {
            const policy = deps.getPluginManager().resolveCapabilityBinding('approval.policy.v1', { sessionId, workspaceId: current.workspaceId });
            await deps.requestPort.recordMode({ sessionId, requested: entry.requestedPermissionMode,
              policyInstanceId: policy.instanceId ?? null, policyRevision: null,
              status: ev.permissionEnforcement === 'client_guard' ? 'policy_handled' : 'applied',
              execution: ev.permissionEnforcement === 'client_guard' ? 'per_request_policy' : 'driver',
              driverRequested: { permissionMode: entry.requestedPermissionMode }, driverAccepted: { modeId: ev.modeId ?? null, permissionEnforcement: ev.permissionEnforcement ?? 'native' } });
          }

        }

        // Flush any buffered deltas before non-delta boundary events
        if (
          ev.type === 'turn.started' ||
          ev.type === 'turn.completed' ||
          ev.type === 'turn.cancelled' ||
          ev.type === 'turn.failed' ||
          ev.type === 'message.assistant.completed' ||
          ev.type === 'thinking.completed' ||
          ev.type === 'tool.call.started' ||
          ev.type === 'tool.call.completed' ||
          ev.type === 'turn_block.ext'
        ) {
          deltaCoalescer.flushSession(sessionId);
          flushSessionToolDeltas(
            sessionId,
            ev.type === 'turn.completed' || ev.type === 'turn.cancelled' || ev.type === 'turn.failed',
          );
        }

        await enqueueSessionCommit(sessionId, async () => {
          if (!active || entry.disposed || liveHandles.get(entry.key) !== entry) return;

          const latestRes = await dataServiceRef.service.getSession({ sessionId });
          if (!latestRes.ok || !latestRes.value.session) return;
          const sessionDto = latestRes.value.session;
          const sessionModel = toSessionModel(sessionDto);
          const meta = activeTurnMeta.get(sessionId);
          if (meta && evTurnId && meta.turnId !== evTurnId && ev.type !== 'usage.updated') return;

          const activeTurnHarness = meta?.harnessId ?? eventHarnessId;
          const activeTurnModel = meta?.model ?? sessionDto.model;
          const activeTurnActualModel = meta?.actualModel ?? sessionDto.actualModel ?? null;

          switch (ev.type) {
            case 'native_session_ready': {
              const bindingRes = await dataServiceRef.service.getHarnessBinding({
                sessionId,
                harnessId: eventHarnessId,
              });
              const prevBinding = bindingRes.ok ? bindingRes.value.binding : null;
              await commitToData(sessionId, entry.dataInstanceId, {
                sessionId,
                ...(sessionDto.harnessId === eventHarnessId
                  ? { sessionPatch: { nativeSessionId: ev.nativeSessionId } }
                  : {}),
                ...(sessionDto.harnessId === eventHarnessId && sessionDto.nativeSessionId !== null &&
                    sessionDto.nativeSessionId !== ev.nativeSessionId
                  ? { events: [clearContextSnapshot(eventHarnessId, sessionDto.usage)] }
                  : {}),
                bindingUpsert: {
                  sessionId,
                  harnessId: eventHarnessId,
                  harnessKind: eventHarnessKind,
                  nativeSessionId: ev.nativeSessionId,
                  lastModel: prevBinding?.lastModel ?? sessionDto.model,
                  lastActualModel: prevBinding?.lastActualModel ?? sessionDto.actualModel ?? null,
                  lastEffort: prevBinding?.lastEffort ?? sessionDto.reasoningEffort,
                  syncedUpToSeq: prevBinding?.nativeSessionId === ev.nativeSessionId ? prevBinding.syncedUpToSeq : 0,
                  driverUsed: prevBinding?.nativeSessionId === ev.nativeSessionId ? prevBinding.driverUsed ?? null : null,
                  updatedAt: Date.now(),
                },
              });
              break;
            }

            case 'model.confirmed': {
              if (meta && meta.harnessId === eventHarnessId) meta.actualModel = ev.actualModel;
              entry.lastConfirmedConfig = {
                ...(entry.lastConfirmedConfig ?? {}),
                actualModel: ev.actualModel,
                model: ev.actualModel,
              };
              const bindingRes = await dataServiceRef.service.getHarnessBinding({
                sessionId,
                harnessId: eventHarnessId,
              });
              const prevBinding = bindingRes.ok ? bindingRes.value.binding : null;
              await commitToData(sessionId, entry.dataInstanceId, {
                sessionId,
                ...(sessionDto.harnessId === eventHarnessId
                  ? {
                      sessionPatch: {
                        actualModel: ev.actualModel,
                        modelReroutedReason: ev.reroutedFrom
                          ? ev.reason || `请求 ${ev.reroutedFrom}，实际使用 ${ev.actualModel}`
                          : null,
                      },
                    }
                  : {}),
                bindingUpsert: {
                  sessionId,
                  harnessId: eventHarnessId,
                  harnessKind: eventHarnessKind,
                  nativeSessionId: prevBinding?.nativeSessionId ?? null,
                  lastModel: prevBinding?.lastModel ?? sessionDto.model,
                  lastActualModel: ev.actualModel,
                  lastEffort: prevBinding?.lastEffort ?? sessionDto.reasoningEffort,
                  syncedUpToSeq: prevBinding?.syncedUpToSeq ?? 0,
                  driverUsed: prevBinding?.driverUsed ?? null,
                  updatedAt: Date.now(),
                },
                events: [
                  {
                    type: 'session.model_confirmed',
                    turnId: meta?.turnId ?? null,
                    payload: {
                      harnessId: eventHarnessId,
                      harnessKind: eventHarnessKind,
                      actualModel: ev.actualModel,
                      reroutedFrom: ev.reroutedFrom ?? null,
                      reason: ev.reason ?? null,
                    },
                  },
                ],
              });
              break;
            }

            case 'config.confirmed': {
              entry.lastConfirmedConfig = {
                model: ev.model ?? null,
                thoughtLevel: ev.thoughtLevel ?? null,
                modeId: ev.modeId ?? null,
                permissionEnforcement: ev.permissionEnforcement ?? 'native',
                actualModel: ev.model ?? entry.lastConfirmedConfig?.actualModel ?? null,
              };
              await commitToData(sessionId, entry.dataInstanceId, {
                sessionId,
                events: [
                  {
                    type: 'session.config_confirmed',
                    turnId: meta?.turnId ?? null,
                    payload: {
                      harnessId: eventHarnessId,
                      model: ev.model ?? null,
                      thoughtLevel: ev.thoughtLevel ?? null,
                      availableThoughtLevels: ev.availableThoughtLevels ?? [],
                      modeId: ev.modeId ?? null,
                      permissionEnforcement: ev.permissionEnforcement ?? 'native',
                      tierName: ev.tierName ?? null,
                    },
                  },
                ],
              });
              break;
            }

            case 'commands.updated': {
              await commitToData(sessionId, entry.dataInstanceId, {
                sessionId,
                events: [
                  {
                    type: 'session.commands_updated',
                    turnId: meta?.turnId ?? null,
                    payload: {
                      harnessId: eventHarnessId,
                      commands: ev.commands,
                    },
                  },
                ],
              });
              break;
            }

            case 'session.title_updated': {
              const nextTitle = ev.title.trim().slice(0, 160);
              if (nextTitle && sessionDto.title.includes('·')) {
                await commitToData(sessionId, entry.dataInstanceId, {
                  sessionId,
                  sessionPatch: { title: nextTitle },
                  events: [
                    {
                      type: 'session.title_updated',
                      turnId: meta?.turnId ?? null,
                      payload: { title: nextTitle, harnessId: eventHarnessId },
                    },
                  ],
                });
              }
              break;
            }

            case 'turn.started': {
              const startedAt = Date.now();
              let contMeta: ActiveTurnMeta | undefined;
              if (ev.continuation && !meta) {
                const contRunId = `run_${crypto.randomBytes(6).toString('hex')}`;
                generationCounter += 1;
                contMeta = {
                  runId: contRunId,
                  turnId: ev.turnId,
                  harnessId: eventHarnessId,
                  harnessKind: eventHarnessKind,
                  model: activeTurnModel,
                  actualModel: activeTurnActualModel,
                  advanceWatermark: false,
                  dataInstanceId: entry.dataInstanceId,
                  turnGeneration: generationCounter,
                  startedAt,
                  settled: false,
                };

              }
              await commitToData(sessionId, entry.dataInstanceId, {
                sessionId,
                ...(sessionDto.status !== 'running' ? { sessionPatch: { status: 'running' } } : {}),
                ...(contMeta
                  ? {
                      runStart: {
                        runId: contMeta.runId,
                        sessionId,
                        turnId: ev.turnId,
                        instanceId: eventHarnessId,
                        driverId: eventHarnessKind,
                        model: activeTurnModel,
                        status: 'running',
                        startedAt,
                      },
                    }
                  : {}),
                events: [
                  {
                    type: 'turn.started',
                    turnId: ev.turnId,
                    payload: {
                      supportsActiveSteering: steeringEnabled(entry),
                      harnessId: eventHarnessId,
                      harnessKind: eventHarnessKind,
                      model: activeTurnModel,
                      actualModel: activeTurnActualModel,
                    },
                  },
                  ...(sessionDto.status !== 'running'
                    ? [{ type: 'session.status', turnId: null, payload: { status: 'running' } }]
                    : []),
                ],
              });
              if (contMeta) activeTurnMeta.set(sessionId, contMeta);
              break;
            }

            case 'message.assistant.completed': {
              const msgId = ev.messageId ?? `${ev.turnId}:assistant:${crypto.randomBytes(3).toString('hex')}`;
              const itemId = `msg:${msgId}`;
              const now = Date.now();
              await commitToData(sessionId, entry.dataInstanceId, {
                sessionId,
                trace: { runtimeReceivedAt },
                events: [
                  {
                    type: 'message.assistant.completed',
                    turnId: ev.turnId,
                    payload: {
                      text: ev.text,
                      messageId: msgId,
                      parentToolUseId: ev.parentToolUseId ?? null,
                      harnessId: activeTurnHarness,
                      harnessKind: eventHarnessKind,
                      actualModel: activeTurnActualModel,
                    },
                  },
                ],
                turnItems: [
                  {
                    itemId,
                    schemaVersion: 2,
                    turnId: ev.turnId,
                    instanceId: activeTurnHarness,
                    driverId: eventHarnessKind,
                    blockType: 'assistant_text',
                    status: 'completed',
                    title: 'Assistant',
                    textBody: ev.text.slice(0, MAX_TURN_ITEM_TEXT_CHARS),
                    payload: {
                      messageId: msgId,
                      parentToolUseId: ev.parentToolUseId ?? null,
                      actualModel: activeTurnActualModel,
                    },
                    outputOmitted: false,
                    omittedBytes: 0,
                    createdAt: now,
                    updatedAt: now,
                  },
                ],
              });
              break;
            }

            case 'thinking.completed': {
              const now = Date.now();
              await commitToData(sessionId, entry.dataInstanceId, {
                sessionId,
                events: [
                  {
                    type: 'thinking.completed',
                    turnId: ev.turnId,
                    payload: { text: ev.text, harnessId: activeTurnHarness },
                  },
                ],
                turnItems: ev.text.trim()
                  ? [
                      {
                        itemId: `${ev.turnId}:thinking:${crypto.randomBytes(3).toString('hex')}`,
                        schemaVersion: 2,
                        turnId: ev.turnId,
                        instanceId: activeTurnHarness,
                        driverId: eventHarnessKind,
                        blockType: 'reasoning',
                        status: 'completed',
                        title: 'Thinking',
                        textBody: ev.text.slice(0, MAX_TURN_ITEM_TEXT_CHARS),
                        payload: {},
                        outputOmitted: false,
                        omittedBytes: 0,
                        createdAt: now,
                        updatedAt: now,
                      },
                    ]
                  : [],
              });
              break;
            }

            case 'tool.call.started': {
              const now = Date.now();
              await commitToData(sessionId, entry.dataInstanceId, {
                sessionId,
                trace: { runtimeReceivedAt },
                events: [
                  {
                    type: 'tool.call.started',
                    turnId: ev.turnId,
                    payload: {
                      toolCallId: ev.toolCallId,
                      toolName: ev.toolName,
                      toolKind: ev.toolKind,
                      summary: ev.summary,
                      input: ev.input ?? null,
                      parentToolUseId: ev.parentToolUseId ?? null,
                      harnessId: activeTurnHarness,
                    },
                  },
                ],
                turnItems: [
                  {
                    itemId: `tool:${ev.toolCallId}`,
                    schemaVersion: 2,
                    turnId: ev.turnId,
                    instanceId: activeTurnHarness,
                    driverId: eventHarnessKind,
                    blockType: ev.toolKind === 'shell' ? 'command_execution' : 'tool_call',
                    status: 'running',
                    title: ev.toolName,
                    textBody: ev.summary,
                    payload: {
                      toolCallId: ev.toolCallId,
                      toolName: ev.toolName,
                      toolKind: ev.toolKind,
                      summary: ev.summary,
                      input: ev.input ?? null,
                      parentToolUseId: ev.parentToolUseId ?? null,
                    },
                    outputOmitted: false,
                    omittedBytes: 0,
                    createdAt: now,
                    updatedAt: now,
                  },
                ],
              });
              break;
            }

            case 'tool.call.completed': {
              deps.commandOutputHub.complete(sessionId, ev.toolCallId);
              const hubSnap = deps.commandOutputHub.getSnapshot(sessionId, ev.toolCallId);
              const rawOutput = (ev.output !== undefined && ev.output !== '' ? ev.output : undefined) ?? hubSnap?.text ?? null;
              const outputBytes = rawOutput ? Buffer.byteLength(rawOutput, 'utf8') : 0;
              const existingRes = await dataServiceRef.service.getTurnItem({
                sessionId,
                itemId: `tool:${ev.toolCallId}`,
              });
              const existingItem = existingRes.ok ? existingRes.value?.item ?? null : null;
              const resolvedTitle =
                ev.toolName && ev.toolName !== 'tool'
                  ? ev.toolName
                  : (existingItem?.title || ev.toolName || 'tool');
              const outputOmitted = Boolean(rawOutput && rawOutput.length > MAX_STORED_TOOL_OUTPUT_CHARS);
              const storedOutput = outputOmitted && rawOutput
                ? rawOutput.slice(0, MAX_STORED_TOOL_OUTPUT_CHARS)
                : rawOutput;
              const turnItemBody = rawOutput
                ? rawOutput.slice(0, MAX_TURN_ITEM_TEXT_CHARS)
                : existingItem?.textBody ?? '';
              const hasRawCommandEvidence =
                Object.prototype.hasOwnProperty.call(ev, 'commandEvidence') &&
                ev.commandEvidence !== undefined;
              const commandEvidence = hasRawCommandEvidence
                ? parseCommandEvidence(ev.commandEvidence)
                : undefined;
              const commandEvidenceRejected = hasRawCommandEvidence && !commandEvidence;
              const now = Date.now();
              await commitToData(sessionId, entry.dataInstanceId, {
                sessionId,
                trace: { runtimeReceivedAt },
                events: [
                  {
                    type: 'tool.call.completed',
                    turnId: ev.turnId,
                    payload: {
                      toolCallId: ev.toolCallId,
                      toolName: resolvedTitle,
                      status: ev.status,
                      output: storedOutput,
                      diff: ev.diff ?? null,
                      outputOmitted,
                      omittedBytes: outputOmitted ? outputBytes : 0,
                      harnessId: activeTurnHarness,
                      ...(commandEvidence ? { commandEvidence } : {}),
                      ...(commandEvidenceRejected ? { commandEvidenceRejected: true } : {}),
                    },
                  },
                ],
                turnItems: [
                  {
                    itemId: `tool:${ev.toolCallId}`,
                    schemaVersion: 2,
                    turnId: ev.turnId,
                    ...(existingItem ? { seq: existingItem.seq } : {}),
                    instanceId: activeTurnHarness,
                    driverId: eventHarnessKind,
                    blockType: existingItem?.blockType ?? 'tool_call',
                    status: ev.status === 'error' ? 'error' : ev.status === 'cancelled' ? 'cancelled' : 'completed',
                    title: resolvedTitle,
                    textBody: turnItemBody,
                    payload: {
                      ...(existingItem?.payload ?? {}),
                      toolCallId: ev.toolCallId,
                      toolName: resolvedTitle,
                      status: ev.status,
                      diff: ev.diff ?? null,
                      ...(commandEvidence ? { commandEvidence } : {}),
                    },
                    outputOmitted,
                    omittedBytes: outputOmitted ? outputBytes : 0,
                    createdAt: existingItem?.createdAt ?? now,
                    updatedAt: now,
                  },
                ],
              });
              break;
            }

            case 'usage.updated': {
              // This host-private report contract is implemented only by the
              // two bundled wire decoders below; plugin usage remains aggregate.
              const hasNativeContextSource =
                (eventHarnessKind === 'agy' && entry.providerPluginId === 'core.harness.agy') ||
                (eventHarnessKind === 'codex' && entry.providerPluginId === 'core.harness.codex');
              const raw = hasNativeContextSource ? ev.contextReport : undefined;
              const report = raw ? readNativeContextReport(raw.nativeSessionId, raw.contextTokens, raw.modelContextWindow) : null;
              const contextSnapshot =
                report && evTurnId && meta && meta.turnId === evTurnId &&
                meta.harnessId === eventHarnessId && sessionDto.harnessId === eventHarnessId &&
                meta.model === sessionDto.model && meta.actualModel === (sessionDto.actualModel ?? null) &&
                report.nativeSessionId === entry.handle.nativeSessionId && report.nativeSessionId === sessionDto.nativeSessionId
                  ? { ...report, harnessId: eventHarnessId, requestedModel: meta.model, actualModel: meta.actualModel }
                  : null;
              // Snapshot intentionally does not read the legacy aggregate below.
              const prev = sessionDto.usage;
              const merged = {
                inputTokens: Math.max(ev.usage.inputTokens, (prev?.inputTokens ?? 0) + ev.usage.inputTokens),
                outputTokens: Math.max(ev.usage.outputTokens, (prev?.outputTokens ?? 0) + ev.usage.outputTokens),
                cachedTokens:
                  ev.usage.cachedTokens !== undefined
                    ? (prev?.cachedTokens ?? 0) + ev.usage.cachedTokens
                    : prev?.cachedTokens,
                ...(ev.usage.contextTokens !== undefined || prev?.contextTokens !== undefined
                  ? { contextTokens: ev.usage.contextTokens ?? prev?.contextTokens }
                  : {}),
                ...(ev.usage.modelContextWindow !== undefined || prev?.modelContextWindow !== undefined
                  ? { modelContextWindow: ev.usage.modelContextWindow ?? prev?.modelContextWindow }
                  : {}),
                costUsd:
                  ev.usage.costUsd !== undefined
                    ? Number(((prev?.costUsd ?? 0) + ev.usage.costUsd).toFixed(6))
                    : prev?.costUsd,
              };
              if (meta && (!evTurnId || meta.turnId === evTurnId) && meta.harnessId === eventHarnessId) {
                const prevTurn = meta.turnUsage;
                const nextCached =
                  ev.usage.cachedTokens !== undefined
                    ? (prevTurn?.cachedTokens ?? 0) + ev.usage.cachedTokens
                    : prevTurn?.cachedTokens;
                const nextCost =
                  ev.usage.costUsd !== undefined
                    ? Number(((prevTurn?.costUsd ?? 0) + ev.usage.costUsd).toFixed(6))
                    : prevTurn?.costUsd;
                meta.turnUsage = {
                  inputTokens: (prevTurn?.inputTokens ?? 0) + ev.usage.inputTokens,
                  outputTokens: (prevTurn?.outputTokens ?? 0) + ev.usage.outputTokens,
                  ...(nextCached !== undefined ? { cachedTokens: nextCached } : {}),
                  ...(ev.usage.contextTokens !== undefined || prevTurn?.contextTokens !== undefined
                    ? { contextTokens: ev.usage.contextTokens ?? prevTurn?.contextTokens }
                    : {}),
                  ...(ev.usage.modelContextWindow !== undefined || prevTurn?.modelContextWindow !== undefined
                    ? { modelContextWindow: ev.usage.modelContextWindow ?? prevTurn?.modelContextWindow }
                    : {}),
                  ...(nextCost !== undefined ? { costUsd: nextCost } : {}),
                };
              }
              if (typeof ev.usage.contextTokens === 'number' && ev.usage.contextTokens > 0) {
                const prevCtx = entry.lastContextTokens ?? prev?.contextTokens;
                if (
                  eventHarnessKind === 'agy' &&
                  typeof prevCtx === 'number' &&
                  prevCtx >= 50_000 &&
                  ev.usage.contextTokens <= prevCtx * 0.6
                ) {
                  // AGY performed an in-session context compaction; refresh the ACP handle + MCP lease next turn
                  // so harnessmate_session_tools stays attached after compaction.
                  entry.mcpRefreshPending = true;
                }
                entry.lastContextTokens = ev.usage.contextTokens;
              }
              await commitToData(sessionId, entry.dataInstanceId, {
                sessionId,
                sessionPatch: { usage: merged },
                events: [
                  {
                    type: 'usage.updated',
                    turnId: ev.turnId ?? null,
                    payload: {
                      usage: merged, harnessId: eventHarnessId, contextSnapshot,
                      // Keep the additive report alongside the session snapshot for per-turn accounting.
                      delta: {
                        inputTokens: ev.usage.inputTokens, outputTokens: ev.usage.outputTokens,
                        cachedTokens: ev.usage.cachedTokens, costUsd: ev.usage.costUsd,
                      },
                    },
                  },
                ],
              });
              break;
            }

            case 'diagnostic.log': {
              await commitToData(sessionId, entry.dataInstanceId, {
                sessionId,
                events: [
                  {
                    type: 'diagnostic.log',
                    turnId: null,
                    payload: {
                      level: ev.level,
                      stream: ev.stream,
                      message: ev.message,
                      harnessId: eventHarnessId,
                    },
                  },
                ],
              });
              break;
            }

            case 'turn_block.ext': {
              const now = Date.now();
              await commitToData(sessionId, entry.dataInstanceId, {
                sessionId,
                turnItems: [
                  {
                    itemId: ev.itemId,
                    schemaVersion: 2,
                    turnId: ev.turnId,
                    seq: sessionDto.lastSeq,
                    instanceId: activeTurnHarness,
                    driverId: eventHarnessKind,
                    blockType: ev.blockType,
                    status: ev.status ?? 'completed',
                    title: ev.title,
                    textBody: ev.fallbackSummary,
                    payload: ev.payload,
                    outputOmitted: false,
                    omittedBytes: 0,
                    createdAt: now,
                    updatedAt: now,
                  },
                ],
              });
              break;
            }

            case 'approval.requested': {
              if (meta?.interrupting && typeof entry.handle.interruptConfirmed === 'function') {
                break;
              }
              if (entry.strictReadOnly) {
                await entry.handle.resolveApproval(ev.nativeRequestId, 'deny', 'Read-only delegation').catch(() => {});
                break;
              }
              const inferredKind =
                ev.kind ??
                (ev.toolKind === 'file_edit'
                  ? 'file_change_approval'
                  : ev.toolKind === 'mcp'
                    ? 'mcp_tool_approval'
                    : 'command_approval');
              const supportedDecisions =
                (ev.supportedDecisions ??
                  entry.adapter.capabilitiesV2?.supportedApprovalDecisions ??
                  ['allow_once', 'deny']) as ApprovalDecision[];
              const driverGeneration = handleDriverGeneration(entry);
              const approval = deps.requestPort.createAndEmitApproval({
                session: sessionModel,
                harnessId: eventHarnessId,
                turnId: ev.turnId ?? null,
                nativeRequestId: ev.nativeRequestId,
                kind: inferredKind,
                toolName: ev.toolName,
                toolKind: ev.toolKind,
                summary: ev.summary,
                input: inferredKind === 'secret_request' ? {} : ((ev.input as Record<string, unknown> | undefined) ?? undefined),
                diffPreview: ev.diffPreview,
                riskLevel: ev.riskLevel,
                supportedDecisions,
                questionSpec: ev.questionSpec ?? null,
                secretSpec: ev.secretSpec ?? null,
                driverGeneration,
                providerInstanceId: entry.providerInstanceId,
                deliver: async input => {
                  if (entry.disposed || liveHandles.get(entry.key) !== entry || !entry.nativeToGlobalApprovalId.has(ev.nativeRequestId)) return 'unavailable';
                  entry.nativeToGlobalApprovalId.delete(ev.nativeRequestId);
                  if (input.secretValue !== undefined && input.decision !== 'deny') {
                    if (!entry.handle.resolveSecret) return 'unavailable';
                    await entry.handle.resolveSecret(ev.nativeRequestId, input.secretValue);
                  } else if (input.questionAnswer && input.decision !== 'deny' && entry.handle.resolveQuestion) {
                    await entry.handle.resolveQuestion(ev.nativeRequestId, input.questionAnswer);
                  } else await entry.handle.resolveApproval(ev.nativeRequestId, input.decision ?? 'deny', input.comment);
                  return 'acknowledged';
                },
              });
              if (approval.status !== 'pending' && !entry.nativeToGlobalApprovalId.has(ev.nativeRequestId)) {
                const msg = `[session-runtime] 审批请求发生幂等冲突或未进入 pending 状态 (nativeRequestId=${ev.nativeRequestId}, driverGeneration=${driverGeneration}, approvalId=${approval.id}, status=${approval.status})`;
                console.warn(msg);
                await commitToData(sessionId, entry.dataInstanceId, {
                  sessionId,
                  events: [
                    {
                      type: 'diagnostic.log',
                      turnId: ev.turnId ?? null,
                      payload: {
                        level: 'error',
                        stream: 'protocol',
                        message: msg,
                      },
                    },
                  ],
                });
                break;
              }
              entry.nativeToGlobalApprovalId.set(ev.nativeRequestId, approval.id);
              deps.collabPort.notifyOrchestratorChildApproval(sessionModel.id, approval.id, approval.toolName);
              break;
            }

            case 'approval.withdrawn': {
              const requestId = entry.nativeToGlobalApprovalId.get(ev.nativeRequestId);
              if (requestId) {
                entry.nativeToGlobalApprovalId.delete(ev.nativeRequestId);
                deps.requestPort.withdrawRequest?.(sessionId, requestId);
              }
              break;
            }

            case 'turn.completed': {
              const nativeScope = {
                sessionId,
                driverProviderInstanceId: entry.providerInstanceId,
              };
              if (!opts?.bypassNativeHold && eventHarnessKind === 'agy' && deps.nativePort.isEnabled(nativeScope)) {
                const settlement = deps.nativePort.decideTurnSettlement(
                  ev.turnId,
                  entry.nativeBinding ?? null,
                  nativeScope,
                );
                if (settlement?.kind === 'held') {
                  break;
                }
                if (deps.nativePort.isNativeLifecycleEnabled(nativeScope) && meta && meta.turnId !== ev.turnId) {
                  break;
                }
              }
              if (meta?.settled || settledTurnIds.has(ev.turnId)) break;
              if (meta) meta.settled = true;
              recordSettledTurn(ev.turnId);
              const bindingRes = await dataServiceRef.service.getHarnessBinding({
                sessionId,
                harnessId: eventHarnessId,
              });
              const prevBinding = bindingRes.ok ? bindingRes.value.binding : null;
              const now = Date.now();
              const commitOut = await commitToData(sessionId, entry.dataInstanceId, {
                sessionId,
                trace: { runtimeReceivedAt },
                sessionPatch: { status: 'idle', ...(meta?.consumedFullLedger ? { contextSyncMode: 'auto' } : {}) },
                ...(meta
                  ? {
                      runFinish: {
                        runId: meta.runId,
                        status: 'completed',
                        ...(meta.turnUsage ? { usage: meta.turnUsage } : {}),
                        endedAt: now,
                      },
                    }
                  : {}),
                settleRunningItemsStatus: 'completed',
                events: [
                  {
                    type: 'turn.completed',
                    turnId: ev.turnId,
                    payload: {
                      stopReason: ev.stopReason ?? 'end_turn',
                      ...(ev.nativeTurnId ? { nativeTurnId: ev.nativeTurnId } : {}),
                      ...(ev.nativeThreadId ? { nativeThreadId: ev.nativeThreadId } : {}),
                      harnessId: eventHarnessId,
                      harnessKind: eventHarnessKind,
                      model: activeTurnModel,
                      actualModel: activeTurnActualModel,
                    },
                  },
                  {
                    type: 'session.status',
                    payload: { status: 'idle' },
                  },
                ],
                ...(meta?.requestId && meta.requestHash
                  ? {
                      turnReceipt: {
                        sessionId,
                        requestId: meta.requestId,
                        requestHash: meta.requestHash,
                        turnId: meta.turnId,
                        runId: meta.runId,
                        status: 'completed',
                        runtimeInstanceId,
                        runtimeRunId,
                        createdAt: meta.startedAt,
                        updatedAt: now,
                      },
                    }
                  : {}),
              });
              deps.requestPort.expireSessionApprovals(sessionId, (expired) => {
                entry.nativeToGlobalApprovalId.delete(expired.nativeRequestId);
                void entry.handle.resolveApproval(expired.nativeRequestId, 'deny', '轮次已结束').catch(() => {});
              });
              const completedEv = commitOut.committedEvents[0];
              if (completedEv) {
                await dataServiceRef.service.upsertHarnessBinding({
                  binding: {
                    sessionId,
                    harnessId: eventHarnessId,
                    harnessKind: eventHarnessKind,
                    nativeSessionId: prevBinding?.nativeSessionId ?? sessionDto.nativeSessionId,
                    lastModel: activeTurnModel,
                    lastActualModel: activeTurnActualModel,
                    lastEffort: sessionDto.reasoningEffort,
                    // Results can arrive while this turn is running. Only acknowledge the
                    // input boundary, never the entire range through completion.
                    syncedUpToSeq: meta?.advanceWatermark !== false
                      ? meta?.coveredThrough ?? completedEv.seq : prevBinding?.syncedUpToSeq ?? 0,
                    driverUsed: meta?.handoffDriver ?? prevBinding?.driverUsed ?? null,
                    updatedAt: Date.now(),
                  },
                });
              }
              if (meta) meta.terminalStatus = 'completed';
              activeTurnMeta.delete(sessionId);
              if (meta) {
                void deps.collabPort.capturePostTurnCheckpoint({
                  session: sessionModel,
                  turnSeq: meta.turnSeq,
                  preTurnTreeSha: meta.preTurnTreeSha,
                  maintenance: meta.maintenance,
                }).then((ckpt) => {
                  if (!ckpt) return;
                  void enqueueSessionCommit(sessionId, async () => {
                    await commitToData(sessionId, entry.dataInstanceId, {
                      sessionId,
                      events: [
                        {
                          type: 'checkpoint.captured',
                          turnId: ev.turnId,
                          payload: {
                            checkpoint: ckpt,
                            phase: ckpt.phase,
                            turnSeq: ckpt.turnSeq,
                            filesChanged: ckpt.filesChanged,
                            insertions: ckpt.insertions,
                            deletions: ckpt.deletions,
                          },
                        },
                      ],
                      turnItems: [
                        {
                          itemId: `${ev.turnId}:checkpoint:${ckpt.checkpointId}`,
                          schemaVersion: 2,
                          turnId: ev.turnId,
                          instanceId: meta.harnessId,
                          driverId: meta.harnessKind,
                          blockType: 'checkpoint_marker',
                          status: 'completed',
                          title: `检查点 · Turn #${ckpt.turnSeq}`,
                          textBody: `+${ckpt.insertions} -${ckpt.deletions} · ${ckpt.filesChanged} 个文件变更`,
                          payload: {
                            checkpointId: ckpt.checkpointId,
                            turnSeq: ckpt.turnSeq,
                            phase: ckpt.phase,
                            gitRef: ckpt.gitRef,
                            treeSha: ckpt.treeSha,
                          },
                          outputOmitted: false,
                          omittedBytes: 0,
                          createdAt: Date.now(),
                          updatedAt: Date.now(),
                        },
                      ],
                    }).catch(() => {});
                  });
                }).catch(() => {});
              }
              if (meta?.reloadHandle) void disposeLiveHandleEntry(entry);
              deps.collabPort.notifyOrchestratorTurnCompleted(sessionId);
              deps.collabPort.notifyOrchestratorParentIdle(sessionId);
              deps.collabPort.notifyAttention({
                kind: 'turn_completed',
                sessionId,
                sessionTitle: sessionDto.title,
                harnessId: eventHarnessId,
                summary: `Turn completed (${eventHarnessId})`,
                timestamp: Date.now(),
              });
              break;
            }

            case 'turn.cancelled': {
              if (meta?.settled || settledTurnIds.has(ev.turnId)) break;
              if (meta) meta.settled = true;
              recordSettledTurn(ev.turnId);
              const now = Date.now();
              await commitToData(sessionId, entry.dataInstanceId, {
                sessionId,
                sessionPatch: { status: 'idle' },
                ...(meta
                  ? {
                      runFinish: {
                        runId: meta.runId,
                        status: 'cancelled',
                        ...(meta.turnUsage ? { usage: meta.turnUsage } : {}),
                        endedAt: now,
                      },
                    }
                  : {}),
                settleRunningItemsStatus: 'interrupted',
                events: [
                  {
                    type: 'turn.cancelled',
                    turnId: ev.turnId,
                    payload: { harnessId: eventHarnessId, harnessKind: eventHarnessKind },
                  },
                  {
                    type: 'session.status',
                    payload: { status: 'idle' },
                  },
                ],
                ...(meta?.requestId && meta.requestHash
                  ? {
                      turnReceipt: {
                        sessionId,
                        requestId: meta.requestId,
                        requestHash: meta.requestHash,
                        turnId: meta.turnId,
                        runId: meta.runId,
                        status: 'cancelled',
                        runtimeInstanceId,
                        runtimeRunId,
                        createdAt: meta.startedAt,
                        updatedAt: now,
                      },
                    }
                  : {}),
              });
              deps.requestPort.cancelSessionApprovals(sessionId, '轮次已取消', (denied) => {
                entry.nativeToGlobalApprovalId.delete(denied.nativeRequestId);
                void entry.handle.resolveApproval(denied.nativeRequestId, 'deny', '轮次已取消').catch(() => {});
              });
              if (meta) meta.terminalStatus = 'cancelled';
              activeTurnMeta.delete(sessionId);
              if (meta?.reloadHandle) void disposeLiveHandleEntry(entry);
              deps.collabPort.notifyOrchestratorTurnCancelled(sessionId);
              deps.collabPort.notifyOrchestratorParentIdle(sessionId);
              break;
            }

            case 'turn.failed': {
              if (meta?.settled || settledTurnIds.has(ev.turnId)) break;
              if (meta) meta.settled = true;
              recordSettledTurn(ev.turnId);
              const failureClass = ev.failureClass || classifyTerminalFailure(ev.code, ev.message);
              const cooldownResetsAt = FAILOVER_TRIGGER_CLASSES.has(failureClass)
                ? deps.collabPort.recordFailoverFailure(sessionId, eventHarnessId, failureClass, ev.resetAt ?? undefined)
                : (ev.resetAt ?? null);
              const now = Date.now();
              const resetBrokenNativeBinding =
                ev.code === 'invalid_thinking_signature' || ev.code === 'invalid_encrypted_content';
              if (resetBrokenNativeBinding && meta) {
                meta.reloadHandle = true;
              }
              await commitToData(sessionId, entry.dataInstanceId, {
                sessionId,
                sessionPatch: {
                  status: 'error',
                  ...(resetBrokenNativeBinding && sessionDto.harnessId === eventHarnessId
                    ? { nativeSessionId: null }
                    : {}),
                },
                ...(resetBrokenNativeBinding
                  ? {
                      bindingUpsert: {
                        sessionId,
                        harnessId: eventHarnessId,
                        harnessKind: eventHarnessKind,
                        nativeSessionId: null,
                        lastModel: activeTurnModel,
                        lastActualModel: null,
                        lastEffort: sessionDto.reasoningEffort,
                        syncedUpToSeq: 0,
                        driverUsed: null,
                        updatedAt: now,
                      },
                    }
                  : {}),
                ...(meta
                  ? {
                      runFinish: {
                        runId: meta.runId,
                        status: 'failed',
                        failureClass,
                        ...(meta.turnUsage ? { usage: meta.turnUsage } : {}),
                        endedAt: now,
                      },
                    }
                  : {}),
                settleRunningItemsStatus: 'interrupted',
                events: [
                  {
                    type: 'turn.failed',
                    turnId: ev.turnId,
                    payload: {
                      message: ev.message,
                      code: ev.code ?? null,
                      failureClass,
                      ...(cooldownResetsAt ? { resetsAt: cooldownResetsAt } : {}),
                      harnessId: eventHarnessId,
                      harnessKind: eventHarnessKind,
                      model: activeTurnModel,
                      actualModel: activeTurnActualModel,
                    },
                  },
                  {
                    type: 'session.status',
                    payload: { status: 'error' },
                  },
                ],
                ...(meta?.requestId && meta.requestHash
                  ? {
                      turnReceipt: {
                        sessionId,
                        requestId: meta.requestId,
                        requestHash: meta.requestHash,
                        turnId: meta.turnId,
                        runId: meta.runId,
                        status: 'failed',
                        runtimeInstanceId,
                        runtimeRunId,
                        createdAt: meta.startedAt,
                        updatedAt: now,
                      },
                    }
                  : {}),
              });
              deps.requestPort.cancelSessionApprovals(sessionId, '轮次执行失败', (denied) => {
                entry.nativeToGlobalApprovalId.delete(denied.nativeRequestId);
                void entry.handle.resolveApproval(denied.nativeRequestId, 'deny', '轮次执行失败').catch(() => {});
              });
              if (meta) meta.terminalStatus = 'failed';
              activeTurnMeta.delete(sessionId);
              if (meta?.reloadHandle) void disposeLiveHandleEntry(entry);
              if (deps.collabPort.notifyOrchestratorTurnFailed) {
                deps.collabPort.notifyOrchestratorTurnFailed(sessionId, ev.message);
              } else if (ev.code !== 'stop_unconfirmed' && ev.code !== 'stop_confirmation_timeout') {
                deps.collabPort.notifyOrchestratorTurnCancelled(sessionId);
              }
              deps.collabPort.notifyOrchestratorParentIdle(sessionId);
              if (ev.code === 'invalid_thinking_signature') {
                await disposeLiveHandleEntry(entry);
                const bRes = await dataServiceRef.service.getHarnessBinding({
                  sessionId,
                  harnessId: eventHarnessId,
                });
                const prevB = bRes.ok ? bRes.value.binding : null;
                if (prevB) {
                  await dataServiceRef.service.upsertHarnessBinding({
                    binding: { ...prevB, nativeSessionId: null, syncedUpToSeq: 0, driverUsed: null, updatedAt: Date.now() },
                  });
                }
              } else if (entry.handle.isReusable?.() === false) {
                void disposeLiveHandleEntry(entry);
              }
              break;
            }
          }
        });
      };

      const resolveCurrentAdapter = (session: SessionRecordDto, harnessId = session.harnessId) => {
        const adapter = deps.driverPort.getAdapter(harnessId, {
          sessionId: session.id,
          workspaceId: session.workspaceId,
          currentHarnessId: session.harnessId,
        });
        if (!adapter) throw new PluginApiError('E_SERVICE_UNAVAILABLE', `Harness 驱动实例 ${harnessId} 未注册`);
        return adapter;
      };

      const canUseBinding = (session: SessionRecordDto, harnessId: string, adapter: HarnessAdapter) =>
        deps.driverPort.canUseNativeBinding?.(session.id, harnessId, adapter.providerInstanceId, session.harnessId) ?? true;

      const sameDriver = (entry: LiveHandleEntry, adapter: HarnessAdapter) =>
        entry.adapter === adapter && entry.providerInstanceId === adapter.providerInstanceId &&
        entry.providerRunId === adapter.providerRunId;

      const ensureLiveHandle = async (
        sessionDto: SessionRecordDto,
        dataService: SessionDataServiceV1,
        dataInstanceId: string,
        harnessId: string,
        handoffContinuity: boolean,
        refreshPluginTools = false,
        expectedProviderInstanceId?: string,
        renewDriverConnection = false,
        fresh = false,
      ): Promise<LiveHandleEntry> => {
        const key = handleKey(sessionDto.id, harnessId);
        const existing = liveHandles.get(key);
        // Never let a cached connection choose which provider will receive the next turn.
        const adapter = resolveCurrentAdapter(sessionDto, harnessId);
        const strictReadOnly = deps.collabPort.isReadOnlyDelegation?.(sessionDto.id) === true;
        if (strictReadOnly && adapter.supportsStrictReadOnly !== true) {
          throw new PluginApiError('E_PERMISSION_DENIED', '当前驱动无法提供只读沙箱，未启动子任务');
        }
        if (expectedProviderInstanceId && adapter.providerInstanceId !== expectedProviderInstanceId) {
          throw new PluginApiError('E_CONFLICT', '当前会话的驱动提供方已切换');
        }
        const sessionModel = toSessionModel(sessionDto);
        const toolInfo = strictReadOnly
          ? { pluginToolKey: '', lease: undefined, isLeaseActive: () => false }
          : deps.collabPort.prepareModelTools(sessionModel, harnessId, adapter);
        const nowMs = Date.now();
        const mcpRetryDue = Boolean(
          existing &&
          toolInfo.lease &&
          (!existing.pluginToolLease || existing.handle.pluginMcpAvailable === false) &&
          nowMs - (existing.pluginMcpAttemptedAt ?? 0) >= 30_000,
        );
        const toolChanged =
          Boolean(adapter.pluginMcpTransport) &&
          Boolean(
            existing &&
            (existing.mcpRefreshPending ||
              (refreshPluginTools &&
                (existing.pluginToolKey !== toolInfo.pluginToolKey ||
                  (existing.pluginToolLease && !toolInfo.isLeaseActive(existing.pluginToolLease)) ||
                  mcpRetryDue))),
          );

        if (existing && !existing.disposed && existing.handle.isReusable?.() !== false &&
          sameDriver(existing, adapter) && existing.strictReadOnly === strictReadOnly &&
          !fresh && !renewDriverConnection && !toolChanged && existing.dataInstanceId === dataInstanceId) {
          existing.lastUsedAt = Date.now();
          toolInfo.lease?.release();
          return existing;
        }
        if (existing) {
          await disposeLiveHandleEntry(existing);
        } else if (liveHandles.size >= MAX_WARM_HANDLES) {
          await evictOldestIdleHandle();
        }

        const bindingRes = await dataService.getHarnessBinding({
          sessionId: sessionDto.id,
          harnessId,
        });
        const storedBinding = bindingRes.ok ? bindingRes.value.binding : null;
        const bindingTrusted = !fresh && canUseBinding(sessionDto, harnessId, adapter);
        const binding = bindingTrusted ? storedBinding : null;
        const boundNativeId = sessionDto.harnessId === harnessId ? sessionDto.nativeSessionId : null;
        const nativeSessionId = bindingTrusted ? binding?.nativeSessionId ?? boundNativeId : null;
        if (!bindingTrusted && (storedBinding || boundNativeId)) {
          await enqueueSessionCommit(sessionDto.id, async () =>
            commitToData(sessionDto.id, dataInstanceId, {
              sessionId: sessionDto.id,
              ...(sessionDto.harnessId === harnessId ? { sessionPatch: { nativeSessionId: null } } : {}),
              ...(boundNativeId ? { events: [clearContextSnapshot(harnessId, sessionDto.usage)] } : {}),
              bindingUpsert: {
                sessionId: sessionDto.id, harnessId, harnessKind: adapter.kind,
                nativeSessionId: null, lastModel: sessionDto.model, lastActualModel: null,
                lastEffort: sessionDto.reasoningEffort, syncedUpToSeq: 0, driverUsed: null, updatedAt: Date.now(),
              },
            }));
        }
        let nativeHistory: { source?: string; sourcePath?: string } | null = null;
        if (nativeSessionId && typeof dataService.getNativeHistory === 'function') {
          const histRes = await dataService.getNativeHistory({ sessionId: sessionDto.id, nativeSessionId }).catch(() => null);
          if (histRes?.ok && histRes.value) {
            nativeHistory = {
              source: histRes.value.source,
              sourcePath: histRes.value.sourcePath ?? undefined,
            };
          }
        } else if (deps.resolveHistorySourceMetadata) {
          nativeHistory = deps.resolveHistorySourceMetadata(sessionDto.id, nativeSessionId) ?? null;
        }

        let nativeBinding: RuntimeBinding | undefined;
        let nativeRuntimeHooks: AdapterSessionConfig['nativeRuntimeHooks'];
        const nativeScope = {
          sessionId: sessionDto.id,
          workspaceId: sessionDto.workspaceId,
          driverProviderInstanceId: adapter.providerInstanceId,
        };
        if (adapter.kind === 'agy' && deps.nativePort.isEnabled(nativeScope)) {
          if (deps.nativePort.isNativeLifecycleEnabled(nativeScope) && deps.nativePort.isSchemaCompatible(nativeScope)) {
            try {
              const prepared = deps.nativePort.prepareSessionBinding({
                sessionId: sessionDto.id,
                workspaceId: sessionDto.workspaceId,
                instanceId: adapter.id,
                driverProviderInstanceId: adapter.providerInstanceId,
                nativeSessionId,
                sourceRef: nativeHistory?.source ?? 'acp',
              });
              if (prepared) {
                nativeBinding = prepared.binding;
                nativeRuntimeHooks = prepared.hooks;
              }
            } catch {
              nativeBinding = undefined;
              nativeRuntimeHooks = undefined;
            }
          } else if (deps.nativePort.isObservatoryTapEnabled(nativeScope)) {
            nativeRuntimeHooks = deps.nativePort.createObservatoryHooks(sessionDto.id, adapter.id, nativeScope);
          }
        }

        const config: AdapterSessionConfig = {
          cwd: sessionDto.cwd,
          model: sessionDto.model,
          reasoningEffort: (sessionDto.reasoningEffort as ReasoningEffort | null) ?? null,
          permissionMode: strictReadOnly ? 'plan' : sessionDto.permissionMode as PermissionMode,
          strictReadOnly,
          nativeSessionId,
          nativeHistorySource: nativeHistory?.source as AdapterSessionConfig['nativeHistorySource'],
          nativeHistoryPath: nativeHistory?.sourcePath,
          requireNativeResume: Boolean(nativeHistory || ((existing || renewDriverConnection) && nativeSessionId)),
          handoffContinuity: handoffContinuity && (adapter.kind === 'codex' || adapter.kind === 'claude'),
          onContinuityNotice: (channel, text) => {
            void enqueueSessionCommit(sessionDto.id, async () => {
              await commitToData(sessionDto.id, dataInstanceId, {
                sessionId: sessionDto.id,
                events: [
                  {
                    type: 'handoff.system_notice',
                    turnId: activeTurnMeta.get(sessionDto.id)?.turnId ?? null,
                    payload: { harnessId, channel, text },
                  },
                ],
              }).catch(() => {});
            });
          },
          ...(nativeRuntimeHooks ? { nativeRuntimeHooks } : {}),
        };

        const selectedPolicy = deps.getPluginManager().resolveCapabilityBinding('approval.policy.v1', { sessionId: sessionDto.id, workspaceId: sessionDto.workspaceId });
        await deps.requestPort.recordMode({ sessionId: sessionDto.id, requested: config.permissionMode,
          policyInstanceId: selectedPolicy.instanceId ?? null, policyRevision: null, status: 'pending_next_session', execution: 'none',
          driverRequested: { permissionMode: config.permissionMode, providerInstanceId: adapter.providerInstanceId, harnessId }, note: '等待驱动配置接受回执' });
        let lease = toolInfo.lease;
        let handle: AdapterSessionHandle;
        const openScope = {
          sessionId: sessionDto.id,
          workspaceId: sessionDto.workspaceId,
          currentHarnessId: sessionDto.harnessId,
          driverProviderInstanceId: adapter.providerInstanceId,
        };
        try {
          handle = await deps.driverPort.openSession(harnessId, {
            ...config,
            ...(lease ? { pluginMcp: lease.connection } : {}),
          }, openScope);
        } catch (error) {
          if (!lease) throw error;
          lease.release();
          lease = undefined;
          handle = await deps.driverPort.openSession(harnessId, config, openScope);
        }

        if (lease && (!handle.pluginMcpAvailable || !toolInfo.isLeaseActive(lease))) {
          lease.release();
          lease = undefined;
        }

        const resolvedNativeId = handle.nativeSessionId ?? nativeSessionId;
        generationCounter += 1;
        const mcpAttemptTime = Date.now();
        const entry: LiveHandleEntry = {
          key,
          sessionId: sessionDto.id,
          harnessId,
          harnessKind: adapter.kind,
          providerPluginId: adapter.providerPluginId,
          providerInstanceId: adapter.providerInstanceId,
          providerRunId: adapter.providerRunId,
          adapter,
          handle,
          unsubscribe: () => {},
          nativeToGlobalApprovalId: new Map(),
          lastUsedAt: mcpAttemptTime,
          // Never cache the desired pluginToolKey when MCP attachment failed or lease was discarded,
          // otherwise subsequent turns think MCP is already attached and never recover!
          pluginToolKey: lease ? toolInfo.pluginToolKey : '',
          pluginToolLease: lease,
          pluginMcpAttemptedAt: toolInfo.lease ? mcpAttemptTime : undefined,
          mcpRefreshPending: false,
          lastContextTokens: sessionDto.usage?.contextTokens,
          nativeBinding,
          dataInstanceId,
          generation: generationCounter,
          disposed: false,
          requestedPermissionMode: config.permissionMode,
          strictReadOnly,
        };
        try {
          if (adapter.providerInstanceId) {
            deps.driverPort.recordNativeBindingOwner?.(sessionDto.id, harnessId, adapter.providerInstanceId, sessionDto.workspaceId);
          }
        } catch (error) {
          lease?.release();
          await handle.dispose().catch(() => {});
          throw error;
        }
        // Register live handle BEFORE handle.onEvent() so synchronously replayed earlyBuffer events
        // pass the liveHandles ownership fence instead of being dropped.
        liveHandles.set(key, entry);
        entry.unsubscribe = handle.onEvent((ev) => {
          if (activeTurnMeta.get(entry.sessionId)?.textTools?.consume(ev)) return;
          void handleAdapterEvent(entry, ev).catch(error => {
            const meta = activeTurnMeta.get(entry.sessionId);
            if (meta && 'turnId' in ev && ev.turnId === meta.turnId) {
              pendingRecoveries.set(entry.sessionId, {
                sessionId: entry.sessionId, turnId: meta.turnId, runId: meta.runId, dataInstanceId: entry.dataInstanceId,
                reason: '轮次事件写入失败：' + String(error), recordedAt: Date.now(),
              });
              if (meta.settled) activeTurnMeta.delete(entry.sessionId);
            }
            console.warn('[session.runtime] 事件写入失败', error);
          });
        });
        if (nativeBinding) {
          deps.nativePort.notifyReconnect(nativeBinding, nativeSessionId ? 'resume' : 'fresh', nativeScope);
        }
        if (resolvedNativeId) {
          await enqueueSessionCommit(sessionDto.id, async () =>
            commitToData(sessionDto.id, dataInstanceId, {
              sessionId: sessionDto.id,
              ...(sessionDto.harnessId === harnessId && resolvedNativeId !== sessionDto.nativeSessionId
                ? { sessionPatch: { nativeSessionId: resolvedNativeId } }
                : {}),
              bindingUpsert: {
                sessionId: sessionDto.id,
                harnessId,
                harnessKind: adapter.kind,
                nativeSessionId: resolvedNativeId,
                lastModel: sessionDto.model,
                lastActualModel: sessionDto.actualModel ?? null,
                lastEffort: sessionDto.reasoningEffort,
                syncedUpToSeq: resolvedNativeId === nativeSessionId ? binding?.syncedUpToSeq ?? 0 : 0,
                driverUsed: resolvedNativeId === nativeSessionId ? binding?.driverUsed ?? null : null,
                updatedAt: Date.now(),
              },
            }));
        }
        return entry;
      };

      const executeSendTurn = async (
        req: SendTurnRuntimeRequest,
        legacyOpts?: LegacyRuntimeTurnOptions,
      ): Promise<SendTurnRuntimeReceipt> => {
        if (!active || !acceptingTurns) {
          throw new PluginApiError('E_PLUGIN_DISABLED', `会话运行插件 (${runtimeInstanceId}) 已停用或正在排空`);
        }
        // The provider journal is readable during a long-running ACP steer. A concurrent
        // retry may observe its pending receipt, but must never proceed to a second dispatch.
        const lookupOnly = startingSessions.has(req.sessionId);
        const execute = async (): Promise<SendTurnRuntimeReceipt> => {
          const found = await findSessionWithProvider(
            pluginManager,
            req.sessionId,
            req.dataInstanceId,
          );
          if (!found) {
            throw new PluginApiError('E_INVALID_INPUT', `会话不存在: ${req.sessionId}`);
          }
          const dataInstanceId = found.provider.instanceId;
          const dataService = found.provider.service;
          let sessionDto = found.session;
          if (recoveryResults.get(dataInstanceId)?.status !== 'ready') {
            const recovered = await recoverProvider(found.provider);
            if (recovered.status !== 'ready' || recoveryResults.get(dataInstanceId) !== recovered) {
              throw new PluginApiError('E_SERVICE_UNAVAILABLE',
                '会话数据实例 ' + dataInstanceId + ' 尚未恢复，请重试：' + (recovered.error ?? '实例已切换'));
            }
            // Recovery may have closed an orphaned turn since the first lookup.
            const refreshed = await dataService.getSession({ sessionId: req.sessionId });
            if (!refreshed.ok || !refreshed.value.session) {
              throw new PluginApiError('E_SERVICE_UNAVAILABLE', '恢复后无法读取会话');
            }
            sessionDto = refreshed.value.session;
          }
          if (!active || !acceptingTurns) throw new PluginApiError('E_PLUGIN_DISABLED', '运行插件已停用');
          const strictReadOnly = deps.collabPort.isReadOnlyDelegation?.(sessionDto.id) === true;
          if (strictReadOnly && (req.cliCommand || legacyOpts?.cliCommand || req.nativeSkill || legacyOpts?.nativeSkill ||
              req.mode || legacyOpts?.mode || legacyOpts?.expectedNativeHandle)) {
            throw new PluginApiError('E_PERMISSION_DENIED', '只读委派不允许执行原生命令、技能或插件开发任务');
          }

          const effectiveHarnessId = req.requireCurrentHarness && req.harnessId ? req.harnessId : sessionDto.status === 'running'
            ? sessionDto.harnessId
            : (req.harnessId ?? legacyOpts?.harnessId ?? sessionDto.harnessId);
          const requestId = req.requestId ?? legacyOpts?.requestId;
          const requestHash = requestId ? hashSendRequest(req, effectiveHarnessId) : undefined;

          // Step 1: Idempotency check BEFORE any side effect or external dispatch!
          if (requestId && requestHash) {
            const receiptRes = await dataService.getTurnReceipt({
              sessionId: req.sessionId,
              requestId,
            });
            if (!receiptRes.ok) throw new PluginApiError('E_SERVICE_UNAVAILABLE', receiptRes.error.message);
            const existing = receiptRes.value.receipt;
            if (existing) {
              const isSteer = existing.requestHash.startsWith('steer:');
              if (existing.requestHash !== (isSteer ? 'steer:' + requestHash : requestHash)) {
                throw new PluginApiError('E_CONFLICT', `requestId ${requestId} 已绑定到不同的轮次请求参数`);
              }
              // CRITICAL: never auto-re-execute unknown outcomes or duplicate known receipts
              return {
                sessionId: req.sessionId,
                turnId: existing.turnId,
                runId: existing.runId,
                requestId: existing.requestId,
                disposition: 'reused',
                status: existing.status,
                ...(isSteer ? { steerStatus: steerOutcome(existing) } : {}),
                runtimeInstanceId: existing.runtimeInstanceId,
                runtimeRunId: existing.runtimeRunId,
                dataInstanceId,
                harnessId: effectiveHarnessId,
                turnGeneration: 0,
              };
            }
          }

          if (lookupOnly) throw new PluginApiError('E_CONFLICT', '会话操作进行中，请稍后重试');
          if (req.expectedTurnId && (sessionDto.status !== 'running' ||
              activeTurnMeta.get(sessionDto.id)?.turnId !== req.expectedTurnId)) {
            throw new PluginApiError('E_CONFLICT', '目标轮次已结束或已切换，未追加消息');
          }
          if (req.requireCurrentHarness && req.harnessId !== sessionDto.harnessId) {
            throw new PluginApiError('E_CONFLICT', '当前会话的引擎已切换');
          }
          if (req.requireCurrentHarness && sessionDto.status === 'archived') {
            throw new PluginApiError('E_CONFLICT', '请在可继续的会话中启动原生轮次');
          }
          const targetAdapter = resolveCurrentAdapter(sessionDto, effectiveHarnessId);
          if (legacyOpts?.pairedOrigin) {
            // Revalidate in the runtime lock: between a phone selecting a session
            // and sending, a desktop may have switched engine, started a turn,
            // or changed permissions. Duplicate receipts were returned above.
            if (!req.requireCurrentHarness || sessionDto.status === 'running' ||
                sessionDto.status === 'awaiting_approval' || sessionDto.pendingApprovalCount > 0) {
              throw new PluginApiError('E_CONFLICT', '会话正在执行或等待审批，未插入新消息');
            }
            if (sessionDto.importMode === 'mirror') {
              throw new PluginApiError('E_PERMISSION_DENIED', '只读镜像不接受远程任务');
            }
            if (legacyOpts.pairedOrigin === 'model' &&
                (sessionDto.permissionMode !== 'manual' || !targetAdapter.capabilities.permissionModes.includes('manual') ||
                  targetAdapter.kind === 'agy' || targetAdapter.driverId === 'agy' || legacyOpts.dispatchProvenance)) {
              throw new PluginApiError('E_PERMISSION_DENIED', '模型委派需要支持手动审批的非 AGY 会话');
            }
          }
          if (req.driverProviderInstanceId && targetAdapter.providerInstanceId !== req.driverProviderInstanceId) {
            throw new PluginApiError('E_CONFLICT', '当前会话的驱动提供方已切换');
          }
          if (strictReadOnly && targetAdapter.supportsStrictReadOnly !== true) {
            throw new PluginApiError('E_PERMISSION_DENIED', '当前驱动无法提供只读沙箱，未发送消息');
          }
          deps.driverPort.assertDispatchTarget(
            effectiveHarnessId,
            targetAdapter.kind,
            legacyOpts?.dispatchProvenance,
            { sessionId: sessionDto.id, workspaceId: sessionDto.workspaceId, currentHarnessId: sessionDto.harnessId,
              driverProviderInstanceId: targetAdapter.providerInstanceId },
          );

          const expectedNativeHandle = legacyOpts?.expectedNativeHandle;
          legacyOpts?.verifyNativeDispatch?.();
          if (
            expectedNativeHandle &&
            (sessionDto.status !== 'idle' ||
              liveHandles.get(handleKey(sessionDto.id, sessionDto.harnessId))?.handle !== expectedNativeHandle)
          ) {
            throw new PluginApiError('E_CONFLICT', 'The bound AGY session is no longer idle and attached');
          }
          if (sessionDto.status === 'awaiting_approval' || (sessionDto.status === 'running' && sessionDto.pendingApprovalCount > 0)) {
            throw new PluginApiError('E_CONFLICT', 'Session already has a pending approval blocking the turn.');
          }

          // Active steering path when a turn is already running
          if (sessionDto.status === 'running') {
            const liveEntry = liveHandles.get(handleKey(sessionDto.id, sessionDto.harnessId));
            const canSteer = Boolean(
              !legacyOpts?.cliCommand &&
                !req.cliCommand &&
                !legacyOpts?.nativeSkill &&
                !req.nativeSkill &&
                liveEntry && sameDriver(liveEntry, targetAdapter) &&
                liveEntry.strictReadOnly === strictReadOnly &&
                steeringEnabled(liveEntry),
            );
            if (!canSteer || !liveEntry?.handle.steerTurn) {
              throw new PluginApiError('E_CONFLICT', 'Session is already running a turn.');
            }
            const activeMeta = activeTurnMeta.get(sessionDto.id);
            if (!activeMeta || activeMeta.settled || activeMeta.interrupting || activeMeta.dataInstanceId !== dataInstanceId) {
              throw new PluginApiError('E_CONFLICT', '没有可追加的活动轮次');
            }
            if (req.terminalContexts?.length || (targetAdapter.kind === 'codex' && req.attachments?.length)) {
              throw new PluginApiError('E_INVALID_INPUT', '当前追加操作不支持此上下文，请在下一轮发送');
            }
            const steerTurnId = activeMeta.turnId;
            const steerId = requestId || crypto.randomUUID();
            const receipt: SessionTurnReceiptDto = {
              sessionId: sessionDto.id, requestId: steerId,
              requestHash: 'steer:' + (requestHash ?? hashSendRequest(req, effectiveHarnessId)),
              turnId: steerTurnId, runId: activeMeta.runId, status: 'running',
              runtimeInstanceId, runtimeRunId, createdAt: Date.now(), updatedAt: Date.now(),
            };
            if (req.driverProviderInstanceId && liveEntry.providerInstanceId !== req.driverProviderInstanceId) {
              throw new PluginApiError('E_CONFLICT', '当前会话的驱动提供方已切换');
            }
            await enqueueSessionCommit(sessionDto.id, async () => {
              await commitToData(sessionDto.id, dataInstanceId, { sessionId: sessionDto.id, turnReceipt: receipt });
            });
            let attempted = false;
            try {
              if (activeTurnMeta.get(sessionDto.id) !== activeMeta || activeMeta.settled ||
                  liveEntry.disposed || liveHandles.get(liveEntry.key) !== liveEntry) {
                throw new PluginApiError('E_CONFLICT', '目标轮次已结束，未追加消息');
              }
              // ACP may wait for prompt settlement. Do not block approval and event commits while waiting.
              attempted = true;
              await liveEntry.handle.steerTurn({
                turnId: steerTurnId,
                text: req.text,
                attachments: req.attachments as never,
                model: sessionDto.model,
                reasoningEffort: (sessionDto.reasoningEffort as ReasoningEffort | null) ?? null,
                permissionMode: strictReadOnly ? 'plan' : sessionDto.permissionMode as PermissionMode,
              });
              await enqueueSessionCommit(sessionDto.id, () => commitToData(sessionDto.id, dataInstanceId, {
                sessionId: sessionDto.id,
                turnReceipt: { ...receipt, status: 'completed', updatedAt: Date.now() },
                events: [
                  {
                    type: 'message.user',
                    turnId: steerTurnId,
                    payload: {
                      text: req.text,
                      harnessId: sessionDto.harnessId,
                      harnessKind: sessionDto.harnessKind,
                      model: sessionDto.model,
                      actualModel: sessionDto.actualModel ?? null,
                      steered: true, requestId: steerId,
                      ...(req.attachments?.length ? { attachments: req.attachments } : {}),
                    },
                  },
                ],
                turnItems: [
                  {
                    itemId: `${steerTurnId}:user:${crypto.randomBytes(3).toString('hex')}`,
                    schemaVersion: 2,
                    turnId: steerTurnId,
                    instanceId: sessionDto.harnessId,
                    driverId: sessionDto.harnessKind,
                    blockType: 'user_message',
                    status: 'completed',
                    title: 'User',
                    textBody: req.text,
                    payload: { steered: true, requestId: steerId },
                    outputOmitted: false,
                    omittedBytes: 0,
                    createdAt: Date.now(),
                    updatedAt: Date.now(),
                  },
                ],
              }));
            } catch (error) {
              // A lost commit acknowledgement may already have persisted the accepted message.
              const known = await dataService.getTurnReceipt({ sessionId: sessionDto.id, requestId: steerId }).catch(() => null);
              if (known?.ok && known.value.receipt?.status === 'running') {
                await dataService.recordTurnReceipt({
                  receipt: { ...receipt, status: attempted ? 'unknown' : 'failed', updatedAt: Date.now() },
                }).catch(() => null);
              }
              if (!known?.ok || known.value.receipt?.status !== 'completed') {
                if (attempted) {
                  pendingRecoveries.set(sessionDto.id, {
                    sessionId: sessionDto.id, turnId: steerTurnId, runId: activeMeta.runId, dataInstanceId,
                    reason: '追加消息结果未知，请核对会话记录：' + steerId, recordedAt: Date.now(),
                  });
                }
                throw error;
              }
            }

            return {
              sessionId: sessionDto.id,
              turnId: steerTurnId,
              runId: activeMeta.runId,
              requestId: steerId,
              disposition: 'steered',
              steerStatus: 'accepted',
              status: 'completed',
              runtimeInstanceId,
              runtimeRunId,
              dataInstanceId,
              harnessId: sessionDto.harnessId,
              turnGeneration: activeMeta.turnGeneration,
            };
          }

          // Switch harness/model on idle session if requested
          const requestedHarnessId = req.harnessId ?? legacyOpts?.harnessId;
          const requestedModel = req.model !== undefined ? req.model : legacyOpts?.model;
          if ((requestedHarnessId && requestedHarnessId !== sessionDto.harnessId) || requestedModel !== undefined) {
            const targetHarness = requestedHarnessId ? targetAdapter.id : sessionDto.harnessId;
            const changingHarness = targetHarness !== sessionDto.harnessId;
            const nextPatch: Parameters<SessionDataServiceV1['updateSession']>[0]['patch'] = {
              harnessId: targetHarness,
              harnessKind: targetAdapter.kind,
              ...(changingHarness ? { nativeSessionId: null } : {}),
              participatingHarnesses: Array.from(new Set([...(sessionDto.participatingHarnesses ?? []), targetHarness])),
              ...(requestedModel !== undefined
                ? {
                    model: requestedModel,
                    actualModel: null,
                    modelReroutedReason: null,
                  }
                : {}),
            };
            const discardTargetBinding = changingHarness && !canUseBinding(sessionDto, targetHarness, targetAdapter);
            if (discardTargetBinding) await disposeLiveHandle(sessionDto.id, targetHarness);
            if (changingHarness) {
              const saved = discardTargetBinding ? null :
                await dataService.getHarnessBinding({ sessionId: sessionDto.id, harnessId: targetHarness });
              const previous = saved?.ok ? saved.value.binding : null;
              nextPatch.nativeSessionId = previous?.nativeSessionId ?? null;
              nextPatch.model = requestedModel !== undefined ? requestedModel : previous?.lastModel ?? null;
              nextPatch.actualModel = null;
              nextPatch.modelReroutedReason = null;
              nextPatch.reasoningEffort = nextPatch.model === previous?.lastModel ? previous.lastEffort ?? null : null;
            }
            const contextChanged = changingHarness || (requestedModel !== undefined && requestedModel !== sessionDto.model);
            const updRes = await dataService.commitBatch({
              sessionId: sessionDto.id,
              sessionPatch: nextPatch,
              ...(contextChanged ? { events: [clearContextSnapshot(targetHarness, sessionDto.usage)] } : {}),
              ...(discardTargetBinding ? {
                bindingUpsert: {
                  sessionId: sessionDto.id, harnessId: targetHarness, harnessKind: targetAdapter.kind,
                  nativeSessionId: null, syncedUpToSeq: 0, driverUsed: null, updatedAt: Date.now(),
                },
              } : {}),
            });
            if (!updRes.ok || !updRes.value.session) {
              throw new PluginApiError('E_CONFLICT', '无法更新当前会话的引擎或模型，消息未发送');
            }
            sessionDto = updRes.value.session;
            publishCommitted(sessionDto, updRes.value.committedEvents);
            if (changingHarness) {
              deps.driverPort.recordSessionDriverOwner?.(sessionDto.id, targetAdapter.providerInstanceId, sessionDto.workspaceId);
            }
          }

          const turnId = `turn_${crypto.randomBytes(6).toString('hex')}`;
          const runId = `run_${crypto.randomBytes(6).toString('hex')}`;
          generationCounter += 1;
          const turnGeneration = generationCounter;
          const startedAt = Date.now();
          const cliCmd = req.cliCommand ?? legacyOpts?.cliCommand;
          const nativeSkill = req.nativeSkill ?? legacyOpts?.nativeSkill;
          const isCompactCommand =
            (cliCmd?.trim().split(/\s+/)[0] ?? '') === '/compact' ||
            req.text.trim().split(/\s+/)[0] === '/compact';
          const isMaintenance = ['/compact', '/usage', '/reload-plugins'].includes(cliCmd?.split(/\s+/)[0] ?? '');
          const { effectiveText, expandedCommand, compactTerminalChips } = deps.collabPort.prepareTurnText({
            text: req.text,
            literalText: req.literalText ?? legacyOpts?.literalText,
            mode: req.mode ?? legacyOpts?.mode,
            cliCommand: cliCmd,
            nativeSkill,
            terminalContexts: (req.terminalContexts ?? legacyOpts?.terminalContexts) as never,
          });
          const hasNativeInput = Boolean(cliCmd || nativeSkill);
          const autoTitle = !hasNativeInput && sessionDto.lastSeq <= 2 && sessionDto.title.includes('·')
            ? req.text.replace(/\s+/g, ' ').trim().slice(0, 64)
            : '';

          const turnMeta: ActiveTurnMeta = {
            runId,
            turnId,
            harnessId: sessionDto.harnessId,
            harnessKind: sessionDto.harnessKind,
            providerInstanceId: liveHandles.get(handleKey(sessionDto.id, sessionDto.harnessId))?.providerInstanceId,
            providerRunId: liveHandles.get(handleKey(sessionDto.id, sessionDto.harnessId))?.providerRunId,
            model: sessionDto.model,
            actualModel: sessionDto.actualModel ?? null,
            advanceWatermark: !cliCmd && !(req.omitHandoff ?? legacyOpts?.omitHandoff),
            reloadHandle: (sessionDto.harnessKind === 'agy' && Boolean(cliCmd)) || (isCompactCommand && Boolean(targetAdapter.pluginMcpTransport)),
            maintenance: isMaintenance,
            requestId,
            requestHash,
            dataInstanceId,
            turnGeneration,
            startedAt,
            settled: false,
          };

          const preTurnSeq = sessionDto.lastSeq;
          const initCommit = await enqueueSessionCommit(sessionDto.id, async () =>
            commitToData(sessionDto.id, dataInstanceId, {
              sessionId: sessionDto.id,
              sessionPatch: {
                status: 'running',
                ...(autoTitle ? { title: autoTitle } : {}),
              },
              runStart: {
                runId,
                sessionId: sessionDto.id,
                turnId,
                instanceId: sessionDto.harnessId,
                driverId: sessionDto.harnessKind,
                model: sessionDto.model,
                status: 'running',
                startedAt,
              },
              events: [
                {
                  type: 'message.user',
                  turnId,
                  createdAt: startedAt,
                  payload: {
                    text: req.text,
                    ...(isMaintenance ? { maintenance: true } : {}),
                    ...(effectiveText !== req.text ? { sentText: effectiveText } : {}),
                    ...(req.mode ? { mode: req.mode } : {}),
                    ...(compactTerminalChips ? { terminalContexts: compactTerminalChips } : {}),
                    expandedCommand: expandedCommand ?? null,
                    harnessId: sessionDto.harnessId,
                    harnessKind: sessionDto.harnessKind,
                    model: sessionDto.model,
                    actualModel: sessionDto.actualModel ?? null,
                    attachments: (req.attachments ?? []).map((a) => ({
                      id: a.id,
                      kind: a.kind,
                      name: a.name,
                      ...(a.path && !a.relativePath ? { path: a.path } : {}),
                      relativePath: a.relativePath,
                      mimeType: a.mimeType,
                      sizeBytes: a.sizeBytes,
                      ...('previewUrl' in a ? { previewUrl: (a as { previewUrl?: string }).previewUrl } : {}),
                    })),
                  },
                },
                ...(compactTerminalChips
                  ? [
                      {
                        type: 'terminal.context_attached',
                        turnId,
                        createdAt: startedAt,
                        payload: {
                          terminalContexts: compactTerminalChips,
                          count: compactTerminalChips.length,
                        },
                      },
                    ]
                  : []),
                {
                  type: 'session.status',
                  createdAt: startedAt,
                  payload: { status: 'running' },
                },
              ],
              turnItems: [
                {
                  itemId: `${turnId}:user`,
                  schemaVersion: 2,
                  turnId,
                  instanceId: sessionDto.harnessId,
                  driverId: sessionDto.harnessKind,
                  blockType: 'user_message',
                  status: 'completed',
                  title: 'User',
                  textBody: req.text,
                  payload: {
                    ...(req.terminalContexts ? { terminalContexts: req.terminalContexts } : {}),
                  },
                  outputOmitted: false,
                  omittedBytes: 0,
                  createdAt: startedAt,
                  updatedAt: startedAt,
                },
              ],
              ...(requestId && requestHash
                ? {
                    turnReceipt: {
                      sessionId: sessionDto.id,
                      requestId,
                      requestHash,
                      turnId,
                      runId,
                      status: 'running',
                      runtimeInstanceId,
                      runtimeRunId,
                      createdAt: startedAt,
                      updatedAt: startedAt,
                    },
                  }
                : {}),
            }));

          // Publish an active turn only once its run, initial receipt and message are durable.
          activeTurnMeta.set(sessionDto.id, turnMeta);
          const userSeq = initCommit.committedEvents[0]?.seq ?? sessionDto.lastSeq;
          turnMeta.turnSeq = userSeq;
          turnMeta.coveredThrough = userSeq === preTurnSeq + 1 ? userSeq : preTurnSeq;
          sessionDto = initCommit.session ?? sessionDto;

          if (!cliCmd) {
            const preRecord = await deps.collabPort.capturePreTurnCheckpoint({
              sessionId: sessionDto.id,
              workspaceId: sessionDto.workspaceId,
              cwd: sessionDto.cwd,
              turnSeq: userSeq,
            }).catch(() => null);
            if (preRecord) turnMeta.preTurnTreeSha = preRecord.treeSha;
          }

          let dispatchStarted = false;
          try {
            const sessionModel = toSessionModel(sessionDto);
            const bindingRes = await dataService.getHarnessBinding({
              sessionId: sessionDto.id,
              harnessId: sessionDto.harnessId,
            });
            const binding = bindingRes.ok && canUseBinding(sessionDto, sessionDto.harnessId, targetAdapter)
              ? bindingRes.value.binding : null;
            const compileFor = (candidate: typeof binding) => deps.collabPort.prepareTurnHandoff({
              session: sessionModel,
              harnessId: sessionDto.harnessId,
              harnessKind: sessionDto.harnessKind,
              binding: candidate
                ? {
                    sessionId: candidate.sessionId,
                    harnessId: candidate.harnessId,
                    harnessKind: candidate.harnessKind,
                    nativeSessionId: candidate.nativeSessionId,
                    lastModel: candidate.lastModel ?? null,
                    lastActualModel: candidate.lastActualModel ?? null,
                    lastEffort: (candidate.lastEffort as ReasoningEffort | null) ?? null,
                    syncedUpToSeq: candidate.syncedUpToSeq,
                    driverUsed: (candidate.driverUsed as 'native_warm' | 'codex_inject_items' | 'prompt_envelope' | null) ?? null,
                    updatedAt: candidate.updatedAt,
                  }
                : null,
              upToSeq: preTurnSeq,
              currentUserText: effectiveText,
              excludeTurnId: turnId,
              omitHandoff: req.omitHandoff ?? legacyOpts?.omitHandoff,
            });

            let compiled = cliCmd ? null : await compileFor(binding);
            const fresh = Boolean(compiled?.forceFreshNativeSession && !expectedNativeHandle);
            const entry = expectedNativeHandle
              ? liveHandles.get(handleKey(sessionDto.id, sessionDto.harnessId))
              : await ensureLiveHandle(
                  sessionDto,
                  dataService,
                  dataInstanceId,
                  sessionDto.harnessId,
                  Boolean(compiled?.syncNeeded && !cliCmd),
                  true,
                  req.driverProviderInstanceId ?? targetAdapter.providerInstanceId,
                  req.renewDriverConnection,
                  fresh,
                );
            if (!entry || !sameDriver(entry, targetAdapter) ||
                (expectedNativeHandle && entry.handle !== expectedNativeHandle)) {
              throw new PluginApiError('E_CONFLICT', 'The bound driver connection changed before dispatch');
            }
            if (req.driverProviderInstanceId && entry.providerInstanceId !== req.driverProviderInstanceId) {
              throw new PluginApiError('E_CONFLICT', '当前会话的驱动提供方已切换');
            }
            // A driver may fall back from resume to a new thread during open.
            // Never inject just the delta into an empty replacement.
            if (!fresh && compiled && binding?.nativeSessionId && entry.handle.nativeSessionId &&
                entry.handle.nativeSessionId !== binding.nativeSessionId) {
              compiled = await compileFor(null);
            }
            legacyOpts?.verifyNativeDispatch?.();

            const bufferedPreSendEvents: Array<{ type: string; payload: Record<string, unknown> }> = [];
            let toolHint = '';
            if (!strictReadOnly && !cliCmd && !nativeSkill && !isMaintenance && !expectedNativeHandle &&
                sessionDto.permissionMode !== 'plan' && sessionDto.importMode !== 'mirror') {
              const sessionId = sessionDto.id;
              const getRouter = () => selectedHarnessService<ModelToolRouter>(pluginManager, modelToolsContract, { sessionId })?.interactions;
              const router = getRouter();
              const tools = entry.pluginToolLease?.interactions ?? router?.list(sessionId);
              if (router && tools?.length) {
                const current = () => active && !turnMeta.settled && !turnMeta.interrupting &&
                  activeTurnMeta.get(sessionId) === turnMeta && !entry.disposed &&
                  liveHandles.get(entry.key) === entry;
                const authorized = () => current() && getRouter() === router;
                if (entry.pluginToolLease?.interactions) {
                  entry.pluginToolLease.interactionCurrent = authorized;
                  toolHint = '\n\n[HarnessMate] For the user-authorized sidebar use MCP tool ' + tools.map(t=>t.name).join(', ') + '.';
                } else {
                  turnMeta.textTools = new TextToolTurn(tools, router, sessionId, entry.harnessId, turnId, current, authorized,
                    event => handleAdapterEvent(entry, event),
                    async text => {
                      if (current()) await entry.handle.sendTurn({ turnId, text, model: turnMeta.model,
                        permissionMode: sessionDto.permissionMode as PermissionMode });
                    });
                  toolHint = turnMeta.textTools.prompt();
                }
              }
            }
            const releaseDispatch = entry.handle.acquireTurnDispatch?.();
            dispatchStarted = true;
            await dispatchTurn(
              entry.handle,
              { id: sessionDto.harnessId, kind: sessionDto.harnessKind },
              {
                turnId,
                text: effectiveText + toolHint,
                attachments: req.attachments as never,
                ...(expectedNativeHandle
                  ? {}
                  : {
                      model: sessionDto.model,
                      reasoningEffort: (sessionDto.reasoningEffort as ReasoningEffort | null) ?? null,
                      permissionMode: strictReadOnly ? 'plan' : sessionDto.permissionMode as PermissionMode,
                    }),
                ...((req.turnOptions ?? legacyOpts?.turnOptions)
                  ? { turnOptions: (req.turnOptions ?? legacyOpts?.turnOptions) as never }
                  : {}),
                ...(cliCmd ? { cliCommand: cliCmd } : {}),
                ...(nativeSkill ? { nativeSkill } : {}),
              },
              compiled,
              (type, payload) => {
                if (type === 'handoff.snapshot') {
                  turnMeta.handoffDriver = String(payload.driver);
                  turnMeta.consumedFullLedger = sessionDto.contextSyncMode === 'full_ledger';
                }
                bufferedPreSendEvents.push({ type, payload });
              },
              fresh,
            ).finally(() => releaseDispatch?.());

            if (bufferedPreSendEvents.length > 0) {
              await enqueueSessionCommit(sessionDto.id, async () => {
                await commitToData(sessionDto.id, dataInstanceId, {
                  sessionId: sessionDto.id,
                  events: bufferedPreSendEvents.map((e) => ({
                    type: e.type,
                    turnId,
                    payload: e.payload,
                  })),
                });
              });
            }

            // Flush any commits synchronously queued by the driver during sendTurn
            const pendingCommit = sessionCommitQueues.get(sessionDto.id);
            if (pendingCommit) {
              await pendingCommit.catch(() => {});
            }

            return {
              sessionId: sessionDto.id,
              turnId,
              runId,
              ...(requestId ? { requestId } : {}),
              disposition: 'started',
              status: turnMeta.terminalStatus ?? (turnMeta.settled ? 'unknown' : 'running'),
              runtimeInstanceId,
              runtimeRunId,
              dataInstanceId,
              harnessId: sessionDto.harnessId,
              turnGeneration,
            };
          } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            await flushSessionDeltasAndWait(sessionDto.id);
            await sessionCommitQueues.get(sessionDto.id);
            if (turnMeta.terminalStatus) {
              return {
                sessionId: sessionDto.id, turnId, runId, requestId, disposition: 'started',
                status: turnMeta.terminalStatus, runtimeInstanceId, runtimeRunId, dataInstanceId,
                harnessId: sessionDto.harnessId, turnGeneration,
              };
            }
            if (turnMeta.settled) {
              throw err;
            }
            const receiptStatus: SessionTurnReceiptDto['status'] = dispatchStarted ? 'unknown' : 'failed';
            turnMeta.settled = true;
            recordSettledTurn(turnId);
            if (activeTurnMeta.get(sessionDto.id) === turnMeta) activeTurnMeta.delete(sessionDto.id);
            if (dispatchStarted) {
              pendingRecoveries.set(sessionDto.id, {
                sessionId: sessionDto.id,
                turnId,
                runId,
                dataInstanceId,
                reason: `外部发送结果未知: ${message}`,
                recordedAt: Date.now(),
              });
            }
            await enqueueSessionCommit(sessionDto.id, async () => {
              await commitToData(sessionDto.id, dataInstanceId, {
                sessionId: sessionDto.id,
                sessionPatch: { status: 'error' },
                runFinish: {
                  runId,
                  status: 'failed',
                  failureClass: dispatchStarted ? 'unknown_outcome' : 'dispatch_error',
                  endedAt: Date.now(),
                },
                settleRunningItemsStatus: 'interrupted',
                events: [
                  {
                    type: 'turn.failed',
                    turnId,
                    payload: {
                      message,
                      code: dispatchStarted ? 'unknown_outcome' : 'dispatch_error',
                      harnessId: sessionDto.harnessId,
                      harnessKind: sessionDto.harnessKind,
                      model: sessionDto.model,
                    },
                  },
                  {
                    type: 'session.status',
                    payload: { status: 'error' },
                  },
                ],
                ...(requestId && requestHash
                  ? {
                      turnReceipt: {
                        sessionId: sessionDto.id,
                        requestId,
                        requestHash,
                        turnId,
                        runId,
                        status: receiptStatus,
                        runtimeInstanceId,
                        runtimeRunId,
                        createdAt: startedAt,
                        updatedAt: Date.now(),
                      },
                    }
                  : {}),
              }).catch(() => {});
            });
            throw err;
          }
        };
        return lookupOnly ? execute() : withSessionStartup(req.sessionId, execute);
      };

      const runtimeService: SessionRuntimeServiceV1 = {
        async getRuntimeInfo() {
          if (!active) {
            return peerErr('plugin_disabled', `默认会话运行插件 (${runtimeInstanceId}) 已停用`);
          }
          return peerOk({
            runtimeInstanceId,
            runtimeRunId,
            acceptingTurns,
            activeTurnCount: activeTurnMeta.size,
            liveHandleCount: liveHandles.size,
            pendingRecoveryCount: pendingRecoveries.size,
            providerRecoveries: [...recoveryResults.values()],
          });
        },

        async sendTurn(req) {
          if (!active || !acceptingTurns) {
            return peerErr('plugin_disabled', `默认会话运行插件 (${runtimeInstanceId}) 已停用或正在排空`);
          }
          try {
            const receipt = await executeSendTurn(req);
            return peerOk(receipt);
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            const code = err instanceof PluginApiError ? err.code : 'E_INTERNAL';
            if (code === 'E_CONFLICT') return peerErr('conflict', msg);
            if (msg.startsWith('会话不存在')) return peerErr('not_found', msg);
            if (code === 'E_PLUGIN_DISABLED') return peerErr('plugin_disabled', msg);
            if (code === 'E_INVALID_INPUT') return peerErr('invalid_request', msg);
            if (code === 'E_PERMISSION_DENIED') return peerErr('permission_denied', msg);
            return peerErr('conflict', msg);
          }
        },

        async getTurnStatus(req) {
          if (!active) {
            return peerErr('plugin_disabled', `默认会话运行插件 (${runtimeInstanceId}) 已停用`);
          }
          const activeMeta = activeTurnMeta.get(req.sessionId);
          const found = await findSessionWithProvider(pluginManager, req.sessionId).catch(() => null);
          let receipt: SessionTurnReceiptDto | null = null;
          if (req.requestId && found) {
            const r = await found.provider.service.getTurnReceipt({
              sessionId: req.sessionId,
              requestId: req.requestId,
            });
            receipt = r.ok ? r.value.receipt : null;
          }
          const activeDto: RuntimeActiveTurnStateDto | null = activeMeta
            ? {
                sessionId: req.sessionId,
                turnId: activeMeta.turnId,
                runId: activeMeta.runId,
                ...(activeMeta.requestId ? { requestId: activeMeta.requestId } : {}),
                runtimeInstanceId,
                runtimeRunId,
                dataInstanceId: activeMeta.dataInstanceId,
                harnessId: activeMeta.harnessId,
                harnessKind: activeMeta.harnessKind,
                model: activeMeta.model,
                actualModel: activeMeta.actualModel,
                turnGeneration: activeMeta.turnGeneration,
                startedAt: activeMeta.startedAt,
              }
            : null;
          return peerOk({
            active: activeDto,
            receipt,
            pendingRecovery: pendingRecoveries.get(req.sessionId) ?? null,
          });
        },

        async interrupt(req) {
          if (!active) {
            return peerErr('plugin_disabled', `默认会话运行插件 (${runtimeInstanceId}) 已停用`);
          }
          const tryNativeSessionCancel = (entry: LiveHandleEntry): boolean => {
            const cancelScope = {
              sessionId: req.sessionId,
              driverProviderInstanceId: entry.providerInstanceId,
            };
            if (
              entry.nativeBinding &&
              entry.handle.requestNativeSessionCancel &&
              deps.nativePort.isEnabled(cancelScope) &&
              deps.nativePort.isNativeLifecycleEnabled(cancelScope) &&
              deps.nativePort.hasCancelHook?.(cancelScope) &&
              entry.handle.requestNativeSessionCancel()
            ) {
              deps.nativePort.notifyCancelRequested(entry.nativeBinding, cancelScope);
              return true;
            }
            return false;
          };

          const resolveHostStopTimeoutMs = (entry: LiveHandleEntry): number => {
            const raw = entry.handle.confirmedStopTimeoutMs;
            if (typeof raw === 'number' && Number.isFinite(raw) && raw >= MIN_CONFIRMED_STOP_HOST_TIMEOUT_MS) {
              return Math.floor(raw);
            }
            return DEFAULT_CONFIRMED_STOP_HOST_TIMEOUT_MS;
          };

          const invokeConfirmedStop = async (
            entry: LiveHandleEntry,
            targetTurnId?: string,
          ): Promise<{ result: ConfirmedInterruptResult; hostTimedOut: boolean }> => {
            const hostWaitTimeoutMs = resolveHostStopTimeoutMs(entry);
            let hostTimedOut = false;
            let waitTimer: ReturnType<typeof setTimeout> | undefined;
            try {
              const stopCall = (() => {
                try {
                  return Promise.resolve(
                    entry.handle.interruptConfirmed!({
                      ...(targetTurnId ? { turnId: targetTurnId } : {}),
                      ...(req.reason ? { reason: req.reason } : {}),
                    }),
                  );
                } catch (syncErr) {
                  return Promise.reject(syncErr);
                }
              })();
              void stopCall.catch(() => {});
              const result = await Promise.race([
                stopCall,
                new Promise<ConfirmedInterruptResult>((resolve) => {
                  waitTimer = setTimeout(() => {
                    hostTimedOut = true;
                    resolve({
                      outcome: 'unconfirmed',
                      ...(targetTurnId ? { turnId: targetTurnId } : {}),
                      message: `宿主等待驱动停止确认超时（${hostWaitTimeoutMs}ms），已释放当前会话句柄；已完成的操作不会被自动回滚，请人工核对工作区与进程状态`,
                      code: 'stop_confirmation_timeout',
                      handleDisposed: true,
                    });
                  }, hostWaitTimeoutMs);
                  waitTimer.unref?.();
                }),
              ]);
              return { result, hostTimedOut };
            } catch (err) {
              const detail = err instanceof Error && err.message ? err.message : String(err);
              return {
                hostTimedOut: false,
                result: {
                  outcome: 'unconfirmed',
                  ...(targetTurnId ? { turnId: targetTurnId } : {}),
                  message: detail.includes('不会自动回滚') || detail.includes('不会被自动回滚')
                    ? detail
                    : `驱动停止确认失败（${detail}），已释放当前会话句柄；已完成的操作不会被自动回滚，请人工核对工作区与进程状态`,
                  code: 'stop_unconfirmed',
                  handleDisposed: true,
                },
              };
            } finally {
              if (waitTimer) clearTimeout(waitTimer);
            }
          };

          const runConfirmedInterrupt = (
            meta: ActiveTurnMeta,
            entry: LiveHandleEntry,
          ): Promise<ServiceMethodResult<{ interrupted: boolean }>> => {
            if (meta.confirmedInterruptPromise) {
              return meta.confirmedInterruptPromise;
            }
            const targetTurnId = meta.turnId;
            meta.interrupting = true;

            if (!meta.settled) {
              entry.nativeToGlobalApprovalId.clear();
              deps.requestPort.cancelSessionApprovals(
                req.sessionId,
                '轮次已中断',
                (denied) => {
                  entry.nativeToGlobalApprovalId.delete(denied.nativeRequestId);
                },
                handleDriverGeneration(entry),
              );
            }

            // Flush deltas non-blockingly so they queue ahead of terminal events
            // without risking commit-queue deadlock before turn/cancel is sent.
            deltaCoalescer.flushSession(req.sessionId);
            flushSessionToolDeltas(req.sessionId, false);

            const stopPromise = invokeConfirmedStop(entry, targetTurnId);
            const task = (async (): Promise<ServiceMethodResult<{ interrupted: boolean }>> => {
              const { result: confirmResult, hostTimedOut } = await stopPromise;

              // Drain queued host event commits BEFORE disposing the handle so driver-emitted
              // terminal events pass the entry.disposed fence and persist durably.
              await drainSessionCommits(
                req.sessionId,
                hostTimedOut ? 1_500 : CONFIRMED_STOP_COMMIT_DRAIN_TIMEOUT_MS,
              );

              if (meta.settled && meta.terminalStatus) {
                const shouldDispose =
                  hostTimedOut ||
                  confirmResult.handleDisposed === true ||
                  confirmResult.outcome === 'unconfirmed' ||
                  entry.handle.isReusable?.() === false;
                if (shouldDispose && liveHandles.get(entry.key) === entry) {
                  await disposeEntryBounded(entry);
                }
                if (meta.terminalStatus === 'completed') {
                  return peerOk({ interrupted: false });
                }
                if (meta.terminalStatus === 'cancelled') {
                  return peerOk({ interrupted: true });
                }
                if (meta.terminalStatus === 'failed') {
                  if (confirmResult.outcome === 'unconfirmed' || hostTimedOut) {
                    const msg =
                      confirmResult.message ||
                      '无法确认轮次已停止，已释放当前会话句柄；已完成的操作不会被自动回滚，请人工核对工作区与进程状态';
                    return peerErr('conflict', msg);
                  }
                  return peerOk({ interrupted: false });
                }
                const fallbackMsg =
                  confirmResult.message ||
                  '无法确认轮次终态，已完成的操作不会被自动回滚，请人工核对工作区与进程状态';
                return peerErr('conflict', fallbackMsg);
              }

              // No persisted terminal event arrived after confirmed stop + commit drain:
              // never fabricate turn.cancelled or force session status to 'idle'.
              const failureCode =
                confirmResult.code ||
                (hostTimedOut ? 'stop_confirmation_timeout' : 'stop_unconfirmed');
              const failureMessage =
                confirmResult.message ||
                (confirmResult.outcome === 'unconfirmed'
                  ? '无法确认轮次已停止，已释放当前会话句柄；已完成的操作不会被自动回滚，请人工核对工作区与进程状态'
                  : `驱动返回停止结果（${confirmResult.outcome}）但未落库有效终态事件，已释放当前会话句柄；已完成的操作不会被自动回滚，请人工核对工作区与进程状态`);

              entry.nativeToGlobalApprovalId.clear();
              deps.requestPort.cancelSessionApprovals(
                req.sessionId,
                '轮次停止确认失败',
                (denied) => {
                  entry.nativeToGlobalApprovalId.delete(denied.nativeRequestId);
                },
                handleDriverGeneration(entry),
              );

              if (!meta.settled && !settledTurnIds.has(targetTurnId)) {
                meta.settled = true;
                recordSettledTurn(targetTurnId);
                if (activeTurnMeta.get(req.sessionId) === meta) {
                  activeTurnMeta.delete(req.sessionId);
                }
                const found = await findSessionWithProvider(pluginManager, req.sessionId, meta.dataInstanceId).catch(() => null);
                if (found) {
                  const now = Date.now();
                  await enqueueSessionCommit(req.sessionId, async () => {
                    await commitToData(req.sessionId, found.provider.instanceId, {
                      sessionId: req.sessionId,
                      sessionPatch: { status: 'error' },
                      runFinish: {
                        runId: meta.runId,
                        status: 'failed',
                        failureClass: failureCode,
                        endedAt: now,
                      },
                      settleRunningItemsStatus: 'interrupted',
                      events: [
                        {
                          type: 'turn.failed',
                          turnId: targetTurnId,
                          payload: {
                            message: failureMessage,
                            code: failureCode,
                            failureClass: failureCode,
                            harnessId: meta.harnessId,
                            harnessKind: meta.harnessKind,
                            model: meta.model,
                            actualModel: meta.actualModel,
                          },
                        },
                        { type: 'session.status', payload: { status: 'error' } },
                      ],
                      ...(meta.requestId && meta.requestHash
                        ? {
                            turnReceipt: {
                              sessionId: req.sessionId,
                              requestId: meta.requestId,
                              requestHash: meta.requestHash,
                              turnId: meta.turnId,
                              runId: meta.runId,
                              status: 'failed',
                              runtimeInstanceId,
                              runtimeRunId,
                              createdAt: meta.startedAt,
                              updatedAt: now,
                            },
                          }
                        : {}),
                    }).then(() => {
                      meta.terminalStatus = 'failed';
                    }).catch(() => {});
                  });
                }
                deps.collabPort.notifyOrchestratorTurnFailed?.(req.sessionId, failureMessage);
                deps.collabPort.notifyOrchestratorParentIdle(req.sessionId);
              }

              if (liveHandles.get(entry.key) === entry) {
                await disposeEntryBounded(entry);
              }
              return peerErr('conflict', failureMessage);
            })();

            meta.confirmedInterruptPromise = task;
            return task;
          };

          const initialMeta = activeTurnMeta.get(req.sessionId);
          if (initialMeta?.confirmedInterruptPromise) {
            return initialMeta.confirmedInterruptPromise;
          }
          if (initialMeta) {
            const initialEntry = liveHandles.get(handleKey(req.sessionId, initialMeta.harnessId));
            if (initialEntry && !initialEntry.disposed) {
              if (tryNativeSessionCancel(initialEntry)) {
                return peerOk({ interrupted: true });
              }
              if (typeof initialEntry.handle.interruptConfirmed === 'function') {
                return runConfirmedInterrupt(initialMeta, initialEntry);
              }
            }
          }

          if (initialMeta) initialMeta.interrupting = true;
          await Promise.race([
            flushSessionDeltasAndWait(req.sessionId),
            new Promise<void>((r) => { const t = setTimeout(r, 1000); t.unref?.(); }),
          ]);
          const meta = activeTurnMeta.get(req.sessionId);
          if (meta?.confirmedInterruptPromise) {
            return meta.confirmedInterruptPromise;
          }
          const found = await findSessionWithProvider(pluginManager, req.sessionId, meta?.dataInstanceId);
          const targetHarnessId = meta?.harnessId ?? found?.session.harnessId;
          let interruptedHandle = false;
          if (targetHarnessId) {
            const entry = liveHandles.get(handleKey(req.sessionId, targetHarnessId));
            if (entry && !entry.disposed) {
              if (tryNativeSessionCancel(entry)) {
                return peerOk({ interrupted: true });
              }
              if (typeof entry.handle.interruptConfirmed === 'function') {
                const currentMeta = activeTurnMeta.get(req.sessionId);
                if (currentMeta) {
                  if (initialMeta && currentMeta === initialMeta) {
                    return runConfirmedInterrupt(currentMeta, entry);
                  }
                  if (!initialMeta) {
                    // Do not harm a brand-new turn that started after an idle interrupt call.
                    return peerOk({ interrupted: false });
                  }
                }
                if (found && (found.session.status === 'running' || found.session.status === 'awaiting_approval')) {
                  entry.nativeToGlobalApprovalId.clear();
                  deps.requestPort.cancelSessionApprovals(
                    req.sessionId,
                    '轮次已中断',
                    (denied) => {
                      entry.nativeToGlobalApprovalId.delete(denied.nativeRequestId);
                    },
                    handleDriverGeneration(entry),
                  );
                  const { result: confirmResult, hostTimedOut } = await invokeConfirmedStop(entry);
                  await drainSessionCommits(
                    req.sessionId,
                    hostTimedOut ? 1_500 : CONFIRMED_STOP_COMMIT_DRAIN_TIMEOUT_MS,
                  );
                  if (confirmResult.outcome === 'unconfirmed' || hostTimedOut) {
                    const msg =
                      confirmResult.message ||
                      '无法确认轮次已停止，已释放当前会话句柄；已完成的操作不会被自动回滚，请人工核对工作区与进程状态';
                    await enqueueSessionCommit(req.sessionId, async () => {
                      const latest = await found.provider.service.getSession({ sessionId: req.sessionId }).catch(() => null);
                      const status = latest?.ok ? latest.value.session?.status : found.session.status;
                      if (status === 'running' || status === 'awaiting_approval') {
                        await commitToData(req.sessionId, found.provider.instanceId, {
                          sessionId: req.sessionId,
                          sessionPatch: { status: 'error' },
                          settleRunningItemsStatus: 'interrupted',
                          events: [{ type: 'session.status', payload: { status: 'error' } }],
                        }).catch(() => {});
                      }
                    });
                    deps.collabPort.notifyOrchestratorTurnFailed?.(req.sessionId, msg);
                    deps.collabPort.notifyOrchestratorParentIdle(req.sessionId);
                    if (liveHandles.get(entry.key) === entry) {
                      await disposeEntryBounded(entry);
                    }
                    return peerErr('conflict', msg);
                  }
                  if ((confirmResult.handleDisposed || entry.handle.isReusable?.() === false) && liveHandles.get(entry.key) === entry) {
                    await disposeEntryBounded(entry);
                  }
                  await enqueueSessionCommit(req.sessionId, async () => {
                    const latest = await found.provider.service.getSession({ sessionId: req.sessionId }).catch(() => null);
                    const status = latest?.ok ? latest.value.session?.status : found.session.status;
                    if (status === 'running' || status === 'awaiting_approval') {
                      const nextStatus = confirmResult.outcome === 'failed' ? 'error' : 'idle';
                      await commitToData(req.sessionId, found.provider.instanceId, {
                        sessionId: req.sessionId,
                        sessionPatch: { status: nextStatus },
                        settleRunningItemsStatus: 'interrupted',
                        events: [{ type: 'session.status', payload: { status: nextStatus } }],
                      }).catch(() => {});
                    }
                  });
                  if (confirmResult.outcome === 'cancelled') {
                    deps.collabPort.notifyOrchestratorTurnCancelled(req.sessionId);
                  }
                  return peerOk({ interrupted: confirmResult.outcome === 'cancelled' });
                }
                if (entry.handle.isReusable?.() === false && liveHandles.get(entry.key) === entry) {
                  await disposeEntryBounded(entry);
                }
                return peerOk({ interrupted: false });
              }
              interruptedHandle = true;
              await Promise.race([
                entry.handle.interrupt().catch(() => {}),
                new Promise<void>((r) => { const t = setTimeout(r, 2000); t.unref?.(); }),
              ]);
            }
          }

          let settledStaleStatus = false;
          if (meta && !meta.settled) {
            meta.settled = true;
            recordSettledTurn(meta.turnId);
            activeTurnMeta.delete(req.sessionId);
            if (found) {
              const now = Date.now();
              await enqueueSessionCommit(req.sessionId, async () => {
                await commitToData(req.sessionId, found.provider.instanceId, {
                  sessionId: req.sessionId,
                  sessionPatch: { status: 'idle' },
                  runFinish: { runId: meta.runId, status: 'cancelled', endedAt: now },
                  settleRunningItemsStatus: 'interrupted',
                  events: [
                    {
                      type: 'turn.cancelled',
                      turnId: meta.turnId,
                      payload: {
                        harnessId: meta.harnessId,
                        harnessKind: meta.harnessKind,
                        reason: req.reason ?? 'user_interrupt',
                      },
                    },
                    { type: 'session.status', payload: { status: 'idle' } },
                  ],
                  ...(meta.requestId && meta.requestHash
                    ? {
                        turnReceipt: {
                          sessionId: req.sessionId,
                          requestId: meta.requestId,
                          requestHash: meta.requestHash,
                          turnId: meta.turnId,
                          runId: meta.runId,
                          status: 'cancelled',
                          runtimeInstanceId,
                          runtimeRunId,
                          createdAt: meta.startedAt,
                          updatedAt: now,
                        },
                      }
                    : {}),
                }).then(() => { meta.terminalStatus = 'cancelled'; }).catch(() => {});
              });
            }
          } else if (found && (found.session.status === 'running' || found.session.status === 'awaiting_approval')) {
            settledStaleStatus = true;
            await enqueueSessionCommit(req.sessionId, async () => {
              await commitToData(req.sessionId, found.provider.instanceId, {
                sessionId: req.sessionId,
                sessionPatch: { status: 'idle' },
                settleRunningItemsStatus: 'interrupted',
                events: [{ type: 'session.status', payload: { status: 'idle' } }],
              }).catch(() => {});
            });
          }

          deps.requestPort.cancelSessionApprovals(req.sessionId, '轮次已中断', (denied) => {
            if (!targetHarnessId) return;
            const entry = liveHandles.get(handleKey(req.sessionId, targetHarnessId));
            if (entry) {
              entry.nativeToGlobalApprovalId.delete(denied.nativeRequestId);
              void entry.handle.resolveApproval(denied.nativeRequestId, 'deny', '轮次已中断').catch(() => {});
            }
          });
          if (interruptedHandle || Boolean(meta) || settledStaleStatus) {
            deps.collabPort.notifyOrchestratorTurnCancelled(req.sessionId);
          }
          return peerOk({ interrupted: interruptedHandle || Boolean(meta) });
        },

        async applyConfig(req) {
          if (!active) {
            return peerErr('plugin_disabled', `默认会话运行插件 (${runtimeInstanceId}) 已停用`);
          }
          const found = await findSessionWithProvider(pluginManager, req.sessionId);
          if (!found) return peerErr('not_found', `会话不存在: ${req.sessionId}`);
          const current = found.session;
          if (deps.collabPort.isReadOnlyDelegation?.(req.sessionId) &&
              req.patch.permissionMode !== undefined && req.patch.permissionMode !== 'plan') {
            return peerErr('permission_denied', '只读委派的沙箱不能切换为可写');
          }
          const patch = {
            ...(req.patch.model !== undefined
              ? { model: req.patch.model, actualModel: null, modelReroutedReason: null }
              : {}),
            ...(req.patch.reasoningEffort !== undefined ? { reasoningEffort: req.patch.reasoningEffort } : {}),
            ...(req.patch.permissionMode !== undefined ? { permissionMode: req.patch.permissionMode } : {}),
          };
          const modelChanged = req.patch.model !== undefined && req.patch.model !== current.model;
          const modelUpdate = modelChanged
            ? await found.provider.service.commitBatch({
                sessionId: req.sessionId,
                sessionPatch: patch,
                events: [clearContextSnapshot(current.harnessId, current.usage)],
              })
            : null;
          const updRes = modelUpdate ?? await found.provider.service.updateSession({ sessionId: req.sessionId, patch });
          const updated = updRes.ok && updRes.value.session ? updRes.value.session : current;
          if (modelUpdate?.ok) publishCommitted(updated, modelUpdate.value.committedEvents);
          const live = liveHandles.get(handleKey(req.sessionId, updated.harnessId));
          let status: SessionConfigReceiptDto['status'] = 'pending_next_session';
          let note: string | undefined;
          let confirmed: SessionConfigReceiptDto['confirmed'] = {
            model: updated.model,
            actualModel: null,
            reasoningEffort: updated.reasoningEffort,
            permissionMode: updated.permissionMode,
          };

          if (req.configAlreadyApplied) {
            status = 'applied';
            confirmed.actualModel = updated.actualModel ?? null;
          } else if (live && !live.disposed && current.status === 'idle') {
            if (
              req.patch.permissionMode !== undefined
              && live.adapter.capabilities.permissionModes.length > 0
              && !live.adapter.capabilities.permissionModes.includes(req.patch.permissionMode as PermissionMode)
            ) {
              status = 'unsupported';
              note = `驱动 ${live.harnessId} 不支持权限模式 ${req.patch.permissionMode}`;
            } else if (live.handle.updateConfig) {
              live.lastConfirmedConfig = undefined;
              const previousPermissionMode = live.requestedPermissionMode;
              live.requestedPermissionMode = updated.permissionMode as PermissionMode;
              try {
                const driverReceipt = await live.handle.updateConfig({
                  model: updated.model,
                  reasoningEffort: (updated.reasoningEffort as ReasoningEffort | null) ?? null,
                  permissionMode: updated.permissionMode as PermissionMode,
                });
                const pendingCommit = sessionCommitQueues.get(req.sessionId);
                if (pendingCommit) await pendingCommit.catch(() => {});
                if (driverReceipt && typeof driverReceipt === 'object' && 'status' in driverReceipt) {
                  status = driverReceipt.status;
                  if (driverReceipt.note) note = driverReceipt.note;
                  if (driverReceipt.confirmed) {
                    confirmed = {
                      model: (driverReceipt.confirmed.model as string | null | undefined) ?? updated.model,
                      actualModel: (driverReceipt.confirmed.actualModel as string | null | undefined)
                        ?? (driverReceipt.confirmed.model as string | null | undefined)
                        ?? null,
                      reasoningEffort: (driverReceipt.confirmed.reasoningEffort as ReasoningEffort | null | undefined)
                        ?? updated.reasoningEffort,
                      permissionMode: (driverReceipt.confirmed.permissionMode as PermissionMode | undefined)
                        ?? updated.permissionMode,
                    };
                  }
                } else {
                  status = 'pending_next_session';
                  note = '驱动未返回配置接受回执';
                }
                const confirmedCfg = (live as LiveHandleEntry).lastConfirmedConfig;
                if (!driverReceipt && confirmedCfg && (req.patch.permissionMode === undefined || confirmedCfg.permissionEnforcement !== undefined)) status = 'applied'; // explicit driver event is an acceptance receipt
                if (confirmedCfg && status === 'applied') {
                  confirmed = {
                    model: confirmedCfg.model ?? updated.model,
                    actualModel: confirmedCfg.actualModel ?? confirmedCfg.model ?? null,
                    reasoningEffort: (confirmedCfg.thoughtLevel as ReasoningEffort | null | undefined)
                      ?? updated.reasoningEffort,
                    permissionMode: updated.permissionMode,
                    permissionEnforcement: confirmedCfg.permissionEnforcement ?? null,
                  };
                }
              } catch (err) {
                live.requestedPermissionMode = previousPermissionMode;
                const errCode =
                  err && typeof err === 'object' && 'code' in err && typeof (err as { code?: unknown }).code === 'string'
                    ? (err as { code: string }).code
                    : undefined;
                note = err instanceof Error ? err.message : String(err);
                if (errCode === 'E_NOT_SUPPORTED') {
                  status = 'unsupported';
                } else if (errCode === 'E_PENDING_NEXT_SESSION') {
                  await disposeLiveHandleEntry(live);
                  status = 'pending_next_session';
                } else {
                  status = 'rejected';
                }
              }
            } else {
              await disposeLiveHandleEntry(live);
              status = 'pending_next_session';
              note = '当前驱动不支持热切换配置，已释放旧句柄并在下次发送时应用';
            }
          } else {
            if (req.patch.permissionMode !== undefined && live && !live.disposed) {
              live.requestedPermissionMode = updated.permissionMode as PermissionMode;
              live.handle.syncPermissionMode?.(updated.permissionMode as PermissionMode);
            }
            const targetAdapter = deps.driverPort.getAdapter(updated.harnessId, {
              sessionId: req.sessionId,
              workspaceId: updated.workspaceId,
            });
            if (
              req.patch.permissionMode !== undefined
              && targetAdapter
              && targetAdapter.capabilities.permissionModes.length > 0
              && !targetAdapter.capabilities.permissionModes.includes(req.patch.permissionMode as PermissionMode)
            ) {
              status = 'unsupported';
              note = `驱动 ${updated.harnessId} 不支持权限模式 ${req.patch.permissionMode}`;
            }
          }

          if (req.patch.permissionMode !== undefined) {
            const policy = deps.getPluginManager().resolveCapabilityBinding('approval.policy.v1', { sessionId: req.sessionId, workspaceId: updated.workspaceId });
            await deps.requestPort.recordMode({ sessionId: req.sessionId, requested: req.patch.permissionMode as PermissionMode,
              policyInstanceId: policy.instanceId ?? null, policyRevision: null,
              status: status === 'applied' && confirmed.permissionEnforcement === 'client_guard' ? 'policy_handled' : status,
              driverRequested: { permissionMode: req.patch.permissionMode }, driverAccepted: status === 'applied' ? { ...confirmed, modeId: live?.lastConfirmedConfig?.modeId ?? null } : undefined,
              execution: status === 'applied' ? confirmed.permissionEnforcement === 'client_guard' ? 'per_request_policy' : 'driver' : 'none', note });
          }
          return peerOk({
            sessionId: req.sessionId,
            harnessId: updated.harnessId,
            requested: {
              ...(req.patch.model !== undefined ? { model: req.patch.model } : {}),
              ...(req.patch.reasoningEffort !== undefined ? { reasoningEffort: req.patch.reasoningEffort } : {}),
              ...(req.patch.permissionMode !== undefined ? { permissionMode: req.patch.permissionMode } : {}),
            },
            confirmed,
            status,
            ...(note ? { note } : {}),
          });
        },

        async closeSession(req) {
          const targets = [...liveHandles.values()].filter((e) => e.sessionId === req.sessionId);
          await flushSessionDeltasAndWait(req.sessionId);
          await Promise.all(targets.map((e) => disposeLiveHandleEntry(e)));
          return peerOk({ closedHandles: targets.length });
        },

        async closeHarnessSessions(req) {
          const targets = [...liveHandles.values()].filter((e) => e.harnessId === req.harnessId);
          await Promise.all(targets.map((e) => disposeLiveHandleEntry(e)));
          return peerOk({ closedHandles: targets.length });
        },

        async listActiveTurns(req) {
          if (!active) {
            return peerErr('plugin_disabled', `默认会话运行插件 (${runtimeInstanceId}) 已停用`);
          }
          const turns: RuntimeActiveTurnStateDto[] = [];
          for (const [sessionId, meta] of activeTurnMeta.entries()) {
            if (req?.workspaceId) {
              const found = await findSessionWithProvider(pluginManager, sessionId, meta.dataInstanceId).catch(() => null);
              if (found?.session.workspaceId !== req.workspaceId) continue;
            }
            turns.push({
              sessionId,
              turnId: meta.turnId,
              runId: meta.runId,
              ...(meta.requestId ? { requestId: meta.requestId } : {}),
              runtimeInstanceId,
              runtimeRunId,
              dataInstanceId: meta.dataInstanceId,
              harnessId: meta.harnessId,
              harnessKind: meta.harnessKind,
              model: meta.model,
              actualModel: meta.actualModel,
              turnGeneration: meta.turnGeneration,
              startedAt: meta.startedAt,
            });
          }
          return peerOk({ turns });
        },

        async listPendingRecoveries() {
          if (!active) {
            return peerErr('plugin_disabled', `默认会话运行插件 (${runtimeInstanceId}) 已停用`);
          }
          return peerOk({ recoveries: [...pendingRecoveries.values()] });
        },

        async recoverStaleRuns(req) {
          if (!active) {
            return peerErr('plugin_disabled', `默认会话运行插件 (${runtimeInstanceId}) 已停用`);
          }
          try {
            const providers = req?.dataInstanceId
              ? [resolveSessionDataProvider(pluginManager, { explicitInstanceId: req.dataInstanceId })]
              : listActiveSessionDataProviders(pluginManager);
            const results = await Promise.all(providers.map(recoverProvider));
            const failures = results.filter(p => p.status === 'failed');
            if (failures.length) {
              return { ok: false, providers: results, error: { code: 'busy',
                message: failures.map(p => p.dataInstanceId + ' 恢复失败，可重试：' + p.error).join('；') } };
            }
            return peerOk({ recoveredCount: results.reduce((sum, p) => sum + p.recoveredCount, 0), providers: results });
          } catch (error) {
            return peerErr('plugin_disabled', error instanceof Error ? error.message : String(error));
          }
        },

        async switchHarness(req) {
          if (!active) {
            return peerErr('plugin_disabled', `默认会话运行插件 (${runtimeInstanceId}) 已停用`);
          }
          const found = await findSessionWithProvider(pluginManager, req.sessionId);
          if (!found) {
            return peerErr('not_found', `会话不存在: ${req.sessionId}`);
          }
          const session = found.session;
          if (session.status === 'running' || session.status === 'awaiting_approval') {
            return peerErr('conflict', '会话正在运行或等待审批，无法切换实例');
          }
          const targetId = req.targetHarnessId.trim();
          if (!targetId) {
            return peerErr('invalid_request', '缺少 targetHarnessId');
          }
          const targetAdapter = deps.driverPort.getAdapter(targetId, {
            sessionId: session.id,
            workspaceId: session.workspaceId,
            driverProviderInstanceId: req.driverProviderInstanceId,
          });
          if (!targetAdapter) {
            return peerErr('invalid_request', `目标 Harness 实例不存在: ${targetId}`);
          }
          const trusted = canUseBinding(session, targetAdapter.id, targetAdapter);
          const forceFresh = req.forceFreshNativeSession === true || !trusted;
          const existingRes = await found.provider.service.getHarnessBinding({
            sessionId: session.id,
            harnessId: targetAdapter.id,
          });
          const existingBinding = trusted && existingRes.ok ? existingRes.value.binding : null;
          const nextNativeSessionId = forceFresh ? null : (existingBinding?.nativeSessionId ?? null);
          const resolvedModel = req.targetModel !== undefined ? req.targetModel : (existingBinding?.lastModel ?? null);
          const resolvedEffort = req.reasoningEffort !== undefined ? req.reasoningEffort : (existingBinding?.lastEffort ?? null);
          const resolvedSyncMode = req.syncMode ?? session.contextSyncMode ?? 'auto';
          const participating = Array.from(
            new Set([...(session.participatingHarnesses ?? []), session.harnessId, targetAdapter.id]),
          );
          const commitRes = await found.provider.service.commitBatch({
            sessionId: session.id,
            sessionPatch: {
              harnessId: targetAdapter.id,
              harnessKind: targetAdapter.kind,
              nativeSessionId: nextNativeSessionId,
              participatingHarnesses: participating,
              contextSyncMode: resolvedSyncMode,
              model: resolvedModel,
              actualModel: existingBinding?.lastActualModel ?? null,
              modelReroutedReason: null,
              reasoningEffort: resolvedEffort,
              status: session.status === 'error' ? 'idle' : session.status,
            },
            bindingUpsert: existingBinding
              ? (forceFresh
                  ? {
                      ...existingBinding,
                      nativeSessionId: null,
                      syncedUpToSeq: 0,
                      driverUsed: null,
                      updatedAt: Date.now(),
                    }
                  : {
                      ...existingBinding,
                      harnessKind: targetAdapter.kind,
                      lastModel: resolvedModel,
                      lastEffort: resolvedEffort,
                      updatedAt: Date.now(),
                    })
              : {
                  sessionId: session.id,
                  harnessId: targetAdapter.id,
                  harnessKind: targetAdapter.kind,
                  nativeSessionId: null,
                  lastModel: resolvedModel,
                  lastActualModel: null,
                  lastEffort: resolvedEffort,
                  syncedUpToSeq: 0,
                  driverUsed: null,
                  updatedAt: Date.now(),
                },
            events: [{
              type: 'session.harness_switched',
              payload: {
                fromHarnessId: session.harnessId,
                fromHarnessKind: session.harnessKind,
                toHarnessId: targetAdapter.id,
                toHarnessKind: targetAdapter.kind,
                toModel: resolvedModel,
                forceFreshNativeSession: forceFresh,
                ...(req.initiatedByPlugin ? { initiatedByPlugin: req.initiatedByPlugin } : {}),
              },
            }],
          });
          if (!commitRes.ok) {
            return peerErr('invalid_request', commitRes.error.message);
          }
          if (forceFresh) await disposeLiveHandle(session.id, targetAdapter.id);
          deps.driverPort.recordSessionDriverOwner?.(session.id, targetAdapter.providerInstanceId, session.workspaceId);
          publishCommitted(commitRes.value.session, commitRes.value.committedEvents);
          const updatedDto = commitRes.value.session ?? session;
          return peerOk({ session: updatedDto, ok: true as const });
        },

        async postSystemNotice(req) {
          if (!active) {
            return peerErr('plugin_disabled', `默认会话运行插件 (${runtimeInstanceId}) 已停用`);
          }
          const found = await findSessionWithProvider(pluginManager, req.sessionId);
          if (!found) {
            return peerErr('not_found', `会话不存在: ${req.sessionId}`);
          }
          const commitRes = await found.provider.service.commitBatch({
            sessionId: found.session.id,
            events: [{
              type: 'handoff.system_notice',
              payload: {
                level: req.level,
                message: req.message,
                ...(req.code ? { code: req.code } : {}),
                ...(req.pluginId ? { pluginId: req.pluginId } : {}),
              },
            }],
          });
          if (!commitRes.ok) {
            return peerErr('invalid_request', commitRes.error.message);
          }
          publishCommitted(commitRes.value.session, commitRes.value.committedEvents);
          return peerOk({ ok: true as const });
        },

        async drainAndStop() {
          acceptingTurns = false;
          const activeIds = [...activeTurnMeta.keys()];
          for (const sid of activeIds) {
            await flushSessionDeltasAndWait(sid);
          }
          deltaCoalescer.flushAll();
          const handles = [...liveHandles.values()];
          await Promise.all(handles.map((e) => disposeLiveHandleEntry(e)));
          activeTurnMeta.clear();
          return peerOk({
            drainedTurns: activeIds.length,
            closedHandles: handles.length,
          });
        },
      };

      const controller: SessionRuntimeDefaultController = {
        isActive: () => active,
        withSessionOperation: withSessionStartup,
        sendTurnWithLegacyOptions: (req, legacyOpts) => executeSendTurn(req, legacyOpts),
        hasLiveHandle: (sessionId, harnessId, expectedHandle) => {
          const entry = liveHandles.get(handleKey(sessionId, harnessId));
          if (!entry || entry.disposed) return false;
          return expectedHandle ? entry.handle === expectedHandle : true;
        },
        getLiveHandle: (sessionId, harnessId) => {
          const entry = liveHandles.get(handleKey(sessionId, harnessId));
          return entry && !entry.disposed ? entry.handle : undefined;
        },
        ensureLiveHandleForCommand: async (sessionId, harnessId) => {
          if (deps.collabPort.isReadOnlyDelegation?.(sessionId)) {
            throw new PluginApiError('E_PERMISSION_DENIED', '只读委派不能执行原生命令');
          }
          const found = await findSessionWithProvider(pluginManager, sessionId);
          if (!found) throw new PluginApiError('E_INVALID_INPUT', `Session not found: ${sessionId}`);
          const entry = await ensureLiveHandle(
            found.session,
            found.provider.service,
            found.provider.instanceId,
            harnessId,
            false,
            false,
          );
          return entry.handle;
        },
        resolveApprovalOnLiveHandle: async (
          sessionId,
          nativeRequestId,
          decision,
          comment,
          secretPayload,
          questionAnswer,
        ) => {
          for (const entry of liveHandles.values()) {
            if (entry.disposed || entry.sessionId !== sessionId) continue;
            if (!entry.nativeToGlobalApprovalId.has(nativeRequestId)) continue;
            entry.nativeToGlobalApprovalId.delete(nativeRequestId);
            if (secretPayload !== undefined) {
              if (decision === 'deny') {
                await entry.handle.resolveApproval(nativeRequestId, 'deny', comment ?? '用户拒绝提供凭据');
              } else if (entry.handle.resolveSecret) {
                await entry.handle.resolveSecret(nativeRequestId, secretPayload);
              } else {
                await entry.handle.resolveApproval(nativeRequestId, 'allow_once', secretPayload);
              }
            } else if (questionAnswer !== undefined) {
              if (decision !== 'deny' && entry.handle.resolveQuestion) {
                await entry.handle.resolveQuestion(nativeRequestId, questionAnswer);
              } else {
                await entry.handle.resolveApproval(nativeRequestId, decision, comment);
              }
            } else {
              await entry.handle.resolveApproval(nativeRequestId, decision, comment);
            }
            return true;
          }
          return false;
        },
        settleHeldNativeTurn: ({ binding, turnId, settlement }) => {
          const meta = activeTurnMeta.get(binding.sessionId);
          if (!meta || meta.turnId !== turnId || meta.settled) {
            return { settled: false, reason: 'already_settled_or_unknown_turn' };
          }
          const entry = liveHandles.get(handleKey(binding.sessionId, meta.harnessId));
          const currentBinding =
            entry?.nativeBinding ??
            deps.nativePort.getActiveBinding(binding.sessionId) ??
            null;
          if (
            currentBinding &&
            (currentBinding.runtimeId !== binding.runtimeId ||
              currentBinding.generation !== binding.generation)
          ) {
            return { settled: false, reason: 'stale_binding' };
          }
          if (!entry || entry.disposed) {
            return { settled: false, reason: 'handle_unavailable' };
          }
          entry.handle.releaseHeldTurn?.(turnId);
          deltaCoalescer.flushSession(binding.sessionId);
          flushSessionToolDeltas(binding.sessionId, true);

          let dataServiceRef;
          try {
            dataServiceRef = resolveData(binding.sessionId, entry.dataInstanceId);
          } catch {
            return { settled: false, reason: 'data_provider_unavailable' };
          }

          meta.settled = true;
          recordSettledTurn(turnId);
          activeTurnMeta.delete(binding.sessionId);
          const now = Date.now();
          const isErrorOutcome = settlement.kind === 'disconnected' || settlement.outcome === 'failed';
          const runStatus =
            settlement.kind === 'disconnected'
              ? 'failed'
              : settlement.outcome === 'completed'
                ? 'completed'
                : settlement.outcome === 'cancelled'
                  ? 'cancelled'
                  : 'failed';
          const terminalType =
            settlement.kind === 'disconnected'
              ? 'turn.failed'
              : settlement.outcome === 'completed'
                ? 'turn.completed'
                : settlement.outcome === 'cancelled'
                  ? 'turn.cancelled'
                  : 'turn.failed';
          const terminalPayload: Record<string, unknown> =
            settlement.kind === 'disconnected'
              ? {
                  message: settlement.reason,
                  code: 'native_transport_disconnected',
                  harnessId: meta.harnessId,
                  harnessKind: meta.harnessKind,
                  model: meta.model,
                }
              : settlement.outcome === 'completed'
                ? {
                    stopReason: settlement.stopReason ?? 'end_turn',
                    harnessId: meta.harnessId,
                    harnessKind: meta.harnessKind,
                    model: meta.model,
                    actualModel: meta.actualModel,
                  }
                : settlement.outcome === 'cancelled'
                  ? {
                      harnessId: meta.harnessId,
                      harnessKind: meta.harnessKind,
                    }
                  : {
                      message: settlement.message ?? 'Native turn failed',
                      ...(settlement.code ? { code: settlement.code } : {}),
                      ...(settlement.failureClass ? { failureClass: settlement.failureClass } : {}),
                      ...(settlement.resetAt !== undefined ? { resetAt: settlement.resetAt } : {}),
                      harnessId: meta.harnessId,
                      harnessKind: meta.harnessKind,
                      model: meta.model,
                    };

          // Invoke commitBatch synchronously up to its first await so in-process SQLite updates
          // land immediately within the synchronous NativeTurnSettlementSink call frame.
          const commitPromise = dataServiceRef.service.commitBatch({
            sessionId: binding.sessionId,
            sessionPatch: { status: isErrorOutcome ? 'error' : 'idle' },
            runFinish: {
              runId: meta.runId,
              status: runStatus,
              ...(settlement.kind === 'disconnected' ? { failureClass: 'native_transport_disconnected' } : {}),
              endedAt: now,
            },
            settleRunningItemsStatus: settlement.kind === 'eligible' && settlement.outcome === 'completed'
              ? 'completed'
              : 'interrupted',
            events: [
              { type: terminalType, turnId, payload: terminalPayload },
              { type: 'session.status', payload: { status: isErrorOutcome ? 'error' : 'idle' } },
            ],
            ...(meta.requestId && meta.requestHash
              ? {
                  turnReceipt: {
                    sessionId: binding.sessionId,
                    requestId: meta.requestId,
                    requestHash: meta.requestHash,
                    turnId: meta.turnId,
                    runId: meta.runId,
                    status: runStatus,
                    runtimeInstanceId,
                    runtimeRunId,
                    createdAt: meta.startedAt,
                    updatedAt: now,
                  },
                }
              : {}),
          });
          void commitPromise.then((res) => {
            if (res.ok) {
              meta.terminalStatus = runStatus;
              publishCommitted(res.value.session, res.value.committedEvents);
            }
          }).catch(() => {});

          if (settlement.kind === 'disconnected' || (settlement.kind === 'eligible' && settlement.outcome !== 'completed')) {
            deps.requestPort.cancelSessionApprovals(binding.sessionId, '轮次已结束', (denied) => {
              entry.nativeToGlobalApprovalId.delete(denied.nativeRequestId);
              void entry.handle.resolveApproval(denied.nativeRequestId, 'deny', '轮次已结束').catch(() => {});
            });
            const isFailed = settlement.kind === 'disconnected' || settlement.outcome === 'failed';
            if (isFailed && deps.collabPort.notifyOrchestratorTurnFailed) {
              const failMsg = settlement.kind === 'disconnected'
                ? settlement.reason
                : (settlement.message ?? 'Native turn failed');
              deps.collabPort.notifyOrchestratorTurnFailed(binding.sessionId, failMsg);
            } else {
              deps.collabPort.notifyOrchestratorTurnCancelled(binding.sessionId);
            }
            deps.collabPort.notifyOrchestratorParentIdle(binding.sessionId);
          } else {
            deps.requestPort.expireSessionApprovals(binding.sessionId, (expired) => {
              entry.nativeToGlobalApprovalId.delete(expired.nativeRequestId);
              void entry.handle.resolveApproval(expired.nativeRequestId, 'deny', '轮次已结束').catch(() => {});
            });
            deps.collabPort.notifyOrchestratorTurnCompleted(binding.sessionId);
            deps.collabPort.notifyOrchestratorParentIdle(binding.sessionId);
          }
          if (meta.reloadHandle) void disposeLiveHandleEntry(entry);
          return { settled: true };
        },
        disposeSessionHandles,
        disposeLiveHandle,
        closeSessionsForHarness,
        listActiveTurnSessionIds: () => [...activeTurnMeta.keys()],
        listActiveTurnContexts: () => [...activeTurnMeta.entries()].map(([sessionId, meta]) => ({
          sessionId,
          harnessId: meta.harnessId,
          ...(meta.providerInstanceId ? { providerInstanceId: meta.providerInstanceId } : {}),
          dataInstanceId: meta.dataInstanceId,
        })),
        hasActiveTurn: (sessionId) => activeTurnMeta.has(sessionId),
        getActiveTurnId: (sessionId) => activeTurnMeta.get(sessionId)?.turnId,
        flushSessionDeltas: (sessionId) => {
          deltaCoalescer.flushSession(sessionId);
          flushSessionToolDeltas(sessionId, false);
        },
        getLiveHandleInfo: (sessionId, harnessId) => {
          const entry = liveHandles.get(handleKey(sessionId, harnessId));
          if (!entry || entry.disposed) return undefined;
          return {
            handle: entry.handle,
            pluginToolKey: entry.pluginToolKey,
            pluginToolLease: entry.pluginToolLease,
          };
        },
      };

      deps.nativePort.bindTurnSettlementSink({
        settleTurn: (params) => controller.settleHeldNativeTurn(params),
      });
      deps.onControllerReady?.(controller);

      // Watch for data plugin deactivation/unload so active handles/turns cleanly isolate
      const unsubServices = pluginManager.host.onServicesChanged(() => {
        const nextSet = new Set(listActiveSessionDataProviders(pluginManager).map((p) => p.instanceId));
        for (const prevId of activeDataInstances) {
          if (nextSet.has(prevId)) continue;
          forget(prevId);
          for (const [sid, meta] of [...activeTurnMeta.entries()]) {
            if (meta.dataInstanceId !== prevId) continue;
            meta.settled = true;
            activeTurnMeta.delete(sid);
            pendingRecoveries.set(sid, {
              sessionId: sid,
              turnId: meta.turnId,
              runId: meta.runId,
              dataInstanceId: prevId,
              reason: `会话数据插件 (${prevId}) 已停用，停止继续写入并记录待恢复状态`,
              recordedAt: Date.now(),
            });
          }
          for (const entry of [...liveHandles.values()]) {
            if (entry.dataInstanceId === prevId) {
              void disposeLiveHandleEntry(entry);
            }
          }
        }
        activeDataInstances.clear();
        for (const id of nextSet) activeDataInstances.add(id);
      });

      // Startup recovery for crash-interrupted runs across active session.data.v1 providers
      void runtimeService.recoverStaleRuns().then(result => {
        if (!result.ok) console.warn('[session.runtime] ' + result.error.message);
      }).catch(error => console.warn('[session.runtime] 启动恢复异常', error));

      ctx.provide(SESSION_RUNTIME_CONTRACT, runtimeService, {
        version: SESSION_RUNTIME_CONTRACT_VERSION,
        metadata: { role: 'session-runtime' },
      });

      ctx.effect(() => () => {
        active = false;
        acceptingTurns = false;
        unsubServices();
        deps.onControllerReady?.(null);
        deltaCoalescer.flushAll();
        deltaCoalescer.dispose();
        disposeToolDeltas();
        deps.requestPort.expireSessionApprovals();
        const entries = [...liveHandles.values()];
        liveHandles.clear();
        activeTurnMeta.clear();
        for (const entry of entries) {
          entry.disposed = true;
          try { entry.unsubscribe(); } catch {}
          try { entry.pluginToolLease?.release(); } catch {}
          void entry.handle.dispose().catch(() => {});
        }
      });
    },
  };
}

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  PEER_CONTRACTS,
  SESSION_RUNTIME_CONTRACT,
  type SessionDataCommitBatchRequest,
  type SessionDataServiceV1,
  type SessionRecordDto,
  type SessionRunRecordDto,
  type SessionRuntimeServiceV1,
  type SessionTurnReceiptDto,
} from '@harnessmate/plugin-api';
import type { ApprovalRequest, CanonicalEvent } from '@harnessmate/protocol';
import { CommandOutputHub } from '../src/core/command-output-hub.js';
import { HmAdapter } from '../src/harnesses/hm-adapter.js';
import type {
  AdapterSessionConfig,
  AdapterSessionHandle,
  HarnessAdapter,
  NormalizedAdapterEvent,
} from '../src/harnesses/types.js';
import {
  createDefaultSessionRuntimePlugin,
  type SessionRuntimeDefaultController,
} from '../src/plugins/session-runtime-default/index.js';
import { createModelFixture, toolStep } from '../../../scripts/hm-cli-fixture.mjs';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const sourceWorker = path.join(root, 'packages/hm-cli/src/cli.mjs');
const tmpRoot = process.platform === 'win32' ? 'D:/HarnessMate/tmp/hm-runtime-stop' : tmpdir();

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void>> = [];

function fixtureDir(prefix = 'hm-rt-stop-') {
  mkdirSync(tmpRoot, { recursive: true });
  const dir = mkdtempSync(path.join(tmpRoot, prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (cleanups.length) {
    await cleanups.pop()!().catch(() => {});
  }
  vi.unstubAllEnvs();
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }
});

type SyntheticWorkerBehavior =
  | 'delayed_cancel_after_2200ms'
  | 'ack_without_terminal'
  | 'exit_during_cancel'
  | 'completed_before_cancel_false'
  | 'delayed_cancel_with_duplicate_terminal';

function createSyntheticWorker(dir: string, behavior: SyntheticWorkerBehavior): string {
  const scriptPath = path.join(dir, `synthetic-rt-worker-${behavior}.mjs`);
  const script = `
import { createInterface } from 'node:readline';

const behavior = ${JSON.stringify(behavior)};
const send = payload => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...payload }) + '\\n');
const emit = params => send({ method: 'event', params });

let firstTurnId = null;
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on('line', line => {
  const msg = JSON.parse(line);
  const p = msg.params ?? {};
  if (msg.method === 'initialize') {
    const requestedId = typeof p.nativeSessionId === 'string' && p.nativeSessionId ? p.nativeSessionId : null;
    send({
      id: msg.id,
      result: {
        version: 1,
        nativeSessionId: requestedId || '22222222-2222-4222-8222-222222222222',
        ...(requestedId ? { resumed: true } : {}),
      },
    });
    return;
  }
  if (msg.method === 'turn/start') {
    send({ id: msg.id, result: { turnId: p.turnId } });
    emit({ type: 'turn.started', turnId: p.turnId });
    if (String(p.text || '').includes('FOLLOWUP_COMPLETE')) {
      setTimeout(() => {
        emit({ type: 'message.assistant.completed', turnId: p.turnId, text: 'followup done' });
        emit({ type: 'turn.completed', turnId: p.turnId });
        if (firstTurnId) {
          // Emit a late stale terminal event for the previous turn while/after the new turn runs.
          emit({ type: 'turn.failed', turnId: firstTurnId, message: 'stale late failure' });
        }
      }, 25);
      return;
    }
    firstTurnId = p.turnId;
    emit({
      type: 'approval.requested',
      turnId: p.turnId,
      nativeRequestId: 'req-' + p.turnId,
      toolName: 'edit_file',
      toolKind: 'file_edit',
      summary: 'Edit app.txt',
      input: { path: 'app.txt', oldText: 'before', newText: 'after' },
      riskLevel: 'medium',
      supportedDecisions: ['allow_once', 'deny'],
    });
    return;
  }
  if (msg.method === 'turn/cancel') {
    const turnId = p.turnId;
    if (behavior === 'delayed_cancel_after_2200ms') {
      send({ id: msg.id, result: { cancelled: true } });
      setTimeout(() => {
        emit({ type: 'turn.cancelled', turnId });
      }, 2200);
      return;
    }
    if (behavior === 'ack_without_terminal') {
      send({ id: msg.id, result: { cancelled: true } });
      return;
    }
    if (behavior === 'exit_during_cancel') {
      send({ id: msg.id, result: { cancelled: true } });
      setTimeout(() => {
        process.exit(1);
      }, 80);
      return;
    }
    if (behavior === 'completed_before_cancel_false') {
      emit({ type: 'message.assistant.completed', turnId, text: 'already completed' });
      emit({ type: 'turn.completed', turnId });
      send({ id: msg.id, result: { cancelled: false } });
      return;
    }
    if (behavior === 'delayed_cancel_with_duplicate_terminal') {
      send({ id: msg.id, result: { cancelled: true } });
      setTimeout(() => {
        emit({ type: 'turn.cancelled', turnId });
        emit({ type: 'turn.cancelled', turnId });
        emit({ type: 'turn.failed', turnId, message: 'duplicate after cancel' });
      }, 150);
      return;
    }
  }
  if (msg.method === 'approval/resolve') {
    send({ id: msg.id, result: { accepted: true } });
  }
});
`;
  writeFileSync(scriptPath, script, 'utf8');
  return scriptPath;
}

interface RuntimeFixtureOptions {
  cwd: string;
  adapter: HarnessAdapter;
  harnessId?: string;
  harnessKind?: SessionRecordDto['harnessKind'];
  permissionMode?: SessionRecordDto['permissionMode'];
  commitDelayMs?: number;
  nativeCancelEnabled?: boolean;
  nativeCancelRequestAccepted?: boolean;
}

function createRuntimeHarness(opts: RuntimeFixtureOptions) {
  const harnessId = opts.harnessId ?? opts.adapter.id;
  const harnessKind = opts.harnessKind ?? opts.adapter.kind;
  const sessionDto: SessionRecordDto = {
    id: 'sess-stop-1',
    workspaceId: 'ws-stop-1',
    harnessId,
    harnessKind,
    nativeSessionId: null,
    participatingHarnesses: [harnessId],
    contextSyncMode: 'auto',
    cwd: opts.cwd,
    title: 'Runtime Stop Test',
    status: 'idle',
    model: 'dummy',
    actualModel: null,
    modelReroutedReason: null,
    reasoningEffort: null,
    permissionMode: opts.permissionMode ?? 'manual',
    lastSeq: 0,
    usage: null,
    pendingApprovalCount: 0,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
  };

  let seq = 0;
  const committedEvents: CanonicalEvent[] = [];
  const runs = new Map<string, SessionRunRecordDto>();
  const turnReceipts = new Map<string, SessionTurnReceiptDto>();
  const turnItemsById = new Map<string, Record<string, unknown>>();
  const pendingApprovals = new Map<string, ApprovalRequest & { deliver?: unknown }>();
  let approvalCounter = 0;

  const dataService = {
    getSession: vi.fn(async () => ({ ok: true as const, value: { session: { ...sessionDto } } })),
    getHarnessBinding: vi.fn(async () => ({ ok: true as const, value: { binding: null } })),
    upsertHarnessBinding: vi.fn(async () => ({ ok: true as const, value: {} })),
    getTurnItem: vi.fn(async ({ itemId }: { itemId: string }) => ({
      ok: true as const,
      value: { item: turnItemsById.get(itemId) ?? null },
    })),
    listRunningRuns: vi.fn(async () => ({
      ok: true as const,
      value: { runs: [...runs.values()].filter((r) => r.status === 'running') },
    })),
    listRunningTurnReceipts: vi.fn(async () => ({
      ok: true as const,
      value: { receipts: [...turnReceipts.values()].filter((r) => r.status === 'running') },
    })),
    getTurnReceipt: vi.fn(async ({ requestId }: { requestId: string }) => ({
      ok: true as const,
      value: { receipt: turnReceipts.get(requestId) ?? null },
    })),
    recordTurnReceipt: vi.fn(async ({ receipt }: { receipt: SessionTurnReceiptDto }) => {
      turnReceipts.set(receipt.requestId, { ...receipt });
      return { ok: true as const, value: { receipt: { ...receipt } } };
    }),
    recoverCrashState: vi.fn(async () => ({
      ok: true as const,
      value: { recoveredRuns: 0, recoveredItems: 0 },
    })),
    commitBatch: vi.fn(async (batch: SessionDataCommitBatchRequest) => {
      if (opts.commitDelayMs && opts.commitDelayMs > 0) {
        await new Promise((r) => setTimeout(r, opts.commitDelayMs));
      }
      if (batch.sessionPatch) {
        Object.assign(sessionDto, batch.sessionPatch);
      }
      if (batch.runStart) {
        runs.set(batch.runStart.runId, { ...batch.runStart });
      }
      if (batch.runFinish) {
        const prev = runs.get(batch.runFinish.runId);
        if (prev) {
          runs.set(batch.runFinish.runId, {
            ...prev,
            status: batch.runFinish.status,
            failureClass: batch.runFinish.failureClass ?? prev.failureClass ?? null,
            endedAt: batch.runFinish.endedAt ?? Date.now(),
          });
        }
      }
      if (batch.turnReceipt) {
        turnReceipts.set(batch.turnReceipt.requestId, { ...batch.turnReceipt });
      }
      const created: CanonicalEvent[] = [];
      for (const ev of batch.events ?? []) {
        seq += 1;
        sessionDto.lastSeq = seq;
        const record: CanonicalEvent = {
          sessionId: sessionDto.id,
          seq,
          type: ev.type as CanonicalEvent['type'],
          turnId: ev.turnId ?? null,
          payload: ev.payload,
          createdAt: ev.createdAt ?? 1_700_000_000_000 + seq * 10,
        };
        created.push(record);
        committedEvents.push(record);
      }
      for (const item of batch.turnItems ?? []) {
        const stored = { ...item, seq: (item.seq as number | undefined) ?? seq };
        turnItemsById.set(String(item.itemId), stored);
      }
      return {
        ok: true as const,
        value: {
          stream: { instanceId: 'data-stub', streamId: 'stream-1' },
          session: { ...sessionDto },
          committedEvents: created,
          latestSeq: seq,
          changeSeq: seq,
        },
      };
    }),
  } as unknown as SessionDataServiceV1;

  const notifyOrchestratorTurnCompleted = vi.fn();
  const notifyOrchestratorTurnFailed = vi.fn();
  const notifyOrchestratorTurnCancelled = vi.fn();
  const notifyOrchestratorParentIdle = vi.fn();
  const notifyCancelRequested = vi.fn();

  const cancelSessionApprovals = vi.fn(
    (
      sessionId: string,
      _reason: string,
      onDenied?: (approval: ApprovalRequest) => void,
      _generation?: string,
    ) => {
      for (const [id, req] of [...pendingApprovals.entries()]) {
        if (req.sessionId !== sessionId) continue;
        pendingApprovals.delete(id);
        sessionDto.pendingApprovalCount = pendingApprovals.size;
        onDenied?.(req);
      }
    },
  );

  const withdrawRequest = vi.fn((sessionId: string, requestId: string) => {
    const req = pendingApprovals.get(requestId);
    if (req && req.sessionId === sessionId) {
      pendingApprovals.delete(requestId);
      sessionDto.pendingApprovalCount = pendingApprovals.size;
    }
  });

  const pluginManager = {
    isInstanceKnownDisabled: vi.fn(() => false),
    resolveServiceSelection: vi.fn((contract: string) => {
      if (contract === PEER_CONTRACTS.sessionData) {
        return { status: 'ready', instanceId: 'data-stub' };
      }
      return { status: 'unconfigured', instanceId: null };
    }),
    resolveCapabilityBinding: vi.fn(() => ({ instanceId: null })),
    host: {
      getServiceByInstance: vi.fn((_instanceId: string, contract: string) =>
        contract === PEER_CONTRACTS.sessionData ? dataService : undefined,
      ),
      listServiceProviders: vi.fn((contract: string) =>
        contract === PEER_CONTRACTS.sessionData
          ? [{ instanceId: 'data-stub', service: dataService }]
          : [],
      ),
      onServicesChanged: vi.fn(() => () => {}),
    },
  };

  let runtimeService: SessionRuntimeServiceV1 | null = null;
  let controller: SessionRuntimeDefaultController | null = null;
  const disposers: Array<() => void> = [];

  const nativeBinding = opts.nativeCancelEnabled
    ? {
        runtimeId: 'rt-native-1',
        sessionId: sessionDto.id,
        workspaceId: sessionDto.workspaceId,
        instanceId: harnessId,
        nativeSessionId: 'native-agy-1',
        sourceRef: 'acp',
        generation: 1,
        connectedAt: Date.now(),
      }
    : null;

  const plugin = createDefaultSessionRuntimePlugin({
    getPluginManager: () => pluginManager as never,
    driverPort: {
      getAdapter: () => opts.adapter,
      assertDispatchTarget: () => {},
      openSession: async (_harnessId: string, config: AdapterSessionConfig) => opts.adapter.createSession(config),
    },
    nativePort: {
      isEnabled: () => Boolean(opts.nativeCancelEnabled),
      isNativeLifecycleEnabled: () => Boolean(opts.nativeCancelEnabled),
      hasCancelHook: () => Boolean(opts.nativeCancelEnabled),
      isNativePermissionsEnabled: () => false,
      isObservatoryTapEnabled: () => false,
      isSchemaCompatible: () => true,
      prepareSessionBinding: () => (nativeBinding ? { binding: nativeBinding as never, hooks: undefined } : null),
      createObservatoryHooks: () => undefined,
      notifyReconnect: () => {},
      notifyCancelRequested,
      decideTurnSettlement: () => null,
      getActiveBinding: () => nativeBinding as never,
      bindTurnSettlementSink: () => {},
    },
    requestPort: {
      createAndEmitApproval: vi.fn((params) => {
        approvalCounter += 1;
        const approval: ApprovalRequest = {
          id: `appr-${approvalCounter}`,
          sessionId: params.session.id,
          workspaceId: params.session.workspaceId,
          harnessId: params.harnessId,
          turnId: params.turnId,
          nativeRequestId: params.nativeRequestId,
          kind: params.kind,
          toolName: params.toolName,
          toolKind: params.toolKind,
          summary: params.summary,
          input: params.input,
          diffPreview: params.diffPreview,
          riskLevel: params.riskLevel,
          status: 'pending',
          createdAt: Date.now(),
        };
        pendingApprovals.set(approval.id, { ...approval, deliver: params.deliver });
        sessionDto.pendingApprovalCount = pendingApprovals.size;
        return approval;
      }) as never,
      expireSessionApprovals: vi.fn((sessionId?: string) => {
        for (const [id, req] of [...pendingApprovals.entries()]) {
          if (!sessionId || req.sessionId === sessionId) {
            pendingApprovals.delete(id);
          }
        }
        sessionDto.pendingApprovalCount = pendingApprovals.size;
      }),
      withdrawRequest,
      cancelSessionApprovals,
      countPendingApprovals: (sid: string) =>
        [...pendingApprovals.values()].filter((r) => r.sessionId === sid).length,
      recordMode: vi.fn(async (receipt) => ({ ok: true as const, value: receipt })),
    },
    collabPort: {
      prepareModelTools: () => ({
        pluginToolKey: 'stub',
        isLeaseActive: () => true,
      }),
      isOrchestratorEnabled: () => false,
      isReadOnlyDelegation: () => false,
      prepareTurnText: ({ text }) => ({ effectiveText: text }),
      prepareTurnHandoff: async () => null,
      capturePreTurnCheckpoint: async () => null,
      capturePostTurnCheckpoint: async () => null,
      syncTaskLedger: vi.fn(),
      notifyOrchestratorTurnCompleted,
      notifyOrchestratorParentIdle,
      notifyOrchestratorTurnFailed,
      notifyOrchestratorTurnCancelled,
      notifyOrchestratorChildApproval: vi.fn(),
      recordFailoverFailure: () => null,
      notifyAttention: vi.fn(),
      publishCanonicalEvent: vi.fn(),
      emitPluginLifecycleEvent: async () => {},
    },
    commandOutputHub: new CommandOutputHub(),
    onControllerReady: (ctrl) => {
      controller = ctrl;
    },
  });

  plugin.apply({
    instanceId: 'hm.plugin.session-runtime-default',
    provide: (contract: string, service: unknown) => {
      if (contract === SESSION_RUNTIME_CONTRACT) {
        runtimeService = service as SessionRuntimeServiceV1;
      }
      return () => {};
    },
    effect: (fn: () => void | (() => void)) => {
      const cleanup = fn();
      if (typeof cleanup === 'function') disposers.push(cleanup);
    },
    services: { publish: vi.fn() },
  } as never);

  const dispose = async () => {
    await controller?.disposeSessionHandles(sessionDto.id);
    while (disposers.length > 0) disposers.pop()!();
  };
  cleanups.push(dispose);

  return {
    sessionDto,
    runtime: runtimeService!,
    controller: controller!,
    committedEvents,
    runs,
    turnReceipts,
    pendingApprovals,
    cancelSessionApprovals,
    withdrawRequest,
    notifyOrchestratorTurnCompleted,
    notifyOrchestratorTurnFailed,
    notifyOrchestratorTurnCancelled,
    notifyOrchestratorParentIdle,
    notifyCancelRequested,
    terminalEventsFor: (turnId: string) =>
      committedEvents.filter(
        (ev) =>
          (ev.type === 'turn.completed' || ev.type === 'turn.failed' || ev.type === 'turn.cancelled') &&
          ev.turnId === turnId,
      ),
  };
}

describe('Host runtime confirmed stop for HM and compatibility', () => {
  it('waits past the old 2s cutoff when worker acks cancel immediately and emits turn.cancelled after 2.2s', async () => {
    const cwd = fixtureDir('hm-rt-delayed-');
    const model = await createModelFixture([]);
    cleanups.push(() => model.close());

    const worker = createSyntheticWorker(cwd, 'delayed_cancel_after_2200ms');
    const adapter = new HmAdapter('hm', {
      worker,
      baseUrl: model.baseUrl,
      model: 'dummy',
      stopTimeoutMs: 4_000,
    });
    const rt = createRuntimeHarness({ cwd, adapter });

    const sent = await rt.runtime.sendTurn({
      sessionId: rt.sessionDto.id,
      text: 'edit file',
      requestId: 'req-delayed-1',
    });
    expect(sent.ok).toBe(true);
    if (!sent.ok) throw new Error(sent.error.message);
    const { turnId, runId } = sent.value;

    await vi.waitFor(() => {
      expect(rt.pendingApprovals.size).toBe(1);
    }, { timeout: 5_000 });

    const startedAt = Date.now();
    const res = await rt.runtime.interrupt({ sessionId: rt.sessionDto.id, reason: 'user_interrupt' });
    const elapsedMs = Date.now() - startedAt;

    expect(res).toEqual({ ok: true, value: { interrupted: true } });
    // Must not cut off at the legacy 2000ms Promise.race timer.
    expect(elapsedMs).toBeGreaterThanOrEqual(2_050);

    expect(rt.terminalEventsFor(turnId).map((e) => e.type)).toEqual(['turn.cancelled']);
    expect(rt.sessionDto.status).toBe('idle');
    expect(rt.runs.get(runId)?.status).toBe('cancelled');
    expect(rt.turnReceipts.get('req-delayed-1')?.status).toBe('cancelled');
    expect(rt.pendingApprovals.size).toBe(0);
    expect(rt.notifyOrchestratorTurnCancelled).toHaveBeenCalledTimes(1);
    expect(rt.notifyOrchestratorTurnFailed).not.toHaveBeenCalled();
    expect(rt.controller.hasLiveHandle(rt.sessionDto.id, 'hm')).toBe(true);

    // Next turn reuses the live handle and completes cleanly.
    const next = await rt.runtime.sendTurn({
      sessionId: rt.sessionDto.id,
      text: 'FOLLOWUP_COMPLETE',
      requestId: 'req-delayed-2',
    });
    expect(next.ok).toBe(true);
    if (!next.ok) throw new Error(next.error.message);
    await vi.waitFor(() => {
      expect(rt.terminalEventsFor(next.value.turnId).map((e) => e.type)).toEqual(['turn.completed']);
    }, { timeout: 5_000 });
    expect(rt.sessionDto.status).toBe('idle');
  }, 20_000);

  it('fails with peerErr, single turn.failed, error status, and no fake turn.cancelled when worker only acks cancel and never sends terminal state', async () => {
    const cwd = fixtureDir('hm-rt-no-term-');
    const stateDir = fixtureDir('hm-rt-no-term-state-');
    const model = await createModelFixture([]);
    cleanups.push(() => model.close());

    const worker = createSyntheticWorker(cwd, 'ack_without_terminal');
    const adapter = new HmAdapter('hm', {
      worker,
      baseUrl: model.baseUrl,
      model: 'dummy',
      stateDir,
      // Exceeds the old 2s Promise.race timer to prove the host waits for driver confirmation timeout.
      stopTimeoutMs: 2_300,
    });
    const rt = createRuntimeHarness({ cwd, adapter });

    const sent = await rt.runtime.sendTurn({
      sessionId: rt.sessionDto.id,
      text: 'edit file',
      requestId: 'req-unconfirmed-1',
    });
    expect(sent.ok).toBe(true);
    if (!sent.ok) throw new Error(sent.error.message);
    const { turnId, runId } = sent.value;

    await vi.waitFor(() => {
      expect(rt.pendingApprovals.size).toBe(1);
    }, { timeout: 5_000 });

    const startedAt = Date.now();
    const res = await rt.runtime.interrupt({ sessionId: rt.sessionDto.id, reason: 'user_interrupt' });
    const elapsedMs = Date.now() - startedAt;

    expect(elapsedMs).toBeGreaterThanOrEqual(2_150);
    expect(res.ok).toBe(false);
    if (res.ok) throw new Error('expected peerErr');
    expect(res.error.code).toBe('conflict');
    expect(res.error.message).toMatch(/无法确认.*不会.*自动回滚/);

    const terminals = rt.terminalEventsFor(turnId);
    expect(terminals.map((e) => e.type)).toEqual(['turn.failed']);
    expect(rt.committedEvents.some((e) => e.type === 'turn.cancelled' && e.turnId === turnId)).toBe(false);
    expect(rt.sessionDto.status).toBe('error');
    expect(rt.runs.get(runId)?.status).toBe('failed');
    expect(rt.turnReceipts.get('req-unconfirmed-1')?.status).toBe('failed');
    expect(rt.pendingApprovals.size).toBe(0);
    expect(rt.controller.hasActiveTurn(rt.sessionDto.id)).toBe(false);
    expect(rt.controller.hasLiveHandle(rt.sessionDto.id, 'hm')).toBe(false);

    // Orchestrator must receive failure notification and NEVER a false cancel notification.
    expect(rt.notifyOrchestratorTurnFailed).toHaveBeenCalledTimes(1);
    expect(rt.notifyOrchestratorTurnCancelled).not.toHaveBeenCalled();

    // Repeated interrupt after failure must be idempotent: never flip error -> idle or emit cancel.
    const secondInterrupt = await rt.runtime.interrupt({ sessionId: rt.sessionDto.id });
    expect(secondInterrupt).toEqual({ ok: true, value: { interrupted: false } });
    expect(rt.sessionDto.status).toBe('error');
    expect(rt.terminalEventsFor(turnId).map((e) => e.type)).toEqual(['turn.failed']);
    expect(rt.notifyOrchestratorTurnCancelled).not.toHaveBeenCalled();

    // A fresh turn can open a new handle and complete after the failed handle was released.
    const recovery = await rt.runtime.sendTurn({
      sessionId: rt.sessionDto.id,
      text: 'FOLLOWUP_COMPLETE',
      requestId: 'req-unconfirmed-2',
    });
    expect(recovery.ok).toBe(true);
    if (!recovery.ok) throw new Error(recovery.error.message);
    await vi.waitFor(() => {
      expect(rt.terminalEventsFor(recovery.value.turnId).map((e) => e.type)).toEqual(['turn.completed']);
    }, { timeout: 5_000 });
    expect(rt.sessionDto.status).toBe('idle');
  }, 20_000);

  it('fails with peerErr and single turn.failed when worker exits abnormally during stop confirmation', async () => {
    const cwd = fixtureDir('hm-rt-exit-');
    const model = await createModelFixture([]);
    cleanups.push(() => model.close());

    const worker = createSyntheticWorker(cwd, 'exit_during_cancel');
    const adapter = new HmAdapter('hm', {
      worker,
      baseUrl: model.baseUrl,
      model: 'dummy',
      stopTimeoutMs: 2_000,
    });
    const rt = createRuntimeHarness({ cwd, adapter });

    const sent = await rt.runtime.sendTurn({
      sessionId: rt.sessionDto.id,
      text: 'edit file',
      requestId: 'req-exit-1',
    });
    expect(sent.ok).toBe(true);
    if (!sent.ok) throw new Error(sent.error.message);
    const { turnId, runId } = sent.value;

    await vi.waitFor(() => {
      expect(rt.pendingApprovals.size).toBe(1);
    }, { timeout: 5_000 });

    const res = await rt.runtime.interrupt({ sessionId: rt.sessionDto.id });
    expect(res.ok).toBe(false);
    if (res.ok) throw new Error('expected peerErr');
    expect(res.error.code).toBe('conflict');
    expect(res.error.message).toMatch(/无法确认.*不会.*自动回滚/);

    expect(rt.terminalEventsFor(turnId).map((e) => e.type)).toEqual(['turn.failed']);
    expect(rt.sessionDto.status).toBe('error');
    expect(rt.runs.get(runId)?.status).toBe('failed');
    expect(rt.turnReceipts.get('req-exit-1')?.status).toBe('failed');
    expect(rt.controller.hasLiveHandle(rt.sessionDto.id, 'hm')).toBe(false);
    expect(rt.notifyOrchestratorTurnFailed).toHaveBeenCalledTimes(1);
    expect(rt.notifyOrchestratorTurnCancelled).not.toHaveBeenCalled();
  }, 15_000);

  it('performs normal stop through real HM worker, revokes approvals, prevents disk writes, and allows follow-up turn', async () => {
    const cwd = fixtureDir('hm-rt-real-');
    const targetFile = path.join(cwd, 'app.txt');
    writeFileSync(targetFile, 'before', 'utf8');

    const model = await createModelFixture([
      toolStep('w-1', 'edit_file', { path: 'app.txt', oldText: 'before', newText: 'after-cancelled' }),
      { chunks: [{ content: '第二轮纯文本完成' }], usage: { prompt_tokens: 6, completion_tokens: 3 } },
    ]);
    cleanups.push(() => model.close());

    const adapter = new HmAdapter('hm', {
      worker: sourceWorker,
      baseUrl: model.baseUrl,
      model: 'dummy',
    });
    const rt = createRuntimeHarness({ cwd, adapter });

    const sent = await rt.runtime.sendTurn({
      sessionId: rt.sessionDto.id,
      text: '修改 app.txt',
      requestId: 'req-real-1',
    });
    expect(sent.ok).toBe(true);
    if (!sent.ok) throw new Error(sent.error.message);
    const { turnId, runId } = sent.value;

    await vi.waitFor(() => {
      expect(rt.pendingApprovals.size).toBe(1);
    }, { timeout: 5_000 });
    const [pendingApproval] = [...rt.pendingApprovals.values()];

    const interruptRes = await rt.runtime.interrupt({ sessionId: rt.sessionDto.id });
    expect(interruptRes).toEqual({ ok: true, value: { interrupted: true } });

    expect(rt.terminalEventsFor(turnId).map((e) => e.type)).toEqual(['turn.cancelled']);
    expect(rt.sessionDto.status).toBe('idle');
    expect(rt.runs.get(runId)?.status).toBe('cancelled');
    expect(rt.turnReceipts.get('req-real-1')?.status).toBe('cancelled');
    expect(rt.pendingApprovals.size).toBe(0);
    expect(rt.notifyOrchestratorTurnCancelled).toHaveBeenCalledTimes(1);
    expect(rt.notifyOrchestratorTurnFailed).not.toHaveBeenCalled();

    // Late approval attempt after stop is rejected and disk stays untouched.
    const lateDelivered = await rt.controller.resolveApprovalOnLiveHandle(
      rt.sessionDto.id,
      pendingApproval.nativeRequestId,
      'allow_once',
    );
    expect(lateDelivered).toBe(false);
    expect(readFileSync(targetFile, 'utf8')).toBe('before');

    // Follow-up turn completes cleanly on the same session.
    const next = await rt.runtime.sendTurn({
      sessionId: rt.sessionDto.id,
      text: '直接回答即可',
      requestId: 'req-real-2',
    });
    expect(next.ok).toBe(true);
    if (!next.ok) throw new Error(next.error.message);
    await vi.waitFor(() => {
      expect(rt.terminalEventsFor(next.value.turnId).map((e) => e.type)).toEqual(['turn.completed']);
    }, { timeout: 5_000 });
    expect(readFileSync(targetFile, 'utf8')).toBe('before');
  }, 15_000);

  it('deduplicates concurrent interrupts, ignores late duplicate terminals, preserves completed race, and does not harm new turns', async () => {
    const cwd = fixtureDir('hm-rt-races-');
    const model = await createModelFixture([]);
    cleanups.push(() => model.close());

    // 1. Concurrent interrupts on delayed cancel + duplicate terminal + late stale event during turn 2.
    const dupWorker = createSyntheticWorker(cwd, 'delayed_cancel_with_duplicate_terminal');
    const dupAdapter = new HmAdapter('hm', {
      worker: dupWorker,
      baseUrl: model.baseUrl,
      model: 'dummy',
      stopTimeoutMs: 2_000,
    });
    const rt1 = createRuntimeHarness({ cwd, adapter: dupAdapter });

    const sent1 = await rt1.runtime.sendTurn({
      sessionId: rt1.sessionDto.id,
      text: 'edit file',
      requestId: 'req-conc-1',
    });
    expect(sent1.ok).toBe(true);
    if (!sent1.ok) throw new Error(sent1.error.message);
    await vi.waitFor(() => expect(rt1.pendingApprovals.size).toBe(1), { timeout: 5_000 });

    const [r1, r2] = await Promise.all([
      rt1.runtime.interrupt({ sessionId: rt1.sessionDto.id }),
      rt1.runtime.interrupt({ sessionId: rt1.sessionDto.id }),
    ]);
    expect(r1).toEqual({ ok: true, value: { interrupted: true } });
    expect(r2).toEqual({ ok: true, value: { interrupted: true } });
    expect(rt1.terminalEventsFor(sent1.value.turnId).map((e) => e.type)).toEqual(['turn.cancelled']);
    expect(rt1.notifyOrchestratorTurnCancelled).toHaveBeenCalledTimes(1);
    expect(rt1.notifyOrchestratorTurnFailed).not.toHaveBeenCalled();

    // Turn 2 completes even though the worker emits a late turn.failed for turn 1.
    const sent2 = await rt1.runtime.sendTurn({
      sessionId: rt1.sessionDto.id,
      text: 'FOLLOWUP_COMPLETE',
      requestId: 'req-conc-2',
    });
    expect(sent2.ok).toBe(true);
    if (!sent2.ok) throw new Error(sent2.error.message);
    await vi.waitFor(() => {
      expect(rt1.terminalEventsFor(sent2.value.turnId).map((e) => e.type)).toEqual(['turn.completed']);
    }, { timeout: 5_000 });
    expect(rt1.terminalEventsFor(sent1.value.turnId).map((e) => e.type)).toEqual(['turn.cancelled']);
    expect(rt1.sessionDto.status).toBe('idle');

    // 2. Concurrent interrupts on unconfirmed timeout: both get the same peerErr and only one turn.failed.
    const toWorker = createSyntheticWorker(cwd, 'ack_without_terminal');
    const toAdapter = new HmAdapter('hm', {
      worker: toWorker,
      baseUrl: model.baseUrl,
      model: 'dummy',
      stopTimeoutMs: 200,
    });
    const rt2 = createRuntimeHarness({ cwd, adapter: toAdapter });
    const sentTo = await rt2.runtime.sendTurn({
      sessionId: rt2.sessionDto.id,
      text: 'edit file',
      requestId: 'req-conc-fail-1',
    });
    expect(sentTo.ok).toBe(true);
    if (!sentTo.ok) throw new Error(sentTo.error.message);
    await vi.waitFor(() => expect(rt2.pendingApprovals.size).toBe(1), { timeout: 5_000 });

    const [f1, f2] = await Promise.all([
      rt2.runtime.interrupt({ sessionId: rt2.sessionDto.id }),
      rt2.runtime.interrupt({ sessionId: rt2.sessionDto.id }),
    ]);
    expect(f1.ok).toBe(false);
    expect(f2.ok).toBe(false);
    expect(f1).toEqual(f2);
    expect(rt2.terminalEventsFor(sentTo.value.turnId).map((e) => e.type)).toEqual(['turn.failed']);
    expect(rt2.sessionDto.status).toBe('error');
    expect(rt2.notifyOrchestratorTurnFailed).toHaveBeenCalledTimes(1);
    expect(rt2.notifyOrchestratorTurnCancelled).not.toHaveBeenCalled();

    // 3. Race: turn completes right as cancel arrives -> preserve completed outcome, no cancel notification.
    const raceWorker = createSyntheticWorker(cwd, 'completed_before_cancel_false');
    const raceAdapter = new HmAdapter('hm', {
      worker: raceWorker,
      baseUrl: model.baseUrl,
      model: 'dummy',
      stopTimeoutMs: 2_000,
    });
    const rt3 = createRuntimeHarness({ cwd, adapter: raceAdapter });
    const sentRace = await rt3.runtime.sendTurn({
      sessionId: rt3.sessionDto.id,
      text: 'edit file',
      requestId: 'req-race-1',
    });
    expect(sentRace.ok).toBe(true);
    if (!sentRace.ok) throw new Error(sentRace.error.message);
    await vi.waitFor(() => expect(rt3.pendingApprovals.size).toBe(1), { timeout: 5_000 });

    const raceRes = await rt3.runtime.interrupt({ sessionId: rt3.sessionDto.id });
    expect(raceRes).toEqual({ ok: true, value: { interrupted: false } });
    expect(rt3.terminalEventsFor(sentRace.value.turnId).map((e) => e.type)).toEqual(['turn.completed']);
    expect(rt3.sessionDto.status).toBe('idle');
    expect(rt3.runs.get(sentRace.value.runId)?.status).toBe('completed');
    expect(rt3.turnReceipts.get('req-race-1')?.status).toBe('completed');
    expect(rt3.notifyOrchestratorTurnCompleted).toHaveBeenCalledTimes(1);
    expect(rt3.notifyOrchestratorTurnCancelled).not.toHaveBeenCalled();
    expect(rt3.notifyOrchestratorTurnFailed).not.toHaveBeenCalled();
  }, 20_000);

  it('triggers host wait-timeout fallback without queue deadlock, releases wedged handle, and ignores late terminal events', async () => {
    const cwd = fixtureDir('hm-rt-host-to-');
    const listeners = new Set<(event: NormalizedAdapterEvent) => void>();
    const emit = (ev: NormalizedAdapterEvent) => {
      for (const listener of listeners) listener(ev);
    };
    const disposeSpy = vi.fn(async () => {});
    let capturedTurnId = '';

    const wedgedHandle: AdapterSessionHandle = {
      nativeSessionId: '33333333-3333-4333-8333-333333333333',
      confirmedStopTimeoutMs: 180,
      isReusable: () => true,
      onEvent(listener) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      async sendTurn(input) {
        capturedTurnId = input.turnId;
        emit({ type: 'turn.started', turnId: input.turnId });
        emit({
          type: 'approval.requested',
          turnId: input.turnId,
          nativeRequestId: 'wedged-req-1',
          toolName: 'edit_file',
          toolKind: 'file_edit',
          summary: 'Edit wedged.txt',
          input: {},
          riskLevel: 'medium',
        });
      },
      async interrupt() {
        return new Promise<void>(() => {});
      },
      async interruptConfirmed() {
        // Deliberately hang to verify host-side wait-timeout fallback and non-deadlock.
        return new Promise(() => {});
      },
      async resolveApproval() {},
      dispose: disposeSpy,
    };

    const customAdapter: HarnessAdapter = {
      id: 'custom-confirmed',
      kind: 'custom',
      driverId: 'custom-confirmed',
      displayName: 'Custom Confirmed Driver',
      description: 'test stub',
      protocolLabel: 'stub',
      capabilities: {
        streaming: true,
        interactiveApproval: true,
        reasoningEfforts: [],
        permissionModes: ['plan', 'manual'],
        sessionResume: false,
        sessionFork: false,
        imageInput: false,
        subagents: false,
      },
      probe: async () => { throw new Error('not called'); },
      createSession: async () => wedgedHandle,
    };

    // Add commit latency to verify host confirmed stop does not deadlock with sessionCommitQueues.
    const rt = createRuntimeHarness({ cwd, adapter: customAdapter, commitDelayMs: 30 });
    const sent = await rt.runtime.sendTurn({
      sessionId: rt.sessionDto.id,
      text: 'start wedged turn',
      requestId: 'req-wedged-1',
    });
    expect(sent.ok).toBe(true);
    if (!sent.ok) throw new Error(sent.error.message);

    await vi.waitFor(() => expect(rt.pendingApprovals.size).toBe(1), { timeout: 5_000 });

    const res = await rt.runtime.interrupt({ sessionId: rt.sessionDto.id });
    expect(res.ok).toBe(false);
    if (res.ok) throw new Error('expected peerErr');
    expect(res.error.code).toBe('conflict');
    expect(res.error.message).toMatch(/超时.*不会.*自动回滚/);

    expect(rt.terminalEventsFor(sent.value.turnId).map((e) => e.type)).toEqual(['turn.failed']);
    expect(rt.sessionDto.status).toBe('error');
    expect(rt.runs.get(sent.value.runId)?.status).toBe('failed');
    expect(rt.turnReceipts.get('req-wedged-1')?.status).toBe('failed');
    expect(rt.pendingApprovals.size).toBe(0);
    expect(disposeSpy).toHaveBeenCalledTimes(1);
    expect(rt.controller.hasLiveHandle(rt.sessionDto.id, 'custom-confirmed')).toBe(false);
    expect(rt.notifyOrchestratorTurnFailed).toHaveBeenCalledTimes(1);
    expect(rt.notifyOrchestratorTurnCancelled).not.toHaveBeenCalled();

    // Late terminal event arriving after host fallback must be ignored completely.
    emit({ type: 'turn.cancelled', turnId: capturedTurnId });
    await new Promise((r) => setTimeout(r, 60));
    expect(rt.terminalEventsFor(sent.value.turnId).map((e) => e.type)).toEqual(['turn.failed']);
    expect(rt.sessionDto.status).toBe('error');
    expect(rt.notifyOrchestratorTurnCancelled).not.toHaveBeenCalled();
  }, 15_000);

  it('preserves legacy driver interrupt behavior and AGY native session cancel path unchanged', async () => {
    const cwd = fixtureDir('hm-rt-compat-');

    // 1. Legacy driver without interruptConfirmed: host still settles turn.cancelled + idle cleanly.
    const legacyListeners = new Set<(event: NormalizedAdapterEvent) => void>();
    const legacyInterrupt = vi.fn(async () => {});
    const legacyHandle: AdapterSessionHandle = {
      nativeSessionId: 'legacy-sess-1',
      isReusable: () => true,
      onEvent(listener) {
        legacyListeners.add(listener);
        return () => legacyListeners.delete(listener);
      },
      async sendTurn(input) {
        for (const l of legacyListeners) l({ type: 'turn.started', turnId: input.turnId });
      },
      interrupt: legacyInterrupt,
      async resolveApproval() {},
      async dispose() {},
    };
    const legacyAdapter: HarnessAdapter = {
      id: 'codex',
      kind: 'codex',
      driverId: 'codex',
      displayName: 'Legacy Codex Stub',
      description: 'legacy stub',
      protocolLabel: 'stub',
      capabilities: {
        streaming: true,
        interactiveApproval: true,
        reasoningEfforts: [],
        permissionModes: ['plan', 'manual'],
        sessionResume: false,
        sessionFork: false,
        imageInput: false,
        subagents: false,
      },
      probe: async () => { throw new Error('not called'); },
      createSession: async () => legacyHandle,
    };

    const rtLegacy = createRuntimeHarness({ cwd, adapter: legacyAdapter });
    const legacySent = await rtLegacy.runtime.sendTurn({
      sessionId: rtLegacy.sessionDto.id,
      text: 'legacy turn',
      requestId: 'req-legacy-1',
    });
    expect(legacySent.ok).toBe(true);
    if (!legacySent.ok) throw new Error(legacySent.error.message);

    const legacyRes = await rtLegacy.runtime.interrupt({ sessionId: rtLegacy.sessionDto.id });
    expect(legacyRes).toEqual({ ok: true, value: { interrupted: true } });
    expect(legacyInterrupt).toHaveBeenCalledTimes(1);
    expect(rtLegacy.terminalEventsFor(legacySent.value.turnId).map((e) => e.type)).toEqual(['turn.cancelled']);
    expect(rtLegacy.sessionDto.status).toBe('idle');
    expect(rtLegacy.runs.get(legacySent.value.runId)?.status).toBe('cancelled');
    expect(rtLegacy.turnReceipts.get('req-legacy-1')?.status).toBe('cancelled');
    expect(rtLegacy.notifyOrchestratorTurnCancelled).toHaveBeenCalledTimes(1);

    // 2. AGY native cancel path still short-circuits via requestNativeSessionCancel + notifyCancelRequested.
    const nativeListeners = new Set<(event: NormalizedAdapterEvent) => void>();
    const nativeCancelSpy = vi.fn(() => true);
    const nativeInterruptSpy = vi.fn(async () => {});
    const nativeHandle: AdapterSessionHandle = {
      nativeSessionId: 'native-agy-1',
      isReusable: () => true,
      onEvent(listener) {
        nativeListeners.add(listener);
        return () => nativeListeners.delete(listener);
      },
      async sendTurn(input) {
        for (const l of nativeListeners) l({ type: 'turn.started', turnId: input.turnId });
      },
      interrupt: nativeInterruptSpy,
      requestNativeSessionCancel: nativeCancelSpy,
      async resolveApproval() {},
      async dispose() {},
    };
    const nativeAdapter: HarnessAdapter = {
      id: 'agy',
      kind: 'agy',
      driverId: 'agy',
      displayName: 'AGY Native Stub',
      description: 'agy stub',
      protocolLabel: 'acp',
      capabilities: {
        streaming: true,
        interactiveApproval: true,
        reasoningEfforts: [],
        permissionModes: ['plan', 'manual'],
        sessionResume: false,
        sessionFork: false,
        imageInput: false,
        subagents: false,
      },
      probe: async () => { throw new Error('not called'); },
      createSession: async () => nativeHandle,
    };

    const rtNative = createRuntimeHarness({
      cwd,
      adapter: nativeAdapter,
      nativeCancelEnabled: true,
    });
    const nativeSent = await rtNative.runtime.sendTurn({
      sessionId: rtNative.sessionDto.id,
      text: 'native turn',
      requestId: 'req-native-1',
    });
    expect(nativeSent.ok).toBe(true);
    if (!nativeSent.ok) throw new Error(nativeSent.error.message);

    const nativeRes = await rtNative.runtime.interrupt({ sessionId: rtNative.sessionDto.id });
    expect(nativeRes).toEqual({ ok: true, value: { interrupted: true } });
    expect(nativeCancelSpy).toHaveBeenCalledTimes(1);
    expect(rtNative.notifyCancelRequested).toHaveBeenCalledTimes(1);
    expect(nativeInterruptSpy).not.toHaveBeenCalled();
    // Native cancel leaves terminal settlement to the native lifecycle sink.
    expect(rtNative.terminalEventsFor(nativeSent.value.turnId)).toHaveLength(0);
  }, 15_000);
});

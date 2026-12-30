import { describe, expect, it, vi } from 'vitest';
import {
  PEER_CONTRACTS,
  type SessionDataServiceV1,
  type SessionRecordDto,
} from '@harnessmate/plugin-api';
import {
  CommandEvidenceV1Schema,
  CommandWorkspaceSnapshotSchema,
  TaskVerificationSchema,
  type CanonicalEvent,
  type CommandEvidenceV1,
  type CommandWorkspaceSnapshot,
  type Session,
  type SessionTaskState,
} from '@harnessmate/protocol';
import { CommandOutputHub } from '../src/core/command-output-hub.js';
import {
  computeCommandEvidenceFreshness,
  evaluateShellToolCompletion,
  parseCommandEvidence,
} from '../src/core/command-evidence.js';
import {
  TaskLedgerService,
  readRecordedTurnEvidence,
  renderTaskLedgerMarkdown,
  type TaskLedgerStorePort,
} from '../src/core/task-ledger-service.js';
import { nonzeroExit } from '../src/core/tool-outcome.js';
import type {
  AdapterSessionHandle,
  HarnessAdapter,
  NormalizedAdapterEvent,
} from '../src/harnesses/types.js';
import {
  createDefaultSessionRuntimePlugin,
  type SessionRuntimeDefaultController,
} from '../src/plugins/session-runtime-default/index.js';

const DIGEST_A = 'a'.repeat(64);
const DIGEST_B = 'b'.repeat(64);
const DIGEST_C = 'c'.repeat(64);

function completeSnap(digest = DIGEST_A, fileCount = 12): CommandWorkspaceSnapshot {
  return { status: 'complete', digest, fileCount };
}

function partialSnap(reason = 'max_files_exceeded', fileCount = 4): CommandWorkspaceSnapshot {
  return { status: 'partial', fileCount, reason };
}

function unavailableSnap(reason = 'cancelled'): CommandWorkspaceSnapshot {
  return { status: 'unavailable', fileCount: 0, reason };
}

function makeEvidence(overrides: Partial<CommandEvidenceV1> = {}): CommandEvidenceV1 {
  const base: CommandEvidenceV1 = {
    version: 1,
    outcome: 'exited',
    exitCode: 0,
    before: completeSnap(DIGEST_A),
    after: completeSnap(DIGEST_A),
  };
  return { ...base, ...overrides } as CommandEvidenceV1;
}

function makeSession(overrides: Partial<Session> = {}): Session {
  return {
    id: 'sess-cmd-ev',
    workspaceId: 'ws-cmd-ev',
    harnessId: 'hm',
    harnessKind: 'hm',
    nativeSessionId: '11111111-2222-4333-8444-555555555555',
    participatingHarnesses: ['hm'],
    contextSyncMode: 'auto',
    cwd: 'D:/HarnessMate/tmp/hm-agent/nonexistent-workspace',
    title: 'HM Command Evidence Test',
    status: 'idle',
    model: 'dummy',
    reasoningEffort: null,
    permissionMode: 'manual',
    lastSeq: 0,
    usage: null,
    pendingApprovalCount: 0,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    ...overrides,
  };
}

function createMemoryLedgerStore(initialState?: SessionTaskState): {
  store: TaskLedgerStorePort;
  getState: () => SessionTaskState | null;
} {
  let state: SessionTaskState | null = initialState ?? null;
  const kv = new Map<string, unknown>();
  const store: TaskLedgerStorePort = {
    isOpen: () => true,
    getTaskState: (sessionId) => (state && state.sessionId === sessionId ? structuredClone(state) : null),
    upsertTaskState: (next) => {
      state = structuredClone(next);
      return structuredClone(state);
    },
    getPluginStorageValue: (scope, pluginId, key) => kv.get(`${scope}::${pluginId}::${key}`),
    setPluginStorageValue: (scope, pluginId, key, value) => {
      kv.set(`${scope}::${pluginId}::${key}`, value);
    },
  };
  return { store, getState: () => (state ? structuredClone(state) : null) };
}

function makeToolTurnEvents(params: {
  sessionId?: string;
  turnId: string;
  events: Array<{
    type: CanonicalEvent['type'];
    payload: Record<string, unknown>;
    createdAt?: number;
  }>;
}): CanonicalEvent[] {
  const sessionId = params.sessionId ?? 'sess-cmd-ev';
  let seq = 1;
  return params.events.map((ev, index) => ({
    sessionId,
    seq: seq++,
    type: ev.type,
    turnId: params.turnId,
    createdAt: ev.createdAt ?? 1_700_000_000_000 + index * 100,
    payload: ev.payload,
  }));
}

async function runRuntimeToolCompletion(emittedEvents: (turnId: string) => NormalizedAdapterEvent[]) {
  const sessionDto: SessionRecordDto = {
    id: 'sess-rt-1',
    workspaceId: 'ws-rt-1',
    harnessId: 'hm',
    harnessKind: 'hm',
    nativeSessionId: null,
    participatingHarnesses: ['hm'],
    contextSyncMode: 'auto',
    cwd: 'D:/HarnessMate/tmp/hm-agent/nonexistent-rt',
    title: 'Runtime Passthrough',
    status: 'idle',
    model: 'dummy',
    actualModel: null,
    modelReroutedReason: null,
    reasoningEffort: null,
    permissionMode: 'manual',
    lastSeq: 0,
    usage: null,
    pendingApprovalCount: 0,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
  };

  let seq = 0;
  const committedEvents: CanonicalEvent[] = [];
  const committedTurnItems: Array<Record<string, unknown>> = [];
  const turnItemsById = new Map<string, Record<string, unknown>>();

  const dataService = {
    getSession: vi.fn(async () => ({ ok: true as const, value: { session: sessionDto } })),
    getHarnessBinding: vi.fn(async () => ({ ok: true as const, value: { binding: null } })),
    upsertHarnessBinding: vi.fn(async () => ({ ok: true as const, value: {} })),
    getTurnItem: vi.fn(async ({ itemId }: { itemId: string }) => ({
      ok: true as const,
      value: { item: turnItemsById.get(itemId) ?? null },
    })),
    listRunningRuns: vi.fn(async () => ({ ok: true as const, value: { runs: [] } })),
    listRunningTurnReceipts: vi.fn(async () => ({ ok: true as const, value: { receipts: [] } })),
    getTurnReceipt: vi.fn(async () => ({ ok: true as const, value: { receipt: null } })),
    recoverCrashState: vi.fn(async () => ({
      ok: true as const,
      value: { recoveredRuns: 0, recoveredItems: 0 },
    })),
    commitBatch: vi.fn(async (batch: {
      events?: Array<{ type: string; turnId?: string | null; payload: Record<string, unknown> }>;
      turnItems?: Array<Record<string, unknown>>;
      sessionPatch?: Partial<SessionRecordDto>;
    }) => {
      if (batch.sessionPatch) {
        Object.assign(sessionDto, batch.sessionPatch);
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
          createdAt: 1_700_000_000_000 + seq * 10,
        };
        created.push(record);
        committedEvents.push(record);
      }
      for (const item of batch.turnItems ?? []) {
        const stored = { ...item, seq: (item.seq as number | undefined) ?? seq };
        turnItemsById.set(String(item.itemId), stored);
        committedTurnItems.push(stored);
      }
      return {
        ok: true as const,
        value: {
          session: sessionDto,
          committedEvents: created,
        },
      };
    }),
  } as unknown as SessionDataServiceV1;

  const listeners = new Set<(event: NormalizedAdapterEvent) => void>();
  const handle: AdapterSessionHandle = {
    nativeSessionId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
    isReusable: () => true,
    onEvent: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    sendTurn: async (input) => {
      queueMicrotask(() => {
        for (const ev of emittedEvents(input.turnId)) {
          for (const listener of listeners) listener(ev);
        }
      });
    },
    interrupt: async () => {},
    resolveApproval: async () => {},
    dispose: async () => {},
  };

  const adapter: HarnessAdapter = {
    id: 'hm',
    kind: 'hm',
    driverId: 'hm',
    displayName: 'HarnessMate CLI',
    description: 'stub',
    protocolLabel: 'stub',
    capabilities: {
      streaming: true,
      interactiveApproval: true,
      reasoningEfforts: [],
      permissionModes: ['plan', 'manual', 'accept_edits', 'auto'],
      sessionResume: false,
      sessionFork: false,
      imageInput: false,
      subagents: false,
    },
    probe: async () => {
      throw new Error('not called');
    },
    createSession: async () => handle,
  };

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

  let controller: SessionRuntimeDefaultController | null = null;
  const disposers: Array<() => void> = [];
  const plugin = createDefaultSessionRuntimePlugin({
    getPluginManager: () => pluginManager as never,
    driverPort: {
      getAdapter: () => adapter,
      assertDispatchTarget: () => {},
      openSession: async () => handle,
    },
    nativePort: {
      isEnabled: () => false,
      isNativeLifecycleEnabled: () => false,
      isNativePermissionsEnabled: () => false,
      isObservatoryTapEnabled: () => false,
      isSchemaCompatible: () => true,
      prepareSessionBinding: () => null,
      createObservatoryHooks: () => undefined,
      notifyReconnect: () => {},
      notifyCancelRequested: () => {},
      decideTurnSettlement: () => null,
      getActiveBinding: () => null,
      bindTurnSettlementSink: () => {},
    },
    requestPort: {
      createAndEmitApproval: vi.fn() as never,
      expireSessionApprovals: vi.fn(),
      cancelSessionApprovals: vi.fn(),
      countPendingApprovals: () => 0,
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
      notifyOrchestratorTurnCompleted: vi.fn(),
      notifyOrchestratorParentIdle: vi.fn(),
      notifyOrchestratorTurnFailed: vi.fn(),
      notifyOrchestratorTurnCancelled: vi.fn(),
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
    provide: vi.fn(),
    effect: (fn: () => void | (() => void)) => {
      const cleanup = fn();
      if (typeof cleanup === 'function') disposers.push(cleanup);
    },
    services: { publish: vi.fn() },
  } as never);

  try {
    const receipt = await controller!.sendTurnWithLegacyOptions({
      sessionId: sessionDto.id,
      text: 'run verification',
      harnessId: 'hm',
    });
    await vi.waitFor(() => {
      expect(committedEvents.some((ev) => ev.type === 'turn.completed')).toBe(true);
    }, { timeout: 5_000 });
    return { turnId: receipt.turnId, committedEvents, committedTurnItems };
  } finally {
    await controller?.disposeSessionHandles(sessionDto.id);
    while (disposers.length > 0) disposers.pop()!();
  }
}

describe('CommandEvidence v1 protocol schema & parser', () => {
  it('accepts valid CommandEvidence v1 variants and rejects inconsistent or leaky payloads', () => {
    expect(CommandEvidenceV1Schema.safeParse(makeEvidence()).success).toBe(true);
    expect(
      CommandEvidenceV1Schema.safeParse(
        makeEvidence({
          outcome: 'exited',
          exitCode: 1,
          before: partialSnap('time_budget_exceeded', 10),
          after: unavailableSnap('cancelled'),
        }),
      ).success,
    ).toBe(true);
    expect(
      CommandEvidenceV1Schema.safeParse(
        makeEvidence({
          outcome: 'timeout',
          exitCode: null,
          before: completeSnap(DIGEST_A),
          after: completeSnap(DIGEST_B),
        }),
      ).success,
    ).toBe(true);

    // Reject exitCode / outcome mismatches.
    expect(
      CommandEvidenceV1Schema.safeParse({
        version: 1,
        outcome: 'exited',
        exitCode: null,
        before: completeSnap(),
        after: completeSnap(),
      }).success,
    ).toBe(false);
    expect(
      CommandEvidenceV1Schema.safeParse({
        version: 1,
        outcome: 'timeout',
        exitCode: 0,
        before: completeSnap(),
        after: completeSnap(),
      }).success,
    ).toBe(false);
    expect(
      CommandEvidenceV1Schema.safeParse({
        version: 1,
        outcome: 'cancelled',
        exitCode: 130,
        before: completeSnap(),
        after: completeSnap(),
      }).success,
    ).toBe(false);

    // Reject loose/extra fields & arbitrary text leaks.
    expect(
      CommandEvidenceV1Schema.safeParse({
        ...makeEvidence(),
        stdout: 'secret=sk-12345678901234567890',
      }).success,
    ).toBe(false);
    expect(
      CommandWorkspaceSnapshotSchema.safeParse({
        status: 'complete',
        digest: DIGEST_A,
        fileCount: 1,
        files: ['src/secret.ts'],
      }).success,
    ).toBe(false);

    // Reject invalid digests (not full 64 lowercase hex) and digests on partial/unavailable.
    expect(
      CommandWorkspaceSnapshotSchema.safeParse({
        status: 'complete',
        digest: 'abcd1234',
        fileCount: 1,
      }).success,
    ).toBe(false);
    expect(
      CommandWorkspaceSnapshotSchema.safeParse({
        status: 'complete',
        digest: 'A'.repeat(64),
        fileCount: 1,
      }).success,
    ).toBe(false);
    expect(
      CommandWorkspaceSnapshotSchema.safeParse({
        status: 'partial',
        digest: DIGEST_A,
        fileCount: 1,
        reason: 'max_files_exceeded',
      }).success,
    ).toBe(false);

    // Reject unsafe reason text (paths, spaces, tokens) and reason on complete.
    expect(
      CommandWorkspaceSnapshotSchema.safeParse({
        status: 'partial',
        fileCount: 1,
        reason: 'failed reading /etc/passwd',
      }).success,
    ).toBe(false);
    expect(
      CommandWorkspaceSnapshotSchema.safeParse({
        status: 'unavailable',
        fileCount: 0,
        reason: 'HM_API_KEY=sk-12345',
      }).success,
    ).toBe(false);
    expect(
      CommandWorkspaceSnapshotSchema.safeParse({
        status: 'complete',
        digest: DIGEST_A,
        fileCount: 1,
        reason: 'ok',
      }).success,
    ).toBe(false);

    // Parser never throws on hostile objects.
    const throwingProxy = new Proxy(
      {},
      {
        get() {
          throw new Error('boom');
        },
      },
    );
    expect(parseCommandEvidence(throwingProxy)).toBeUndefined();

    // TaskVerificationSchema accepts both new fields and legacy rows.
    expect(
      TaskVerificationSchema.safeParse({
        command: 'node --test',
        status: 'unknown',
        summary: '命令退出码 0，未核实测试断言',
        timestamp: 123,
        commandEvidence: makeEvidence(),
        freshness: 'unchanged',
      }).success,
    ).toBe(true);
    expect(
      TaskVerificationSchema.safeParse({
        command: 'pnpm test',
        status: 'pass',
        summary: 'Exit 0',
        timestamp: 123,
      }).success,
    ).toBe(true);
  });
});

describe('session-runtime-default commandEvidence passthrough', () => {
  it('passes validated commandEvidence through to canonical events and turn items', async () => {
    const validEvidence = makeEvidence({
      outcome: 'exited',
      exitCode: 0,
      before: completeSnap(DIGEST_A, 5),
      after: completeSnap(DIGEST_A, 5),
    });

    const { turnId, committedEvents, committedTurnItems } = await runRuntimeToolCompletion((tid) => [
      { type: 'turn.started', turnId: tid },
      {
        type: 'tool.call.started',
        turnId: tid,
        toolCallId: 'call-valid',
        toolName: 'run_command',
        toolKind: 'shell',
        summary: 'run_command node --test',
        input: { command: 'node --test packages/hm-cli/test/tools.test.mjs' },
      },
      {
        type: 'tool.call.completed',
        turnId: tid,
        toolCallId: 'call-valid',
        toolName: 'run_command',
        status: 'success',
        output: 'ok\n[exit code: 0]',
        commandEvidence: validEvidence,
      },
      { type: 'turn.completed', turnId: tid },
    ]);

    const completedEv = committedEvents.find(
      (ev) => ev.type === 'tool.call.completed' && ev.payload.toolCallId === 'call-valid',
    );
    expect(completedEv).toBeDefined();
    expect(completedEv!.payload.commandEvidence).toEqual(validEvidence);
    expect(completedEv!.payload.commandEvidenceRejected).toBeUndefined();

    const completedItem = committedTurnItems.find(
      (item) => item.itemId === 'tool:call-valid' && item.status === 'completed',
    );
    expect((completedItem?.payload as Record<string, unknown>)?.commandEvidence).toEqual(validEvidence);

    // Feed committed runtime events through both extraction paths.
    const { store } = createMemoryLedgerStore();
    const ledger = new TaskLedgerService(store, undefined);
    const state = ledger.applyTurnEvents(makeSession(), turnId, 'hm', committedEvents, [], false);
    const recorded = readRecordedTurnEvidence(committedEvents, makeSession().cwd);

    expect(state.verifications).toHaveLength(1);
    expect(state.verifications[0]).toMatchObject({
      command: 'node --test packages/hm-cli/test/tools.test.mjs',
      status: 'unknown',
      freshness: 'unchanged',
      commandEvidence: validEvidence,
    });
    expect(state.verifications[0]!.summary).toContain('命令退出码 0');
    expect(recorded.verifications).toEqual([
      {
        command: 'node --test packages/hm-cli/test/tools.test.mjs',
        status: 'unknown',
        freshness: 'unchanged',
        commandEvidence: validEvidence,
      },
    ]);
  });

  it('drops invalid commandEvidence without crashing or falsely marking pass', async () => {
    const forgedInvalid = {
      version: 1,
      outcome: 'exited',
      exitCode: null,
      before: { status: 'complete', digest: 'short-digest', fileCount: 1, secret: 'sk-leak123456789012345' },
      after: { status: 'partial', fileCount: 1, reason: 'arbitrary leaked path /secret/file' },
      extraField: 'should-not-pass-through',
    };

    const { turnId, committedEvents } = await runRuntimeToolCompletion((tid) => [
      { type: 'turn.started', turnId: tid },
      {
        type: 'tool.call.started',
        turnId: tid,
        toolCallId: 'call-invalid',
        toolName: 'run_command',
        toolKind: 'shell',
        summary: 'run_command pnpm test',
        input: { command: 'pnpm test' },
      },
      {
        type: 'tool.call.completed',
        turnId: tid,
        toolCallId: 'call-invalid',
        toolName: 'run_command',
        status: 'success',
        output: 'ALL TESTS PASSED',
        commandEvidence: forgedInvalid as unknown as CommandEvidenceV1,
      },
      { type: 'turn.completed', turnId: tid },
    ]);

    const completedEv = committedEvents.find(
      (ev) => ev.type === 'tool.call.completed' && ev.payload.toolCallId === 'call-invalid',
    );
    expect(completedEv).toBeDefined();
    expect(completedEv!.payload.commandEvidence).toBeUndefined();
    expect(completedEv!.payload.commandEvidenceRejected).toBe(true);
    expect(JSON.stringify(completedEv)).not.toContain('should-not-pass-through');
    expect(JSON.stringify(completedEv)).not.toContain('sk-leak123456789012345');

    const { store } = createMemoryLedgerStore();
    const ledger = new TaskLedgerService(store, undefined);
    const state = ledger.applyTurnEvents(makeSession(), turnId, 'hm', committedEvents, [], false);
    const recorded = readRecordedTurnEvidence(committedEvents, makeSession().cwd);

    expect(state.verifications[0]).toMatchObject({
      command: 'pnpm test',
      status: 'unknown',
      freshness: 'unknown',
    });
    expect(state.verifications[0]!.commandEvidence).toBeUndefined();
    expect(recorded.verifications[0]).toEqual({
      command: 'pnpm test',
      status: 'unknown',
      freshness: 'unknown',
    });
  });

  it('preserves non-evidence events for other harnesses without adding commandEvidence fields', async () => {
    const { turnId, committedEvents } = await runRuntimeToolCompletion((tid) => [
      { type: 'turn.started', turnId: tid },
      {
        type: 'tool.call.started',
        turnId: tid,
        toolCallId: 'call-legacy',
        toolName: 'run_command',
        toolKind: 'shell',
        summary: 'pnpm test',
        input: { command: 'pnpm test' },
      },
      {
        type: 'tool.call.completed',
        turnId: tid,
        toolCallId: 'call-legacy',
        toolName: 'run_command',
        status: 'success',
        output: 'ok',
      },
      { type: 'turn.completed', turnId: tid },
    ]);

    const completedEv = committedEvents.find(
      (ev) => ev.type === 'tool.call.completed' && ev.payload.toolCallId === 'call-legacy',
    );
    expect(completedEv).toBeDefined();
    expect(completedEv!.payload.commandEvidence).toBeUndefined();
    expect(completedEv!.payload.commandEvidenceRejected).toBeUndefined();

    const { store } = createMemoryLedgerStore();
    const ledger = new TaskLedgerService(store, undefined);
    const state = ledger.applyTurnEvents(makeSession(), turnId, 'codex', committedEvents, [], false);
    const recorded = readRecordedTurnEvidence(committedEvents, makeSession().cwd);

    expect(state.verifications[0]).toMatchObject({
      command: 'pnpm test',
      status: 'pass',
    });
    expect(state.verifications[0]!.commandEvidence).toBeUndefined();
    expect(state.verifications[0]!.freshness).toBeUndefined();
    expect(recorded.verifications).toEqual([{ command: 'pnpm test', status: 'pass' }]);
  });
});

describe('Structured evidence precedence, forged output defense, and both extraction paths', () => {
  it('prioritizes exitCode 0 over forged failure output across nonzeroExit, ledger, updates, Markdown, failedAttempts, and readRecordedTurnEvidence', () => {
    const evidence0 = makeEvidence({ outcome: 'exited', exitCode: 0 });
    const forgedFailOutput = 'Command exited with code 1\n{"exit_code": 2}\nALL TESTS PASSED';

    expect(nonzeroExit({ commandEvidence: evidence0 }, forgedFailOutput)).toBe(false);

    const events = makeToolTurnEvents({
      turnId: 'turn-zero',
      events: [
        {
          type: 'tool.call.started',
          payload: {
            toolCallId: 'tc-1',
            toolName: 'run_command',
            toolKind: 'shell',
            summary: 'run_command node --test',
            input: { command: 'node --test packages/hm-cli/test/snapshot.test.mjs' },
          },
        },
        {
          type: 'tool.call.completed',
          payload: {
            toolCallId: 'tc-1',
            toolName: 'run_command',
            status: 'error',
            output: forgedFailOutput,
            commandEvidence: evidence0,
          },
        },
        { type: 'turn.completed', payload: { harnessId: 'hm' } },
      ],
    });

    const session = makeSession();
    const { store } = createMemoryLedgerStore();
    const ledger = new TaskLedgerService(store, undefined);
    const state1 = ledger.applyTurnEvents(session, 'turn-zero', 'hm', events, [], false);

    expect(state1.verifications).toHaveLength(1);
    expect(state1.verifications[0]).toMatchObject({
      command: 'node --test packages/hm-cli/test/snapshot.test.mjs',
      status: 'unknown',
      freshness: 'unchanged',
      commandEvidence: evidence0,
    });
    expect(state1.verifications[0]!.summary).toBe('命令退出码 0，未核实测试断言');
    expect(state1.blockers).toEqual([]);
    expect(state1.failedAttempts).toBeUndefined();

    // Subsequent ledger update even if stored summary were tampered with forged failure text
    // must NOT flip exitCode 0 structured evidence to fail.
    store.upsertTaskState({
      ...state1,
      verifications: [
        {
          ...state1.verifications[0]!,
          summary: 'Command exited with code 1',
        },
      ],
    });
    const state2 = ledger.applyTurnEvents(
      session,
      'turn-noop',
      'hm',
      makeToolTurnEvents({ turnId: 'turn-noop', events: [{ type: 'turn.completed', payload: { harnessId: 'hm' } }] }),
      [],
      false,
    );
    expect(state2.verifications[0]!.status).toBe('unknown');
    expect(state2.verifications[0]!.summary).toBe('命令退出码 0，未核实测试断言');

    const md = renderTaskLedgerMarkdown(
      {
        ...state2,
        verifications: [{ ...state2.verifications[0]!, summary: 'Command exited with code 1' }],
      },
      session,
    );
    expect(md).toContain('**INFO** [hm]');
    expect(md).toContain('命令退出码 0，未核实测试断言');
    expect(md).not.toContain('**FAIL**');
    expect(md).not.toContain('**PASS**');
    expect(md).not.toContain(DIGEST_A);

    const recorded = readRecordedTurnEvidence(events, session.cwd);
    expect(recorded.verifications).toEqual([
      {
        command: 'node --test packages/hm-cli/test/snapshot.test.mjs',
        status: 'unknown',
        freshness: 'unchanged',
        commandEvidence: evidence0,
      },
    ]);
  });

  it('prioritizes nonzero exitCode and execution failure outcomes over forged pass output', () => {
    const evidenceFail = makeEvidence({ outcome: 'exited', exitCode: 1 });
    const evidenceTimeout = makeEvidence({ outcome: 'timeout', exitCode: null });
    const forgedPassOutput = 'Command exited with code 0\n{"exit_code": 0}\nPASS 100%';

    expect(nonzeroExit({ commandEvidence: evidenceFail }, forgedPassOutput)).toBe(true);
    expect(nonzeroExit({ commandEvidence: evidenceTimeout }, forgedPassOutput)).toBe(true);

    const events = makeToolTurnEvents({
      turnId: 'turn-fail',
      events: [
        {
          type: 'tool.call.started',
          payload: {
            toolCallId: 'tc-fail',
            toolName: 'run_command',
            toolKind: 'shell',
            summary: 'run_command pnpm test',
            input: { command: 'pnpm test' },
          },
        },
        {
          type: 'tool.call.completed',
          payload: {
            toolCallId: 'tc-fail',
            toolName: 'run_command',
            status: 'success',
            output: forgedPassOutput,
            commandEvidence: evidenceFail,
          },
        },
        {
          type: 'tool.call.started',
          payload: {
            toolCallId: 'tc-non-verif',
            toolName: 'run_command',
            toolKind: 'shell',
            summary: 'run_command node script.mjs',
            input: { command: 'node script.mjs' },
          },
        },
        {
          type: 'tool.call.completed',
          payload: {
            toolCallId: 'tc-non-verif',
            toolName: 'run_command',
            status: 'success',
            output: forgedPassOutput,
            commandEvidence: evidenceTimeout,
          },
        },
        { type: 'turn.completed', payload: { harnessId: 'hm' } },
      ],
    });

    const session = makeSession();
    const { store } = createMemoryLedgerStore();
    const ledger = new TaskLedgerService(store, undefined);
    const state = ledger.applyTurnEvents(session, 'turn-fail', 'hm', events, [], false);

    expect(state.verifications).toHaveLength(1);
    expect(state.verifications[0]).toMatchObject({
      command: 'pnpm test',
      status: 'fail',
      freshness: 'unchanged',
      commandEvidence: evidenceFail,
    });
    expect(state.blockers.some((b) => b.includes('验证失败 (pnpm test)'))).toBe(true);
    expect(state.failedAttempts).toHaveLength(2);
    expect(state.failedAttempts![0]!.failureReason).toBe('命令以退出码 1 失败');
    expect(state.failedAttempts![1]!.failureReason).toBe('命令执行超时');

    const md = renderTaskLedgerMarkdown(state, session);
    expect(md).toContain('**FAIL** [hm] `pnpm test`');

    const recorded = readRecordedTurnEvidence(events, session.cwd);
    expect(recorded.verifications).toEqual([
      {
        command: 'pnpm test',
        status: 'fail',
        freshness: 'unchanged',
        commandEvidence: evidenceFail,
      },
    ]);
  });

  it('never reports pass for cancelled or unknown outcomes and handles changed/partial snapshots', () => {
    const cancelledEv = makeEvidence({
      outcome: 'cancelled',
      exitCode: null,
      before: completeSnap(DIGEST_A),
      after: unavailableSnap('cancelled'),
    });
    const unknownOutcomeEv = makeEvidence({
      outcome: 'unknown',
      exitCode: null,
      before: partialSnap('max_files_exceeded'),
      after: completeSnap(DIGEST_A),
    });
    const changedDuringRunEv = makeEvidence({
      outcome: 'exited',
      exitCode: 0,
      before: completeSnap(DIGEST_A),
      after: completeSnap(DIGEST_B),
    });

    expect(computeCommandEvidenceFreshness(cancelledEv)).toBe('unknown');
    expect(computeCommandEvidenceFreshness(unknownOutcomeEv)).toBe('unknown');
    expect(computeCommandEvidenceFreshness(changedDuringRunEv)).toBe('changed');

    const events = makeToolTurnEvents({
      turnId: 'turn-edge',
      events: [
        {
          type: 'tool.call.started',
          payload: {
            toolCallId: 'tc-chg',
            toolName: 'run_command',
            toolKind: 'shell',
            summary: 'run_command vitest run',
            input: { command: 'vitest run' },
          },
        },
        {
          type: 'tool.call.completed',
          payload: {
            toolCallId: 'tc-chg',
            toolName: 'run_command',
            status: 'success',
            output: 'PASS',
            commandEvidence: changedDuringRunEv,
          },
        },
        {
          type: 'tool.call.started',
          payload: {
            toolCallId: 'tc-cancel',
            toolName: 'run_command',
            toolKind: 'shell',
            summary: 'run_command node --test a.test.mjs',
            input: { command: 'node --test a.test.mjs' },
          },
        },
        {
          type: 'tool.call.completed',
          payload: {
            toolCallId: 'tc-cancel',
            toolName: 'run_command',
            status: 'success',
            output: 'PASS',
            commandEvidence: cancelledEv,
          },
        },
        {
          type: 'tool.call.started',
          payload: {
            toolCallId: 'tc-unk',
            toolName: 'run_command',
            toolKind: 'shell',
            summary: 'run_command pnpm --filter @harnessmate/daemon test',
            input: { command: 'pnpm --filter @harnessmate/daemon test' },
          },
        },
        {
          type: 'tool.call.completed',
          payload: {
            toolCallId: 'tc-unk',
            toolName: 'run_command',
            status: 'success',
            output: 'PASS',
            commandEvidence: unknownOutcomeEv,
          },
        },
        { type: 'turn.completed', payload: { harnessId: 'hm' } },
      ],
    });

    const session = makeSession();
    const { store } = createMemoryLedgerStore();
    const ledger = new TaskLedgerService(store, undefined);
    const state = ledger.applyTurnEvents(session, 'turn-edge', 'hm', events, [], false);
    const recorded = readRecordedTurnEvidence(events, session.cwd);

    expect(state.verifications.map((v) => ({ cmd: v.command, status: v.status, freshness: v.freshness }))).toEqual([
      { cmd: 'vitest run', status: 'unknown', freshness: 'changed' },
      { cmd: 'node --test a.test.mjs', status: 'unknown', freshness: 'unknown' },
      { cmd: 'pnpm --filter @harnessmate/daemon test', status: 'unknown', freshness: 'unknown' },
    ]);
    expect(state.verifications[0]!.summary).toContain('需重新验证');
    expect(state.failedAttempts).toBeUndefined();

    expect(recorded.verifications.map((v) => ({ cmd: v.command, status: v.status, freshness: v.freshness }))).toEqual([
      { cmd: 'vitest run', status: 'unknown', freshness: 'changed' },
      { cmd: 'node --test a.test.mjs', status: 'unknown', freshness: 'unknown' },
      { cmd: 'pnpm --filter @harnessmate/daemon test', status: 'unknown', freshness: 'unknown' },
    ]);

    const md = renderTaskLedgerMarkdown(state, session);
    expect(md).toContain('[需重验]');
    expect(md).toContain('[快照不完整]');
    expect(md).not.toContain('**PASS**');
  });
});

describe('Subsequent edit and snapshot invalidation without overwriting historical exitCode', () => {
  it('marks older ledger evidence stale after a successful edit_file while preserving historical exitCode and status, and ignores failed edits', () => {
    const session = makeSession();
    const { store } = createMemoryLedgerStore();
    const ledger = new TaskLedgerService(store, undefined);

    const evPass0 = makeEvidence({ outcome: 'exited', exitCode: 0, before: completeSnap(DIGEST_A), after: completeSnap(DIGEST_A) });
    const evFail1 = makeEvidence({ outcome: 'exited', exitCode: 1, before: completeSnap(DIGEST_A), after: completeSnap(DIGEST_A) });

    // Turn 1: two verification commands run against snapshot A.
    const turn1 = makeToolTurnEvents({
      turnId: 'turn-1',
      events: [
        {
          type: 'tool.call.started',
          payload: {
            toolCallId: 't1-v1',
            toolName: 'run_command',
            toolKind: 'shell',
            summary: 'run_command node --test',
            input: { command: 'node --test' },
          },
        },
        {
          type: 'tool.call.completed',
          payload: {
            toolCallId: 't1-v1',
            toolName: 'run_command',
            status: 'success',
            output: 'ok',
            commandEvidence: evPass0,
          },
        },
        {
          type: 'tool.call.started',
          payload: {
            toolCallId: 't1-v2',
            toolName: 'run_command',
            toolKind: 'shell',
            summary: 'run_command pnpm test',
            input: { command: 'pnpm test' },
          },
        },
        {
          type: 'tool.call.completed',
          payload: {
            toolCallId: 't1-v2',
            toolName: 'run_command',
            status: 'error',
            output: 'failed',
            commandEvidence: evFail1,
          },
        },
        { type: 'turn.completed', payload: { harnessId: 'hm' } },
      ],
    });
    const afterT1 = ledger.applyTurnEvents(session, 'turn-1', 'hm', turn1, [], false);
    expect(afterT1.verifications.map((v) => v.freshness)).toEqual(['unchanged', 'unchanged']);

    // Turn 2: denied edit + read_file + another command with SAME digest A -> must NOT invalidate!
    const turn2 = makeToolTurnEvents({
      turnId: 'turn-2',
      events: [
        {
          type: 'tool.call.started',
          payload: {
            toolCallId: 't2-edit-denied',
            toolName: 'edit_file',
            toolKind: 'file_edit',
            summary: 'edit_file src/a.ts',
            input: { path: 'src/a.ts' },
          },
        },
        {
          type: 'tool.call.completed',
          payload: {
            toolCallId: 't2-edit-denied',
            toolName: 'edit_file',
            status: 'error',
            output: 'Edit denied',
          },
        },
        {
          type: 'tool.call.started',
          payload: {
            toolCallId: 't2-read',
            toolName: 'read_file',
            toolKind: 'file_read',
            summary: 'read_file src/a.ts',
            input: { path: 'src/a.ts' },
          },
        },
        {
          type: 'tool.call.completed',
          payload: {
            toolCallId: 't2-read',
            toolName: 'read_file',
            status: 'success',
            output: 'content',
          },
        },
        {
          type: 'tool.call.started',
          payload: {
            toolCallId: 't2-same-snap',
            toolName: 'run_command',
            toolKind: 'shell',
            summary: 'run_command node -v',
            input: { command: 'node -v' },
          },
        },
        {
          type: 'tool.call.completed',
          payload: {
            toolCallId: 't2-same-snap',
            toolName: 'run_command',
            status: 'success',
            output: 'v22.13.0',
            commandEvidence: makeEvidence({ before: completeSnap(DIGEST_A), after: completeSnap(DIGEST_A) }),
          },
        },
        { type: 'turn.completed', payload: { harnessId: 'hm' } },
      ],
    });
    const afterT2 = ledger.applyTurnEvents(session, 'turn-2', 'hm', turn2, [], false);
    expect(afterT2.verifications.map((v) => v.freshness)).toEqual(['unchanged', 'unchanged']);

    // Turn 3: successful edit_file -> marks older evidence stale ('changed'), preserves historical exitCode & status!
    const turn3 = makeToolTurnEvents({
      turnId: 'turn-3',
      events: [
        {
          type: 'tool.call.started',
          payload: {
            toolCallId: 't3-edit-ok',
            toolName: 'edit_file',
            toolKind: 'file_edit',
            summary: 'edit_file src/a.ts',
            input: { path: 'src/a.ts' },
          },
        },
        {
          type: 'tool.call.completed',
          payload: {
            toolCallId: 't3-edit-ok',
            toolName: 'edit_file',
            status: 'success',
            output: 'Edited src/a.ts',
            diff: '--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-old\n+new',
          },
        },
        { type: 'turn.completed', payload: { harnessId: 'hm' } },
      ],
    });
    const afterT3 = ledger.applyTurnEvents(session, 'turn-3', 'hm', turn3, [], false);
    expect(afterT3.verifications).toHaveLength(2);
    expect(afterT3.verifications[0]).toMatchObject({
      command: 'node --test',
      status: 'unknown',
      freshness: 'changed',
      commandEvidence: evPass0,
    });
    expect(afterT3.verifications[0]!.commandEvidence!.exitCode).toBe(0);
    expect(afterT3.verifications[0]!.summary).toContain('需重新验证');

    expect(afterT3.verifications[1]).toMatchObject({
      command: 'pnpm test',
      status: 'fail',
      freshness: 'changed',
      commandEvidence: evFail1,
    });
    expect(afterT3.verifications[1]!.commandEvidence!.exitCode).toBe(1);
    expect(afterT3.verifications[1]!.summary).toContain('退出码 1');
    expect(afterT3.verifications[1]!.summary).toContain('需重新验证');
  });

  it('marks older evidence stale in both ledger and readRecordedTurnEvidence when a subsequent different complete snapshot is observed', () => {
    const session = makeSession();
    const { store } = createMemoryLedgerStore();
    const ledger = new TaskLedgerService(store, undefined);

    const evA = makeEvidence({ outcome: 'exited', exitCode: 0, before: completeSnap(DIGEST_A), after: completeSnap(DIGEST_A) });
    const evC = makeEvidence({ outcome: 'exited', exitCode: 0, before: completeSnap(DIGEST_C), after: completeSnap(DIGEST_C) });

    const singleTurnEvents = makeToolTurnEvents({
      turnId: 'turn-snap-drift',
      events: [
        {
          type: 'tool.call.started',
          payload: {
            toolCallId: 'tc-v1',
            toolName: 'run_command',
            toolKind: 'shell',
            summary: 'run_command node --test',
            input: { command: 'node --test' },
          },
        },
        {
          type: 'tool.call.completed',
          payload: {
            toolCallId: 'tc-v1',
            toolName: 'run_command',
            status: 'success',
            output: 'ok',
            commandEvidence: evA,
          },
        },
        {
          type: 'tool.call.started',
          payload: {
            toolCallId: 'tc-other',
            toolName: 'run_command',
            toolKind: 'shell',
            summary: 'run_command node mutate.mjs',
            input: { command: 'node mutate.mjs' },
          },
        },
        {
          type: 'tool.call.completed',
          payload: {
            toolCallId: 'tc-other',
            toolName: 'run_command',
            status: 'success',
            output: 'done',
            commandEvidence: evC,
          },
        },
        { type: 'turn.completed', payload: { harnessId: 'hm' } },
      ],
    });

    const state = ledger.applyTurnEvents(session, 'turn-snap-drift', 'hm', singleTurnEvents, [], false);
    const recorded = readRecordedTurnEvidence(singleTurnEvents, session.cwd);

    expect(state.verifications[0]).toMatchObject({
      command: 'node --test',
      status: 'unknown',
      freshness: 'changed',
      commandEvidence: evA,
    });
    expect(recorded.verifications[0]).toEqual({
      command: 'node --test',
      status: 'unknown',
      freshness: 'changed',
      commandEvidence: evA,
    });
  });
});

describe('Legacy compatibility, other harnesses, and Markdown hygiene', () => {
  it('remains compatible with legacy verifications_json rows and other harnesses without commandEvidence', () => {
    const legacyState: SessionTaskState = {
      sessionId: 'sess-legacy',
      objective: 'Legacy task',
      steps: [],
      decisions: [],
      touchedFiles: [],
      verifications: [
        {
          command: 'pnpm typecheck',
          status: 'pass',
          summary: 'Exit 0',
          harnessId: 'codex',
          timestamp: 1_700_000_000_000,
        },
      ],
      blockers: [],
      pinnedFacts: [],
      rollingSummary: '',
      summarizedUpToSeq: 0,
      version: 1,
      ledgerFilePath: null,
      updatedAt: 1_700_000_000_000,
    };

    const session = makeSession({ id: 'sess-legacy', harnessId: 'codex', harnessKind: 'codex' });
    const { store } = createMemoryLedgerStore(legacyState);
    const ledger = new TaskLedgerService(store, undefined);

    const codexEvents = makeToolTurnEvents({
      sessionId: 'sess-legacy',
      turnId: 'turn-codex',
      events: [
        {
          type: 'tool.call.started',
          payload: {
            toolCallId: 'cx-1',
            toolName: 'exec_command',
            toolKind: 'shell',
            summary: 'pnpm test',
            input: { command: 'pnpm test' },
          },
        },
        {
          type: 'tool.call.completed',
          payload: {
            toolCallId: 'cx-1',
            toolName: 'exec_command',
            status: 'success',
            output: 'All passed',
          },
        },
        { type: 'turn.completed', payload: { harnessId: 'codex' } },
      ],
    });

    const next = ledger.applyTurnEvents(session, 'turn-codex', 'codex', codexEvents, [], false);
    expect(next.verifications).toHaveLength(2);
    expect(next.verifications[0]).toMatchObject({ command: 'pnpm typecheck', status: 'pass' });
    expect(next.verifications[0]!.commandEvidence).toBeUndefined();
    expect(next.verifications[0]!.freshness).toBeUndefined();
    expect(next.verifications[1]).toMatchObject({ command: 'pnpm test', status: 'pass' });
    expect(next.verifications[1]!.commandEvidence).toBeUndefined();
    expect(next.verifications[1]!.freshness).toBeUndefined();

    const recorded = readRecordedTurnEvidence(codexEvents, session.cwd);
    expect(recorded.verifications).toEqual([{ command: 'pnpm test', status: 'pass' }]);
  });

  it('never leaks digests, credentials, or unbounded logs into rendered Markdown and handles corrupted stored evidence safely', () => {
    const hugeLog = 'LOG_LINE '.repeat(5_000);
    const secretOutput = `HM_API_KEY=supersecretvalue Bearer tok_abcdefgh123456 sk-secretkey12345678901234 ${DIGEST_A}\n${hugeLog}`;

    const session = makeSession();
    const { store } = createMemoryLedgerStore();
    const ledger = new TaskLedgerService(store, undefined);

    const events = makeToolTurnEvents({
      turnId: 'turn-hygiene',
      events: [
        {
          type: 'tool.call.started',
          payload: {
            toolCallId: 'hyg-1',
            toolName: 'run_command',
            toolKind: 'shell',
            summary: 'run_command HM_API_KEY=supersecretvalue node --test',
            input: { command: 'HM_API_KEY=supersecretvalue node --test' },
          },
        },
        {
          type: 'tool.call.completed',
          payload: {
            toolCallId: 'hyg-1',
            toolName: 'run_command',
            status: 'error',
            output: secretOutput,
            commandEvidence: makeEvidence({
              outcome: 'exited',
              exitCode: 1,
              before: completeSnap(DIGEST_A),
              after: completeSnap(DIGEST_B),
            }),
          },
        },
        { type: 'turn.completed', payload: { harnessId: 'hm' } },
      ],
    });

    const state = ledger.applyTurnEvents(session, 'turn-hygiene', 'hm', events, [], false);
    const md = renderTaskLedgerMarkdown(
      {
        ...state,
        verifications: [
          ...state.verifications,
          {
            command: 'pnpm test',
            status: 'pass',
            summary: `Bearer tok_abcdefgh123456 ${DIGEST_C} ${hugeLog}`,
            harnessId: 'hm',
            timestamp: 1_700_000_000_100,
            commandEvidence: { bad: 'corrupted' } as unknown as CommandEvidenceV1,
          },
        ],
      },
      session,
    );

    expect(md).not.toContain(DIGEST_A);
    expect(md).not.toContain(DIGEST_B);
    expect(md).not.toContain(DIGEST_C);
    expect(md).not.toContain('supersecretvalue');
    expect(md).not.toContain('tok_abcdefgh123456');
    expect(md).not.toContain('sk-secretkey12345678901234');
    expect(md).not.toContain('LOG_LINE LOG_LINE LOG_LINE');
    expect(md).not.toContain('**PASS**');
    expect(md.length).toBeLessThan(3_000);

    // Direct unit check on evaluateShellToolCompletion with invalid payload never crashes or marks pass.
    const invalidEval = evaluateShellToolCompletion(
      { status: 'success', commandEvidence: { version: 2, outcome: 'exited', exitCode: 0 } },
      'ALL PASSED',
    );
    expect(invalidEval.verificationStatus).toBe('unknown');
    expect(invalidEval.commandEvidence).toBeUndefined();
    expect(invalidEval.freshness).toBe('unknown');
  });
});

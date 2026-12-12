import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DaemonEventBus } from '../src/core/event-bus.js';
import { EffectOutboxWorker } from '../src/core/effect-outbox.js';
import { SessionDataClient } from '../src/core/session-data-client.js';
import {
  FixtureSessionSearchReadModel,
  SessionDataClientSearchReadModel,
  SessionSearchEngineInstance,
} from '../src/core/session-search-engine.js';
import { KernelDatabase } from '../src/db/kernel-db.js';
import { HarnessMateStoreView } from './support/compat-store.js';
import { CheckpointRepository } from '../src/plugins/git-inspector/persistence.js';
import {
  agyNativeMigration,
  getNativeRuntimeSchemaStatus,
} from '../src/plugins/harness-agy-default/persistence.js';
import { initializeOrchestratorSchema, ORCHESTRATOR_SCHEMA_COMPONENT, OrchestratorRepository } from '../src/plugins/orchestrator-default/persistence.js';
import { RequestBroker } from '../src/plugins/requests-default/index.js';
import { ApprovalRepository } from '../src/plugins/requests-default/persistence.js';
import { SessionDataRepository } from '../src/plugins/session-data-default/repository.js';
import { HandoffRepository } from '../src/plugins/session-handoff-default/persistence.js';
import { RuntimeOutboxRepository } from '../src/plugins/session-runtime-default/persistence.js';
import {
  SearchFtsRepository,
  escapeFts5Query,
  escapeHtml,
} from '../src/plugins/session-search-fts/persistence.js';
import { TaskLedgerRepository } from '../src/plugins/task-ledger/persistence.js';
import type { PluginManager } from '../src/plugins/plugin-manager.js';

const TEMP_ROOT = path.resolve(process.env.TEMP || os.tmpdir(), 'b6-w2-tests');
const cleanupPaths: string[] = [];
const cleanupFns: Array<() => void | Promise<void>> = [];

function makeTempDir(prefix: string): string {
  fs.mkdirSync(TEMP_ROOT, { recursive: true });
  const dir = fs.mkdtempSync(path.join(TEMP_ROOT, prefix));
  cleanupPaths.push(dir);
  return dir;
}

afterEach(async () => {
  for (const fn of cleanupFns.splice(0).reverse()) {
    await fn();
  }
  for (const dir of cleanupPaths.splice(0).reverse()) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('B6-W2 domain repositories, startup recovery and cross-plugin consumers', () => {
  it('removes legacy cross-domain recovery, approval, paired-device, FTS and AGY schema methods from HarnessMateStoreView', () => {
    const dir = makeTempDir('view-audit-');
    const kernelDb = new KernelDatabase(path.join(dir, 'test.db'));
    cleanupFns.push(() => kernelDb.close());
    const view = HarnessMateStoreView.fromKernel(kernelDb) as unknown as Record<string, unknown>;

    expect(view.recoverCrashStateOnStartup).toBeUndefined();
    expect(view.createApproval).toBeUndefined();
    expect(view.getApproval).toBeUndefined();
    expect(view.listPendingApprovals).toBeUndefined();
    expect(view.createPairedDevice).toBeUndefined();
    expect(view.listPairedDevices).toBeUndefined();
    expect(view.findActiveDeviceByTokenHash).toBeUndefined();
    expect(view.revokePairedDevice).toBeUndefined();
    expect(view.recordCommandReceipt).toBeUndefined();
    expect(view.enqueueOutboxEffect).toBeUndefined();
    expect(view.indexSearchItem).toBeUndefined();
    expect(view.listUnindexedTurnItems).toBeUndefined();
    expect(view.searchSessionFtsV2).toBeUndefined();
    expect(view.getNativeRuntimeSchemaStatus).toBeUndefined();
  });

  it('migrates approvals to requests-default ApprovalRepository with expiry, restart terminal states and zero-disk secrets', async () => {
    const dir = makeTempDir('approvals-');
    const kernelDb = new KernelDatabase(path.join(dir, 'test.db'));
    cleanupFns.push(() => kernelDb.close());
    const sql = kernelDb.createScopedSqlResource(() => {});
    const eventBus = new DaemonEventBus();
    const pm = {
      resolveCapabilityBinding: () => ({ instanceId: null }),
      host: { onServicesChanged: () => () => {}, listServiceProviders: () => [] },
    } as unknown as PluginManager;

    const broker1 = new RequestBroker(
      { db: sql, kv: kernelDb, eventBus, getPluginManager: () => pm },
      'hm.plugin.approval-center',
    );
    cleanupFns.push(() => broker1.stop());

    // 1. Register approval + secret request without any sessions table (external data provider compatible!)
    let deliveredSecret: string | undefined;
    const req1 = broker1.register(
      {
        approval: {
          id: 'appr_w2_pending',
          sessionId: 'ext_sess_1',
          nativeRequestId: 'nat_1',
          kind: 'command_approval',
          toolName: 'bash',
          toolKind: 'shell',
          summary: 'Run tests',
          input: { cmd: 'pnpm test' },
          riskLevel: 'low',
          supportedDecisions: ['allow_once', 'deny'],
          status: 'pending',
          decision: null,
          createdAt: Date.now(),
        },
        workspaceId: 'ext_ws_1',
        origin: { providerInstanceId: 'driver-1', driverGeneration: 'gen-1', nativeRequestId: 'nat_1', turnId: 't1' },
        deadlineAtMs: Date.now() + 60_000,
        idempotencyKey: 'key-1',
      },
      { deliver: async () => 'acknowledged' },
    );
    expect(req1.status).toBe('pending');

    broker1.register(
      {
        approval: {
          id: 'appr_w2_secret',
          sessionId: 'ext_sess_1',
          nativeRequestId: 'nat_2',
          kind: 'secret_request',
          toolName: 'env',
          toolKind: 'other',
          summary: 'API Key',
          input: {},
          riskLevel: 'high',
          status: 'pending',
          decision: null,
          createdAt: Date.now(),
        },
        workspaceId: 'ext_ws_1',
        origin: { providerInstanceId: 'driver-1', driverGeneration: 'gen-1', nativeRequestId: 'nat_2', turnId: 't2' },
        deadlineAtMs: Date.now() + 60_000,
        idempotencyKey: 'key-2',
      },
      {
        deliver: async (input) => {
          deliveredSecret = input.secretValue;
          return 'acknowledged';
        },
      },
    );

    const resolved = await broker1.resolve({
      requestId: 'appr_w2_secret',
      actor: 'desktop',
      secretValue: 'top-secret-token-xyz',
      comment: 'top-secret-token-xyz',
    });
    expect(resolved.accepted).toBe(true);
    expect(deliveredSecret).toBe('top-secret-token-xyz');
    const storedSecret = new ApprovalRepository(sql).getApproval('appr_w2_secret');
    expect(storedSecret?.secretProvided).toBe(true);
    expect(JSON.stringify(storedSecret)).not.toContain('top-secret-token-xyz');

    // Simulate crash while a delivery was in-flight ('sending')
    sql.runImmediate((tx) => {
      tx.run("UPDATE request_facts SET delivery = 'sending' WHERE request_id = 'appr_w2_secret'");
    });

    // Restart RequestBroker: pending -> cancelled, sending -> unknown
    const broker2 = new RequestBroker(
      { db: sql, kv: kernelDb, eventBus, getPluginManager: () => pm },
      'hm.plugin.approval-center',
    );
    cleanupFns.push(() => broker2.stop());
    expect(broker2.get('appr_w2_pending')?.status).toBe('cancelled');
    expect(broker2.get('appr_w2_secret')?.delivery).toBe('unknown');
    expect(broker2.list()).toHaveLength(0);
  });

  it('migrates outbox/command receipts, ledger, handoffs, checkpoints, orchestrator and per-domain recovery', async () => {
    const dir = makeTempDir('domains-');
    const kernelDb = new KernelDatabase(path.join(dir, 'test.db'));
    cleanupFns.push(() => kernelDb.close());
    const sql = kernelDb.createScopedSqlResource(() => {});

    // 1. RuntimeOutboxRepository: command receipt idempotency + outbox recovery
    const outboxRepo = new RuntimeOutboxRepository(sql);
    outboxRepo.ensureMigrated();
    expect(
      outboxRepo.recordCommandReceipt({
        receiptId: 'rcpt_1',
        sessionId: 's1',
        idempotencyKey: 'idem_1',
        commandType: 'send_turn',
        status: 'accepted',
        result: { turnId: 't1' },
      }),
    ).toBe(true);
    expect(
      outboxRepo.recordCommandReceipt({
        receiptId: 'rcpt_2',
        sessionId: 's1',
        idempotencyKey: 'idem_1',
        commandType: 'send_turn',
        status: 'accepted',
      }),
    ).toBe(false);
    expect(outboxRepo.getCommandReceiptByKey('idem_1')?.receiptId).toBe('rcpt_1');

    outboxRepo.enqueueOutboxEffect({
      effectId: 'eff_pb',
      sessionId: 's1',
      effectType: 'kill_proc',
      durability: 'PROCESS_BOUND',
      payload: { pid: 1234 },
    });
    outboxRepo.enqueueOutboxEffect({
      effectId: 'eff_rs',
      sessionId: 's1',
      effectType: 'sync_remote',
      durability: 'REPLAY_SAFE',
      payload: { seq: 5 },
    });
    outboxRepo.claimPendingOutboxEffects(10); // both now 'running'
    const outboxRecovery = outboxRepo.recoverCrashState();
    expect(outboxRecovery.cancelledProcessBoundEffects).toBe(1);
    expect(outboxRecovery.requeuedReplaySafeEffects).toBe(1);

    const worker = new EffectOutboxWorker(outboxRepo);
    const executed: string[] = [];
    worker.registerHandler('sync_remote', async (eff) => {
      executed.push(eff.effectId);
    });
    const drained = await worker.drainOnce(10);
    expect(drained).toEqual({ processed: 1, succeeded: 1, failed: 0 });
    expect(executed).toEqual(['eff_rs']);

    // 2. TaskLedgerRepository: version progression
    const ledgerRepo = new TaskLedgerRepository(sql);
    ledgerRepo.ensureMigrated();
    const s1Ledger = ledgerRepo.upsertTaskState({
      sessionId: 's1',
      objective: 'Ship B6-W2',
      steps: [],
      decisions: ['Keep SQL in owning plugins'],
      touchedFiles: [],
      verifications: [],
      blockers: [],
      pinnedFacts: [],
      rollingSummary: '',
      summarizedUpToSeq: 3,
      version: 2,
      ledgerFilePath: null,
      updatedAt: Date.now(),
    });
    expect(s1Ledger.version).toBe(2);
    expect(ledgerRepo.getTaskState('s1')?.objective).toBe('Ship B6-W2');

    // 3. HandoffRepository: pending -> uncertain on restart recovery
    const handoffRepo = new HandoffRepository(sql);
    handoffRepo.ensureMigrated();
    handoffRepo.createHandoffRecord({
      handoffId: 'ho_1',
      sessionId: 's1',
      turnId: 't1',
      fromInstanceId: 'codex',
      toInstanceId: 'claude',
      mode: 'full_session_summary',
      deliveryChannel: 'inline',
      deliveryStatus: 'pending',
      coveredUpToSeq: 5,
      estimatedChars: 200,
      redactedCount: 0,
      forceFreshReason: null,
      snapshot: { snapshotId: 'snap_1' },
      createdAt: Date.now(),
      confirmedAt: null,
    });
    expect(handoffRepo.recoverPendingHandoffs()).toBe(1);
    expect(handoffRepo.getLatestHandoffRecord('s1', 'claude')?.deliveryStatus).toBe('uncertain');

    // 4. CheckpointRepository
    const ckptRepo = new CheckpointRepository(sql);
    ckptRepo.ensureMigrated();
    ckptRepo.createCheckpointRecord({
      checkpointId: 'ckpt_1',
      sessionId: 's1',
      turnSeq: 1,
      phase: 'before_turn',
      gitRef: 'refs/harnessmate/checkpoints/s1/ckpt_1',
      treeSha: 'abc123',
      baseHeadSha: 'def456',
      filesChanged: 2,
      insertions: 10,
      deletions: 3,
      skippedLargeFiles: [],
      createdAt: Date.now(),
    });
    expect(ckptRepo.listCheckpointRecords('s1')).toHaveLength(1);
    expect(ckptRepo.deleteCheckpointRecords('s1', ['ckpt_1'])).toBe(1);

    // 5. OrchestratorRepository: startup recovery preserves worktreePath & branchName
    const orchRepo = new OrchestratorRepository(sql);
    orchRepo.ensureMigrated();
    orchRepo.createSubagentRun({
      subagentId: 'sub_1',
      cohortId: 'coh_1',
      parentSessionId: 's1',
      childSessionId: 's1_child',
      targetInstanceId: 'codex',
      roleTitle: 'Reviewer',
      prompt: 'Review diff',
      isolation: 'worktree_write',
      worktreePath: path.join(dir, 'wt-1'),
      branchName: 'hm/sub/sub_1',
      baseBranch: 'main',
      effectiveApprovalPolicy: 'manual',
      requestedApprovalPolicy: 'manual',
      depth: 1,
      timeoutMs: 60_000,
      failFast: false,
      status: 'running',
      diffStat: null,
      summary: null,
      error: null,
      mergedAt: null,
      mergedIntoBranch: null,
      worktreeCleaned: false,
      createdAt: Date.now(),
      finishedAt: null,
    });
    expect(orchRepo.hasRunningSubagents('s1')).toBe(true);
    const settled = orchRepo.settleActiveSubagentRuns();
    expect(settled).toHaveLength(1);
    expect(settled[0]?.status).toBe('stopped');
    expect(settled[0]?.worktreePath).toBe(path.join(dir, 'wt-1'));
    expect(settled[0]?.branchName).toBe('hm/sub/sub_1');
    expect(orchRepo.hasRunningSubagents('s1')).toBe(false);

    // 6. AGY native schema status owned by harness-agy-default/persistence.ts
    kernelDb.runMigration(agyNativeMigration);
    const agyStatus = getNativeRuntimeSchemaStatus(kernelDb);
    expect(agyStatus.compatible).toBe(true);
    expect(agyStatus.storedVersion).toBeGreaterThanOrEqual(1);
  });

  it('preserves schema-v1 automatic runs and stores manual parent continuation durably', () => {
    const dir = makeTempDir('manual-parent-continuation-');
    const file = path.join(dir, 'cohorts.db');
    const kernelDb = new KernelDatabase(file);
    try {
      const sql = kernelDb.createScopedSqlResource(() => {});
      sql.runMigration({ component: ORCHESTRATOR_SCHEMA_COMPONENT, targetVersion: 1, up: initializeOrchestratorSchema });
      sql.runImmediate(tx => tx.run(
        "INSERT INTO subagent_runs (subagent_id, cohort_id, parent_session_id, child_session_id, target_instance_id, role_title, isolation, effective_approval_policy, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        ['legacy', 'existing', 'parent-1', 'child-1', 'codex', 'Legacy job', 'worktree_write', 'manual', 'running', 123],
      ));
      const repo = new OrchestratorRepository(sql);
      repo.ensureMigrated();
      const old = repo.getSubagentRun('legacy')!;
      expect(old).toMatchObject({ status: 'running', parentSessionId: 'parent-1' });
      expect(old.parentContinuation).toBeUndefined();
      const manual = repo.createSubagentRun({
        ...old, subagentId: 'manual', cohortId: 'opt-in', childSessionId: 'child-2', parentContinuation: 'manual',
      });
      expect(manual.parentContinuation).toBe('manual');
      expect(() => repo.createSubagentRun({ ...old, subagentId: 'wrong-mode', cohortId: 'opt-in', childSessionId: 'child-3' })).toThrow('继续方式不一致');
      expect(repo.getSubagentRun('wrong-mode')).toBeNull();
      // An equal cohort label is independent under another parent.
      repo.createSubagentRun({ ...old, subagentId: 'independent', parentSessionId: 'parent-2', cohortId: 'opt-in', childSessionId: 'child-4' });
    } finally {
      kernelDb.close();
    }
    const reopened = new KernelDatabase(file);
    try {
      const repo = new OrchestratorRepository(reopened.createScopedSqlResource(() => {}));
      repo.ensureMigrated();
      expect(repo.getSubagentRun('legacy')?.status).toBe('running');
      expect(repo.getSubagentRun('legacy')?.parentContinuation).toBeUndefined();
      expect(repo.getSubagentRun('manual')?.parentContinuation).toBe('manual');
      expect(repo.getSubagentRun('independent')?.parentContinuation).toBeUndefined();
    } finally {
      reopened.close();
    }
  });

  it('supports FTS projection catch-up after pause and streamIdentity reset on data-source switch', async () => {
    const dir = makeTempDir('search-');
    const kernelDb = new KernelDatabase(path.join(dir, 'fts.db'));
    cleanupFns.push(() => kernelDb.close());
    const sql = kernelDb.createScopedSqlResource(() => {});

    // Direct SearchFtsRepository + XSS-safe escaping
    const ftsRepo = new SearchFtsRepository(sql);
    ftsRepo.ensureMigrated();
    expect(escapeFts5Query('-NEAR "oauth*"')).toContain('"NEAR"');
    expect(escapeHtml('<script>alert(1)</script>')).toBe('&lt;script&gt;alert(1)&lt;/script&gt;');
    ftsRepo.indexSearchItem({
      sessionId: 's_fts',
      itemId: 'item_1',
      turnId: 't1',
      driverId: 'codex',
      title: 'OAuth Debug',
      body: 'Fixed <token> refresh race condition',
    });
    const directHits = ftsRepo.searchSessionFtsV2({ q: 'refresh' });
    expect(directHits.hits).toHaveLength(1);
    expect(directHits.hits[0]?.snippetHtmlSafe).toContain('<mark>refresh</mark>');
    expect(directHits.hits[0]?.snippetHtmlSafe).not.toContain('<token>');

    // Snapshot + change-stream projection with pause/catch-up + source switch (streamIdentity)
    const sourceA = new FixtureSessionSearchReadModel();
    sourceA.commitSession({
      id: 'sess_a',
      title: 'Alpha Source Session',
      workspaceId: 'ws_a',
      driverId: 'codex',
      harnessId: 'codex',
    });
    sourceA.commitItem({
      sessionId: 'sess_a',
      sessionTitle: 'Alpha Source Session',
      workspaceId: 'ws_a',
      turnId: 't1',
      turnSeq: 1,
      itemId: 'a_item_1',
      blockType: 'assistant_text',
      driverId: 'codex',
      textBody: 'Initial alpha indexed content',
      createdAt: 1000,
      updatedAt: 1000,
    });

    const sourceB = new FixtureSessionSearchReadModel();
    sourceB.commitSession({
      id: 'sess_b',
      title: 'Beta JSON Source Session',
      workspaceId: 'ws_b',
      driverId: 'claude',
      harnessId: 'claude',
    });
    sourceB.commitItem({
      sessionId: 'sess_b',
      sessionTitle: 'Beta JSON Source Session',
      workspaceId: 'ws_b',
      turnId: 't1',
      turnSeq: 1,
      itemId: 'b_item_1',
      blockType: 'assistant_text',
      driverId: 'claude',
      textBody: 'External JSON provider beta content',
      createdAt: 2000,
      updatedAt: 2000,
    });

    let activeSource: 'A' | 'B' = 'A';
    const switchableReadModel = {
      getStreamIdentity: () => (activeSource === 'A' ? 'provider-a::sqlite-main' : 'provider-b::json-file'),
      readSearchSnapshot: (opts?: Parameters<FixtureSessionSearchReadModel['readSearchSnapshot']>[0]) =>
        activeSource === 'A' ? sourceA.readSearchSnapshot(opts) : sourceB.readSearchSnapshot(opts),
      readCommittedChanges: (opts: Parameters<FixtureSessionSearchReadModel['readCommittedChanges']>[0]) =>
        activeSource === 'A' ? sourceA.readCommittedChanges(opts) : sourceB.readCommittedChanges(opts),
    };

    const engine = new SessionSearchEngineInstance({
      instanceId: 'search-w2',
      dbPath: path.join(dir, 'search-proj.db'),
      readModel: switchableReadModel,
    });
    cleanupFns.push(() => engine.dispose());
    await engine.start();
    await engine.reindex({ mode: 'full' });
    expect(engine.query({ q: 'alpha' }).hits).toHaveLength(1);

    // Pause engine (simulating disabled period), write new item, resume & catch up
    engine.pause();
    sourceA.commitItem({
      sessionId: 'sess_a',
      sessionTitle: 'Alpha Source Session',
      workspaceId: 'ws_a',
      turnId: 't2',
      turnSeq: 2,
      itemId: 'a_item_2',
      blockType: 'assistant_text',
      driverId: 'codex',
      textBody: 'Missed while disabled catchup-token',
      createdAt: 1500,
      updatedAt: 1500,
    });
    await engine.resume();
    await engine.syncIncremental();
    expect(engine.query({ q: 'catchup-token' }).hits).toHaveLength(1);

    // Switch data source -> streamIdentity mismatch must reset cursor and rebuild from Source B!
    activeSource = 'B';
    await engine.syncIncremental();
    expect(engine.query({ q: 'alpha' }).hits).toHaveLength(0);
    expect(engine.query({ q: 'beta' }).hits).toHaveLength(1);

    // Also verify SessionDataClientSearchReadModel instantiates cleanly with SessionDataClient
    const dummyClient = new SessionDataClient({
      host: { subscribeServiceChannel: () => () => {} },
    } as unknown as PluginManager);
    const clientReadModel = new SessionDataClientSearchReadModel(dummyClient);
    expect(clientReadModel.getStreamIdentity()).toBeNull();
  });

  it('SessionDataRepository does not touch session_task_state or session_search_fts by default', () => {
    const dir = makeTempDir('data-isolation-');
    const kernelDb = new KernelDatabase(path.join(dir, 'data-only.db'));
    cleanupFns.push(() => kernelDb.close());
    const repo = new SessionDataRepository(kernelDb.createScopedSqlResource(() => {}));
    repo.ensureMigrated();
    repo.createWorkspace({
      id: 'ws_1',
      name: 'WS1',
      rootPath: dir,
      isGitRepo: false,
      gitBranch: null,
      createdAt: 1,
    });
    repo.createSession({
      id: 'sess_1',
      workspaceId: 'ws_1',
      harnessId: 'codex',
      harnessKind: 'codex',
      nativeSessionId: null,
      cwd: dir,
      worktreeBranch: null,
      title: 'Isolated Session',
      status: 'idle',
      model: null,
      reasoningEffort: null,
      permissionMode: 'manual',
      lastSeq: 0,
      createdAt: 1,
      updatedAt: 1,
    });
    expect(kernelDb.tableExists('session_task_state')).toBe(false);
    expect(kernelDb.tableExists('session_search_fts')).toBe(false);
    expect(repo.deleteSession('sess_1')).toBe(true);
  });
});

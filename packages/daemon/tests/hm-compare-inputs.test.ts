import fs from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  PEER_CONTRACTS,
  type SessionDataServiceV1,
  type SessionRecordDto,
} from '@harnessmate/plugin-api';
import {
  TaskLedgerCompareInputsResultSchema,
  type CommandEvidenceV1,
  type CommandWorkspaceSnapshot,
  type Session,
  type SessionTaskState,
  type TaskVerification,
} from '@harnessmate/protocol';
import { captureWorkspaceSnapshot } from '../../hm-cli/src/snapshot.mjs';
import { KernelDatabase } from '../src/db/kernel-db.js';
import { apply as applyTaskLedgerPlugin } from '../src/plugins/bundled-entries/core.task-ledger.js';
import {
  createTaskLedgerInputComparer,
  type WorkspaceSnapshotReader,
} from '../src/plugins/task-ledger/compare-inputs.js';
import { TaskLedgerRepository } from '../src/plugins/task-ledger/persistence.js';
import { LEDGER } from '../src/plugin-host/builtin/session-assistance.js';
import type { HostPluginContext } from '../src/plugin-host/runtime/lifecycle.js';

const TMP_ROOT = 'D:\\HarnessMate\\tmp\\hm-agent\\hm-compare-inputs-tests';
const createdDirs: string[] = [];
const openedDbs: KernelDatabase[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  await fs.mkdir(TMP_ROOT, { recursive: true });
  const dir = await fs.mkdtemp(path.join(TMP_ROOT, `${prefix}-`));
  createdDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (openedDbs.length > 0) {
    openedDbs.pop()?.close();
  }
  while (createdDirs.length > 0) {
    const dir = createdDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

function makeSession(overrides: Partial<Session> = {}): Session {
  return {
    id: 'sess-cmp-1',
    workspaceId: 'ws-cmp-1',
    harnessId: 'hm',
    harnessKind: 'hm',
    nativeSessionId: null,
    participatingHarnesses: ['hm'],
    contextSyncMode: 'auto',
    cwd: 'D:\\HarnessMate\\tmp\\hm-agent\\nonexistent',
    title: 'Compare Inputs Test',
    status: 'idle',
    model: 'demo-model',
    reasoningEffort: null,
    permissionMode: 'manual',
    lastSeq: 5,
    usage: null,
    pendingApprovalCount: 0,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_010_000,
    ...overrides,
  };
}

function makeSessionDto(session: Session): SessionRecordDto {
  return {
    id: session.id,
    workspaceId: session.workspaceId,
    harnessId: session.harnessId,
    harnessKind: session.harnessKind,
    nativeSessionId: session.nativeSessionId,
    participatingHarnesses: session.participatingHarnesses,
    contextSyncMode: session.contextSyncMode,
    cwd: session.cwd,
    worktreeBranch: session.worktreeBranch ?? null,
    title: session.title,
    status: session.status,
    model: session.model,
    actualModel: session.actualModel ?? null,
    modelReroutedReason: session.modelReroutedReason ?? null,
    reasoningEffort: session.reasoningEffort,
    permissionMode: session.permissionMode,
    lastSeq: session.lastSeq,
    usage: session.usage,
    pendingApprovalCount: session.pendingApprovalCount,
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
  };
}

function makeTaskState(
  sessionId: string,
  verifications: TaskVerification[],
  overrides: Partial<SessionTaskState> = {},
): SessionTaskState {
  return {
    sessionId,
    objective: 'Verify on-demand workspace input comparison',
    steps: [],
    decisions: [],
    touchedFiles: [],
    verifications,
    blockers: [],
    pinnedFacts: [],
    rollingSummary: '',
    summarizedUpToSeq: 0,
    version: 1,
    ledgerFilePath: null,
    updatedAt: 1_700_000_020_000,
    ...overrides,
  };
}

function makeCompleteEvidence(
  before: CommandWorkspaceSnapshot,
  after: CommandWorkspaceSnapshot = before,
  overrides: Partial<CommandEvidenceV1> = {},
): CommandEvidenceV1 {
  return {
    version: 1,
    outcome: 'exited',
    exitCode: 0,
    before,
    after,
    ...overrides,
  } as CommandEvidenceV1;
}

describe('task-ledger on-demand compareInputs', () => {
  it('detects match, same-length external edit, revert, file add/delete, and ignores sensitive files in a real isolated workspace', async () => {
    const workspaceDir = await makeTempDir('real-ws');
    const srcDir = path.join(workspaceDir, 'src');
    await fs.mkdir(srcDir, { recursive: true });
    const appFile = path.join(srcDir, 'app.ts');
    const originalText = "export const token = 'aaaa';\n";
    const sameLengthEditedText = "export const token = 'bbbb';\n";
    expect(Buffer.byteLength(originalText)).toBe(Buffer.byteLength(sameLengthEditedText));
    await fs.writeFile(appFile, originalText, 'utf8');

    const snap = await captureWorkspaceSnapshot(workspaceDir);
    expect(snap.status).toBe('complete');
    if (snap.status !== 'complete') throw new Error('expected complete snapshot');

    const session = makeSession({ cwd: workspaceDir });
    const initialState = makeTaskState(
      session.id,
      [
        {
          command: 'vitest run',
          status: 'unknown',
          summary: '命令退出码 0，未核实测试断言',
          harnessId: 'hm',
          timestamp: 1_700_000_100_000,
          commandEvidence: makeCompleteEvidence(snap, snap),
          freshness: 'unchanged',
        },
      ],
      { version: 4 },
    );
    const beforeCopy = structuredClone(initialState);

    const comparer = createTaskLedgerInputComparer({
      requireSession: async () => session,
      readExistingLedger: () => initialState,
      now: () => 1_700_000_500_000,
    });

    // 1. Clean match
    const matchRes = await comparer.compareInputs(session.id);
    expect(TaskLedgerCompareInputsResultSchema.safeParse(matchRes).success).toBe(true);
    expect(matchRes).toEqual({
      sessionId: session.id,
      ledgerVersion: 4,
      checkedAt: 1_700_000_500_000,
      workspaceStatus: 'complete',
      results: [{ index: 0, status: 'match' }],
    });

    // Must never leak digest, workspace path, or file names
    const serialized = JSON.stringify(matchRes);
    expect(serialized).not.toContain(snap.digest);
    expect(serialized).not.toContain('app.ts');
    expect(serialized).not.toContain(workspaceDir);

    // 2. Same-length external edit
    await fs.writeFile(appFile, sameLengthEditedText, 'utf8');
    const editedRes = await comparer.compareInputs(session.id);
    expect(editedRes.results).toEqual([
      { index: 0, status: 'changed', reason: 'workspace_changed' },
    ]);

    // 3. Historical ledger state must remain completely untouched
    expect(initialState).toEqual(beforeCopy);

    // 4. Reverting back restores match (proving compareInputs did not mutate ledger history)
    await fs.writeFile(appFile, originalText, 'utf8');
    const revertedRes = await comparer.compareInputs(session.id);
    expect(revertedRes.results).toEqual([{ index: 0, status: 'match' }]);

    // 5. Sensitive files (.env) are ignored by default filter and never leaked
    await fs.writeFile(path.join(workspaceDir, '.env'), 'SECRET_KEY=super-secret-value\n', 'utf8');
    const envRes = await comparer.compareInputs(session.id);
    expect(envRes.results).toEqual([{ index: 0, status: 'match' }]);
    expect(JSON.stringify(envRes)).not.toContain('super-secret-value');
    expect(JSON.stringify(envRes)).not.toContain('.env');

    // 6. New source file triggers changed
    const extraFile = path.join(srcDir, 'extra.ts');
    await fs.writeFile(extraFile, 'export const extra = 1;\n', 'utf8');
    const addedRes = await comparer.compareInputs(session.id);
    expect(addedRes.results).toEqual([
      { index: 0, status: 'changed', reason: 'workspace_changed' },
    ]);

    // 7. Deleting original file (after removing extra) also triggers changed
    await fs.unlink(extraFile);
    await fs.unlink(appFile);
    const deletedRes = await comparer.compareInputs(session.id);
    expect(deletedRes.results).toEqual([
      { index: 0, status: 'changed', reason: 'workspace_changed' },
    ]);

    expect(initialState).toEqual(beforeCopy);
  });

  it('never washes back already-changed records, preserves original array indexes, and handles missing/incomplete evidence conservatively', async () => {
    const workspaceDir = await makeTempDir('mixed-rows');
    await fs.writeFile(path.join(workspaceDir, 'index.ts'), 'export const v = 1;\n', 'utf8');
    const snapA = await captureWorkspaceSnapshot(workspaceDir);
    if (snapA.status !== 'complete') throw new Error('expected complete snapshot');
    const otherDigest = 'f'.repeat(64);

    const session = makeSession({ cwd: workspaceDir });
    const verifications: TaskVerification[] = [
      // index 0: legacy row without commandEvidence
      { command: 'npm test', status: 'pass', timestamp: 1_700_000_001_000 },
      // index 1: already marked changed (even though disk matches snapA!) -> MUST stay changed
      {
        command: 'vitest run --1',
        status: 'unknown',
        timestamp: 1_700_000_002_000,
        commandEvidence: makeCompleteEvidence(snapA, snapA),
        freshness: 'changed',
      },
      // index 2: changed during run (before != after, even though after == current) -> MUST stay changed
      {
        command: 'vitest run --2',
        status: 'unknown',
        timestamp: 1_700_000_003_000,
        commandEvidence: makeCompleteEvidence(
          { status: 'complete', digest: otherDigest, fileCount: snapA.fileCount },
          snapA,
        ),
        freshness: 'unchanged',
      },
      // index 3: incomplete after snapshot -> unknown
      {
        command: 'vitest run --3',
        status: 'unknown',
        timestamp: 1_700_000_004_000,
        commandEvidence: makeCompleteEvidence(snapA, {
          status: 'partial',
          fileCount: 1,
          reason: 'max_files_exceeded',
        }),
        freshness: 'unknown',
      },
      // index 4: corrupted commandEvidence -> unknown
      {
        command: 'vitest run --4',
        status: 'pass',
        timestamp: 1_700_000_005_000,
        commandEvidence: { broken: true } as unknown as CommandEvidenceV1,
      },
      // index 5: valid comparable evidence matching current disk -> match
      {
        command: 'vitest run --5',
        status: 'unknown',
        timestamp: 1_700_000_006_000,
        commandEvidence: makeCompleteEvidence(snapA, snapA),
        freshness: 'unchanged',
      },
    ];

    const state = makeTaskState(session.id, verifications, { version: 7 });
    const stateBefore = structuredClone(state);
    const scanSpy = vi.fn<WorkspaceSnapshotReader>((cwd) => captureWorkspaceSnapshot(cwd));

    const comparer = createTaskLedgerInputComparer({
      requireSession: async () => session,
      readExistingLedger: () => state,
      captureSnapshot: scanSpy,
      now: () => 1_700_000_999_000,
    });

    const result = await comparer.compareInputs(session.id);
    expect(scanSpy).toHaveBeenCalledTimes(1);
    expect(result.ledgerVersion).toBe(7);
    expect(result.workspaceStatus).toBe('complete');
    expect(result.results).toEqual([
      { index: 0, status: 'unknown', reason: 'no_evidence' },
      { index: 1, status: 'changed', reason: 'already_marked_changed' },
      { index: 2, status: 'changed', reason: 'changed_during_run' },
      { index: 3, status: 'unknown', reason: 'incomplete_evidence_snapshot' },
      { index: 4, status: 'unknown', reason: 'invalid_evidence' },
      { index: 5, status: 'match' },
    ]);
    expect(state).toEqual(stateBefore);
  });

  it('does not scan disk or create a ledger when ledger is missing or no usable comparable evidence exists', async () => {
    const session = makeSession();
    const scanSpy = vi.fn<WorkspaceSnapshotReader>(async () => ({
      status: 'complete',
      digest: 'a'.repeat(64),
      fileCount: 1,
    }));

    // Case A: no existing ledger
    const comparerNoLedger = createTaskLedgerInputComparer({
      requireSession: async () => session,
      readExistingLedger: () => null,
      captureSnapshot: scanSpy,
      now: () => 1_700_000_111_000,
    });
    const noLedgerRes = await comparerNoLedger.compareInputs(session.id);
    expect(noLedgerRes).toEqual({
      sessionId: session.id,
      ledgerVersion: null,
      checkedAt: 1_700_000_111_000,
      results: [],
    });
    expect(scanSpy).not.toHaveBeenCalled();

    // Case B: ledger exists but only legacy / already-changed / incomplete rows
    const nonComparableState = makeTaskState(
      session.id,
      [
        { command: 'npm test', status: 'pass', timestamp: 1_700_000_001_000 },
        {
          command: 'vitest run',
          status: 'unknown',
          timestamp: 1_700_000_002_000,
          commandEvidence: makeCompleteEvidence(
            { status: 'complete', digest: 'a'.repeat(64), fileCount: 3 },
            { status: 'complete', digest: 'a'.repeat(64), fileCount: 3 },
          ),
          freshness: 'changed',
        },
        {
          command: 'tsc --noEmit',
          status: 'unknown',
          timestamp: 1_700_000_003_000,
          commandEvidence: makeCompleteEvidence(
            { status: 'unavailable', fileCount: 0, reason: 'cancelled' },
            { status: 'complete', digest: 'a'.repeat(64), fileCount: 3 },
          ),
          freshness: 'unknown',
        },
      ],
      { version: 2 },
    );

    const comparerNonComparable = createTaskLedgerInputComparer({
      requireSession: async () => session,
      readExistingLedger: () => nonComparableState,
      captureSnapshot: scanSpy,
      now: () => 1_700_000_222_000,
    });
    const nonComparableRes = await comparerNonComparable.compareInputs(session.id);
    expect(scanSpy).not.toHaveBeenCalled();
    expect(nonComparableRes.workspaceStatus).toBeUndefined();
    expect(nonComparableRes.results).toEqual([
      { index: 0, status: 'unknown', reason: 'no_evidence' },
      { index: 1, status: 'changed', reason: 'already_marked_changed' },
      { index: 2, status: 'unknown', reason: 'incomplete_evidence_snapshot' },
    ]);
  });

  it('degrades conservatively when current workspace scan is partial, unavailable, or throws', async () => {
    const snapComplete: CommandWorkspaceSnapshot = {
      status: 'complete',
      digest: 'a'.repeat(64),
      fileCount: 5,
    };
    const session = makeSession();
    const state = makeTaskState(
      session.id,
      [
        {
          command: 'vitest run',
          status: 'unknown',
          timestamp: 1_700_000_001_000,
          commandEvidence: makeCompleteEvidence(snapComplete, snapComplete),
          freshness: 'unchanged',
        },
        {
          command: 'tsc --noEmit',
          status: 'unknown',
          timestamp: 1_700_000_002_000,
          commandEvidence: makeCompleteEvidence(snapComplete, snapComplete),
          freshness: 'changed',
        },
      ],
      { version: 3 },
    );

    // Partial: time budget exceeded
    const partialComparer = createTaskLedgerInputComparer({
      requireSession: async () => session,
      readExistingLedger: () => state,
      captureSnapshot: async () => ({
        status: 'partial',
        fileCount: 2,
        reason: 'time_budget_exceeded',
      }),
    });
    const partialRes = await partialComparer.compareInputs(session.id);
    expect(partialRes.workspaceStatus).toBe('partial');
    expect(partialRes.results).toEqual([
      { index: 0, status: 'unknown', reason: 'time_budget_exceeded' },
      { index: 1, status: 'changed', reason: 'already_marked_changed' },
    ]);

    // Unavailable: missing/deleted directory on real filesystem
    const missingDirComparer = createTaskLedgerInputComparer({
      requireSession: async () =>
        makeSession({ cwd: 'D:\\HarnessMate\\tmp\\hm-agent\\definitely-does-not-exist-99999' }),
      readExistingLedger: () => state,
    });
    const missingRes = await missingDirComparer.compareInputs(session.id);
    expect(missingRes.workspaceStatus).toBe('unavailable');
    expect(missingRes.results).toEqual([
      { index: 0, status: 'unknown', reason: 'workspace_unavailable' },
      { index: 1, status: 'changed', reason: 'already_marked_changed' },
    ]);

    // Unexpected throw from scanner: caught and conservatively presented
    const throwingComparer = createTaskLedgerInputComparer({
      requireSession: async () => session,
      readExistingLedger: () => state,
      captureSnapshot: async () => {
        throw new Error('EACCES C:\\secret\\path');
      },
    });
    const throwRes = await throwingComparer.compareInputs(session.id);
    expect(throwRes.workspaceStatus).toBe('unavailable');
    expect(throwRes.results[0]).toEqual({
      index: 0,
      status: 'unknown',
      reason: 'workspace_unavailable',
    });
    expect(JSON.stringify(throwRes)).not.toContain('secret');
  });

  it('coalesces concurrent requests for the same session and discards stale results when ledger version changes mid-scan', async () => {
    const snapA: CommandWorkspaceSnapshot = {
      status: 'complete',
      digest: 'c'.repeat(64),
      fileCount: 4,
    };
    const session = makeSession();
    let currentState = makeTaskState(
      session.id,
      [
        {
          command: 'vitest run',
          status: 'unknown',
          timestamp: 1_700_000_001_000,
          commandEvidence: makeCompleteEvidence(snapA, snapA),
          freshness: 'unchanged',
        },
      ],
      { version: 2 },
    );

    let releaseScan!: () => void;
    let scanGate = new Promise<void>((resolve) => {
      releaseScan = resolve;
    });
    const scanSpy = vi.fn<WorkspaceSnapshotReader>(async () => {
      await scanGate;
      return { status: 'complete', digest: snapA.digest, fileCount: snapA.fileCount };
    });

    const comparer = createTaskLedgerInputComparer({
      requireSession: async () => session,
      readExistingLedger: () => currentState,
      captureSnapshot: scanSpy,
    });

    // 1. Coalesce 3 concurrent requests into 1 disk scan
    const p1 = comparer.compareInputs(session.id);
    const p2 = comparer.compareInputs(session.id);
    const p3 = comparer.compareInputs(session.id);
    releaseScan();
    const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
    expect(scanSpy).toHaveBeenCalledTimes(1);
    expect(r1.results).toEqual([{ index: 0, status: 'match' }]);
    expect(r2).toEqual(r1);
    expect(r3).toEqual(r1);

    // 2. Subsequent explicit call starts a fresh scan; bump ledger version while scanning -> stale discard
    scanGate = new Promise<void>((resolve) => {
      releaseScan = resolve;
    });
    const stalePromise = comparer.compareInputs(session.id);
    // Allow requireSession microtask to enter scan
    await Promise.resolve();
    await Promise.resolve();
    currentState = { ...currentState, version: 3, updatedAt: currentState.updatedAt + 1000 };
    releaseScan();

    const staleRes = await stalePromise;
    expect(scanSpy).toHaveBeenCalledTimes(2);
    expect(staleRes.stale).toBe(true);
    expect(staleRes.ledgerVersion).toBe(3);
    expect(staleRes.results).toEqual([]);
  });

  it('wires session.ledger.v1.compareInputs in core.task-ledger with requireSession/owns, read-only SQLite, and ignores client args', async () => {
    const tempDir = await makeTempDir('peer-wiring');
    const workspaceDir = path.join(tempDir, 'workspace');
    const otherDir = path.join(tempDir, 'attacker-cwd');
    await fs.mkdir(workspaceDir, { recursive: true });
    await fs.mkdir(otherDir, { recursive: true });
    await fs.writeFile(path.join(workspaceDir, 'main.ts'), 'export const ok = true;\n', 'utf8');
    await fs.writeFile(path.join(otherDir, 'evil.ts'), 'export const evil = true;\n', 'utf8');

    const snap = await captureWorkspaceSnapshot(workspaceDir);
    if (snap.status !== 'complete') throw new Error('expected complete snapshot');

    const kernelDb = new KernelDatabase(path.join(tempDir, 'kernel.db'));
    openedDbs.push(kernelDb);
    const scopedDb = kernelDb.createScopedSqlResource(() => {});

    const ownedSession = makeSession({ id: 'sess-owned', cwd: workspaceDir });
    const foreignSession = makeSession({ id: 'sess-foreign', cwd: workspaceDir });
    const sessionsById = new Map<string, SessionRecordDto>([
      [ownedSession.id, makeSessionDto(ownedSession)],
      [foreignSession.id, makeSessionDto(foreignSession)],
    ]);

    const sessionDataService: Partial<SessionDataServiceV1> = {
      getSession: async ({ sessionId }) => ({
        ok: true,
        value: { session: sessionsById.get(sessionId) ?? null },
      }),
    };

    const providedServices = new Map<string, unknown>();
    const pluginManager = {
      hasLoadedRegistry: () => true,
      isInstanceKnownDisabled: () => false,
      resolveServiceSelection: (contract: string, opts?: { sessionId?: string }) => {
        if (contract === PEER_CONTRACTS.sessionData) {
          return {
            status: 'ready',
            source: 'session',
            instanceId: 'hm.plugin.session-data-default',
          };
        }
        if (contract === LEDGER) {
          if (opts?.sessionId === ownedSession.id) {
            return { status: 'ready', source: 'session', instanceId: 'ledger' };
          }
          return { status: 'ready', source: 'session', instanceId: 'other-ledger-plugin' };
        }
        return { status: 'unconfigured' };
      },
      listActiveServiceInstances: (contract: string) =>
        contract === PEER_CONTRACTS.sessionData
          ? [{ instanceId: 'hm.plugin.session-data-default', service: sessionDataService }]
          : [],
      getService: (contract: string) =>
        contract === PEER_CONTRACTS.sessionData ? sessionDataService : undefined,
      host: {
        getServiceByInstance: (_instanceId: string, contract: string) =>
          contract === PEER_CONTRACTS.sessionData ? sessionDataService : undefined,
        listServiceProviders: (contract: string) =>
          contract === PEER_CONTRACTS.sessionData
            ? [{ instanceId: 'hm.plugin.session-data-default', service: sessionDataService }]
            : [],
        subscribeServiceChannel: () => () => {},
      },
    };

    const ctx = {
      instanceId: 'ledger',
      db: scopedDb,
      kernel: {
        kernelDb,
        registry: {},
        pluginManager,
        eventBus: { publishEvent: vi.fn() },
        report: vi.fn(),
      },
      provide: (name: string, value: unknown) => {
        providedServices.set(name, value);
      },
      effect: () => () => {},
    } as unknown as HostPluginContext;

    applyTaskLedgerPlugin(ctx);

    const ledgerPeer = providedServices.get(LEDGER) as {
      compareInputs: (...args: unknown[]) => Promise<unknown>;
    };
    expect(typeof ledgerPeer?.compareInputs).toBe('function');

    // 1. Non-owned session is rejected by requireSession/owns
    await expect(ledgerPeer.compareInputs(foreignSession.id)).rejects.toThrow(
      /Session ledger is unavailable/,
    );
    await expect(ledgerPeer.compareInputs('sess-missing')).rejects.toThrow(
      /Session ledger is unavailable/,
    );

    // 2. Owned session with NO ledger yet: returns ledgerVersion=null, does NOT create DB row or .harnessmate dir
    const repo = new TaskLedgerRepository(scopedDb);
    expect(repo.getTaskState(ownedSession.id)).toBeNull();
    const emptyRes = (await ledgerPeer.compareInputs(ownedSession.id)) as {
      ledgerVersion: number | null;
      results: unknown[];
    };
    expect(emptyRes.ledgerVersion).toBeNull();
    expect(emptyRes.results).toEqual([]);
    expect(repo.getTaskState(ownedSession.id)).toBeNull();
    await expect(fs.access(path.join(workspaceDir, '.harnessmate'))).rejects.toThrow();

    // 3. Seed an existing ledger row; verify extra client args (cwd/snapshot) are ignored
    const seeded = makeTaskState(
      ownedSession.id,
      [
        {
          command: 'vitest run',
          status: 'unknown',
          timestamp: 1_700_000_010_000,
          commandEvidence: makeCompleteEvidence(snap, snap),
          freshness: 'unchanged',
        },
      ],
      { version: 5 },
    );
    repo.upsertTaskState(seeded);

    const compareWithSpoofedArgs = (await ledgerPeer.compareInputs(ownedSession.id, {
      cwd: otherDir,
      snapshot: { status: 'complete', digest: '0'.repeat(64), fileCount: 999 },
    })) as {
      sessionId: string;
      ledgerVersion: number;
      workspaceStatus: string;
      results: Array<{ index: number; status: string }>;
    };
    expect(compareWithSpoofedArgs.sessionId).toBe(ownedSession.id);
    expect(compareWithSpoofedArgs.ledgerVersion).toBe(5);
    expect(compareWithSpoofedArgs.workspaceStatus).toBe('complete');
    expect(compareWithSpoofedArgs.results).toEqual([{ index: 0, status: 'match' }]);

    // 4. Verify database row was not modified or bumped in version
    const storedAfter = repo.getTaskState(ownedSession.id);
    expect(storedAfter).toEqual(seeded);
  });
});

import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  PEER_CONTRACTS,
  PluginApiError,
  SESSION_DATA_CONTRACT,
  compareSessionDataCursors,
  isSameSessionDataStream,
  type SessionDataServiceV1,
} from '@harnessmate/plugin-api';
import { KernelDatabase, KERNEL_TABLES } from '../src/db/kernel-db.js';
import { SessionDataRepository } from '../src/plugins/session-data-default/repository.js';
import {
  createDefaultSessionDataPlugin,
  SESSION_DATA_DEFAULT_PLUGIN_ID,
} from '../src/plugins/session-data-default/index.js';
import { SessionChangeFeedService } from '../src/core/session-change-feed.js';
import { HistoryImportAdapter } from '../src/core/history-import-adapter.js';
import { SessionDataClient } from '../src/core/session-data-client.js';
import { recordResourceOwner, removeResourceOwner } from '../src/core/session-peer-router.js';
import { PluginPermissionService } from '../src/plugin-host/permissions/permissions.js';
import { PluginHost } from '../src/plugin-host/runtime/lifecycle.js';
import { PluginManager } from '../src/plugins/plugin-manager.js';
import { HarnessRegistry } from '../src/harnesses/registry.js';
import { apply as applyJsonDataPlugin } from '../../../plugins/examples/hm.plugin.session-data-json/index.mjs';

const TMP_ROOT = 'D:/HarnessMate/b6-tmp/w1/tests';
const createdDirs: string[] = [];
const openKernels: KernelDatabase[] = [];

function makeTempDir(prefix: string): string {
  fs.mkdirSync(TMP_ROOT, { recursive: true });
  const dir = fs.mkdtempSync(path.join(TMP_ROOT, prefix));
  createdDirs.push(dir);
  return dir;
}

function openKernel(dbPath: string): KernelDatabase {
  const kdb = new KernelDatabase(dbPath);
  openKernels.push(kdb);
  return kdb;
}

afterEach(() => {
  while (openKernels.length > 0) {
    try {
      openKernels.pop()!.close();
    } catch {
      // ignore
    }
  }
  while (createdDirs.length > 0) {
    const dir = createdDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore transient Windows handle lock
    }
  }
});

describe('B6-W1 Kernel Storage Boundary & Generic Commit Hook', () => {
  it('initializes only 6 kernel tables and supports permissions, KV, bindings, and resource_owners without HarnessMateStore', () => {
    const dir = makeTempDir('kernel-only-');
    const kernelDb = openKernel(path.join(dir, 'kernel.db'));

    expect(kernelDb.listTables().sort()).toEqual([...KERNEL_TABLES].sort());
    expect('onSessionChangeCommitted' in kernelDb).toBe(false);
    expect('markPendingCommitSeq' in kernelDb).toBe(false);

    // Kernel KV
    kernelDb.setPluginStorageValue('global', 'ext.plugin', 'k1', { hello: 'world' });
    expect(kernelDb.getPluginStorageValue('global', 'ext.plugin', 'k1')).toEqual({ hello: 'world' });
    expect(kernelDb.listPluginStorageKeys('global', 'ext.plugin')).toEqual(['k1']);

    // Resource owners via narrow KernelResourceOwnerStore
    recordResourceOwner(kernelDb, 'workspace', 'ws_ext_1', 'hm.plugin.session-data-json', 'ws_ext_1');
    expect(kernelDb.getResourceOwner('workspace', 'ws_ext_1', PEER_CONTRACTS.sessionData)?.instanceId).toBe(
      'hm.plugin.session-data-json',
    );

    // Permissions directly against KernelDatabase (no HarnessMateStore)
    const permService = new PluginPermissionService(kernelDb);
    const fakePlugin = {
      id: 'ext.sample',
      name: 'Sample',
      version: '1.0.0',
      description: 'Sample',
      author: 'Test',
      category: 'workflow' as const,
      enabled: true,
      builtin: false,
      packageDigest: 'sha256:abc',
      apiVersion: 4 as const,
      permissions: ['session:read'],
      contributes: {},
    };
    const updated = permService.setPermission(fakePlugin, {
      workspaceId: 'ws_ext_1',
      digest: 'sha256:abc',
      capability: 'session:read',
      granted: true,
    });
    expect(updated.find((p) => p.capability === 'session:read')?.granted).toBe(true);
    expect(permService.isGranted(fakePlugin, 'session:read', 'ws_ext_1')).toBe(true);

    removeResourceOwner(kernelDb, 'workspace', 'ws_ext_1');
    expect(kernelDb.getResourceOwner('workspace', 'ws_ext_1', PEER_CONTRACTS.sessionData)).toBeNull();
  });

  it('enforces outermost-only commit notifications, rollback silence, listener error isolation, and stale-generation revocation', () => {
    const dir = makeTempDir('commit-hook-');
    const kernelDb = openKernel(path.join(dir, 'commit.db'));

    let gen1Active = true;
    const gen1Disposers: Array<() => void> = [];
    const dbGen1 = kernelDb.createScopedSqlResource(
      () => {
        if (!gen1Active) throw new PluginApiError('E_STALE_RUN', 'gen1 stopped');
      },
      (activate) => {
        const d = activate();
        gen1Disposers.push(d);
        return d;
      },
    );

    const repo1 = new SessionDataRepository(dbGen1);
    repo1.ensureMigrated();

    const observedSeqs: number[] = [];
    let throwingListenerCalls = 0;
    repo1.onSessionChangeCommitted(() => {
      throwingListenerCalls += 1;
      throw new Error('simulated subscriber failure');
    });
    repo1.onSessionChangeCommitted((seq) => {
      observedSeqs.push(seq);
    });

    const now = Date.now();
    repo1.createWorkspace({
      id: 'ws_tx',
      name: 'TX Workspace',
      rootPath: path.join(dir, 'ws'),
      isGitRepo: false,
      gitBranch: null,
      createdAt: now,
    }, SESSION_DATA_DEFAULT_PLUGIN_ID);

    // 1. Nested transaction: inner writes must NOT notify until outermost commits
    let notifiedInsideOuter = false;
    repo1.runImmediate(() => {
      repo1.createSession({
        id: 'sess_nested',
        workspaceId: 'ws_tx',
        harnessId: 'codex',
        harnessKind: 'codex',
        nativeSessionId: null,
        cwd: path.join(dir, 'ws'),
        title: 'Nested Session',
        status: 'idle',
        model: 'gpt-5',
        reasoningEffort: 'medium',
        permissionMode: 'manual',
        lastSeq: 0,
        usage: null,
        pendingApprovalCount: 0,
        createdAt: now,
        updatedAt: now,
      }, { ownerInstanceId: SESSION_DATA_DEFAULT_PLUGIN_ID });

      repo1.upsertTurnItem({
        itemId: 'item_nested_1',
        schemaVersion: 2,
        sessionId: 'sess_nested',
        turnId: 'turn_1',
        seq: 1,
        instanceId: 'codex',
        driverId: 'codex',
        blockType: 'assistant_text',
        status: 'completed',
        title: 'Assistant',
        textBody: 'Hello committed world',
        payload: {},
        outputOmitted: false,
        omittedBytes: 0,
        createdAt: now,
        updatedAt: now,
      });

      if (observedSeqs.length > 0) notifiedInsideOuter = true;
    });

    expect(notifiedInsideOuter).toBe(false);
    expect(observedSeqs).toHaveLength(1);
    expect(throwingListenerCalls).toBe(1);
    // Committed data survived the throwing listener
    expect(repo1.getSession('sess_nested')?.title).toBe('Nested Session');
    expect(repo1.getTurnItem('item_nested_1')?.textBody).toBe('Hello committed world');
    expect(kernelDb.getResourceOwner('session', 'sess_nested', SESSION_DATA_CONTRACT)?.instanceId).toBe(
      SESSION_DATA_DEFAULT_PLUGIN_ID,
    );

    // 2. Failure injection & rollback: zero partial writes and zero notifications
    const seqBeforeRollback = repo1.getLatestSessionChangeSeq();
    expect(() => {
      repo1.runImmediate(() => {
        repo1.createSession({
          id: 'sess_rollback',
          workspaceId: 'ws_tx',
          harnessId: 'codex',
          harnessKind: 'codex',
          nativeSessionId: null,
          cwd: path.join(dir, 'ws'),
          title: 'Will Roll Back',
          status: 'idle',
          model: 'gpt-5',
          reasoningEffort: 'medium',
          permissionMode: 'manual',
          lastSeq: 0,
          usage: null,
          pendingApprovalCount: 0,
          createdAt: now,
          updatedAt: now,
        }, { ownerInstanceId: SESSION_DATA_DEFAULT_PLUGIN_ID });

        repo1.appendEvent('sess_rollback', 'message.user', { text: 'should disappear' }, 'turn_rb');
        repo1.upsertTurnItem({
          itemId: 'item_rb_1',
          schemaVersion: 2,
          sessionId: 'sess_rollback',
          turnId: 'turn_rb',
          seq: 1,
          instanceId: 'codex',
          driverId: 'codex',
          blockType: 'user_message',
          status: 'completed',
          title: 'User',
          textBody: 'should disappear',
          payload: {},
          outputOmitted: false,
          omittedBytes: 0,
          createdAt: now,
          updatedAt: now,
        });
        throw new Error('injected failure before commit');
      });
    }).toThrow('injected failure before commit');

    expect(repo1.getSession('sess_rollback')).toBeNull();
    expect(repo1.getTurnItem('item_rb_1')).toBeNull();
    expect(kernelDb.getResourceOwner('session', 'sess_rollback', SESSION_DATA_CONTRACT)).toBeNull();
    expect(repo1.getLatestSessionChangeSeq()).toBe(seqBeforeRollback);
    expect(observedSeqs).toHaveLength(1); // no premature or rollback notification

    // 3. Stale generation revocation: stop gen1, start gen2
    gen1Active = false;
    for (const d of gen1Disposers) d();

    expect(() => repo1.getSession('sess_nested')).toThrowError(PluginApiError);

    const dbGen2 = kernelDb.createScopedSqlResource(() => {});
    const repo2 = new SessionDataRepository(dbGen2);
    const gen2Seqs: number[] = [];
    repo2.onSessionChangeCommitted((seq) => gen2Seqs.push(seq));

    repo2.updateSession('sess_nested', { title: 'Updated by Gen2' });
    expect(observedSeqs).toHaveLength(1); // gen1 listener NEVER fired
    expect(gen2Seqs).toHaveLength(1); // gen2 listener fired once
  });
});

describe('B6-W1 Default SessionDataPlugin via ctx.db (no getStoreView) & Full Lifecycle', () => {
  it('handles workspace/session creation, commitBatch, idempotency, import dedup, cursors, reload, and crash recovery', async () => {
    const dir = makeTempDir('default-plugin-');
    const kernelDb = openKernel(path.join(dir, 'default.db'));
    const host = new PluginHost();
    host.setKernelResources({ kernelDb });

    const startPlugin = (revision: string) => {
      const def = createDefaultSessionDataPlugin();
      host.reconcile([
        {
          id: SESSION_DATA_DEFAULT_PLUGIN_ID,
          pluginId: SESSION_DATA_DEFAULT_PLUGIN_ID,
          revision,
          enabled: true,
          provides: def.provides,
          apply: def.apply,
        },
      ]);
      return host.getServiceByInstance<SessionDataServiceV1>(
        SESSION_DATA_DEFAULT_PLUGIN_ID,
        SESSION_DATA_CONTRACT,
      )!;
    };

    const svc1 = startPlugin('rev-1');
    expect(svc1).toBeTruthy();

    const wsDir = path.join(dir, 'proj-a');
    fs.mkdirSync(wsDir, { recursive: true });
    const wsRes = await svc1.createWorkspace({ name: 'Project A', rootPath: wsDir });
    expect(wsRes.ok).toBe(true);
    if (!wsRes.ok) throw new Error(wsRes.error.message);
    const wsId = wsRes.value.workspace.id;

    const sessRes = await svc1.createSession({
      session: {
        workspaceId: wsId,
        harnessId: 'codex',
        harnessKind: 'codex',
        nativeSessionId: 'native-1',
        cwd: wsDir,
        title: 'First Session',
        status: 'running',
        model: 'gpt-5',
        reasoningEffort: 'medium',
        permissionMode: 'manual',
      },
    });
    expect(sessRes.ok).toBe(true);
    if (!sessRes.ok) throw new Error(sessRes.error.message);
    const sessionId = sessRes.value.session.id;

    // Atomic commitBatch with events, turnItems, runStart, bindingUpsert, and turnReceipt
    const now = Date.now();
    const batchRes = await svc1.commitBatch({
      sessionId,
      events: [
        { type: 'turn.started', turnId: 't1', payload: {}, createdAt: now },
        { type: 'message.user', turnId: 't1', payload: { text: 'hello' }, createdAt: now + 1 },
        { type: 'message.assistant.completed', turnId: 't1', payload: { text: 'world' }, createdAt: now + 2 },
        { type: 'turn.completed', turnId: 't1', payload: { stopReason: 'end_turn' }, createdAt: now + 3 },
      ],
      turnItems: [
        {
          itemId: `${sessionId}:t1:assistant`,
          schemaVersion: 2,
          turnId: 't1',
          instanceId: 'codex',
          driverId: 'codex',
          blockType: 'assistant_text',
          status: 'running',
          title: 'Assistant',
          textBody: 'world response text',
          payload: {},
          outputOmitted: false,
          omittedBytes: 0,
          createdAt: now + 2,
          updatedAt: now + 2,
        },
      ],
      runStart: {
        runId: 'run-1',
        sessionId,
        turnId: 't1',
        instanceId: 'codex',
        driverId: 'codex',
        status: 'running',
        startedAt: now,
      },
      bindingUpsert: {
        sessionId,
        harnessId: 'codex',
        harnessKind: 'codex',
        nativeSessionId: 'native-1',
        syncedUpToSeq: 4,
        updatedAt: now + 3,
      },
      turnReceipt: {
        sessionId,
        requestId: 'req-1',
        requestHash: 'hash-1',
        turnId: 't1',
        runId: 'run-1',
        status: 'running',
        runtimeInstanceId: 'hm.plugin.session-runtime-default',
        runtimeRunId: 'rt-1',
        createdAt: now,
        updatedAt: now,
      },
    });
    expect(batchRes.ok).toBe(true);
    if (!batchRes.ok) throw new Error(batchRes.error.message);
    expect(batchRes.value.latestSeq).toBe(4);
    expect(batchRes.value.committedEvents).toHaveLength(4);
    expect(batchRes.value.trace?.committedAt).toBeGreaterThanOrEqual(now);

    // Receipt idempotency conflict check
    const conflictRes = await svc1.recordTurnReceipt({
      receipt: {
        sessionId,
        requestId: 'req-1',
        requestHash: 'hash-different',
        turnId: 't2',
        runId: 'run-2',
        status: 'running',
        runtimeInstanceId: 'hm.plugin.session-runtime-default',
        runtimeRunId: 'rt-1',
        createdAt: now,
        updatedAt: now,
      },
    });
    expect(conflictRes.ok && conflictRes.value.conflict).toBe(true);

    // Import dedup & idempotency
    const imp1 = await svc1.commitNativeImport({
      requestId: 'imp-req-1',
      requestHash: 'imp-hash-1',
      ref: { sourceInstanceId: 'src-1', sourceId: 'codex:default', nativeSessionId: 'ext-native-42' },
      mode: 'attach',
      workspaceId: wsId,
      cwd: wsDir,
      title: 'Imported Chat',
      harnessKind: 'codex',
      items: [
        { role: 'user', text: 'Imported question', timestamp: now },
        { role: 'assistant', text: 'Imported answer', timestamp: now + 1 },
      ],
    });
    expect(imp1.ok && imp1.value.disposition).toBe('created');
    const impRetry = await svc1.commitNativeImport({
      requestId: 'imp-req-1',
      requestHash: 'imp-hash-1',
      ref: { sourceInstanceId: 'src-1', sourceId: 'codex:default', nativeSessionId: 'ext-native-42' },
      mode: 'attach',
      workspaceId: wsId,
      cwd: wsDir,
      title: 'Imported Chat',
      harnessKind: 'codex',
      items: [{ role: 'user', text: 'Imported question', timestamp: now }],
    });
    expect(impRetry.ok && impRetry.value.disposition).toBe('reused');
    if (imp1.ok && impRetry.ok) {
      expect(impRetry.value.sessionId).toBe(imp1.value.sessionId);
    }

    // Cursor pagination & catch-up
    const snap = await svc1.readSearchSnapshot({ workspaceId: wsId, limit: 1 });
    expect(snap.ok).toBe(true);
    if (!snap.ok) throw new Error(snap.error.message);
    expect(snap.value.items).toHaveLength(1);
    expect(snap.value.nextCursor).toBe('1');
    const changes = await svc1.readCommittedChanges({ afterSeq: 0, workspaceId: wsId, limit: 100 });
    expect(changes.ok && changes.value.changes.length).toBeGreaterThan(0);

    // Reload plugin -> old handle rejects, new handle recovers crash state cleanly
    const svc2 = startPlugin('rev-2');
    const staleCall = await svc1.getStreamInfo();
    expect(staleCall.ok).toBe(false);
    if (!staleCall.ok) expect(staleCall.error.code).toBe('plugin_disabled');

    const rec = await svc2.recoverCrashState();
    expect(rec.ok).toBe(true);
    if (rec.ok) {
      expect(rec.value.recoveredRuns).toBe(1);
      expect(rec.value.recoveredItems).toBe(1);
    }
    const afterRec = await svc2.getSession({ sessionId });
    expect(afterRec.ok && afterRec.value.session?.status).toBe('error');
    const receiptAfterRec = await svc2.getTurnReceipt({ sessionId, requestId: 'req-1' });
    expect(receiptAfterRec.ok && receiptAfterRec.value.receipt?.status).toBe('unknown');

    host.reconcile([]);
  });
});

describe('B6-W1 Multi-Provider Isolation: Default SQLite vs External JSON-File Provider', () => {
  it('binds two workspaces to default vs external JSON storage, keeps external working when default is disabled, and never falls back to default DB', async () => {
    const dir = makeTempDir('multi-provider-');
    const kernelDb = openKernel(path.join(dir, 'kernel.db'));
    const pluginsDir = path.join(dir, 'plugins');
    const jsonStoreFile = path.join(dir, 'external-provider-data.json');
    const registry = new HarnessRegistry();
    const pm = new PluginManager(pluginsDir, registry, () => [], { kernelDb });

    const defaultDef = createDefaultSessionDataPlugin();
    const externalId = 'hm.plugin.session-data-json';

    const syncHost = (opts: { defaultEnabled: boolean; externalEnabled: boolean }) => {
      pm.host.reconcile([
        {
          id: SESSION_DATA_DEFAULT_PLUGIN_ID,
          pluginId: SESSION_DATA_DEFAULT_PLUGIN_ID,
          enabled: opts.defaultEnabled,
          provides: defaultDef.provides,
          apply: defaultDef.apply,
        },
        {
          id: externalId,
          pluginId: externalId,
          enabled: opts.externalEnabled,
          provides: [SESSION_DATA_CONTRACT, 'hm.session-data.v1'],
          config: { storageFilePath: jsonStoreFile },
          apply: (ctx, cfg) => applyJsonDataPlugin(ctx as never, cfg as Record<string, unknown>),
        },
      ]);
    };

    syncHost({ defaultEnabled: true, externalEnabled: true });

    const client = new SessionDataClient(pm);

    // Create Workspace A on default SQLite provider
    const wsADir = path.join(dir, 'ws-default');
    const wsBDir = path.join(dir, 'ws-external');
    fs.mkdirSync(wsADir, { recursive: true });
    fs.mkdirSync(wsBDir, { recursive: true });

    const createdWsA = await client.createWorkspace(
      { id: 'ws_default_a', name: 'Default WS', rootPath: wsADir },
      { explicitInstanceId: SESSION_DATA_DEFAULT_PLUGIN_ID },
    );
    await pm.setWorkspaceBinding('ws_default_a', SESSION_DATA_CONTRACT, SESSION_DATA_DEFAULT_PLUGIN_ID);

    // Create Workspace B on external JSON-file provider & record kernel ownership + workspace binding
    const createdWsB = await client.createWorkspace(
      { id: 'ws_external_b', name: 'External JSON WS', rootPath: wsBDir },
      { explicitInstanceId: externalId },
    );
    recordResourceOwner(kernelDb, 'workspace', createdWsB.workspace.id, externalId, createdWsB.workspace.id);
    await pm.setWorkspaceBinding('ws_external_b', SESSION_DATA_CONTRACT, externalId);

    // Verify independent JSON file exists on disk and Workspace B is NOT in default SQLite
    expect(fs.existsSync(jsonStoreFile)).toBe(true);
    const defaultRepo = new SessionDataRepository(kernelDb.createScopedSqlResource(() => {}));
    expect(defaultRepo.getWorkspace('ws_default_a')?.name).toBe('Default WS');
    expect(defaultRepo.getWorkspace('ws_external_b')).toBeNull();

    // Create sessions in each workspace through SessionDataClient (resolved strictly by workspace binding)
    const sessA = await client.createSession({
      session: {
        workspaceId: createdWsA.workspace.id,
        harnessId: 'codex',
        harnessKind: 'codex',
        nativeSessionId: null,
        cwd: wsADir,
        title: 'Default Session A',
        status: 'idle',
        model: 'gpt-5',
        reasoningEffort: 'medium',
        permissionMode: 'manual',
      },
    });
    expect(sessA.instanceId).toBe(SESSION_DATA_DEFAULT_PLUGIN_ID);

    const sessB = await client.createSession({
      session: {
        workspaceId: createdWsB.workspace.id,
        harnessId: 'codex',
        harnessKind: 'codex',
        nativeSessionId: null,
        cwd: wsBDir,
        title: 'External Session B',
        status: 'idle',
        model: 'gpt-5',
        reasoningEffort: 'medium',
        permissionMode: 'manual',
      },
    });
    expect(sessB.instanceId).toBe(externalId);
    recordResourceOwner(kernelDb, 'session', sessB.session.id, externalId, createdWsB.workspace.id);

    // Verify distinct stream identities and non-comparable foreign cursors
    const snapA = await client.readSearchSnapshot({ workspaceId: 'ws_default_a' });
    const snapB = await client.readSearchSnapshot({ workspaceId: 'ws_external_b' });
    expect(isSameSessionDataStream(snapA.stream, snapB.stream)).toBe(false);
    expect(compareSessionDataCursors(snapA.cursor, snapB.cursor)).toBeNull();

    // Disable default provider -> Workspace B on external JSON provider continues reading & writing!
    syncHost({ defaultEnabled: false, externalEnabled: true });

    await expect(client.getSession(sessA.session.id)).rejects.toThrowError(PluginApiError);
    const evB = await client.appendEvent({
      sessionId: sessB.session.id,
      type: 'message.user',
      turnId: 'turn_ext_1',
      payload: { text: 'written while default provider is disabled' },
    });
    expect(evB.seq).toBe(1);
    const readB = await client.listEvents({ sessionId: sessB.session.id });
    expect(readB.events).toHaveLength(1);
    expect(readB.events[0]!.payload.text).toBe('written while default provider is disabled');
    // Confirm ZERO rows leaked into default SQLite
    expect(defaultRepo.getSession(sessB.session.id)).toBeNull();

    // Re-enable default provider, disable external provider -> Workspace B MUST fail with no fallback to default DB!
    syncHost({ defaultEnabled: true, externalEnabled: false });

    const readA = await client.getSession(sessA.session.id);
    expect(readA?.title).toBe('Default Session A');
    await expect(client.getSession(sessB.session.id)).rejects.toThrowError(PluginApiError);
    await expect(client.listSessions({ workspaceId: 'ws_external_b' })).rejects.toThrowError(PluginApiError);

    // Re-enable external provider -> reloads persisted data from independent JSON file!
    syncHost({ defaultEnabled: true, externalEnabled: true });
    const reloadedB = await client.listEvents({ sessionId: sessB.session.id });
    expect(reloadedB.events).toHaveLength(1);
    expect(reloadedB.events[0]!.payload.text).toBe('written while default provider is disabled');

    await pm.close();
  });
});

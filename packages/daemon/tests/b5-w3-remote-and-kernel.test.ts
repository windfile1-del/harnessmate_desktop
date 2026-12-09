import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { KERNEL_TABLES } from '../src/db/kernel-db.js';
import { createTestDaemon as createDaemon, type DaemonWithTestStore as DaemonInstance } from './support/test-daemon.js';

const REPO_ROOT = path.resolve(__dirname, '../../..');
const TEMP_ROOT = process.env.HARNESSMATE_TEST_TMP ?? path.join(REPO_ROOT, '.tmp', 'b5', 'daemon-tests');
const BUNDLED_DIR = path.join(REPO_ROOT, 'plugins', 'bundled');
const REMOTE_LITE_DIR = path.join(REPO_ROOT, 'plugins', 'examples', 'hm.plugin.remote-lite');

function makeTempDir(tag: string): string {
  const dir = path.join(TEMP_ROOT, `${tag}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function openWs(url: string, headers?: Record<string, string>): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, headers ? { headers } : undefined);
    const timer = setTimeout(() => {
      ws.terminate();
      reject(new Error(`WS connect timed out: ${url}`));
    }, 5000);
    ws.once('open', () => {
      clearTimeout(timer);
      resolve(ws);
    });
    ws.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

function waitForClose(ws: WebSocket, timeoutMs = 5000): Promise<{ code: number; reason: string }> {
  return new Promise((resolve, reject) => {
    if (ws.readyState === WebSocket.CLOSED) {
      resolve({ code: 1005, reason: '' });
      return;
    }
    const timer = setTimeout(() => reject(new Error('WS close timed out')), timeoutMs);
    ws.once('close', (code, reason) => {
      clearTimeout(timer);
      resolve({ code, reason: reason.toString('utf8') });
    });
  });
}

describe('B5-W3: Remote Decoupling, Minimal Kernel, Per-Domain SQL & Legacy Compat', () => {
  const daemons: DaemonInstance[] = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (daemons.length > 0) {
      await daemons.pop()?.stop().catch(() => {});
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      try {
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      } catch {
        // best effort
      }
    }
  });

  it('decouples remote pairing, enforces real device identity (no loopback masking, no localToken leak), drops WS on revoke/disable', async () => {
    const dataDir = makeTempDir('remote-decouple');
    tempDirs.push(dataDir);
    const daemon = createDaemon({ dataDir, port: 0, bundledPluginsDir: BUNDLED_DIR });
    daemons.push(daemon);
    const { port } = await daemon.start();

    // 1. Pairing creation is local-only: non-loopback rejected with 401/403
    const remoteCreateBlocked = await daemon.app.inject({
      method: 'POST',
      url: '/api/v1/pair/create',
      remoteAddress: '192.168.1.50',
      headers: { host: '192.168.1.50:4789' },
    });
    expect([401, 403]).toContain(remoteCreateBlocked.statusCode);

    // 2. Local desktop creates pairing code; localToken is NEVER leaked
    const createRes = await daemon.app.inject({
      method: 'POST',
      url: '/api/v1/pair/create',
      remoteAddress: '127.0.0.1',
      headers: { host: '127.0.0.1' },
    });
    expect(createRes.statusCode).toBe(200);
    const statusBody = createRes.json();
    expect(statusBody.activePairing?.code).toMatch(/^\d{6}$/);
    expect(JSON.stringify(statusBody)).not.toContain(daemon.config.localToken);

    // 3. Exercise the legacy public-route protocol on the loopback fixture. Real remote clients now use TLS.
    expect(statusBody.activePairing?.qrUri).toBe('');
    const exchangeRes = await daemon.app.inject({
      method: 'POST',
      url: '/api/v1/pair/exchange',
      remoteAddress: '127.0.0.1',
      headers: { host: '127.0.0.1' },
      payload: {
        pairingCode: statusBody.activePairing.code,
        deviceName: 'Pixel-Test',
        platform: 'android',
      },
    });
    expect(exchangeRes.statusCode).toBe(201);
    const exchangeBody = exchangeRes.json();
    expect(exchangeBody.token).toMatch(/^hmd_/);
    expect(exchangeBody.token).not.toBe(daemon.config.localToken);
    expect(JSON.stringify(exchangeBody)).not.toContain(daemon.config.localToken);
    const deviceId = exchangeBody.device.id as string;
    const deviceToken = exchangeBody.token as string;

    // 4. Security check: invalid Bearer token MUST return 401 EVEN on loopback (no loopback auto-local masking!)
    const maskedAttempt = await daemon.app.inject({
      method: 'GET',
      url: '/api/v1/sessions',
      remoteAddress: '127.0.0.1',
      headers: { host: '127.0.0.1', authorization: 'Bearer hmd_invalid_token_xyz' },
    });
    expect(maskedAttempt.statusCode).toBe(401);

    // 5. An explicit device token remains a device, even on the loopback fixture.
    const devSessions = await daemon.app.inject({
      method: 'GET',
      url: '/api/v1/sessions',
      remoteAddress: '127.0.0.1',
      headers: { host: '127.0.0.1', authorization: `Bearer ${deviceToken}` },
    });
    expect(devSessions.statusCode).toBe(200);

    const devCompositionBlocked = await daemon.app.inject({
      method: 'GET',
      url: '/api/v1/plugins/composition',
      remoteAddress: '127.0.0.1',
      headers: { host: '127.0.0.1', authorization: `Bearer ${deviceToken}` },
    });
    expect(devCompositionBlocked.statusCode).toBe(403);

    const devRevokeBlocked = await daemon.app.inject({
      method: 'DELETE',
      url: `/api/v1/remote/devices/${deviceId}`,
      remoteAddress: '127.0.0.1',
      headers: { host: '127.0.0.1', authorization: `Bearer ${deviceToken}` },
    });
    expect(devRevokeBlocked.statusCode).toBe(403);

    // 6. Device connects over WebSocket, then desktop revokes device -> WS closes immediately (4001) & HTTP returns 401 (even on loopback!)
    const ws = await openWs(`ws://127.0.0.1:${port}/api/v1/ws`, { Authorization: `Bearer ${deviceToken}` });
    const closePromise = waitForClose(ws);

    const revokeRes = await daemon.app.inject({
      method: 'DELETE',
      url: `/api/v1/remote/devices/${deviceId}`,
      remoteAddress: '127.0.0.1',
      headers: { host: '127.0.0.1' },
    });
    expect(revokeRes.statusCode).toBe(200);
    const closed = await closePromise;
    expect(closed.code).toBe(4001);

    const revokedHttpOnLoopback = await daemon.app.inject({
      method: 'GET',
      url: '/api/v1/sessions',
      remoteAddress: '127.0.0.1',
      headers: { host: '127.0.0.1', authorization: `Bearer ${deviceToken}` },
    });
    expect(revokedHttpOnLoopback.statusCode).toBe(401);

    // 7. Re-pair a second device, connect WS, then DISABLE core.remote-mobile -> WS drops (4002), remote routes 404, local desktop stays healthy
    const create2 = await daemon.app.inject({
      method: 'POST',
      url: '/api/v1/pair/create',
      remoteAddress: '127.0.0.1',
      headers: { host: '127.0.0.1' },
    });
    const ex2 = await daemon.app.inject({
      method: 'POST',
      url: '/api/v1/pair/exchange',
      remoteAddress: '127.0.0.1',
      headers: { host: '127.0.0.1' },
      payload: { pairingCode: create2.json().activePairing.code, deviceName: 'Phone-2', platform: 'ios' },
    });
    const token2 = ex2.json().token as string;
    const ws2 = await openWs(`ws://127.0.0.1:${port}/api/v1/ws`, { Authorization: `Bearer ${token2}` });
    const close2 = waitForClose(ws2);

    await daemon.pluginManager.togglePlugin('core.remote-mobile', false);
    expect((await close2).code).toBe(4002);

    const remoteGone = await daemon.app.inject({
      method: 'GET',
      url: '/api/v1/remote/status',
      remoteAddress: '127.0.0.1',
      headers: { host: '127.0.0.1' },
    });
    expect(remoteGone.statusCode).toBe(404);

    // Local desktop & session endpoints still fully functional
    const localSessions = await daemon.app.inject({
      method: 'GET',
      url: '/api/v1/sessions',
      remoteAddress: '127.0.0.1',
      headers: { host: '127.0.0.1' },
    });
    expect(localSessions.statusCode).toBe(200);
  });

  it('proves fresh empty composition creates ONLY 6 kernel tables, loads 0 business entries/processes, and restores default composition cleanly', async () => {
    const dataDir = makeTempDir('empty-fresh');
    tempDirs.push(dataDir);
    fs.writeFileSync(path.join(dataDir, 'profile.json'), JSON.stringify({ bundles: [] }, null, 2));
    fs.writeFileSync(path.join(dataDir, 'patch.yml'), '[]\n');

    const daemon = createDaemon({ dataDir, port: 0, bundledPluginsDir: BUNDLED_DIR });
    daemons.push(daemon);
    await daemon.start();

    const diagRes = await daemon.app.inject({
      method: 'GET',
      url: '/api/v1/diagnostics/kernel',
      remoteAddress: '127.0.0.1',
      headers: { host: '127.0.0.1' },
    });
    expect(diagRes.statusCode).toBe(200);
    const diag = diagRes.json() as {
      emptyComposition: boolean;
      tables: string[];
      loadedInProcessEntries: string[];
      activeIsolatedInstances: string[];
      authProviders: unknown[];
      httpRoutes: unknown[];
    };
    expect(diag.emptyComposition).toBe(true);
    expect(diag.tables.sort()).toEqual([...KERNEL_TABLES].sort());
    expect(diag.loadedInProcessEntries).toEqual([]);
    expect(diag.activeIsolatedInstances).toEqual([]);
    expect(diag.authProviders).toEqual([]);
    expect(diag.httpRoutes).toEqual([]);

    // Domain routes do not exist in empty composition
    const sess404 = await daemon.app.inject({
      method: 'GET',
      url: '/api/v1/sessions',
      remoteAddress: '127.0.0.1',
      headers: { host: '127.0.0.1' },
    });
    expect(sess404.statusCode).toBe(404);

    // Restore default composition via kernel endpoint -> domain plugins activate and create per-domain tables
    const restoreRes = await daemon.app.inject({
      method: 'POST',
      url: '/api/v1/plugins/composition/restore',
      remoteAddress: '127.0.0.1',
      headers: { host: '127.0.0.1' },
      payload: { source: 'builtin' },
    });
    expect(restoreRes.statusCode).toBe(200);
    expect(restoreRes.json().emptyComposition).toBe(false);

    const afterDiag = (
      await daemon.app.inject({
        method: 'GET',
        url: '/api/v1/diagnostics/kernel',
        remoteAddress: '127.0.0.1',
        headers: { host: '127.0.0.1' },
      })
    ).json();
    expect(afterDiag.tables).toContain('sessions');
    expect(afterDiag.tables).toContain('paired_devices');
    expect(afterDiag.tables).toContain('approvals');
    expect(afterDiag.loadedInProcessEntries.length).toBeGreaterThan(10);

    // Create a workspace & session, then switch back to empty composition, restart, verify data untouched, then restore!
    const wsDir = makeTempDir('ws-preserve');
    tempDirs.push(wsDir);
    const wsRes = await daemon.app.inject({
      method: 'POST',
      url: '/api/v1/workspaces',
      remoteAddress: '127.0.0.1',
      headers: { host: '127.0.0.1' },
      payload: { rootPath: wsDir, name: 'PreserveWS' },
    });
    expect(wsRes.statusCode).toBe(201);
    const wsId = wsRes.json().workspace.id as string;

    const sessRes = await daemon.app.inject({
      method: 'POST',
      url: '/api/v1/sessions',
      remoteAddress: '127.0.0.1',
      headers: { host: '127.0.0.1' },
      payload: { workspaceId: wsId, harnessId: 'codex', title: 'PreserveSession' },
    });
    expect(sessRes.statusCode).toBe(201);
    const sessionId = sessRes.json().session.id as string;

    // Switch to empty composition & restart daemon on existing DB
    await daemon.pluginManager.restoreComposition('empty');
    await daemon.stop();
    daemons.pop();

    const daemon2 = createDaemon({ dataDir, port: 0, bundledPluginsDir: BUNDLED_DIR });
    daemons.push(daemon2);
    await daemon2.start();

    const emptyExistingDiag = (
      await daemon2.app.inject({
        method: 'GET',
        url: '/api/v1/diagnostics/kernel',
        remoteAddress: '127.0.0.1',
        headers: { host: '127.0.0.1' },
      })
    ).json();
    expect(emptyExistingDiag.emptyComposition).toBe(true);
    expect(emptyExistingDiag.loadedInProcessEntries).toEqual([]);
    expect(emptyExistingDiag.activeIsolatedInstances).toEqual([]);
    expect(emptyExistingDiag.tables).toContain('sessions'); // Existing domain tables preserved!

    // Restore default composition -> original session still intact
    await daemon2.pluginManager.restoreComposition('builtin');
    const fetchedSession = await daemon2.app.inject({
      method: 'GET',
      url: `/api/v1/sessions/${sessionId}`,
      remoteAddress: '127.0.0.1',
      headers: { host: '127.0.0.1' },
    });
    expect(fetchedSession.statusCode).toBe(200);
    expect(fetchedSession.json().session.id).toBe(sessionId);
    expect(fetchedSession.json().session.title).toBe('PreserveSession');
  });

  it('supports external hm.plugin.remote-lite via public APIs and disabling hm.plugin.legacy-compat cleanly removes legacy routes', async () => {
    const dataDir = makeTempDir('remote-lite-and-compat');
    tempDirs.push(dataDir);
    const daemon = createDaemon({ dataDir, port: 0, bundledPluginsDir: BUNDLED_DIR });
    daemons.push(daemon);
    const { port } = await daemon.start();

    // Install external remote-lite plugin
    const preview = daemon.pluginManager.previewInstall({ mode: 'local_dir', dirPath: REMOTE_LITE_DIR });
    await daemon.pluginManager.installPlugin({
      mode: 'local_dir',
      dirPath: REMOTE_LITE_DIR,
      expectedDigest: preview.digest,
      trustCode: true,
    });
    // Use the current permission API: grants are linked to the installed digest.
    // The retired four-argument store call did not persist a usable authorization.
    const grantGlobal = (capability: string) => daemon.app.inject({
      method: 'PUT',
      url: '/api/v1/plugins/hm.plugin.remote-lite/permissions',
      headers: { host: '127.0.0.1' },
      payload: { workspaceId: '__global__', capability, digest: preview.digest, granted: true },
    });
    const storageGrant = await grantGlobal('storage:plugin');
    expect(storageGrant.statusCode, storageGrant.body).toBe(200);
    await daemon.pluginManager.togglePlugin('core.remote-mobile', false);
    await daemon.pluginManager.setCompositionBinding('remote.access.v1', 'hm.plugin.remote-lite');

    // Create pairing code via remote-lite plugin route (local-only)
    const pairCreate = await daemon.app.inject({
      method: 'POST',
      url: '/api/v1/plugin-instances/hm.plugin.remote-lite/routes/pair/create',
      remoteAddress: '127.0.0.1',
      headers: { host: '127.0.0.1' },
    });
    expect(pairCreate.statusCode).toBe(200);
    const code = pairCreate.json().activePairing.code as string;

    // Exchange via remote-lite public route on the loopback fixture
    const pairEx = await daemon.app.inject({
      method: 'POST',
      url: '/api/v1/plugin-instances/hm.plugin.remote-lite/routes/pair/exchange',
      remoteAddress: '127.0.0.1',
      headers: { host: '127.0.0.1' },
      payload: { pairingCode: code, deviceName: 'LitePhone', platform: 'android' },
    });
    expect(pairEx.statusCode).toBe(201);
    const liteToken = pairEx.json().token as string;
    const liteDevId = pairEx.json().device.id as string;
    expect(liteToken).toMatch(/^hmrl_/);
    expect(JSON.stringify(pairEx.json())).not.toContain(daemon.config.localToken);

    // The authenticated device is still subject to the plugin's own session-read grant.
    const sync = (remoteAddress = '127.0.0.1') => daemon.app.inject({
      method: 'GET',
      url: '/api/v1/plugin-instances/hm.plugin.remote-lite/routes/sync/sessions',
      remoteAddress,
      headers: { host: '127.0.0.1', authorization: `Bearer ${liteToken}` },
    });
    const notGranted = await sync();
    expect(notGranted.statusCode).toBe(403);
    expect(notGranted.json().code).toBe('E_PERMISSION_DENIED');
    const readGrant = await grantGlobal('session:read');
    expect(readGrant.statusCode, readGrant.body).toBe(200);

    const syncRes = await sync();
    expect(syncRes.statusCode, syncRes.body).toBe(200);
    const plaintextBlocked = await sync('192.0.2.18');
    expect(plaintextBlocked.statusCode).toBe(403);
    expect(plaintextBlocked.json().code).toBe('SECURE_TRANSPORT_REQUIRED');
    expect(syncRes.json().principalKind).toBe('device');

    const liteWs = await openWs(`ws://127.0.0.1:${port}/api/v1/ws`, { Authorization: `Bearer ${liteToken}` });
    const liteClose = waitForClose(liteWs);

    // Revoke device on remote-lite -> WS immediately dropped (4001)
    const revRes = await daemon.app.inject({
      method: 'DELETE',
      url: `/api/v1/plugin-instances/hm.plugin.remote-lite/routes/devices/${liteDevId}`,
      remoteAddress: '127.0.0.1',
      headers: { host: '127.0.0.1' },
    });
    expect(revRes.statusCode).toBe(200);
    expect((await liteClose).code).toBe(4001);

    // Disabling hm.plugin.legacy-compat removes legacy /api/v1/sessions route cleanly
    await daemon.pluginManager.togglePlugin('hm.plugin.legacy-compat', false);
    const legacyGone = await daemon.app.inject({
      method: 'GET',
      url: '/api/v1/sessions',
      remoteAddress: '127.0.0.1',
      headers: { host: '127.0.0.1' },
    });
    expect(legacyGone.statusCode).toBe(404);

    // Re-enabling hm.plugin.legacy-compat restores legacy routes
    await daemon.pluginManager.togglePlugin('hm.plugin.legacy-compat', true);
    const legacyBack = await daemon.app.inject({
      method: 'GET',
      url: '/api/v1/sessions',
      remoteAddress: '127.0.0.1',
      headers: { host: '127.0.0.1' },
    });
    expect(legacyBack.statusCode).toBe(200);
  });
});

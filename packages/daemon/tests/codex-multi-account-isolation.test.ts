import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { loadOrCreateConfig, saveConfig, type DaemonPersistedConfig } from '../src/config.js';
import { migrateLegacyPluginConfig } from '../src/plugins/legacy-config-migration.js';
import { codexAccountState } from '../src/harnesses/codex-account-state.js';
import { createDaemon } from '../src/server/app.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const base = process.env.HARNESSMATE_TEST_TMP ?? (fs.existsSync('D:\\HarnessMate\\tmp') ? 'D:\\HarnessMate\\tmp' : os.tmpdir());
  fs.mkdirSync(base, { recursive: true });
  const dir = fs.mkdtempSync(path.join(base, prefix));
  tempDirs.push(dir);
  return dir;
}

function writeMockCodexCli(filePath: string): void {
  fs.writeFileSync(
    filePath,
    `
    const fs = require('node:fs');
    const path = require('node:path');
    const home = process.env.CODEX_HOME || '';
    const stateFile = path.join(home, 'mock-account.json');
    const send = (obj) => console.log(JSON.stringify({ jsonrpc: '2.0', ...obj }));
    require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
      let msg;
      try { msg = JSON.parse(line); } catch { return; }
      const { id, method } = msg;
      if (id == null) return;
      if (method === 'initialize') return send({ id, result: {} });
      if (method === 'account/read') {
        const saved = fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, 'utf8')) : null;
        return send({ id, result: { requiresOpenaiAuth: true, account: saved } });
      }
      if (method === 'account/login/start') {
        const label = path.basename(home);
        const loginId = 'login-' + label;
        fs.mkdirSync(home, { recursive: true });
        fs.writeFileSync(stateFile, JSON.stringify({
          type: 'chatgpt',
          email: label + '@example.test',
          planType: label.startsWith('codex-') ? 'pro' : 'plus',
          sawHostApiKey: Boolean(process.env.OPENAI_API_KEY),
        }));
        send({
          id,
          result: {
            type: 'chatgptDeviceCode',
            loginId,
            userCode: 'CODE-1234',
            verificationUrl: 'https://auth.openai.com/codex/device',
          },
        });
        setTimeout(() => send({ method: 'account/login/completed', params: { loginId, success: true } }), 40);
        return;
      }
      if (method === 'account/logout') {
        if (fs.existsSync(stateFile)) fs.unlinkSync(stateFile);
        return send({ id, result: {} });
      }
      if (method === 'account/rateLimits/read') {
        const saved = fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, 'utf8')) : null;
        const pct = saved?.planType === 'pro' ? 18 : saved ? 64 : 0;
        return send({ id, result: { rateLimits: { primary: { usedPercent: pct, windowDurationMins: 300 } } } });
      }
      send({ id, result: {} });
    });
    `,
    'utf8',
  );
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      // ignore cleanup failures on Windows handle lag
    }
  }
});

describe('Codex multi-account persistence, migration, isolation, and safe cleanup', () => {
  it('backfills legacy harnessInstances when pluginConfig.harness-codex.instances is empty, without resurrecting intentionally deleted profiles', () => {
    const dir = makeTempDir('hm-codex-mig-');
    const configPath = path.join(dir, 'config.json');
    const legacyCodex = {
      instanceId: `codex-${randomUUID()}`,
      driverId: 'codex' as const,
      displayName: 'Legacy Work',
      enabled: true,
    };
    const cfg: DaemonPersistedConfig = {
      desktopId: 'hm-test',
      desktopName: 'test',
      port: 4789,
      lanEnabled: false,
      localToken: 'tok',
      customAcpHarnesses: [],
      harnessInstances: [legacyCodex],
      agyProfiles: [],
      binaryOverrides: {},
      disabledPlugins: [],
      pluginConfig: {
        'harness-codex': { instances: [] },
      },
    };

    migrateLegacyPluginConfig(cfg);
    expect(cfg.harnessInstances.map((i) => i.instanceId)).toEqual([legacyCodex.instanceId]);
    expect((cfg.pluginConfig!['harness-codex']!.instances as Array<{ instanceId: string }>).map((i) => i.instanceId)).toEqual([
      legacyCodex.instanceId,
    ]);

    saveConfig(configPath, cfg);
    const reloadedAfterBackfill = loadOrCreateConfig(configPath);
    expect(reloadedAfterBackfill.harnessInstances.map((i) => i.instanceId)).toEqual([legacyCodex.instanceId]);

    // Now simulate intentionally removing the LAST Codex profile via plugin settings + saveConfig (withB4ConfigMirror)
    reloadedAfterBackfill.pluginConfig!['harness-codex'] = {
      ...reloadedAfterBackfill.pluginConfig!['harness-codex'],
      instances: [],
    };
    saveConfig(configPath, reloadedAfterBackfill);

    const persistedRaw = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    expect(persistedRaw.harnessInstances).toEqual([]);
    expect(persistedRaw.pluginConfig['harness-codex'].instances).toEqual([]);

    // Restarting daemon must NOT resurrect the deleted profile
    const reloadedAfterDelete = loadOrCreateConfig(configPath);
    expect(reloadedAfterDelete.harnessInstances).toEqual([]);
    expect(reloadedAfterDelete.pluginConfig!['harness-codex']!.instances).toEqual([]);
  });

  it('preserves core.harness.codex instances when omitted from PUT settings, honors explicit [], and isolates concurrent accounts with safe managed directory deletion', async () => {
    const root = makeTempDir('hm-codex-iso-');
    const cli = path.join(root, 'mock-codex.cjs');
    const defaultHome = path.join(root, 'default-home');
    const externalHome = path.join(root, 'external-home');
    fs.mkdirSync(defaultHome, { recursive: true });
    fs.mkdirSync(externalHome, { recursive: true });
    writeMockCodexCli(cli);

    const managedIdA = `codex-${randomUUID()}`;
    const managedIdB = `codex-${randomUUID()}`;
    const externalId = 'codex-ext-work01';

    const prevApiKey = process.env.OPENAI_API_KEY;
    process.env.OPENAI_API_KEY = 'sk-host-secret-should-not-leak';

    const daemon = createDaemon({ dataDir: root, port: 0, hostOverride: '127.0.0.1' });
    try {
      await daemon.start();
      const settingsUrl = '/api/v1/plugins/harness-codex/settings';

      // 1. Configure default codex + 2 managed profiles + 1 external CODEX_HOME profile
      const putInitial = await daemon.app.inject({
        method: 'PUT',
        url: settingsUrl,
        payload: {
          config: {
            binaryPath: process.execPath,
            homeDir: defaultHome,
            extraArgs: [cli],
            instances: [
              { driverId: 'codex', instanceId: managedIdA, displayName: 'Managed A', enabled: true, managedHome: true },
              { driverId: 'codex', instanceId: managedIdB, displayName: 'Managed B', enabled: true, managedHome: true },
              { driverId: 'codex', instanceId: externalId, displayName: 'External Work', enabled: true, managedHome: false, homeDir: externalHome },
            ],
          },
        },
      });
      expect(putInitial.statusCode, putInitial.body).toBe(200);

      // 2. Saving unrelated Codex settings WITHOUT `instances` MUST preserve all saved profiles
      const putWithoutInstances = await daemon.app.inject({
        method: 'PUT',
        url: settingsUrl,
        payload: {
          config: {
            binaryPath: process.execPath,
            homeDir: defaultHome,
            extraArgs: [cli],
            defaultServiceTier: 'fast',
          },
        },
      });
      expect(putWithoutInstances.statusCode, putWithoutInstances.body).toBe(200);
      expect(putWithoutInstances.json().settings.config.instances).toHaveLength(3);

      const harnesses = (await daemon.app.inject('/api/v1/harnesses')).json().harnesses as Array<{
        id: string;
        continuationKey?: string;
        providerRunId?: string;
      }>;
      const hDefault = harnesses.find((h) => h.id === 'codex');
      const hA = harnesses.find((h) => h.id === managedIdA);
      const hB = harnesses.find((h) => h.id === managedIdB);
      const hExt = harnesses.find((h) => h.id === externalId);
      expect(hDefault?.providerRunId).toBeTruthy();
      expect(hA && hB && hExt).toBeTruthy();

      // Verify distinct continuationKeys across all 4 concurrent Codex instances
      const keys = new Set([hDefault?.continuationKey, hA?.continuationKey, hB?.continuationKey, hExt?.continuationKey]);
      expect(keys.size).toBe(4);

      const runId = hDefault!.providerRunId!;
      const accountUrl = '/api/v1/plugin-instances/harness-codex/routes/account';
      const postAccount = (payload: Record<string, unknown>) =>
        daemon.app.inject({ method: 'POST', url: accountUrl, payload: { runId, ...payload } });

      // 3. Verify independent login, read, usage limits, and zero cross-account leakage
      expect((await postAccount({ action: 'read', harnessId: 'codex' })).json().value.kind).toBe('signedOut');
      expect((await postAccount({ action: 'read', harnessId: managedIdA })).json().value.kind).toBe('signedOut');
      expect((await postAccount({ action: 'read', harnessId: externalId })).json().value.kind).toBe('signedOut');

      // Login Managed A and External Work concurrently
      const [startA, startExt] = await Promise.all([
        postAccount({ action: 'start', harnessId: managedIdA }),
        postAccount({ action: 'start', harnessId: externalId }),
      ]);
      expect(startA.statusCode, startA.body).toBe(200);
      expect(startExt.statusCode, startExt.body).toBe(200);

      await new Promise((r) => setTimeout(r, 200));
      expect((await postAccount({ action: 'status', harnessId: managedIdA, flowId: startA.json().value.flowId })).json().value.status).toBe('succeeded');
      expect((await postAccount({ action: 'status', harnessId: externalId, flowId: startExt.json().value.flowId })).json().value.status).toBe('succeeded');

      // Check each account sees ONLY its own identity; default & Managed B remain signedOut
      const readDefault = (await postAccount({ action: 'read', harnessId: 'codex' })).json().value;
      const readA = (await postAccount({ action: 'read', harnessId: managedIdA })).json().value;
      const readB = (await postAccount({ action: 'read', harnessId: managedIdB })).json().value;
      const readExt = (await postAccount({ action: 'read', harnessId: externalId })).json().value;
      expect(readDefault).toEqual({ kind: 'signedOut' });
      expect(readB).toEqual({ kind: 'signedOut' });
      expect(readA).toEqual({ kind: 'chatgpt', email: `${managedIdA}@example.test`, planType: 'pro' });
      expect(readExt).toEqual({ kind: 'chatgpt', email: 'external-home@example.test', planType: 'plus' });

      // Verify host OPENAI_API_KEY was stripped in isolated environments
      const managedAHome = path.join(root, 'codex-profiles', managedIdA);
      const managedBHome = path.join(root, 'codex-profiles', managedIdB);
      expect(JSON.parse(fs.readFileSync(path.join(managedAHome, 'mock-account.json'), 'utf8')).sawHostApiKey).toBe(false);
      expect(JSON.parse(fs.readFileSync(path.join(externalHome, 'mock-account.json'), 'utf8')).sawHostApiKey).toBe(false);

      // Verify independent usage limits
      const usageA = await daemon.registry.get(managedIdA)?.readUsageLimits?.();
      const usageExt = await daemon.registry.get(externalId)?.readUsageLimits?.();
      const usageB = await daemon.registry.get(managedIdB)?.readUsageLimits?.();
      expect(usageA?.accountLabel).toBe(`${managedIdA}@example.test`);
      expect(usageA?.rateLimits[0]?.usedPercent).toBe(18);
      expect(usageExt?.accountLabel).toBe('external-home@example.test');
      expect(usageExt?.rateLimits[0]?.usedPercent).toBe(64);
      expect(usageB?.loggedIn).toBe(false);

      // Logout Managed A leaves External Work signed in
      expect((await postAccount({ action: 'logout', harnessId: managedIdA })).json().value).toEqual({ kind: 'signedOut' });
      expect((await postAccount({ action: 'read', harnessId: externalId })).json().value.email).toBe('external-home@example.test');

      // 4. Safe managed directory deletion security checks
      // 4a. Refuse deletion while still configured
      const delConfigured = await postAccount({ action: 'deleteManagedHome', instanceId: managedIdA });
      expect(delConfigured.statusCode).toBe(409);
      expect(fs.existsSync(managedAHome)).toBe(true);

      // 4b. Refuse invalid / traversal instanceId
      expect((await postAccount({ action: 'deleteManagedHome', instanceId: '../external-home' })).statusCode).toBe(400);
      expect((await postAccount({ action: 'deleteManagedHome', instanceId: externalId })).statusCode).toBe(400);

      // 4c. Remove all instances explicitly (`instances: []`) — must honor explicit empty array!
      const putClear = await daemon.app.inject({
        method: 'PUT',
        url: settingsUrl,
        payload: {
          config: {
            binaryPath: process.execPath,
            homeDir: defaultHome,
            extraArgs: [cli],
            instances: [],
          },
        },
      });
      expect(putClear.statusCode, putClear.body).toBe(200);
      expect(putClear.json().settings.config.instances).toEqual([]);

      const freshHarnesses = (await daemon.app.inject('/api/v1/harnesses')).json().harnesses as Array<{ id: string; providerRunId?: string }>;
      const freshRunId = freshHarnesses.find((h) => h.id === 'codex')!.providerRunId!;

      // 4d. Refuse deletion while an open session exists on managedAHome
      const stateA = codexAccountState(managedAHome);
      const fakeSession = () => false;
      stateA.sessions.add(fakeSession);
      try {
        const delBusy = await daemon.app.inject({
          method: 'POST',
          url: accountUrl,
          payload: { action: 'deleteManagedHome', instanceId: managedIdA, runId: freshRunId },
        });
        expect(delBusy.statusCode).toBe(409);
        expect(fs.existsSync(managedAHome)).toBe(true);
      } finally {
        stateA.sessions.delete(fakeSession);
      }

      // 4e. Refuse deleting a symlink/junction placed under codex-profiles
      const symlinkId = `codex-${randomUUID()}`;
      const symlinkTarget = path.join(root, 'outside-secret-dir');
      fs.mkdirSync(symlinkTarget, { recursive: true });
      fs.writeFileSync(path.join(symlinkTarget, 'keep.txt'), 'safe', 'utf8');
      const symlinkPath = path.join(root, 'codex-profiles', symlinkId);
      fs.symlinkSync(symlinkTarget, symlinkPath, process.platform === 'win32' ? 'junction' : 'dir');
      const delSymlink = await daemon.app.inject({
        method: 'POST',
        url: accountUrl,
        payload: { action: 'deleteManagedHome', instanceId: symlinkId, runId: freshRunId },
      });
      expect(delSymlink.statusCode).toBe(403);
      expect(fs.existsSync(path.join(symlinkTarget, 'keep.txt'))).toBe(true);
      fs.unlinkSync(symlinkPath);

      // 4f. Delete managedAHome cleanly once unconfigured and idle; Managed B and externalHome stay untouched
      const delOk = await daemon.app.inject({
        method: 'POST',
        url: accountUrl,
        payload: { action: 'deleteManagedHome', instanceId: managedIdA, runId: freshRunId },
      });
      expect(delOk.statusCode, delOk.body).toBe(200);
      expect(delOk.json().value).toEqual({ deleted: true, existed: true });
      expect(fs.existsSync(managedAHome)).toBe(false);
      expect(fs.existsSync(managedBHome)).toBe(true);
      expect(fs.existsSync(externalHome)).toBe(true);
    } finally {
      if (prevApiKey === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = prevApiKey;
      await daemon.stop();
    }
  }, 90_000);
});

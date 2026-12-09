// Live portable EXE acceptance & B4 -> B5 -> B4 rollback verification.
// Writes each run to a new subdirectory under the requested acceptance parent.
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { createAcceptanceWorkspace, stopAcceptanceProcess } from '../lib/exe-acceptance.mjs';

const WS = createRequire(new URL('../../packages/daemon/package.json', import.meta.url))('ws');

const b5Exe = process.argv[2] || 'D:/HarnessMate/b5-tmp/w3/HarnessMate-Desktop-B5-portable.exe';
const b4Exe = process.argv[3] || 'D:/HarnessMate/b4-tmp/w3/HarnessMate-Desktop-B4-portable.exe';
const acceptanceParent = process.argv[4] || 'D:/HarnessMate/b5-tmp/w3/acceptance';

if (!fs.existsSync(b5Exe)) throw new Error(`Missing B5 EXE: ${b5Exe}`);
if (!fs.existsSync(b4Exe)) throw new Error(`Missing B4 EXE: ${b4Exe}`);

const workspace = createAcceptanceWorkspace(acceptanceParent);
const accRoot = workspace.root;
const outFile = process.argv[5] || path.join(accRoot, 'exe-acceptance-summary.json');
console.log('Acceptance workspace:', accRoot);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sha256 = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

async function waitForHealth(apiPort, cdpPort, timeoutMs = 90_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const h = await fetch(`http://127.0.0.1:${apiPort}/api/v1/health`);
      if (h.ok) {
        if (!cdpPort) return;
        const t = await fetch(`http://127.0.0.1:${cdpPort}/json/list`);
        if (t.ok) {
          const list = await t.json();
          if (Array.isArray(list) && list.some((x) => x.type === 'page')) return;
        }
      }
    } catch {
      // retry
    }
    await sleep(400);
  }
  throw new Error(`Timed out waiting for EXE health (api=${apiPort}, cdp=${cdpPort})`);
}

async function cdpEval(cdpPort, expression) {
  const list = await fetch(`http://127.0.0.1:${cdpPort}/json/list`).then((r) => r.json());
  const target = list.find((t) => t.type === 'page');
  if (!target) throw new Error('No page target in CDP');
  const ws = new WS(target.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.once('open', res); ws.once('error', rej); });
  try {
    return await new Promise((res, rej) => {
      const timer = setTimeout(() => rej(new Error('CDP eval timeout')), 15_000);
      ws.on('message', (raw) => {
        const msg = JSON.parse(String(raw));
        if (msg.id === 1) {
          clearTimeout(timer);
          if (msg.error) rej(new Error(JSON.stringify(msg.error)));
          else if (msg.result?.exceptionDetails) rej(new Error(JSON.stringify(msg.result.exceptionDetails)));
          else res(msg.result?.result?.value);
        }
      });
      ws.send(JSON.stringify({
        id: 1,
        method: 'Runtime.evaluate',
        params: { expression, awaitPromise: true, returnByValue: true },
      }));
    });
  } finally {
    ws.close();
  }
}

async function launchExe({ exe, name, dataDir, apiPort, cdpPort }) {
  const runDir = path.dirname(dataDir);
  const userDataDir = path.join(runDir, `user-data-${name}`);
  const tempDir = path.join(runDir, `temp-${name}`);
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(userDataDir, { recursive: true });
  fs.mkdirSync(tempDir, { recursive: true });
  const args = ['--disable-gpu', `--user-data-dir=${userDataDir}`];
  if (cdpPort) args.push(`--remote-debugging-port=${cdpPort}`);
  const child = spawn(exe, args, {
    cwd: runDir,
    stdio: 'ignore',
    detached: false,
    env: {
      ...process.env,
      HARNESSMATE_DATA_DIR: dataDir,
      HARNESSMATE_PORT: String(apiPort),
      TEMP: tempDir,
      TMP: tempDir,
    },
  });
  const stop = async () => {
    stopAcceptanceProcess(child);
    await sleep(2000);
    for (const dir of [tempDir, userDataDir]) {
      try { workspace.removeOwnedChild(dir); }
      catch (error) { console.warn('Acceptance cleanup skipped:', error.message); }
    }
  };
  try {
    await waitForHealth(apiPort, cdpPort);
    await sleep(1500);
    return { pid: child.pid, base: `http://127.0.0.1:${apiPort}`, stop };
  } catch (error) {
    await stop();
    throw error;
  }
}

async function api(base, route, opts = {}) {
  const res = await fetch(base + route, {
    method: opts.method ?? (opts.body !== undefined ? 'POST' : 'GET'),
    headers: {
      ...(opts.body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(opts.headers ?? {}),
    },
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  let body = null;
  try { body = await res.json(); } catch { body = null; }
  return { status: res.status, ok: res.ok, body };
}

function assert(cond, msg) {
  if (!cond) throw new Error(`ASSERTION FAILED: ${msg}`);
}

const KERNEL_TABLES = [
  'capability_bindings',
  'component_schema_migrations',
  'plugin_global_permissions',
  'plugin_kv_storage',
  'plugin_permissions',
  'resource_owners',
];

const report = {
  generatedAt: new Date().toISOString(),
  b5Exe,
  b4Exe,
  checks: {},
};

// ── 1. Fresh Empty Composition + Recovery + Restore Default + Management Self-Disable + Remote ──
{
  console.log('\n[1/3] Testing Fresh Empty Composition, Recovery, Remote Decoupling & remote-lite on real B5 EXE...');
  const caseDir = path.join(accRoot, 'fresh-empty');
  const dataDir = path.join(caseDir, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'profile.json'), JSON.stringify({ bundles: [] }, null, 2));
  fs.writeFileSync(path.join(dataDir, 'patch.yml'), '[]\n');

  const inst = await launchExe({ exe: b5Exe, name: 'b5-empty', dataDir, apiPort: 14911, cdpPort: 19311 });
  try {
    const diag = await api(inst.base, '/api/v1/diagnostics/kernel');
    assert(diag.status === 200, 'diagnostics/kernel should be 200');
    assert(diag.body.emptyComposition === true, 'emptyComposition must be true');
    const sortedTables = [...diag.body.tables].sort();
    assert(JSON.stringify(sortedTables) === JSON.stringify(KERNEL_TABLES), `Expected only 6 KERNEL_TABLES, got ${JSON.stringify(sortedTables)}`);
    assert(diag.body.loadedInProcessEntries.length === 0, `Expected 0 in-process entries, got ${diag.body.loadedInProcessEntries.length}`);
    assert(diag.body.activeIsolatedInstances.length === 0, `Expected 0 isolated instances, got ${diag.body.activeIsolatedInstances.length}`);
    assert(diag.body.authProviders.length === 0, 'Expected 0 authProviders');
    assert(diag.body.httpRoutes.length === 0, 'Expected 0 httpRoutes');

    const sess404 = await api(inst.base, '/api/v1/sessions');
    assert(sess404.status === 404, `Expected 404 on /api/v1/sessions in empty composition, got ${sess404.status}`);

    const recoveryText = await cdpEval(19311, 'document.body.innerText');
    assert(
      recoveryText.includes('恢复') || recoveryText.includes('Recovery') || recoveryText.includes('application.view.v1'),
      `Expected KernelRecoveryView text, got: ${recoveryText.slice(0, 200)}`,
    );

    // Restore default composition
    const restoreRes = await api(inst.base, '/api/v1/plugins/composition/restore', { body: { source: 'builtin' } });
    assert(restoreRes.status === 200, `Restore builtin failed: ${restoreRes.status}`);
    await sleep(1500);
    const sessionsOk = await api(inst.base, '/api/v1/sessions');
    assert(sessionsOk.status === 200, `Expected 200 on /api/v1/sessions after restore, got ${sessionsOk.status}`);

    // Management self-disable & recovery
    const disMgmt = await api(inst.base, '/api/v1/plugins/hm.plugin.management-default', {
      method: 'PATCH',
      body: { enabled: false },
    });
    assert(disMgmt.status === 200, 'Disabling management-default failed');
    const reEnableMgmt = await api(inst.base, '/api/v1/plugins/hm.plugin.management-default', {
      method: 'PATCH',
      body: { enabled: true },
    });
    assert(reEnableMgmt.status === 200, 'Re-enabling management-default failed');

    // Remote pairing + loopback anti-masking + WS drop on revoke + disable core.remote-mobile
    const cfg = JSON.parse(fs.readFileSync(path.join(dataDir, 'config.json'), 'utf8'));
    const pairCreate = await api(inst.base, '/api/v1/pair/create', { method: 'POST' });
    assert(pairCreate.status === 200, 'pair/create failed');
    const code = pairCreate.body.activePairing.code;
    const pairEx = await api(inst.base, '/api/v1/pair/exchange', {
      body: { pairingCode: code, deviceName: 'LiveExePhone', platform: 'android' },
    });
    assert(pairEx.status === 201, 'pair/exchange failed');
    const token = pairEx.body.token;
    const deviceId = pairEx.body.device.id;
    assert(!JSON.stringify(pairEx.body).includes(cfg.localToken), 'localToken leaked in pair/exchange!');

    // Invalid Bearer token on loopback MUST return 401 (never masked by loopback auto-auth!)
    const bogusAuth = await api(inst.base, '/api/v1/sessions', {
      headers: { Authorization: 'Bearer hmd_invalid_bogus_token' },
    });
    assert(bogusAuth.status === 401, `Loopback masked invalid bearer token! Got ${bogusAuth.status}`);

    // Valid device token works on /api/v1/sessions and WS
    const devSess = await api(inst.base, '/api/v1/sessions', {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert(devSess.status === 200, `Valid device token failed: ${devSess.status}`);

    const ws = new WS(`ws://127.0.0.1:14911/api/v1/ws`, { headers: { Authorization: `Bearer ${token}` } });
    await new Promise((res, rej) => { ws.once('open', res); ws.once('error', rej); });
    const closePromise = new Promise((res) => ws.once('close', (c) => res(c)));
    const revRes = await api(inst.base, `/api/v1/remote/devices/${deviceId}`, { method: 'DELETE' });
    assert(revRes.status === 200, 'revoke device failed');
    const closeCode = await closePromise;
    assert(closeCode === 4001, `Expected WS close 4001 on revoke, got ${closeCode}`);

    const revokedAfter = await api(inst.base, '/api/v1/sessions', {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert(revokedAfter.status === 401, `Revoked token still worked on loopback! Got ${revokedAfter.status}`);

    // Disable core.remote-mobile -> remote routes 404, local desktop still 200
    await api(inst.base, '/api/v1/plugins/core.remote-mobile', { method: 'PATCH', body: { enabled: false } });
    const remoteGone = await api(inst.base, '/api/v1/remote/status');
    assert(remoteGone.status === 404, `Expected 404 after disabling remote-mobile, got ${remoteGone.status}`);
    const localStillOk = await api(inst.base, '/api/v1/sessions');
    assert(localStillOk.status === 200, 'Local sessions broke after disabling remote-mobile');

    // External remote-lite install & substitution
    const remoteLiteDir = path.resolve('plugins/examples/hm.plugin.remote-lite');
    const prev = await api(inst.base, '/api/v1/plugins/preview', { body: { mode: 'local_dir', dirPath: remoteLiteDir } });
    assert(prev.status === 200, 'remote-lite preview failed');
    const instLite = await api(inst.base, '/api/v1/plugins/install', {
      body: { mode: 'local_dir', dirPath: remoteLiteDir, trustCode: true, expectedDigest: prev.body.digest },
    });
    assert(instLite.status === 201, `remote-lite install failed: ${instLite.status} ${JSON.stringify(instLite.body)}`);
    for (const cap of prev.body.manifest.permissions) {
      await api(inst.base, '/api/v1/plugins/hm.plugin.remote-lite/permissions', {
        method: 'PUT',
        body: { workspaceId: '__global__', digest: prev.body.digest, capability: cap, granted: true },
      });
    }
    await api(inst.base, '/api/v1/plugins/composition/bindings', {
      method: 'PUT',
      body: { contract: 'remote.access.v1', instanceId: 'hm.plugin.remote-lite' },
    });
    const litePair = await api(inst.base, '/api/v1/plugin-instances/hm.plugin.remote-lite/routes/pair/create', { method: 'POST' });
    assert(litePair.status === 200, `remote-lite pair/create failed: ${litePair.status}`);
    const liteEx = await api(inst.base, '/api/v1/plugin-instances/hm.plugin.remote-lite/routes/pair/exchange', {
      body: { pairingCode: litePair.body.activePairing.code, deviceName: 'LiteExePhone', platform: 'ios' },
    });
    assert(liteEx.status === 201 && String(liteEx.body.token).startsWith('hmrl_'), 'remote-lite exchange failed');
    const liteSync = await api(inst.base, '/api/v1/plugin-instances/hm.plugin.remote-lite/routes/sync/sessions', {
      headers: { Authorization: `Bearer ${liteEx.body.token}` },
    });
    assert(liteSync.status === 200 && liteSync.body.principalKind === 'device', 'remote-lite sync/sessions failed');

    report.checks.freshEmptyAndRemote = {
      pass: true,
      emptyTables: sortedTables,
      emptyLoadedEntries: diag.body.loadedInProcessEntries.length,
      emptyIsolatedInstances: diag.body.activeIsolatedInstances.length,
      recoveryViewRendered: true,
      restoredDefault: true,
      managementSelfDisableRecovered: true,
      loopbackAntiMasking401: true,
      revokeWsCloseCode: closeCode,
      remoteDisabledLocalHealthy: true,
      remoteLiteSubstitutedAndVerified: true,
    };
    console.log('[1/3] PASS:', JSON.stringify(report.checks.freshEmptyAndRemote));
  } finally {
    await inst.stop();
  }
}

// ── 2. Existing DB + Empty Composition + Bad Shell Entry Recovery ──
{
  console.log('\n[2/3] Testing Existing DB Empty Composition & Bad Shell Entry Recovery on real B5 EXE...');
  const caseDir = path.join(accRoot, 'existing-empty');
  const dataDir = path.join(caseDir, 'data');
  const wsDir = path.join(caseDir, 'ws');
  fs.mkdirSync(wsDir, { recursive: true });

  let savedSessionId = '';
  // Step A: Boot default, create workspace + session
  const inst1 = await launchExe({ exe: b5Exe, name: 'b5-seed', dataDir, apiPort: 14912 });
  try {
    const ws = await api(inst1.base, '/api/v1/workspaces', { body: { rootPath: wsDir, name: 'ExistingWS' } });
    assert(ws.status === 201 || ws.status === 200, 'create ws failed');
    const sess = await api(inst1.base, '/api/v1/sessions', {
      body: { workspaceId: ws.body.workspace.id, harnessId: 'codex', title: 'ExistingPreserveTitle', permissionMode: 'manual' },
    });
    assert(sess.status === 201 || sess.status === 200, 'create session failed');
    savedSessionId = sess.body.session.id;
  } finally {
    await inst1.stop();
  }

  // Step B: Switch to empty composition & reboot B5 EXE
  fs.writeFileSync(path.join(dataDir, 'profile.json'), JSON.stringify({ bundles: [] }, null, 2));
  fs.writeFileSync(path.join(dataDir, 'patch.yml'), '[]\n');

  const inst2 = await launchExe({ exe: b5Exe, name: 'b5-existing-empty', dataDir, apiPort: 14912, cdpPort: 19313 });
  try {
    const diag = await api(inst2.base, '/api/v1/diagnostics/kernel');
    assert(diag.body.emptyComposition === true, 'existing DB emptyComposition must be true');
    assert(diag.body.loadedInProcessEntries.length === 0, 'existing DB empty must load 0 in-process entries');
    assert(diag.body.activeIsolatedInstances.length === 0, 'existing DB empty must spawn 0 isolated instances');
    assert(diag.body.tables.includes('sessions'), 'existing DB sessions table must be preserved');

    // Restore builtin -> original session still intact
    await api(inst2.base, '/api/v1/plugins/composition/restore', { body: { source: 'builtin' } });
    await sleep(1500);
    const got = await api(inst2.base, `/api/v1/sessions/${savedSessionId}`);
    assert(got.status === 200 && got.body.session.title === 'ExistingPreserveTitle', 'Original session lost after empty->restore!');

    // Bad application.view.v1 entry -> KernelRecoveryView renders -> restore builtin recovers!
    await api(inst2.base, '/api/v1/plugins/composition/bindings', {
      method: 'PUT',
      body: { contract: 'application.view.v1', instanceId: 'broken.nonexistent.shell' },
    });
    await cdpEval(19313, 'location.reload()');
    await sleep(2500);
    const badText = await cdpEval(19313, 'document.body.innerText');
    assert(
      badText.includes('恢复') || badText.includes('Recovery') || badText.includes('application.view.v1'),
      `Bad shell entry did not enter KernelRecoveryView: ${badText.slice(0, 200)}`,
    );
    await api(inst2.base, '/api/v1/plugins/composition/restore', { body: { source: 'builtin' } });

    report.checks.existingDbEmptyAndBadEntry = {
      pass: true,
      savedSessionId,
      existingTablesPreservedCount: diag.body.tables.length,
      emptyLoadedEntries: diag.body.loadedInProcessEntries.length,
      emptyIsolatedInstances: diag.body.activeIsolatedInstances.length,
      sessionPreservedAfterRestore: true,
      badEntryEnteredRecoveryAndRestored: true,
    };
    console.log('[2/3] PASS:', JSON.stringify(report.checks.existingDbEmptyAndBadEntry));
  } finally {
    await inst2.stop();
  }
}

// ── 3. Real B4 EXE -> Copy -> Real B5 EXE new writes -> Real B4 EXE read-back ──
{
  console.log('\n[3/3] Testing Real B4 -> Copy -> Real B5 writes -> Real B4 read-back...');
  const seedDir = path.join(accRoot, 'b4-seed');
  const seedData = path.join(seedDir, 'data');
  const wsDir = path.join(accRoot, 'b4-b5-workspace');
  fs.mkdirSync(wsDir, { recursive: true });

  let b4WsId = '';
  let b4SessionId = '';
  let b4RuleId = '';
  let b4DeviceId = '';

  // Step A: Launch REAL B4 portable EXE and create seed data
  const instB4Seed = await launchExe({ exe: b4Exe, name: 'b4-seed', dataDir: seedData, apiPort: 14914 });
  try {
    const ws = await api(instB4Seed.base, '/api/v1/workspaces', { body: { rootPath: wsDir, name: 'B4SeedRepo' } });
    assert(ws.ok, `B4 create workspace failed: ${ws.status}`);
    b4WsId = ws.body.workspace.id;

    const sess = await api(instB4Seed.base, '/api/v1/sessions', {
      body: { workspaceId: b4WsId, harnessId: 'codex', title: 'B4 Original Session', permissionMode: 'manual' },
    });
    assert(sess.ok, `B4 create session failed: ${sess.status}`);
    b4SessionId = sess.body.session.id;

    const rule = await api(instB4Seed.base, '/api/v1/approval-center/rules', {
      body: {
        name: 'B4 Original Rule',
        pattern: 'echo b4-safe',
        severity: 'high',
        target: 'command',
        reason: 'B4 rollback seed rule',
        enabled: true,
      },
    });
    assert(rule.ok && rule.body?.rule?.id, `B4 create rule failed: ${rule.status} ${JSON.stringify(rule.body)}`);
    b4RuleId = rule.body.rule.id;

    const pair = await api(instB4Seed.base, '/api/v1/pair/create', { method: 'POST' });
    if (pair.ok && pair.body?.activePairing?.code) {
      const ex = await api(instB4Seed.base, '/api/v1/pair/exchange', {
        body: { pairingCode: pair.body.activePairing.code, deviceName: 'B4SeedPhone', platform: 'android' },
      });
      if (ex.ok && ex.body?.device?.id) b4DeviceId = ex.body.device.id;
    }
  } finally {
    await instB4Seed.stop();
  }

  const seedDbPath = path.join(seedData, 'harnessmate.db');
  const seedDbHashBefore = sha256(seedDbPath);

  // Copy seedData to isolated b4-to-b5-copy/data (never mutate original seed!)
  const copyDir = path.join(accRoot, 'b4-to-b5-copy');
  const copyData = path.join(copyDir, 'data');
  fs.cpSync(seedData, copyData, { recursive: true });

  let b5SessionId = '';
  let b5RuleId = '';
  let b5DeviceId = '';

  // Step B: Launch REAL B5 portable EXE on the copy, verify B4 data, write NEW B5 data
  const instB5 = await launchExe({ exe: b5Exe, name: 'b5-upgrade', dataDir: copyData, apiPort: 14914 });
  try {
    const oldSess = await api(instB5.base, `/api/v1/sessions/${b4SessionId}`);
    assert(oldSess.status === 200 && oldSess.body.session.title === 'B4 Original Session', 'B5 failed to read B4 session!');

    // Write NEW B5 session with events via import-bundle
    const imp = await api(instB5.base, '/api/v1/sessions/import-bundle', {
      body: {
        workspaceId: b4WsId,
        bundle: {
          bundleVersion: 2,
          exportedAt: Date.now(),
          redacted: false,
          session: {
            originalId: 'b5-new-session-orig',
            title: 'B5 New Written Session',
            harnessId: 'codex',
            harnessKind: 'codex',
            model: 'gpt-5',
            permissionMode: 'manual',
            cwd: wsDir,
            createdAt: Date.now() - 2000,
            updatedAt: Date.now(),
            participatingHarnesses: ['codex'],
          },
          items: [],
          events: [
            { seq: 1, type: 'turn.started', turnId: 'b5-t1', createdAt: Date.now() - 1500, payload: {} },
            { seq: 2, type: 'message.user', turnId: 'b5-t1', createdAt: Date.now() - 1400, payload: { text: 'B5 rollback check prompt' } },
            { seq: 3, type: 'message.assistant.completed', turnId: 'b5-t1', createdAt: Date.now() - 1200, payload: { text: 'B5 rollback check answer' } },
            { seq: 4, type: 'turn.completed', turnId: 'b5-t1', createdAt: Date.now() - 1000, payload: {} },
          ],
        },
      },
    });
    assert(imp.ok, `B5 import-bundle failed: ${imp.status} ${JSON.stringify(imp.body)}`);
    b5SessionId = imp.body.session.id;

    // Write NEW B5 workspace binding
    const bindRes = await api(instB5.base, `/api/v1/workspaces/${b4WsId}/bindings`, {
      method: 'PUT',
      body: { contract: 'browser.v1', instanceId: 'hm.plugin.browser-desktop' },
    });
    assert(bindRes.ok, `B5 workspace binding failed: ${bindRes.status}`);

    // Write NEW B5 custom risk rule
    const ruleRes = await api(instB5.base, '/api/v1/approval-center/rules', {
      body: {
        name: 'B5 New Rule',
        pattern: 'echo b5-check',
        severity: 'high',
        target: 'command',
        reason: 'B5 rollback written rule',
        enabled: true,
      },
    });
    assert(ruleRes.ok && ruleRes.body?.rule?.id, `B5 create rule failed: ${ruleRes.status} ${JSON.stringify(ruleRes.body)}`);
    b5RuleId = ruleRes.body.rule.id;

    // Pair NEW B5 remote device
    const pair = await api(instB5.base, '/api/v1/pair/create', { method: 'POST' });
    assert(pair.ok, 'B5 pair/create failed');
    const ex = await api(instB5.base, '/api/v1/pair/exchange', {
      body: { pairingCode: pair.body.activePairing.code, deviceName: 'B5NewPhone', platform: 'ios' },
    });
    assert(ex.ok, 'B5 pair/exchange failed');
    b5DeviceId = ex.body.device.id;
  } finally {
    await instB5.stop();
  }

  // Step C: Launch REAL B4 portable EXE on that EXACT SAME copy and verify read-back!
  const instB4Back = await launchExe({ exe: b4Exe, name: 'b4-rollback', dataDir: copyData, apiPort: 14914 });
  try {
    const readB4Sess = await api(instB4Back.base, `/api/v1/sessions/${b4SessionId}`);
    assert(readB4Sess.status === 200 && readB4Sess.body.session.title === 'B4 Original Session', 'B4 rollback lost B4 session!');

    const readB5Sess = await api(instB4Back.base, `/api/v1/sessions/${b5SessionId}`);
    assert(readB5Sess.status === 200 && readB5Sess.body.session.title === 'B5 New Written Session', `B4 rollback failed to read B5 session: ${readB5Sess.status}`);

    const readB5Events = await api(instB4Back.base, `/api/v1/sessions/${b5SessionId}/events`);
    assert(readB5Events.status === 200 && readB5Events.body.events.length >= 4, `B4 rollback failed to read B5 events: ${readB5Events.body?.events?.length}`);
    assert(
      readB5Events.body.events.some((e) => String(e.payload?.text || '').includes('B5 rollback check prompt')) &&
        readB5Events.body.events.some((e) => String(e.payload?.text || '').includes('B5 rollback check answer')),
      'B4 rollback event content mismatch',
    );

    const readBindings = await api(instB4Back.base, `/api/v1/workspaces/${b4WsId}/bindings`);
    assert(readBindings.status === 200, 'B4 rollback failed to read workspace bindings');
    const hasBinding = (readBindings.body.bindings || []).some((b) => b.contract === 'browser.v1');
    assert(hasBinding, 'B4 rollback did not see B5 workspace binding');

    const readRemote = await api(instB4Back.base, '/api/v1/remote/status');
    assert(readRemote.status === 200, 'B4 rollback failed to read remote status');
    const devices = readRemote.body.pairedDevices || [];
    const sawB4Dev = !b4DeviceId || devices.some((d) => d.id === b4DeviceId);
    const sawB5Dev = devices.some((d) => d.id === b5DeviceId && d.deviceName === 'B5NewPhone');
    assert(sawB4Dev && sawB5Dev, `B4 rollback device mismatch: sawB4=${sawB4Dev}, sawB5=${sawB5Dev}`);

    const rules = await api(instB4Back.base, '/api/v1/approval-center/rules');
    assert(rules.status === 200, `B4 rollback list rules failed: ${rules.status}`);
    const sawB4Rule = (rules.body?.rules || []).some((r) => r.id === b4RuleId && r.name === 'B4 Original Rule');
    const sawB5Rule = (rules.body?.rules || []).some((r) => r.id === b5RuleId && r.name === 'B5 New Rule');
    assert(sawB4Rule && sawB5Rule, `B4 rollback rule mismatch: sawB4=${sawB4Rule}, sawB5=${sawB5Rule}`);

    const seedDbHashAfter = sha256(seedDbPath);
    assert(seedDbHashBefore === seedDbHashAfter, 'Original B4 seed DB was mutated!');

    report.checks.b4ToB5ToB4Rollback = {
      pass: true,
      seedDbUnmodifiedSha256: seedDbHashAfter,
      b4SessionId,
      b5SessionId,
      b5EventsReadBackCount: readB5Events.body.events.length,
      b5WorkspaceBindingReadBack: hasBinding,
      b4DeviceId,
      b5DeviceId,
      b5DeviceReadBackByB4: sawB5Dev,
      b4RuleId: b4RuleId || null,
      b5RuleId: b5RuleId || null,
      b5RuleReadBackByB4: sawB5Rule,
    };
    console.log('[3/3] PASS:', JSON.stringify(report.checks.b4ToB5ToB4Rollback));
  } finally {
    await instB4Back.stop();
  }
}

fs.mkdirSync(path.dirname(outFile), { recursive: true });
fs.writeFileSync(outFile, JSON.stringify(report, null, 2), 'utf8');
console.log('\nALL LIVE EXE ACCEPTANCE & B4 ROLLBACK CHECKS PASSED:', outFile);
process.exit(0);

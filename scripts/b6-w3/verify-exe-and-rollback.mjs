// Live B6 portable EXE standalone acceptance & B5 -> B6 -> real B5 data-copy rollback verification.
// Writes each run to a new subdirectory under the requested acceptance parent.
import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { createAcceptanceWorkspace, stopAcceptanceProcess } from '../lib/exe-acceptance.mjs';

const WS = createRequire(new URL('../../packages/daemon/package.json', import.meta.url))('ws');

const b6Exe = process.argv[2] || 'D:/HarnessMate/b6-tmp/w3/HarnessMate-Desktop-B6-portable.exe';
const b5Exe = process.argv[3] || 'D:/HarnessMate/b5-tmp/w3/HarnessMate-Desktop-B5-portable.exe';
const acceptanceParent = process.argv[4] || 'D:/HarnessMate/b6-tmp/w3/acceptance';

if (!fs.existsSync(b6Exe)) throw new Error(`Missing B6 EXE: ${b6Exe}`);
if (!fs.existsSync(b5Exe)) throw new Error(`Missing B5 EXE: ${b5Exe}`);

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

function initGitWorkspace(dir) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'README.md'), '# B5-B6 Rollback Test Repo\n', 'utf8');
  execFileSync('git', ['init'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'b6-test@harnessmate.local'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'HarnessMate B6 Test'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['add', 'README.md'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init seed commit'], { cwd: dir, stdio: 'ignore' });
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
  b6Exe,
  b6ExeBytes: fs.statSync(b6Exe).size,
  b6ExeSha256: sha256(b6Exe),
  b5Exe,
  b5ExeBytes: fs.statSync(b5Exe).size,
  b5ExeSha256: sha256(b5Exe),
  checks: {},
};

// ── 1. Standalone B6 EXE: Fresh Empty Composition (6 tables) -> Restore Default -> Dual Data Providers ──
{
  console.log('\n[1/2] Testing Standalone B6 EXE: Fresh Empty Composition, Restore Default & Dual Data Providers...');
  const caseDir = path.join(accRoot, 'standalone-b6');
  const dataDir = path.join(caseDir, 'data');
  const wsDefaultDir = path.join(caseDir, 'ws-default');
  const wsJsonDir = path.join(caseDir, 'ws-json');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(wsDefaultDir, { recursive: true });
  fs.mkdirSync(wsJsonDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'profile.json'), JSON.stringify({ bundles: [] }, null, 2));
  fs.writeFileSync(path.join(dataDir, 'patch.yml'), '[]\n');

  const inst = await launchExe({ exe: b6Exe, name: 'b6-standalone', dataDir, apiPort: 14931, cdpPort: 19331 });
  try {
    const diag = await api(inst.base, '/api/v1/diagnostics/kernel');
    assert(diag.status === 200, `diagnostics/kernel failed: ${diag.status}`);
    assert(diag.body.emptyComposition === true, 'emptyComposition must be true');
    const sortedTables = [...diag.body.tables].sort();
    assert(JSON.stringify(sortedTables) === JSON.stringify(KERNEL_TABLES), `Expected 6 kernel tables, got ${JSON.stringify(sortedTables)}`);
    assert(diag.body.loadedInProcessEntries.length === 0, 'Expected 0 in-process entries');
    assert(diag.body.activeIsolatedInstances.length === 0, 'Expected 0 isolated instances');
    assert(diag.body.authProviders.length === 0, 'Expected 0 authProviders');
    assert(diag.body.httpRoutes.length === 0, 'Expected 0 httpRoutes');
    assert((await api(inst.base, '/api/v1/sessions')).status === 404, 'Expected 404 on /api/v1/sessions in empty composition');

    const recoveryText = await cdpEval(19331, 'document.body.innerText');
    assert(
      recoveryText.includes('恢复') || recoveryText.includes('Recovery') || recoveryText.includes('application.view.v1'),
      `Expected KernelRecoveryView text, got: ${recoveryText.slice(0, 200)}`,
    );

    // Restore default composition
    const restoreRes = await api(inst.base, '/api/v1/plugins/composition/restore', { body: { source: 'builtin' } });
    assert(restoreRes.status === 200, `Restore builtin failed: ${restoreRes.status}`);
    await sleep(1500);
    assert((await api(inst.base, '/api/v1/sessions')).status === 200, 'Expected 200 on /api/v1/sessions after restore');

    // Install external isolated JSON data provider & verify dual workspaces + disable default without impacting external!
    const jsonDir = path.resolve('plugins/examples/hm.plugin.session-data-json');
    const prev = await api(inst.base, '/api/v1/plugins/preview', { body: { mode: 'local_dir', dirPath: jsonDir } });
    assert(prev.status === 200, `session-data-json preview failed: ${prev.status}`);
    const installRes = await api(inst.base, '/api/v1/plugins/install', {
      body: {
        mode: 'local_dir',
        dirPath: jsonDir,
        trustCode: true,
        expectedDigest: prev.body.digest,
        expectedInstalledDigest: prev.body.installedDigest,
      },
    });
    assert(installRes.status === 201, `session-data-json install failed: ${installRes.status} ${JSON.stringify(installRes.body)}`);

    const wsA = await api(inst.base, '/api/v1/workspaces', {
      body: { rootPath: wsDefaultDir, name: 'ExeDefaultWS', dataInstanceId: 'hm.plugin.session-data-default' },
    });
    assert(wsA.ok, `Create default workspace failed: ${wsA.status}`);
    const wsB = await api(inst.base, '/api/v1/workspaces', {
      body: { rootPath: wsJsonDir, name: 'ExeExternalJsonWS', dataInstanceId: 'hm.plugin.session-data-json' },
    });
    assert(wsB.ok, `Create external JSON workspace failed: ${wsB.status} ${JSON.stringify(wsB.body)}`);

    const sessA = await api(inst.base, '/api/v1/sessions', {
      body: { workspaceId: wsA.body.workspace.id, harnessId: 'codex', title: 'Exe SQLite Session', permissionMode: 'manual' },
    });
    assert(sessA.ok, `Create SQLite session failed: ${sessA.status}`);
    const sessB = await api(inst.base, '/api/v1/sessions', {
      body: { workspaceId: wsB.body.workspace.id, harnessId: 'codex', title: 'Exe External JSON Session', permissionMode: 'manual' },
    });
    assert(sessB.ok, `Create external JSON session failed: ${sessB.status} ${JSON.stringify(sessB.body)}`);

    // Disable default SQLite provider -> external JSON session MUST remain readable, SQLite session MUST fail cleanly!
    const disDefault = await api(inst.base, '/api/v1/plugins/hm.plugin.session-data-default', {
      method: 'PATCH',
      body: { enabled: false },
    });
    assert(disDefault.status === 200, `Disable default data provider failed: ${disDefault.status}`);

    const readBWhileDefaultOff = await api(inst.base, `/api/v1/sessions/${sessB.body.session.id}`);
    assert(
      readBWhileDefaultOff.status === 200 && readBWhileDefaultOff.body.session.title === 'Exe External JSON Session',
      `External JSON session broke when default provider disabled: ${readBWhileDefaultOff.status} ${JSON.stringify(readBWhileDefaultOff.body)}`,
    );
    const readAWhileDefaultOff = await api(inst.base, `/api/v1/sessions/${sessA.body.session.id}`);
    assert(readAWhileDefaultOff.status >= 400, `Default SQLite session unexpectedly readable while disabled: ${readAWhileDefaultOff.status}`);

    // Re-enable default provider -> SQLite session returns intact
    await api(inst.base, '/api/v1/plugins/hm.plugin.session-data-default', { method: 'PATCH', body: { enabled: true } });
    const readAAfterReenable = await api(inst.base, `/api/v1/sessions/${sessA.body.session.id}`);
    assert(readAAfterReenable.status === 200 && readAAfterReenable.body.session.title === 'Exe SQLite Session', 'Default session did not recover');

    const jsonDataFile = path.join(dataDir, 'plugin-data', 'hm.plugin.session-data-json', 'hm.plugin.session-data-json.store.json');
    assert(fs.existsSync(jsonDataFile), `External JSON file missing at ${jsonDataFile}`);

    report.checks.standaloneB6AndDualProviders = {
      pass: true,
      emptyTables: sortedTables,
      emptyLoadedEntries: diag.body.loadedInProcessEntries.length,
      emptyIsolatedInstances: diag.body.activeIsolatedInstances.length,
      recoveryViewRendered: true,
      restoredDefault: true,
      externalJsonWorkspaceId: wsB.body.workspace.id,
      externalJsonSessionId: sessB.body.session.id,
      externalJsonFileExists: true,
      externalHealthyWhileDefaultDisabled: true,
      defaultBlockedWhileDisabledStatus: readAWhileDefaultOff.status,
      defaultRecoveredAfterReenable: true,
    };
    console.log('[1/2] PASS:', JSON.stringify(report.checks.standaloneB6AndDualProviders));
  } finally {
    await inst.stop();
  }
}

// ── 2. Real B5 EXE Seed -> Copy -> Real B6 EXE New Writes -> Real B5 EXE Read-Back ──
{
  console.log('\n[2/2] Testing Real B5 Seed -> Copy -> Real B6 Writes -> Real B5 Read-Back...');
  const seedDir = path.join(accRoot, 'b5-seed');
  const seedData = path.join(seedDir, 'data');
  const wsDir = path.join(accRoot, 'b5-b6-git-workspace');
  initGitWorkspace(wsDir);

  let b5WsId = '';
  let b5SessionId = '';
  let b5RuleId = '';
  let b5DeviceId = '';

  // Step A: Launch REAL B5 portable EXE and create seed data
  const instB5Seed = await launchExe({ exe: b5Exe, name: 'b5-seed', dataDir: seedData, apiPort: 14932 });
  try {
    const ws = await api(instB5Seed.base, '/api/v1/workspaces', { body: { rootPath: wsDir, name: 'B5SeedGitRepo' } });
    assert(ws.ok, `B5 create workspace failed: ${ws.status}`);
    b5WsId = ws.body.workspace.id;

    const sess = await api(instB5Seed.base, '/api/v1/sessions', {
      body: { workspaceId: b5WsId, harnessId: 'codex', title: 'B5 Seed Session', permissionMode: 'manual' },
    });
    assert(sess.ok, `B5 create session failed: ${sess.status}`);
    b5SessionId = sess.body.session.id;

    const rule = await api(instB5Seed.base, '/api/v1/approval-center/rules', {
      body: {
        name: 'B5 Seed Rule',
        pattern: 'echo b5-seed-safe',
        severity: 'high',
        target: 'command',
        reason: 'B5 rollback seed rule',
        enabled: true,
      },
    });
    assert(rule.ok && rule.body?.rule?.id, `B5 create rule failed: ${rule.status} ${JSON.stringify(rule.body)}`);
    b5RuleId = rule.body.rule.id;

    const pair = await api(instB5Seed.base, '/api/v1/pair/create', { method: 'POST' });
    assert(pair.ok && pair.body?.activePairing?.code, 'B5 pair/create failed');
    const ex = await api(instB5Seed.base, '/api/v1/pair/exchange', {
      body: { pairingCode: pair.body.activePairing.code, deviceName: 'B5SeedPhone', platform: 'android' },
    });
    assert(ex.ok && ex.body?.device?.id, 'B5 pair/exchange failed');
    b5DeviceId = ex.body.device.id;
  } finally {
    await instB5Seed.stop();
  }

  const seedDbPath = path.join(seedData, 'harnessmate.db');
  const seedDbHashBefore = sha256(seedDbPath);

  // Copy seedData to isolated working copy (original seed is NEVER modified!)
  const copyDir = path.join(accRoot, 'b5-to-b6-copy');
  const copyData = path.join(copyDir, 'data');
  fs.cpSync(seedData, copyData, { recursive: true });

  let b6SessionId = '';
  let b6RuleId = '';
  let b6DeviceId = '';
  let b6CheckpointId = '';
  let b6LedgerGoal = 'B6 rollback verification goal';

  // Step B: Launch REAL B6 portable EXE on copy, verify B5 seed, write NEW B6 records across domains
  const instB6 = await launchExe({ exe: b6Exe, name: 'b6-upgrade', dataDir: copyData, apiPort: 14932 });
  try {
    const oldSess = await api(instB6.base, `/api/v1/sessions/${b5SessionId}`);
    assert(oldSess.status === 200 && oldSess.body.session.title === 'B5 Seed Session', 'B6 failed to read B5 seed session!');

    // 1. Write NEW B6 session + events + turn items (blocks) + harness binding via import-bundle
    const now = Date.now();
    const imp = await api(instB6.base, '/api/v1/sessions/import-bundle', {
      body: {
        workspaceId: b5WsId,
        bundle: {
          bundleVersion: 2,
          exportedAt: now,
          redacted: false,
          session: {
            originalId: 'b6-new-session-orig',
            title: 'B6 New Written Session',
            harnessId: 'codex',
            harnessKind: 'codex',
            model: 'gpt-5',
            permissionMode: 'manual',
            cwd: wsDir,
            createdAt: now - 3000,
            updatedAt: now,
            participatingHarnesses: ['codex'],
          },
          items: [
            {
              itemId: 'b6-item-user-1',
              schemaVersion: 2,
              sessionId: 'b6-new-session-orig',
              turnId: 'b6-t1',
              seq: 2,
              instanceId: 'codex',
              driverId: 'codex',
              blockType: 'user_message',
              status: 'completed',
              title: 'User prompt block',
              textBody: 'B6 turn block user prompt',
              payload: { text: 'B6 turn block user prompt' },
              createdAt: now - 2500,
              updatedAt: now - 2500,
            },
            {
              itemId: 'b6-item-asst-1',
              schemaVersion: 2,
              sessionId: 'b6-new-session-orig',
              turnId: 'b6-t1',
              seq: 3,
              instanceId: 'codex',
              driverId: 'codex',
              blockType: 'assistant_message',
              status: 'completed',
              title: 'Assistant reply block',
              textBody: 'B6 turn block assistant reply',
              payload: { text: 'B6 turn block assistant reply' },
              createdAt: now - 2000,
              updatedAt: now - 2000,
            },
          ],
          events: [
            { seq: 1, type: 'turn.started', turnId: 'b6-t1', createdAt: now - 2600, payload: {} },
            { seq: 2, type: 'message.user', turnId: 'b6-t1', createdAt: now - 2500, payload: { text: 'B6 rollback check prompt' } },
            { seq: 3, type: 'message.assistant.completed', turnId: 'b6-t1', createdAt: now - 2000, payload: { text: 'B6 rollback check answer' } },
            { seq: 4, type: 'turn.completed', turnId: 'b6-t1', createdAt: now - 1500, payload: {} },
          ],
        },
      },
    });
    assert(imp.ok, `B6 import-bundle failed: ${imp.status} ${JSON.stringify(imp.body)}`);
    b6SessionId = imp.body.session.id;

    // 2. Write NEW B6 workspace capability binding
    const bindRes = await api(instB6.base, `/api/v1/workspaces/${b5WsId}/bindings`, {
      method: 'PUT',
      body: { contract: 'browser.v1', instanceId: 'hm.plugin.browser-desktop' },
    });
    assert(bindRes.ok, `B6 workspace binding failed: ${bindRes.status}`);

    // 3. Write NEW B6 task ledger record
    const ledgerRes = await api(instB6.base, `/api/v1/sessions/${b6SessionId}/task-state`, {
      method: 'PUT',
      body: {
        objective: b6LedgerGoal,
        decisions: ['B6 decoupled domain repositories'],
      },
    });
    assert(ledgerRes.ok, `B6 task-state update failed: ${ledgerRes.status} ${JSON.stringify(ledgerRes.body)}`);

    // 4. Write NEW B6 approval center rule
    const ruleRes = await api(instB6.base, '/api/v1/approval-center/rules', {
      body: {
        name: 'B6 New Approval Rule',
        pattern: 'echo b6-rollback-rule',
        severity: 'high',
        target: 'command',
        reason: 'B6 rollback written rule',
        enabled: true,
      },
    });
    assert(ruleRes.ok && ruleRes.body?.rule?.id, `B6 create rule failed: ${ruleRes.status} ${JSON.stringify(ruleRes.body)}`);
    b6RuleId = ruleRes.body.rule.id;

    // 5. Write NEW B6 Git checkpoint record on the real git workspace
    fs.writeFileSync(path.join(wsDir, 'b6-checkpoint.txt'), 'checkpoint created by B6 EXE\n', 'utf8');
    const cpRes = await api(instB6.base, `/api/v1/sessions/${b6SessionId}/checkpoints`, { method: 'POST' });
    assert(cpRes.status === 201 && cpRes.body?.checkpoint?.checkpointId, `B6 capture checkpoint failed: ${cpRes.status} ${JSON.stringify(cpRes.body)}`);
    b6CheckpointId = cpRes.body.checkpoint.checkpointId;

    // 6. Pair NEW B6 remote device
    const pair = await api(instB6.base, '/api/v1/pair/create', { method: 'POST' });
    assert(pair.ok, 'B6 pair/create failed');
    const ex = await api(instB6.base, '/api/v1/pair/exchange', {
      body: { pairingCode: pair.body.activePairing.code, deviceName: 'B6NewPhone', platform: 'ios' },
    });
    assert(ex.ok && ex.body?.device?.id, 'B6 pair/exchange failed');
    b6DeviceId = ex.body.device.id;
  } finally {
    await instB6.stop();
  }

  // Step C: Launch REAL B5 portable EXE on that EXACT SAME copy and verify BOTH original B5 & NEW B6 records!
  const instB5Back = await launchExe({ exe: b5Exe, name: 'b5-rollback', dataDir: copyData, apiPort: 14932 });
  try {
    const readB5Sess = await api(instB5Back.base, `/api/v1/sessions/${b5SessionId}`);
    assert(readB5Sess.status === 200 && readB5Sess.body.session.title === 'B5 Seed Session', 'B5 rollback lost B5 seed session!');

    const readB6Sess = await api(instB5Back.base, `/api/v1/sessions/${b6SessionId}`);
    assert(readB6Sess.status === 200 && readB6Sess.body.session.title === 'B6 New Written Session', `B5 rollback failed to read B6 session: ${readB6Sess.status}`);

    const readB6Events = await api(instB5Back.base, `/api/v1/sessions/${b6SessionId}/events`);
    assert(readB6Events.status === 200 && readB6Events.body.events.length >= 4, `B5 rollback events count mismatch: ${readB6Events.body?.events?.length}`);
    assert(
      readB6Events.body.events.some((e) => String(e.payload?.text || '').includes('B6 rollback check prompt')) &&
        readB6Events.body.events.some((e) => String(e.payload?.text || '').includes('B6 rollback check answer')),
      'B5 rollback event content mismatch',
    );

    // Verify B6 turn items (blocks) read back by real B5
    const readB6Items = await api(instB5Back.base, `/api/v1/sessions/${b6SessionId}/items`);
    const itemsList = readB6Items.body?.items || readB6Sess.body?.items || [];
    assert(
      itemsList.some((it) => JSON.stringify(it).includes('B6 turn block assistant reply')),
      `B5 rollback did not read back B6 turn block: status=${readB6Items.status} len=${itemsList.length}`,
    );

    // Verify B6 workspace capability binding read back by real B5
    const readBindings = await api(instB5Back.base, `/api/v1/workspaces/${b5WsId}/bindings`);
    assert(readBindings.status === 200, 'B5 rollback failed to read workspace bindings');
    const hasBinding = (readBindings.body.bindings || []).some((b) => b.contract === 'browser.v1');
    assert(hasBinding, 'B5 rollback did not see B6 workspace binding');

    // Verify B6 task ledger read back by real B5
    const readLedger = await api(instB5Back.base, `/api/v1/sessions/${b6SessionId}/task-state`);
    assert(
      readLedger.status === 200 &&
        readLedger.body?.taskState?.objective === b6LedgerGoal &&
        (readLedger.body?.taskState?.decisions || []).includes('B6 decoupled domain repositories'),
      `B5 rollback task ledger mismatch: ${readLedger.status} ${JSON.stringify(readLedger.body)}`,
    );

    // Verify B6 Git checkpoint read back by real B5
    const readCps = await api(instB5Back.base, `/api/v1/sessions/${b6SessionId}/checkpoints`);
    assert(
      readCps.status === 200 && (readCps.body?.checkpoints || []).some((c) => c.checkpointId === b6CheckpointId),
      `B5 rollback checkpoint mismatch: ${readCps.status} ${JSON.stringify(readCps.body)}`,
    );

    // Verify BOTH B5 seed & B6 approval rules read back by real B5
    const rules = await api(instB5Back.base, '/api/v1/approval-center/rules');
    assert(rules.status === 200, `B5 rollback list rules failed: ${rules.status}`);
    const sawB5Rule = (rules.body?.rules || []).some((r) => r.id === b5RuleId && r.name === 'B5 Seed Rule');
    const sawB6Rule = (rules.body?.rules || []).some((r) => r.id === b6RuleId && r.name === 'B6 New Approval Rule');
    assert(sawB5Rule && sawB6Rule, `B5 rollback rule mismatch: sawB5=${sawB5Rule}, sawB6=${sawB6Rule}`);

    // Verify BOTH B5 seed & B6 remote devices read back by real B5
    const readRemote = await api(instB5Back.base, '/api/v1/remote/status');
    assert(readRemote.status === 200, 'B5 rollback failed to read remote status');
    const devices = readRemote.body.pairedDevices || [];
    const sawB5Dev = devices.some((d) => d.id === b5DeviceId && d.deviceName === 'B5SeedPhone');
    const sawB6Dev = devices.some((d) => d.id === b6DeviceId && d.deviceName === 'B6NewPhone');
    assert(sawB5Dev && sawB6Dev, `B5 rollback device mismatch: sawB5=${sawB5Dev}, sawB6=${sawB6Dev}`);

    // Verify original B5 seed DB was NEVER mutated
    const seedDbHashAfter = sha256(seedDbPath);
    assert(seedDbHashBefore === seedDbHashAfter, 'Original B5 seed DB was mutated!');

    report.checks.b5ToB6ToB5Rollback = {
      pass: true,
      seedDbUnmodifiedSha256: seedDbHashAfter,
      b5SessionId,
      b6SessionId,
      b6EventsReadBackCount: readB6Events.body.events.length,
      b6TurnItemsReadBackCount: itemsList.length,
      b6WorkspaceBindingReadBack: hasBinding,
      b6TaskLedgerObjectiveReadBack: readLedger.body.taskState.objective,
      b6TaskLedgerDecisionsReadBack: readLedger.body.taskState.decisions,
      b6CheckpointIdReadBack: b6CheckpointId,
      b5RuleId,
      b6RuleId,
      b6RuleReadBackByB5: sawB6Rule,
      b5DeviceId,
      b6DeviceId,
      b6DeviceReadBackByB5: sawB6Dev,
    };
    console.log('[2/2] PASS:', JSON.stringify(report.checks.b5ToB6ToB5Rollback));
  } finally {
    await instB5Back.stop();
  }
}

fs.mkdirSync(path.dirname(outFile), { recursive: true });
fs.writeFileSync(outFile, JSON.stringify(report, null, 2), 'utf8');
console.log('\nALL B6 STANDALONE EXE & B5->B6->B5 ROLLBACK CHECKS PASSED:', outFile);
process.exit(0);

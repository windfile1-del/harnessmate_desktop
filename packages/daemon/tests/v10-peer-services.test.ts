import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, expect, it } from 'vitest';
import { createTestDaemon as createDaemon, type DaemonWithTestStore as DaemonInstance } from './support/test-daemon.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const tmp = process.env.HARNESSMATE_TEST_TMP ?? 'D:/HarnessMate/tmp/v10-peer-services-tests';
const daemons: DaemonInstance[] = [];

afterEach(async () => {
  for (const daemon of daemons.splice(0)) await daemon.stop();
});

it('serves V10 non-resource peer services even when hm.plugin.legacy-compat is disabled', async () => {
  fs.mkdirSync(tmp, { recursive: true });
  const dataDir = fs.mkdtempSync(path.join(tmp, 'v10-peer-'));
  const daemon = createDaemon({ dataDir, port: 0 });
  daemons.push(daemon);
  const { port } = await daemon.start();

  const workspace = await daemon.sessionManager.addWorkspace(dataDir, 'V10 Peer Workspace');
  const session = await daemon.sessionManager.createSession({
    workspaceId: workspace.id,
    harnessId: 'codex',
    title: 'V10 Peer Session',
    permissionMode: 'manual',
  });

  await daemon.pluginManager.togglePlugin('hm.plugin.v10-html-native', true);
  await daemon.pluginManager.togglePlugin('hm.plugin.triage-inbox', true);
  await daemon.pluginManager.togglePlugin('hm.plugin.legacy-compat', false);

  // Confirm legacy HTTP compat route is truly revoked when disabled.
  const legacyRes = await daemon.app.inject({ url: '/api/v1/usage/failover-policy' });
  expect(legacyRes.statusCode).toBe(404);

  const runId = daemon.pluginManager.getInstancePackageRoot('hm.plugin.v10-html-native')?.runId;
  expect(runId).toBeTruthy();

  const call = (contract: string, method: string, args: unknown[] = [], scope: Record<string, unknown> = {}) =>
    daemon.app.inject({
      method: 'POST',
      url: '/api/v1/plugin-instances/hm.plugin.v10-html-native/services/call',
      headers: { host: `127.0.0.1:${port}`, origin: `http://127.0.0.1:${port}` },
      payload: { runId, contract, method, args, ...scope },
    });

  const policy = await call('session.failover.v1', 'getPolicy', []);
  expect(policy.statusCode, policy.body).toBe(200);
  expect(policy.json().value).toHaveProperty('mode');

  // Host-restricted failover write stays blocked on ui-services.
  const deniedPolicyWrite = await call('session.failover.v1', 'setPolicy', [{ mode: 'manual_one_click' }]);
  expect(deniedPolicyWrite.statusCode).toBe(400);

  const accounts = await call('harness.usage.v1', 'listAccounts', [{}]);
  expect(accounts.statusCode, accounts.body).toBe(200);
  expect(Array.isArray(accounts.json().value)).toBe(true);

  const ledger = await call('session.ledger.v1', 'get', [session.id], {
    sessionId: session.id,
    workspaceId: workspace.id,
  });
  expect(ledger.statusCode, ledger.body).toBe(200);
  expect(ledger.json().value).toMatchObject({ sessionId: session.id });

  const inbox = await call('session.inbox.v1', 'list', []);
  expect(inbox.statusCode, inbox.body).toBe(200);
  expect(Array.isArray(inbox.json().value)).toBe(true);
});

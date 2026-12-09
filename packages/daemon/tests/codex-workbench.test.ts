import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { CodexAppServerAdapter } from '../src/harnesses/codex-adapter.js';
import { createDaemon } from '../src/server/app.js';

const root = fileURLToPath(new URL('../../..', import.meta.url));
const fixture = fileURLToPath(new URL('./fixtures/codex-workbench-app-server.mjs', import.meta.url));
const workbench = 'hm.plugin.codex-workbench';

it('routes native actions from the workbench through the active driver and session services', async () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-codex-workbench-'));
  const log = path.join(temp, 'rpc.jsonl');
  const workspace = path.join(temp, 'workspace');
  const home = path.join(temp, 'codex-home');
  fs.mkdirSync(workspace);
  fs.mkdirSync(home);
  const adapter = new CodexAppServerAdapter(process.execPath, [fixture, log, path.join(temp, 'thread.json')], { codexHome: home });
  const daemon = createDaemon({ dataDir: path.join(temp, 'daemon'), port: 0, bundledPluginsDir: path.join(root, 'plugins/bundled'),
    webDistDir: null, customAdapters: [adapter] });

  try {
    await daemon.start();
    const document = await daemon.app.inject(`/api/v1/plugins/${workbench}/ui-doc?path=ui/index.html`);
    expect(document.statusCode, document.body).toBe(200);
    expect(document.json().html).toContain('Codex 工作台');
    const ws = await daemon.app.inject({ method: 'POST', url: '/api/v1/workspaces', payload: { name: 'Codex smoke', rootPath: workspace } });
    expect(ws.statusCode, ws.body).toBeLessThan(300);
    const workspaceId = ws.json().workspace.id;
    const created = await daemon.app.inject({ method: 'POST', url: '/api/v1/sessions', payload: { workspaceId,
      harnessId: 'codex', permissionMode: 'manual' } });
    expect(created.statusCode, created.body).toBeLessThan(300);
    const sessionId = created.json().session.id;
    const scope = { runId: document.json().runId, workspaceId, sessionId };
    const call = (method: string, request: Record<string, unknown>, contract = 'codex.runtime.v1') => daemon.app.inject({
      method: 'POST', url: `/api/v1/plugin-instances/${workbench}/services/call`,
      payload: { ...scope, contract, method, args: [{ sessionId, ...request }] },
    });
    const reviewRequest = { requestId: 'review-1', target: { type: 'uncommittedChanges' } };
    const review = await call('startReview', reviewRequest);
    expect(review.statusCode, review.body).toBe(200);
    expect(review.json().value).toMatchObject({ ok: true, value: { sessionId, requestId: 'review-1' } });
    await expect.poll(async () => (await call('getSessionState', {})).json().value?.value?.activity,
      { timeout: 8000 }).toEqual(expect.arrayContaining([expect.objectContaining({ kind: 'review', text: '已审阅测试改动' })]));
    const repeated = (await call('startReview', reviewRequest)).json().value;
    expect(repeated).toMatchObject({ ok: true, value: { turnId: review.json().value.value.turnId, disposition: 'reused' } });

    const listed = (await call('listThreads', {})).json().value;
    expect(listed).toMatchObject({ ok: true, value: { threads: [{ id: 'fixture-codex-thread' }], nextCursor: 'page-2' } });
    expect(listed.value.threads).toHaveLength(1);
    expect((await call('listThreads', { cursor: 'page-2' })).json().value.value.nextCursor).toBeNull();
    expect((await call('updateThread', { threadId: 'outside', update: { type: 'archive' } })).statusCode).toBe(400);
    for (const update of [{ type: 'rename', name: '新名称' }, { type: 'archive' }, { type: 'unarchive' }]) {
      const response = await call('updateThread', { threadId: 'fixture-codex-thread', update });
      expect(response.statusCode, response.body).toBe(200);
      expect(response.json().value.ok).toBe(true);
    }
    expect((await call('listThreads', {})).json().value.value.threads[0].name).toBe('新名称');
    expect((await call('listMcpStatus', {})).json().value.value.servers).toEqual([{ name: 'fixture', authStatus: 'notLoggedIn', toolCount: 1 }]);
    const events = (await daemon.app.inject(`/api/v1/sessions/${sessionId}/events?afterSeq=0`)).json().events;
    const completed = events.find((event: { type: string }) => event.type === 'turn.completed');
    expect(completed?.payload).toMatchObject({ nativeThreadId: 'fixture-codex-thread', nativeTurnId: 'fixture-review-turn' });
    const fork = await daemon.app.inject({ method: 'POST', url: `/api/v1/sessions/${sessionId}/fork`, payload: { fromTurnSeq: completed.seq } });
    expect(fork.statusCode, fork.body).toBe(201);
    expect(fork.json()).toMatchObject({ modeUsed: 'native', session: { nativeSessionId: 'fixture-codex-fork' } });
    const requests = fs.readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    expect(requests.filter(request => request.method === 'review/start')).toHaveLength(1);
    expect(requests.find(request => request.method === 'thread/fork')?.params).toMatchObject({ lastTurnId: 'fixture-review-turn' });

    const harness = (await daemon.app.inject('/api/v1/harnesses')).json().harnesses.find((item: { id: string }) => item.id === 'codex');
    fs.writeFileSync(path.join(home, 'fixture-account-control'), 'complete-before-reply');
    const login = await daemon.app.inject({ method: 'POST', url: `/api/v1/plugin-instances/${harness.providerInstanceId}/routes/account`,
      payload: { action: 'start', harnessId: harness.id, runId: harness.providerRunId } });
    expect(login.json()).toMatchObject({ ok: true, value: { status: 'succeeded' } });
    const reopened = await call('startReview', { ...reviewRequest, requestId: 'review-after-login' });
    expect(reopened.json().value).toMatchObject({ ok: true, value: { sessionId, requestId: 'review-after-login' } });
    const reopenedRequests = fs.readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line)).slice(requests.length);
    expect(reopenedRequests.find(request => request.method === 'thread/resume')?.params).toMatchObject({ threadId: 'fixture-codex-thread' });
    expect(reopenedRequests.some(request => request.method === 'thread/start')).toBe(false);

    await daemon.pluginManager.togglePlugin(workbench, false);
    expect((await call('getSessionState', {})).statusCode).toBe(409);
    expect((await daemon.app.inject('/api/v1/plugins/services/resolve?contract=codex.runtime.v1')).json().status).toBe('ready');
    await daemon.pluginManager.togglePlugin('harness-codex', false);
    expect((await daemon.app.inject('/api/v1/plugins/services/resolve?contract=codex.runtime.v1')).json().status).not.toBe('ready');
  } finally {
    await daemon.stop();
    try {
      fs.rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch (error) {
      // A Windows workspace probe can briefly retain the fixture directory after daemon shutdown.
      if (process.platform !== 'win32' || !['EPERM', 'EBUSY'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
    }
  }
}, 45_000);

it('manages Codex accounts on the owning local driver and fences warm connections across shared homes', async () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-codex-account-'));
  const dataDir = path.join(temp, 'daemon');
  const home = path.join(temp, 'home');
  const isolatedHome = path.join(temp, 'isolated-home');
  const log = path.join(temp, 'rpc.jsonl');
  const args = [fixture, log, path.join(temp, 'thread.json')];
  for (const dir of [dataDir, home, isolatedHome]) fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({ harnessInstances: [
    { instanceId: 'codex-shared', driverId: 'codex', enabled: true, binaryPath: process.execPath, extraArgs: args, homeDir: home },
    { instanceId: 'codex-isolated', driverId: 'codex', enabled: true, binaryPath: process.execPath, extraArgs: args, homeDir: isolatedHome },
  ] }));
  const adapter = new CodexAppServerAdapter(process.execPath, args, { codexHome: home });
  const daemon = createDaemon({ dataDir, port: 0, bundledPluginsDir: path.join(root, 'plugins/bundled'), webDistDir: null, customAdapters: [adapter] });
  const mode = (value: string, target = home) => fs.writeFileSync(path.join(target, 'fixture-account-control'), value);
  const rpcCalls = () => fs.readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  const sessionConfig = { cwd: temp, model: null, reasoningEffort: null, permissionMode: 'manual' as const, nativeSessionId: null };
  const handles = new Set<Awaited<ReturnType<typeof adapter.createSession>>>();

  try {
    await daemon.start();
    const harnesses = (await daemon.app.inject('/api/v1/harnesses')).json().harnesses;
    const harness = harnesses.find((item: { id: string }) => item.id === 'codex');
    expect(harness).toMatchObject({ providerInstanceId: 'harness-codex', providerRunId: expect.any(String) });
    const url = `/api/v1/plugin-instances/${harness.providerInstanceId}/routes/account`;
    const call = (action: string, body: Record<string, unknown> = {}) => daemon.app.inject({
      method: 'POST', url, payload: { action, harnessId: harness.id, runId: harness.providerRunId, ...body },
    });
    const value = async (action: string, body?: Record<string, unknown>) => {
      const response = await call(action, body);
      expect(response.statusCode, response.body).toBe(200);
      expect(response.headers['cache-control']).toBe('no-store');
      return response.json().value;
    };

    expect(await value('read')).toEqual({ kind: 'signedOut' });
    expect((await call('read', { runId: 'old-run' })).statusCode).toBe(409);
    expect((await call('read', { harnessId: 'unregistered' })).statusCode).toBe(404);
    expect((await daemon.app.inject(url)).statusCode).toBe(405);
    const pairing = (await daemon.app.inject({ method: 'POST', url: '/api/v1/pair/create' })).json().activePairing.code;
    const exchangeDevice = (remoteAddress: string) => daemon.app.inject({
      method: 'POST', url: '/api/v1/pair/exchange', remoteAddress,
      headers: { host: '127.0.0.1' },
      payload: { pairingCode: pairing, deviceName: 'fixture', platform: 'android' },
    });
    const plaintext = await exchangeDevice('192.0.2.50');
    expect(plaintext.statusCode).toBe(403);
    expect(plaintext.json()).toMatchObject({ code: 'SECURE_TRANSPORT_REQUIRED' });
    const device = await exchangeDevice('127.0.0.1');
    expect(device.statusCode, device.body).toBe(201);

    // An authenticated device retains its device identity on the local test transport.
    // The account endpoint must deny its principal, not merely the network transport.
    const remote = await daemon.app.inject({ method: 'POST', url, remoteAddress: '127.0.0.1',
      headers: { host: '127.0.0.1', authorization: `Bearer ${device.json().token}` },
      payload: { action: 'read', harnessId: harness.id, runId: harness.providerRunId } });
    expect(remote.statusCode).toBe(403);
    expect(remote.json()).toMatchObject({ code: 'E_PERMISSION_DENIED' });

    const busy = await adapter.createSession(sessionConfig);
    handles.add(busy);
    await busy.sendTurn({ turnId: 'busy', text: 'fixture', attachments: [] });
    expect((await call('start', { harnessId: 'codex-shared' })).statusCode).toBe(409);
    await busy.dispose();
    handles.delete(busy);
    const warm = await adapter.createSession(sessionConfig);
    handles.add(warm);

    const login = await value('start', { harnessId: 'codex-shared' });
    expect(login).toMatchObject({ status: 'pending', userCode: 'TEST-1234', verificationUrl: 'https://auth.openai.com/codex/device' });
    expect(login.flowId).not.toBe('fixture-native-login');
    expect(await value('status', { harnessId: 'codex-shared', flowId: login.flowId })).toEqual({ flowId: login.flowId, status: 'pending' });
    expect((await call('status', { flowId: login.flowId })).statusCode).toBe(404);
    expect((await call('start')).statusCode).toBe(409);
    expect((await call('logout')).statusCode).toBe(409);
    await expect(adapter.createSession(sessionConfig)).rejects.toThrow('正在处理账号操作');
    await expect(warm.sendTurn({ turnId: 'blocked', text: 'fixture', attachments: [] })).rejects.toThrow('正在处理账号操作');

    const isolated = await value('start', { harnessId: 'codex-isolated' });
    expect(await value('cancel', { harnessId: 'codex-isolated', flowId: isolated.flowId })).toMatchObject({ status: 'canceled' });
    expect(await value('read', { harnessId: 'codex-isolated' })).toEqual({ kind: 'signedOut' });
    mode('authorize');
    await expect.poll(async () => (await value('status', { harnessId: 'codex-shared', flowId: login.flowId })).status,
      { timeout: 5000 }).toBe('succeeded');
    expect(warm.isReusable?.()).toBe(false);
    await expect(warm.sendTurn({ turnId: 'stale', text: 'fixture', attachments: [] })).rejects.toThrow('账号已变更');
    expect(await value('read')).toEqual({ kind: 'chatgpt', email: 'fixture@example.test', planType: 'plus' });
    expect(await value('logout')).toEqual({ kind: 'signedOut' });

    mode('complete-on-cancel');
    const raced = await value('start');
    expect(await value('cancel', { flowId: raced.flowId })).toMatchObject({ status: 'succeeded' });
    expect(await value('logout')).toEqual({ kind: 'signedOut' });
    mode('lost-cancel');
    const unknown = await value('start');
    expect(await value('cancel', { flowId: unknown.flowId })).toMatchObject({ status: 'unknown' });
    mode('complete-before-reply');
    expect(await value('start')).toEqual({ flowId: expect.any(String), status: 'succeeded' });
    expect(await value('logout')).toEqual({ kind: 'signedOut' });

    mode('unsupported');
    const unsupported = await call('start');
    expect(unsupported.statusCode, unsupported.body).toBe(501);
    expect(unsupported.body).not.toContain('synthetic-protocol-error');
    mode('invalid-url');
    const invalid = await call('start');
    expect(invalid.statusCode, invalid.body).toBe(502);
    expect(invalid.body).not.toContain('TEST-1234');
    mode('');
    const pending = await value('start');
    const requests = rpcCalls();
    expect(requests.filter(entry => entry.method === 'account/read')).toEqual(expect.arrayContaining([
      expect.objectContaining({ params: { refreshToken: false }, cwd: dataDir }),
    ]));
    expect(requests.filter(entry => entry.method === 'turn/start')).toHaveLength(1);
    const { pid } = requests.findLast(entry => entry.method === 'account/login/start');
    await daemon.pluginManager.togglePlugin('harness-codex', false);
    expect((await call('status', { flowId: pending.flowId })).statusCode).toBeGreaterThanOrEqual(400);
    await expect.poll(() => { try { process.kill(pid, 0); return true; } catch { return false; } }, { timeout: 8000 }).toBe(false);
    await expect.poll(() => {
      try { adapter.beginAccountMutation(dataDir)(false); return true; } catch { return false; }
    }, { timeout: 8000 }).toBe(true);
  } finally {
    for (const handle of handles) await handle.dispose();
    await daemon.stop();
    try {
      fs.rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch (error) {
      if (process.platform !== 'win32' || !['EPERM', 'EBUSY'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
    }
  }
}, 45_000);

import { WebSocket } from 'ws';
import { once } from 'node:events';
import { safeEvent } from '../src/plugins/legacy-compat/mobile-safety.js';
import { mobileApproval } from '../src/plugins/legacy-compat/mobile-bridge.js';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { createDaemon, type DaemonInstance } from '../src/server/app.js';
import { RemoteMobileService } from '../src/plugins/remote-mobile/index.js';
import { permittedReviewPath, scrubText } from '../src/core/paired-review-policy.js';
import { reviewPairedChanges } from '../src/plugins/git-inspector/mobile-review.js';
import type { HarnessAdapter, AdapterSessionHandle } from '../src/harnesses/types.js';

const bundledPluginsDir = process.env.HM_MOBILE_TEST_PLUGINS ??
  fileURLToPath(new URL('../../../plugins/bundled/', import.meta.url));
const root = process.env.HARNESSMATE_TEST_TMP ?? os.tmpdir();
const host = { host: '127.0.0.1' };
let dir: string;
let workspace: string;
let workspaceId: string;
let bearer: string;
let daemon: DaemonInstance;
let boundPort: number;
let deviceId: string;
const turns: Array<{ engine: string; text: string; turnId: string }> = [];
const finish = new Map<string, () => void>();

// Real plugins, authenticated route registration, fixtures instead of user
// CLI processes. Do not discover account or executable settings in tests.
function fixture(id: string, kind: 'codex' | 'claude' | 'agy' = 'codex'): HarnessAdapter {
  const capabilities = { streaming: true, interactiveApproval: true, reasoningEfforts: [],
    permissionModes: ['manual'] as ['manual'], sessionResume: false, sessionFork: false,
    imageInput: false, subagents: false };
  const identity = { id, kind, driverId: kind, displayName: id, description: id, protocolLabel: 'fixture', capabilities };
  return {
    ...identity,
    async probe() {
      return {
        ...identity, binaryPath: '/synthetic/not-for-phones', version: '1', health: 'ready',
        models: [{ id: 'model-' + id, displayName: id }],
      };
    },
    async createSession() {
      const listeners = new Set<Parameters<AdapterSessionHandle['onEvent']>[0]>();
      const emit = (event: Parameters<Parameters<AdapterSessionHandle['onEvent']>[0]>[0]) => {
        for (const listener of listeners) listener(event);
      };
      return {
        nativeSessionId: id + '-' + turns.length,
        onEvent(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
        async sendTurn({ turnId, text }) {
          turns.push({ engine: id, turnId, text });
          emit({ type: 'turn.started', turnId });
          if (text === 'limited-approval') {
            emit({ type: 'approval.requested', turnId, nativeRequestId: 'synthetic-mobile-approval',
              kind: 'command_approval', toolName: 'fixture', toolKind: 'shell', summary: 'Synthetic command',
              input: { command: 'API_KEY="synthetic-mobile-canary"' }, riskLevel: 'high',
              supportedDecisions: ['allow_once', 'allow_session', 'deny'] });
          }
          if (text === 'metadata') {
            emit({
              type: 'tool.call.started', turnId, toolName: 'FileChange', toolKind: 'file_edit',
              toolCallId: 'edit-one', summary: 'fixture edit', input: {
                changes: [{ path: path.join(workspace, '笔记 & notes.md'), diff: 'SYNTHETIC_RAW' },
                  { path: path.join(dir, 'outside.txt') }, { path: 'linked.txt' }, { path: '.env.local' },
                  { path: '../outside.txt' }, { path: '.harnessmate/fixture.md' }],
                paths: ['after.txt', 'after.txt'], command: 'SYNTHETIC_RAW',
              },
            });
            emit({ type: 'tool.call.completed', turnId, toolCallId: 'edit-one', toolName: 'FileChange',
              status: 'error', diff: 'SYNTHETIC_RAW', output: 'SYNTHETIC_RAW' });
          }
          finish.set(turnId, () => {
            emit({ type: 'message.assistant.completed', turnId, text: 'fixture answer ' + text });
            emit({ type: 'turn.completed', turnId, stopReason: 'end_turn' });
            finish.delete(turnId);
          });
        },
        async interrupt() {}, async resolveApproval() {}, async dispose() {},
      };
    },
  };
}
const adapters = [fixture('mobile-alpha'), fixture('mobile-beta', 'claude'), fixture('mobile-agy', 'agy')];

function api(url: string, payload?: Record<string, unknown>, token = bearer) {
  return daemon.app.inject({
    method: payload ? 'POST' : 'GET', url: '/api/v1' + url,
    headers: token ? { ...host, authorization: 'Bearer ' + token } : host,
    ...(payload ? { payload } : {}),
  });
}

async function pair() {
  const invitation = await api('/pair/create', {}, '');
  assert.equal(invitation.statusCode, 200);
  const exchange = await api('/pair/exchange', {
    pairingCode: invitation.json().activePairing.code, deviceName: 'Bridge Test Phone', platform: 'android',
  }, '');
  assert.equal(exchange.statusCode, 201);
  deviceId = exchange.json().device.id;
  return exchange.json().token as string;
}

function git(...args: string[]) {
  execFileSync('git', ['-c', 'core.hooksPath=' + path.join(dir, 'no-hooks'),
    '-c', 'core.autocrlf=false', '-c', 'commit.gpgsign=false', ...args], {
    cwd: workspace, windowsHide: true, stdio: 'pipe',
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: path.join(dir, 'no-global') },
  });
}

async function boot() {
  daemon = createDaemon({ dataDir: path.join(dir, 'profile'), port: 0, bundledPluginsDir, customAdapters: adapters });
  boundPort = (await daemon.start()).port;
}

beforeAll(async () => {
  fs.mkdirSync(root, { recursive: true });
  dir = fs.mkdtempSync(path.join(root, 'hm-paired-bridge-'));
  workspace = path.join(dir, 'project');
  fs.mkdirSync(workspace);
  const home = path.join(dir, 'fake-home');
  fs.mkdirSync(home);
  for (const key of ['HOME', 'USERPROFILE', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'XDG_CONFIG_HOME']) vi.stubEnv(key, home);
  for (const key of ['HARNESSMATE_LAN_HTTPS_CERT', 'HARNESSMATE_LAN_HTTPS_KEY', 'HARNESSMATE_LAN_HTTPS_URL']) vi.stubEnv(key, '');
  git('init', '-q');
  fs.writeFileSync(path.join(workspace, 'unchanged.txt'), 'Unchanged');
  fs.writeFileSync(path.join(workspace, 'before.txt'), 'first\n');
  git('add', '--', 'unchanged.txt', 'before.txt');
  // This is an ephemeral Git fixture, never the actual project repository.
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-q', '-m', 'base');
  git('mv', 'before.txt', 'after.txt');
  fs.writeFileSync(path.join(workspace, 'after.txt'), 'second\n');
  fs.writeFileSync(path.join(workspace, '笔记 & notes.md'), '新增内容\n');
  fs.writeFileSync(path.join(workspace, 'public.md'), 'Visible\nAPI_KEY="synthetic-mobile-canary"\n');
  fs.writeFileSync(path.join(workspace, '.env.local'), 'SYNTHETIC_HIDDEN\n');
  fs.mkdirSync(path.join(workspace, '.harnessmate'), { recursive: true });
  fs.writeFileSync(path.join(workspace, '.harnessmate/fixture.md'), 'SYNTHETIC_HIDDEN');
  fs.writeFileSync(path.join(workspace, 'big.txt'), 'r'.repeat(230_000));
  fs.writeFileSync(path.join(workspace, 'image.bin'), Buffer.from([1, 2, 0, 3, 4]));
  fs.writeFileSync(path.join(dir, 'outside.txt'), 'SYNTHETIC_OUTSIDE');
  fs.linkSync(path.join(dir, 'outside.txt'), path.join(workspace, 'linked.txt'));
  await boot();
  const ws = await api('/workspaces', { rootPath: workspace }, '');
  expect(ws.statusCode).toBe(201);
  workspaceId = ws.json().workspace.id;
  bearer = await pair();
}, 120_000);

afterAll(async () => {
  for (const done of finish.values()) done();
  await daemon?.stop();
  vi.unstubAllEnvs();
  if (dir && path.dirname(dir) === path.resolve(root) && path.basename(dir).startsWith('hm-paired-bridge-')) {
    // Git background refreshes may still be closing their working directory
    // on Windows. Yield to child-process exit callbacks; never mask a leak.
    const base = fs.realpathSync.native(root);
    const target = fs.realpathSync.native(dir);
    if (path.relative(base, target) !== path.basename(dir)) throw new Error('Unexpected fixture path');
    await fs.promises.rm(target, { recursive: true, force: true, maxRetries: 12, retryDelay: 100 });
  }
}, 30_000);

const createInput = (requestId: string, harnessId = 'mobile-alpha') =>
  ({ requestId, workspaceId, harnessId, permissionMode: 'manual', origin: 'model' });
async function sessionFor(requestId: string, harnessId?: string) {
  const created = await api('/sessions', createInput(requestId, harnessId));
  expect([200, 201], created.body).toContain(created.statusCode);
  return created.json().session.id as string;
}

it('projects real registered engines and workspaces without local binary paths', async () => {
  // Probe only the registered fixture entries, not external accounts.
  const probe = vi.spyOn(daemon.registry, 'probeAll').mockImplementation(async () =>
    Promise.all(adapters.map(async (adapter) => (await daemon.registry.probeInstance(adapter.id))!)));
  try {
    const response = await api('/harnesses');
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json().mobileCapabilities).toMatchObject({ createReceipt: true, changedFilesOnly: true, modelDispatch: true });
    expect(response.json().harnesses.map((item: { id: string }) => item.id)).toContain('mobile-beta');
    expect(response.body).not.toContain('not-for-phones');
    expect(response.headers['cache-control']).toBe('no-store');
  } finally { probe.mockRestore(); }
  expect((await api('/workspaces')).json().workspaces.map((w: { id: string }) => w.id)).toContain(workspaceId);
  expect((await api('/workspaces', { rootPath: workspace })).statusCode).toBe(403);
  expect((await api('/sessions', { ...createInput('bad'), permissionMode: 'auto' })).statusCode).toBe(400);
  expect((await api('/sessions', createInput('bad-agy', 'mobile-agy'))).statusCode).toBe(403);
});

it('preserves paired plugin contracts without giving access to desktop management', async () => {
  const sessionId = await sessionFor('management-scoping');
  for (const name of ['/remote/status', '/plugin-instances/core.remote-mobile/routes/status']) {
    const device = await api(name);
    expect(device.statusCode).toBe(200);
    expect(device.json().activePairing).toBeNull();
  }
  for (const path of ['/sessions/' + sessionId + '/bindings', '/workspaces/' + workspaceId + '/bindings']) {
    expect((await api(path)).statusCode).toBe(403);
    expect((await api(path, undefined, '')).statusCode).toBe(200);
    const blocked = await daemon.app.inject({
      method: 'PUT', url: '/api/v1' + path, headers: { ...host, authorization: 'Bearer ' + bearer },
      payload: {},
    });
    expect(blocked.statusCode).toBe(403);
  }
  expect((await api('/plugins')).statusCode).toBe(403);
  expect((await api('/plugins', undefined, '')).statusCode).toBe(200);
  expect((await api('/sessions', undefined, 'invalid-device-fixture')).statusCode).toBe(401);
});

it('deduplicates parallel creates, scopes receipts to one device and supports legacy creates', async () => {
  const body = createInput('dedupe');
  const results = await Promise.all([api('/sessions', body), api('/sessions', body)]);
  expect(results.map((item) => item.statusCode).sort(), results[0]?.body).toEqual([200, 201]);
  expect(results[0]!.json().session.id).toBe(results[1]!.json().session.id);
  expect((await api('/sessions', { ...body, title: 'different' })).statusCode).toBe(409);
  expect((await api('/sessions', body, await pair())).statusCode).toBe(201);
  expect((await api('/sessions', { workspaceId, harnessId: 'mobile-alpha', permissionMode: 'manual' })).statusCode).toBe(201);
});

it('returns bounded Unicode workspace diffs and excludes unchanged, private and linked files', async () => {
  const id = await sessionFor('files');
  const base = '/sessions/' + id;
  const status = await api(base + '/git');
  expect(status.statusCode, status.body).toBe(200);
  const { git, instanceId } = status.json();
  expect(git).toMatchObject({ isGitRepo: true, scope: 'workspace', truncated: false });
  expect(git.hidden).toBeGreaterThanOrEqual(3);
  expect(git.changes).toEqual(expect.arrayContaining([
    expect.objectContaining({ path: '笔记 & notes.md', status: 'untracked' }),
    expect.objectContaining({ path: 'after.txt', status: 'added', staged: true }),
    expect.objectContaining({ path: 'after.txt', status: 'modified', staged: false }),
    expect.objectContaining({ path: 'before.txt', status: 'deleted', staged: true }),
  ]));
  expect(status.body).not.toMatch(/\.env|\.harnessmate|linked\.txt|synthetic-mobile-canary/);
  const diff = (name: string, staged = false) =>
    api(base + '/git/file-diff?path=' + encodeURIComponent(name) + '&staged=' + staged + '&instanceId=' + encodeURIComponent(instanceId));
  const read = (name: string) => api(base + '/file-view?path=' + encodeURIComponent(name));
  const unicode = await diff('笔记 & notes.md');
  expect(unicode.statusCode, unicode.body).toBe(200);
  expect(unicode.json().diff).toContain('+新增内容');
  expect((await read('笔记 & notes.md')).json().file.content).toContain('新增内容');
  expect((await diff('after.txt', true)).json().diff).toContain('+first');
  expect((await diff('after.txt')).json().diff).toContain('+second');
  expect((await diff('before.txt', true)).json().diff).toContain('-first');
  expect((await read('big.txt')).json().file.truncated).toBe(true);
  expect((await read('image.bin')).statusCode).toBe(415);
  expect((await read('public.md')).json().file.content).toContain('[REDACTED');
  expect((await diff('public.md')).body).not.toContain('synthetic-mobile-canary');
  for (const name of ['.env.local', '.harnessmate/fixture.md', 'linked.txt', 'unchanged.txt', '../outside.txt', 'after.txt:any']) {
    expect((await read(name)).statusCode, name).toBe(403);
    expect((await diff(name)).statusCode, name).toBe(403);
  }
  expect((await api(base + '/git?instanceId=not-the-provider')).statusCode).toBe(403);
  expect((await api(base + '/files')).statusCode).toBe(403);
});

it('supports two engines concurrently; repeats replay receipts, never steer, and deliver assistant output', async () => {
  const a = await sessionFor('turn-alpha');
  const b = await sessionFor('turn-beta', 'mobile-beta');
  const p = (id: string) => '/sessions/' + id;
  const send = (id: string, requestId: string, text: string) => api(p(id) + '/turns', { requestId, text, origin: 'model' });
  const [one, two] = await Promise.all([send(a, 'req-1', 'red'), send(b, 'req-2', 'blue')]);
  expect(one.statusCode, one.body).toBe(202);
  expect(two.statusCode, two.body).toBe(202);
  expect(one.json()).toMatchObject({ sessionId: a, requestId: 'req-1' });
  expect(two.json().sessionId).toBe(b);
  await vi.waitFor(() => expect(finish.size).toBe(2), { timeout: 10_000 });
  expect((await send(a, 'req-1', 'red')).json().deduplicated).toBe(true);
  expect((await send(a, 'req-1', 'different')).statusCode).toBe(409);
  expect((await send(a, 'req-another', 'not steering')).statusCode).toBe(409);
  expect((await api(p(a) + '/turns', { requestId: 'other', text: 'wrong', harnessId: 'mobile-beta' })).statusCode).toBe(409);
  expect((await api(p(a) + '/turns', { requestId: 'other', text: 'x', turnOptions: { mode: 'auto' } })).statusCode).toBe(400);
  expect((await api(p(a) + '/commands', { command: 'help' })).statusCode).toBe(403);
  expect(turns).toHaveLength(2);
  for (const done of finish.values()) done();
  for (const [id, text] of [[a, 'red'], [b, 'blue']] as const) {
    await vi.waitFor(async () => {
      const state = await api(p(id));
      expect(state.json().session.status).toBe('idle');
      const page = await api(p(id) + '/events?afterSeq=0');
      expect(page.json().events).toContainEqual(expect.objectContaining({
        sessionId: id, type: 'message.assistant.completed', payload: expect.objectContaining({ text: 'fixture answer ' + text }),
      }));
      const cursor = page.json().lastSeq;
      expect(cursor).toBeGreaterThan(0);
      expect((await api(p(id) + '/events?afterSeq=' + cursor)).json().events).toEqual([]);
    }, { timeout: 10_000 });
  }
  const receipt = await send(a, 'req-1', 'red');
  expect(receipt.json()).toMatchObject({ sessionId: a, status: 'completed', deduplicated: true });
  expect(turns).toHaveLength(2);
  const existing = await api('/sessions', { workspaceId, harnessId: 'mobile-alpha', permissionMode: 'auto' }, '');
  expect(existing.statusCode).toBe(201);
  expect((await send(existing.json().session.id, 'auto', 'no')).statusCode).toBe(403);
});

it('keeps file edit attempts distinct from current Git changes without exposing raw tool input', async () => {
  const id = await sessionFor('recorded');
  const url = '/sessions/' + id;
  const send = await api(url + '/turns', { requestId: 'metadata', text: 'metadata', origin: 'model' });
  expect(send.statusCode).toBe(202);
  await vi.waitFor(() => expect(finish.size).toBe(1), { timeout: 10_000 });
  for (const done of finish.values()) done();
  await vi.waitFor(async () => {
    expect((await api(url)).json().session.status).toBe('idle');
    const result = await api(url + '/events?afterSeq=0');
    expect(result.statusCode).toBe(200);
    expect(result.body).not.toMatch(/SYNTHETIC_RAW|outside\.txt|\.env|linked\.txt|\.harnessmate/);
    expect(result.json().events).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'tool.call.started', payload: expect.objectContaining({
        toolName: 'FileChange', toolKind: 'file_edit', toolCallId: 'edit-one', paths: ['笔记 & notes.md', 'after.txt'],
      }) }),
      expect.objectContaining({ type: 'tool.call.completed', payload: expect.objectContaining({
        toolCallId: 'edit-one', status: 'error',
      }) }),
    ]));
  }, { timeout: 10_000 });
});

it('leaves questions and incomplete commands for human review on desktop', async () => {
  const request = { id: 'a', sessionId: 's', kind: 'command_approval', status: 'pending', nativeRequestId: 'req',
    toolName: 'fixture', toolKind: 'shell', input: { command: 'fixture' }, summary: 'example',
    riskLevel: 'low', createdAt: 1 } as const;
  expect(mobileApproval(request).supportedDecisions).toEqual(['allow_once', 'deny']);
  expect(mobileApproval({ ...request, supportedDecisions: [] }).supportedDecisions).toEqual([]);
  for (const kind of ['user_question', 'secret_request'] as const) {
    expect(mobileApproval({ ...request, kind })).toMatchObject({ supportedDecisions: [], input: {} });
  }
  for (const command of [undefined, 'abc '.repeat(2200), Array(140).fill('abc'), ['valid', { hidden: 'x' }]]) {
    expect(mobileApproval({ ...request, input: { command } }).supportedDecisions).toEqual(['deny']);
  }
  const id = await sessionFor('limited');
  const sent = await api('/sessions/' + id + '/turns', {
    requestId: 'limited', text: 'limited-approval', origin: 'model',
  });
  expect(sent.statusCode).toBe(202);
  const pending = await vi.waitFor(async () => {
    const response = await api('/approvals?sessionId=' + id);
    expect(response.body).not.toContain('synthetic-mobile-canary');
    const item = response.json().approvals[0];
    expect(item).toMatchObject({ sessionId: id, supportedDecisions: ['deny'] });
    return item;
  }, { timeout: 10_000 });
  const route = '/approvals/' + pending.id + '/resolve';
  for (const decision of ['allow_once', 'allow_session']) {
    expect((await api(route, { decision, resolvedBy: 'mobile' })).statusCode).toBe(403);
  }
  const refused = await api(route, { decision: 'deny', resolvedBy: 'mobile' });
  expect(refused.statusCode).toBe(200);
  expect(refused.json().approval.decision).toBe('deny');
  const second = await api(route, { decision: 'deny', resolvedBy: 'mobile' });
  expect(second.statusCode).toBe(409);
  expect(second.json()).toMatchObject({ code: 'E_ALREADY_RESOLVED', resolvedBy: 'mobile' });
  for (const done of finish.values()) done();
  await vi.waitFor(async () => {
    expect((await api('/sessions/' + id)).json().session.status).toBe('idle');
  }, { timeout: 10_000 });
});

it('replays paired creation after restart without opening a second task', async () => {
  const id = await sessionFor('restart');
  const beforeCount = turns.length;
  const body = { requestId: 'restart-turn', text: 'resume', origin: 'model' };
  const sent = await api('/sessions/' + id + '/turns', body);
  expect(sent.statusCode).toBe(202);
  await vi.waitFor(() => expect(finish.size).toBe(1), { timeout: 10_000 });
  for (const done of finish.values()) done();
  await vi.waitFor(async () => {
    expect((await api('/sessions/' + id)).json().session.status).toBe('idle');
  }, { timeout: 10_000 });
  await daemon.stop();
  await boot();
  const replay = await api('/sessions', createInput('restart'));
  expect(replay.statusCode, replay.body).toBe(200);
  expect(replay.json()).toMatchObject({ session: { id }, deduplicated: true });
  const repeat = await api('/sessions/' + id + '/turns', body);
  expect(repeat.json()).toMatchObject({ sessionId: id, requestId: body.requestId, turnId: sent.json().turnId, deduplicated: true, status: 'completed' });
  expect(turns).toHaveLength(beforeCount + 1);
});

it('issues pinned TLS QR only for complete HTTPS origins, never exposing the invitation to devices', () => {
  const runtime = {
    config: { desktopId: 'fixture', desktopName: 'Test', lanEnabled: true, port: 10000 },
    paths: {}, getBoundPort: () => 10000,
    getRemoteUrl: () => 'https://desk.example.test:9922', remoteTlsConfigured: true,
    remoteTlsFingerprint256: Array(32).fill('AD').join(':'), stopRemoteAccess: async () => {},
  };
  const svc = new RemoteMobileService({ listDevices: () => [] } as never, runtime as never, () => {});
  svc.generatePairingCode();
  const invitation = svc.buildStatus(true).activePairing!;
  const parsed = new URL(invitation.qrUri);
  expect(parsed.protocol).toBe('harnessmate:');
  expect(parsed.host).toBe('pair');
  expect(parsed.searchParams.get('f')).toBe('ad'.repeat(32));
  expect(parsed.searchParams.get('v')).toBe('2');
  expect(parsed.searchParams.get('c')).toBe(invitation.code);
  expect(parsed.searchParams.get('u')).toBe(runtime.getRemoteUrl());
  expect(svc.buildStatus(false).activePairing).toBeNull();
  runtime.getRemoteUrl = () => 'http://desk.example.test:9922';
  expect(svc.buildStatus(true).activePairing?.qrUri).toBe('');
  runtime.getRemoteUrl = () => 'https://desk.example.test:9922/path';
  expect(svc.buildStatus(true).activePairing?.qrUri).toBe('');
  svc.dispose();
});

it('enforces conservative text and metadata policies', async () => {
  for (const name of ['.harnessmate/today.md', '.git/config', '.env', 'pkg/.env.test', 'config/private_key.json',
    '.gitconfig', '.gitmodules', 'foo/../outside', '/absolute', 'C:/other', '.aws/config', 'secret.key', 'file.txt:stream', 'nested\\evil.txt']) {
    expect(permittedReviewPath(name), name).toBe(false);
  }
  expect(scrubText('Authorization: Bearer synthetic-mobile-canary')).not.toContain('synthetic-mobile-canary');
  const hidden = await reviewPairedChanges(workspace, {
    kind: 'file', path: '.env.local', staged: false, read: () => { throw new Error('should not be read'); },
  });
  expect(hidden).toEqual({ issue: 'scope' });
});

it('protects paired WS, filters session replay, and disconnects revoked devices', async () => {
  const id = await sessionFor('socket');
  const phone = await pair();
  const ws = new WebSocket('ws://127.0.0.1:' + boundPort + '/api/v1/ws', {
    headers: { authorization: 'Bearer ' + phone },
  });
  const received: Record<string, unknown>[] = [];
  ws.on('message', (frame) => { received.push(JSON.parse(frame.toString())); });
  try {
    await once(ws, 'open');
    await vi.waitFor(() => expect(received.some((row) => row.op === 'hello')).toBe(true));
    for (const frame of [
      { op: 'subscribe_service', contract: 'chat.view.v1', instanceId: 'hm.plugin.chat-default', subscriptionId: 'one' },
      { op: 'subscribe_command_output', sessionId: id, toolCallId: 'test' },
      { op: 'subscribe_attention' },
    ]) ws.send(JSON.stringify(frame));
    ws.send(JSON.stringify({ op: 'subscribe', sessionId: id, afterSeq: 0 }));
    await vi.waitFor(() => {
      expect(received.filter((row) => row.code === 'E_PERMISSION_DENIED')).toHaveLength(3);
      expect(received.some((row) => row.op === 'replay_complete' && row.sessionId === id)).toBe(true);
    }, { timeout: 5_000 });
    expect(received.some((row) => row.op === 'service_batch')).toBe(false);
    const closed = once(ws, 'close');
    const res = await daemon.app.inject({
      method: 'DELETE', url: '/api/v1/remote/devices/' + deviceId, headers: host,
    });
    expect(res.statusCode).toBe(200);
    expect((await closed)[0]).toBe(4001);
    expect((await api('/sessions', undefined, phone)).statusCode).toBe(401);
    expect((await api('/sessions')).statusCode).toBe(200);
  } finally { ws.terminate(); }
  const synthetic = {
    seq: 1, sessionId: id, createdAt: 1, turnId: 'fixture', type: 'tool.completed',
    payload: { toolName: 'file', toolCallId: 'one', rawOutput: 'SYNTHETIC_RAW', diffPreview: 'SYNTHETIC_RAW' },
  };
  expect(safeEvent(synthetic as Parameters<typeof safeEvent>[0]).payload).toEqual({ toolName: 'file', toolCallId: 'one' });
});

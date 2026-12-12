import fs from 'node:fs';
import path from 'node:path';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';
import { afterEach, expect, it } from 'vitest';
import { createTestDaemon as createDaemon, type DaemonWithTestStore as DaemonInstance } from './support/test-daemon.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const tmp = process.env.HARNESSMATE_TEST_TMP ?? path.join(root, '.tmp/w3/tests');
const daemons: DaemonInstance[] = [];
const sockets: WebSocket[] = [];
afterEach(async () => {
  for (const ws of sockets.splice(0)) ws.close();
  for (const daemon of daemons.splice(0)) await daemon.stop();
});

async function start() {
  fs.mkdirSync(tmp, { recursive: true });
  const dataDir = fs.mkdtempSync(path.join(tmp, 'ui-services-'));
  const daemon = createDaemon({ dataDir, port: 0 });
  daemons.push(daemon);
  const address = await daemon.start();
  return { daemon, ...address };
}

it('loads the actual React resource and invokes view state across the public transport with stale generation rejection', async () => {
  const { daemon } = await start();
  const doc = await daemon.app.inject({ url: '/api/v1/plugins/hm.plugin.chat-default/ui-doc?path=ui/index.html' });
  expect(doc.statusCode, doc.body).toBe(200);
  expect(doc.json().html).toContain('id="root"');
  expect(doc.json().html).toContain('data-inlined-from=');
  const call = (runId: string, method: string, args: unknown[], contract = 'chat.view.v1') => daemon.app.inject({
    method: 'POST', url: '/api/v1/plugin-instances/hm.plugin.chat-default/services/call',
    payload: { runId, method, args, contract, instanceId: 'hm.plugin.chat-default' },
  });
  const run = doc.json().runId;
  expect((await call('expired', 'readViewState', [{ sessionId: 'old' }])).statusCode).toBe(409);
  expect((await call(run, 'constructor', [])).statusCode).toBe(400);
  expect((await call(run, 'spawn', [], 'harness.mcp-config.v1')).statusCode).toBe(400);
  const write = await call(run, 'writeViewState', [{ sessionId: 'old', patch: { text: '不自动发送', attachments: [{ id: 'a' }], scrollTop: 120 } }]);
  expect(write.statusCode, write.body).toBe(200);
  await call(run, 'editViewState', [{ sessionId: 'old', operation: { type: 'addTerminalContext', chip: { id: 'terminal' } } }]);
  const state = (await call(run, 'readViewState', [{ sessionId: 'old' }])).json().value.value.state;
  expect(state).toMatchObject({ text: '不自动发送', attachments: [{ id: 'a' }], terminalContexts: [{ id: 'terminal' }], scrollTop: 120 });
  expect(daemon.store.listSessions()).toHaveLength(0);
  const old = run;
  await daemon.pluginManager.togglePlugin('hm.plugin.chat-default', false);
  expect((await call(old, 'readViewState', [{ sessionId: 'old' }])).statusCode).toBe(409);
});

it('supports the bundled chat on the local browser without giving it general resource access', async () => {
  const { daemon, port } = await start();
  const id = 'hm.plugin.chat-default';
  const doc = await daemon.app.inject({ url: `/api/v1/plugins/${id}/ui-doc?path=ui/index.html` });
  expect(doc.statusCode, doc.body).toBe(200);
  const sessionId = 'qa-chat-scope';
  const call = (contract: string, method: string, args: unknown[], origin = `http://127.0.0.1:${port}`) => daemon.app.inject({
    method: 'POST', url: `/api/v1/plugin-instances/${id}/services/call`,
    headers: { host: `127.0.0.1:${port}`, origin },
    payload: { runId: doc.json().runId, contract, method, args, sessionId },
  });
  expect(daemon.pluginManager.isTrustedLocalUiCaller(id)).toBe(false);
  const info = await call('session.data.v1', 'getStreamInfo', []);
  expect(info.statusCode, info.body).toBe(200);
  expect(info.json().value).toMatchObject({ ok: true, value: { stream: expect.any(Object) } });
  const read = await call('session.data.v1', 'getSession', [{ sessionId }]);
  expect(read.statusCode, read.body).toBe(200);
  const events = await call('session.data.v1', 'listEvents', [{ sessionId, afterSeq: 0, limit: 10 }]);
  expect(events.statusCode, events.body).toBe(200);
  // An unregistered session cannot execute a turn, but this request should reach
  // the runtime service rather than fail the UI permission check.
  const send = await call('session.runtime.v1', 'sendTurn', [{ sessionId, requestId: 'qa-turn', text: 'QA' }]);
  expect(send.statusCode, send.body).toBe(200);
  expect(send.json().value).toMatchObject({ ok: false });
  expect((await call('session.data.v1', 'getSession', [{ sessionId: 'other' }])).statusCode).toBe(403);
  expect((await call('session.data.v1', 'listWorkspaces', [])).statusCode).toBe(403);
  expect((await call('session.data.v1', 'getStreamInfo', [], 'https://example.invalid')).statusCode).toBe(403);
});

it('allows an untrusted chat instance to sync only sessions bound to it', async () => {
  const { daemon, port } = await start();
  const pluginId = 'hm.plugin.chat-lite';
  const pluginDir = path.join(root, 'plugins/examples', pluginId);
  const linked = (await daemon.pluginManager.linkDevPlugin(pluginDir)).find(plugin => plugin.id === pluginId);
  expect(linked?.packageDigest).toBeTruthy();
  const grant = await daemon.app.inject({
    method: 'PUT', url: `/api/v1/plugins/${pluginId}/permissions`,
    payload: { workspaceId: '__global__', digest: linked?.packageDigest, capability: 'storage:plugin', granted: true },
  });
  expect(grant.statusCode, grant.body).toBe(200);
  await daemon.pluginManager.togglePlugin(pluginId, true);
  expect(daemon.pluginManager.isTrustedLocalUiCaller(pluginId)).toBe(false);

  const workspace = await daemon.sessionManager.addWorkspace(tmp, 'Chat binding fixture');
  const session = await daemon.sessionManager.createSession({
    workspaceId: workspace.id, harnessId: 'codex', title: 'Scoped history fixture', permissionMode: 'manual',
  });
  const run = daemon.pluginManager.getInstancePackageRoot(pluginId)?.runId;
  expect(run).toBeTruthy();
  const call = (method: string, args: unknown[], scope: Record<string, unknown> = {}) => daemon.app.inject({
    method: 'POST', url: `/api/v1/plugin-instances/${pluginId}/services/call`,
    headers: { host: `127.0.0.1:${port}`, origin: `http://127.0.0.1:${port}` },
    payload: { runId: run, contract: 'session.data.v1', sessionId: session.id, method, args, ...scope },
  });
  expect((await call('getStreamInfo', [])).statusCode).toBe(403);
  await daemon.pluginManager.setSessionBinding(session.id, 'chat.view.v1', pluginId);

  const info = await call('getStreamInfo', []);
  expect(info.statusCode, info.body).toBe(200);
  expect(info.json().value).toMatchObject({ ok: true, value: { stream: expect.any(Object) } });
  const read = await call('getSession', [{ sessionId: session.id }]);
  expect(read.statusCode, read.body).toBe(200);
  expect(read.json().value).toMatchObject({ ok: true, value: { session: { id: session.id } } });
  expect((await call('listEvents', [{ sessionId: session.id, afterSeq: 0 }])).statusCode).toBe(200);
  expect((await call('getSession', [{ sessionId: 'other' }])).statusCode).toBe(403);
  expect((await call('getStreamInfo', [], { instanceId: 'arbitrary-provider' })).statusCode).toBe(403);
  expect((await call('listWorkspaces', [])).statusCode).toBe(403);

  await daemon.pluginManager.setSessionBinding(session.id, 'chat.view.v1', null);
  expect((await call('getStreamInfo', [])).statusCode).toBe(403);
  await daemon.pluginManager.setWorkspaceBinding(workspace.id, 'chat.view.v1', pluginId);
  expect((await call('getStreamInfo', [], { workspaceId: 'ignored-workspace' })).statusCode).toBe(200);
  expect((await call('getStreamInfo', [], { sessionId: 'other', workspaceId: workspace.id })).statusCode).toBe(403);
});

it('accepts only inline attachment bytes from a workspace-authorized local composer', async () => {
  const { daemon, port } = await start();
  const id = 'hm.plugin.study-mate';
  const plugin = (await daemon.pluginManager.linkDevPlugin(path.join(root, 'plugins/local', id))).find(p => p.id === id);
  await daemon.pluginManager.togglePlugin(id, true);
  const workspace = await daemon.sessionManager.addWorkspace(tmp, 'Study test');
  const { id: sessionId } = await daemon.sessionManager.createSession({
    workspaceId: workspace.id, harnessId: 'codex', title: 'Study test', permissionMode: 'manual',
  });
  const runId = daemon.pluginManager.getInstancePackageRoot(id)?.runId;
  const input = { sessionId, workspaceId: workspace.id, name: '笔记.md', mimeType: 'text/markdown',
    base64: Buffer.from('测试内容').toString('base64') };
  const call = (changes = {}, overrides = {}) => daemon.app.inject({
    method: 'POST', url: '/api/v1/plugin-instances/' + id + '/services/call',
    headers: { host: '127.0.0.1:' + port, origin: 'http://127.0.0.1:' + port },
    payload: { runId, contract: 'session.attachments.v1', sessionId, workspaceId: workspace.id,
      method: 'save', args: [{ ...input, ...changes }], ...overrides },
  });
  for (const capability of ['session:read', 'session:send']) {
    expect((await call()).statusCode).toBe(403);
    const grant = await daemon.app.inject({
      method: 'PUT', url: '/api/v1/plugins/' + id + '/permissions',
      payload: { workspaceId: workspace.id, digest: plugin?.packageDigest, capability, granted: true, coverFuture: true },
    });
    expect(grant.statusCode, grant.body).toBe(200);
  }
  expect((await call({ sessionId: 'other' })).statusCode).toBe(403);
  expect((await call({ workspaceId: 'other' }, { workspaceId: 'other' })).statusCode).toBe(403);
  expect((await call({ sourcePath: 'file.md' })).statusCode).toBe(403);
  expect((await call({}, { method: 'resolveRead' })).statusCode).toBe(403);
  expect((await call({}, { instanceId: 'other' })).statusCode).toBe(403);
  expect((await call({}, { runId: 'expired' })).statusCode).toBe(409);
  const saved = await call();
  expect(saved.statusCode, saved.body).toBe(200);
  expect(fs.readFileSync(saved.json().value.value.attachment.path, 'utf8')).toBe('测试内容');
}, 60000);

it('acknowledges before snapshot, batches service events, isolates instances and cancels on the shared websocket', async () => {
  const { daemon, port } = await start();
  const ws = new WebSocket(`ws://127.0.0.1:${port}/api/v1/ws`, { headers: { Authorization: `Bearer ${daemon.config.localToken}` } });
  sockets.push(ws);
  const messages: any[] = [];
  ws.on('message', raw => messages.push(JSON.parse(raw.toString())));
  await once(ws, 'open');
  ws.send(JSON.stringify({ op: 'subscribe_service', subscriptionId: 'one', contract: 'chat.view.v1', instanceId: 'hm.plugin.chat-default' }));
  const until = async (fn: () => boolean) => {
    const deadline = Date.now() + 5000;
    while (!fn() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
    expect(fn()).toBe(true);
  };
  await until(() => messages.some(frame => frame.op === 'service_batch' && frame.reset));
  for (let seq = 0; seq < 100; seq++) daemon.pluginManager.host.publishServiceChannel('chat.view.v1', 'hm.plugin.chat-default', { seq, text: '中文代码工具' });
  daemon.pluginManager.host.publishServiceChannel('chat.view.v1', 'another-instance', { forbidden: true });
  await until(() => messages.filter(f => f.op === 'service_batch').flatMap(f => f.events).length === 100);
  const frames = messages.filter(f => f.op === 'service_batch' && f.events.length);
  expect(frames.length).toBeLessThan(5);
  expect(frames.flatMap(f => f.events).map(e => e.payload.seq)).toEqual(Array.from({ length: 100 }, (_, i) => i));
  ws.send(JSON.stringify({ op: 'unsubscribe_service', subscriptionId: 'one' }));
  ws.send(JSON.stringify({ op: 'ping', ts: 123 }));
  await until(() => messages.some(f => f.op === 'pong' && f.ts === 123));
  const before = messages.length;
  daemon.pluginManager.host.publishServiceChannel('chat.view.v1', 'hm.plugin.chat-default', { after: true });
  await new Promise(resolve => setTimeout(resolve, 40));
  expect(messages).toHaveLength(before);
});

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, expect, it, vi } from 'vitest';
import { HmAdapter } from '../src/harnesses/hm-adapter.js';
import type { NormalizedAdapterEvent } from '../src/harnesses/types.js';
import { createDaemon } from '../src/server/app.js';
import { createModelFixture, toolStep } from '../../../scripts/hm-cli-fixture.mjs';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const worker = path.join(root, 'packages/hm-cli/src/cli.mjs');
const tmp = process.platform === 'win32' ? 'D:/HarnessMate/tmp/hm-cli-p0' : tmpdir();
const dirs: string[] = [];
const cleanup: (() => Promise<void>)[] = [];
function fixtureDir() {
  mkdirSync(tmp, { recursive: true });
  const dir = mkdtempSync(path.join(tmp, 'hm-'));
  dirs.push(dir);
  return dir;
}
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
  vi.unstubAllEnvs();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
});
const edit = () => toolStep('op-edit', 'edit_file', { path: 'app.txt', oldText: 'before', newText: 'after' });
const final = { chunks: [{ content: '修改完成' }], usage: { prompt_tokens: 7, completion_tokens: 4 } };

async function connect(steps: unknown[], permissionMode: 'manual' | 'plan' = 'manual') {
  const model = await createModelFixture(steps);
  cleanup.push(() => model.close());
  const cwd = fixtureDir();
  const file = path.join(cwd, 'app.txt');
  writeFileSync(file, 'before');
  const adapter = new HmAdapter('hm', { worker, baseUrl: model.baseUrl, apiKey: 'fixture-key', model: 'dummy' });
  const session = await adapter.createSession({ cwd, permissionMode });
  cleanup.push(() => session.dispose());
  const events: NormalizedAdapterEvent[] = [];
  session.onEvent(event => events.push(event));
  async function until<T extends NormalizedAdapterEvent['type']>(type: T) {
    return vi.waitFor(() => {
      const event = events.find(e => e.type === type);
      if (!event) throw new Error('Missing ' + type + ' in ' + JSON.stringify(events));
      return event as Extract<NormalizedAdapterEvent, {type:T}>;
    }, { timeout: 8_000 });
  }
  return { model, file, session, events, until };
}

it('hands off once and streams read, edit, shell, usage and one final answer through a real worker', async () => {
  const { model, file, session, events, until } = await connect([
    toolStep('op-read', 'read_file', { path: 'app.txt' }), edit(),
    toolStep('op-shell', 'run_command', { command: 'node -e "process.exit(1)"' }), final,
  ]);
  const onDispatch = vi.fn();
  const receipt = await session.sendTurn({ turnId: 'first', text: '继续',
    contextSync: { deltaMarkdown: 'previous-state', portableItems: [], isWarmBinding: false, onDispatch } });
  expect(receipt).toEqual({ driverUsed: 'prompt_envelope' });
  expect(onDispatch).toHaveBeenCalledTimes(1);
  const approval = await until('approval.requested');
  expect(readFileSync(file, 'utf8')).toBe('before');
  expect(approval.diffPreview).toContain('after');
  await session.resolveApproval(approval.nativeRequestId, 'allow_once');
  await vi.waitFor(() => expect(events.filter(e => e.type === 'approval.requested')).toHaveLength(2), { timeout: 6000 });
  const command = events.find(e => e.type === 'approval.requested' && e.toolKind === 'shell');
  if (command?.type !== 'approval.requested') throw new Error('Missing command review');
  await session.resolveApproval(command.nativeRequestId, 'allow_once');
  await until('turn.completed');
  expect(readFileSync(file, 'utf8')).toBe('after');
  expect(events.filter(e => e.type === 'tool.call.completed').map(e => e.status)).toEqual(['success', 'success', 'error']);
  expect(events.filter(e => e.type === 'message.assistant.completed')).toHaveLength(1);
  expect((await until('usage.updated')).usage).toMatchObject({ inputTokens: 7, outputTokens: 4 });
  expect(JSON.stringify(events)).not.toContain('fixture-key');
  expect(JSON.stringify(model.requests[0].messages).match(/previous-state/g)).toHaveLength(1);
  expect(model.requests).toHaveLength(4);
});

it.each(['deny', 'cancel'])('does not write after %s or stale approval', async action => {
  const { session, file, until } = await connect([edit()]);
  await session.sendTurn({ turnId: 'approval', text: 'edit' });
  const { nativeRequestId } = await until('approval.requested');
  if (action === 'deny') await session.resolveApproval(nativeRequestId, 'deny');
  else await session.interrupt();
  await until(action === 'deny' ? 'turn.failed' : 'turn.cancelled');
  await expect(session.resolveApproval(nativeRequestId, 'allow_once')).rejects.toThrow();
  expect(readFileSync(file, 'utf8')).toBe('before');
});

it.each(['plan', 'cut', 'budget'])('blocks unsafe or incomplete execution (%s)', async action => {
  const { session, events, file, until } = await connect([{ ...edit(), truncate: action === 'cut' }],
    action === 'plan' ? 'plan' : 'manual');
  await session.sendTurn({ turnId: 'guard', text: 'edit', turnOptions: { maxSteps: action === 'budget' ? 1 : 12 } });
  await until('turn.failed');
  expect(events.some(e => e.type === 'approval.requested')).toBe(false);
  expect(readFileSync(file, 'utf8')).toBe('before');
});

it('round-trips a V10 turn through a built plugin and host auto policy, then unloads', async () => {
  const bundle = process.env.HM_ORCHESTRATION_TEST_BUNDLE_ROOT || path.join(root, 'plugins/bundled');
  expect(existsSync(path.join(bundle, 'core.harness.hm/runtime/hm-worker.mjs'))).toBe(true);
  const model = await createModelFixture([edit(), final]);
  cleanup.push(() => model.close());
  vi.stubEnv('HM_BASE_URL', model.baseUrl);
  vi.stubEnv('HM_MODEL', 'dummy');
  vi.stubEnv('HM_API_KEY', 'fixture-key');
  const cwd = fixtureDir();
  const file = path.join(cwd, 'app.txt');
  writeFileSync(file, 'before');
  const daemon = createDaemon({ dataDir: fixtureDir(), port: 0, hostOverride: '127.0.0.1',
    webDistDir: null, bundledPluginsDir: bundle });
  cleanup.push(() => daemon.stop());
  const {port} = await daemon.start();
  expect(daemon.registry.get('hm')?.providerPluginId).toBe('core.harness.hm');
  const api = async (route: string, body?: object) => {
    const response = await fetch('http://127.0.0.1:' + port + '/api/v1/' + route, body && {
      method: 'POST', headers: {'content-type':'application/json'}, body: JSON.stringify(body),
    });
    if (!response.ok) throw new Error(await response.text());
    return response.json();
  };
  const { workspace } = await api('workspaces', {rootPath:cwd, name:'fixture'});
  const { session } = await api('sessions', {workspaceId: workspace.id, harnessId:'hm', model:'dummy', permissionMode:'auto'});
  const url = 'sessions/' + session.id;
  await api(url + '/turns', { text:'edit', requestId:'hm-once', turnOptions:{maxSteps:2} });
  await vi.waitFor(async () => {
    const {events} = await api(url + '/events');
    const types = events.map((event: {type:string}) => event.type);
    expect(types).toContain('turn.completed');
    expect(types).toContain('approval.resolved');
  }, { timeout: 15000, interval: 200 });
  expect(readFileSync(file, 'utf8')).toBe('after');
  expect(model.requests.length).toBe(2);
  await daemon.pluginManager.togglePlugin('core.harness.hm', false);
  expect(daemon.registry.get('hm')).toBeUndefined();
  expect((await api(url)).session.id).toBe(session.id);
}, 90_000);

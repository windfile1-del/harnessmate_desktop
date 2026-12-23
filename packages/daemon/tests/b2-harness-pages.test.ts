import fs from 'node:fs';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { createDaemon, type DaemonInstance } from '../src/server/app.js';

let daemon: DaemonInstance | undefined;
let root: string | undefined;
let savedEnv: Record<string, string | undefined> | undefined;

afterEach(async () => {
  await daemon?.stop();
  daemon = undefined;
  vi.restoreAllMocks();
  if (savedEnv) {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    savedEnv = undefined;
  }
  if (root) {
    try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch { /* best-effort Windows cleanup */ }
  }
});

it('loads the default usage and MCP assets through their selected plugin instances and revokes their routes on disable', async () => {
  const tempRoot = process.env.HARNESSMATE_TEST_TMP ?? path.resolve(import.meta.dirname, '../../../data/test-tmp');
  fs.mkdirSync(tempRoot, { recursive: true });
  root = fs.mkdtempSync(path.join(tempRoot, 'hm-b2-pages-'));
  const fakeHome = path.join(root, 'isolated-home');
  fs.mkdirSync(path.join(fakeHome, '.codex'), { recursive: true });
  fs.mkdirSync(path.join(fakeHome, '.claude'), { recursive: true });
  fs.mkdirSync(path.join(fakeHome, '.gemini'), { recursive: true });
  savedEnv = {
    HOME: process.env.HOME,
    USERPROFILE: process.env.USERPROFILE,
    CODEX_HOME: process.env.CODEX_HOME,
    CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR,
    GEMINI_HOME: process.env.GEMINI_HOME,
  };
  process.env.HOME = fakeHome;
  process.env.USERPROFILE = fakeHome;
  process.env.CODEX_HOME = path.join(fakeHome, '.codex');
  process.env.CLAUDE_CONFIG_DIR = path.join(fakeHome, '.claude');
  process.env.GEMINI_HOME = path.join(fakeHome, '.gemini');

  daemon = createDaemon({ dataDir: root, port: 0, hostOverride: '127.0.0.1' });
  await daemon.start();
  for (const [contract, slotId] of [['harness.usage.v1', 'account-usage'], ['harness.mcp-config.v1', 'mcp-config']]) {
    const selection = (await daemon.app.inject(`/api/v1/plugins/services/resolve?contract=${contract}`)).json();
    expect(selection.status).toBe('ready');
    const plugin = daemon.pluginManager.listInstalled().find((item) => item.instanceId === selection.instanceId);
    expect(plugin?.contributes.slots).toContainEqual(expect.objectContaining({ slot: 'workspace.pages', id: slotId, ui: 'ui/panel.html' }));
    const document = await daemon.app.inject(`/api/v1/plugins/${selection.instanceId}/ui-doc?path=ui/panel.html`);
    expect(document.statusCode).toBe(200);
    expect(document.json().html).toContain("bridge.call('plugin.route'");
  }
  const usage = (await daemon.app.inject('/api/v1/plugins/services/resolve?contract=harness.usage.v1')).json().instanceId;
  const mcp = (await daemon.app.inject('/api/v1/plugins/services/resolve?contract=harness.mcp-config.v1')).json().instanceId;
  const route = (instance: string, suffix: string) => `/api/v1/plugin-instances/${instance}/routes${suffix}`;
  const log = await daemon.app.inject(route(usage, '/log'));
  expect(log.statusCode).toBe(200);
  expect(log.json()).toMatchObject({ rows: [], available: true });
  expect((await daemon.app.inject(route(usage, '/log?before=-1'))).statusCode).toBe(400);
  const accountsRes = await daemon.app.inject(route(usage, '/accounts'));
  expect(accountsRes.statusCode).toBe(200);
  expect(Array.isArray(accountsRes.json().accounts)).toBe(true);
  expect((await daemon.app.inject(route(usage, '/policy'))).statusCode).toBe(200);
  expect((await daemon.app.inject({ method: 'PUT', url: route(usage, '/policy'), payload: { mode: 'invalid' } })).statusCode).toBe(400);
  expect((await daemon.app.inject(route(mcp, '/servers'))).statusCode).toBe(200);
  const addRes = await daemon.app.inject({
    method: 'POST',
    url: route(mcp, '/servers'),
    payload: { name: 'test', transport: 'http', url: 'http://127.0.0.1:1', targetHarnesses: ['codex'] },
  });
  expect(addRes.statusCode).toBe(200);
  expect(Array.isArray(addRes.json().results)).toBe(true);
  for (const [instance, suffix] of [[usage, '/accounts'], [mcp, '/servers']]) {
    await daemon.pluginManager.togglePlugin(instance, false);
    expect((await daemon.app.inject(route(instance, suffix))).statusCode).toBe(503);
    await daemon.pluginManager.togglePlugin(instance, true);
    expect((await daemon.app.inject(route(instance, suffix))).statusCode).toBe(200);
  }
}, 60_000);

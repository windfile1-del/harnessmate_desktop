import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { HarnessRegistry } from '../src/harnesses/registry.js';
import { PluginManager } from '../src/plugins/plugin-manager.js';
import { shouldDeferBundledReload, watchBundledBuilds, type ReloadPluginDescriptor } from '../src/plugins/bundled-build-watcher.js';

const id = 'core.test-reload';
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { while (cleanups.length) await cleanups.pop()!(); });

function fixture(safeMode = false) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hm-build-test-')));
  const base = path.join(root, 'base');
  const log = path.join(root, 'executed.txt');
  function write(dir: string, code: string, plugin = id) {
    const pack = path.join(dir, plugin);
    fs.mkdirSync(pack, { recursive: true });
    fs.writeFileSync(path.join(pack, 'harnessmate-plugin.json'), JSON.stringify({
      id: plugin, name: 'test', description: 'test', version: '1.0.0', category: 'workflow',
      apiVersion: 4, engines: { pluginApi: '^4.0' }, main: 'index.mjs', executionMode: 'in-process', contributes: {},
    }));
    fs.writeFileSync(path.join(pack, 'index.mjs'), "import fs from 'node:fs'; export function apply(){" +
      "const log = " + JSON.stringify(log) + "; " + code + "}");
  }
  write(base, "fs.appendFileSync(log,'A')");
  const manager = new PluginManager(path.join(root, 'plugins'), new HarnessRegistry(), () => [],
    { bundledPluginsDir: base, safeMode });
  cleanups.push(async () => { await manager.close(); fs.rmSync(root, { recursive: true, force: true }); });
  return { manager, root, base, write, trace: () => fs.readFileSync(log, 'utf8') };
}

it('re-imports changed code at the same path, including when the manifest version is unchanged', async () => {
  const { manager, base, write, trace } = fixture();
  await manager.reloadAll();
  write(base, "fs.appendFileSync(log,'B')");
  await manager.reloadAll();
  await manager.reloadAll();
  expect(trace()).toBe('AB');
});

it('waits for idle, loads a new directory including its dependencies, survives rescan and restores failed candidates', async () => {
  const { manager, root, write, trace } = fixture();
  await manager.reloadAll();
  const revision = randomUUID();
  const dir = path.join(root, revision, 'plugins/bundled');
  write(dir, "fs.appendFileSync(log,value)");
  const entry = path.join(dir, id, 'index.mjs');
  fs.writeFileSync(path.join(dir, id, 'helper.mjs'), "export const value='B'");
  fs.writeFileSync(entry, "import {value} from './helper.mjs';" + fs.readFileSync(entry, 'utf8'));
  let busy = true;
  const notify = vi.fn();
  const stop = watchBundledBuilds(root, manager, () => busy, notify);
  try {
    fs.writeFileSync(path.join(root, 'request.json'), JSON.stringify({ revision, ids: [id] }));
    await new Promise(resolve => setTimeout(resolve, 500));
    expect(trace()).toBe('A');
    busy = false;
    await vi.waitFor(() => expect(notify).toHaveBeenCalledOnce(), { timeout: 5000 });
    expect(JSON.parse(fs.readFileSync(path.join(root,'result.json'),'utf8'))).toEqual({ revision, result: 'applied' });
    expect(trace()).toBe('AB');
    await manager.reloadAll();
    expect(trace()).toBe('AB');
    const bad = path.join(root, 'failed');
    write(bad, "throw Error('broken')");
    await expect(manager.applyBundledBuild(bad, [id], () => false)).rejects.toThrow();
    expect(manager.getInstancePackageRoot(id)?.packageRoot).toBe(path.join(dir, id));
    expect(trace()).toBe('ABB');
    expect(manager.host.status(id)?.state).toBe('ACTIVE');
    await expect(manager.applyBundledBuild(dir, ['unlisted'], () => false)).rejects.toThrow();
    await expect(manager.applyBundledBuild(dir, [id], () => false)).resolves.toBe('unchanged');
  } finally { stop(); }
});

it('refuses development replacements during recovery', async () => {
  const { manager, base } = fixture(true);
  await manager.reloadAll();
  await expect(manager.applyBundledBuild(base, [id], () => false)).rejects.toThrow('恢复模式');
});

it('scopes busy checks to changed plugin IDs and skips busy when unchanged', async () => {
  const { manager, root, base, write } = fixture();
  await manager.reloadAll();
  const seen: Array<readonly string[] | undefined> = [];
  await expect(manager.applyBundledBuild(base, [id], (changedIds) => {
    seen.push(changedIds);
    return true;
  })).resolves.toBe('unchanged');
  expect(seen).toEqual([]);

  const nextDir = path.join(root, 'next');
  write(nextDir, "fs.appendFileSync(log,'B')");
  await expect(manager.applyBundledBuild(nextDir, [id], (changedIds) => {
    seen.push(changedIds);
    return true;
  })).resolves.toBe('busy');
  expect(seen).toEqual([[id]]);
});

it('only defers bundled hot reloads when active turns depend on the changed plugins', () => {
  const plugins: ReloadPluginDescriptor[] = [
    { id: 'hm.plugin.v10-html-native', category: 'ui', provides: ['application.view.v1'] },
    { id: 'hm.plugin.computer-use', category: 'ui', provides: ['interaction.windows.v1', 'session.interaction.internal'] },
    { id: 'core.account-usage', category: 'telemetry', provides: ['harness.usage.v1'] },
    { id: 'hm.plugin.history-source-codex', category: 'workflow', provides: ['history.source.v1'] },
    { id: 'core.harness.agy', category: 'harness', provides: ['harness.driver.v1', 'harness.driver.agy.v1'] },
    { id: 'core.harness.codex', category: 'harness', provides: ['harness.driver.v1', 'harness.driver.codex.v1'] },
    { id: 'hm.plugin.session-runtime-default', category: 'workflow', provides: ['session.runtime.v1'] },
    { id: 'hm.plugin.session-data-default', category: 'workflow', provides: ['session.data.v1'] },
    { id: 'hm.plugin.approval-center', category: 'workflow', provides: ['runtime.requests.v1'] },
    { id: 'core.session-model-tools', category: 'mcp', provides: ['session.model-tools.v1'] },
    { id: 'core.context-bridge', category: 'workflow', hasRuntimeHook: true, provides: ['session.handoff.v1'] },
    { id: 'hm.plugin.ui-shared', category: 'ui', provides: ['custom.shared.v1'] },
    { id: 'hm.plugin.runtime-helper', category: 'workflow', inject: ['custom.shared.v1'] },
  ];
  const activeTurns = [{
    sessionId: 'sess_1',
    harnessId: 'gemini-agy',
    dataInstanceId: 'hm.plugin.session-data-default',
  }];
  const check = (changedIds?: readonly string[], turns = activeTurns) => shouldDeferBundledReload({
    changedIds,
    activeTurns: turns,
    plugins,
    resolveDriverInstanceId: (h) => (h === 'gemini-agy' ? 'core.harness.agy' : undefined),
  });

  // Idle: never defer
  expect(check(['hm.plugin.session-runtime-default'], [])).toBe(false);
  // Safe while agy turn is active
  expect(check(['hm.plugin.v10-html-native'])).toBe(false);
  expect(check(['core.account-usage'])).toBe(false);
  expect(check(['hm.plugin.history-source-codex'])).toBe(false);
  expect(check(['core.harness.codex'])).toBe(false);
  expect(check(['hm.plugin.v10-html-native', 'core.harness.codex'])).toBe(false);
  // Blocking while agy turn is active
  expect(check(['core.harness.agy'])).toBe(true);
  expect(check(['hm.plugin.v10-html-native', 'core.harness.agy'])).toBe(true);
  expect(check(['hm.plugin.session-runtime-default'])).toBe(true);
  expect(check(['hm.plugin.session-data-default'])).toBe(true);
  expect(check(['hm.plugin.approval-center'])).toBe(true);
  expect(check(['core.session-model-tools'])).toBe(true);
  expect(check(['hm.plugin.computer-use'])).toBe(true);
  expect(check(['core.context-bridge'])).toBe(true);
  // Transitive dependent cascade
  expect(check(['hm.plugin.ui-shared'])).toBe(true);
  // Unknown / empty scope fails safe
  expect(check(['unknown.plugin'])).toBe(true);
  expect(check([])).toBe(true);
  expect(check(undefined)).toBe(true);
});

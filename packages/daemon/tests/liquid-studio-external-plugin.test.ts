import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { APPLICATION_VIEW_CONTRACT } from '@harnessmate/plugin-api';
import { HarnessMateStore } from './support/compat-store.js';
import { HarnessRegistry } from '../src/harnesses/registry.js';
import { GLOBAL_WORKSPACE_SCOPE, PluginPermissionService } from '../src/plugin-host/permissions/permissions.js';
import { PluginManager } from '../src/plugins/plugin-manager.js';
import { readPluginPackage } from '../src/plugins/plugin-package.js';
import { auditPluginPackage } from '../src/plugins/plugin-static-audit.js';

const TEMP_ROOT = 'D:/HarnessMate/b5-tmp/liquid-studio-tests';
const REPO_ROOT = path.resolve(__dirname, '../../..');
const BUNDLED_DIR = path.join(REPO_ROOT, 'plugins', 'bundled');
const LIQUID_STUDIO_DIR = path.join(REPO_ROOT, 'plugins', 'external', 'hm.plugin.liquid-studio');

function makeTempEnv(tag: string) {
  const dir = path.join(TEMP_ROOT, `${tag}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);
  const pluginsDir = path.join(dir, 'plugins');
  fs.mkdirSync(pluginsDir, { recursive: true });
  const dbPath = path.join(dir, 'harnessmate.sqlite');
  const store = new HarnessMateStore(dbPath);
  const registry = new HarnessRegistry();
  const permissions = new PluginPermissionService(store.kernelDb);
  const manager = new PluginManager(pluginsDir, registry, () => [], {
    kernelDb: store.kernelDb,
    permissions,
    bundledPluginsDir: BUNDLED_DIR,
  });
  return { dir, pluginsDir, store, registry, permissions, manager };
}

describe('External plugin hm.plugin.liquid-studio packaging, audit & hot-reload', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  it('passes readPluginPackage and static security audit with zero blocking issues', () => {
    const pack = readPluginPackage(LIQUID_STUDIO_DIR);
    expect(pack.manifest.id).toBe('hm.plugin.liquid-studio');
    expect(pack.manifest.provides).toEqual(['application.view.v1', 'chat.view.v1']);
    expect(pack.files.has('ui/shell-module.mjs')).toBe(true);
    expect(pack.files.has('ui/chat-module.mjs')).toBe(true);

    const record: Record<string, string> = {};
    for (const [k, buf] of pack.files) {
      record[k] = buf.toString('utf8');
    }
    const audit = auditPluginPackage(record, pack.manifest);
    expect(audit.blockingIssues).toEqual([]);
  });

  it('links in dev mode, binds application.view.v1 & chat.view.v1, and hot-reloads cleanly', async () => {
    const env = makeTempEnv('dev-hot-reload');
    cleanups.push(async () => {
      await env.manager.close();
      env.store.close();
      fs.rmSync(env.dir, { recursive: true, force: true });
    });

    await env.manager.reloadAll();

    // Link external plugin in Dev Mode
    const afterLink = await env.manager.linkDevPlugin(LIQUID_STUDIO_DIR);
    const linkedInfo = afterLink.find((p) => p.id === 'hm.plugin.liquid-studio');
    expect(linkedInfo?.packageDigest).toBeTruthy();

    // Grant storage:plugin with coverFuture so hot reloads preserve permission seamlessly
    env.permissions.setPermission(
      linkedInfo!,
      {
        workspaceId: GLOBAL_WORKSPACE_SCOPE,
        digest: linkedInfo!.packageDigest!,
        capability: 'storage:plugin',
        granted: true,
        coverFuture: true,
      },
      { workspaceVerified: true },
    );

    await env.manager.togglePlugin('hm.plugin.liquid-studio', true);

    // Bind both application.view.v1 and chat.view.v1 to external Liquid Studio
    await env.manager.setCompositionBinding(APPLICATION_VIEW_CONTRACT, 'hm.plugin.liquid-studio');
    await env.manager.setCompositionBinding('chat.view.v1', 'hm.plugin.liquid-studio');

    const appRes = env.manager.resolveServiceSelection(APPLICATION_VIEW_CONTRACT);
    expect(appRes.status).toBe('ready');
    expect(appRes.instanceId).toBe('hm.plugin.liquid-studio');

    const chatRes = env.manager.resolveServiceSelection('chat.view.v1');
    expect(chatRes.status).toBe('ready');
    expect(chatRes.instanceId).toBe('hm.plugin.liquid-studio');

    // Verify application.view.v1 & chat.view.v1 services work over isolated storage
    const appSvc = env.manager.host.getServiceByInstance<{
      getInfo: () => Promise<{ ok: boolean; value: { info: { layoutId: string; supportsHotSwap: boolean } } }>;
      writeLayoutState: (req: { scope: string; patch: Record<string, unknown> }) => Promise<{ ok: boolean; value: { state: Record<string, unknown> } }>;
      readLayoutState: (req: { scope: string }) => Promise<{ ok: boolean; value: { state: Record<string, unknown> } }>;
    }>('hm.plugin.liquid-studio', APPLICATION_VIEW_CONTRACT);
    expect(appSvc).toBeTruthy();
    const info = await appSvc!.getInfo();
    expect(info.ok).toBe(true);
    expect(info.value.info.layoutId).toBe('hm.plugin.liquid-studio');
    expect(info.value.info.supportsHotSwap).toBe(true);

    await appSvc!.writeLayoutState({ scope: 'default', patch: { atmosphere: 'aurora' } });
    const state = await appSvc!.readLayoutState({ scope: 'default' });
    expect(state.value.state.atmosphere).toBe('aurora');

    const chatSvc = env.manager.host.getServiceByInstance<{
      editViewState: (req: { sessionId: string; operation: { type: string; text?: string } }) => Promise<{ ok: boolean; value: { state: { text?: string } } }>;
      readViewState: (req: { sessionId: string }) => Promise<{ ok: boolean; value: { state: { text?: string } } }>;
    }>('hm.plugin.liquid-studio', 'chat.view.v1');
    expect(chatSvc).toBeTruthy();
    await chatSvc!.editViewState({ sessionId: 'sess-1', operation: { type: 'setText', text: '热重载测试草稿' } });
    const chatState = await chatSvc!.readViewState({ sessionId: 'sess-1' });
    expect(chatState.value.state.text).toBe('热重载测试草稿');

    // Verify dev-mode hot reload succeeds cleanly
    const reloaded = await env.manager.reloadDevPlugin('hm.plugin.liquid-studio', true);
    const pluginInfo = reloaded.find((p) => p.id === 'hm.plugin.liquid-studio');
    expect(pluginInfo?.enabled).toBe(true);
    expect(pluginInfo?.devMode).toBe(true);
    expect(pluginInfo?.loadError).toBeNull();
  });
});

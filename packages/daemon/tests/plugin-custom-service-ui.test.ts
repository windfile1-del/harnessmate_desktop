import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { createDaemon } from '../src/server/app.js';

it('lets a plugin page discover a compatible custom service without a core binding', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-custom-ui-'));
  const bundledPluginsDir = path.join(root, 'plugins');
  function pack(id: string, version?: string) {
    const dir = path.join(bundledPluginsDir, id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'harnessmate-plugin.json'), JSON.stringify({
      id, name: id, description: 'Test plugin', version: '1.0.0', category: 'workflow', apiVersion: 4,
      engines: { pluginApi: '^4.0' }, contributes: {},
      ...(version ? { main: 'index.mjs', executionMode: 'in-process', provides: ['demo.notes.v1'] } : {}),
    }));
    if (version) fs.writeFileSync(path.join(dir, 'index.mjs'),
      "export function apply(ctx){ctx.provide('demo.notes.v1',{echo:value=>value},{version:'" + version + "'})}");
  }
  pack('demo.page');
  pack('demo.provider', '1.0.0');
  pack('demo.second', '2.0.0');
  const daemon = createDaemon({ dataDir: path.join(root,'data'), port: 0, bundledPluginsDir });
  try {
    await daemon.pluginManager.reloadAll();
    const runId = daemon.pluginManager.getInstancePackageRoot('demo.page')!.digest;
    const call = (overrides: object) => daemon.app.inject({
      method: 'POST', url: '/api/v1/plugin-instances/demo.page/services/call',
      payload: { runId, contract: 'demo.notes.v1', method: 'echo', args: ['hello'],
        versionRange: '^1.0.0', allowSingleCandidate: true, ...overrides },
    });
    const result = await call({});
    expect(result.statusCode, result.body).toBe(200);
    expect(result.json()).toMatchObject({resolution:{source:'single',instanceId:'demo.provider'}, value:'hello'});
    expect((await call({allowSingleCandidate:false})).statusCode).toBe(400);
    expect((await call({versionRange:'*'})).statusCode).toBe(400);
    expect((await call({instanceId:'demo.second'})).statusCode).toBe(400);
    expect((await call({contract:'internal.notes.internal'})).statusCode).toBe(400);
    expect((await call({contract:'session.data.v1',method:'listWorkspaces'})).statusCode).toBe(403);
    expect((await call({runId:'stale'})).statusCode).toBe(409);
  } finally {
    await daemon.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

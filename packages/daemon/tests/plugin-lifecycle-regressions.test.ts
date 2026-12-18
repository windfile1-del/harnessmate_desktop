import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { it, vi } from 'vitest';
import { createDaemon } from '../src/server/app.js';
import {
  hashFiles, MANIFEST_FILE, packageFromFilesRecord, readPluginPackage,
  readRevisionPointer, revisionDirectory, writeRevisionPointer,
} from '../src/plugins/plugin-package.js';
import { generatePublisherKeyPair, signPluginRelease } from '../src/plugins/plugin-registry.js';

const id = 'fixture.lifecycle';
const url = '/' + id + '/ui-doc?path=ui/index.html';
const slash = '/inspect-life now';
const base = (version = '1.0.0', extra: Record<string, unknown> = {}) => ({
  id, name: 'Fixture', description: 'Temporary UI fixture', version,
  apiVersion: 4, engines: { pluginApi: '^4.0' },
  contributes: {
    slots: [{ slot: 'inspector.tabs', id: 'view', title: 'UI', ui: 'ui/index.html' }],
    slashCommands: [{ command: 'inspect-life', description: 'Inspect', template: version + ' {{args}}' }],
  },
  ...extra,
});

async function createFixture(root: string) {
  const dataDir = path.join(root, 'data');
  const bundledPluginsDir = path.join(root, 'empty-bundle');
  fs.mkdirSync(bundledPluginsDir);
  const start = async () => {
    // No TCP listener, installed user packages, external commands or actual network.
    const daemon = createDaemon({ dataDir, port: 0, webDistDir: null, hostOverride: '127.0.0.1', bundledPluginsDir });
    await daemon.pluginManager.reloadAll();
    return daemon;
  };
  let daemon = await start();
  const source = (name: string, version?: string, extra?: Record<string, unknown>) => {
    const dirPath = path.join(root, name);
    fs.mkdirSync(path.join(dirPath, 'ui'), { recursive: true });
    fs.writeFileSync(path.join(dirPath, MANIFEST_FILE), JSON.stringify(base(version, extra)));
    fs.writeFileSync(path.join(dirPath, 'ui', 'index.html'), '<!doctype html><p>' + name + '</p>');
    return { mode: 'local_dir' as const, dirPath };
  };
  const call = async (route: string, payload?: object, method: 'POST' | 'PUT' | 'GET' | 'PATCH' | 'DELETE' = 'POST') =>
    daemon.app.inject({ method, url: '/api/v1/plugins' + route, remoteAddress: '127.0.0.1', payload });
  const install = async (request: object) => {
    const preview = await call('/preview', request);
    assert.equal(preview.statusCode, 200, preview.body);
    const { digest, installedDigest, requiresTrust } = preview.json();
    return call('/install', { ...request, expectedDigest: digest, expectedInstalledDigest: installedDigest, trustCode: requiresTrust });
  };
  const info = (name = id) => daemon.pluginManager.listInstalled().find((plugin) => plugin.id === name);
  const pkgDir = path.join(dataDir, 'plugins', id);
  return {
    dataDir, pkgDir, source, call, install, info,
    manager: () => daemon.pluginManager,
    pointer: () => readRevisionPointer(pkgDir)!,
    restart: async () => { await daemon.stop(); daemon = await start(); },
    close: () => daemon.stop(),
  };
}

function check(name: string, test: (fixture: Awaited<ReturnType<typeof createFixture>>) => Promise<void>) {
  it('plugin lifecycle: ' + name, async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-life-'));
    const fixture = await createFixture(root);
    try { await test(fixture); }
    finally {
      await fixture.close();
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    }
  });
}

for (const [file, bad] of [['patch.yml', 'broken: ['], ['patch.yml', 'null'], ['profile.json', ''], ['profile.json', '{bad']] as const) {
  check('does not enable a disabled import after invalid ' + file + ': ' + JSON.stringify(bad), async (f) => {
    const request = f.source('safe');
    assert.equal((await f.install(request)).statusCode, 201);
    assert.equal((await f.call('/' + id, { enabled: false }, 'PATCH')).statusCode, 200);
    fs.writeFileSync(path.join(f.dataDir, file), bad);
    await f.restart();
    assert.ok(f.manager().getComposition().error);
    assert.equal(f.info()?.enabled, false);
    assert.equal(f.manager().expandSlashCommand(slash).text, slash);
    assert.equal((await f.call(url, undefined, 'GET')).statusCode, 404);
    assert.equal((await f.call('/install', request)).statusCode, 400);
    assert.equal(fs.readFileSync(path.join(f.dataDir, file), 'utf8'), bad);
  });
}

check('enabling just one package in an empty profile stays opt-in across restarts', async (f) => {
  fs.writeFileSync(path.join(f.dataDir, 'profile.json'), '{"bundles":[]}');
  await f.restart();
  await f.install(f.source('a'));
  await f.install(f.source('b', '1.0.0', { id: 'fixture.other', contributes: {} }));
  assert.equal(f.info()?.enabled, false);
  assert.equal(f.info('fixture.other')?.enabled, false);
  await f.call('/' + id, { enabled: true }, 'PATCH');
  for (let i = 0; i < 2; ++i) {
    if (i) await f.restart();
    assert.equal(f.info()?.runtimeState, 'ACTIVE');
    assert.equal(f.info('fixture.other')?.enabled, false);
  }
  await f.call('/' + id, { enabled: false }, 'PATCH');
  assert.ok(f.manager().isEmptyComposition());
});

check('a PENDING update cannot supersede an ACTIVE revision, including after restart', async (f) => {
  await f.install(f.source('v1'));
  const pointer = f.pointer();
  const failed = await f.install(f.source('v2', '2.0.0', { inject: ['fixture.missing'] }));
  assert.equal(failed.statusCode, 400);
  assert.match(failed.json().error, /fixture\.missing/);
  for (let i = 0; i < 2; ++i) {
    if (i) await f.restart();
    assert.equal(f.info()?.runtimeState, 'ACTIVE');
    assert.deepEqual(f.pointer(), pointer);
    assert.deepEqual(fs.readdirSync(path.join(f.pkgDir, '.revisions')), [pointer.current]);
    assert.equal(f.manager().expandSlashCommand(slash).text, '1.0.0 now');
    assert.equal((await f.call(url, undefined, 'GET')).statusCode, 200);
  }
});

check('a fresh install may still wait for its missing dependency', async (f) => {
  assert.equal((await f.install(f.source('wait', '1.0.0', { inject: ['fixture.missing'] }))).statusCode, 201);
  assert.equal(f.info()?.runtimeState, 'PENDING');
  assert.deepEqual(f.info()?.missingServices, ['fixture.missing']);
});

check('identical reimport preserves rollback and different bytes at the same version are not ignored', async (f) => {
  const first = f.source('v1');
  const second = f.source('v2', '2.0.0');
  await f.install(first);
  await f.install(second);
  const pointer = f.pointer();
  assert.equal((await f.install(second)).statusCode, 201);
  assert.deepEqual(f.pointer(), pointer);
  assert.equal(fs.readdirSync(path.join(f.pkgDir, '.revisions')).length, 2);
  assert.equal((await f.call('/' + id + '/rollback')).statusCode, 200);
  await f.restart();
  assert.equal(f.info()?.version, '1.0.0');
  const changed = f.source('changed', '1.0.0');
  assert.equal((await f.install(changed)).statusCode, 201);
  assert.notEqual(f.pointer().currentDigest, pointer.previousDigest);
});

check('unlinks a shadowing dev package without losing the installed package or its UI', async (f) => {
  const normal = f.source('normal');
  const dev = f.source('dev', '2.0.0');
  await f.install(normal);
  const pointer = f.pointer();
  assert.equal((await f.call('/dev/link', { dirPath: dev.dirPath })).statusCode, 200);
  assert.equal(f.info()?.sourceKind, 'dev');
  await f.restart();
  assert.equal(f.info()?.version, '2.0.0');
  assert.equal((await f.call('/dev/' + id, undefined, 'DELETE')).statusCode, 200);
  assert.equal(f.info()?.sourceKind, 'installed');
  assert.equal(f.info()?.version, '1.0.0');
  assert.deepEqual(f.pointer(), pointer);
  assert.ok(fs.existsSync(dev.dirPath));
  assert.match((await f.call(url, undefined, 'GET')).json().html, /normal/);
});

check('a dev-only unlink does not leave a disabled ghost entry', async (f) => {
  const request = f.source('dev');
  await f.call('/dev/link', { dirPath: request.dirPath });
  await f.call('/' + id, { enabled: false }, 'PATCH');
  await f.call('/dev/' + id, undefined, 'DELETE');
  assert.ok(!f.manager().getComposition().entries.some((entry) => entry.name === id));
  await f.install(request);
  assert.equal(f.info()?.runtimeState, 'ACTIVE');
});

for (const enabled of [true, false]) {
  check('missing trust requires explicit digest-bound recovery; enabled=' + enabled, async (f) => {
    await f.install(f.source('before'));
    const current = f.source('with-command', '2.0.0', {
      contributes: { harnesses: [{ id: 'fixture-acp', command: 'fixture-never-run', displayName: 'Fixture' }] },
    });
    await f.install(current);
    if (!enabled) await f.call('/' + id, { enabled: false }, 'PATCH');
    const original = f.pointer();
    writeRevisionPointer(f.pkgDir, { ...original, currentTrusted: undefined });
    await f.restart();
    assert.ok(f.info()?.requiresReconfirmation);
    assert.equal(f.info()?.enabled, false);
    assert.equal(f.info()?.runtimeState, 'FAILED');
    assert.equal(f.manager().isPluginEnabled(id), false);
    const installed = { mode: 'installed', pluginId: id };
    const preview = (await f.call('/preview', installed)).json();
    assert.equal(preview.requiresTrust, true);
    assert.equal(preview.manifest.contributes.harnesses[0].command, 'fixture-never-run');
    assert.equal(preview.installedDigest, original.currentDigest);
    const reviewed = { ...installed, expectedDigest: preview.digest, expectedInstalledDigest: preview.installedDigest };
    assert.equal((await f.call('/install', reviewed)).statusCode, 400);
    assert.equal((await f.call('/install', { ...reviewed, trustCode: true, expectedDigest: '0'.repeat(64) })).statusCode, 400);
    assert.equal(f.pointer().currentTrusted, undefined);
    assert.equal((await f.call('/install', { ...reviewed, trustCode: true })).statusCode, 201);
    assert.deepEqual(f.pointer(), original);
    await f.restart();
    assert.equal(f.info()?.enabled, enabled);
    assert.ok(!f.info()?.requiresReconfirmation);
    assert.equal(f.info()?.canRollback, true);
  });
}

check('refuses reconfirmation after bytes change between preview and install', async (f) => {
  await f.install(f.source('with-command', '1.0.0', {
    contributes: { harnesses: [{ id: 'fixture-acp', command: 'fixture-never-run', displayName: 'Fixture' }] },
  }));
  const pointer = f.pointer();
  writeRevisionPointer(f.pkgDir, { ...pointer, currentTrusted: undefined });
  await f.restart();
  const req = { mode: 'installed', pluginId: id };
  const preview = (await f.call('/preview', req)).json();
  fs.appendFileSync(path.join(revisionDirectory(f.pkgDir, pointer.current), 'ui/index.html'), 'changed');
  assert.equal((await f.call('/install', {
    ...req, trustCode: true, expectedDigest: preview.digest, expectedInstalledDigest: preview.installedDigest,
  })).statusCode, 409);
  assert.equal(f.pointer().currentTrusted, undefined);
  assert.equal((await f.call('/reload')).statusCode, 200);
  assert.ok(!f.info()?.requiresReconfirmation);
  assert.equal(f.info()?.enabled, false);
  assert.equal(f.manager().isPluginEnabled(id), false);
  await f.restart();
  assert.ok(!f.info()?.requiresReconfirmation);
  assert.equal(f.manager().isPluginEnabled(id), false);
});

check('aliases contribute exactly one command while any instance is active', async (f) => {
  await f.install(f.source('aliased'));
  for (const alias of ['alias-one', 'alias-two']) {
    const response = await f.call('/composition/instances', { id: alias, name: id, disabled: false }, 'PUT');
    assert.equal(response.statusCode, 200, response.body);
    assert.equal(f.manager().listActiveSlashCommands().length, 1);
  }
  assert.equal(f.manager().isInstanceEnabled(id), false);
  assert.equal(f.manager().expandSlashCommand(slash).text, '1.0.0 now');
  await f.call('/alias-two', { enabled: false }, 'PATCH');
  await f.restart();
  assert.equal(f.manager().isInstanceEnabled('alias-one'), true);
  assert.equal(f.manager().isInstanceEnabled('alias-two'), false);
  assert.equal(f.manager().expandSlashCommand(slash).text, '1.0.0 now');
  assert.equal((await f.install(f.source('aliased-wait', '2.0.0', { inject: ['fixture.missing'] }))).statusCode, 400);
  await f.call('/alias-one', { enabled: false }, 'PATCH');
  assert.equal(f.manager().expandSlashCommand(slash).text, slash);
  await f.call('/alias-two', { enabled: true }, 'PATCH');
  assert.equal(f.manager().expandSlashCommand(slash).text, '1.0.0 now');
});

check('rejects a missing module before publishing UI or changing the pointer', async (f) => {
  const request = f.source('no-module', '1.0.0', { contributes: {
    slots: [{ slot: 'inspector.tabs', id: 'view', title: 'UI', ui: 'ui/index.html', module: 'ui/panel.mjs' }],
  } });
  for (const endpoint of ['/preview', '/install']) {
    const reply = await f.call(endpoint, request);
    assert.equal(reply.statusCode, 400);
    assert.match(reply.json().error, /ui\/panel\.mjs/);
  }
  assert.equal(f.info(), undefined);
  fs.writeFileSync(path.join(request.dirPath, 'ui/panel.mjs'), 'export {};');
  assert.equal((await f.install(request)).statusCode, 201);
  assert.equal((await f.call('/' + id + '/ui/ui/panel.mjs', undefined, 'GET')).statusCode, 200);
});

check('canonical digest is order independent and checks all bytes against legacy digests', async (f) => {
  const dir = f.source('digest').dirPath;
  fs.writeFileSync(path.join(dir, 'ui.css'), 'p{color:blue}');
  fs.writeFileSync(path.join(dir, 'Z.css'), 'p{color:red}');
  const disk = readPluginPackage(dir);
  const reversed = new Map([...disk.files].reverse());
  assert.equal(hashFiles(reversed), disk.digest);
  assert.equal(packageFromFilesRecord(Object.fromEntries(reversed)).digest, disk.digest);
  const previous = createHash('sha256');
  for (const [name, buf] of disk.files) previous.update(JSON.stringify([name, buf.length])).update(buf);
  const legacy = previous.digest('hex');
  assert.equal(readPluginPackage(dir, legacy).digest, legacy);
  assert.equal(packageFromFilesRecord(Object.fromEntries(reversed), legacy).digest, legacy);
  fs.appendFileSync(path.join(dir, 'ui.css'), 'changed');
  assert.notEqual(readPluginPackage(dir, legacy).digest, legacy);
});

check('the selected signed index, digest and version survive preview, install and restart', async (f) => {
  const keys = generatePublisherKeyPair();
  const publisher = { id: 'test-pub', name: 'Test', publicKeyPem: keys.publicKeyPem };
  const publish = (label: string, version: string, legacy = false) => {
    const files = { [MANIFEST_FILE]: JSON.stringify(base(version)), 'ui.css': 'p{color:blue}', 'Z.css': 'p{margin:0}', 'ui/index.html': '<p>' + label + '</p>' };
    const pack = packageFromFilesRecord(files);
    const oldHash = createHash('sha256');
    for (const [name, buf] of pack.files) oldHash.update(JSON.stringify([name, buf.length])).update(buf);
    const packageDigest = legacy ? oldHash.digest('hex') : pack.digest;
    const entry = { id, name: label, version, description: 'Test', category: 'workflow', tags: [],
      engines: { pluginApi: '^4.0' }, publisherId: publisher.id, packageDigest, files,
      signature: signPluginRelease(keys.privateKeyPem, { id, version, packageDigest, pluginApi: '^4.0' }) };
    const file = path.join(f.dataDir, label + '.json');
    fs.writeFileSync(file, JSON.stringify({ version: 1, updatedAt: new Date().toISOString(),
      registryName: label, publishers: [publisher], entries: [entry] }));
    return { mode: 'remote_index', pluginId: id, version, packageDigest, registryUrl: pathToFileURL(file).href };
  };
  const rows = [publish('first', '1.0.0'), publish('second', '1.0.0'), publish('latest', '2.0.0', true)];
  const chosen = rows[1]!;
  assert.equal((await f.call('/registry/publishers', publisher)).statusCode, 201);
  const config = await f.call('/registry/config', { indexUrls: rows.map(r => r.registryUrl), requireSigned: true }, 'PUT');
  assert.equal(config.statusCode, 200, config.body);
  assert.equal(f.manager().listCatalog().filter(row => row.signatureStatus === 'verified').length, 3);
  const ambiguous = await f.call('/preview', { mode: chosen.mode, pluginId: id, version: chosen.version });
  assert.equal(ambiguous.statusCode, 400);
  assert.equal((await f.call('/preview', { ...chosen, packageDigest: rows[0]!.packageDigest })).statusCode, 400);
  const result = await f.install(chosen);
  assert.equal(result.statusCode, 201, result.body);
  assert.deepEqual(f.manager().listCatalog().filter(row => row.id === id).map(row => row.installed), [false, true, false]);
  await f.restart();
  assert.equal(f.info()?.packageDigest, chosen.packageDigest);
  assert.match((await f.call(url, undefined, 'GET')).json().html, /second/);
  const legacy = await f.install(rows[2]!);
  assert.equal(legacy.statusCode, 201, legacy.body);
  await f.restart();
  assert.equal(f.info()?.packageDigest, rows[2]!.packageDigest);
  assert.match((await f.call(url, undefined, 'GET')).json().html, /latest/);
});

check('a malformed hot reload suspends third parties until the composition is repaired', async (f) => {
  await f.install(f.source('first'));
  const pointer = f.pointer();
  const patch = path.join(f.dataDir, 'patch.yml');
  const saved = fs.readFileSync(patch);
  fs.writeFileSync(patch, 'null');
  assert.equal((await f.call('/reload')).statusCode, 200);
  assert.ok(f.manager().getComposition().error);
  assert.equal(f.info()?.enabled, false);
  assert.equal(f.manager().isPluginEnabled(id), false);
  assert.equal((await f.call(url, undefined, 'GET')).statusCode, 404);
  assert.deepEqual(f.pointer(), pointer);
  fs.writeFileSync(patch, saved);
  assert.equal((await f.call('/reload')).statusCode, 200);
  assert.equal(f.info()?.runtimeState, 'ACTIVE');
  assert.equal(f.manager().expandSlashCommand(slash).text, '1.0.0 now');
  assert.deepEqual(f.pointer(), pointer);
});

check('pointer write failure restores the live plugin and leaves no orphan revision', async (f) => {
  await f.install(f.source('first'));
  const pointer = f.pointer();
  const rename = fs.renameSync;
  const fault = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
    if (to === path.join(f.pkgDir, '.harnessmate-active.json')) throw new Error('fixture rename failure');
    rename(from, to);
  });
  try {
    const result = await f.install(f.source('second', '2.0.0'));
    assert.equal(result.statusCode, 400, result.body);
    assert.match(result.json().error, /fixture rename failure/);
  } finally {
    fault.mockRestore();
  }
  for (let i = 0; i < 2; ++i) {
    if (i) await f.restart();
    assert.deepEqual(f.pointer(), pointer);
    assert.equal(f.info()?.runtimeState, 'ACTIVE');
    assert.equal(f.manager().expandSlashCommand(slash).text, '1.0.0 now');
    assert.deepEqual(fs.readdirSync(path.join(f.pkgDir, '.revisions')), [pointer.current]);
  }
});

check('reimporting an old directory-order snapshot retains its distinct rollback version', async (f) => {
  await f.install(f.source('first'));
  const current = f.source('second', '2.0.0');
  fs.writeFileSync(path.join(current.dirPath, 'ui.css'), 'p{color:blue}');
  await f.install(current);
  const pointer = f.pointer();
  const disk = readPluginPackage(current.dirPath);
  const oldHash = createHash('sha256');
  for (const [name, buf] of disk.files) oldHash.update(JSON.stringify([name, buf.length])).update(buf);
  const currentDigest = oldHash.digest('hex');
  assert.notEqual(currentDigest, disk.digest);
  writeRevisionPointer(f.pkgDir, { ...pointer, currentDigest });
  await f.restart();
  assert.equal(f.info()?.runtimeState, 'ACTIVE');
  assert.equal((await f.install(current)).statusCode, 201);
  assert.equal(f.pointer().previous, pointer.previous);
  assert.equal(f.pointer().previousDigest, pointer.previousDigest);
  assert.equal((await f.call('/' + id + '/rollback')).statusCode, 200);
  await f.restart();
  assert.equal(f.info()?.version, '1.0.0');
});

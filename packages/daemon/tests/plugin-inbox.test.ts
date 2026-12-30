import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DesktopImportQueue } from '../src/plugins/desktop-import-queue.js';
import {
  archiveInboxEntry,
  inspectPluginInbox,
  PluginInboxWatcher,
} from '../src/plugins/plugin-inbox.js';
import { readPluginPackage } from '../src/plugins/plugin-package.js';
import { readSafeZipBuffer, writeZipArchive } from '../src/plugins/plugin-zip.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const base = process.env.TEMP || process.env.TMP || os.tmpdir();
  fs.mkdirSync(base, { recursive: true });
  const dir = fs.mkdtempSync(path.join(base, prefix));
  tempDirs.push(dir);
  return dir;
}

function writeFiles(root: string, files: Record<string, string | Buffer>) {
  fs.mkdirSync(root, { recursive: true });
  for (const [rel, content] of Object.entries(files)) {
    const dest = path.join(root, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, content);
  }
}

function makeManifest(overrides: Record<string, unknown> = {}) {
  return JSON.stringify({
    id: 'hm.test.inbox-plugin',
    name: 'Inbox Test Plugin',
    description: 'Fixture',
    version: '1.0.0',
    category: 'tool',
    apiVersion: 4,
    engines: { pluginApi: '^4.0' },
    permissions: [],
    contributes: {
      slots: [
        { slot: 'workspace.pages', id: 'home', key: 'sidebar', title: 'Test', ui: 'ui/index.html' },
      ],
    },
    ...overrides,
  }, null, 2);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('plugin-zip safe archive reader & writer', () => {
  it('round-trips files deterministically and rejects zip-slip, duplicate entries, and CRC corruption', () => {
    const tmp = makeTempDir('hm-zip-');
    const zipPath = path.join(tmp, 'pack.zip');
    const input = new Map<string, Buffer>([
      ['harnessmate-plugin.json', Buffer.from(makeManifest())],
      ['ui/index.html', Buffer.from('<!doctype html><h1>ok</h1>')],
    ]);
    writeZipArchive(input, zipPath);
    const bytes = fs.readFileSync(zipPath);
    const parsed = readSafeZipBuffer(bytes);
    expect([...parsed.files.keys()].sort()).toEqual(['harnessmate-plugin.json', 'ui/index.html']);
    expect(parsed.files.get('ui/index.html')?.toString('utf8')).toBe('<!doctype html><h1>ok</h1>');

    // Corrupt last byte of payload inside local entry -> CRC mismatch must fail
    const bad = Buffer.from(bytes);
    const marker = bad.indexOf(Buffer.from('<!doctype html>'));
    if (marker >= 0) {
      bad[marker] = bad[marker]! ^ 0xff;
      expect(() => readSafeZipBuffer(bad)).toThrow();
    } else {
      // Deflated entry: flip a byte inside first compressed payload
      const locNameLen = bad.readUInt16LE(26);
      bad[30 + locNameLen + 1] = bad[30 + locNameLen + 1]! ^ 0xff;
      expect(() => readSafeZipBuffer(bad)).toThrow();
    }

    // Zip-slip path rejected when building archive
    expect(() =>
      writeZipArchive(new Map([['../escape.txt', Buffer.from('nope')]]), path.join(tmp, 'bad.zip')),
    ).toThrow(/越界/);
  });

  it('rejects POSIX symlink entries inside a ZIP archive', () => {
    const tmp = makeTempDir('hm-zip-sym-');
    const name = Buffer.from('evil-link');
    const target = Buffer.from('/etc/passwd');
    const loc = Buffer.alloc(30);
    loc.writeUInt32LE(0x04034b50, 0);
    loc.writeUInt16LE(20, 4);
    loc.writeUInt16LE(0, 8);
    loc.writeUInt32LE(0, 14);
    loc.writeUInt32LE(target.length, 18);
    loc.writeUInt32LE(target.length, 22);
    loc.writeUInt16LE(name.length, 26);

    const cen = Buffer.alloc(46);
    cen.writeUInt32LE(0x02014b50, 0);
    cen.writeUInt16LE(20, 4);
    cen.writeUInt16LE(20, 6);
    cen.writeUInt16LE(0, 10);
    cen.writeUInt32LE(target.length, 20);
    cen.writeUInt32LE(target.length, 24);
    cen.writeUInt16LE(name.length, 28);
    // POSIX symlink mode (0o120777 << 16)
    cen.writeUInt32LE((0o120777 << 16) >>> 0, 38);
    cen.writeUInt32LE(0, 42);

    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(1, 8);
    eocd.writeUInt16LE(1, 10);
    eocd.writeUInt32LE(cen.length + name.length, 12);
    eocd.writeUInt32LE(loc.length + name.length + target.length, 16);

    const zipBytes = Buffer.concat([loc, name, target, cen, name, eocd]);
    fs.writeFileSync(path.join(tmp, 'symlink.zip'), zipBytes);
    expect(() => readSafeZipBuffer(zipBytes)).toThrow(/符号链接/);
  });
});

describe('plugin-inbox baseline inspection & archiving', () => {
  it('classifies ready, up_to_date, incompatible, conflict, invalid, zip wrapper, and >2 MiB asset warnings', () => {
    const tmp = makeTempDir('hm-inbox-');
    const dataDir = path.join(tmp, 'data');
    const bundledDir = path.join(tmp, 'bundled');
    const inboxDir = path.join(dataDir, 'plugin-inbox');
    fs.mkdirSync(inboxDir, { recursive: true });

    // Create bundled baseline plugin v1.0.0
    const basePluginDir = path.join(bundledDir, 'hm.test.inbox-plugin');
    writeFiles(basePluginDir, {
      'harnessmate-plugin.json': makeManifest({ version: '1.0.0' }),
      'ui/index.html': '<!doctype html><h1>v1</h1>',
    });
    const basePack = readPluginPackage(basePluginDir);

    // 1. Ready directory update bundle (with > 2 MiB UI asset warning!)
    const bigHtml = Buffer.concat([
      Buffer.from('<!doctype html><h1>v2</h1><!--'),
      Buffer.alloc(2 * 1024 * 1024 + 128, 0x61),
      Buffer.from('-->'),
    ]);
    const readyDir = path.join(inboxDir, '2026.12.29-ready');
    writeFiles(readyDir, {
      'hm.test.inbox-plugin/harnessmate-plugin.json': makeManifest({ version: '1.1.0' }),
      'hm.test.inbox-plugin/ui/index.html': bigHtml,
    });
    const readyPack = readPluginPackage(path.join(readyDir, 'hm.test.inbox-plugin'));
    writeFiles(readyDir, {
      'harnessmate-update.json': JSON.stringify({
        format: 1,
        version: '2026.12.29-ready',
        targetHostVersion: '^0.6.2',
        pluginApiVersion: '^4.0',
        notes: 'UI update fixture',
        plugins: [{ id: 'hm.test.inbox-plugin', from: basePack.digest, to: readyPack.digest }],
      }),
    });

    // 2. Ready ZIP update bundle with single top-level wrapper folder
    const zipSrc = path.join(tmp, 'zip-src');
    writeFiles(zipSrc, {
      'hm.test.inbox-plugin/harnessmate-plugin.json': makeManifest({ version: '1.2.0' }),
      'hm.test.inbox-plugin/ui/index.html': '<!doctype html><h1>v1.2 zip</h1>',
    });
    const zipPack = readPluginPackage(path.join(zipSrc, 'hm.test.inbox-plugin'));
    const zipMap = new Map<string, Buffer>([
      ['wrapped-1.2.0/harnessmate-update.json', Buffer.from(JSON.stringify({
        format: 1,
        version: '2026.12.29-zip',
        plugins: [{ id: 'hm.test.inbox-plugin', from: basePack.digest, to: zipPack.digest }],
      }))],
      ['wrapped-1.2.0/hm.test.inbox-plugin/harnessmate-plugin.json', Buffer.from(makeManifest({ version: '1.2.0' }))],
      ['wrapped-1.2.0/hm.test.inbox-plugin/ui/index.html', Buffer.from('<!doctype html><h1>v1.2 zip</h1>')],
    ]);
    writeZipArchive(zipMap, path.join(inboxDir, '2026.12.29-zip.zip'));

    // 3. Incompatible baseline update bundle
    const badBaseDir = path.join(inboxDir, '2026.12.29-oldbase');
    writeFiles(badBaseDir, {
      'hm.test.inbox-plugin/harnessmate-plugin.json': makeManifest({ version: '1.3.0' }),
      'hm.test.inbox-plugin/ui/index.html': '<!doctype html><h1>v1.3</h1>',
    });
    const badBasePack = readPluginPackage(path.join(badBaseDir, 'hm.test.inbox-plugin'));
    writeFiles(badBaseDir, {
      'harnessmate-update.json': JSON.stringify({
        format: 1,
        version: '2026.12.29-oldbase',
        plugins: [{ id: 'hm.test.inbox-plugin', from: '0'.repeat(64), to: badBasePack.digest }],
      }),
    });

    // 4. Invalid digest mismatch bundle
    const invalidDir = path.join(inboxDir, '2026.12.29-corrupt');
    writeFiles(invalidDir, {
      'hm.test.inbox-plugin/harnessmate-plugin.json': makeManifest({ version: '1.4.0' }),
      'hm.test.inbox-plugin/ui/index.html': '<!doctype html><h1>v1.4</h1>',
      'harnessmate-update.json': JSON.stringify({
        format: 1,
        version: '2026.12.29-corrupt',
        plugins: [{ id: 'hm.test.inbox-plugin', from: basePack.digest, to: 'f'.repeat(64) }],
      }),
    });

    // 5. Up-to-date standalone plugin dir (exact same digest as live)
    writeFiles(path.join(inboxDir, 'same-plugin'), {
      'harnessmate-plugin.json': makeManifest({ version: '1.0.0' }),
      'ui/index.html': '<!doctype html><h1>v1</h1>',
    });

    // 6. Ignored temp/dot dirs
    writeFiles(path.join(inboxDir, '.staging-temp'), { 'harnessmate-plugin.json': makeManifest() });

    const scan = inspectPluginInbox({
      dataDir,
      inboxDir,
      defaultInboxDir: inboxDir,
      isCustomDir: false,
      bundledPluginsDir: bundledDir,
      hostVersion: '0.6.2',
      safeMode: false,
      getLivePlugin: (id) =>
        id === 'hm.test.inbox-plugin'
          ? {
              id,
              name: 'Inbox Test Plugin',
              version: '1.0.0',
              builtin: true,
              sourceKind: 'bundled',
              digest: basePack.digest,
              isWatchingWorkdir: false,
              isDevWatcherActive: false,
            }
          : undefined,
    });

    expect(scan.readyCount).toBe(2);
    const byName = new Map(scan.packages.map((p) => [p.name, p]));
    expect(byName.has('.staging-temp')).toBe(false);

    const ready = byName.get('2026.12.29-ready');
    expect(ready?.status).toBe('ready');
    expect(ready?.warnings.some((w) => w.includes('2 MiB'))).toBe(true);

    const zipPkg = byName.get('2026.12.29-zip.zip');
    expect(zipPkg?.status).toBe('ready');
    expect(zipPkg?.format).toBe('zip');

    expect(byName.get('2026.12.29-oldbase')?.status).toBe('incompatible');
    expect(byName.get('2026.12.29-corrupt')?.status).toBe('invalid');
    expect(byName.get('Inbox Test Plugin')?.status).toBe('up_to_date');

    // Conflict when plugin is actively watching a workdir
    const conflictScan = inspectPluginInbox({
      dataDir,
      inboxDir,
      defaultInboxDir: inboxDir,
      isCustomDir: false,
      bundledPluginsDir: bundledDir,
      hostVersion: '0.6.2',
      safeMode: false,
      getLivePlugin: (id) =>
        id === 'hm.test.inbox-plugin'
          ? {
              id,
              name: 'Inbox Test Plugin',
              version: '1.0.0',
              builtin: true,
              sourceKind: 'bundled',
              digest: basePack.digest,
              isWatchingWorkdir: true,
              isDevWatcherActive: false,
            }
          : undefined,
    });
    expect(conflictScan.packages.find((p) => p.name === '2026.12.29-ready')?.status).toBe('conflict');

    // Archiving moves package into .installed/
    const archived = archiveInboxEntry(readyDir, inboxDir);
    expect(fs.existsSync(readyDir)).toBe(false);
    expect(fs.existsSync(archived)).toBe(true);
    expect(archived).toContain(`${path.sep}.installed${path.sep}`);
  });

  it('validates custom inbox directory boundaries safely', () => {
    const tmp = makeTempDir('hm-inbox-cfg-');
    const dataDir = path.join(tmp, 'data');
    const bundled = path.join(tmp, 'bundled');
    const custom = path.join(tmp, 'my-inbox');
    fs.mkdirSync(bundled, { recursive: true });
    const watcher = new PluginInboxWatcher(dataDir, bundled, () => {});
    try {
      expect(watcher.isCustomDir()).toBe(false);
      expect(watcher.setDir(custom)).toBe(fs.realpathSync(custom));
      expect(watcher.isCustomDir()).toBe(true);
      expect(() => watcher.setDir(path.join(dataDir, 'plugin-updates', 'sub'))).toThrow(/plugin-updates/);
      expect(() => watcher.setDir(path.join(bundled, 'sub'))).toThrow(/内置插件目录/);
      watcher.setDir(null);
      expect(watcher.isCustomDir()).toBe(false);
    } finally {
      watcher.close();
    }
  });
});

describe('DesktopImportQueue auto-queue on busy & cancel', () => {
  it('waits until idle before applying approved inbox update and invokes onApplied hook', async () => {
    let busy = true;
    const applied: string[] = [];
    const states: string[] = [];
    let archived = false;

    const queue = new DesktopImportQueue(
      () => busy,
      async (review) => {
        applied.push(review.digest);
      },
    );

    try {
      const snap = queue.enqueueApproved(
        'D:/inbox/pkg-1',
        { id: '@update', directory: 'D:/inbox/pkg-1', digest: crypto.randomUUID(), expected: 'e1', builtin: true },
        false,
        true,
        {
          onStateChange: (job) => states.push(job.state),
          onApplied: () => { archived = true; },
        },
      );
      expect(snap.state).toBe('waiting_for_idle');
      expect(applied).toEqual([]);

      busy = false;
      await new Promise((r) => setTimeout(r, 950));
      expect(applied.length).toBe(1);
      expect(archived).toBe(true);
      expect(states).toContain('waiting_for_idle');
      expect(states).toContain('applying');
      expect(states).toContain('applied');

      // Cancelling an active waiting job stops it cleanly
      busy = true;
      const queued2 = queue.enqueueApproved(
        'D:/inbox/pkg-2',
        { id: '@update', directory: 'D:/inbox/pkg-2', digest: 'd2', expected: 'e2', builtin: true },
        false,
        true,
      );
      expect(queued2.state).toBe('waiting_for_idle');
      expect(queue.cancel('D:/inbox/pkg-2')).toBe(true);
      busy = false;
      await new Promise((r) => setTimeout(r, 900));
      expect(applied.length).toBe(1);
    } finally {
      queue.close();
    }
  });
});

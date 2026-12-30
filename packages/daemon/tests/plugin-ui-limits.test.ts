import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { PluginApiError } from '@harnessmate/plugin-api';
import { readPluginPackage } from '../src/plugins/plugin-package.js';
import { MAX_UI_ASSET_BYTES, resolvePluginUiAsset } from '../src/plugins/plugin-ui.js';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('plugin-ui asset limits', () => {
  it('allows UI modules above 2 MiB up to MAX_UI_ASSET_BYTES and rejects oversized assets with E_LIMIT_EXCEEDED', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-plugin-ui-limit-'));
    tempDirs.push(dir);
    fs.mkdirSync(path.join(dir, 'ui'), { recursive: true });

    const okBytes = 2 * 1024 * 1024 + 4096;
    fs.writeFileSync(path.join(dir, 'ui', 'ok.mjs'), Buffer.alloc(okBytes, 0x20));
    const okAsset = resolvePluginUiAsset(dir, 'ui/ok.mjs');
    expect(okAsset.buffer.length).toBe(okBytes);
    expect(okAsset.contentType).toBe('application/javascript; charset=utf-8');

    const tooLargeBytes = MAX_UI_ASSET_BYTES + 1;
    fs.writeFileSync(path.join(dir, 'ui', 'too-large.mjs'), Buffer.alloc(tooLargeBytes, 0x20));
    expect(() => resolvePluginUiAsset(dir, 'ui/too-large.mjs')).toThrowError(PluginApiError);
    try {
      resolvePluginUiAsset(dir, 'ui/too-large.mjs');
    } catch (error) {
      expect(error).toBeInstanceOf(PluginApiError);
      expect((error as PluginApiError).code).toBe('E_LIMIT_EXCEEDED');
    }
  });

  it('keeps bundled hm.plugin.v10-html-native/ui/module.mjs minified and under the 2 MiB compatibility ceiling', () => {
    const modulePath = path.resolve(
      import.meta.dirname,
      '../../../plugins/bundled/hm.plugin.v10-html-native/ui/module.mjs',
    );
    const stat = fs.statSync(modulePath);
    expect(stat.size).toBeGreaterThan(100_000);
    expect(stat.size).toBeLessThan(2 * 1024 * 1024);
    const content = fs.readFileSync(modulePath, 'utf8');
    expect(content).toMatch(/export\s*\{[^}]*\bmount\b[^}]*\}/);
  });

  it('rejects plugin packages with oversized UI module assets during preflight readPluginPackage', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-plugin-preflight-'));
    tempDirs.push(dir);
    fs.mkdirSync(path.join(dir, 'ui'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'harnessmate-plugin.json'),
      JSON.stringify({
        id: 'ext.oversized-ui',
        name: 'Oversized UI',
        version: '1.0.0',
        description: 'test',
        apiVersion: 4,
        category: 'ui',
        contributes: {
          slots: [
            {
              slot: 'application.shell',
              id: 'shell',
              title: 'Oversized',
              ui: 'ui/index.html',
              module: 'ui/module.mjs',
            },
          ],
        },
      }),
    );
    fs.writeFileSync(path.join(dir, 'ui', 'index.html'), '<!doctype html><html></html>');
    fs.writeFileSync(path.join(dir, 'ui', 'module.mjs'), Buffer.alloc(MAX_UI_ASSET_BYTES + 1, 0x20));
    expect(() => readPluginPackage(dir)).toThrow(/模块文件超过.*MiB/);
  });
});

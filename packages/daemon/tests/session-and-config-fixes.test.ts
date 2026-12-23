import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadOrCreateConfig, saveConfig, type DaemonPersistedConfig } from '../src/config.js';
import { StdioJsonRpcClient } from '../src/harnesses/jsonrpc.js';
import { migrateLegacyPluginConfig } from '../src/plugins/legacy-config-migration.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const base = fs.existsSync('D:\\HarnessMate\\tmp') ? 'D:\\HarnessMate\\tmp' : os.tmpdir();
  fs.mkdirSync(base, { recursive: true });
  const dir = fs.mkdtempSync(path.join(base, prefix));
  tempDirs.push(dir);
  return dir;
}

function makeFakeChild() {
  const emitter = new EventEmitter();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const stdin = new PassThrough();
  return Object.assign(emitter, {
    stdout,
    stderr,
    stdin,
    pid: 99999,
    killed: false,
    kill: () => true,
  }) as unknown as import('node:child_process').ChildProcess;
}

afterEach(() => {
  vi.useRealTimers();
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('session, timeout, and config safety fixes', () => {
  it('renews JSON-RPC idleTimeoutMs on CLI stdout/notification activity and fires onTimeout when silent', async () => {
    vi.useFakeTimers();
    const child = makeFakeChild();
    const onTimeout = vi.fn();
    const client = new StdioJsonRpcClient(child, {
      onNotification: () => {},
      onServerRequest: () => {},
      onDiagnostic: () => {},
      onExit: () => {},
    });

    const req = client.requestWithMeta<{ ok: boolean }>(
      'session/prompt',
      { sessionId: 's1' },
      { idleTimeoutMs: 100, onTimeout },
    );

    // Keep renewing with activity beyond the initial 100ms window
    vi.advanceTimersByTime(60);
    child.stdout?.write('{"jsonrpc":"2.0","method":"session/update","params":{}}\n');
    vi.advanceTimersByTime(60);
    child.stderr?.write('progress tick\n');
    vi.advanceTimersByTime(60);

    expect(onTimeout).not.toHaveBeenCalled();

    // Now go silent past idleTimeoutMs
    vi.advanceTimersByTime(105);
    await expect(req.promise).rejects.toThrow(/idle-timed out/i);
    expect(onTimeout).toHaveBeenCalledTimes(1);
  });

  it('backs up corrupt config.json instead of silently discarding it', () => {
    const dir = makeTempDir('hm-cfg-corrupt-');
    const configPath = path.join(dir, 'config.json');
    fs.writeFileSync(configPath, '{broken json', 'utf8');
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const loaded = loadOrCreateConfig(configPath);
    expect(loaded.agyProfiles).toEqual([]);
    expect(errSpy).toHaveBeenCalled();
    const backups = fs.readdirSync(dir).filter((f) => f.startsWith('config.json.corrupt-'));
    expect(backups.length).toBe(1);
    expect(fs.readFileSync(path.join(dir, backups[0]!), 'utf8')).toBe('{broken json');
    errSpy.mockRestore();
  });

  it('preserves non-empty legacy agyProfiles when pluginConfig.harness-agy.profiles is an empty array', () => {
    const dir = makeTempDir('hm-cfg-migrate-');
    const configPath = path.join(dir, 'config.json');
    const sampleProfile = {
      instanceId: 'jio-pro',
      displayName: 'jio-pro',
      isolationMode: 'profile_isolated' as const,
      authMethod: 'oauth-personal' as const,
      appDataDirName: 'antigravity-cli',
      defaults: { linkGlobalSkills: true, syncGlobalRules: true, additionalDirectories: [] },
      enabled: true,
    };
    const cfg: DaemonPersistedConfig = {
      desktopId: 'hm-test',
      desktopName: 'test',
      port: 4789,
      lanEnabled: false,
      localToken: 'tok',
      customAcpHarnesses: [],
      harnessInstances: [],
      agyProfiles: [sampleProfile],
      binaryOverrides: {},
      disabledPlugins: [],
      pluginConfig: {
        'harness-agy': { profiles: [] },
      },
    };
    migrateLegacyPluginConfig(cfg);
    expect(cfg.agyProfiles.map((p) => p.instanceId)).toEqual(['jio-pro']);
    saveConfig(configPath, cfg);
    const saved = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    expect(saved.agyProfiles.map((p: { instanceId: string }) => p.instanceId)).toEqual(['jio-pro']);
    expect(saved.pluginConfig['harness-agy'].profiles.map((p: { instanceId: string }) => p.instanceId)).toEqual(['jio-pro']);
  });
});

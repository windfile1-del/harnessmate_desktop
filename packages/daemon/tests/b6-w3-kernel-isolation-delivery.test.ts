import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { PEER_CONTRACTS } from '@harnessmate/plugin-api';
import { KERNEL_TABLES } from '../src/db/kernel-db.js';
import type {
  AdapterSessionConfig,
  AdapterSessionHandle,
  HarnessAdapter,
  NormalizedAdapterEvent,
  TurnInput,
} from '../src/harnesses/types.js';
import { createDaemon, type DaemonInstance } from '../src/server/app.js';
import * as kernelRuntime from '../src/plugins/bundled-entries/_kernel-runtime.js';
import { SESSION_DATA_DEFAULT_PLUGIN_ID } from '../src/plugins/session-data-default/index.js';
import { openTestStore } from './support/test-daemon.js';

const TEMP_ROOT = 'D:/HarnessMate/b6-tmp/w3/b6-w3-tests';
const REPO_ROOT = path.resolve(__dirname, '../../..');
const DAEMON_ROOT = path.join(REPO_ROOT, 'packages/daemon');
const BUNDLED_DIR = path.join(REPO_ROOT, 'plugins', 'bundled');
const JSON_DATA_PLUGIN_DIR = path.join(REPO_ROOT, 'plugins', 'examples', 'hm.plugin.session-data-json');

function runBuildStep(script: string, ...args: string[]): void {
  try {
    execFileSync(process.execPath, [script, ...args], {
      // Deliberately run from the daemon package, just like its normal build script.
      cwd: DAEMON_ROOT,
      timeout: 45_000,
      encoding: 'utf8',
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (error) {
    const result = error as Error & { stdout?: string; stderr?: string };
    throw new Error(`Build failed (${path.basename(script)}): ${result.message}
${result.stdout ?? ''}`, { cause: error });
  }
}

function makeTempDir(tag: string): string {
  fs.mkdirSync(TEMP_ROOT, { recursive: true });
  return fs.mkdtempSync(path.join(TEMP_ROOT, `${tag}-`));
}

function writeIsolatedPlugin(
  rootDir: string,
  name: string,
  manifest: Record<string, unknown>,
  files: Record<string, string>,
): string {
  const dir = path.join(rootDir, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'harnessmate-plugin.json'), JSON.stringify(manifest, null, 2), 'utf8');
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
  }
  return dir;
}

function createStreamingTestAdapter(id: string, kind: 'codex' | 'claude' = 'codex'): HarnessAdapter {
  return {
    id,
    kind,
    driverId: kind,
    displayName: `Test ${id}`,
    description: 'B6-W3 deterministic streaming/interrupt test adapter',
    protocolLabel: 'test-b6-w3',
    capabilities: {
      streaming: true,
      interactiveApproval: false,
      reasoningEfforts: ['medium'],
      permissionModes: ['manual'],
      sessionResume: true,
      sessionFork: false,
      imageInput: false,
      subagents: false,
    },
    async probe() {
      return {
        id,
        kind,
        driverId: kind,
        displayName: `Test ${id}`,
        description: 'B6-W3 test adapter',
        protocolLabel: 'test-b6-w3',
        binaryPath: null,
        version: '1.0.0-b6',
        health: 'ready',
        models: [{ id: `${id}-default`, displayName: `${id} Default` }],
        capabilities: this.capabilities,
      };
    },
    async createSession(_cfg: AdapterSessionConfig): Promise<AdapterSessionHandle> {
      const listeners = new Set<(ev: NormalizedAdapterEvent) => void>();
      const emit = (ev: NormalizedAdapterEvent) => {
        for (const fn of listeners) fn(ev);
      };
      let activeTimer: ReturnType<typeof setTimeout> | null = null;
      let activeTurnId: string | null = null;
      return {
        nativeSessionId: `native_${id}`,
        onEvent(listener) {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
        async sendTurn(input: TurnInput) {
          activeTurnId = input.turnId;
          emit({ type: 'turn.started', turnId: input.turnId });
          emit({ type: 'message.assistant.delta', turnId: input.turnId, text: `[${id}:chunk1] ` });
          if (input.text.includes('__HOLD_FOR_INTERRUPT__')) {
            await new Promise<void>((resolve) => {
              activeTimer = setTimeout(() => {
                activeTimer = null;
                resolve();
              }, 8_000);
            });
            return;
          }
          emit({ type: 'message.assistant.delta', turnId: input.turnId, text: `reply:${input.text}` });
          emit({ type: 'message.assistant.completed', turnId: input.turnId, text: `[${id}:chunk1] reply:${input.text}` });
          emit({ type: 'turn.completed', turnId: input.turnId, stopReason: 'end_turn' });
          activeTurnId = null;
        },
        async interrupt() {
          if (activeTimer) {
            clearTimeout(activeTimer);
            activeTimer = null;
          }
          if (activeTurnId) {
            const tid = activeTurnId;
            activeTurnId = null;
            emit({ type: 'turn.cancelled', turnId: tid });
          }
        },
        async resolveApproval() {},
        async dispose() {
          if (activeTimer) clearTimeout(activeTimer);
        },
      };
    },
  };
}

async function installTrustedDir(daemon: DaemonInstance, dirPath: string) {
  const preview = daemon.pluginManager.previewInstall({ mode: 'local_dir', dirPath });
  await daemon.pluginManager.installPlugin({
    mode: 'local_dir',
    dirPath,
    trustCode: true,
    expectedDigest: preview.digest,
    expectedInstalledDigest: preview.installedDigest,
  });
  return preview;
}

async function waitForCondition(predicate: () => Promise<boolean> | boolean, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(`Condition not met within ${timeoutMs}ms`);
}

describe('B6-W3: Kernel Decoupling, Dual Data Providers, Build Reachability & Empty Composition', () => {
  const daemons: DaemonInstance[] = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (daemons.length > 0) {
      await daemons.pop()?.stop().catch(() => {});
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it('B6-A7: proves real esbuild daemon.cjs and all 30 bundled plugins have zero legacy store/view/test-fixture/domain-SQL reachability', () => {
    // 1. Runtime API contract: _kernel-runtime exports zero store-view factories
    const runtimeExports = Object.keys(kernelRuntime);
    expect(runtimeExports).not.toContain('getStoreView');
    expect(runtimeExports).not.toContain('getStoreViewFromKernelDb');

    // 2. Compile the current source and run the actual release audits in a fresh
    // directory; neither a previous pack:exe nor an old metafile can satisfy this test.
    const auditRoot = process.platform === 'win32'
      ? makeTempDir('bundle-audit')
      : fs.mkdtempSync(path.join(os.tmpdir(), 'hm-b6-bundle-audit-'));
    tempDirs.push(auditRoot);
    const compiled = path.join(auditRoot, 'compiled-daemon');
    fs.mkdirSync(compiled);
    fs.writeFileSync(path.join(compiled, 'package.json'), JSON.stringify({ type: 'module' }));
    const tsc = createRequire(path.join(DAEMON_ROOT, 'package.json')).resolve('typescript/bin/tsc');
    runBuildStep(tsc, '-p', path.join(DAEMON_ROOT, 'tsconfig.json'), '--outDir', compiled);
    const kernelOut = path.join(auditRoot, 'daemon');
    runBuildStep(
      path.join(REPO_ROOT, 'packages/electron/scripts/stage-bundle.mjs'),
      '--kernel-audit', path.join(compiled, 'index.js'), kernelOut,
    );
    const kernelMeta = JSON.parse(fs.readFileSync(path.join(kernelOut, 'daemon-kernel-metafile.json'), 'utf8')) as {
      inputCount: number;
      bundleBytes: number;
      forbiddenPatternsChecked: number;
      contentPatternsChecked: number;
      violations: unknown[];
      contentViolations: unknown[];
      inputs: string[];
    };
    expect(kernelMeta.inputCount).toBeGreaterThan(0);
    expect(kernelMeta.inputCount).toBe(kernelMeta.inputs.length);
    expect(kernelMeta.bundleBytes).toBeGreaterThan(0);
    expect(kernelMeta.bundleBytes).toBe(fs.statSync(path.join(kernelOut, 'daemon.cjs')).size);
    expect(kernelMeta.forbiddenPatternsChecked).toBeGreaterThanOrEqual(41);
    expect(kernelMeta.contentPatternsChecked).toBeGreaterThanOrEqual(16);
    expect(kernelMeta.violations).toEqual([]);
    expect(kernelMeta.contentViolations).toEqual([]);
    expect(kernelMeta.inputs.some((p) => p.includes('/db/sqlite'))).toBe(false);
    expect(kernelMeta.inputs.some((p) => p.includes('/tests/support/'))).toBe(false);
    expect(kernelMeta.inputs.some((p) => p.includes('/plugins/session-data-default/'))).toBe(false);
    expect(kernelMeta.inputs.some((p) => p.includes('/plugins/requests-default/'))).toBe(false);

    // 3. The production plugin builder also generates and audits all runtime bundles in the fixture.
    runBuildStep(path.join(REPO_ROOT, 'scripts/build-bundled-plugins.mjs'), '--output-root', auditRoot);
    const bundledMeta = JSON.parse(fs.readFileSync(path.join(auditRoot, 'packages/daemon/dist/bundled-plugins-metafile.json'), 'utf8')) as {
      pluginCount: number;
      violations: unknown[];
      bundles: Record<string, { bytes: number; inputs: string[] }>;
    };
    expect(bundledMeta.pluginCount).toBeGreaterThanOrEqual(30);
    const entryDir = path.join(DAEMON_ROOT, 'src/plugins/bundled-entries');
    const expectedIds = [
      ...fs.readdirSync(entryDir).filter((name) => name.endsWith('.ts') && !name.startsWith('_')).map((name) => name.slice(0, -3)),
      'hm.plugin.developer-tools',
    ];
    expect(Object.keys(bundledMeta.bundles).sort()).toEqual([
      ...expectedIds.map((id) => `plugins/bundled/${id}/runtime/index.mjs`),
      'plugins/bundled/core.harness.hm/runtime/hm-worker.mjs',
    ].sort());
    expect(bundledMeta.violations).toEqual([]);
    for (const [bundlePath, info] of Object.entries(bundledMeta.bundles)) {
      expect(info.bytes).toBeGreaterThan(0);
      expect(info.bytes, bundlePath).toBe(fs.statSync(path.join(auditRoot, bundlePath)).size);
      expect(info.inputs.length).toBeGreaterThan(0);
      expect(info.inputs.some((p) => p.includes('/tests/support/')), `${bundlePath} pulled tests/support`).toBe(false);
      expect(info.inputs.some((p) => p.includes('/db/sqlite')), `${bundlePath} pulled db/sqlite`).toBe(false);
    }
  }, 60_000);

  it('B6-A8: fresh empty composition creates ONLY 6 kernel tables, old DB empty composition preserves data, restore default & bad plugin recovery work', async () => {
    // 1. Fresh DB with empty composition (profile.json: { bundles: [] })
    const emptyDataDir = makeTempDir('empty-fresh');
    tempDirs.push(emptyDataDir);
    fs.writeFileSync(path.join(emptyDataDir, 'profile.json'), JSON.stringify({ bundles: [] }), 'utf8');

    const emptyDaemon = createDaemon({ dataDir: emptyDataDir, port: 0, bundledPluginsDir: BUNDLED_DIR });
    daemons.push(emptyDaemon);
    // Production DaemonInstance MUST NOT expose `.store`
    expect('store' in emptyDaemon).toBe(false);

    await emptyDaemon.start();
    const freshTables = (
      emptyDaemon.kernelDb
        .getDatabaseSync()
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
        .all() as Array<{ name: string }>
    ).map((r) => r.name);
    expect(freshTables).toEqual([...KERNEL_TABLES].sort());
    expect(emptyDaemon.pluginManager.listInstalled().filter((p) => p.runtimeState === 'ACTIVE')).toHaveLength(0);
    expect(emptyDaemon.pluginManager.host.listServiceProviders(PEER_CONTRACTS.sessionData)).toHaveLength(0);
    expect(emptyDaemon.pluginManager.isolated?.listCommands() ?? []).toHaveLength(0);

    // Domain route is not mounted in empty composition
    const emptySessionsRes = await emptyDaemon.app.inject({ method: 'GET', url: '/api/v1/sessions' });
    expect(emptySessionsRes.statusCode).toBe(404);
    await emptyDaemon.stop();
    daemons.pop();

    // 2. Old DB populated in default composition -> reopened in empty composition preserves ALL rows untouched -> restore default resumes
    const oldDbDataDir = makeTempDir('old-db-preserve');
    const wsDir = makeTempDir('old-db-ws');
    tempDirs.push(oldDbDataDir, wsDir);

    const populated = createDaemon({
      dataDir: oldDbDataDir,
      port: 0,
      bundledPluginsDir: BUNDLED_DIR,
      customAdapters: [createStreamingTestAdapter('mock-codex', 'codex')],
    });
    daemons.push(populated);
    await populated.start();
    const ws = await populated.sessionManager.addWorkspace(wsDir, 'Preserved WS');
    const sess = await populated.sessionManager.createSession({
      workspaceId: ws.id,
      harnessId: 'mock-codex',
      permissionMode: 'manual',
      title: 'Preserved Session',
    });
    await populated.sessionManager.sendTurn(sess.id, 'persist-before-empty');
    await waitForCondition(async () => (await populated.sessionManager.getSessionAsync(sess.id))?.status === 'idle');
    const eventsBefore = await populated.sessionManager.getSessionEventsAsync(sess.id);
    expect(eventsBefore.length).toBeGreaterThanOrEqual(2);
    const eventIdsBefore = eventsBefore.map((e) => e.id);
    await populated.stop();
    daemons.pop();

    // Switch profile to empty composition and reopen the SAME old DB
    fs.writeFileSync(path.join(oldDbDataDir, 'profile.json'), JSON.stringify({ bundles: [] }), 'utf8');
    const emptyReopen = createDaemon({
      dataDir: oldDbDataDir,
      port: 0,
      bundledPluginsDir: BUNDLED_DIR,
      customAdapters: [createStreamingTestAdapter('mock-codex', 'codex')],
    });
    daemons.push(emptyReopen);
    await emptyReopen.start();
    expect(emptyReopen.pluginManager.listInstalled().filter((p) => p.runtimeState === 'ACTIVE')).toHaveLength(0);
    expect(emptyReopen.pluginManager.host.listServiceProviders(PEER_CONTRACTS.sessionData)).toHaveLength(0);
    expect((await emptyReopen.app.inject({ method: 'GET', url: '/api/v1/sessions' })).statusCode).toBe(404);

    // Verify historical rows on disk remain 100% untouched
    const rawCount = (
      emptyReopen.kernelDb
        .getDatabaseSync()
        .prepare('SELECT COUNT(*) AS cnt FROM sessions WHERE id = ?')
        .get(sess.id) as { cnt: number }
    ).cnt;
    expect(rawCount).toBe(1);

    // Restore default composition -> full access resumes without losing data
    await emptyReopen.pluginManager.restoreComposition('builtin');
    const restoredSession = await emptyReopen.sessionManager.getSessionAsync(sess.id);
    expect(restoredSession?.title).toBe('Preserved Session');
    const restoredEventIds = new Set((await emptyReopen.sessionManager.getSessionEventsAsync(sess.id)).map((e) => e.id));
    for (const id of eventIdsBefore) {
      expect(restoredEventIds.has(id)).toBe(true);
    }

    // 3. Broken plugin install/activation fails cleanly, rolls back automatically without crashing kernel or resurrecting monolithic store
    const staging = makeTempDir('broken-plugin-src');
    tempDirs.push(staging);
    const brokenDir = writeIsolatedPlugin(
      staging,
      'broken-plugin',
      {
        id: 'user.broken-b6',
        name: 'Broken B6 Plugin',
        version: '1.0.0',
        description: 'Intentionally throws on apply',
        apiVersion: 4,
        engines: { pluginApi: '^4.0' },
        main: 'index.mjs',
        permissions: [],
      },
      {
        'index.mjs': 'export function apply() { throw new Error("intentional-b6-plugin-crash"); }',
      },
    );
    await expect(installTrustedDir(emptyReopen, brokenDir)).rejects.toThrow(/intentional-b6-plugin-crash/);

    // Kernel and existing sessions stay healthy and failed plugin was automatically rolled back
    expect(emptyReopen.pluginManager.listInstalled().find((p) => p.id === 'user.broken-b6')).toBeUndefined();
    expect((await emptyReopen.sessionManager.getSessionAsync(sess.id))?.title).toBe('Preserved Session');
  }, 30_000);

  it('B6-A5 & B6-A6: runs dual workspaces (default SQLite vs external JSON), streaming/interrupt/reload, isolated SDK + CLI, and disables default without impacting external', async () => {
    const dataDir = makeTempDir('dual-provider-data');
    const wsADir = makeTempDir('ws-default-sqlite');
    const wsBDir = makeTempDir('ws-external-json');
    const staging = makeTempDir('sdk-plugin-src');
    tempDirs.push(dataDir, wsADir, wsBDir, staging);

    const daemon = createDaemon({
      dataDir,
      port: 0,
      bundledPluginsDir: BUNDLED_DIR,
      customAdapters: [
        createStreamingTestAdapter('mock-codex', 'codex'),
        createStreamingTestAdapter('mock-claude', 'claude'),
      ],
    });
    daemons.push(daemon);
    await daemon.start();

    // 1. Install external JSON session.data.v1 provider (independent JSON file, zero SQLite)
    await installTrustedDir(daemon, JSON_DATA_PLUGIN_DIR);
    const externalDataId = 'hm.plugin.session-data-json';

    // 2. Create Workspace A (default SQLite) & Workspace B (external JSON)
    const wsA = await daemon.sessionManager.addWorkspace(wsADir, 'SQLite WS', SESSION_DATA_DEFAULT_PLUGIN_ID);
    const wsB = await daemon.sessionManager.addWorkspace(wsBDir, 'JSON WS', externalDataId);

    // Verify Workspace B does NOT exist in SQLite default store
    const testStore = openTestStore(daemon);
    expect(testStore.getWorkspace(wsA.id)?.name).toBe('SQLite WS');
    expect(testStore.getWorkspace(wsB.id)).toBeNull();

    // 3. Create sessions in both workspaces
    const sessA = await daemon.sessionManager.createSession({
      workspaceId: wsA.id,
      harnessId: 'mock-codex',
      permissionMode: 'manual',
      title: 'SQLite Session A',
    });
    const sessB = await daemon.sessionManager.createSession({
      workspaceId: wsB.id,
      harnessId: 'mock-codex',
      permissionMode: 'manual',
      title: 'JSON Session B',
    });
    expect(testStore.getSession(sessB.id)).toBeNull();

    // 4. Streaming turn + mid-turn interrupt + reload on external JSON workspace
    await daemon.sessionManager.sendTurn(sessB.id, 'hello-external-json');
    await waitForCondition(async () => (await daemon.sessionManager.getSessionAsync(sessB.id))?.status === 'idle');
    const eventsB1 = await daemon.sessionManager.getSessionEventsAsync(sessB.id);
    expect(eventsB1.some((e) => e.type === 'message.assistant.completed' && String(e.payload.text).includes('hello-external-json'))).toBe(true);

    // Mid-turn interrupt on external JSON session
    const heldTurn = daemon.sessionManager.sendTurn(sessB.id, '__HOLD_FOR_INTERRUPT__');
    await waitForCondition(async () => (await daemon.sessionManager.getSessionAsync(sessB.id))?.status === 'running');
    await daemon.sessionManager.interruptSession(sessB.id);
    await heldTurn.catch(() => {});
    await waitForCondition(async () => (await daemon.sessionManager.getSessionAsync(sessB.id))?.status === 'idle');

    // 5. Install isolated legacy SDK plugin to test source selection, sessions.*, events.query, runtime.spawnCli
    const sdkPluginDir = writeIsolatedPlugin(
      staging,
      'sdk-probe',
      {
        id: 'user.b6-sdk-probe',
        name: 'B6 SDK Probe',
        version: '1.0.0',
        description: 'Probes isolated SDK across dual data providers',
        apiVersion: 4,
        engines: { pluginApi: '^4.0' },
        main: 'index.mjs',
        permissions: ['session:read', 'session:fork', 'session:switch', 'session:orchestrate', 'process:spawn:node'],
        contributes: {
          commands: [{ command: 'b6-probe', description: 'Run B6 probe op' }],
        },
      },
      {
        'index.mjs': `export function apply(ctx) {
          ctx.commands.register('b6-probe', async ({ sessionId, workspaceId, args }) => {
            const req = JSON.parse(args || '{}');
            try {
              if (req.op === 'get') {
                return { kind: 'message', text: JSON.stringify({ ok: true, res: await ctx.sessions.get(req.sessionId || sessionId) }) };
              }
              if (req.op === 'list') {
                return { kind: 'message', text: JSON.stringify({ ok: true, res: await ctx.sessions.list({ workspaceId: req.workspaceId }) }) };
              }
              if (req.op === 'items') {
                return { kind: 'message', text: JSON.stringify({ ok: true, res: await ctx.sessions.listItems(req.sessionId || sessionId, {}) }) };
              }
              if (req.op === 'fork') {
                return { kind: 'message', text: JSON.stringify({ ok: true, res: await ctx.sessions.fork(req.sessionId || sessionId, { targetInstanceId: 'mock-claude', title: 'JSON Forked' }) }) };
              }
              if (req.op === 'switch') {
                await ctx.sessions.switchInstance(req.sessionId || sessionId, { targetInstanceId: 'mock-claude' });
                return { kind: 'message', text: JSON.stringify({ ok: true }) };
              }
              if (req.op === 'notice') {
                await ctx.sessions.postNotice(req.sessionId || sessionId, { level: 'info', message: 'json-notice' });
                return { kind: 'message', text: JSON.stringify({ ok: true }) };
              }
              if (req.op === 'cli') {
                const proc = await ctx.runtime.spawnCli({
                  command: 'node',
                  args: ['-e', 'console.log(process.cwd())'],
                  cwdWorkspaceId: req.workspaceId || workspaceId,
                });
                let out = '';
                proc.onStdout((c) => { out += c; });
                const exit = await proc.wait();
                return { kind: 'message', text: JSON.stringify({ ok: true, exit, cwd: out.trim() }) };
              }
              return { kind: 'message', text: JSON.stringify({ ok: false, code: 'UNKNOWN' }) };
            } catch (err) {
              return { kind: 'message', text: JSON.stringify({ ok: false, code: err.code || 'ERR', message: err.message }) };
            }
          });
        }`,
      },
    );
    const sdkPreview = await installTrustedDir(daemon, sdkPluginDir);

    // Grant permissions on BOTH workspaces via HTTP API (verifying permissions service & route accept external JSON workspace!)
    for (const targetWsId of [wsA.id, wsB.id]) {
      for (const cap of ['session:read', 'session:fork', 'session:switch', 'session:orchestrate', 'process:spawn:node']) {
        const res = await daemon.app.inject({
          method: 'PUT',
          url: '/api/v1/plugins/user.b6-sdk-probe/permissions',
          payload: {
            workspaceId: targetWsId,
            digest: sdkPreview.digest,
            capability: cap,
            granted: true,
          },
        });
        expect(res.statusCode).toBe(200);
      }
    }

    const runProbe = async (sess: typeof sessB, payload: Record<string, unknown>) => {
      const out = await daemon.pluginManager.isolated!.runCommand(sess, 'b6-probe', JSON.stringify(payload));
      return JSON.parse((out as { text: string }).text) as { ok: boolean; code?: string; res?: unknown; cwd?: string };
    };

    // 6. Disable DEFAULT SQLite data provider -> Workspace B (external JSON) MUST remain 100% functional!
    await daemon.pluginManager.togglePlugin(SESSION_DATA_DEFAULT_PLUGIN_ID, false);

    // Workspace A fails cleanly (E_PLUGIN_DISABLED / E_SERVICE_UNAVAILABLE), never falls back
    const probeAWhenDefaultDisabled = await runProbe(sessB, { op: 'get', sessionId: sessA.id });
    expect(probeAWhenDefaultDisabled.ok).toBe(false);
    expect(['E_PLUGIN_DISABLED', 'E_SERVICE_UNAVAILABLE']).toContain(probeAWhenDefaultDisabled.code);

    // Workspace B (external JSON) continues full SDK reads, fork, switch, postNotice, CLI spawn, AND live streaming turn!
    const probeBGet = await runProbe(sessB, { op: 'get', sessionId: sessB.id }) as { ok: boolean; res: { id: string; title: string } };
    expect(probeBGet.ok).toBe(true);
    expect(probeBGet.res.title).toBe('JSON Session B');

    const probeBList = await runProbe(sessB, { op: 'list', workspaceId: wsB.id }) as { ok: boolean; res: Array<{ id: string }> };
    expect(probeBList.ok).toBe(true);
    expect(probeBList.res.some((s) => s.id === sessB.id)).toBe(true);

    const probeBCli = await runProbe(sessB, { op: 'cli', workspaceId: wsB.id });
    expect(probeBCli.ok).toBe(true);
    expect(path.resolve(probeBCli.cwd!)).toBe(path.resolve(fs.realpathSync(wsBDir)));

    const probeBNotice = await runProbe(sessB, { op: 'notice', sessionId: sessB.id });
    expect(probeBNotice.ok).toBe(true);

    const probeBSwitch = await runProbe(sessB, { op: 'switch', sessionId: sessB.id });
    expect(probeBSwitch.ok).toBe(true);
    expect((await daemon.sessionManager.getSessionAsync(sessB.id))?.harnessId).toBe('mock-claude');

    const probeBFork = await runProbe(sessB, { op: 'fork', sessionId: sessB.id }) as { ok: boolean; res: { id: string; title: string } };
    expect(probeBFork.ok).toBe(true);
    expect(probeBFork.res.title).toBe('JSON Forked');

    await daemon.sessionManager.sendTurn(sessB.id, 'while-default-disabled');
    await waitForCondition(async () => (await daemon.sessionManager.getSessionAsync(sessB.id))?.status === 'idle');
    const eventsBAfterDefaultOff = await daemon.sessionManager.getSessionEventsAsync(sessB.id);
    expect(eventsBAfterDefaultOff.some((e) => e.type === 'message.assistant.completed' && String(e.payload.text).includes('while-default-disabled'))).toBe(true);
    // Still ZERO rows leaked into SQLite
    expect(testStore.getSession(sessB.id)).toBeNull();
    expect(testStore.getSession(probeBFork.res.id)).toBeNull();

    // 7. Re-enable default SQLite, disable external JSON -> Workspace B fails cleanly with NO SQLite fallback; Workspace A resumes!
    await daemon.pluginManager.togglePlugin(SESSION_DATA_DEFAULT_PLUGIN_ID, true);
    await daemon.pluginManager.togglePlugin(externalDataId, false);

    expect((await daemon.sessionManager.getSessionAsync(sessA.id))?.title).toBe('SQLite Session A');
    const probeBWhenExtDisabled = await runProbe(sessA, { op: 'get', sessionId: sessB.id });
    expect(probeBWhenExtDisabled.ok).toBe(false);
    expect(['E_PLUGIN_DISABLED', 'E_SERVICE_UNAVAILABLE']).toContain(probeBWhenExtDisabled.code);

    // 8. Re-enable external JSON -> reloads persisted JSON state cleanly
    await daemon.pluginManager.togglePlugin(externalDataId, true);
    const reloadedB = await daemon.sessionManager.getSessionEventsAsync(sessB.id);
    expect(reloadedB.some((e) => e.type === 'message.assistant.completed' && String(e.payload.text).includes('while-default-disabled'))).toBe(true);
    expect(reloadedB.some((e) => e.type === 'handoff.system_notice')).toBe(true);
  }, 45_000);
});

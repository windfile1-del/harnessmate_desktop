import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { CopilotCliAdapter } from '../src/harnesses/copilot-cli-adapter.js';
import { GeminiCliAdapter } from '../src/harnesses/gemini-cli-adapter.js';
import { GooseAdapter } from '../src/harnesses/goose-adapter.js';
import { KiroCliAdapter } from '../src/harnesses/kiro-cli-adapter.js';
import { OpenCodeAdapter } from '../src/harnesses/opencode-adapter.js';
import { QwenCodeAdapter } from '../src/harnesses/qwen-code-adapter.js';
import type { NormalizedAdapterEvent } from '../src/harnesses/types.js';
import { createDaemon } from '../src/server/app.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const BUNDLED_DIR = path.join(REPO_ROOT, 'plugins', 'bundled');
const TMP_ROOT = 'D:\\HarnessMate\\b5-tmp\\wave2-tests';

const tempDirs: string[] = [];
function makeTempDir(tag: string): string {
  fs.mkdirSync(TMP_ROOT, { recursive: true });
  const dir = fs.mkdtempSync(path.join(TMP_ROOT, `${tag}-`));
  tempDirs.push(dir);
  return dir;
}

function writeSyntheticCli(dir: string, baseName: string, mjsBody: string): string {
  const scriptPath = path.join(dir, `${baseName}.mjs`);
  fs.writeFileSync(scriptPath, mjsBody, 'utf8');
  if (process.platform === 'win32') {
    const cmdPath = path.join(dir, `${baseName}.cmd`);
    fs.writeFileSync(cmdPath, `@echo off\r\n"${process.execPath}" "${scriptPath}" %*\r\n`, 'utf8');
    return cmdPath;
  }
  const shPath = path.join(dir, baseName);
  fs.writeFileSync(shPath, `#!/usr/bin/env bash\nexec "${process.execPath}" "${scriptPath}" "$@"\n`, {
    encoding: 'utf8',
    mode: 0o755,
  });
  return shPath;
}

function createGenericAcpMock(opts: {
  version: string;
  models: Array<{ value: string; name: string }>;
  modes?: Array<{ id: string; name: string }>;
  envKeyToEcho?: string;
}): string {
  return `
import readline from 'node:readline';

const args = process.argv.slice(2);
if (args.includes('--version')) {
  process.stdout.write(${JSON.stringify(opts.version + '\n')});
  process.exit(0);
}

let currentModel = ${JSON.stringify(opts.models[0]?.value ?? '')};
let currentMode = ${JSON.stringify(opts.modes?.[0]?.id ?? 'default')};
const envVal = ${opts.envKeyToEcho ? `process.env[${JSON.stringify(opts.envKeyToEcho)}] || ''` : `''`};
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (!msg.method) return;
  if (msg.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: 'mock-acp', version: ${JSON.stringify(opts.version)} },
        agentCapabilities: { promptCapabilities: { image: true, embeddedContext: false } },
      },
    });
    return;
  }
  if (msg.method === 'session/new') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        sessionId: 'sess-wave2-1',
        ${opts.modes ? `modes: { currentModeId: currentMode, availableModes: ${JSON.stringify(opts.modes)} },` : ''}
        configOptions: [
          {
            id: 'model',
            name: 'Model',
            category: 'model',
            type: 'select',
            currentValue: currentModel,
            options: ${JSON.stringify(opts.models)},
          },
        ],
      },
    });
    return;
  }
  if (msg.method === 'session/set_config_option') {
    if (msg.params?.configId === 'model') currentModel = msg.params.value;
    send({ jsonrpc: '2.0', id: msg.id, result: {} });
    return;
  }
  if (msg.method === 'session/set_mode') {
    if (msg.params?.modeId) currentMode = msg.params.modeId;
    send({ jsonrpc: '2.0', id: msg.id, result: {} });
    return;
  }
  if (msg.method === 'session/prompt') {
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: msg.params.sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: {
            type: 'text',
            text: 'OK args=' + args.join(' ') + ' model=' + currentModel + ' mode=' + currentMode + (envVal ? ' env=' + envVal : ''),
          },
        },
      },
    });
    send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
    return;
  }
  if (msg.method === 'session/close') {
    send({ jsonrpc: '2.0', id: msg.id, result: {} });
  }
});
`;
}

async function waitForEvent(
  events: NormalizedAdapterEvent[],
  pred: (ev: NormalizedAdapterEvent) => boolean,
  timeoutMs = 8000,
): Promise<NormalizedAdapterEvent> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const found = events.find(pred);
    if (found) return found;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`Timed out waiting for adapter event. Seen: ${events.map((e) => e.type).join(', ')}`);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Wave-2 mainstream harnesses (Gemini CLI, OpenCode, Qwen Code, GitHub Copilot CLI, Goose, Kiro CLI)', () => {
  it('GeminiCliAdapter parses settings.json, supports --experimental-acp, maps autoEdit/yolo modes, and runs ACP turns', async () => {
    const dir = makeTempDir('gemini');
    const home = path.join(dir, 'gemini-home');
    fs.mkdirSync(home, { recursive: true });
    fs.writeFileSync(
      path.join(home, 'settings.json'),
      JSON.stringify({
        model: { name: 'gemini-2.5-pro' },
        security: { auth: { selectedType: 'oauth-personal' } },
      }),
      'utf8',
    );
    const bin = writeSyntheticCli(
      dir,
      'gemini',
      createGenericAcpMock({
        version: '0.24.0',
        models: [
          { value: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro' },
          { value: 'gemini-2.5-flash', name: 'Gemini 2.5 Flash' },
        ],
        modes: [
          { id: 'default', name: 'Default' },
          { id: 'autoEdit', name: 'Auto Edit' },
          { id: 'yolo', name: 'YOLO' },
        ],
      }),
    );

    const adapter = new GeminiCliAdapter(bin, {
      homeDir: home,
      acpFlagMode: 'experimental-acp',
      defaultModel: 'gemini-2.5-pro',
    });
    const passive = await adapter.probePassive();
    expect(passive.health).toBe('ready');
    expect(passive.version).toBe('0.24.0');
    expect(passive.accountSummary).toBe('oauth-personal');
    expect(passive.models.map((m) => m.id)).toEqual(['gemini-2.5-pro']);

    const handle = await adapter.createSession({ cwd: dir, permissionMode: 'accept_edits' });
    const events: NormalizedAdapterEvent[] = [];
    handle.onEvent((ev) => events.push(ev));
    await handle.sendTurn({ turnId: 'g-1', text: 'Hello' });
    await waitForEvent(events, (e) => e.type === 'turn.completed');
    const reply = events.find((e) => e.type === 'message.assistant.completed');
    expect(reply && 'text' in reply ? reply.text : '').toContain('--experimental-acp --model gemini-2.5-pro');
    expect(reply && 'text' in reply ? reply.text : '').toContain('mode=autoEdit');
    await handle.dispose();
  });

  it('OpenCodeAdapter parses JSONC opencode.jsonc, extracts provider models, and resolves bare model suffixes', async () => {
    const dir = makeTempDir('opencode');
    const cfgDir = path.join(dir, 'oc-cfg');
    fs.mkdirSync(cfgDir, { recursive: true });
    fs.writeFileSync(
      path.join(cfgDir, 'opencode.jsonc'),
      `{
        // Primary coding model
        "model": "anthropic/claude-sonnet-4-5",
        "small_model": "openai/gpt-5-mini",
        "provider": {
          "local": {
            "name": "Local Ollama",
            "models": {
              "qwen3-coder": { "name": "Qwen3 Coder 32B" },
            },
          },
        },
      }`,
      'utf8',
    );
    const bin = writeSyntheticCli(
      dir,
      'opencode',
      createGenericAcpMock({
        version: '1.3.2',
        models: [
          { value: 'anthropic/claude-sonnet-4-5', name: 'Claude Sonnet 4.5' },
          { value: 'local/qwen3-coder', name: 'Qwen3 Coder 32B' },
        ],
      }),
    );

    const adapter = new OpenCodeAdapter(bin, { configDir: cfgDir });
    const passive = await adapter.probePassive();
    expect(passive.health).toBe('ready');
    expect(passive.models.map((m) => m.id)).toEqual([
      'anthropic/claude-sonnet-4-5',
      'openai/gpt-5-mini',
      'local/qwen3-coder',
    ]);

    const handle = await adapter.createSession({ cwd: dir, model: 'qwen3-coder', permissionMode: 'manual' });
    const events: NormalizedAdapterEvent[] = [];
    handle.onEvent((ev) => events.push(ev));
    await handle.sendTurn({ turnId: 'oc-1', text: 'Inspect' });
    await waitForEvent(events, (e) => e.type === 'turn.completed');
    const reply = events.find((e) => e.type === 'message.assistant.completed');
    expect(reply && 'text' in reply ? reply.text : '').toContain('model=local/qwen3-coder');
    await handle.dispose();
  });

  it('QwenCodeAdapter, CopilotCliAdapter, GooseAdapter, and KiroCliAdapter parse native configs and run ACP turns', async () => {
    const dir = makeTempDir('quad');

    // Qwen Code
    const qwenHome = path.join(dir, 'qwen-home');
    fs.mkdirSync(qwenHome, { recursive: true });
    fs.writeFileSync(
      path.join(qwenHome, 'settings.json'),
      JSON.stringify({
        model: { name: 'qwen3-coder-plus' },
        modelProviders: { openai: [{ id: 'qwen3-coder-plus', name: 'Qwen3 Coder Plus' }, { id: 'qwen3-max', name: 'Qwen3 Max' }] },
        security: { auth: { selectedType: 'qwen-oauth' } },
      }),
      'utf8',
    );
    const qwenBin = writeSyntheticCli(dir, 'qwen', createGenericAcpMock({ version: '0.8.1', models: [{ value: 'qwen3-coder-plus', name: 'Qwen3 Coder Plus' }] }));
    const qwen = new QwenCodeAdapter(qwenBin, { homeDir: qwenHome });
    const qwenPassive = await qwen.probePassive();
    expect(qwenPassive.models.map((m) => m.id)).toEqual(['qwen3-coder-plus', 'qwen3-max']);
    expect(qwenPassive.accountSummary).toBe('qwen-oauth');

    // GitHub Copilot CLI
    const cpHome = path.join(dir, 'copilot-home');
    fs.mkdirSync(cpHome, { recursive: true });
    fs.writeFileSync(path.join(cpHome, 'config.json'), JSON.stringify({ model: 'gpt-5', logged_in_users: [{ login: 'octocat' }] }), 'utf8');
    fs.writeFileSync(path.join(cpHome, 'providers.json'), JSON.stringify({ providers: { anthropic: { models: [{ id: 'claude-sonnet-4.5', name: 'Claude Sonnet 4.5' }] } } }), 'utf8');
    const cpBin = writeSyntheticCli(dir, 'copilot', createGenericAcpMock({ version: '1.1.0', models: [{ value: 'gpt-5', name: 'GPT-5' }] }));
    const cp = new CopilotCliAdapter(cpBin, { homeDir: cpHome });
    const cpPassive = await cp.probePassive();
    expect(cpPassive.accountSummary).toBe('octocat');
    expect(cpPassive.models.map((m) => m.id)).toEqual(['gpt-5', 'claude-sonnet-4.5']);

    // Goose
    const gooseDir = path.join(dir, 'goose-cfg');
    fs.mkdirSync(gooseDir, { recursive: true });
    fs.writeFileSync(path.join(gooseDir, 'config.yaml'), 'GOOSE_PROVIDER: anthropic\nGOOSE_MODEL: claude-sonnet-4-5\nGOOSE_LEAD_MODEL: claude-opus-4\n', 'utf8');
    const gooseBin = writeSyntheticCli(dir, 'goose', createGenericAcpMock({ version: '1.14.0', models: [{ value: 'claude-sonnet-4-5', name: 'Claude Sonnet 4.5' }], envKeyToEcho: 'GOOSE_PROVIDER' }));
    const goose = new GooseAdapter(gooseBin, { configDir: gooseDir, provider: 'ollama' });
    const goosePassive = await goose.probePassive();
    expect(goosePassive.accountSummary).toBe('anthropic');
    expect(goosePassive.models.map((m) => m.id)).toEqual(['claude-sonnet-4-5', 'claude-opus-4']);
    const gooseHandle = await goose.createSession({ cwd: dir, permissionMode: 'manual' });
    const gooseEvents: NormalizedAdapterEvent[] = [];
    gooseHandle.onEvent((ev) => gooseEvents.push(ev));
    await gooseHandle.sendTurn({ turnId: 'gs-1', text: 'Hi' });
    await waitForEvent(gooseEvents, (e) => e.type === 'turn.completed');
    const gooseReply = gooseEvents.find((e) => e.type === 'message.assistant.completed');
    expect(gooseReply && 'text' in gooseReply ? gooseReply.text : '').toContain('env=ollama');
    await gooseHandle.dispose();

    // Kiro CLI
    const kiroHome = path.join(dir, 'kiro-home');
    fs.mkdirSync(path.join(kiroHome, 'settings'), { recursive: true });
    fs.mkdirSync(path.join(kiroHome, 'agents'), { recursive: true });
    fs.writeFileSync(path.join(kiroHome, 'settings', 'cli.json'), JSON.stringify({ defaultModel: 'claude-sonnet-4' }), 'utf8');
    fs.writeFileSync(path.join(kiroHome, 'agents', 'architect.json'), JSON.stringify({ name: 'architect', model: 'amazon-nova-pro' }), 'utf8');
    const kiroBin = writeSyntheticCli(dir, 'kiro-cli', createGenericAcpMock({ version: '1.9.0', models: [{ value: 'claude-sonnet-4', name: 'Claude Sonnet 4' }] }));
    const kiro = new KiroCliAdapter(kiroBin, { homeDir: kiroHome, agentEngine: 'v3', agentName: 'architect' });
    const kiroPassive = await kiro.probePassive();
    expect(kiroPassive.models.map((m) => m.id)).toEqual(['claude-sonnet-4', 'amazon-nova-pro']);
    const kiroHandle = await kiro.createSession({ cwd: dir, permissionMode: 'manual' });
    const kiroEvents: NormalizedAdapterEvent[] = [];
    kiroHandle.onEvent((ev) => kiroEvents.push(ev));
    await kiroHandle.sendTurn({ turnId: 'kr-1', text: 'Plan' });
    await waitForEvent(kiroEvents, (e) => e.type === 'turn.completed');
    const kiroReply = kiroEvents.find((e) => e.type === 'message.assistant.completed');
    expect(kiroReply && 'text' in kiroReply ? kiroReply.text : '').toContain('acp --agent-engine v3 --agent architect');
    await kiroHandle.dispose();
  });

  it('activates all six wave-2 bundled driver plugins from harnessmate-core and cleanly unregisters on disable', async () => {
    const dataDir = makeTempDir('daemon-wave2');
    const daemon = createDaemon({
      dataDir,
      port: 0,
      webDistDir: null,
      bundledPluginsDir: BUNDLED_DIR,
    });
    await daemon.start();
    try {
      const expected = [
        { pluginId: 'core.harness.gemini', driverId: 'gemini', contract: 'harness.driver.gemini.v1' },
        { pluginId: 'core.harness.opencode', driverId: 'opencode', contract: 'harness.driver.opencode.v1' },
        { pluginId: 'core.harness.qwen', driverId: 'qwen', contract: 'harness.driver.qwen.v1' },
        { pluginId: 'core.harness.copilot', driverId: 'copilot', contract: 'harness.driver.copilot.v1' },
        { pluginId: 'core.harness.goose', driverId: 'goose', contract: 'harness.driver.goose.v1' },
        { pluginId: 'core.harness.kiro', driverId: 'kiro', contract: 'harness.driver.kiro.v1' },
      ];
      for (const item of expected) {
        const providers = daemon.pluginManager.listServiceProviders(item.contract);
        expect(providers.some((p) => p.pluginId === item.pluginId)).toBe(true);
        const adapter = daemon.registry.get(item.driverId);
        expect(adapter).toBeDefined();
        expect(adapter?.providerPluginId).toBe(item.pluginId);
        expect(adapter?.presentation?.shortLabel).toBeTruthy();
      }

      await daemon.pluginManager.togglePlugin('core.harness.kiro', false);
      expect(daemon.registry.get('kiro')).toBeUndefined();
      expect(daemon.pluginManager.listServiceProviders('harness.driver.kiro.v1')).toHaveLength(0);

      await daemon.pluginManager.togglePlugin('core.harness.kiro', true);
      expect(daemon.registry.get('kiro')).toBeDefined();
    } finally {
      await daemon.stop();
    }
  });
});

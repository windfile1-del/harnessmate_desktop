import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { CodeBuddyAdapter } from '../src/harnesses/codebuddy-adapter.js';
import { DeepSeekHarnessAdapter } from '../src/harnesses/deepseek-harness-adapter.js';
import { KimiCodeAdapter } from '../src/harnesses/kimicode-adapter.js';
import { ZCodeAdapter } from '../src/harnesses/zcode-adapter.js';
import type { NormalizedAdapterEvent } from '../src/harnesses/types.js';
import { createDaemon } from '../src/server/app.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const BUNDLED_DIR = path.join(REPO_ROOT, 'plugins', 'bundled');
const TMP_BASE = fs.existsSync('D:\\')
  ? path.join('D:\\', 'HarnessMate', 'b5-tmp', 'harness-adapters-extra')
  : path.join(os.tmpdir(), 'harnessmate-adapters-extra');

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  fs.mkdirSync(TMP_BASE, { recursive: true });
  const dir = fs.mkdtempSync(path.join(TMP_BASE, `${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

function writeSyntheticCli(dir: string, name: string, scriptBody: string): string {
  const scriptPath = path.join(dir, `${name}.mjs`);
  fs.writeFileSync(scriptPath, scriptBody, 'utf8');
  if (process.platform === 'win32') {
    const cmdPath = path.join(dir, `${name}.cmd`);
    fs.writeFileSync(
      cmdPath,
      `@echo off\r\n"${process.execPath}" "${scriptPath}" %*\r\n`,
      'utf8',
    );
    return cmdPath;
  }
  const shPath = path.join(dir, name);
  fs.writeFileSync(
    shPath,
    `#!/usr/bin/env sh\nexec "${process.execPath}" "${scriptPath}" "$@"\n`,
    { encoding: 'utf8', mode: 0o755 },
  );
  return shPath;
}

async function waitForEvent(
  events: NormalizedAdapterEvent[],
  predicate: (ev: NormalizedAdapterEvent) => boolean,
  timeoutMs = 10_000,
): Promise<NormalizedAdapterEvent> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const found = events.find(predicate);
    if (found) return found;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`Timed out waiting for event. Saw: ${JSON.stringify(events.map((e) => e.type))}`);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // best effort cleanup
    }
  }
});

describe('DeepSeek Harness, ZCode, Kimi Code, and CodeBuddy adapters', () => {
  it('DeepSeekHarnessAdapter parses grouped ACP configOptions, resolves plain model names, handles usage_update, client-guard permissions, and session/close', async () => {
    const dir = makeTempDir('dsh');
    const logFile = path.join(dir, 'dsh-log.jsonl');
    const dshHome = path.join(dir, 'dsh-home');
    const patchFile = path.join(dir, 'extra.yml');
    fs.mkdirSync(dshHome, { recursive: true });
    fs.writeFileSync(patchFile, '[]\n', 'utf8');

    const mockBin = writeSyntheticCli(
      dir,
      'dsh',
      `
import fs from 'node:fs';
import readline from 'node:readline';

const args = process.argv.slice(2);
const logFile = ${JSON.stringify(logFile)};
const appendLog = (entry) => fs.appendFileSync(logFile, JSON.stringify(entry) + '\\n');

if (args.includes('--version')) {
  process.stdout.write('0.9.4\\n');
  process.exit(0);
}

appendLog({ event: 'boot', args, dshHome: process.env.DSH_HOME ?? null });

const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
let currentModel = '["deepseek-official","deepseek-v4-chat"]';
let currentEffort = 'medium';

const buildConfigOptions = () => ([
  {
    id: 'model',
    name: 'Model',
    category: 'model',
    type: 'select',
    currentValue: currentModel,
    options: [
      {
        group: 'deepseek-official',
        name: 'DeepSeek Official',
        options: [
          { value: '["deepseek-official","deepseek-v4-chat"]', name: 'DeepSeek V4 Chat' },
          { value: '["deepseek-official","deepseek-v4-pro"]', name: 'DeepSeek V4 Pro' },
        ],
      },
    ],
  },
  {
    id: 'reasoning_effort',
    name: 'Reasoning effort',
    category: 'thought_level',
    type: 'select',
    currentValue: currentEffort,
    options: [
      { value: 'off', name: 'Off' },
      { value: 'low', name: 'Low' },
      { value: 'high', name: 'High' },
      { value: 'max', name: 'Max' },
    ],
  },
]);

let pendingPermResolve = null;
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id !== undefined && !msg.method) {
    if (pendingPermResolve) {
      const fn = pendingPermResolve;
      pendingPermResolve = null;
      fn(msg.result);
    }
    return;
  }
  appendLog({ method: msg.method, params: msg.params });

  if (msg.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: 'deepseek-harness-acp', version: '0.9.4' },
        agentCapabilities: {
          mcpCapabilities: { http: true },
          promptCapabilities: { image: true, audio: false, embeddedContext: false },
          sessionCapabilities: { close: {}, list: {}, resume: {} },
        },
      },
    });
    return;
  }

  if (msg.method === 'session/new') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        sessionId: 'dsh-sess-1',
        configOptions: buildConfigOptions(),
      },
    });
    return;
  }

  if (msg.method === 'session/set_config_option') {
    if (msg.params?.configId === 'model') currentModel = msg.params.value;
    if (msg.params?.configId === 'reasoning_effort') currentEffort = msg.params.value;
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: { configOptions: buildConfigOptions() },
    });
    return;
  }

  if (msg.method === 'session/prompt') {
    const sid = msg.params.sessionId;
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: sid,
        update: {
          sessionUpdate: 'agent_thought_chunk',
          content: { type: 'text', text: 'Inspecting workspace...' },
        },
      },
    });
    // Trigger permission request to verify client-guard auto approval
    const permId = 'perm-dsh-1';
    pendingPermResolve = (permRes) => {
      appendLog({ event: 'permission_result', permRes });
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'DeepSeek Harness completed with ' + currentModel + '/' + currentEffort },
          },
        },
      });
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: 'usage_update',
            used: 4200,
            size: 128000,
          },
        },
      });
      send({
        jsonrpc: '2.0',
        id: msg.id,
        result: { stopReason: 'end_turn' },
      });
    };
    send({
      jsonrpc: '2.0',
      id: permId,
      method: 'session/request_permission',
      params: {
        sessionId: sid,
        toolCall: { toolCallId: 'tc-1', title: 'Edit file', kind: 'edit' },
        options: [
          { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
          { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' },
        ],
      },
    });
    return;
  }

  if (msg.method === 'session/close') {
    send({ jsonrpc: '2.0', id: msg.id, result: {} });
    return;
  }
});
`,
    );

    const adapter = new DeepSeekHarnessAdapter(mockBin, {
      homeDir: dshHome,
      patchPaths: [patchFile],
    });

    const probe = await adapter.probe();
    expect(probe.health).toBe('ready');
    expect(probe.version).toBe('0.9.4');
    expect(probe.models.map((m) => m.id)).toEqual([
      '["deepseek-official","deepseek-v4-chat"]',
      '["deepseek-official","deepseek-v4-pro"]',
    ]);
    expect(probe.models[0]?.group).toBe('DeepSeek Official');
    expect(probe.defaultModelId).toBe('["deepseek-official","deepseek-v4-chat"]');
    expect(probe.capabilities.reasoningEfforts).toEqual(['none', 'low', 'high', 'max']);
    expect(probe.models[0]?.supportedEfforts).toEqual(['none', 'low', 'high', 'max']);

    const handle = await adapter.createSession({
      cwd: dir,
      model: 'deepseek-v4-pro',
      reasoningEffort: 'none',
      permissionMode: 'auto',
    });
    const events: NormalizedAdapterEvent[] = [];
    handle.onEvent((ev) => events.push(ev));

    await handle.sendTurn({ turnId: 'turn-1', text: 'Fix tests' });
    await waitForEvent(events, (e) => e.type === 'turn.completed');

    const assistant = events.find((e) => e.type === 'message.assistant.completed');
    expect(assistant && 'text' in assistant ? assistant.text : '').toContain('deepseek-v4-pro');
    expect(assistant && 'text' in assistant ? assistant.text : '').toContain('/off');

    const usageEv = events.find((e) => e.type === 'usage.updated');
    expect(usageEv?.type).toBe('usage.updated');
    if (usageEv?.type === 'usage.updated') {
      expect(usageEv.usage.contextTokens).toBe(4200);
      expect(usageEv.usage.modelContextWindow).toBe(128000);
    }

    await handle.dispose();

    const logs = fs
      .readFileSync(logFile, 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(logs.some((l) => l.event === 'boot' && Array.isArray(l.args) && l.args.includes('--profile') && l.args.includes('acp') && l.args.includes('--patch'))).toBe(true);
    expect(logs.some((l) => l.event === 'boot' && l.dshHome === path.resolve(dshHome))).toBe(true);
    expect(logs.some((l) => l.method === 'session/set_mode')).toBe(false);
    expect(logs.some((l) => l.method === 'session/close')).toBe(true);
    expect(
      logs.some(
        (l) =>
          l.event === 'permission_result' &&
          (l.permRes as { outcome?: { optionId?: string } })?.outcome?.optionId === 'allow-once',
      ),
    ).toBe(true);
  });

  it('ZCodeAdapter supports both ACP transport (zcode-acp-server) and native app-server --stdio transport', async () => {
    const dir = makeTempDir('zcode');
    const zcodeHome = path.join(dir, 'zcode-home');
    fs.mkdirSync(path.join(zcodeHome, 'v2'), { recursive: true });
    fs.writeFileSync(
      path.join(zcodeHome, 'v2', 'config.json'),
      JSON.stringify({
        defaultModel: 'glm-5.4',
        models: ['glm-5.4', 'glm-5.3-flash'],
        auth: { plan: 'GLM Coding Pro' },
      }),
      'utf8',
    );

    // 1. Native app-server --stdio test
    const mockZCodeCli = writeSyntheticCli(
      dir,
      'zcode',
      `
import readline from 'node:readline';

const args = process.argv.slice(2);
if (args.includes('--version')) {
  process.stdout.write('zcode 2.4.0\\n');
  process.exit(0);
}
if (!args.includes('app-server') || !args.includes('--stdio')) {
  process.stderr.write('Expected app-server --stdio\\n');
  process.exit(2);
}

const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
let pendingApproval = null;
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id !== undefined && !msg.method) {
    if (pendingApproval) {
      const fn = pendingApproval;
      pendingApproval = null;
      fn(msg.result);
    }
    return;
  }
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { version: '2.4.0' } });
    return;
  }
  if (msg.method === 'session/create') {
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'zcode-sess-42' } });
    return;
  }
  if (msg.method === 'session/subscribe') {
    send({ jsonrpc: '2.0', id: msg.id, result: { ok: true } });
    return;
  }
  if (msg.method === 'session/setModel') {
    send({ jsonrpc: '2.0', id: msg.id, result: { model: msg.params.model } });
    return;
  }
  if (msg.method === 'session/send') {
    send({ jsonrpc: '2.0', id: msg.id, result: { accepted: true } });
    send({
      jsonrpc: '2.0',
      method: 'session/event',
      params: { event: { type: 'session.titleUpdated', title: 'GLM Refactor' } },
    });
    send({
      jsonrpc: '2.0',
      method: 'session/event',
      params: { event: { type: 'model.streaming', thinking_delta: 'Analyzing GLM task...' } },
    });
    pendingApproval = (approvalRes) => {
      send({
        jsonrpc: '2.0',
        method: 'session/event',
        params: { event: { type: 'tool.started', toolCallId: 'zt-1', toolName: 'bash', kind: 'shell', summary: 'Run tests' } },
      });
      send({
        jsonrpc: '2.0',
        method: 'session/event',
        params: { event: { type: 'tool.completed', toolCallId: 'zt-1', toolName: 'bash', output: 'ok' } },
      });
      send({
        jsonrpc: '2.0',
        method: 'session/event',
        params: { event: { type: 'model.streaming', text_delta: 'ZCode done approved=' + String(approvalRes?.approved) } },
      });
      send({
        jsonrpc: '2.0',
        method: 'session/event',
        params: { event: { type: 'turn.completed', stopReason: 'end_turn' } },
      });
    };
    send({
      jsonrpc: '2.0',
      id: 'z-perm-1',
      method: 'permission/request',
      params: { requestId: 'z-perm-1', toolName: 'bash', kind: 'shell', summary: 'Run npm test' },
    });
  }
});
`,
    );

    const appServerAdapter = new ZCodeAdapter(mockZCodeCli, {
      homeDir: zcodeHome,
      transport: 'app-server',
    });
    const probe = await appServerAdapter.probePassive();
    expect(probe.health).toBe('ready');
    expect(probe.version).toBe('2.4.0');
    expect(probe.models.map((m) => m.id)).toEqual(['glm-5.4', 'glm-5.3-flash']);
    expect(probe.accountSummary).toBe('Z.ai (GLM Coding Pro)');

    const handle = await appServerAdapter.createSession({
      cwd: dir,
      model: 'glm-5.4',
      permissionMode: 'manual',
    });
    const events: NormalizedAdapterEvent[] = [];
    handle.onEvent((ev) => events.push(ev));

    await handle.sendTurn({ turnId: 'zt-turn-1', text: 'Run unit tests' });
    const approvalEv = await waitForEvent(events, (e) => e.type === 'approval.requested');
    expect(approvalEv.type).toBe('approval.requested');
    if (approvalEv.type === 'approval.requested') {
      await handle.resolveApproval(approvalEv.nativeRequestId, 'allow_once');
    }
    await waitForEvent(events, (e) => e.type === 'turn.completed');

    expect(events.some((e) => e.type === 'session.title_updated' && e.title === 'GLM Refactor')).toBe(true);
    expect(events.some((e) => e.type === 'message.assistant.completed' && e.text.includes('approved=true'))).toBe(true);
    await handle.dispose();

    // 2. ACP transport test via zcode-acp-server binary name auto-detection
    const mockZCodeAcp = writeSyntheticCli(
      dir,
      'zcode-acp-server',
      `
import readline from 'node:readline';
if (process.argv.includes('--version')) {
  process.stdout.write('1.1.0\\n');
  process.exit(0);
}
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentInfo: { name: 'zcode-acp-server', version: '1.1.0' } } });
  } else if (msg.method === 'session/new') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        sessionId: 'zcode-acp-1',
        models: { currentModelId: 'glm-5.4', availableModels: [{ modelId: 'glm-5.4', name: 'GLM-5.4' }] },
      },
    });
  } else if (msg.method === 'session/prompt') {
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: { sessionId: 'zcode-acp-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ZCode ACP ok' } } },
    });
    send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
  }
});
`,
    );

    const acpAdapter = new ZCodeAdapter(mockZCodeAcp, { homeDir: zcodeHome });
    const acpProbe = await acpAdapter.probe();
    expect(acpProbe.health).toBe('ready');
    expect(acpProbe.protocolLabel).toContain('ACP');
    const acpHandle = await acpAdapter.createSession({ cwd: dir, permissionMode: 'manual' });
    const acpEvents: NormalizedAdapterEvent[] = [];
    acpHandle.onEvent((ev) => acpEvents.push(ev));
    await acpHandle.sendTurn({ turnId: 'za-1', text: 'hello' });
    await waitForEvent(acpEvents, (e) => e.type === 'turn.completed');
    expect(acpEvents.some((e) => e.type === 'message.assistant.completed' && e.text === 'ZCode ACP ok')).toBe(true);
    await acpHandle.dispose();
  });

  it('KimiCodeAdapter reads config.toml passively and runs ACP turns via `kimi acp`', async () => {
    const dir = makeTempDir('kimi');
    const kimiHome = path.join(dir, 'kimi-home');
    fs.mkdirSync(kimiHome, { recursive: true });
    fs.writeFileSync(
      path.join(kimiHome, 'config.toml'),
      `default_model = "kimi-k2"\n\n[models.kimi-k2]\nmodel = "kimi-k2-thinking"\n\n[models.kimi-fast]\nmodel = "moonshot-v1-auto"\n`,
      'utf8',
    );

    const mockKimi = writeSyntheticCli(
      dir,
      'kimi',
      `
import readline from 'node:readline';
const args = process.argv.slice(2);
if (args.includes('--version')) {
  process.stdout.write('kimi 1.8.0\\n');
  process.exit(0);
}
if (args[0] !== 'acp') {
  process.stderr.write('Expected acp subcommand\\n');
  process.exit(2);
}
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
let activeMode = 'default';
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentInfo: { name: 'kimi-code', version: '1.8.0' } } });
  } else if (msg.method === 'session/new') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        sessionId: 'kimi-sess-1',
        modes: { currentModeId: 'default', availableModes: [{ id: 'default', name: 'Agent' }, { id: 'plan', name: 'Plan' }] },
        models: { currentModelId: 'kimi-k2-thinking', availableModels: [{ modelId: 'kimi-k2-thinking', name: 'Kimi K2 Thinking' }] },
      },
    });
  } else if (msg.method === 'session/set_mode') {
    activeMode = msg.params.modeId;
    send({ jsonrpc: '2.0', id: msg.id, result: {} });
  } else if (msg.method === 'session/set_model') {
    send({ jsonrpc: '2.0', id: msg.id, result: {} });
  } else if (msg.method === 'session/prompt') {
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: { sessionId: 'kimi-sess-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Kimi mode=' + activeMode } } },
    });
    send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
  }
});
`,
    );

    const adapter = new KimiCodeAdapter(mockKimi, { homeDir: kimiHome });
    const passive = await adapter.probePassive();
    expect(passive.health).toBe('ready');
    expect(passive.version).toBe('1.8.0');
    expect(passive.models.map((m) => m.id)).toEqual(['kimi-k2-thinking', 'moonshot-v1-auto']);

    const handle = await adapter.createSession({
      cwd: dir,
      permissionMode: 'plan',
    });
    const events: NormalizedAdapterEvent[] = [];
    handle.onEvent((ev) => events.push(ev));

    await handle.sendTurn({ turnId: 'km-1', text: 'Plan refactor' });
    await waitForEvent(events, (e) => e.type === 'turn.completed');
    expect(events.some((e) => e.type === 'message.assistant.completed' && e.text === 'Kimi mode=plan')).toBe(true);
    await handle.dispose();
  });

  it('CodeBuddyAdapter reads models.json passively, launches `codebuddy --acp`, and maps camelCase modes accurately', async () => {
    const dir = makeTempDir('codebuddy');
    const cbDir = path.join(dir, 'codebuddy-config');
    fs.mkdirSync(cbDir, { recursive: true });
    fs.writeFileSync(
      path.join(cbDir, 'models.json'),
      JSON.stringify({
        models: [
          { id: 'hunyuan-turbos-latest', displayName: 'Hunyuan TurboS', isDefault: true },
          { id: 'deepseek-v3.2', displayName: 'DeepSeek V3.2' },
        ],
      }),
      'utf8',
    );

    const mockCodeBuddy = writeSyntheticCli(
      dir,
      'codebuddy',
      `
import readline from 'node:readline';
const args = process.argv.slice(2);
if (args.includes('--version')) {
  process.stdout.write('codebuddy 2.1.3\\n');
  process.exit(0);
}
if (!args.includes('--acp')) {
  process.stderr.write('Expected --acp flag\\n');
  process.exit(2);
}
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
const appliedModes = [];
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentInfo: { name: 'codebuddy-code', version: '2.1.3' } } });
  } else if (msg.method === 'session/new') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        sessionId: 'cb-sess-1',
        modes: {
          currentModeId: 'default',
          availableModes: [
            { id: 'default', name: 'Default' },
            { id: 'acceptEdits', name: 'Accept Edits' },
            { id: 'plan', name: 'Plan' },
            { id: 'dontAsk', name: 'Dont Ask' },
          ],
        },
        models: {
          currentModelId: 'hunyuan-turbos-latest',
          availableModels: [{ modelId: 'hunyuan-turbos-latest', name: 'Hunyuan TurboS' }],
        },
      },
    });
  } else if (msg.method === 'session/set_mode') {
    appliedModes.push(msg.params.modeId);
    send({ jsonrpc: '2.0', id: msg.id, result: {} });
  } else if (msg.method === 'session/set_model') {
    send({ jsonrpc: '2.0', id: msg.id, result: {} });
  } else if (msg.method === 'session/prompt') {
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: { sessionId: 'cb-sess-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'CodeBuddy modes=' + appliedModes.join(',') } } },
    });
    send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
  }
});
`,
    );

    const adapter = new CodeBuddyAdapter(mockCodeBuddy, { homeDir: cbDir });
    const passive = await adapter.probePassive();
    expect(passive.health).toBe('ready');
    expect(passive.version).toBe('2.1.3');
    expect(passive.models.map((m) => m.id)).toEqual(['hunyuan-turbos-latest', 'deepseek-v3.2']);
    expect(passive.models[0]?.group).toBe('Tencent Hunyuan');

    const handle = await adapter.createSession({
      cwd: dir,
      permissionMode: 'accept_edits',
    });
    const events: NormalizedAdapterEvent[] = [];
    handle.onEvent((ev) => events.push(ev));

    await handle.updateConfig?.({ permissionMode: 'auto' });
    await handle.sendTurn({ turnId: 'cb-1', text: 'Apply fix' });
    await waitForEvent(events, (e) => e.type === 'turn.completed');

    expect(
      events.some(
        (e) => e.type === 'message.assistant.completed' && e.text === 'CodeBuddy modes=acceptEdits,dontAsk',
      ),
    ).toBe(true);
    await handle.dispose();
  });

  it('activates all four bundled driver plugins from harnessmate-core, registers category contracts, and cleanly unregisters on disable', async () => {
    const dataDir = makeTempDir('daemon-bundled');
    const daemon = createDaemon({
      dataDir,
      port: 0,
      webDistDir: null,
      bundledPluginsDir: BUNDLED_DIR,
    });
    await daemon.start();
    try {
      const expected = [
        { pluginId: 'core.harness.deepseekharness', driverId: 'deepseekharness', contract: 'harness.driver.deepseekharness.v1' },
        { pluginId: 'core.harness.zcode', driverId: 'zcode', contract: 'harness.driver.zcode.v1' },
        { pluginId: 'core.harness.kimicode', driverId: 'kimicode', contract: 'harness.driver.kimicode.v1' },
        { pluginId: 'core.harness.codebuddy', driverId: 'codebuddy', contract: 'harness.driver.codebuddy.v1' },
      ];

      for (const item of expected) {
        const providers = daemon.pluginManager.listServiceProviders(item.contract);
        expect(providers.some((p) => p.pluginId === item.pluginId)).toBe(true);
        const adapter = daemon.registry.get(item.driverId);
        expect(adapter).toBeDefined();
        expect(adapter?.providerPluginId).toBe(item.pluginId);
        expect(adapter?.presentation?.shortLabel).toBeTruthy();
      }

      // Disabling a driver plugin cleanly unregisters its adapter & contract
      await daemon.pluginManager.togglePlugin('core.harness.codebuddy', false);
      expect(daemon.registry.get('codebuddy')).toBeUndefined();
      expect(daemon.pluginManager.listServiceProviders('harness.driver.codebuddy.v1')).toHaveLength(0);

      await daemon.pluginManager.togglePlugin('core.harness.codebuddy', true);
      expect(daemon.registry.get('codebuddy')).toBeDefined();
    } finally {
      await daemon.stop();
    }
  });
});

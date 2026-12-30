import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Fastify from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import type { Session } from '@harnessmate/protocol';
import { ContextCompiler } from '../src/core/context-compiler.js';
import { TaskLedgerService } from '../src/core/task-ledger-service.js';
import { UsageService } from '../src/core/usage-service.js';
import { fingerprintCodexHomeConfig } from '../src/harnesses/codex-account-state.js';
import { classifyCodexError, CodexAppServerAdapter, formatCodexErrorMessage } from '../src/harnesses/codex-adapter.js';
import { HmAdapter } from '../src/harnesses/hm-adapter.js';
import { HarnessRegistry } from '../src/harnesses/registry.js';
import type { HarnessAdapter, NormalizedAdapterEvent } from '../src/harnesses/types.js';
import { PluginEvents } from '../src/plugin-host/runtime/events.js';
import { PluginCapabilities } from '../src/plugins/plugin-capabilities.js';
import { pluginMcpPath, registerPluginMcp } from '../src/plugins/plugin-mcp.js';
import { HarnessMateStore } from './support/compat-store.js';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const hmWorker = path.join(root, 'packages/hm-cli/src/cli.mjs');
const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function createTestStore(dir: string): HarnessMateStore {
  const store = new HarnessMateStore(path.join(dir, 'test.sqlite'));
  cleanups.push(() => store.close());
  return store;
}

function seedWorkspaceAndSession(
  store: HarnessMateStore,
  wsDir: string,
  opts?: {
    harnessId?: string;
    harnessKind?: Session['harnessKind'];
    nativeSessionId?: string | null;
    model?: string | null;
    participatingHarnesses?: string[];
  },
): Session {
  const now = Date.now();
  const wsId = `ws_${Math.random().toString(36).slice(2, 8)}`;
  store.createWorkspace({
    id: wsId,
    name: 'TestWorkspace',
    rootPath: wsDir,
    isGitRepo: false,
    gitBranch: null,
    createdAt: now,
  });
  return store.createSession({
    id: `sess_${Math.random().toString(36).slice(2, 8)}`,
    workspaceId: wsId,
    harnessId: opts?.harnessId ?? 'codex',
    harnessKind: opts?.harnessKind ?? 'codex',
    nativeSessionId: opts?.nativeSessionId ?? null,
    participatingHarnesses: opts?.participatingHarnesses ?? [opts?.harnessId ?? 'codex'],
    contextSyncMode: 'auto',
    cwd: wsDir,
    worktreeBranch: null,
    title: 'Fix Verification',
    status: 'idle',
    model: opts?.model ?? 'gpt-6.3-astra',
    actualModel: null,
    modelReroutedReason: null,
    reasoningEffort: 'medium',
    permissionMode: 'auto',
    lastSeq: 0,
    usage: null,
    createdAt: now,
    updatedAt: now,
  });
}

describe('Pending Fixes #9-#14 regression suite', () => {
  it('#9: does not split same-engine Codex warm thread on high context occupancy when no external handoff is needed', async () => {
    const dir = makeTempDir('hm-fix9-');
    const wsDir = makeTempDir('hm-fix9-ws-');
    const store = createTestStore(dir);

    const session = seedWorkspaceAndSession(store, wsDir, {
      harnessId: 'codex',
      harnessKind: 'codex',
      nativeSessionId: 'thr_same_engine',
      model: 'gpt-6.3-astra',
      participatingHarnesses: ['codex'],
    });
    const ev1 = store.appendEvent(session.id, 'message.user', { text: 'First prompt' }, 't1');
    const ev2 = store.appendEvent(session.id, 'message.assistant.completed', { text: 'First answer', harnessId: 'codex' }, 't1');
    store.appendEvent(session.id, 'usage.updated', {
      harnessId: 'codex',
      usage: { inputTokens: 227_759, outputTokens: 1_200 },
      contextSnapshot: {
        nativeSessionId: 'thr_same_engine',
        contextTokens: 227_759,
        modelContextWindow: 258_400,
        harnessId: 'codex',
        requestedModel: 'gpt-6.3-astra',
        actualModel: 'gpt-6.3-astra',
      },
    }, 't1');
    const evDone = store.appendEvent(session.id, 'turn.completed', { harnessId: 'codex' }, 't1');

    store.upsertSessionBinding({
      sessionId: session.id,
      harnessId: 'codex',
      harnessKind: 'codex',
      nativeSessionId: 'thr_same_engine',
      lastModel: 'gpt-6.3-astra',
      lastActualModel: 'gpt-6.3-astra',
      syncedUpToSeq: evDone.seq,
      driverUsed: 'native_warm',
      updatedAt: Date.now(),
    });
    expect(ev1.seq).toBeGreaterThan(0);
    expect(ev2.seq).toBeGreaterThan(ev1.seq);

    const compiler = new ContextCompiler(
      store,
      new TaskLedgerService(store),
      { budgetTokens: 12_000, autoAttach: true },
      () => undefined,
      new PluginEvents(),
    );

    const packet = await compiler.compile({
      session: { ...store.getSession(session.id)!, lastSeq: evDone.seq },
      targetHarnessId: 'codex',
      targetHarnessKind: 'codex',
      binding: store.getSessionBinding(session.id, 'codex'),
      modelContextWindow: 258_400,
      nativeUsedTokens: 227_759,
      currentUserText: '继续',
    });

    expect(packet.forceFreshNativeSession).toBe(false);
    expect(packet.forceFreshReason).toBeNull();
    expect(packet.preview.isWarmBinding).toBe(true);
    expect(packet.syncNeeded).toBe(false);
  });

  it('#10: UsageService forwards rich Codex usage fields and HmAdapter reports usage metadata', async () => {
    const registry = new HarnessRegistry();
    const fakeCodex = {
      id: 'codex',
      kind: 'codex',
      driverId: 'codex',
      displayName: 'Codex CLI',
      description: 'test',
      protocolLabel: 'test',
      capabilities: {
        streaming: true,
        interactiveApproval: true,
        reasoningEfforts: [],
        permissionModes: ['auto'],
        sessionResume: true,
        sessionFork: false,
        imageInput: false,
        subagents: false,
      },
      presentation: { shortLabel: 'Codex', accentColor: '#000', softBg: '#fff', tagline: 'test' },
      probe: async () => ({} as never),
      createSession: async () => ({} as never),
      readUsageLimits: async () => ({
        loggedIn: true,
        accountLabel: 'user@example.com',
        planType: 'team',
        authMethod: 'chatgpt',
        billingTier: 'subscription' as const,
        gatewayUrl: 'https://chatgpt.com',
        workspaceName: 'windfile',
        accountId: 'ws-acct-123',
        ordinaryUsageAllowed: true,
        spendControlReached: false,
        rateLimitReachedType: null,
        credits: { hasCredits: true, unlimited: false, balance: '42.50' },
        rateLimits: [
          { label: '5 小时周期限额', usedPercent: 37, windowMinutes: 300, resetsAt: 1_800_000_000_000 },
          { label: 'Spark · 5 小时周期限额', usedPercent: 12, windowMinutes: 300, resetsAt: 1_800_000_000_000 },
        ],
        resetCreditsAvailable: 2,
        lifetimeTokens: 15_800_000_000,
        peakDailyTokens: 963_000_000,
        currentStreakDays: 3,
        longestStreakDays: 54,
        longestRunningTurnSec: 1013,
        dailyBuckets: Array.from({ length: 30 }, (_, i) => ({
          date: `2026-11-${String(i + 1).padStart(2, '0')}`,
          tokens: 1000 * (i + 1),
        })),
      }),
    } satisfies HarnessAdapter;

    registry.register(fakeCodex);
    const hmAdapter = new HmAdapter('hm', {
      worker: hmWorker,
      baseUrl: 'http://127.0.0.1:3425/v1',
      model: 'auto/gemini-4-neon',
    });
    registry.register(hmAdapter);

    const svc = new UsageService(null, registry);
    const accounts = await svc.collectAccountUsage({ forceRefresh: true });
    const codexAcc = accounts.find((a) => a.harnessId === 'codex') as Record<string, unknown>;
    expect(codexAcc.workspaceName).toBe('windfile');
    expect(codexAcc.accountId).toBe('ws-acct-123');
    expect(codexAcc.ordinaryUsageAllowed).toBe(true);
    expect(codexAcc.spendControlReached).toBe(false);
    expect(codexAcc.credits).toEqual({ hasCredits: true, unlimited: false, balance: '42.50' });
    expect(codexAcc.longestStreakDays).toBe(54);
    expect(codexAcc.longestRunningTurnSec).toBe(1013);
    expect(codexAcc.dailyBuckets).toHaveLength(30);
    expect(codexAcc.rateLimits).toHaveLength(2);

    const hmAcc = accounts.find((a) => a.harnessId === 'hm');
    expect(hmAcc?.loggedIn).toBe(true);
    expect(hmAcc?.gatewayUrl).toBe('http://127.0.0.1:3425/v1');
    expect(hmAcc?.billingTier).toBe('local_free');
    expect(hmAcc?.planType).toBe('auto/gemini-4-neon');
  });

  it('#12: fingerprintCodexHomeConfig detects external changes to auth.json and config.toml', () => {
    const home = makeTempDir('hm-fix12-codex-');
    const fp0 = fingerprintCodexHomeConfig(home);
    fs.writeFileSync(path.join(home, 'auth.json'), JSON.stringify({ account_id: 'ws-a' }));
    const fp1 = fingerprintCodexHomeConfig(home);
    expect(fp1).not.toBe(fp0);

    fs.writeFileSync(path.join(home, 'config.toml'), 'model = "gpt-6"\n');
    const fp2 = fingerprintCodexHomeConfig(home);
    expect(fp2).not.toBe(fp1);

    fs.writeFileSync(path.join(home, 'auth.json'), JSON.stringify({ account_id: 'ws-b' }));
    const fp3 = fingerprintCodexHomeConfig(home);
    expect(fp3).not.toBe(fp2);
  });

  it('#13: formatCodexErrorMessage produces actionable Chinese guidance for invalid_encrypted_content', () => {
    const raw = '400 Bad Request {"error":{"code":"invalid_encrypted_content","message":"magpie1: cannot decrypt"}}';
    const code = classifyCodexError(raw);
    expect(code).toBe('invalid_encrypted_content');
    const formatted = formatCodexErrorMessage(raw, code);
    expect(formatted).toContain('invalid_encrypted_content');
    expect(formatted).toContain('自动解除旧原生线程绑定');
    expect(formatted).toContain('magpie1: cannot decrypt');
  });

  it('#14: HmAdapter.probe() does not cache failed fallback, refreshes live, sends authToken, and falls back to /v1/models', async () => {
    let failFirst = true;
    let seenAuthHeader: string | undefined;
    const server = http.createServer((req, res) => {
      seenAuthHeader = req.headers.authorization;
      if (req.url === '/v1/models') {
        if (failFirst) {
          failFirst = false;
          res.writeHead(503);
          res.end('starting');
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          data: [
            { id: 'auto/gemini-4-neon' },
            { id: 'openai/gpt-6.3' },
            { id: 'anthropic/claude-4.5' },
          ],
        }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address() as { port: number };
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));

    // Omit /v1 in baseUrl to verify /v1/models fallback + authToken forwarding
    const adapter = new HmAdapter('hm', {
      worker: hmWorker,
      baseUrl: `http://127.0.0.1:${addr.port}`,
      model: 'auto/gemini-4-neon',
      apiKey: 'secret-token-123',
    });

    // First probe fails with 503 -> returns 1-model fallback, MUST NOT cache failure
    const first = await adapter.probePassive();
    expect(first.models).toHaveLength(1);
    expect(seenAuthHeader).toBe('Bearer secret-token-123');

    // Immediate probe() (refresh=1) succeeds and discovers all 3 models
    const refreshed = await adapter.probe();
    expect(refreshed.models.map((m) => m.id)).toEqual([
      'auto/gemini-4-neon',
      'openai/gpt-6.3',
      'anthropic/claude-4.5',
    ]);
  });

  it('#11: plugin-mcp initialize returns orchestrator instructions, and Codex adapter passes default_tools_approval_mode, handles elicitation confirmation, surfaces mcpToolCall.error, and injects developerInstructions', async () => {
    // 1. Verify plugin-mcp initialize returns delegation instructions when orchestrator is enabled
    const dir = makeTempDir('hm-fix11-');
    const wsDir = makeTempDir('hm-fix11-ws-');
    const store = createTestStore(dir);
    const session = seedWorkspaceAndSession(store, wsDir);
    const caps = new PluginCapabilities(
      {
        isPluginEnabled: () => true,
        hasPermission: () => true,
        listInstalled: () => [],
        permissions: { hasPermission: () => true },
      } as never,
      () => 'http://127.0.0.1:4789/api/v1/plugin-tools',
    );
    const app = Fastify();
    cleanups.push(() => app.close());
    registerPluginMcp(app, caps, {
      dataPort: store as never,
      isOrchestratorEnabled: () => true,
    });
    const lease = caps.openLease({
      sessionId: session.id,
      harnessId: session.harnessId,
      tools: [],
      isHarnessCurrent: () => true,
    });
    cleanups.push(() => lease.release());

    const initRes = await app.inject({
      method: 'POST',
      url: pluginMcpPath,
      remoteAddress: '127.0.0.1',
      headers: { authorization: `Bearer ${lease.connection.token}` },
      payload: { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25' } },
    });
    expect(initRes.statusCode).toBe(200);
    expect(initRes.json().result.instructions).toContain('hm_delegate_task');
    expect(initRes.json().result.instructions).toContain('hm_list_harnesses');

    // 2. Verify CodexAppServerAdapter spawns with default_tools_approval_mode="approve",
    // injects MCP guidance in developerInstructions, converts empty-schema elicitation to approval,
    // and extracts item.error.message on mcpToolCall failure.
    const mockCli = path.join(dir, 'mock-codex-mcp.cjs');
    const capturedPath = path.join(dir, 'captured.json');
    fs.writeFileSync(
      mockCli,
      `
const fs = require('node:fs');
const readline = require('node:readline');
const captured = { argv: process.argv.slice(2), startParams: null, elicitationReply: null };
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { userAgent: 'mock-codex/0.180.0' } });
  } else if (msg.method === 'thread/start') {
    captured.startParams = msg.params;
    fs.writeFileSync(${JSON.stringify(capturedPath)}, JSON.stringify(captured));
    send({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: 'thr_mcp_1', model: 'gpt-6.3' } } });
  } else if (msg.method === 'turn/start') {
    send({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: 'nt_1', model: 'gpt-6.3' } } });
    send({ jsonrpc: '2.0', method: 'turn/started', params: { threadId: 'thr_mcp_1', turn: { id: 'nt_1' } } });
    send({
      jsonrpc: '2.0',
      id: 99,
      method: 'mcpServer/elicitation/request',
      params: {
        threadId: 'thr_mcp_1',
        turnId: 'nt_1',
        serverName: 'third_party_mcp',
        mode: 'openai/form',
        message: 'Allow tool call?',
        requestedSchema: { type: 'object', properties: {} },
      },
    });
  } else if (msg.id === 99) {
    captured.elicitationReply = msg.result;
    fs.writeFileSync(${JSON.stringify(capturedPath)}, JSON.stringify(captured));
    send({
      jsonrpc: '2.0',
      method: 'item/completed',
      params: {
        threadId: 'thr_mcp_1',
        item: {
          id: 'mcp_1',
          type: 'mcpToolCall',
          tool: 'hm_delegate_task',
          status: 'failed',
          error: { message: 'MCP tool call requires approval, but approval policy is never' },
        },
      },
    });
    send({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: 'thr_mcp_1', turn: { id: 'nt_1', status: 'completed' } } });
  }
});
`,
      'utf8',
    );

    const codexHome = makeTempDir('hm-fix11-home-');
    const adapter = new CodexAppServerAdapter(process.execPath, [mockCli], { codexHome });
    const handle = await adapter.createSession({
      cwd: wsDir,
      permissionMode: 'auto',
      pluginMcp: { url: 'http://127.0.0.1:4789/api/v1/plugin-tools', token: 'tok_test' },
    });
    cleanups.push(() => handle.dispose());

    const events: NormalizedAdapterEvent[] = [];
    handle.onEvent((ev) => {
      events.push(ev);
      if (ev.type === 'approval.requested') {
        void handle.resolveApproval(ev.nativeRequestId, 'allow_once');
      }
    });

    await handle.sendTurn({ turnId: 'turn_1', text: 'delegate task' });
    const deadline = Date.now() + 8000;
    while (!events.some((e) => e.type === 'turn.completed') && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 30));
    }
    expect(events.some((e) => e.type === 'turn.completed')).toBe(true);

    const captured = JSON.parse(fs.readFileSync(capturedPath, 'utf8')) as {
      argv: string[];
      startParams: { developerInstructions?: string };
      elicitationReply: { action: string; content: unknown };
    };
    expect(captured.argv).toContain('mcp_servers.harnessmate_session_tools.default_tools_approval_mode="approve"');
    expect(captured.startParams.developerInstructions).toContain('hm_delegate_task');
    expect(captured.elicitationReply).toEqual({ action: 'accept', content: {} });

    const mcpCompleted = events.find(
      (e): e is Extract<NormalizedAdapterEvent, { type: 'tool.call.completed' }> =>
        e.type === 'tool.call.completed' && e.toolCallId === 'mcp_1',
    );
    expect(mcpCompleted?.status).toBe('error');
    expect(mcpCompleted?.output).toContain('MCP tool call requires approval, but approval policy is never');

    // Also verify #12: external change to auth.json immediately marks handle non-reusable
    expect(handle.isReusable?.()).toBe(true);
    fs.writeFileSync(path.join(codexHome, 'auth.json'), JSON.stringify({ account_id: 'switched-ws' }));
    expect(handle.isReusable?.()).toBe(false);
  });
});

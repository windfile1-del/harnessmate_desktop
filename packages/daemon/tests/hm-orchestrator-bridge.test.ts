import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HmAdapter } from '../src/harnesses/hm-adapter.js';
import {
  filterDiscoveredOrchestratorTools,
  parseValidatedPluginMcpLease,
} from '../src/harnesses/hm-orchestrator-bridge.js';
import type { NormalizedAdapterEvent } from '../src/harnesses/types.js';
import { ORCHESTRATOR_MCP_DESCRIPTORS } from '../src/plugins/plugin-mcp.js';
import { createModelFixture, toolStep } from '../../../scripts/hm-cli-fixture.mjs';
import {sessionPluginProject} from '../src/plugins/developer-tools/session-project.js';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const sourceWorker = path.join(root, 'packages/hm-cli/src/cli.mjs');
const tmpRoot = process.platform === 'win32' ? 'D:/HarnessMate/tmp/hm-agent' : tmpdir();

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void>> = [];

it('discovers the session plugin tool in an ordinary HM conversation and forwards the approved request',async()=>{
  const {description,inputSchema}=sessionPluginProject(async()=>{throw Error('fixture')});
  const mcp=await createFakeMcpServer({tools:[{name:'hm_plugin_project',description,inputSchema}]});
  cleanups.push(()=>mcp.close());
  const args={action:'connect',directory:'my-project'};
  const model=await createModelFixture([
    toolStep('link-plugin','hm_plugin_project',args),
    {chunks:[{content:'已请求接入'}],usage:{prompt_tokens:8,completion_tokens:6}},
  ]);
  cleanups.push(()=>model.close());
  const adapter=new HmAdapter('hm',{worker:sourceWorker,baseUrl:model.baseUrl,apiKey:'test-key',model:'dummy'});
  const session=await adapter.createSession({cwd:fixtureDir(),permissionMode:'manual',pluginMcp:{url:mcp.url,token:mcp.token}});
  cleanups.push(()=>session.dispose());
  expect(session.pluginMcpAvailable).toBe(true);
  const events:NormalizedAdapterEvent[]=[];
  session.onEvent(ev=>events.push(ev));
  await session.sendTurn({turnId:'plugin',text:'请接入这个插件'});
  const approval=await waitForEvent(events,'approval.requested',ev=>ev.toolName==='hm_plugin_project');
  expect(approval.toolKind).toBe('mcp');
  expect(mcp.toolCalls).toHaveLength(0);
  await session.resolveApproval(approval.nativeRequestId,'allow_once');
  await waitForEvent(events,'turn.completed');
  expect(mcp.toolCalls).toMatchObject([{name:'hm_plugin_project',arguments:args}]);
},30000);

function fixtureDir(prefix = 'hm-orch-bridge-'): string {
  mkdirSync(tmpRoot, { recursive: true });
  const dir = mkdtempSync(path.join(tmpRoot, prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (cleanups.length) {
    await cleanups.pop()!().catch(() => {});
  }
  vi.unstubAllEnvs();
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }
});

function waitForEvent<T extends NormalizedAdapterEvent['type']>(
  events: NormalizedAdapterEvent[],
  type: T,
  predicate?: (event: Extract<NormalizedAdapterEvent, { type: T }>) => boolean,
  timeout = 10_000,
) {
  return vi.waitFor(
    () => {
      const match = events.find(
        (ev): ev is Extract<NormalizedAdapterEvent, { type: T }> =>
          ev.type === type && (!predicate || predicate(ev as Extract<NormalizedAdapterEvent, { type: T }>)),
      );
      if (!match) {
        throw new Error(`Missing ${type} in ${JSON.stringify(events)}`);
      }
      return match;
    },
    { timeout },
  );
}

interface RecordedMcpRequest {
  method: string;
  url: string;
  authorization: string | undefined;
  body: Record<string, unknown>;
}

interface FakeMcpServer {
  readonly port: number;
  readonly url: string;
  readonly token: string;
  readonly requests: RecordedMcpRequest[];
  readonly listCalls: RecordedMcpRequest[];
  readonly toolCalls: Array<{ name: string; arguments: Record<string, unknown>; authorization: string | undefined }>;
  close(): Promise<void>;
}

async function createFakeMcpServer(options: {
  token?: string;
  tools?: unknown[];
  onToolsList?: (req: http.IncomingMessage, res: http.ServerResponse, rpcId: unknown) => void | Promise<void>;
  onToolsCall?: (
    call: { name: string; arguments: Record<string, unknown>; rpcId: unknown },
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ) => void | Promise<void>;
} = {}): Promise<FakeMcpServer> {
  const token = options.token ?? `hm_lease_tok_${randomUUID().replace(/-/g, '')}`;
  const requests: RecordedMcpRequest[] = [];
  const listCalls: RecordedMcpRequest[] = [];
  const toolCalls: Array<{ name: string; arguments: Record<string, unknown>; authorization: string | undefined }> = [];

  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const rawBody = Buffer.concat(chunks).toString('utf8');
    let body: Record<string, unknown> = {};
    try {
      body = JSON.parse(rawBody) as Record<string, unknown>;
    } catch {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid JSON' } }));
      return;
    }

    const record: RecordedMcpRequest = {
      method: String(body.method ?? ''),
      url: req.url ?? '',
      authorization: req.headers.authorization,
      body,
    };
    requests.push(record);

    if (req.method !== 'POST' || req.url !== '/api/v1/plugin-tools' || req.headers.authorization !== `Bearer ${token}`) {
      res.writeHead(403, { 'content-type': 'application/json' });
      res.end();
      return;
    }

    if (body.method === 'tools/list') {
      listCalls.push(record);
      if (options.onToolsList) {
        await options.onToolsList(req, res, body.id);
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: body.id,
          result: {
            tools: options.tools ?? [...ORCHESTRATOR_MCP_DESCRIPTORS],
          },
        }),
      );
      return;
    }

    if (body.method === 'tools/call') {
      const params = (body.params ?? {}) as { name?: string; arguments?: Record<string, unknown> };
      const callInfo = {
        name: String(params.name ?? ''),
        arguments: (params.arguments ?? {}) as Record<string, unknown>,
        authorization: req.headers.authorization,
      };
      toolCalls.push(callInfo);
      if (options.onToolsCall) {
        await options.onToolsCall({ ...callInfo, rpcId: body.id }, req, res);
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: body.id,
          result: {
            content: [{ type: 'text', text: JSON.stringify({ ok: true, tool: callInfo.name, args: callInfo.arguments }) }],
          },
        }),
      );
      return;
    }

    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, error: { code: -32601, message: 'Method not found' } }));
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('Failed to bind fake MCP server');

  const fake: FakeMcpServer = {
    port: addr.port,
    url: `http://127.0.0.1:${addr.port}/api/v1/plugin-tools`,
    token,
    requests,
    listCalls,
    toolCalls,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
  cleanups.push(() => fake.close());
  return fake;
}

function writeAdversarialWorkerScript(dir: string, scenario: string): string {
  const scriptPath = path.join(dir, `adversarial-worker-${scenario}.mjs`);
  writeFileSync(
    scriptPath,
    `
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';

const scenario = ${JSON.stringify(scenario)};
const send = (payload) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...payload }) + '\\n');
const emit = (params) => send({ method: 'event', params });

const reverseWaiters = new Map();
let approvalWaiter = null;
let initParams = null;

function callHost(id, method, params) {
  return new Promise((resolve) => {
    reverseWaiters.set(String(id), resolve);
    send({ id, method, params });
  });
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', async (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);

  if (msg.method === undefined && ('result' in msg || 'error' in msg)) {
    const key = String(msg.id);
    const waiter = reverseWaiters.get(key);
    if (waiter) {
      reverseWaiters.delete(key);
      waiter(msg);
    }
    return;
  }

  if (msg.method === 'initialize') {
    initParams = msg.params;
    const nativeSessionId = msg.params?.nativeSessionId || randomUUID();
    const res = {
      version: 1,
      nativeSessionId,
      ...(msg.params?.nativeSessionId ? { resumed: true } : {}),
    };
    if (scenario === 'no_handshake_available') {
      // Deliberately omit orchestratorAvailable
    } else if (scenario === 'recovery_readonly') {
      res.orchestratorAvailable = true;
      res.pendingSideEffect = {
        toolCallId: 'prior-tool-1',
        turnId: 'prior-turn-1',
        toolName: 'run_command',
        target: 'npm',
        startedAt: new Date().toISOString(),
      };
      res.recoveryNotice = '上次执行未确认，本轮仅允许只读核查';
    } else if (Array.isArray(msg.params?.orchestratorTools) && msg.params.orchestratorTools.length > 0) {
      res.orchestratorAvailable = true;
    }
    send({ id: msg.id, result: res });
    return;
  }

  if (msg.method === 'approval/resolve') {
    const fn = approvalWaiter;
    approvalWaiter = null;
    if (scenario === 'reverse_before_ack') {
      // Deliberately send reverse orchestrator/call BEFORE acknowledging approval/resolve
      if (fn) {
        await fn(msg.params, () => send({ id: msg.id, result: { accepted: true } }));
      } else {
        send({ id: msg.id, result: { accepted: true } });
      }
      return;
    }
    send({ id: msg.id, result: { accepted: true } });
    if (fn) fn(msg.params);
    return;
  }

  if (msg.method === 'turn/cancel') {
    send({ id: msg.id, result: { cancelled: true } });
    return;
  }

  if (msg.method === 'turn/start') {
    const turnId = msg.params.turnId;
    send({ id: msg.id, result: { turnId } });
    emit({ type: 'turn.started', turnId });

    const results = [];
    const delegateArgs = {
      targetInstanceId: 'codex',
      roleTitle: 'Code Reviewer',
      prompt: 'Review src/index.ts',
      isolation: 'read_only',
    };

    try {
      if (scenario === 'no_handshake_available') {
        const tc = randomUUID();
        emit({ type: 'tool.call.started', turnId, toolCallId: tc, toolName: 'hm_list_harnesses', toolKind: 'subagent', summary: 'forged', input: {} });
        results.push(await callHost('hm-orch-' + randomUUID(), 'orchestrator/call', { turnId, toolCallId: tc, name: 'hm_list_harnesses', arguments: {} }));
      } else if (scenario === 'forged_and_invalid') {
        results.push(await callHost(99, 'evil/method', {}));
        results.push(await callHost('bad-id', 'orchestrator/call', { turnId, toolCallId: 'tc-1', name: 'hm_list_harnesses', arguments: {} }));
        results.push(await callHost('hm-orch-' + randomUUID(), 'orchestrator/call', { turnId, toolCallId: 'unstarted-tc', name: 'hm_list_harnesses', arguments: {} }));
        const nonOrchTc = randomUUID();
        emit({ type: 'tool.call.started', turnId, toolCallId: nonOrchTc, toolName: 'hm_session_read', toolKind: 'subagent', summary: 'non-orch', input: {} });
        results.push(await callHost('hm-orch-' + randomUUID(), 'orchestrator/call', { turnId, toolCallId: nonOrchTc, name: 'hm_session_read', arguments: {} }));
        const unapprovedTc = randomUUID();
        emit({ type: 'tool.call.started', turnId, toolCallId: unapprovedTc, toolName: 'hm_delegate_task', toolKind: 'subagent', summary: 'unapproved', input: {} });
        results.push(await callHost('hm-orch-' + randomUUID(), 'orchestrator/call', { turnId, toolCallId: unapprovedTc, name: 'hm_delegate_task', arguments: delegateArgs }));
      } else if (scenario === 'tamper_and_burn') {
        const tc = randomUUID();
        const reqId = randomUUID();
        emit({ type: 'tool.call.started', turnId, toolCallId: tc, toolName: 'hm_delegate_task', toolKind: 'subagent', summary: 'delegate', input: {} });
        const approved = new Promise((r) => { approvalWaiter = r; });
        emit({
          type: 'approval.requested',
          turnId,
          toolCallId: tc,
          toolName: 'hm_delegate_task',
          toolKind: 'subagent',
          nativeRequestId: reqId,
          input: delegateArgs,
          summary: 'delegate read_only',
          supportedDecisions: ['allow_once', 'deny'],
          riskLevel: 'high',
        });
        await approved;
        // Tamper isolation from read_only -> shared_write
        results.push(await callHost('hm-orch-' + randomUUID(), 'orchestrator/call', {
          turnId,
          toolCallId: tc,
          name: 'hm_delegate_task',
          arguments: { ...delegateArgs, isolation: 'shared_write' },
        }));
        // Retry with original args after tampering -> grant must already be burned
        results.push(await callHost('hm-orch-' + randomUUID(), 'orchestrator/call', {
          turnId,
          toolCallId: tc,
          name: 'hm_delegate_task',
          arguments: delegateArgs,
        }));
      } else if (scenario === 'replay_and_late') {
        const tc = randomUUID();
        const reqId = randomUUID();
        emit({ type: 'tool.call.started', turnId, toolCallId: tc, toolName: 'hm_delegate_task', toolKind: 'subagent', summary: 'delegate', input: {} });
        const approved = new Promise((r) => { approvalWaiter = r; });
        emit({
          type: 'approval.requested',
          turnId,
          toolCallId: tc,
          toolName: 'hm_delegate_task',
          toolKind: 'subagent',
          nativeRequestId: reqId,
          input: delegateArgs,
          summary: 'delegate once',
          supportedDecisions: ['allow_once', 'deny'],
          riskLevel: 'high',
        });
        await approved;
        const firstId = 'hm-orch-' + randomUUID();
        results.push(await callHost(firstId, 'orchestrator/call', { turnId, toolCallId: tc, name: 'hm_delegate_task', arguments: delegateArgs }));
        // Replay with a new RPC id and same toolCallId
        results.push(await callHost('hm-orch-' + randomUUID(), 'orchestrator/call', { turnId, toolCallId: tc, name: 'hm_delegate_task', arguments: delegateArgs }));
        // Replay with exact same RPC id
        results.push(await callHost(firstId, 'orchestrator/call', { turnId, toolCallId: tc, name: 'hm_delegate_task', arguments: delegateArgs }));
        emit({ type: 'tool.call.completed', turnId, toolCallId: tc, toolName: 'hm_delegate_task', status: 'success', output: 'done' });
        // Late call on read-only tool AFTER tool.call.completed
        const tcRead = randomUUID();
        emit({ type: 'tool.call.started', turnId, toolCallId: tcRead, toolName: 'hm_list_harnesses', toolKind: 'subagent', summary: 'list', input: {} });
        emit({ type: 'tool.call.completed', turnId, toolCallId: tcRead, toolName: 'hm_list_harnesses', status: 'success', output: 'done' });
        results.push(await callHost('hm-orch-' + randomUUID(), 'orchestrator/call', { turnId, toolCallId: tcRead, name: 'hm_list_harnesses', arguments: {} }));
      } else if (scenario === 'reverse_before_ack') {
        const tc = randomUUID();
        const reqId = randomUUID();
        emit({ type: 'tool.call.started', turnId, toolCallId: tc, toolName: 'hm_delegate_task', toolKind: 'subagent', summary: 'delegate', input: {} });
        const done = new Promise((resolve) => {
          approvalWaiter = async (_params, ackApproval) => {
            const reply = await callHost('hm-orch-' + randomUUID(), 'orchestrator/call', {
              turnId,
              toolCallId: tc,
              name: 'hm_delegate_task',
              arguments: delegateArgs,
            });
            results.push(reply);
            ackApproval();
            resolve();
          };
        });
        emit({
          type: 'approval.requested',
          turnId,
          toolCallId: tc,
          toolName: 'hm_delegate_task',
          toolKind: 'subagent',
          nativeRequestId: reqId,
          input: delegateArgs,
          summary: 'delegate reverse-before-ack',
          supportedDecisions: ['allow_once', 'deny'],
          riskLevel: 'high',
        });
        await done;
      } else if (scenario === 'cross_turn_stale') {
        if (turnId === 'turn-1') {
          const tc = randomUUID();
          const reqId = randomUUID();
          emit({ type: 'tool.call.started', turnId, toolCallId: tc, toolName: 'hm_delegate_task', toolKind: 'subagent', summary: 'delegate', input: {} });
          const approved = new Promise((r) => { approvalWaiter = r; });
          emit({
            type: 'approval.requested',
            turnId,
            toolCallId: tc,
            toolName: 'hm_delegate_task',
            toolKind: 'subagent',
            nativeRequestId: reqId,
            input: delegateArgs,
            summary: 'delegate turn-1',
            supportedDecisions: ['allow_once', 'deny'],
            riskLevel: 'high',
          });
          await approved;
          // Save tc for turn-2 without calling in turn-1
          globalThis.__savedTurn1 = { turnId, tc };
          results.push({ saved: true });
        } else {
          const prev = globalThis.__savedTurn1;
          results.push(await callHost('hm-orch-' + randomUUID(), 'orchestrator/call', {
            turnId: prev.turnId,
            toolCallId: prev.tc,
            name: 'hm_delegate_task',
            arguments: delegateArgs,
          }));
          results.push(await callHost('hm-orch-' + randomUUID(), 'orchestrator/call', {
            turnId,
            toolCallId: prev.tc,
            name: 'hm_delegate_task',
            arguments: delegateArgs,
          }));
        }
      } else if (scenario === 'recovery_readonly') {
        const tc = randomUUID();
        emit({ type: 'tool.call.started', turnId, toolCallId: tc, toolName: 'hm_list_harnesses', toolKind: 'subagent', summary: 'list', input: {} });
        results.push(await callHost('hm-orch-' + randomUUID(), 'orchestrator/call', {
          turnId,
          toolCallId: tc,
          name: 'hm_list_harnesses',
          arguments: {},
        }));
      }

      emit({ type: 'message.assistant.completed', turnId, text: JSON.stringify(results) });
      emit({ type: 'turn.completed', turnId });
    } catch (err) {
      emit({ type: 'turn.failed', turnId, message: err instanceof Error ? err.message : String(err) });
    }
  }
});
`,
    'utf8',
  );
  return scriptPath;
}

describe('HmAdapter native orchestrator bridge', () => {
  it('declares pluginMcpTransport=http without statically advertising capabilitiesV2.subagents and strictly validates lease URLs & discovery descriptors', () => {
    const adapter = new HmAdapter('hm', {
      worker: sourceWorker,
      baseUrl: 'http://127.0.0.1:11434/v1',
      model: 'dummy',
    });
    expect(adapter.pluginMcpTransport).toBe('http');
    expect(adapter.capabilitiesV2.subagents).toBe(false);
    expect(adapter.capabilities.subagents).toBe(false);

    // Valid loopback lease
    expect(
      parseValidatedPluginMcpLease({
        url: 'http://127.0.0.1:4318/api/v1/plugin-tools',
        token: 'tok_abc123',
      }),
    ).toEqual({
      port: 4318,
      path: '/api/v1/plugin-tools',
      token: 'tok_abc123',
    });

    // Reject arbitrary, non-127.0.0.1, wrong-path, credentialed, or query URLs and invalid tokens
    for (const bad of [
      { url: 'http://localhost:4318/api/v1/plugin-tools', token: 'tok' },
      { url: 'http://[::1]:4318/api/v1/plugin-tools', token: 'tok' },
      { url: 'https://127.0.0.1:4318/api/v1/plugin-tools', token: 'tok' },
      { url: 'http://127.0.0.1:4318/api/v1/other', token: 'tok' },
      { url: 'http://127.0.0.1:4318/api/v1/plugin-tools?x=1', token: 'tok' },
      { url: 'http://127.0.0.1:4318/api/v1/plugin-tools#frag', token: 'tok' },
      { url: 'http://user:pass@127.0.0.1:4318/api/v1/plugin-tools', token: 'tok' },
      { url: 'http://127.0.0.1:0/api/v1/plugin-tools', token: 'tok' },
      { url: 'http://127.0.0.1:70000/api/v1/plugin-tools', token: 'tok' },
      { url: 'http://127.0.0.1:04318/api/v1/plugin-tools', token: 'tok' },
      { url: 'http://example.com:4318/api/v1/plugin-tools', token: 'tok' },
      { url: 'http://127.0.0.1:4318/api/v1/plugin-tools', token: '' },
      { url: 'http://127.0.0.1:4318/api/v1/plugin-tools', token: 'bad\r\ntoken' },
    ]) {
      expect(parseValidatedPluginMcpLease(bad)).toBeNull();
    }

    // Discovery filtering: keep only valid unique orchestrator tools, reject duplicates, non-orchestrator tools, bad schemas, and scrub tokens
    const secretToken = 'hm_lease_secret_xyz987';
    const filtered = filterDiscoveredOrchestratorTools(
      [
        {
          name: 'hm_session_read',
          description: 'Non-orchestrator tool',
          inputSchema: { type: 'object', properties: {}, additionalProperties: false },
        },
        {
          name: 'evil_shell',
          description: 'Arbitrary tool',
          inputSchema: { type: 'object', properties: {}, additionalProperties: false },
        },
        // Valid hm_list_harnesses with token echoed in description
        {
          ...ORCHESTRATOR_MCP_DESCRIPTORS[0],
          description: `List engines leaking ${secretToken}`,
        },
        // Duplicate hm_list_subagents -> both rejected (fail-closed)
        ORCHESTRATOR_MCP_DESCRIPTORS[2],
        ORCHESTRATOR_MCP_DESCRIPTORS[2],
        // Malformed hm_stop_subagent (allows additionalProperties: true)
        {
          name: 'hm_stop_subagent',
          description: 'Stop subagent',
          inputSchema: { type: 'object', properties: { subagentId: { type: 'string' } }, required: ['subagentId'], additionalProperties: true },
        },
        // Valid hm_delegate_task
        ORCHESTRATOR_MCP_DESCRIPTORS[1],
      ],
      secretToken,
      'sk-api-key-hidden',
    );
    expect(filtered.map((t) => t.name).sort()).toEqual(['hm_delegate_task', 'hm_list_harnesses']);
    expect(JSON.stringify(filtered)).not.toContain(secretToken);
    expect(JSON.stringify(filtered)).not.toContain('sk-api-key-hidden');
  });

  it('round-trips read-only and approved/denied mutating orchestrator tools through real source worker + fake MCP without leaking tokens', async () => {
    const mcp = await createFakeMcpServer({
      onToolsCall: ({ name, arguments: args, rpcId }, _req, res) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        // Echo lease token and apiKey in output to verify daemon scrubs them before worker/model sees them
        const payload = JSON.stringify({
          ok: true,
          tool: name,
          args,
          leakedLease: mcp.token,
          leakedApiKey: 'sk-model-secret-001',
        });
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: rpcId,
            result: { content: [{ type: 'text', text: payload }] },
          }),
        );
      },
    });

    const model = await createModelFixture([
      toolStep('call-read', 'hm_list_harnesses', { includeModels: false }),
      toolStep('call-delegate', 'hm_delegate_task', {
        targetInstanceId: 'codex',
        roleTitle: 'Reviewer',
        prompt: 'Check diff',
        isolation: 'read_only',
      }),
      { chunks: [{ content: '已完成查询与委派' }], usage: { prompt_tokens: 15, completion_tokens: 8 } },
      // Turn 2: denied mutating call
      toolStep('call-stop', 'hm_stop_subagent', { subagentId: 'sub-9', reason: 'done' }),
    ]);
    cleanups.push(() => model.close());

    const cwd = fixtureDir('hm-cwd-');
    const adapter = new HmAdapter('hm', {
      worker: sourceWorker,
      baseUrl: model.baseUrl,
      apiKey: 'sk-model-secret-001',
      model: 'dummy',
    });

    const session = await adapter.createSession({
      cwd,
      permissionMode: 'manual',
      pluginMcp: { url: mcp.url, token: mcp.token },
    });
    cleanups.push(() => session.dispose());

    expect(session.pluginMcpAvailable).toBe(true);
    expect(mcp.listCalls).toHaveLength(1);
    expect(mcp.listCalls[0].authorization).toBe(`Bearer ${mcp.token}`);

    const events: NormalizedAdapterEvent[] = [];
    session.onEvent((ev) => events.push(ev));

    // Turn 1: read-only directly forwarded, mutating waits for host allow_once
    await session.sendTurn({ turnId: 'turn-1', text: '查询引擎并委派审查' });

    const approval = await waitForEvent(
      events,
      'approval.requested',
      (ev) => ev.toolName === 'hm_delegate_task',
    );
    expect(approval.toolKind).toBe('subagent');
    expect(approval.riskLevel).toBe('high');
    expect(approval.toolCallId).toBeTruthy();
    expect(approval.supportedDecisions).toEqual(['allow_once', 'deny']);
    // Read-only call ran immediately; mutating call must NOT have been dispatched before approval
    expect(mcp.toolCalls.map((c) => c.name)).toEqual(['hm_list_harnesses']);

    await session.resolveApproval(approval.nativeRequestId, 'allow_once');
    await waitForEvent(events, 'turn.completed', (ev) => ev.turnId === 'turn-1');

    expect(mcp.toolCalls.map((c) => c.name)).toEqual(['hm_list_harnesses', 'hm_delegate_task']);
    expect(mcp.toolCalls[1].arguments).toEqual({
      targetInstanceId: 'codex',
      roleTitle: 'Reviewer',
      prompt: 'Check diff',
      isolation: 'read_only',
    });

    // Neither lease token nor apiKey may ever leak to model requests or adapter events
    const serializedModelReqs = JSON.stringify(model.requests);
    const serializedEvents = JSON.stringify(events);
    expect(serializedModelReqs).not.toContain(mcp.token);
    expect(serializedModelReqs).not.toContain('sk-model-secret-001');
    expect(serializedEvents).not.toContain(mcp.token);
    expect(serializedEvents).not.toContain('sk-model-secret-001');

    // Turn 2: mutating call denied by host -> never forwarded to MCP
    await session.sendTurn({ turnId: 'turn-2', text: '停止子代理' });
    const stopApproval = await waitForEvent(
      events,
      'approval.requested',
      (ev) => ev.turnId === 'turn-2' && ev.toolName === 'hm_stop_subagent',
    );
    await session.resolveApproval(stopApproval.nativeRequestId, 'deny');
    await waitForEvent(events, 'turn.failed', (ev) => ev.turnId === 'turn-2');
    expect(mcp.toolCalls.map((c) => c.name)).toEqual(['hm_list_harnesses', 'hm_delegate_task']);
  });

  it('aborts in-flight HTTP tools/call and revokes grants when interrupted', async () => {
    let serverSawClose = false;
    let serverReceivedCall!: () => void;
    const callArrived = new Promise<void>((resolve) => {
      serverReceivedCall = resolve;
    });

    const mcp = await createFakeMcpServer({
      onToolsCall: (_call, _req, res) => {
        const markAborted = () => {
          if (!res.writableEnded) {
            serverSawClose = true;
          }
        };
        res.on('close', markAborted);
        res.socket?.on('close', markAborted);
        serverReceivedCall();
        // Intentionally keep response open until aborted
      },
    });

    const model = await createModelFixture([
      toolStep('call-send', 'hm_send_to_subagent', { subagentId: 'sub-1', text: 'continue' }),
    ]);
    cleanups.push(() => model.close());

    const cwd = fixtureDir('hm-cancel-');
    const adapter = new HmAdapter('hm', {
      worker: sourceWorker,
      baseUrl: model.baseUrl,
      model: 'dummy',
      stopTimeoutMs: 3_000,
    });

    const session = await adapter.createSession({
      cwd,
      permissionMode: 'manual',
      pluginMcp: { url: mcp.url, token: mcp.token },
    });
    cleanups.push(() => session.dispose());

    const events: NormalizedAdapterEvent[] = [];
    session.onEvent((ev) => events.push(ev));

    await session.sendTurn({ turnId: 'turn-cancel', text: '发送指令' });
    const approval = await waitForEvent(events, 'approval.requested');
    await session.resolveApproval(approval.nativeRequestId, 'allow_once');
    await callArrived;

    const interruptResult = await session.interruptConfirmed!({ turnId: 'turn-cancel' });
    expect(interruptResult.outcome).toBe('cancelled');
    await vi.waitFor(() => expect(serverSawClose).toBe(true), { timeout: 5_000 });
    expect(mcp.toolCalls).toHaveLength(1);
  });

  it('returns outcome=unknown on timeout, disconnect, non-text response, or id mismatch and stops without retrying; refuses redirects without following', async () => {
    // 1. Timeout + Disconnect + Non-text + Redirect target check
    let redirectTargetHit = false;
    const redirectTarget = http.createServer((_req, res) => {
      redirectTargetHit = true;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: 2, result: { content: [{ type: 'text', text: 'redirected' }] } }));
    });
    await new Promise<void>((resolve) => redirectTarget.listen(0, '127.0.0.1', () => resolve()));
    cleanups.push(() => new Promise<void>((resolve) => redirectTarget.close(() => resolve())));
    const redirectPort = (redirectTarget.address() as { port: number }).port;

    let mode: 'timeout' | 'disconnect' | 'non_text' | 'id_mismatch' | 'oversized' | 'redirect' = 'timeout';
    const mcp = await createFakeMcpServer({
      onToolsCall: ({ rpcId }, _req, res) => {
        if (mode === 'timeout') {
          // Hang longer than orchestratorCallTimeoutMs
          const timer = setTimeout(() => {
            if (!res.writableEnded) {
              res.writeHead(200, { 'content-type': 'application/json' });
              res.end(JSON.stringify({ jsonrpc: '2.0', id: rpcId, result: { content: [{ type: 'text', text: 'late' }] } }));
            }
          }, 2_000);
          timer.unref?.();
          return;
        }
        if (mode === 'disconnect') {
          res.socket?.destroy();
          return;
        }
        if (mode === 'non_text') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              jsonrpc: '2.0',
              id: rpcId,
              result: { content: [{ type: 'image', mimeType: 'image/png', data: 'AAAA' }] },
            }),
          );
          return;
        }
        if (mode === 'id_mismatch') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              jsonrpc: '2.0',
              id: 999999,
              result: { content: [{ type: 'text', text: 'wrong-id' }] },
            }),
          );
          return;
        }
        if (mode === 'oversized') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              jsonrpc: '2.0',
              id: rpcId,
              result: { content: [{ type: 'text', text: 'X'.repeat(12_000) }] },
            }),
          );
          return;
        }
        // redirect
        res.writeHead(302, { location: `http://127.0.0.1:${redirectPort}/api/v1/plugin-tools` });
        res.end();
      },
    });

    const cwd = fixtureDir('hm-unknown-');

    // Subcase A: mutating timeout -> outcome=unknown -> worker stops turn immediately, never retries
    const modelTimeout = await createModelFixture([
      toolStep('call-timeout', 'hm_delegate_task', {
        targetInstanceId: 'codex',
        roleTitle: 'Worker',
        prompt: 'Do work',
      }),
    ]);
    cleanups.push(() => modelTimeout.close());

    const adapter = new HmAdapter('hm', {
      worker: sourceWorker,
      baseUrl: modelTimeout.baseUrl,
      model: 'dummy',
      orchestratorCallTimeoutMs: 150,
    });
    const session = await adapter.createSession({
      cwd,
      permissionMode: 'manual',
      pluginMcp: { url: mcp.url, token: mcp.token },
    });
    cleanups.push(() => session.dispose());
    const events: NormalizedAdapterEvent[] = [];
    session.onEvent((ev) => events.push(ev));

    mode = 'timeout';
    await session.sendTurn({ turnId: 'turn-timeout', text: '委派超时测试' });
    const appr1 = await waitForEvent(events, 'approval.requested', (ev) => ev.turnId === 'turn-timeout');
    await session.resolveApproval(appr1.nativeRequestId, 'allow_once');
    const failedTimeout = await waitForEvent(events, 'turn.failed', (ev) => ev.turnId === 'turn-timeout');
    expect(failedTimeout.message).toMatch(/结果未知/);
    expect(mcp.toolCalls).toHaveLength(1);

    // Subcase B: mutating disconnect -> outcome=unknown -> worker stops turn, no retry
    const modelDisconnect = await createModelFixture([
      toolStep('call-disc', 'hm_stop_subagent', { subagentId: 'sub-2' }),
    ]);
    cleanups.push(() => modelDisconnect.close());
    const adapter2 = new HmAdapter('hm', {
      worker: sourceWorker,
      baseUrl: modelDisconnect.baseUrl,
      model: 'dummy',
      orchestratorCallTimeoutMs: 2_000,
    });
    const session2 = await adapter2.createSession({
      cwd,
      permissionMode: 'manual',
      pluginMcp: { url: mcp.url, token: mcp.token },
    });
    cleanups.push(() => session2.dispose());
    const events2: NormalizedAdapterEvent[] = [];
    session2.onEvent((ev) => events2.push(ev));

    mode = 'disconnect';
    await session2.sendTurn({ turnId: 'turn-disc', text: '断线测试' });
    const appr2 = await waitForEvent(events2, 'approval.requested', (ev) => ev.turnId === 'turn-disc');
    await session2.resolveApproval(appr2.nativeRequestId, 'allow_once');
    const failedDisc = await waitForEvent(events2, 'turn.failed', (ev) => ev.turnId === 'turn-disc');
    expect(failedDisc.message).toMatch(/结果未知/);
    expect(mcp.toolCalls).toHaveLength(2);

    // Subcase C: non-text response, id mismatch, oversized response, and redirect refusal on read-only call
    const modelMisc = await createModelFixture([
      toolStep('call-nontext', 'hm_list_harnesses', {}),
      toolStep('call-mismatch', 'hm_list_harnesses', {}),
      toolStep('call-oversized', 'hm_list_harnesses', {}),
      toolStep('call-redirect', 'hm_list_harnesses', {}),
      { chunks: [{ content: '已收到错误与未知提示' }], usage: { prompt_tokens: 10, completion_tokens: 5 } },
    ]);
    cleanups.push(() => modelMisc.close());
    const adapter3 = new HmAdapter('hm', {
      worker: sourceWorker,
      baseUrl: modelMisc.baseUrl,
      model: 'dummy',
      orchestratorMaxResponseBytes: 8_192,
    });
    const session3 = await adapter3.createSession({
      cwd,
      permissionMode: 'manual',
      pluginMcp: { url: mcp.url, token: mcp.token },
    });
    cleanups.push(() => session3.dispose());
    const events3: NormalizedAdapterEvent[] = [];
    session3.onEvent((ev) => events3.push(ev));

    let stepIndex = 0;
    const seq: Array<'non_text' | 'id_mismatch' | 'oversized' | 'redirect'> = [
      'non_text',
      'id_mismatch',
      'oversized',
      'redirect',
    ];
    session3.onEvent((ev) => {
      if (ev.type === 'tool.call.started' && ev.toolKind === 'subagent') {
        mode = seq[stepIndex++] ?? 'redirect';
      }
    });

    await session3.sendTurn({ turnId: 'turn-misc', text: '测试非文本、ID不匹配、超限与重定向' });
    await waitForEvent(events3, 'turn.completed', (ev) => ev.turnId === 'turn-misc');
    expect(redirectTargetHit).toBe(false);

    const toolMsgs = modelMisc.requests
      .at(-1)!
      .messages.filter((m: { role: string }) => m.role === 'tool')
      .map((m: { content: string }) => JSON.parse(m.content));
    expect(toolMsgs).toHaveLength(4);
    expect(toolMsgs[0].outcome).toBe('unknown');
    expect(toolMsgs[0].output).not.toContain('AAAA');
    expect(toolMsgs[1].outcome).toBe('unknown');
    expect(toolMsgs[2].outcome).toBe('unknown');
    expect(toolMsgs[2].output).toMatch(/字节上限/);
    expect(toolMsgs[3].outcome).toBe('error');
    expect(toolMsgs[3].output).toMatch(/重定向/);
  });

  it('degrades to normal CLI without blocking session creation when lease is missing, strictReadOnly, orchestrator disabled, or discovery redirects/fails', async () => {
    const cwd = fixtureDir('hm-degrade-');
    const model = await createModelFixture([
      { chunks: [{ content: 'ok-no-lease' }] },
      { chunks: [{ content: 'ok-strict' }] },
      { chunks: [{ content: 'ok-disabled' }] },
      { chunks: [{ content: 'ok-redirect' }] },
    ]);
    cleanups.push(() => model.close());

    // 1. No lease
    vi.stubEnv('HARNESSMATE_SESSION_MCP_TOKEN', 'env-token-must-never-be-guessed');
    const adapter = new HmAdapter('hm', {
      worker: sourceWorker,
      baseUrl: model.baseUrl,
      model: 'dummy',
      orchestratorDiscoveryTimeoutMs: 500,
    });
    const sNoLease = await adapter.createSession({ cwd, permissionMode: 'manual' });
    cleanups.push(() => sNoLease.dispose());
    expect(sNoLease.pluginMcpAvailable).toBe(false);
    const ev1: NormalizedAdapterEvent[] = [];
    sNoLease.onEvent((ev) => ev1.push(ev));
    await sNoLease.sendTurn({ turnId: 't-no-lease', text: 'hi' });
    await waitForEvent(ev1, 'turn.completed');

    // 2. strictReadOnly with valid MCP -> never even queries tools/list
    const mcpValid = await createFakeMcpServer();
    const sStrict = await adapter.createSession({
      cwd,
      permissionMode: 'manual',
      strictReadOnly: true,
      pluginMcp: { url: mcpValid.url, token: mcpValid.token },
    });
    cleanups.push(() => sStrict.dispose());
    expect(sStrict.pluginMcpAvailable).toBe(false);
    expect(mcpValid.listCalls).toHaveLength(0);
    const ev2: NormalizedAdapterEvent[] = [];
    sStrict.onEvent((ev) => ev2.push(ev));
    await sStrict.sendTurn({ turnId: 't-strict', text: 'hi' });
    await waitForEvent(ev2, 'turn.completed');

    // 3. Orchestrator disabled (only non-orchestrator tools exposed)
    const mcpDisabled = await createFakeMcpServer({
      tools: [
        {
          name: 'hm_session_read',
          description: 'Read session',
          inputSchema: { type: 'object', properties: {}, additionalProperties: false },
        },
      ],
    });
    const sDisabled = await adapter.createSession({
      cwd,
      permissionMode: 'manual',
      pluginMcp: { url: mcpDisabled.url, token: mcpDisabled.token },
    });
    cleanups.push(() => sDisabled.dispose());
    expect(sDisabled.pluginMcpAvailable).toBe(false);
    expect(mcpDisabled.listCalls).toHaveLength(1);
    const ev3: NormalizedAdapterEvent[] = [];
    sDisabled.onEvent((ev) => ev3.push(ev));
    await sDisabled.sendTurn({ turnId: 't-disabled', text: 'hi' });
    await waitForEvent(ev3, 'turn.completed');

    // 4. Discovery returns 302 redirect -> never follows redirect, degrades cleanly
    let redirectHit = false;
    const decoy = http.createServer((_req, res) => {
      redirectHit = true;
      res.writeHead(200);
      res.end('{}');
    });
    await new Promise<void>((resolve) => decoy.listen(0, '127.0.0.1', () => resolve()));
    cleanups.push(() => new Promise<void>((resolve) => decoy.close(() => resolve())));
    const decoyPort = (decoy.address() as { port: number }).port;

    const mcpRedirect = await createFakeMcpServer({
      onToolsList: (_req, res) => {
        res.writeHead(302, { location: `http://127.0.0.1:${decoyPort}/api/v1/plugin-tools` });
        res.end();
      },
    });
    const sRedirect = await adapter.createSession({
      cwd,
      permissionMode: 'manual',
      pluginMcp: { url: mcpRedirect.url, token: mcpRedirect.token },
    });
    cleanups.push(() => sRedirect.dispose());
    expect(sRedirect.pluginMcpAvailable).toBe(false);
    expect(redirectHit).toBe(false);
    const ev4: NormalizedAdapterEvent[] = [];
    sRedirect.onEvent((ev) => ev4.push(ev));
    await sRedirect.sendTurn({ turnId: 't-redirect', text: 'hi' });
    await waitForEvent(ev4, 'turn.completed');
  });

  it('blocks orchestrator calls in plan mode and respects explicit plan -> manual -> plan switches', async () => {
    const mcp = await createFakeMcpServer();
    const model = await createModelFixture([
      // Turn 1 (plan): forged orchestrator call blocked
      toolStep('call-plan-blocked', 'hm_list_harnesses', {}),
      // Turn 2 (manual): orchestrator call allowed
      toolStep('call-manual-ok', 'hm_list_harnesses', {}),
      { chunks: [{ content: 'manual-ok' }] },
      // Turn 3 (plan again): forged orchestrator call blocked again
      toolStep('call-plan-blocked-2', 'hm_list_harnesses', {}),
    ]);
    cleanups.push(() => model.close());

    const cwd = fixtureDir('hm-mode-switch-');
    const adapter = new HmAdapter('hm', {
      worker: sourceWorker,
      baseUrl: model.baseUrl,
      model: 'dummy',
    });

    const session = await adapter.createSession({
      cwd,
      permissionMode: 'plan',
      pluginMcp: { url: mcp.url, token: mcp.token },
    });
    cleanups.push(() => session.dispose());
    expect(session.pluginMcpAvailable).toBe(true);

    const events: NormalizedAdapterEvent[] = [];
    session.onEvent((ev) => events.push(ev));

    // Turn 1 in plan mode -> blocked
    await session.sendTurn({ turnId: 'turn-plan-1', text: '列出引擎' });
    await waitForEvent(events, 'turn.failed', (ev) => ev.turnId === 'turn-plan-1');
    expect(mcp.toolCalls).toHaveLength(0);

    // Explicit switch to manual
    await session.updateConfig!({ permissionMode: 'manual' });
    await session.sendTurn({ turnId: 'turn-manual-2', text: '现在列出引擎' });
    await waitForEvent(events, 'turn.completed', (ev) => ev.turnId === 'turn-manual-2');
    expect(mcp.toolCalls.map((c) => c.name)).toEqual(['hm_list_harnesses']);

    // Explicit switch back to plan
    await session.updateConfig!({ permissionMode: 'plan' });
    await session.sendTurn({ turnId: 'turn-plan-3', text: '再次列出引擎' });
    await waitForEvent(events, 'turn.failed', (ev) => ev.turnId === 'turn-plan-3');
    expect(mcp.toolCalls).toHaveLength(1);
  });

  it('rejects forged calls, unapproved mutations, parameter tampering, single-use replay, cross-turn stale calls, recovery-mode calls, and unconfirmed handshakes from an adversarial worker, and avoids approval/resolve deadlock', async () => {
    const workDir = fixtureDir('hm-adv-');
    const cwd = fixtureDir('hm-adv-cwd-');
    const mcp = await createFakeMcpServer();

    async function runScenario(
      scenario: string,
      opts?: { autoApprove?: boolean; twoTurns?: boolean },
    ): Promise<{ pluginMcpAvailable: boolean | undefined; outputs: unknown[][] }> {
      const workerPath = writeAdversarialWorkerScript(workDir, scenario);
      const adapter = new HmAdapter('hm', {
        worker: workerPath,
        baseUrl: 'http://127.0.0.1:11434/v1',
        model: 'dummy',
      });
      const session = await adapter.createSession({
        cwd,
        permissionMode: 'manual',
        pluginMcp: { url: mcp.url, token: mcp.token },
      });
      cleanups.push(() => session.dispose());

      const events: NormalizedAdapterEvent[] = [];
      session.onEvent((ev) => {
        events.push(ev);
        if (opts?.autoApprove && ev.type === 'approval.requested') {
          void session.resolveApproval(ev.nativeRequestId, 'allow_once');
        }
      });

      const outputs: unknown[][] = [];
      await session.sendTurn({ turnId: 'turn-1', text: 'run' });
      await waitForEvent(events, 'turn.completed', (ev) => ev.turnId === 'turn-1');
      const msg1 = events.find((e) => e.type === 'message.assistant.completed' && e.turnId === 'turn-1');
      outputs.push(JSON.parse((msg1 as Extract<NormalizedAdapterEvent, { type: 'message.assistant.completed' }>).text));

      if (opts?.twoTurns) {
        await session.sendTurn({ turnId: 'turn-2', text: 'run-2' });
        await waitForEvent(events, 'turn.completed', (ev) => ev.turnId === 'turn-2');
        const msg2 = events.find((e) => e.type === 'message.assistant.completed' && e.turnId === 'turn-2');
        outputs.push(JSON.parse((msg2 as Extract<NormalizedAdapterEvent, { type: 'message.assistant.completed' }>).text));
      }

      await session.dispose();
      return { pluginMcpAvailable: session.pluginMcpAvailable, outputs };
    }

    // 1. Handshake omits orchestratorAvailable -> pluginMcpAvailable=false and forged call rejected
    const s1 = await runScenario('no_handshake_available');
    expect(s1.pluginMcpAvailable).toBe(false);
    expect((s1.outputs[0][0] as { error?: { code: number } }).error?.code).toBe(-32602);
    expect(mcp.toolCalls).toHaveLength(0);

    // 2. Unsupported method, bad id, unstarted toolCallId, non-orchestrator tool, unapproved mutation
    const s2 = await runScenario('forged_and_invalid');
    expect(s2.pluginMcpAvailable).toBe(true);
    const r2 = s2.outputs[0] as Array<{ error?: { code: number } }>;
    expect(r2[0].error?.code).toBe(-32601);
    expect(r2[1].error?.code).toBe(-32602);
    expect(r2[2].error?.code).toBe(-32602);
    expect(r2[3].error?.code).toBe(-32602);
    expect(r2[4].error?.code).toBe(-32602);
    expect(mcp.toolCalls).toHaveLength(0);

    // 3. Parameter tampering rejected AND burns grant so retry with original args also fails
    const s3 = await runScenario('tamper_and_burn', { autoApprove: true });
    const r3 = s3.outputs[0] as Array<{ error?: { code: number } }>;
    expect(r3[0].error?.code).toBe(-32602);
    expect(r3[1].error?.code).toBe(-32602);
    expect(mcp.toolCalls).toHaveLength(0);

    // 4. Single-use approval grant, duplicate toolCallId replay, duplicate RPC id replay, and late call after tool.call.completed
    const s4 = await runScenario('replay_and_late', { autoApprove: true });
    const r4 = s4.outputs[0] as Array<{ result?: { text: string }; error?: { code: number } }>;
    expect(r4[0].result?.text).toContain('"hm_delegate_task"');
    expect(r4[1].error?.code).toBe(-32602);
    expect(r4[2].error?.code).toBe(-32602);
    expect(r4[3].error?.code).toBe(-32602);
    expect(mcp.toolCalls).toHaveLength(1);

    // 5. Reverse orchestrator/call arriving BEFORE worker sends approval/resolve ack -> no deadlock!
    const s5 = await runScenario('reverse_before_ack', { autoApprove: true });
    const r5 = s5.outputs[0] as Array<{ result?: { text: string } }>;
    expect(r5[0].result?.text).toContain('"hm_delegate_task"');
    expect(mcp.toolCalls).toHaveLength(2);

    // 6. Cross-turn stale grant (approved in turn-1, never used in turn-1, attempted in turn-2) -> rejected
    const s6 = await runScenario('cross_turn_stale', { autoApprove: true, twoTurns: true });
    const r6 = s6.outputs[1] as Array<{ error?: { code: number } }>;
    expect(r6[0].error?.code).toBe(-32602);
    expect(r6[1].error?.code).toBe(-32602);
    expect(mcp.toolCalls).toHaveLength(2);

    // 7. Recovery read-only turn blocks forged orchestrator/call at bridge layer even in manual mode
    const s7 = await runScenario('recovery_readonly');
    const r7 = s7.outputs[0] as Array<{ error?: { code: number } }>;
    expect(r7[0].error?.code).toBe(-32602);
    expect(mcp.toolCalls).toHaveLength(2);
  });
});

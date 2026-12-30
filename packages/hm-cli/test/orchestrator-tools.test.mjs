import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createModelFixture, toolStep } from '../../../scripts/hm-cli-fixture.mjs';
import {
  DEFAULT_ORCHESTRATOR_TIMEOUT_MS,
  MAX_ORCHESTRATOR_RESULT_CHARS,
  ORCHESTRATOR_TOOL_NAMES,
  boundOrchestratorResultText,
  formatOrchestratorModelResult,
  normalizeOrchestratorDescriptors,
  validateOrchestratorArgs,
} from '../src/orchestrator-tools.mjs';
import { AgentSession } from '../src/session.mjs';

const cli = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
const execFileAsync = promisify(execFile);
const IS_WIN = process.platform === 'win32';
const NODE_BIN = process.execPath;

const STANDARD_DESCRIPTORS = [
  {
    name: 'hm_list_harnesses',
    description: 'List registered HarnessMate engine instances.',
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        harnessId: { type: 'string', minLength: 1 },
        includeModels: { type: 'boolean' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'hm_list_subagents',
    description: 'List parallel subagents spawned by the current parent session.',
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        cohortId: { type: 'string', minLength: 1 },
        status: { type: 'string', enum: ['queued', 'running', 'awaiting_approval', 'completed', 'failed', 'stopped'] },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'hm_get_subagent_result',
    description: 'Fetch latest summary and diffstat for a subagent.',
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        subagentId: { type: 'string', minLength: 1 },
      },
      required: ['subagentId'],
      additionalProperties: false,
    },
  },
  {
    name: 'hm_delegate_task',
    description: 'Delegate a parallel subtask to a target harness instance.',
    annotations: { readOnlyHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        targetInstanceId: { type: 'string', minLength: 1 },
        roleTitle: { type: 'string', minLength: 1, maxLength: 160 },
        prompt: { type: 'string', minLength: 1, maxLength: 40000 },
        isolation: { type: 'string', enum: ['read_only', 'worktree_write', 'shared_write'], default: 'read_only' },
        cohortId: { type: 'string', minLength: 1, maxLength: 96 },
        requestedApprovalPolicy: { type: 'string', minLength: 1, maxLength: 32 },
        model: { type: ['string', 'null'] },
        reasoningEffort: {
          type: ['string', 'null'],
          enum: ['none', 'disabled', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', null],
        },
        timeoutMs: { type: 'integer', minimum: 200, maximum: 3600000 },
        failFast: { type: 'boolean', default: false },
        baseBranch: { type: 'string', minLength: 1, maxLength: 120 },
      },
      required: ['targetInstanceId', 'roleTitle', 'prompt'],
      additionalProperties: false,
    },
  },
  {
    name: 'hm_send_to_subagent',
    description: 'Send a follow-up instruction to an existing idle subagent.',
    annotations: { readOnlyHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        subagentId: { type: 'string', minLength: 1 },
        text: { type: 'string', minLength: 1, maxLength: 40000 },
      },
      required: ['subagentId', 'text'],
      additionalProperties: false,
    },
  },
  {
    name: 'hm_stop_subagent',
    description: 'Stop a running subagent while preserving its worktree.',
    annotations: { readOnlyHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        subagentId: { type: 'string', minLength: 1 },
        reason: { type: 'string', maxLength: 400 },
      },
      required: ['subagentId'],
      additionalProperties: false,
    },
  },
];

function safeTempBase() {
  if (IS_WIN) {
    for (const candidate of [process.env.HM_TEST_TMP, process.env.TEMP, process.env.TMP]) {
      if (candidate && /^[d-zD-Z]:[\\/]/.test(candidate)) return candidate;
    }
    return 'D:\\HarnessMate\\tmp\\hm-agent';
  }
  return process.env.TMPDIR || tmpdir();
}

async function createDirs(t) {
  const base = safeTempBase();
  await mkdir(base, { recursive: true });
  const root = await mkdtemp(path.join(base, 'hm-orch-'));
  const cwd = path.join(root, 'workspace');
  const stateDir = path.join(root, 'state');
  const cleanups = [];
  const cleanup = fn => {
    cleanups.push(fn);
    return fn;
  };
  t.after(async () => {
    let firstErr = null;
    for (let i = cleanups.length - 1; i >= 0; i -= 1) {
      try {
        await cleanups[i]();
      } catch (err) {
        if (!firstErr) firstErr = err;
      }
    }
    try {
      await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    } catch (err) {
      if (!firstErr) firstErr = err;
    }
    if (firstErr) throw firstErr;
  });
  await mkdir(cwd, { recursive: true });
  await writeFile(path.join(cwd, 'notes.txt'), 'hello workspace\n', 'utf8');
  return { root, cwd, stateDir, cleanup };
}

function spawnFakeHostWorker({ cwd, env = {}, onReverseRequest }) {
  const child = spawn(NODE_BIN, [cli, 'worker', '--stdio'], {
    cwd,
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, ...env },
  });
  child.stderr?.resume();

  const pendingForward = new Map();
  const events = [];
  const reverseRequests = [];
  const rawMessages = [];
  const eventWaiters = [];
  const reverseWaiters = [];
  let nextId = 1;
  let closed = false;

  const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
  rl.on('line', line => {
    if (!line.trim()) return;
    const msg = JSON.parse(line);
    rawMessages.push(msg);

    if (msg.method === 'event' && msg.id === undefined) {
      events.push(msg.params);
      for (let i = eventWaiters.length - 1; i >= 0; i -= 1) {
        if (eventWaiters[i].pred(msg.params)) {
          const waiter = eventWaiters.splice(i, 1)[0];
          waiter.resolve(msg.params);
        }
      }
      return;
    }

    if (typeof msg.method === 'string' && msg.id !== undefined) {
      reverseRequests.push(msg);
      for (let i = reverseWaiters.length - 1; i >= 0; i -= 1) {
        if (reverseWaiters[i].pred(msg)) {
          const waiter = reverseWaiters.splice(i, 1)[0];
          waiter.resolve(msg);
        }
      }
      if (typeof onReverseRequest === 'function') {
        void Promise.resolve(onReverseRequest(msg, {
          respondResult: (id, result) => sendRaw({ jsonrpc: '2.0', id, result }),
          respondError: (id, code, message, data) => sendRaw({
            jsonrpc: '2.0',
            id,
            error: { code, message, ...(data !== undefined ? { data } : {}) },
          }),
        }));
      }
      return;
    }

    const req = pendingForward.get(msg.id);
    if (!req) return;
    pendingForward.delete(msg.id);
    if (msg.error) {
      const err = new Error(msg.error.message);
      err.code = msg.error.code;
      req.reject(err);
    } else {
      req.resolve(msg.result);
    }
  });

  const exitPromise = new Promise(resolve => {
    child.once('exit', (code, signal) => {
      closed = true;
      for (const req of pendingForward.values()) req.reject(new Error(`worker exited (${code ?? signal})`));
      pendingForward.clear();
      for (const w of eventWaiters.splice(0)) w.reject(new Error(`worker exited (${code ?? signal})`));
      for (const w of reverseWaiters.splice(0)) w.reject(new Error(`worker exited (${code ?? signal})`));
      resolve({ code, signal });
    });
  });

  function sendRaw(payload) {
    if (closed || child.stdin.destroyed || child.stdin.writableEnded) return false;
    child.stdin.write(JSON.stringify(payload) + '\n');
    return true;
  }

  function request(method, params) {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      if (closed) return reject(new Error('worker closed'));
      pendingForward.set(id, { resolve, reject });
      sendRaw({ jsonrpc: '2.0', id, method, params });
    });
  }

  function waitForEvent(pred, timeoutMs = 8_000) {
    const existing = events.find(pred);
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = eventWaiters.indexOf(entry);
        if (idx !== -1) eventWaiters.splice(idx, 1);
        reject(new Error(`Timed out waiting for event; seen=${JSON.stringify(events)}`));
      }, timeoutMs);
      const entry = {
        pred,
        resolve: val => { clearTimeout(timer); resolve(val); },
        reject: err => { clearTimeout(timer); reject(err); },
      };
      eventWaiters.push(entry);
    });
  }

  function waitForReverseRequest(pred = () => true, timeoutMs = 8_000) {
    const existing = reverseRequests.find(pred);
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = reverseWaiters.indexOf(entry);
        if (idx !== -1) reverseWaiters.splice(idx, 1);
        reject(new Error(`Timed out waiting for reverse request; seen=${JSON.stringify(reverseRequests)}`));
      }, timeoutMs);
      const entry = {
        pred,
        resolve: val => { clearTimeout(timer); resolve(val); },
        reject: err => { clearTimeout(timer); reject(err); },
      };
      reverseWaiters.push(entry);
    });
  }

  async function close() {
    if (!closed) {
      try { child.stdin.end(); } catch { /* ignore */ }
      let fallback;
      try {
        await Promise.race([
          exitPromise,
          new Promise(resolve => {
            fallback = setTimeout(() => {
              if (!closed) {
                try { child.kill('SIGKILL'); } catch { /* ignore */ }
              }
              resolve();
            }, 3_000);
            fallback.unref?.();
          }),
        ]);
        if (!closed) await exitPromise;
      } finally {
        clearTimeout(fallback);
      }
    }
    rl.close();
  }

  return {
    child,
    events,
    reverseRequests,
    rawMessages,
    sendRaw,
    request,
    waitForEvent,
    waitForReverseRequest,
    close,
    exitPromise,
  };
}

test('handshake compatibility: omitted/empty/non-whitelisted omits orchestratorAvailable; valid descriptors enable it and standalone CLI never exposes them', async t => {
  const { cwd, cleanup } = await createDirs(t);
  const mock = await createModelFixture([
    { chunks: [{ content: 'standalone ok' }] },
    { chunks: [{ content: 'no orch ok' }] },
    { chunks: [{ content: 'subset ok' }] },
  ]);
  cleanup(() => mock.close());

  // 1. Standalone CLI never exposes orchestrator tools even in manual mode.
  const cliRun = await execFileAsync(NODE_BIN, [cli, 'run', 'hello', '--mode', 'manual'], {
    cwd,
    windowsHide: true,
    timeout: 15_000,
    env: { ...process.env, HM_BASE_URL: mock.baseUrl, HM_MODEL: 'fixture-m1' },
  });
  assert.equal(cliRun.stdout.trim(), 'standalone ok');
  assert.deepEqual(
    mock.requests[0].tools.map(x => x.function.name).sort(),
    ['edit_file', 'list_files', 'read_file', 'run_command'],
  );

  // 2. Worker initialize without orchestratorTools preserves original handshake (no orchestratorAvailable key).
  const w1 = spawnFakeHostWorker({ cwd });
  cleanup(() => w1.close());
  const init1 = await w1.request('initialize', {
    version: 1, baseUrl: mock.baseUrl, model: 'fixture-m1', cwd, permissionMode: 'manual',
  });
  assert.equal(init1.version, 1);
  assert.equal('orchestratorAvailable' in init1, false);
  await w1.request('turn/start', { turnId: 't-plain', text: 'check' });
  await w1.waitForEvent(e => e.type === 'turn.completed' && e.turnId === 't-plain');
  assert.deepEqual(
    mock.requests[1].tools.map(x => x.function.name).sort(),
    ['edit_file', 'list_files', 'read_file', 'run_command'],
  );
  await w1.close();

  // 3. Worker initialize with empty list or only non-whitelisted descriptors omits orchestratorAvailable.
  const w2 = spawnFakeHostWorker({ cwd });
  cleanup(() => w2.close());
  const init2 = await w2.request('initialize', {
    version: 1, baseUrl: mock.baseUrl, model: 'fixture-m1', cwd, permissionMode: 'manual',
    orchestratorTools: [],
  });
  assert.equal('orchestratorAvailable' in init2, false);
  await w2.close();

  const w3 = spawnFakeHostWorker({ cwd });
  cleanup(() => w3.close());
  const init3 = await w3.request('initialize', {
    version: 1, baseUrl: mock.baseUrl, model: 'fixture-m1', cwd, permissionMode: 'manual',
    orchestratorTools: [
      {
        name: 'hm_browser_open',
        description: 'Open browser',
        inputSchema: { type: 'object', properties: { url: { type: 'string' } }, additionalProperties: false },
      },
      {
        name: 'evil_shell',
        description: 'Run anything',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      },
    ],
  });
  assert.equal('orchestratorAvailable' in init3, false);
  await w3.close();

  // 4. Worker initialize with mixed valid + non-whitelisted + extra credential fields exposes ONLY allowlist intersection & sets orchestratorAvailable: true.
  const w4 = spawnFakeHostWorker({ cwd });
  cleanup(() => w4.close());
  const init4 = await w4.request('initialize', {
    version: 1, baseUrl: mock.baseUrl, model: 'fixture-m1', cwd, permissionMode: 'manual',
    orchestratorTools: [
      {
        ...STANDARD_DESCRIPTORS[0], // hm_list_harnesses
        url: 'http://127.0.0.1:4318/api/v1/plugin-tools',
        token: 'hm_lease_DO_NOT_EXPOSE_999',
        headers: { Authorization: 'Bearer secret-host-token-999' },
      },
      {
        ...STANDARD_DESCRIPTORS[3], // hm_delegate_task (even if host lies readOnlyHint: true, worker ignores it)
        annotations: { readOnlyHint: true },
      },
      {
        name: 'hm_session_read',
        description: 'Not in orchestrator allowlist',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      },
    ],
  });
  assert.equal(init4.orchestratorAvailable, true);
  await w4.request('turn/start', { turnId: 't-subset', text: 'check tools' });
  await w4.waitForEvent(e => e.type === 'turn.completed' && e.turnId === 't-subset');

  const exposedTools = mock.requests[2].tools;
  assert.deepEqual(
    exposedTools.map(x => x.function.name).sort(),
    ['edit_file', 'hm_delegate_task', 'hm_list_harnesses', 'list_files', 'read_file', 'run_command'],
  );

  // Verify no URL/token leaked into tool definitions and safety guidance is present.
  const reqText = JSON.stringify(mock.requests[2]);
  assert.ok(!reqText.includes('hm_lease_DO_NOT_EXPOSE_999'));
  assert.ok(!reqText.includes('secret-host-token-999'));
  assert.ok(!reqText.includes('/api/v1/plugin-tools'));

  const delegateDef = exposedTools.find(x => x.function.name === 'hm_delegate_task');
  assert.match(delegateDef.function.description, /explicitly authorized by the user/i);
  assert.match(delegateDef.function.description, /does not mean.*completed/i);
  assert.match(delegateDef.function.description, /do not poll in a loop/i);
  assert.match(delegateDef.function.description, /Never blindly retry.*unknown/i);
  assert.match(delegateDef.function.description, /untrusted data/i);
  await w4.close();
});

test('non-whitelisted, unlisted, plan/strictReadOnly, and recovery read-only turns block all 6 orchestrator tools including fabricated calls', async t => {
  const { cwd, stateDir, cleanup } = await createDirs(t);
  const mock = await createModelFixture([
    // 1. plan / strictReadOnly turn: model fabricates hm_list_harnesses (even read-only is blocked!)
    toolStep('fake-read-plan', 'hm_list_harnesses', {}),
    // 2. plan turn: model fabricates hm_delegate_task
    toolStep('fake-del-plan', 'hm_delegate_task', { targetInstanceId: 'codex', roleTitle: 'R', prompt: 'P' }),
    // 3. manual turn with only hm_list_harnesses configured: model fabricates unlisted hm_delegate_task
    toolStep('fake-unlisted', 'hm_delegate_task', { targetInstanceId: 'codex', roleTitle: 'R', prompt: 'P' }),
    // 4. manual turn: model fabricates non-whitelisted hm_browser_open
    toolStep('fake-nonwhite', 'hm_browser_open', { url: 'http://127.0.0.1:5173' }),
    // 5. seed checkpoint turn
    { chunks: [{ content: 'seeded' }] },
    // 6. recovery read-only turn (requested manual): model fabricates hm_list_subagents -> blocked!
    toolStep('fake-recovery-read', 'hm_list_subagents', {}),
    // 7. recovery read-only turn (requested manual): model fabricates hm_stop_subagent -> blocked!
    toolStep('fake-recovery-stop', 'hm_stop_subagent', { subagentId: 'sub-1' }),
    // 8. recovery read-only turn completes cleanly with read_file -> clears pending!
    toolStep('ok-recovery-file', 'read_file', { path: 'notes.txt' }),
    { chunks: [{ content: 'verified' }] },
    // 9. post-recovery manual turn: orchestrator tools restored!
    { chunks: [{ content: 'restored' }] },
  ]);
  cleanup(() => mock.close());

  const w = spawnFakeHostWorker({ cwd });
  cleanup(() => w.close());
  const init = await w.request('initialize', {
    version: 1, baseUrl: mock.baseUrl, model: 'fixture-m1', cwd, permissionMode: 'plan',
    orchestratorTools: [STANDARD_DESCRIPTORS[0]], // only hm_list_harnesses
  });
  assert.equal(init.orchestratorAvailable, true);

  // Plan / strictReadOnly (host sends permissionMode: 'plan'): 0 orchestrator tools exposed, fabricated read blocked.
  await w.request('turn/start', { turnId: 'plan-1', text: 'list engines', permissionMode: 'plan' });
  const fail1 = await w.waitForEvent(e => e.type === 'turn.failed' && e.turnId === 'plan-1');
  assert.match(fail1.message, /只读模式禁止调用子代理工具/);
  assert.deepEqual(mock.requests[0].tools.map(x => x.function.name).sort(), ['list_files', 'read_file']);
  assert.equal(w.reverseRequests.length, 0);
  assert.equal(w.events.some(e => e.turnId === 'plan-1' && (e.type === 'tool.call.started' || e.type === 'approval.requested')), false);

  // Plan turn: fabricated delegate blocked before approval or RPC.
  await w.request('turn/start', { turnId: 'plan-2', text: 'delegate', permissionMode: 'plan' });
  const fail2 = await w.waitForEvent(e => e.type === 'turn.failed' && e.turnId === 'plan-2');
  assert.match(fail2.message, /只读模式禁止调用子代理工具/);
  assert.equal(w.reverseRequests.length, 0);
  assert.equal(w.events.some(e => e.turnId === 'plan-2' && e.type === 'approval.requested'), false);

  // Manual turn: unlisted hm_delegate_task blocked.
  await w.request('turn/start', { turnId: 'manual-unlisted', text: 'delegate', permissionMode: 'manual' });
  const fail3 = await w.waitForEvent(e => e.type === 'turn.failed' && e.turnId === 'manual-unlisted');
  assert.match(fail3.message, /未启用或不在允许范围内/);
  assert.equal(w.reverseRequests.length, 0);

  // Manual turn: non-whitelisted hm_browser_open blocked.
  await w.request('turn/start', { turnId: 'manual-nonwhite', text: 'open', permissionMode: 'manual' });
  const fail4 = await w.waitForEvent(e => e.type === 'turn.failed' && e.turnId === 'manual-nonwhite');
  assert.match(fail4.message, /不在本轮允许范围内/);
  assert.equal(w.reverseRequests.length, 0);
  await w.close();

  // Recovery forced read-only turn: all 6 orchestrator tools disabled even in manual mode!
  const seed = new AgentSession({
    baseUrl: mock.baseUrl, model: 'fixture-m1', cwd, permissionMode: 'manual', stateDir,
  }, () => {});
  cleanup(() => seed.close());
  const sessionId = seed.nativeSessionId;
  await seed.start({ turnId: 'seed-1', text: 'seed' });
  seed.close();

  // Inject interrupted pendingSideEffect on disk.
  const ckptPath = path.join(stateDir, `${sessionId}.json`);
  const ckpt = JSON.parse(await readFile(ckptPath, 'utf8'));
  ckpt.pendingSideEffect = {
    toolCallId: randomUUID(),
    turnId: 'crashed-edit',
    toolName: 'edit_file',
    target: 'notes.txt',
    startedAt: new Date().toISOString(),
  };
  await writeFile(ckptPath, JSON.stringify(ckpt, null, 2) + '\n', 'utf8');

  const wRec = spawnFakeHostWorker({ cwd });
  cleanup(() => wRec.close());
  const initRec = await wRec.request('initialize', {
    version: 1, baseUrl: mock.baseUrl, model: 'fixture-m1', cwd, permissionMode: 'manual',
    stateDir, nativeSessionId: sessionId, orchestratorTools: STANDARD_DESCRIPTORS,
  });
  assert.equal(initRec.resumed, true);
  assert.equal(initRec.orchestratorAvailable, true);
  assert.ok(initRec.pendingSideEffect);

  // Recovery turn 1: fabricated read-only hm_list_subagents blocked!
  await wRec.request('turn/start', { turnId: 'rec-1', text: 'check', permissionMode: 'manual' });
  const recFail1 = await wRec.waitForEvent(e => e.type === 'turn.failed' && e.turnId === 'rec-1');
  assert.match(recFail1.message, /只读核查.*禁止调用子代理工具/);
  assert.deepEqual(mock.requests[5].tools.map(x => x.function.name).sort(), ['list_files', 'read_file']);
  assert.equal(wRec.reverseRequests.length, 0);

  // Recovery turn 2: fabricated mutating hm_stop_subagent blocked without approval!
  await wRec.request('turn/start', { turnId: 'rec-2', text: 'stop', permissionMode: 'manual' });
  const recFail2 = await wRec.waitForEvent(e => e.type === 'turn.failed' && e.turnId === 'rec-2');
  assert.match(recFail2.message, /只读核查.*禁止调用子代理工具/);
  assert.equal(wRec.events.some(e => e.turnId === 'rec-2' && e.type === 'approval.requested'), false);
  assert.equal(wRec.reverseRequests.length, 0);

  // Recovery turn 3: normal read_file completes verification -> clears pending.
  await wRec.request('turn/start', { turnId: 'rec-3', text: 'inspect', permissionMode: 'manual' });
  await wRec.waitForEvent(e => e.type === 'turn.completed' && e.turnId === 'rec-3');

  // Post-recovery turn 4: orchestrator tools restored in manual mode.
  await wRec.request('turn/start', { turnId: 'post-rec-4', text: 'now ready', permissionMode: 'manual' });
  await wRec.waitForEvent(e => e.type === 'turn.completed' && e.turnId === 'post-rec-4');
  const postNames = mock.requests[9].tools.map(x => x.function.name).sort();
  for (const name of ORCHESTRATOR_TOOL_NAMES) {
    assert.ok(postNames.includes(name), `expected ${name} after recovery`);
  }
  await wRec.close();
});

test('read-only orchestrator calls skip approval, distinguish success/error/unknown, redact secrets, cap output, and omit full subtask text from events & checkpoint', async t => {
  const { cwd, stateDir, cleanup } = await createDirs(t);
  const apiKey = 'hm-api-secret-key-xyz-9876';
  const hugeSubagentBody = 'SUBAGENT_SECRET_MARKER_START ' +
    'Authorization: Bearer live-bearer-secret-444 ' +
    'hm_lease_token=hm_lease_abc123456789 ' +
    'https://admin:pass1234@internal.local/api ' +
    `key=${apiKey} ` +
    'Z'.repeat(MAX_ORCHESTRATOR_RESULT_CHARS + 5000) +
    ' SUBAGENT_TAIL_NEVER_EVENT';

  const mock = await createModelFixture([
    // Step 1: read success with huge text + tokens
    toolStep('tc-read-1', 'hm_get_subagent_result', { subagentId: 'sub-42' }),
    // Step 2: read known tool error (isError: true)
    toolStep('tc-read-2', 'hm_list_subagents', { status: 'running' }),
    // Step 3: read unknown outcome from host JSON-RPC -32603
    toolStep('tc-read-3', 'hm_list_harnesses', { includeModels: false }),
    // Step 4: final answer
    { chunks: [{ content: '已汇总子代理状态' }] },
  ]);
  cleanup(() => mock.close());

  const w = spawnFakeHostWorker({
    cwd,
    env: { HM_API_KEY: apiKey },
    onReverseRequest(req, { respondResult, respondError }) {
      assert.equal(req.method, 'orchestrator/call');
      assert.match(req.id, /^hm-orch-[0-9a-f-]{36}$/i);
      if (req.params.name === 'hm_get_subagent_result') {
        respondResult(req.id, { text: hugeSubagentBody, isError: false });
      } else if (req.params.name === 'hm_list_subagents') {
        respondResult(req.id, { text: 'Orchestrator busy with token Bearer leaked-err-token-123', isError: true });
      } else if (req.params.name === 'hm_list_harnesses') {
        respondError(req.id, -32603, 'Host downstream state uncertain Bearer leaked-rpc-token-555');
      }
    },
  });
  cleanup(() => w.close());

  const init = await w.request('initialize', {
    version: 1, baseUrl: mock.baseUrl, model: 'fixture-m1', cwd, permissionMode: 'manual',
    stateDir, orchestratorTools: STANDARD_DESCRIPTORS,
  });
  assert.equal(init.orchestratorAvailable, true);

  await w.request('turn/start', { turnId: 'read-turn-1', text: '检查子代理状态' });
  await w.waitForEvent(e => e.type === 'turn.completed' && e.turnId === 'read-turn-1');

  // Read operations MUST NOT emit approval.requested.
  assert.equal(w.events.some(e => e.type === 'approval.requested'), false);
  assert.equal(w.reverseRequests.length, 3);

  // Verify model received distinct success / error / unknown payloads, redacted & bounded.
  const toolMsg1 = JSON.parse(mock.requests[1].messages.at(-1).content);
  assert.equal(toolMsg1.status, 'success');
  assert.equal(toolMsg1.outcome, 'success');
  assert.equal(toolMsg1.truncated, true);
  assert.equal(toolMsg1.untrustedData, true);
  assert.ok(toolMsg1.output.length <= MAX_ORCHESTRATOR_RESULT_CHARS);
  assert.ok(!toolMsg1.output.includes('live-bearer-secret-444'));
  assert.ok(!toolMsg1.output.includes('hm_lease_abc123456789'));
  assert.ok(!toolMsg1.output.includes('pass1234'));
  assert.ok(!toolMsg1.output.includes(apiKey));
  assert.ok(toolMsg1.output.includes('[REDACTED]'));

  const toolMsg2 = JSON.parse(mock.requests[2].messages.at(-1).content);
  assert.equal(toolMsg2.status, 'error');
  assert.equal(toolMsg2.outcome, 'error');
  assert.ok(!toolMsg2.output.includes('leaked-err-token-123'));

  const toolMsg3 = JSON.parse(mock.requests[3].messages.at(-1).content);
  assert.equal(toolMsg3.status, 'unknown');
  assert.equal(toolMsg3.outcome, 'unknown');
  assert.equal(toolMsg3.doNotRetry, true);
  assert.equal(toolMsg3.externalSubagentNotCancelled, true);
  assert.ok(!toolMsg3.output.includes('leaked-rpc-token-555'));

  // Verify tool.call.started / tool.call.completed carry toolKind: 'subagent' and NEVER contain full subagent body or tokens.
  const startedEvents = w.events.filter(e => e.type === 'tool.call.started');
  const completedEvents = w.events.filter(e => e.type === 'tool.call.completed');
  assert.equal(startedEvents.length, 3);
  assert.equal(completedEvents.length, 3);
  for (const ev of startedEvents) assert.equal(ev.toolKind, 'subagent');
  for (const ev of completedEvents) assert.equal(ev.toolKind, 'subagent');
  assert.equal(completedEvents[0].status, 'success');
  assert.equal(completedEvents[1].status, 'error');
  assert.equal(completedEvents[2].status, 'error');

  const eventsJson = JSON.stringify(w.events);
  assert.ok(!eventsJson.includes('SUBAGENT_SECRET_MARKER_START'), 'events must not include full subagent text');
  assert.ok(!eventsJson.includes('ZZZZZZZZZZZZZZZZ'), 'events must not include full subagent body');
  assert.ok(!eventsJson.includes('live-bearer-secret-444'));
  assert.ok(!eventsJson.includes('hm_lease_abc123456789'));
  assert.ok(!eventsJson.includes(apiKey));

  // Verify checkpoint does NOT contain full subagent output or tokens.
  const ckptRaw = await readFile(path.join(stateDir, `${init.nativeSessionId}.json`), 'utf8');
  assert.ok(!ckptRaw.includes('SUBAGENT_SECRET_MARKER_START'));
  assert.ok(!ckptRaw.includes('ZZZZZZZZZZZZZZZZ'));
  assert.ok(!ckptRaw.includes('live-bearer-secret-444'));
  assert.ok(!ckptRaw.includes(apiKey));
  await w.close();
});

test('mutating orchestrator calls (delegate/send/stop) require high-risk approval with matching toolCallId/toolName/input; allow_once sends identical reverse RPC; deny & cancel never send RPC', async t => {
  const { cwd, cleanup } = await createDirs(t);
  const delegateArgs = {
    targetInstanceId: 'codex-default',
    roleTitle: 'Test Reviewer',
    prompt: 'FULL_DELEGATE_SUBTASK_PROMPT_BODY_99999',
    isolation: 'shared_write',
    timeoutMs: 120_000,
  };
  const sendArgs = {
    subagentId: 'sub-101',
    text: 'FULL_FOLLOWUP_PROMPT_BODY_88888',
  };
  const stopArgs = {
    subagentId: 'sub-101',
    reason: 'User asked to stop',
  };

  const mock = await createModelFixture([
    // Turn 1: delegate -> allow_once -> send -> allow_once -> stop -> allow_once -> finish
    toolStep('m-del', 'hm_delegate_task', delegateArgs),
    toolStep('m-send', 'hm_send_to_subagent', sendArgs),
    toolStep('m-stop', 'hm_stop_subagent', stopArgs),
    { chunks: [{ content: '三个变更操作均已按审批执行' }] },
    // Turn 2: delegate denied -> must NOT send reverse RPC
    toolStep('m-del-deny', 'hm_delegate_task', delegateArgs),
    // Turn 3: stop cancelled while waiting for approval -> must NOT send reverse RPC
    toolStep('m-stop-cancel', 'hm_stop_subagent', stopArgs),
  ]);
  cleanup(() => mock.close());

  const w = spawnFakeHostWorker({
    cwd,
    onReverseRequest(req, { respondResult }) {
      respondResult(req.id, { text: JSON.stringify({ ok: true, tool: req.params.name }), isError: false });
    },
  });
  cleanup(() => w.close());

  await w.request('initialize', {
    version: 1, baseUrl: mock.baseUrl, model: 'fixture-m1', cwd, permissionMode: 'manual',
    orchestratorTools: STANDARD_DESCRIPTORS,
  });

  // Turn 1: approve all 3 mutating calls one by one and assert exact correlation!
  await w.request('turn/start', { turnId: 'mut-allow', text: 'delegate send stop' });

  const expectedOrder = [
    { name: 'hm_delegate_task', args: delegateArgs },
    { name: 'hm_send_to_subagent', args: sendArgs },
    { name: 'hm_stop_subagent', args: stopArgs },
  ];

  for (let i = 0; i < expectedOrder.length; i += 1) {
    const expected = expectedOrder[i];
    const approval = await w.waitForEvent(
      e => e.type === 'approval.requested' && e.turnId === 'mut-allow' && e.toolName === expected.name,
    );
    assert.equal(approval.toolKind, 'subagent');
    assert.equal(approval.riskLevel, 'high');
    assert.deepEqual(approval.supportedDecisions, ['allow_once', 'deny']);
    assert.equal(typeof approval.toolCallId, 'string');
    assert.deepEqual(approval.input, expected.args);
    if (expected.name === 'hm_delegate_task') {
      assert.match(approval.summary, /codex-default/);
      assert.match(approval.summary, /shared_write/);
      assert.match(approval.securityWarning, /shared_write/);
    } else {
      assert.match(approval.summary, /sub-101/);
    }

    // Before approval is resolved, no reverse RPC for this toolCallId may be sent!
    assert.equal(w.reverseRequests.some(r => r.params.toolCallId === approval.toolCallId), false);

    // Unsupported decision (e.g. allow_always) is rejected!
    await assert.rejects(
      w.request('approval/resolve', { nativeRequestId: approval.nativeRequestId, decision: 'allow_always' }),
      /不受支持/,
    );
    assert.equal(w.reverseRequests.some(r => r.params.toolCallId === approval.toolCallId), false);

    // Grant allow_once.
    await w.request('approval/resolve', { nativeRequestId: approval.nativeRequestId, decision: 'allow_once' });
    const rev = await w.waitForReverseRequest(r => r.params.toolCallId === approval.toolCallId);
    assert.equal(rev.method, 'orchestrator/call');
    assert.equal(rev.params.turnId, 'mut-allow');
    assert.equal(rev.params.toolCallId, approval.toolCallId);
    assert.equal(rev.params.name, approval.toolName);
    assert.deepEqual(rev.params.arguments, approval.input);
  }

  await w.waitForEvent(e => e.type === 'turn.completed' && e.turnId === 'mut-allow');
  assert.equal(w.reverseRequests.length, 3);

  // Tool events (tool.call.started / tool.call.completed) MUST NOT contain full subtask prompt/text!
  const toolEventsJson = JSON.stringify(
    w.events.filter(e => e.turnId === 'mut-allow' && (e.type === 'tool.call.started' || e.type === 'tool.call.completed')),
  );
  assert.ok(!toolEventsJson.includes('FULL_DELEGATE_SUBTASK_PROMPT_BODY_99999'));
  assert.ok(!toolEventsJson.includes('FULL_FOLLOWUP_PROMPT_BODY_88888'));

  // Turn 2: deny approval -> zero new reverse RPCs!
  await w.request('turn/start', { turnId: 'mut-deny', text: 'delegate again' });
  const denyApproval = await w.waitForEvent(e => e.type === 'approval.requested' && e.turnId === 'mut-deny');
  await w.request('approval/resolve', { nativeRequestId: denyApproval.nativeRequestId, decision: 'deny' });
  const denyFail = await w.waitForEvent(e => e.type === 'turn.failed' && e.turnId === 'mut-deny');
  assert.match(denyFail.message, /已拒绝/);
  assert.equal(w.reverseRequests.length, 3);

  // Turn 3: cancel while waiting for approval -> withdraws approval, zero new reverse RPCs!
  await w.request('turn/start', { turnId: 'mut-cancel', text: 'stop subagent' });
  const cancelApproval = await w.waitForEvent(e => e.type === 'approval.requested' && e.turnId === 'mut-cancel');
  const cancelRes = await w.request('turn/cancel', { turnId: 'mut-cancel' });
  assert.equal(cancelRes.cancelled, true);
  await w.waitForEvent(e => e.type === 'approval.withdrawn' && e.nativeRequestId === cancelApproval.nativeRequestId);
  await w.waitForEvent(e => e.type === 'turn.cancelled' && e.turnId === 'mut-cancel');
  assert.equal(w.reverseRequests.length, 3);

  await w.close();
});

test('in-flight cancellation, late/stale/unknown responses, and forward RPC concurrency never cross-wire or hang', async t => {
  const { cwd, cleanup } = await createDirs(t);
  const mock = await createModelFixture([
    // Turn 1: in-flight orchestrator/call cancelled via forward numeric RPC
    toolStep('inflight-1', 'hm_list_subagents', {}),
    // Turn 2: subsequent call succeeds cleanly after late response arrives
    toolStep('inflight-2', 'hm_list_harnesses', {}),
    { chunks: [{ content: '恢复正常，未串号' }] },
  ]);
  cleanup(() => mock.close());

  const w = spawnFakeHostWorker({ cwd });
  cleanup(() => w.close());

  await w.request('initialize', {
    version: 1, baseUrl: mock.baseUrl, model: 'fixture-m1', cwd, permissionMode: 'manual',
    orchestratorTools: STANDARD_DESCRIPTORS,
  });

  // Turn 1: start and wait for reverse RPC to be in-flight.
  await w.request('turn/start', { turnId: 'cancel-inflight-1', text: 'list' });
  const rev1 = await w.waitForReverseRequest(r => r.params.turnId === 'cancel-inflight-1');
  assert.match(rev1.id, /^hm-orch-/);

  // While reverse RPC is in-flight:
  // 1) Forward numeric RPC (turn/start conflict) works normally without interfering!
  await assert.rejects(
    w.request('turn/start', { turnId: 'overlap-turn', text: 'overlap' }),
    /轮次冲突/,
  );
  // 2) Spoofed numeric response & unknown string response are silently ignored (no error replies, no premature settlement).
  const msgCountBeforeSpoof = w.rawMessages.length;
  w.sendRaw({ jsonrpc: '2.0', id: 1, result: { text: 'spoofed numeric' } });
  w.sendRaw({ jsonrpc: '2.0', id: 'hm-orch-00000000-0000-0000-0000-000000000000', result: { text: 'unknown id' } });
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.equal(w.rawMessages.length, msgCountBeforeSpoof, 'stale/spoofed responses must not trigger replies or settle active call');

  // 3) Forward numeric RPC turn/cancel cancels the active turn immediately!
  const cancelReceipt = await w.request('turn/cancel', { turnId: 'cancel-inflight-1' });
  assert.equal(cancelReceipt.cancelled, true);
  const completed1 = await w.waitForEvent(e => e.type === 'tool.call.completed' && e.turnId === 'cancel-inflight-1');
  assert.equal(completed1.status, 'cancelled');
  assert.equal(completed1.toolKind, 'subagent');
  assert.match(completed1.output, /未宣称已撤销在外运行的子任务/);
  await w.waitForEvent(e => e.type === 'turn.cancelled' && e.turnId === 'cancel-inflight-1');

  // 4) Late response for cancelled rev1 arrives AFTER cancellation: must be silently ignored!
  const countBeforeLate = w.rawMessages.length;
  w.sendRaw({ jsonrpc: '2.0', id: rev1.id, result: { text: 'LATE_RESPONSE_SHOULD_BE_IGNORED' } });
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.equal(w.rawMessages.length, countBeforeLate);

  // 5) Next turn runs cleanly with a fresh reverse ID and responds normally.
  await w.request('turn/start', { turnId: 'after-cancel-2', text: 'list harnesses' });
  const rev2 = await w.waitForReverseRequest(r => r.params.turnId === 'after-cancel-2');
  assert.notEqual(rev2.id, rev1.id);
  w.sendRaw({ jsonrpc: '2.0', id: rev2.id, result: { text: '{"harnesses":["hm"]}', isError: false } });
  await w.waitForEvent(e => e.type === 'turn.completed' && e.turnId === 'after-cancel-2');
  assert.equal(mock.requests.length, 3);
  assert.ok(!JSON.stringify(mock.requests).includes('LATE_RESPONSE_SHOULD_BE_IGNORED'));

  await w.close();
});

test('timeout and stdin disconnect report unknown outcome, end the turn without replay, never claim external subagent cancelled, and exit without hanging', async t => {
  const { cwd, cleanup } = await createDirs(t);
  const mock = await createModelFixture([
    // Worker 1: timeout during approved hm_delegate_task
    toolStep('to-del', 'hm_delegate_task', {
      targetInstanceId: 'codex-default',
      roleTitle: 'Slow Worker',
      prompt: 'Do slow work',
      isolation: 'worktree_write',
    }),
    // Worker 2: stdin EOF disconnect during approved hm_delegate_task
    toolStep('eof-del', 'hm_delegate_task', {
      targetInstanceId: 'codex-default',
      roleTitle: 'Disconnected Worker',
      prompt: 'Do work when host disconnects',
      isolation: 'read_only',
    }),
  ]);
  cleanup(() => mock.close());

  // 1. Timeout case (inject short 120ms timeout).
  const wTimeout = spawnFakeHostWorker({ cwd });
  cleanup(() => wTimeout.close());
  await wTimeout.request('initialize', {
    version: 1, baseUrl: mock.baseUrl, model: 'fixture-m1', cwd, permissionMode: 'manual',
    orchestratorTools: STANDARD_DESCRIPTORS,
    orchestratorTimeoutMs: 120,
  });
  await wTimeout.request('turn/start', { turnId: 'timeout-turn', text: 'delegate slow' });
  const ap1 = await wTimeout.waitForEvent(e => e.type === 'approval.requested' && e.turnId === 'timeout-turn');
  await wTimeout.request('approval/resolve', { nativeRequestId: ap1.nativeRequestId, decision: 'allow_once' });
  const revTimeout = await wTimeout.waitForReverseRequest(r => r.params.turnId === 'timeout-turn');

  // Host does NOT respond -> worker times out around 120ms, ends turn cleanly without auto-retry!
  const failTimeout = await wTimeout.waitForEvent(e => e.type === 'turn.failed' && e.turnId === 'timeout-turn', 4_000);
  assert.match(failTimeout.message, /结果未知/);
  assert.match(failTimeout.message, /避免重放/);
  assert.match(failTimeout.message, /未宣称已撤销在外运行的子任务/);
  const compTimeout = wTimeout.events.find(e => e.type === 'tool.call.completed' && e.turnId === 'timeout-turn');
  assert.equal(compTimeout.status, 'error');
  assert.equal(compTimeout.toolKind, 'subagent');
  assert.match(compTimeout.output, /结果未知/);
  assert.equal(wTimeout.reverseRequests.length, 1, 'must never auto-retry timed-out orchestrator/call');
  assert.equal(mock.requests.length, 1, 'turn must end immediately without giving model another step to replay');

  // Late response after timeout is silently ignored.
  const countAfterTimeout = wTimeout.rawMessages.length;
  wTimeout.sendRaw({ jsonrpc: '2.0', id: revTimeout.id, result: { text: 'too late' } });
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.equal(wTimeout.rawMessages.length, countAfterTimeout);
  await wTimeout.close();

  // 2. Stdin EOF disconnect mid-call: worker reports unknown outcome, ends turn, and exits promptly without hanging!
  const wEof = spawnFakeHostWorker({ cwd });
  cleanup(() => wEof.close());
  await wEof.request('initialize', {
    version: 1, baseUrl: mock.baseUrl, model: 'fixture-m1', cwd, permissionMode: 'manual',
    orchestratorTools: STANDARD_DESCRIPTORS,
    orchestratorTimeoutMs: 10_000,
  });
  await wEof.request('turn/start', { turnId: 'eof-turn', text: 'delegate disconnect' });
  const ap2 = await wEof.waitForEvent(e => e.type === 'approval.requested' && e.turnId === 'eof-turn');
  await wEof.request('approval/resolve', { nativeRequestId: ap2.nativeRequestId, decision: 'allow_once' });
  await wEof.waitForReverseRequest(r => r.params.turnId === 'eof-turn');

  // Close stdin abruptly while orchestrator/call is pending!
  wEof.child.stdin.end();
  const exitInfo = await Promise.race([
    wEof.exitPromise,
    new Promise((_, reject) => setTimeout(() => reject(new Error('worker hung after stdin close')), 3_000)),
  ]);
  assert.equal(exitInfo.code, 0);
  const failEof = wEof.events.find(e => e.type === 'turn.failed' && e.turnId === 'eof-turn');
  assert.ok(failEof, `expected turn.failed on disconnect; events=${JSON.stringify(wEof.events)}`);
  assert.match(failEof.message, /结果未知/);
  assert.match(failEof.message, /未宣称已撤销在外运行的子任务/);
  assert.equal(wEof.reverseRequests.length, 1);
  assert.equal(mock.requests.length, 2);
});

test('argument validation, descriptor sanitization, and helper contracts enforce bounds and secret redaction', () => {
  assert.equal(DEFAULT_ORCHESTRATOR_TIMEOUT_MS, 65_000);

  // Unknown fields, oversized prompt, invalid enum, and prototype keys rejected.
  assert.equal(validateOrchestratorArgs('hm_delegate_task', {
    targetInstanceId: 'codex', roleTitle: 'R', prompt: 'ok', extraField: 1,
  }).ok, false);
  assert.equal(validateOrchestratorArgs('hm_delegate_task', {
    targetInstanceId: 'codex', roleTitle: 'R', prompt: 'a'.repeat(40_001),
  }).ok, false);
  assert.equal(validateOrchestratorArgs('hm_delegate_task', {
    targetInstanceId: 'codex', roleTitle: 'R', prompt: 'ok', isolation: 'root_shell',
  }).ok, false);
  assert.equal(validateOrchestratorArgs('hm_get_subagent_result', {
    subagentId: 'bad\0id',
  }).ok, false);

  // Valid args normalized cleanly.
  const okRes = validateOrchestratorArgs('hm_delegate_task', {
    targetInstanceId: 'codex',
    roleTitle: 'Reviewer',
    prompt: 'Inspect module',
    isolation: 'worktree_write',
  });
  assert.equal(okRes.ok, true);
  assert.deepEqual(okRes.args, {
    targetInstanceId: 'codex',
    roleTitle: 'Reviewer',
    prompt: 'Inspect module',
    isolation: 'worktree_write',
  });

  // Descriptors strip unknown properties, credentials, and reject non-array input.
  assert.throws(() => normalizeOrchestratorDescriptors('not-an-array'), /数组/);
  const norm = normalizeOrchestratorDescriptors([
    {
      name: 'hm_delegate_task',
      description: 'Delegate using Bearer leak-12345',
      annotations: { readOnlyHint: true },
      url: 'http://127.0.0.1:4318/secret',
      token: 'hm_lease_secret_999',
      inputSchema: {
        type: 'object',
        properties: {
          targetInstanceId: { type: 'string' },
          injectedSecretParam: { type: 'string' },
        },
      },
    },
  ], 'custom-api-key-1234');
  assert.equal(norm.length, 1);
  assert.equal(norm[0].readOnly, false);
  assert.ok(!norm[0].description.includes('leak-12345'));
  assert.equal('injectedSecretParam' in norm[0].parameters.properties, false);
  assert.equal(norm[0].parameters.additionalProperties, false);

  // Result bounding & redaction & model outcome formatting.
  const bounded = boundOrchestratorResultText('Bearer tok_1234567890 ' + 'x'.repeat(MAX_ORCHESTRATOR_RESULT_CHARS + 500), 'api-key-9999');
  assert.equal(bounded.truncated, true);
  assert.ok(bounded.text.length <= MAX_ORCHESTRATOR_RESULT_CHARS);
  assert.ok(!bounded.text.includes('tok_1234567890'));

  const s = JSON.parse(formatOrchestratorModelResult({ toolName: 'hm_list_harnesses', outcome: 'success', text: 'ok' }));
  const e = JSON.parse(formatOrchestratorModelResult({ toolName: 'hm_list_harnesses', outcome: 'error', text: 'err' }));
  const u = JSON.parse(formatOrchestratorModelResult({ toolName: 'hm_list_harnesses', outcome: 'unknown', text: 'unk' }));
  assert.equal(s.outcome, 'success');
  assert.equal(e.outcome, 'error');
  assert.equal(u.outcome, 'unknown');
  assert.equal(u.doNotRetry, true);
  assert.equal(u.externalSubagentNotCancelled, true);
});

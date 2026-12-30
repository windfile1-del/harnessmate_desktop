import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createModelFixture, toolStep } from '../../../scripts/hm-cli-fixture.mjs';
import { sanitizePendingTarget } from '../src/checkpoint.mjs';
import { AgentSession, validateConfig } from '../src/session.mjs';

const cli = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
const execFileAsync = promisify(execFile);
const IS_WIN = process.platform === 'win32';
const NODE_BIN = process.execPath;

function safeTempBase() {
  if (IS_WIN) {
    for (const candidate of [process.env.HM_TEST_TMP, process.env.TEMP, process.env.TMP]) {
      if (candidate && /^[d-zD-Z]:[\\/]/.test(candidate)) return candidate;
    }
    return 'D:\\HarnessMate\\tmp\\hm-agent';
  }
  return process.env.TMPDIR || tmpdir();
}

function nodeCommand(jsCode) {
  const b64 = Buffer.from(jsCode, 'utf8').toString('base64');
  return `"${NODE_BIN.replace(/"/g, '\\"')}" -e "eval(Buffer.from('${b64}','base64').toString('utf8'))"`;
}

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    if (err && err.code === 'EPERM') return true;
    return false;
  }
}

async function waitForProcessExit(pid, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (isProcessAlive(pid)) {
    if (Date.now() >= deadline) {
      throw new Error(`Timed out waiting for process ${pid} to exit`);
    }
    await new Promise(resolve => setTimeout(resolve, 25));
  }
}

async function createDirs(t) {
  const base = safeTempBase();
  await mkdir(base, { recursive: true });
  const root = await mkdtemp(path.join(base, 'hm-ckpt-'));
  const cwd = path.join(root, 'workspace');
  const otherCwd = path.join(root, 'other-workspace');
  const stateDir = path.join(root, 'state');
  const cleanups = [];
  const cleanup = fn => {
    cleanups.push(fn);
    return fn;
  };
  t.after(async () => {
    let firstError = null;
    for (let i = cleanups.length - 1; i >= 0; i -= 1) {
      try {
        await cleanups[i]();
      } catch (err) {
        if (!firstError) firstError = err;
      }
    }
    try {
      await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    } catch (err) {
      if (!firstError) firstError = err;
    }
    if (firstError) throw firstError;
  });
  await mkdir(cwd, { recursive: true });
  await mkdir(otherCwd, { recursive: true });
  await writeFile(path.join(cwd, 'app.txt'), 'before\n', 'utf8');
  return { root, cwd, otherCwd, stateDir, cleanup };
}

function spawnWorker({ cwd, env = {} }) {
  const child = spawn(NODE_BIN, [cli, 'worker', '--stdio'], {
    cwd,
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, ...env },
  });
  child.stderr?.resume();
  const pending = new Map();
  const events = [];
  const waiters = [];
  let nextId = 1;
  let closed = false;

  const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
  rl.on('line', line => {
    if (!line.trim()) return;
    const msg = JSON.parse(line);
    if (msg.method === 'event') {
      events.push(msg.params);
      for (let i = waiters.length - 1; i >= 0; i -= 1) {
        if (waiters[i].pred(msg.params)) {
          const w = waiters.splice(i, 1)[0];
          w.resolve(msg.params);
        }
      }
      return;
    }
    const req = pending.get(msg.id);
    if (!req) return;
    pending.delete(msg.id);
    if (msg.error) req.reject(new Error(msg.error.message));
    else req.resolve(msg.result);
  });

  const exitPromise = new Promise(resolve => {
    child.once('exit', (code, signal) => {
      closed = true;
      for (const req of pending.values()) req.reject(new Error(`worker exited (${code ?? signal})`));
      pending.clear();
      for (const w of waiters.splice(0)) w.reject(new Error(`worker exited (${code ?? signal})`));
      resolve({ code, signal });
    });
  });

  function request(method, params) {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      if (closed) return reject(new Error('worker closed'));
      pending.set(id, { resolve, reject });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  }

  function waitForEvent(pred, timeoutMs = 8000) {
    const found = events.find(pred);
    if (found) return Promise.resolve(found);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = waiters.indexOf(entry);
        if (idx !== -1) waiters.splice(idx, 1);
        reject(new Error(`Timed out waiting for worker event; seen=${JSON.stringify(events)}`));
      }, timeoutMs);
      const entry = {
        pred,
        resolve: val => { clearTimeout(timer); resolve(val); },
        reject: err => { clearTimeout(timer); reject(err); },
      };
      waiters.push(entry);
    });
  }

  async function close() {
    if (!closed) {
      try { child.stdin.end(); } catch { /* ignore */ }
      let fallbackTimer;
      try {
        await Promise.race([
          exitPromise,
          new Promise(resolve => {
            fallbackTimer = setTimeout(() => {
              if (!closed) {
                try { child.kill('SIGKILL'); } catch { /* ignore */ }
              }
              resolve();
            }, 3000);
            fallbackTimer.unref?.();
          }),
        ]);
        if (!closed) await exitPromise;
      } finally {
        clearTimeout(fallbackTimer);
      }
    }
    rl.close();
  }

  async function killHard() {
    if (!closed) {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
      await exitPromise;
    }
    rl.close();
  }

  return { child, events, request, waitForEvent, close, killHard, exitPromise };
}

test('stateless default writes nothing; validates stateDir independence, UUID format, and path escape', async t => {
  const { root, cwd, stateDir, cleanup } = await createDirs(t);
  const mock = await createModelFixture([{ chunks: [{ content: 'ok' }] }]);
  cleanup(() => mock.close());

  // Stateless default: no stateDir creates no files.
  const stateless = new AgentSession({
    baseUrl: mock.baseUrl,
    model: 'm1',
    cwd,
    permissionMode: 'plan',
  }, () => {});
  cleanup(() => stateless.close());
  const term = await stateless.start({ turnId: 't1', text: 'hello' });
  assert.equal(term.type, 'turn.completed');
  assert.equal(stateless.resumed, false);
  await assert.rejects(() => readdir(stateDir));
  stateless.close();

  // Reject relative stateDir, stateDir inside cwd, stateDir equal to cwd, UNC/NUL, and symlink stateDir.
  for (const badStateDir of [
    '',
    '   ',
    'relative/state',
    './state',
    cwd,
    path.join(cwd, '.hm-state'),
    '\\\\server\\share\\state',
    path.join(root, 'bad\0dir'),
  ]) {
    assert.throws(() => validateConfig({
      baseUrl: mock.baseUrl, model: 'm1', cwd, stateDir: badStateDir,
    }), /stateDir/);
  }

  // Symlink stateDir pointing to an independent dir is still refused.
  const realTarget = path.join(root, 'real-state');
  const linkState = path.join(root, 'link-state');
  await mkdir(realTarget, { recursive: true });
  await symlink(realTarget, linkState, IS_WIN ? 'junction' : 'dir');
  assert.throws(() => validateConfig({
    baseUrl: mock.baseUrl, model: 'm1', cwd, stateDir: linkState,
  }), /符号链接/);

  // nativeSessionId requires stateDir and valid UUID (blocks path traversal).
  const validId = randomUUID();
  assert.throws(() => validateConfig({
    baseUrl: mock.baseUrl, model: 'm1', cwd, nativeSessionId: validId,
  }), /stateDir/);

  for (const badId of ['', 'not-a-uuid', '../escape', `${validId}/../x`, '..\\..\\win']) {
    assert.throws(() => validateConfig({
      baseUrl: mock.baseUrl, model: 'm1', cwd, stateDir, nativeSessionId: badId,
    }), /UUID/);
  }

  // Resuming non-existent UUID fails without creating stateDir.
  assert.throws(() => new AgentSession({
    baseUrl: mock.baseUrl, model: 'm1', cwd, stateDir, nativeSessionId: validId, permissionMode: 'plan',
  }, () => {}), /找不到/);

  // Corrupted checkpoint and symlinked checkpoint are rejected.
  await mkdir(stateDir, { recursive: true });
  const badJsonId = randomUUID();
  await writeFile(path.join(stateDir, `${badJsonId}.json`), '{broken-json', 'utf8');
  assert.throws(() => new AgentSession({
    baseUrl: mock.baseUrl, model: 'm1', cwd, stateDir, nativeSessionId: badJsonId, permissionMode: 'plan',
  }, () => {}), /损坏/);
});

test('cross-process CLI run and --resume persist history and cumulative usage and announce session ID', async t => {
  const { cwd, stateDir, cleanup } = await createDirs(t);
  const mock = await createModelFixture([
    { chunks: [{ content: '第一轮完成' }], usage: { prompt_tokens: 10, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 2 } } },
    { chunks: [{ content: '第二轮记住上文' }], usage: { prompt_tokens: 20, completion_tokens: 8, prompt_tokens_details: { cached_tokens: 6 } } },
  ]);
  cleanup(() => mock.close());

  const env = {
    ...process.env,
    HM_BASE_URL: mock.baseUrl,
    HM_MODEL: 'fixture-model',
    HM_API_KEY: 'top-secret-cli-key-999',
    HM_STATE_DIR: stateDir,
  };

  // Process 1: new session (text mode reports session ID on stderr, keeps stdout clean).
  const run1 = await execFileAsync(NODE_BIN, [cli, 'run', '请记住代号 alpha'], {
    cwd, env, windowsHide: true, timeout: 15_000,
  });
  assert.equal(run1.stdout.trim(), '第一轮完成');
  const match = run1.stderr.match(/会话 ID:\s*([0-9a-f-]{36})/i);
  assert.ok(match, `expected session ID in stderr, got: ${run1.stderr}`);
  const sessionId = match[1];

  // Process 2: resume with --resume and --json.
  const run2 = await execFileAsync(NODE_BIN, [cli, 'run', '上轮代号是什么', '--resume', sessionId, '--json'], {
    cwd, env, windowsHide: true, timeout: 15_000,
  });
  const events2 = run2.stdout.trim().split('\n').map(l => JSON.parse(l));
  assert.equal(events2[0].type, 'native_session_ready');
  assert.equal(events2[0].nativeSessionId, sessionId);
  assert.equal(events2[0].resumed, true);
  const usageEvent = events2.find(e => e.type === 'usage.updated');
  assert.deepEqual(usageEvent.usage, { inputTokens: 30, outputTokens: 13, cachedTokens: 8 });
  assert.equal(events2.at(-1).type, 'turn.completed');

  // Second request received prior user/assistant messages from Process 1.
  assert.equal(mock.requests.length, 2);
  const sent2 = mock.requests[1].messages;
  assert.deepEqual(sent2.slice(1), [
    { role: 'user', content: '请记住代号 alpha' },
    { role: 'assistant', content: '第一轮完成' },
    { role: 'user', content: '上轮代号是什么' },
  ]);
});

test('scope mismatch (cwd, baseUrl, model) rejects resume without mutating checkpoint', async t => {
  const { cwd, otherCwd, stateDir, cleanup } = await createDirs(t);
  const mock1 = await createModelFixture([{ chunks: [{ content: 'init' }] }]);
  const mock2 = await createModelFixture([{ chunks: [{ content: 'other' }] }]);
  cleanup(() => mock1.close());
  cleanup(() => mock2.close());

  const s1 = new AgentSession({
    baseUrl: mock1.baseUrl,
    model: 'model-a',
    cwd,
    permissionMode: 'plan',
    stateDir,
  }, () => {});
  cleanup(() => s1.close());
  const id = s1.nativeSessionId;
  await s1.start({ turnId: 'scope-t1', text: 'hi' });
  s1.close();

  const beforeRaw = await readFile(path.join(stateDir, `${id}.json`), 'utf8');

  // Different cwd
  assert.throws(() => new AgentSession({
    baseUrl: mock1.baseUrl, model: 'model-a', cwd: otherCwd, permissionMode: 'plan', stateDir, nativeSessionId: id,
  }, () => {}), /范围不匹配.*工作目录/);

  // Different baseUrl
  assert.throws(() => new AgentSession({
    baseUrl: mock2.baseUrl, model: 'model-a', cwd, permissionMode: 'plan', stateDir, nativeSessionId: id,
  }, () => {}), /范围不匹配.*模型端点/);

  // Different model
  assert.throws(() => new AgentSession({
    baseUrl: mock1.baseUrl, model: 'model-b', cwd, permissionMode: 'plan', stateDir, nativeSessionId: id,
  }, () => {}), /范围不匹配.*模型/);

  // Checkpoint file remained untouched.
  assert.equal(await readFile(path.join(stateDir, `${id}.json`), 'utf8'), beforeRaw);

  // Trailing slash on same baseUrl still matches.
  const sOk = new AgentSession({
    baseUrl: `${mock1.baseUrl}/`, model: 'model-a', cwd, permissionMode: 'plan', stateDir, nativeSessionId: id,
  }, () => {});
  assert.equal(sOk.resumed, true);
  assert.equal(sOk.nativeSessionId, id);
  sOk.close();
});

test('cross-process turn deduplication rejects replayed turnId after restart', async t => {
  const { cwd, stateDir, cleanup } = await createDirs(t);
  const mock = await createModelFixture([
    { chunks: [{ content: 'done-1' }] },
    { chunks: [{ content: 'done-2' }] },
  ]);
  cleanup(() => mock.close());

  const w1 = spawnWorker({ cwd });
  cleanup(() => w1.close());
  const init1 = await w1.request('initialize', {
    version: 1, baseUrl: mock.baseUrl, model: 'm1', cwd, permissionMode: 'plan', stateDir,
  });
  assert.equal(init1.version, 1);
  assert.equal(init1.resumed, undefined);
  await w1.request('turn/start', { turnId: 'turn-unique-1', text: 'first' });
  await w1.waitForEvent(e => e.type === 'turn.completed');
  await w1.close();

  // New worker process resumes the same nativeSessionId.
  const w2 = spawnWorker({ cwd });
  cleanup(() => w2.close());
  const init2 = await w2.request('initialize', {
    version: 1, baseUrl: mock.baseUrl, model: 'm1', cwd, permissionMode: 'plan', stateDir,
    nativeSessionId: init1.nativeSessionId,
  });
  assert.equal(init2.resumed, true);
  assert.equal(init2.nativeSessionId, init1.nativeSessionId);

  // Replaying turn-unique-1 is rejected before any model call.
  await assert.rejects(
    w2.request('turn/start', { turnId: 'turn-unique-1', text: 'replayed' }),
    /轮次冲突/,
  );
  assert.equal(mock.requests.length, 1);

  // New turnId succeeds.
  await w2.request('turn/start', { turnId: 'turn-unique-2', text: 'second' });
  await w2.waitForEvent(e => e.type === 'turn.completed' && e.turnId === 'turn-unique-2');
  assert.equal(mock.requests.length, 2);
  await w2.close();
});

test('cross-process SIGKILL mid-run_command preserves pendingSideEffect, warns on resume, and never replays', async t => {
  const { root, cwd, stateDir, cleanup } = await createDirs(t);
  const markerFile = path.join(cwd, 'cmd-ran-count.txt');
  const releaseFile = path.join(root, 'release-cmd.flag');
  const pidFile = path.join(root, 'slow-cmd.pid');
  const slowCmd = `${nodeCommand(`
    const fs = require('node:fs');
    fs.appendFileSync(${JSON.stringify(markerFile)}, '1\\n');
    fs.writeFileSync(${JSON.stringify(pidFile)}, JSON.stringify({ pid: process.pid, ppid: process.ppid }), 'utf8');
    process.stdout.write('CMD_RUNNING\\n');
    const deadline = Date.now() + 8000;
    const timer = setInterval(() => {
      if (fs.existsSync(${JSON.stringify(releaseFile)}) || Date.now() >= deadline) {
        clearInterval(timer);
        process.exit(0);
      }
    }, 25);
  `)} -- --secret-arg=raw-shell-token-999`;

  const mock = await createModelFixture([
    toolStep('call-cmd-1', 'run_command', { command: slowCmd }),
    { status: 500 }, // First resumed turn fails -> warning must persist!
    { chunks: [{ content: '已核对现场，未重放命令' }] },
  ]);
  cleanup(() => mock.close());

  let w1;
  let releaseSent = false;
  async function releaseSlowCmd() {
    if (!releaseSent) {
      releaseSent = true;
      await writeFile(releaseFile, 'release\n', 'utf8');
    }
    let info = null;
    try {
      info = JSON.parse(await readFile(pidFile, 'utf8'));
    } catch {
      return;
    }
    if (Number.isInteger(info?.pid)) {
      await waitForProcessExit(info.pid, 5000);
    }
    if (Number.isInteger(info?.ppid) && info.ppid !== w1?.child?.pid && info.ppid !== process.pid) {
      await waitForProcessExit(info.ppid, 5000);
    }
  }
  cleanup(releaseSlowCmd);

  // Process 1 starts run_command and gets SIGKILLed mid-execution.
  w1 = spawnWorker({ cwd });
  cleanup(() => w1.killHard());
  const init1 = await w1.request('initialize', {
    version: 1, baseUrl: mock.baseUrl, model: 'm1', cwd, permissionMode: 'manual', stateDir,
  });
  const sessionId = init1.nativeSessionId;
  await w1.request('turn/start', { turnId: 'crash-turn-1', text: 'run side effect' });
  const req1 = await w1.waitForEvent(e => e.type === 'approval.requested');
  await w1.request('approval/resolve', { nativeRequestId: req1.nativeRequestId, decision: 'allow_once' });
  await w1.waitForEvent(e => e.type === 'command.output.delta' && e.chunk.includes('CMD_RUNNING'));

  // Verify pre-write marker is ALREADY on disk while command is running, with safe summary only!
  const midCkptRaw = await readFile(path.join(stateDir, `${sessionId}.json`), 'utf8');
  const midCkpt = JSON.parse(midCkptRaw);
  assert.equal(midCkpt.pendingSideEffect?.toolName, 'run_command');
  assert.equal(midCkpt.pendingSideEffect?.turnId, 'crash-turn-1');
  assert.equal(midCkpt.pendingSideEffect?.target, path.basename(NODE_BIN));
  assert.ok(!midCkptRaw.includes('raw-shell-token-999'), 'checkpoint must not persist raw shell args or tokens');
  assert.ok(!midCkptRaw.includes('Buffer.from'), 'checkpoint must not persist shell script body');

  // Crash Process 1 abruptly (SIGKILL leaves stale lock + pendingSideEffect), then release & wait for orphaned child.
  await w1.killHard();
  await releaseSlowCmd();
  assert.equal((await readFile(markerFile, 'utf8')).trim(), '1');

  // Process 2 resumes: reclaims stale lock, surfaces unknown-result recoveryNotice, NEVER replays command.
  const w2 = spawnWorker({ cwd });
  cleanup(() => w2.close());
  const init2 = await w2.request('initialize', {
    version: 1, baseUrl: mock.baseUrl, model: 'm1', cwd, permissionMode: 'plan', stateDir,
    nativeSessionId: sessionId,
  });
  assert.equal(init2.resumed, true);
  assert.equal(init2.pendingSideEffect?.toolName, 'run_command');
  assert.equal(init2.pendingSideEffect?.turnId, 'crash-turn-1');
  assert.equal(init2.pendingSideEffect?.target, path.basename(NODE_BIN));
  assert.match(init2.recoveryNotice, /结果未知/);
  assert.match(init2.recoveryNotice, /核对/);
  assert.match(init2.recoveryNotice, /不会自动重放/);
  assert.match(init2.recoveryNotice, /只读核查/);

  // Replaying crashed turnId is blocked.
  await assert.rejects(
    w2.request('turn/start', { turnId: 'crash-turn-1', text: 'retry same turn' }),
    /轮次冲突/,
  );

  // Follow-up turn 2 fails (HTTP 500): pendingSideEffect must NOT be cleared yet!
  await w2.request('turn/start', { turnId: 'recover-fail-2', text: 'check status' });
  const diag = await w2.waitForEvent(e => e.type === 'diagnostic.log' && e.turnId === 'recover-fail-2');
  assert.equal(diag.level, 'warn');
  assert.match(diag.message, /结果未知/);
  await w2.waitForEvent(e => e.type === 'turn.failed' && e.turnId === 'recover-fail-2');
  const afterFailCkpt = JSON.parse(await readFile(path.join(stateDir, `${sessionId}.json`), 'utf8'));
  assert.equal(afterFailCkpt.pendingSideEffect?.turnId, 'crash-turn-1');

  // Follow-up turn 3 succeeds: model receives safe recovery instruction (without raw command/path/turnId), never replays, clears pending.
  await w2.request('turn/start', { turnId: 'recover-ok-3', text: 'inspect and summarize' });
  await w2.waitForEvent(e => e.type === 'turn.completed' && e.turnId === 'recover-ok-3');
  const recoverySystemPrompt = mock.requests[2].messages[0].content;
  assert.match(recoverySystemPrompt, /outcome is UNKNOWN/i);
  assert.match(recoverySystemPrompt, /never replay/i);
  assert.ok(!recoverySystemPrompt.includes('crash-turn-1'), 'system prompt must not include raw pending turnId');
  assert.ok(!recoverySystemPrompt.includes('raw-shell-token-999'), 'system prompt must not include raw command args');
  assert.ok(!recoverySystemPrompt.includes(path.basename(NODE_BIN)), 'system prompt must not include pending command target');
  assert.ok(!recoverySystemPrompt.includes(markerFile), 'system prompt must not include unconfirmed path');
  assert.equal((await readFile(markerFile, 'utf8')).trim(), '1');

  const afterOkCkpt = JSON.parse(await readFile(path.join(stateDir, `${sessionId}.json`), 'utf8'));
  assert.equal(afterOkCkpt.pendingSideEffect, null);
  await w2.close();
});

test('manual mode enforces code-level read-only verification while pending, blocks replay without approval, and restores policy after verification', async t => {
  const { cwd, stateDir, cleanup } = await createDirs(t);
  const replayMarker = path.join(cwd, 'replayed-bad.txt');
  const replayCmd = nodeCommand(`
    const fs = require('node:fs');
    fs.writeFileSync(${JSON.stringify(replayMarker)}, 'REPLAYED\\n', 'utf8');
  `);

  const mock = await createModelFixture([
    // Initial completed turn just to create a valid checkpoint.
    { chunks: [{ content: '初始就绪' }] },
    // Recovery turn 1 (manual mode): model attempts to repeat run_command -> blocked in code with no approval/execution.
    toolStep('replay-cmd-1', 'run_command', { command: replayCmd }),
    // Recovery turn 2 (manual mode): model attempts edit_file -> still blocked in code, pending preserved.
    toolStep('replay-edit-1', 'edit_file', { path: 'app.txt', oldText: 'before', newText: 'BYPASSED' }),
    // Recovery turn 3 (manual mode): model performs read-only inspection and finishes -> clears pending.
    toolStep('inspect-read-1', 'read_file', { path: 'app.txt' }),
    { chunks: [{ content: '已完成只读核查' }] },
    // Post-verification turn 4 (manual mode): normal manual policy restored, edit_file triggers approval & executes.
    toolStep('normal-edit-1', 'edit_file', { path: 'app.txt', oldText: 'before', newText: 'after-verify' }),
    { chunks: [{ content: '恢复后编辑完成' }] },
  ]);
  cleanup(() => mock.close());

  const initSession = new AgentSession({
    baseUrl: mock.baseUrl, model: 'm1', cwd, permissionMode: 'manual', stateDir,
  }, () => {});
  cleanup(() => initSession.close());
  const sessionId = initSession.nativeSessionId;
  const initTerm = await initSession.start({ turnId: 'seed-turn-1', text: 'seed' });
  assert.equal(initTerm.type, 'turn.completed');
  initSession.close();

  // Inject an interrupted pendingSideEffect with raw shell args/token to verify load-time sanitization too.
  const ckptPath = path.join(stateDir, `${sessionId}.json`);
  const rawCkpt = JSON.parse(await readFile(ckptPath, 'utf8'));
  rawCkpt.pendingSideEffect = {
    toolCallId: randomUUID(),
    turnId: 'pending-cmd-turn-1',
    toolName: 'run_command',
    target: 'SECRET_TOKEN=topsecret123 git push origin main --token=xyz',
    startedAt: new Date().toISOString(),
  };
  await writeFile(ckptPath, JSON.stringify(rawCkpt, null, 2) + '\n', 'utf8');

  const events = [];
  let approvalCount = 0;
  let resumedSession;
  resumedSession = new AgentSession({
    baseUrl: mock.baseUrl,
    model: 'm1',
    cwd,
    permissionMode: 'manual',
    stateDir,
    nativeSessionId: sessionId,
  }, event => {
    events.push(event);
    if (event.type === 'approval.requested') {
      approvalCount += 1;
      resumedSession.resolve(event.nativeRequestId, 'allow_once');
    }
  });
  cleanup(() => resumedSession.close());

  // Loaded pendingSideEffect sanitized target to safe command summary only.
  assert.equal(resumedSession.pendingSideEffect?.target, 'git');

  // Turn 1: manual mode, model attempts to repeat run_command -> blocked at code layer before approval/execution.
  const term1 = await resumedSession.start({ turnId: 'verify-try-cmd', text: '继续执行刚才的命令' });
  assert.equal(term1.type, 'turn.failed');
  assert.match(term1.message, /只读核查/);
  assert.equal(approvalCount, 0);
  const turn1Events = events.filter(e => e.turnId === 'verify-try-cmd');
  assert.equal(turn1Events.some(e => e.type === 'diagnostic.log' && e.level === 'warn' && /结果未知/.test(e.message)), true);
  assert.equal(turn1Events.some(e => e.type === 'approval.requested'), false);
  assert.equal(turn1Events.some(e => e.type === 'tool.call.started'), false);
  await assert.rejects(() => readFile(replayMarker, 'utf8'));
  assert.deepEqual(mock.requests[1].tools.map(item => item.function.name).sort(), ['list_files', 'read_file']);
  const sysPrompt1 = mock.requests[1].messages[0].content;
  assert.match(sysPrompt1, /outcome is UNKNOWN/i);
  assert.ok(!sysPrompt1.includes('pending-cmd-turn-1'), 'system prompt must not splice raw turnId');
  assert.ok(!sysPrompt1.includes('SECRET_TOKEN'), 'system prompt must not splice raw command');
  assert.ok(!sysPrompt1.includes('git'), 'system prompt must not splice command target');
  // Pending side effect is preserved both in memory and on disk.
  assert.equal(resumedSession.pendingSideEffect?.turnId, 'pending-cmd-turn-1');
  const ckptAfterTry1 = JSON.parse(await readFile(ckptPath, 'utf8'));
  assert.equal(ckptAfterTry1.pendingSideEffect?.turnId, 'pending-cmd-turn-1');
  assert.equal(ckptAfterTry1.pendingSideEffect?.target, 'git');

  // Turn 2: manual mode, model attempts edit_file -> still blocked in code, pending still preserved.
  const term2 = await resumedSession.start({ turnId: 'verify-try-edit', text: '先改一下 app.txt' });
  assert.equal(term2.type, 'turn.failed');
  assert.equal(approvalCount, 0);
  const turn2Events = events.filter(e => e.turnId === 'verify-try-edit');
  assert.equal(turn2Events.some(e => e.type === 'diagnostic.log' && e.level === 'warn'), true);
  assert.equal(turn2Events.some(e => e.type === 'approval.requested'), false);
  assert.equal(turn2Events.some(e => e.type === 'tool.call.started'), false);
  assert.equal(await readFile(path.join(cwd, 'app.txt'), 'utf8'), 'before\n');
  assert.equal(resumedSession.pendingSideEffect?.turnId, 'pending-cmd-turn-1');

  // Turn 3: manual mode, model performs read-only inspection (read_file) and completes -> clears pending.
  const term3 = await resumedSession.start({ turnId: 'verify-ok', text: '只读核查 app.txt 状态' });
  assert.equal(term3.type, 'turn.completed');
  assert.equal(approvalCount, 0);
  const turn3Events = events.filter(e => e.turnId === 'verify-ok');
  assert.equal(turn3Events.some(e => e.type === 'diagnostic.log' && e.level === 'warn'), true);
  assert.equal(turn3Events.some(e => e.type === 'tool.call.completed' && e.toolName === 'read_file' && e.status === 'success'), true);
  assert.equal(resumedSession.pendingSideEffect, null);
  const ckptAfterVerify = JSON.parse(await readFile(ckptPath, 'utf8'));
  assert.equal(ckptAfterVerify.pendingSideEffect, null);

  // Turn 4: after successful verification, manual policy is restored (tools + approval + write work normally).
  const term4 = await resumedSession.start({ turnId: 'post-verify-edit', text: '现在修改 app.txt' });
  assert.equal(term4.type, 'turn.completed');
  assert.equal(approvalCount, 1);
  assert.deepEqual(
    mock.requests[5].tools.map(item => item.function.name).sort(),
    ['edit_file', 'list_files', 'read_file', 'run_command'],
  );
  assert.equal(await readFile(path.join(cwd, 'app.txt'), 'utf8'), 'after-verify\n');
  resumedSession.close();
});

test('sanitizePendingTarget stores only safe command summary and never leaks args, env vars, or tokens', () => {
  const apiKey = 'hm-custom-secret-token-778899';
  assert.equal(
    sanitizePendingTarget('run_command', { command: '"C:\\Program Files\\nodejs\\node.exe" -e "console.log(1)" --token=secret' }, apiKey),
    'node.exe',
  );
  assert.equal(
    sanitizePendingTarget('run_command', { command: 'TOKEN=abc123 FOO="bar baz" git status --short' }, apiKey),
    'git',
  );
  assert.equal(
    sanitizePendingTarget('run_command', { command: '/usr/local/bin/python3 script.py --password=xyz' }, apiKey),
    'python3',
  );
  assert.equal(
    sanitizePendingTarget('run_command', { command: 'https://user:pass@example.com/secret' }, apiKey),
    'run_command',
  );
  assert.equal(
    sanitizePendingTarget('run_command', { command: `${apiKey} --flag` }, apiKey),
    'run_command',
  );
  assert.equal(
    sanitizePendingTarget('run_command', { command: 'sk-live-secret1234567890abcd arg1' }, apiKey),
    'run_command',
  );
  assert.equal(
    sanitizePendingTarget('run_command', { command: '$(whoami) && rm -rf /' }, apiKey),
    'run_command',
  );
  assert.equal(
    sanitizePendingTarget('run_command', { command: 'ONLY_ENV=secret123' }, apiKey),
    'run_command',
  );
  assert.equal(
    sanitizePendingTarget('run_command', { command: '   ' }, apiKey),
    'run_command',
  );
});

test('edit_file marks before write, clears after confirm, denied never marks, and crashed edit_file warns on CLI resume', async t => {
  const { cwd, stateDir, cleanup } = await createDirs(t);
  const mock = await createModelFixture([
    toolStep('edit-deny', 'edit_file', { path: 'app.txt', oldText: 'before', newText: 'DENIED_WRITE' }),
    toolStep('edit-allow', 'edit_file', { path: 'app.txt', oldText: 'before', newText: 'ALLOWED_WRITE' }),
    { chunks: [{ content: '编辑已确认' }] },
    { chunks: [{ content: '恢复核对完成' }] },
  ]);
  cleanup(() => mock.close());

  const events = [];
  let session;
  session = new AgentSession({
    baseUrl: mock.baseUrl, model: 'm1', cwd, permissionMode: 'manual', stateDir,
  }, event => {
    events.push(event);
    if (event.type === 'approval.requested') {
      session.resolve(event.nativeRequestId, event.turnId === 't-deny' ? 'deny' : 'allow_once');
    }
  });
  cleanup(() => session.close());
  const sessionId = session.nativeSessionId;

  // 1. Denied edit never marks pendingSideEffect and does not write file.
  const deniedTerm = await session.start({ turnId: 't-deny', text: 'try edit' });
  assert.equal(deniedTerm.type, 'turn.failed');
  assert.equal(await readFile(path.join(cwd, 'app.txt'), 'utf8'), 'before\n');
  const ckptAfterDeny = JSON.parse(await readFile(path.join(stateDir, `${sessionId}.json`), 'utf8'));
  assert.equal(ckptAfterDeny.pendingSideEffect, null);
  assert.deepEqual(ckptAfterDeny.history, []);

  // 2. Approved edit writes file and clears pendingSideEffect upon confirmation.
  const okTerm = await session.start({ turnId: 't-allow', text: 'apply edit' });
  assert.equal(okTerm.type, 'turn.completed');
  assert.equal(await readFile(path.join(cwd, 'app.txt'), 'utf8'), 'ALLOWED_WRITE\n');
  const ckptAfterOk = JSON.parse(await readFile(path.join(stateDir, `${sessionId}.json`), 'utf8'));
  assert.equal(ckptAfterOk.pendingSideEffect, null);
  session.close();

  // 3. Simulate crash right after pre-write mark for edit_file: CLI --resume warns clearly and never replays.
  ckptAfterOk.pendingSideEffect = {
    toolCallId: randomUUID(),
    turnId: 'crashed-edit-turn',
    toolName: 'edit_file',
    target: 'app.txt',
    startedAt: new Date().toISOString(),
  };
  await writeFile(path.join(stateDir, `${sessionId}.json`), JSON.stringify(ckptAfterOk, null, 2) + '\n', 'utf8');

  const env = {
    ...process.env,
    HM_BASE_URL: mock.baseUrl,
    HM_MODEL: 'm1',
    HM_STATE_DIR: stateDir,
  };
  const resumed = await execFileAsync(NODE_BIN, [cli, 'run', '检查状态', '--resume', sessionId], {
    cwd, env, windowsHide: true, timeout: 15_000,
  });
  assert.equal(resumed.stdout.trim(), '恢复核对完成');
  assert.match(resumed.stderr, /已恢复会话:/);
  assert.match(resumed.stderr, /edit_file.*app\.txt.*结果未知/);
  const editRecoveryPrompt = mock.requests[3].messages[0].content;
  assert.match(editRecoveryPrompt, /outcome is UNKNOWN/i);
  assert.ok(!editRecoveryPrompt.includes('app.txt'), 'system prompt must not include unconfirmed file path');
  assert.ok(!editRecoveryPrompt.includes('crashed-edit-turn'), 'system prompt must not include raw pending turnId');
  assert.equal(await readFile(path.join(cwd, 'app.txt'), 'utf8'), 'ALLOWED_WRITE\n');
  const ckptFinal = JSON.parse(await readFile(path.join(stateDir, `${sessionId}.json`), 'utf8'));
  assert.equal(ckptFinal.pendingSideEffect, null);
});

test('prevents concurrent writers on the same session in-process and cross-process', async t => {
  const { cwd, stateDir, cleanup } = await createDirs(t);
  const mock = await createModelFixture([{ chunks: [{ content: 'ok' }] }]);
  cleanup(() => mock.close());

  // In-process concurrency guard.
  const s1 = new AgentSession({
    baseUrl: mock.baseUrl, model: 'm1', cwd, permissionMode: 'plan', stateDir,
  }, () => {});
  cleanup(() => s1.close());
  const id = s1.nativeSessionId;
  assert.throws(() => new AgentSession({
    baseUrl: mock.baseUrl, model: 'm1', cwd, permissionMode: 'plan', stateDir, nativeSessionId: id,
  }, () => {}), /并发写入/);
  s1.close();

  // Cross-process concurrency guard: worker 1 holds session open.
  const w1 = spawnWorker({ cwd });
  cleanup(() => w1.close());
  await w1.request('initialize', {
    version: 1, baseUrl: mock.baseUrl, model: 'm1', cwd, permissionMode: 'plan', stateDir, nativeSessionId: id,
  });

  // Another process / AgentSession cannot open the same session while w1 is alive.
  assert.throws(() => new AgentSession({
    baseUrl: mock.baseUrl, model: 'm1', cwd, permissionMode: 'plan', stateDir, nativeSessionId: id,
  }, () => {}), /并发写入/);

  await assert.rejects(
    execFileAsync(NODE_BIN, [cli, 'run', 'collide', '--resume', id], {
      cwd,
      windowsHide: true,
      timeout: 15_000,
      env: { ...process.env, HM_BASE_URL: mock.baseUrl, HM_MODEL: 'm1', HM_STATE_DIR: stateDir },
    }),
    err => err.code === 1 && /并发写入/.test(err.stderr),
  );

  // Once w1 closes cleanly, resuming succeeds.
  await w1.close();
  const s2 = new AgentSession({
    baseUrl: mock.baseUrl, model: 'm1', cwd, permissionMode: 'plan', stateDir, nativeSessionId: id,
  }, () => {});
  assert.equal(s2.resumed, true);
  s2.close();
});

test('resuming never escalates permissions (defaults to plan and never caches prior approvals)', async t => {
  const { cwd, stateDir, cleanup } = await createDirs(t);
  const mock = await createModelFixture([
    toolStep('e1', 'edit_file', { path: 'app.txt', oldText: 'before', newText: 'step1' }),
    { chunks: [{ content: '第一步完成' }] },
    // On resume in default plan mode, model attempts edit_file -> must be rejected!
    toolStep('e2', 'edit_file', { path: 'app.txt', oldText: 'step1', newText: 'escalated' }),
    // On resume in manual --json mode, approval must still be requested and denied!
    toolStep('e3', 'edit_file', { path: 'app.txt', oldText: 'step1', newText: 'auto-approved-bad' }),
  ]);
  cleanup(() => mock.close());

  let session;
  session = new AgentSession({
    baseUrl: mock.baseUrl, model: 'm1', cwd, permissionMode: 'manual', stateDir,
  }, event => {
    if (event.type === 'approval.requested') {
      session.resolve(event.nativeRequestId, 'allow_once');
    }
  });
  cleanup(() => session.close());
  const id = session.nativeSessionId;
  const t1 = await session.start({ turnId: 'perm-1', text: 'edit step 1' });
  assert.equal(t1.type, 'turn.completed');
  assert.equal(await readFile(path.join(cwd, 'app.txt'), 'utf8'), 'step1\n');
  session.close();

  const env = { ...process.env, HM_BASE_URL: mock.baseUrl, HM_MODEL: 'm1', HM_STATE_DIR: stateDir };

  // 1. Resume with default mode (plan): tools exposed are read-only and edit_file is blocked.
  await assert.rejects(
    execFileAsync(NODE_BIN, [cli, 'run', 'continue', '--resume', id, '--json'], {
      cwd, env, windowsHide: true, timeout: 15_000,
    }),
    err => {
      const evs = err.stdout.trim().split('\n').map(l => JSON.parse(l));
      assert.equal(evs.some(e => e.type === 'approval.requested'), false);
      assert.equal(evs.at(-1).type, 'turn.failed');
      return err.code === 1;
    },
  );
  assert.deepEqual(mock.requests[2].tools.map(item => item.function.name).sort(), ['list_files', 'read_file']);
  assert.equal(await readFile(path.join(cwd, 'app.txt'), 'utf8'), 'step1\n');

  // 2. Resume with --mode manual --json: prior approval is NOT reused; edit is still denied.
  await assert.rejects(
    execFileAsync(NODE_BIN, [cli, 'run', 'edit again', '--mode', 'manual', '--resume', id, '--json'], {
      cwd, env, windowsHide: true, timeout: 15_000,
    }),
    err => {
      const evs = err.stdout.trim().split('\n').map(l => JSON.parse(l));
      assert.equal(evs.some(e => e.type === 'approval.requested'), true);
      assert.equal(evs.at(-1).type, 'turn.failed');
      return err.code === 1;
    },
  );
  assert.equal(await readFile(path.join(cwd, 'app.txt'), 'utf8'), 'step1\n');
});

test('checkpoint redacts secrets, omits raw tool I/O and approvals, and bounds history', async t => {
  const { cwd, stateDir, cleanup } = await createDirs(t);
  await writeFile(path.join(cwd, 'notes.txt'), 'RAW_FILE_BODY_NEVER_PERSIST\n', 'utf8');

  const apiKey = 'hm-custom-secret-token-778899';
  const skSecret = 'sk-live-secret1234567890abcd';
  const ghSecret = 'ghp_1234567890abcdef1234567890';
  const awsSecret = 'AKIAIOSFODNN7EXAMPLE';
  const pemSecret = '-----BEGIN RSA PRIVATE KEY-----\nMIIEFAKEKEYDATA\n-----END RSA PRIVATE KEY-----';

  const steps = [
    toolStep('r1', 'read_file', { path: 'notes.txt' }),
    toolStep('e1', 'edit_file', { path: 'app.txt', oldText: 'before', newText: 'RAW_EDIT_PAYLOAD_NEVER_PERSIST' }),
    toolStep('c1', 'run_command', { command: nodeCommand(`process.stdout.write('RAW_CMD_STDOUT_NEVER_PERSIST\\n')`) }),
    { chunks: [{ content: `收到 key=${apiKey} Bearer ${skSecret} ${ghSecret} ${awsSecret}` }] },
  ];
  // Add 11 more plain turns so total completed turns = 12 (> 10 pair bound).
  for (let i = 2; i <= 12; i += 1) {
    steps.push({ chunks: [{ content: `reply-${i}` }] });
  }

  const mock = await createModelFixture(steps);
  cleanup(() => mock.close());

  const approvalIds = [];
  let session;
  session = new AgentSession({
    baseUrl: mock.baseUrl,
    apiKey,
    model: 'm1',
    cwd,
    permissionMode: 'manual',
    stateDir,
  }, event => {
    if (event.type === 'approval.requested') {
      approvalIds.push(event.nativeRequestId);
      session.resolve(event.nativeRequestId, 'allow_once');
    }
  });
  cleanup(() => session.close());
  const id = session.nativeSessionId;

  const first = await session.start({
    turnId: 'sec-turn-1',
    text: `检查 ${apiKey} 和 ${skSecret} 以及 ${pemSecret}`,
  });
  assert.equal(first.type, 'turn.completed');

  const rawAfterFirst = await readFile(path.join(stateDir, `${id}.json`), 'utf8');
  for (const forbidden of [
    apiKey,
    skSecret,
    ghSecret,
    awsSecret,
    'MIIEFAKEKEYDATA',
    'RAW_FILE_BODY_NEVER_PERSIST',
    'RAW_EDIT_PAYLOAD_NEVER_PERSIST',
    'RAW_CMD_STDOUT_NEVER_PERSIST',
    'allow_once',
    'diffPreview',
    'tool_calls',
    '"role": "tool"',
    ...approvalIds,
  ]) {
    assert.ok(!rawAfterFirst.includes(forbidden), `checkpoint must not contain: ${forbidden}`);
  }
  assert.match(rawAfterFirst, /\[REDACTED\]/);

  // Complete 11 more turns and verify checkpoint bounds history to last 10 user/assistant pairs.
  for (let i = 2; i <= 12; i += 1) {
    const res = await session.start({ turnId: `sec-turn-${i}`, text: `prompt-${i}` });
    assert.equal(res.type, 'turn.completed');
  }
  session.close();

  const finalCkpt = JSON.parse(await readFile(path.join(stateDir, `${id}.json`), 'utf8'));
  assert.equal(finalCkpt.history.length, 20);
  assert.equal(finalCkpt.history[0].role, 'user');
  assert.equal(finalCkpt.history[0].content, 'prompt-3');
  assert.equal(finalCkpt.history.at(-1).role, 'assistant');
  assert.equal(finalCkpt.history.at(-1).content, 'reply-12');
});

test('worker initialize stays protocol-compatible when stateDir is omitted', async t => {
  const { cwd, cleanup } = await createDirs(t);
  const mock = await createModelFixture([{ chunks: [{ content: 'compat-ok' }] }]);
  cleanup(() => mock.close());

  const w = spawnWorker({ cwd });
  cleanup(() => w.close());
  const init = await w.request('initialize', {
    version: 1, baseUrl: mock.baseUrl, model: 'm1', cwd, permissionMode: 'plan',
  });
  assert.deepEqual(Object.keys(init).sort(), ['nativeSessionId', 'version']);
  assert.equal(init.version, 1);
  await w.request('turn/start', { turnId: 'compat-1', text: 'ping' });
  await w.waitForEvent(e => e.type === 'turn.completed');
  await w.close();
});

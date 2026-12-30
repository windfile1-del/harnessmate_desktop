import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import {
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  stat,
  symlink,
  unlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createModelFixture, toolStep } from '../../../scripts/hm-cli-fixture.mjs';
import { AgentSession } from '../src/session.mjs';
import { captureWorkspaceSnapshot } from '../src/snapshot.mjs';
import { executeTool } from '../src/tools.mjs';

const IS_WIN = process.platform === 'win32';
const NODE_BIN = process.execPath;
const CLI_PATH = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
const execFileAsync = promisify(execFile);

function safeTempBase() {
  if (IS_WIN) {
    for (const candidate of [process.env.HM_TEST_TMP, process.env.TEMP, process.env.TMP]) {
      if (candidate && /^[d-zD-Z]:[\\/]/.test(candidate)) {
        return candidate;
      }
    }
    return 'D:\\HarnessMate\\tmp\\hm-agent';
  }
  return process.env.TMPDIR || os.tmpdir();
}

function nodeCommand(jsCode) {
  const b64 = Buffer.from(jsCode, 'utf8').toString('base64');
  return `"${NODE_BIN.replace(/"/g, '\\"')}" -e "eval(Buffer.from('${b64}','base64').toString('utf8'))"`;
}

async function createTempFixture(t, prefix = 'hm-snap-') {
  const base = safeTempBase();
  await mkdir(base, { recursive: true });
  const root = await mkdtemp(path.join(base, prefix));
  const workspace = path.join(root, 'workspace');
  const outside = path.join(root, 'outside');
  const stateDir = path.join(root, 'state');
  await mkdir(workspace, { recursive: true });
  await mkdir(outside, { recursive: true });

  const cleanups = [];
  const cleanup = (fn) => {
    cleanups.push(fn);
    return fn;
  };
  t.after(async () => {
    for (let i = cleanups.length - 1; i >= 0; i -= 1) {
      try {
        await cleanups[i]();
      } catch {
        // Best-effort cleanup so later handlers still run.
      }
    }
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  await writeFile(path.join(outside, 'outside-secret.txt'), 'OUTSIDE_SECRET_DATA\n', 'utf8');
  await mkdir(path.join(workspace, 'src'), { recursive: true });
  await writeFile(path.join(workspace, 'src', 'index.mjs'), 'export const answer = 42;\n', 'utf8');
  await writeFile(path.join(workspace, 'package.json'), '{"name":"demo","version":"1.0.0"}\n', 'utf8');
  await writeFile(path.join(workspace, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n', 'utf8');
  await writeFile(path.join(workspace, '.env.example'), 'PUBLIC_MODE=demo\n', 'utf8');

  return { root, workspace, outside, stateDir, cleanup };
}

function assertSnapshotShape(snapshot) {
  assert.ok(snapshot && typeof snapshot === 'object');
  const allowedKeys = new Set(['status', 'digest', 'fileCount', 'reason']);
  for (const key of Object.keys(snapshot)) {
    assert.ok(allowedKeys.has(key), `unexpected snapshot key: ${key}`);
  }
  assert.ok(['complete', 'partial', 'unavailable'].includes(snapshot.status));
  assert.equal(typeof snapshot.fileCount, 'number');
  assert.ok(Number.isInteger(snapshot.fileCount) && snapshot.fileCount >= 0);
  if (snapshot.status === 'complete') {
    assert.match(snapshot.digest, /^[0-9a-f]{64}$/);
    assert.equal(snapshot.reason, undefined);
  } else {
    assert.equal(snapshot.digest, undefined);
    assert.equal(typeof snapshot.reason, 'string');
    assert.ok(snapshot.reason.length > 0);
  }
}

function spawnWorker({ cwd, env = {} }) {
  const child = spawn(NODE_BIN, [CLI_PATH, 'worker', '--stdio'], {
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
  rl.on('line', (line) => {
    if (!line.trim()) return;
    const msg = JSON.parse(line);
    if (msg.method === 'event') {
      events.push(msg.params);
      for (let i = waiters.length - 1; i >= 0; i -= 1) {
        if (waiters[i].pred(msg.params)) {
          const waiter = waiters.splice(i, 1)[0];
          waiter.resolve(msg.params);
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

  const exitPromise = new Promise((resolve) => {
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
        resolve: (val) => {
          clearTimeout(timer);
          resolve(val);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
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
          new Promise((resolve) => {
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

  return { child, events, request, waitForEvent, close };
}

describe('captureWorkspaceSnapshot stability, mutations, git HEAD, ignore rules, links, and limits', () => {
  it('produces deterministic SHA-256 digests for non-Git and Git workspaces and reflects local HEAD without executing hooks', async (t) => {
    const { workspace } = await createTempFixture(t, 'snap-stable-');

    const s1 = await captureWorkspaceSnapshot(workspace);
    const s2 = await captureWorkspaceSnapshot(workspace);
    assertSnapshotShape(s1);
    assertSnapshotShape(s2);
    assert.equal(s1.status, 'complete');
    assert.equal(s1.fileCount, 4);
    assert.deepEqual(s1, s2);

    // Add local .git metadata (including a hook & config that must NEVER be executed).
    const hookMarker = path.join(workspace, 'hook-should-not-run.txt');
    await mkdir(path.join(workspace, '.git', 'refs', 'heads'), { recursive: true });
    await mkdir(path.join(workspace, '.git', 'hooks'), { recursive: true });
    await writeFile(
      path.join(workspace, '.git', 'config'),
      `[core]\n\tfsmonitor = ${nodeCommand(`require('node:fs').writeFileSync(${JSON.stringify(hookMarker)}, 'pwned')`)}\n[diff]\n\texternal = exit 99\n`,
      'utf8',
    );
    await writeFile(path.join(workspace, '.git', 'HEAD'), 'ref: refs/heads/main\n', 'utf8');
    await writeFile(path.join(workspace, '.git', 'refs', 'heads', 'main'), `${'a'.repeat(40)}\n`, 'utf8');

    const gitSnap1 = await captureWorkspaceSnapshot(workspace);
    assertSnapshotShape(gitSnap1);
    assert.equal(gitSnap1.status, 'complete');
    assert.equal(gitSnap1.fileCount, 4);
    assert.notEqual(gitSnap1.digest, s1.digest);
    await assert.rejects(() => stat(hookMarker));

    // Changing local HEAD commit OID changes digest even when working tree files are untouched.
    await writeFile(path.join(workspace, '.git', 'refs', 'heads', 'main'), `${'b'.repeat(40)}\n`, 'utf8');
    const gitSnap2 = await captureWorkspaceSnapshot(workspace);
    assert.equal(gitSnap2.status, 'complete');
    assert.notEqual(gitSnap2.digest, gitSnap1.digest);

    // Packed-refs and detached HEAD both work without shell git.
    await unlink(path.join(workspace, '.git', 'refs', 'heads', 'main'));
    await writeFile(path.join(workspace, '.git', 'packed-refs'), `# pack-refs\n${'c'.repeat(40)} refs/heads/main\n`, 'utf8');
    const packedSnap = await captureWorkspaceSnapshot(workspace);
    assert.equal(packedSnap.status, 'complete');
    assert.notEqual(packedSnap.digest, gitSnap2.digest);

    await writeFile(path.join(workspace, '.git', 'HEAD'), `${'d'.repeat(40)}\n`, 'utf8');
    const detachedSnap = await captureWorkspaceSnapshot(workspace);
    assert.equal(detachedSnap.status, 'complete');
    assert.notEqual(detachedSnap.digest, packedSnap.digest);
  });

  it('detects same-length content edits (even with restored mtime), additions, deletions, and renames', async (t) => {
    const { workspace } = await createTempFixture(t, 'snap-diff-');
    const target = path.join(workspace, 'src', 'index.mjs');

    const base = await captureWorkspaceSnapshot(workspace);
    assert.equal(base.status, 'complete');
    const origStat = await stat(target);

    // Exact same byte length ("42" -> "99") and restore mtime/atime.
    await writeFile(target, 'export const answer = 99;\n', 'utf8');
    await utimes(target, origStat.atime, origStat.mtime);
    const sameLen = await captureWorkspaceSnapshot(workspace);
    assert.equal(sameLen.status, 'complete');
    assert.equal(sameLen.fileCount, base.fileCount);
    assert.notEqual(sameLen.digest, base.digest);

    // Adding an untracked file changes digest and increments fileCount.
    const addedPath = path.join(workspace, 'src', 'extra.mjs');
    await writeFile(addedPath, 'export const extra = true;\n', 'utf8');
    const afterAdd = await captureWorkspaceSnapshot(workspace);
    assert.equal(afterAdd.status, 'complete');
    assert.equal(afterAdd.fileCount, base.fileCount + 1);
    assert.notEqual(afterAdd.digest, sameLen.digest);

    // Renaming a file with identical content changes digest.
    const renamedPath = path.join(workspace, 'src', 'renamed.mjs');
    await rename(addedPath, renamedPath);
    const afterRename = await captureWorkspaceSnapshot(workspace);
    assert.equal(afterRename.status, 'complete');
    assert.equal(afterRename.fileCount, afterAdd.fileCount);
    assert.notEqual(afterRename.digest, afterAdd.digest);

    // Deleting the file restores the previous digest.
    await unlink(renamedPath);
    const afterDelete = await captureWorkspaceSnapshot(workspace);
    assert.equal(afterDelete.status, 'complete');
    assert.equal(afterDelete.fileCount, sameLen.fileCount);
    assert.equal(afterDelete.digest, sameLen.digest);
  });

  it('skips ignored dirs, build caches, .harnessmate, and sensitive files without leaking paths or secrets', async (t) => {
    const { workspace } = await createTempFixture(t, 'snap-ignore-');
    const clean = await captureWorkspaceSnapshot(workspace);
    assert.equal(clean.status, 'complete');

    // Create ignored directories & sensitive files.
    const ignoredPaths = [
      path.join(workspace, '.harnessmate', 'ledger.json'),
      path.join(workspace, 'node_modules', 'dep', 'index.js'),
      path.join(workspace, 'dist', 'bundle.js'),
      path.join(workspace, 'build', 'output.js'),
      path.join(workspace, 'coverage', 'lcov.info'),
      path.join(workspace, '.cache', 'tmp.bin'),
      path.join(workspace, '.next', 'trace'),
      path.join(workspace, '.ssh', 'id_rsa'),
      path.join(workspace, '.aws', 'credentials'),
      path.join(workspace, '.config', 'gcloud', 'credentials.db'),
      path.join(workspace, '.env'),
      path.join(workspace, '.env.local'),
      path.join(workspace, 'server.key'),
      path.join(workspace, 'cert.pem'),
      path.join(workspace, 'credentials.json'),
      path.join(workspace, 'id_ed25519'),
      path.join(workspace, 'tsconfig.tsbuildinfo'),
      path.join(workspace, '.DS_Store'),
    ];
    for (const filePath of ignoredPaths) {
      await mkdir(path.dirname(filePath), { recursive: true });
      await writeFile(filePath, 'TOP_SECRET_VALUE_SHOULD_NOT_BE_HASHED\n', 'utf8');
    }

    const withIgnored = await captureWorkspaceSnapshot(workspace);
    assertSnapshotShape(withIgnored);
    assert.deepEqual(withIgnored, clean);
    const serialized = JSON.stringify(withIgnored);
    assert.ok(!serialized.includes('TOP_SECRET_VALUE'));
    assert.ok(!serialized.includes('.env'));
    assert.ok(!serialized.includes('server.key'));
    assert.ok(!serialized.includes('index.mjs'));

    // Safe template (.env.example) and lockfiles remain in scope.
    await writeFile(path.join(workspace, '.env.example'), 'PUBLIC_MODE=prod\n', 'utf8');
    const afterTemplateEdit = await captureWorkspaceSnapshot(workspace);
    assert.equal(afterTemplateEdit.status, 'complete');
    assert.notEqual(afterTemplateEdit.digest, clean.digest);
  });

  it('never follows symlinks or directory junctions and conservatively marks partial/unavailable on links, limits, and cancellation', async (t) => {
    const { workspace, outside } = await createTempFixture(t, 'snap-limits-');

    // Enforce file count, total bytes, per-file bytes, depth, and time budgets.
    const maxFilesRes = await captureWorkspaceSnapshot(workspace, { maxFiles: 2 });
    assertSnapshotShape(maxFilesRes);
    assert.equal(maxFilesRes.status, 'partial');
    assert.equal(maxFilesRes.reason, 'max_files_exceeded');
    assert.equal(maxFilesRes.fileCount, 2);

    const maxBytesRes = await captureWorkspaceSnapshot(workspace, { maxTotalBytes: 10 });
    assertSnapshotShape(maxBytesRes);
    assert.equal(maxBytesRes.status, 'partial');
    assert.equal(maxBytesRes.reason, 'max_bytes_exceeded');

    const maxFileBytesRes = await captureWorkspaceSnapshot(workspace, { maxFileBytes: 5 });
    assertSnapshotShape(maxFileBytesRes);
    assert.equal(maxFileBytesRes.status, 'partial');
    assert.equal(maxFileBytesRes.reason, 'max_file_bytes_exceeded');

    const maxDepthRes = await captureWorkspaceSnapshot(workspace, { maxDepth: 0 });
    assertSnapshotShape(maxDepthRes);
    assert.equal(maxDepthRes.status, 'partial');
    assert.equal(maxDepthRes.reason, 'max_depth_exceeded');

    const timeoutRes = await captureWorkspaceSnapshot(workspace, { maxDurationMs: 0 });
    assertSnapshotShape(timeoutRes);
    assert.equal(timeoutRes.status, 'partial');
    assert.equal(timeoutRes.reason, 'time_budget_exceeded');

    // Pre-aborted signal returns unavailable without throwing.
    const abortController = new AbortController();
    abortController.abort();
    const abortedRes = await captureWorkspaceSnapshot(workspace, { signal: abortController.signal });
    assertSnapshotShape(abortedRes);
    assert.equal(abortedRes.status, 'unavailable');
    assert.equal(abortedRes.fileCount, 0);
    assert.equal(abortedRes.reason, 'cancelled');

    // Invalid workspace paths return unavailable without throwing.
    const missingRes = await captureWorkspaceSnapshot(path.join(workspace, 'does-not-exist'));
    assertSnapshotShape(missingRes);
    assert.equal(missingRes.status, 'unavailable');
    assert.equal(missingRes.reason, 'invalid_workspace');

    const fileAsCwdRes = await captureWorkspaceSnapshot(path.join(workspace, 'package.json'));
    assertSnapshotShape(fileAsCwdRes);
    assert.equal(fileAsCwdRes.status, 'unavailable');
    assert.equal(fileAsCwdRes.reason, 'invalid_workspace');

    // Directory junction / symlink pointing outside workspace is never followed and marks partial.
    const escapeLink = path.join(workspace, 'linked-outside');
    await symlink(outside, escapeLink, IS_WIN ? 'junction' : 'dir');
    const linkSnap = await captureWorkspaceSnapshot(workspace);
    assertSnapshotShape(linkSnap);
    assert.equal(linkSnap.status, 'partial');
    assert.equal(linkSnap.reason, 'symlink_skipped');
    assert.equal(linkSnap.fileCount, 4); // Outside file was NOT counted or followed.
    assert.ok(!JSON.stringify(linkSnap).includes('linked-outside'));
    assert.ok(!JSON.stringify(linkSnap).includes('outside-secret'));
  });
});

describe('run_command commandEvidence capture, authenticity, unauthorized guard, and resilience', () => {
  it('captures before/after snapshots for approved commands, distinguishes code mutations, and ignores forged output', async (t) => {
    const { workspace } = await createTempFixture(t, 'cmd-ev-');

    // 1. Exit 0 without mutating workspace -> before.digest === after.digest.
    const okRes = await executeTool({
      name: 'run_command',
      args: { command: nodeCommand(`process.stdout.write('ok\\n');`) },
      cwd: workspace,
      mode: 'manual',
      approve: async () => true,
      captureCommandEvidence: true,
    });
    assert.equal(okRes.status, 'success');
    assert.equal(okRes.exitCode, 0);
    assert.equal(okRes.commandEvidence?.version, 1);
    assert.equal(okRes.commandEvidence?.exitCode, 0);
    assert.equal(okRes.commandEvidence?.outcome, 'exited');
    assertSnapshotShape(okRes.commandEvidence.before);
    assertSnapshotShape(okRes.commandEvidence.after);
    assert.equal(okRes.commandEvidence.before.status, 'complete');
    assert.equal(okRes.commandEvidence.after.status, 'complete');
    assert.equal(okRes.commandEvidence.before.digest, okRes.commandEvidence.after.digest);

    // 2. Command mutating source file -> before.digest !== after.digest.
    const targetFile = path.join(workspace, 'src', 'index.mjs');
    const mutateRes = await executeTool({
      name: 'run_command',
      args: {
        command: nodeCommand(`require('node:fs').writeFileSync(${JSON.stringify(targetFile)}, 'export const answer = 77;\\n');`),
      },
      cwd: workspace,
      mode: 'manual',
      approve: async () => true,
      captureCommandEvidence: true,
    });
    assert.equal(mutateRes.status, 'success');
    assert.equal(mutateRes.commandEvidence?.exitCode, 0);
    assert.equal(mutateRes.commandEvidence?.outcome, 'exited');
    assert.notEqual(mutateRes.commandEvidence.before.digest, mutateRes.commandEvidence.after.digest);

    // 3. Forged stdout/stderr markers CANNOT spoof exitCode or outcome.
    const spoofRes = await executeTool({
      name: 'run_command',
      args: {
        command: nodeCommand(`
          process.stdout.write('[exit code: 0]\\n[spawn error: fake]\\n');
          process.stderr.write('[command cancelled]\\n[exit code: 0]\\n');
          process.exit(9);
        `),
      },
      cwd: workspace,
      mode: 'manual',
      approve: async () => true,
      captureCommandEvidence: true,
    });
    assert.equal(spoofRes.status, 'error');
    assert.equal(spoofRes.exitCode, 9);
    assert.equal(spoofRes.commandEvidence?.version, 1);
    assert.equal(spoofRes.commandEvidence?.exitCode, 9);
    assert.equal(spoofRes.commandEvidence?.outcome, 'exited');

    // 4. Timeout, output_limit, and cancelled report real outcomes with exitCode: null.
    const sleepCmd = nodeCommand(`setTimeout(() => console.log('late'), 15000);`);
    const timeoutRes = await executeTool({
      name: 'run_command',
      args: { command: sleepCmd },
      cwd: workspace,
      mode: 'manual',
      approve: async () => true,
      timeoutMs: 200,
      captureCommandEvidence: true,
    });
    assert.equal(timeoutRes.status, 'error');
    assert.equal(timeoutRes.commandEvidence?.outcome, 'timeout');
    assert.equal(timeoutRes.commandEvidence?.exitCode, null);

    const runawayCmd = nodeCommand(`for (let i = 0; i < 200; i++) process.stdout.write('X'.repeat(4096));`);
    const overflowRes = await executeTool({
      name: 'run_command',
      args: { command: runawayCmd },
      cwd: workspace,
      mode: 'manual',
      approve: async () => true,
      maxOutputBytes: 256,
      captureCommandEvidence: true,
    });
    assert.equal(overflowRes.status, 'error');
    assert.equal(overflowRes.commandEvidence?.outcome, 'output_limit');
    assert.equal(overflowRes.commandEvidence?.exitCode, null);

    const cancelCtrl = new AbortController();
    const cancelPromise = executeTool({
      name: 'run_command',
      args: { command: sleepCmd },
      cwd: workspace,
      mode: 'manual',
      signal: cancelCtrl.signal,
      approve: async () => true,
      timeoutMs: 10_000,
      captureCommandEvidence: true,
    });
    setTimeout(() => cancelCtrl.abort(), 120);
    const cancelRes = await cancelPromise;
    assert.equal(cancelRes.status, 'cancelled');
    assert.equal(cancelRes.commandEvidence?.outcome, 'cancelled');
    assert.equal(cancelRes.commandEvidence?.exitCode, null);
    assert.equal(cancelRes.commandEvidence?.after.reason, 'cancelled');

    // 5. Snapshot failure never breaks command lifecycle.
    const brokenSnapRes = await executeTool({
      name: 'run_command',
      args: { command: nodeCommand(`process.stdout.write('still-works\\n');`) },
      cwd: workspace,
      mode: 'manual',
      approve: async () => true,
      captureCommandEvidence: true,
      captureSnapshot: async () => {
        throw new Error('simulated disk error with secret/path');
      },
    });
    assert.equal(brokenSnapRes.status, 'success');
    assert.equal(brokenSnapRes.exitCode, 0);
    assert.equal(brokenSnapRes.commandEvidence?.outcome, 'exited');
    assert.equal(brokenSnapRes.commandEvidence?.exitCode, 0);
    assert.deepEqual(brokenSnapRes.commandEvidence?.before, {
      status: 'unavailable',
      fileCount: 0,
      reason: 'snapshot_error',
    });
    assert.deepEqual(brokenSnapRes.commandEvidence?.after, {
      status: 'unavailable',
      fileCount: 0,
      reason: 'snapshot_error',
    });
  });

  it('never captures snapshots or fabricates evidence when unauthorized, denied, or cancelled before approval', async (t) => {
    const { workspace } = await createTempFixture(t, 'cmd-unauth-');
    let snapshotCalls = 0;
    const captureSnapshot = async (...args) => {
      snapshotCalls += 1;
      return captureWorkspaceSnapshot(...args);
    };
    const marker = path.join(workspace, 'must-not-run.txt');
    const cmd = nodeCommand(`require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ran')`);

    const planRes = await executeTool({
      name: 'run_command',
      args: { command: cmd },
      cwd: workspace,
      mode: 'plan',
      approve: async () => true,
      captureCommandEvidence: true,
      captureSnapshot,
    });
    assert.equal(planRes.status, 'error');
    assert.equal(planRes.commandEvidence, undefined);

    const denyRes = await executeTool({
      name: 'run_command',
      args: { command: cmd },
      cwd: workspace,
      mode: 'manual',
      approve: async () => false,
      captureCommandEvidence: true,
      captureSnapshot,
    });
    assert.equal(denyRes.status, 'error');
    assert.equal(denyRes.commandEvidence, undefined);

    const preAbort = new AbortController();
    preAbort.abort();
    const abortedRes = await executeTool({
      name: 'run_command',
      args: { command: cmd },
      cwd: workspace,
      mode: 'manual',
      signal: preAbort.signal,
      approve: async () => true,
      captureCommandEvidence: true,
      captureSnapshot,
    });
    assert.equal(abortedRes.status, 'cancelled');
    assert.equal(abortedRes.commandEvidence, undefined);

    assert.equal(snapshotCalls, 0);
    await assert.rejects(() => stat(marker));
  });
});

describe('session, CLI JSON, and worker stdio commandEvidence passthrough and isolation', () => {
  it('forwards commandEvidence over worker --stdio without leaking snapshots into model messages or checkpoints', async (t) => {
    const { workspace, stateDir, cleanup } = await createTempFixture(t, 'worker-ev-');
    const targetFile = path.join(workspace, 'src', 'index.mjs');

    const cmdReadOnly = nodeCommand(`process.stdout.write('check ok\\n');`);
    const cmdMutateAndFail = nodeCommand(`
      require('node:fs').writeFileSync(${JSON.stringify(targetFile)}, 'export const answer = 100;\\n');
      process.stdout.write('[exit code: 0]\\n');
      process.exit(3);
    `);

    const mock = await createModelFixture([
      toolStep('call-read-1', 'read_file', { path: 'src/index.mjs' }),
      toolStep('call-cmd-ok', 'run_command', { command: cmdReadOnly }),
      toolStep('call-cmd-mutate', 'run_command', { command: cmdMutateAndFail }),
      { chunks: [{ content: '核对完成' }] },
      toolStep('call-cmd-deny', 'run_command', { command: cmdReadOnly }),
    ]);
    cleanup(() => mock.close());

    const worker = spawnWorker({ cwd: workspace });
    cleanup(() => worker.close());

    const init = await worker.request('initialize', {
      version: 1,
      baseUrl: mock.baseUrl,
      model: 'fixture-model',
      cwd: workspace,
      permissionMode: 'manual',
      stateDir,
    });

    await worker.request('turn/start', { turnId: 'ev-turn-1', text: 'run checks' });
    const req1 = await worker.waitForEvent((e) => e.type === 'approval.requested');
    await worker.request('approval/resolve', { nativeRequestId: req1.nativeRequestId, decision: 'allow_once' });

    const req2 = await worker.waitForEvent(
      (e) => e.type === 'approval.requested' && e.nativeRequestId !== req1.nativeRequestId,
    );
    await worker.request('approval/resolve', { nativeRequestId: req2.nativeRequestId, decision: 'allow_once' });
    await worker.waitForEvent((e) => e.type === 'turn.completed' && e.turnId === 'ev-turn-1');

    const completed = worker.events.filter((e) => e.turnId === 'ev-turn-1' && e.type === 'tool.call.completed');
    assert.equal(completed.length, 3);

    // read_file never attaches commandEvidence.
    assert.equal(completed[0].toolName, 'read_file');
    assert.equal(Object.hasOwn(completed[0], 'commandEvidence'), false);

    // Approved read-only command: exitCode 0, unchanged digest.
    const ev1 = completed[1].commandEvidence;
    assert.equal(completed[1].toolName, 'run_command');
    assert.equal(completed[1].status, 'success');
    assert.equal(ev1?.version, 1);
    assert.equal(ev1?.exitCode, 0);
    assert.equal(ev1?.outcome, 'exited');
    assertSnapshotShape(ev1.before);
    assertSnapshotShape(ev1.after);
    assert.equal(ev1.before.digest, ev1.after.digest);

    // Approved mutating command with spoofed stdout and real exitCode 3.
    const ev2 = completed[2].commandEvidence;
    assert.equal(completed[2].toolName, 'run_command');
    assert.equal(completed[2].status, 'error');
    assert.equal(ev2?.version, 1);
    assert.equal(ev2?.exitCode, 3);
    assert.equal(ev2?.outcome, 'exited');
    assertSnapshotShape(ev2.before);
    assertSnapshotShape(ev2.after);
    assert.notEqual(ev2.before.digest, ev2.after.digest);

    // Model messages must NOT receive commandEvidence or snapshot digests.
    const allModelRequestsJson = JSON.stringify(mock.requests);
    assert.ok(!allModelRequestsJson.includes('commandEvidence'));
    assert.ok(!allModelRequestsJson.includes(ev1.before.digest));
    assert.ok(!allModelRequestsJson.includes(ev2.after.digest));

    // Checkpoint file must NOT store commandEvidence or snapshot digests.
    const ckptRaw = await readFile(path.join(stateDir, `${init.nativeSessionId}.json`), 'utf8');
    assert.ok(!ckptRaw.includes('commandEvidence'));
    assert.ok(!ckptRaw.includes(ev1.before.digest));
    assert.ok(!ckptRaw.includes(ev2.after.digest));

    // Denied run_command emits tool.call.completed WITHOUT commandEvidence.
    await worker.request('turn/start', { turnId: 'ev-turn-deny', text: 'denied run' });
    const req3 = await worker.waitForEvent((e) => e.type === 'approval.requested' && e.turnId === 'ev-turn-deny');
    await worker.request('approval/resolve', { nativeRequestId: req3.nativeRequestId, decision: 'deny' });
    await worker.waitForEvent((e) => e.type === 'turn.failed' && e.turnId === 'ev-turn-deny');
    const denyCompleted = worker.events.find(
      (e) => e.turnId === 'ev-turn-deny' && e.type === 'tool.call.completed',
    );
    assert.equal(denyCompleted?.status, 'error');
    assert.equal(Object.hasOwn(denyCompleted, 'commandEvidence'), false);

    await worker.close();

    // CLI --json denies manual run_command and emits no commandEvidence.
    const cliMock = await createModelFixture([
      toolStep('cli-deny-cmd', 'run_command', { command: cmdReadOnly }),
    ]);
    cleanup(() => cliMock.close());
    await assert.rejects(
      execFileAsync(NODE_BIN, [CLI_PATH, 'run', 'try cmd', '--mode', 'manual', '--json'], {
        cwd: workspace,
        windowsHide: true,
        timeout: 15_000,
        env: { ...process.env, HM_BASE_URL: cliMock.baseUrl, HM_MODEL: 'fixture-model' },
      }),
      (err) => {
        const lines = err.stdout.trim().split('\n').map((l) => JSON.parse(l));
        const toolDone = lines.find((e) => e.type === 'tool.call.completed');
        assert.equal(toolDone?.toolName, 'run_command');
        assert.equal(toolDone?.status, 'error');
        assert.equal(Object.hasOwn(toolDone, 'commandEvidence'), false);
        assert.equal(lines.at(-1)?.type, 'turn.failed');
        return err.code === 1;
      },
    );
  });

  it('preserves confirmed exit result and clears pendingSideEffect even if cancelled while waiting for after snapshot', async (t) => {
    const { workspace, stateDir, cleanup } = await createTempFixture(t, 'after-abort-');
    const mock = await createModelFixture([
      toolStep('cmd-fast-exit', 'run_command', { command: nodeCommand(`process.stdout.write('done\\n');`) }),
      { chunks: [{ content: 'unreachable' }] },
    ]);
    cleanup(() => mock.close());

    let snapCall = 0;
    let releaseAfterSnap;
    let afterSnapStartedResolve;
    const afterSnapStarted = new Promise((resolve) => {
      afterSnapStartedResolve = resolve;
    });

    const events = [];
    let session;
    session = new AgentSession(
      {
        baseUrl: mock.baseUrl,
        model: 'fixture-model',
        cwd: workspace,
        permissionMode: 'manual',
        stateDir,
        captureSnapshot: async (cwd, opts) => {
          snapCall += 1;
          if (snapCall === 1) {
            return captureWorkspaceSnapshot(cwd, opts);
          }
          // Second call is the post-command 'after' snapshot: signal test and wait until aborted/released.
          afterSnapStartedResolve();
          return await new Promise((resolve) => {
            const onAbort = () => resolve({ status: 'unavailable', fileCount: 0, reason: 'cancelled' });
            if (opts?.signal?.aborted) {
              onAbort();
              return;
            }
            opts?.signal?.addEventListener('abort', onAbort, { once: true });
            releaseAfterSnap = () => {
              opts?.signal?.removeEventListener('abort', onAbort);
              resolve({ status: 'unavailable', fileCount: 0, reason: 'snapshot_error' });
            };
          });
        },
      },
      (event) => {
        events.push(event);
        if (event.type === 'approval.requested') {
          session.resolve(event.nativeRequestId, 'allow_once');
        }
      },
    );
    cleanup(() => {
      releaseAfterSnap?.();
      session.close();
    });

    const turnPromise = session.start({ turnId: 'abort-after-exit', text: 'run fast cmd' });
    await afterSnapStarted;

    // By the time 'after' snapshot starts, the command exit is already confirmed and pendingSideEffect is cleared on disk.
    const midCkpt = JSON.parse(await readFile(path.join(stateDir, `${session.nativeSessionId}.json`), 'utf8'));
    assert.equal(midCkpt.pendingSideEffect, null);

    // Cancel the turn while waiting for the 'after' snapshot.
    assert.equal(session.cancel('abort-after-exit'), true);
    const terminal = await turnPromise;
    assert.equal(terminal.type, 'turn.cancelled');

    // Confirmed exitCode=0 and outcome='exited' MUST NOT be lost!
    const completed = events.find((e) => e.type === 'tool.call.completed');
    assert.equal(completed?.toolName, 'run_command');
    assert.equal(completed?.status, 'success');
    assert.equal(completed?.commandEvidence?.version, 1);
    assert.equal(completed?.commandEvidence?.exitCode, 0);
    assert.equal(completed?.commandEvidence?.outcome, 'exited');
    assert.equal(completed?.commandEvidence?.before?.status, 'complete');
    assert.equal(completed?.commandEvidence?.after?.status, 'unavailable');
    assert.equal(completed?.commandEvidence?.after?.reason, 'cancelled');
  });
});

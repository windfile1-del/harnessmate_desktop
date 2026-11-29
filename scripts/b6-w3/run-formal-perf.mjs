// Orchestrates formal B6-W3 performance runs against the packaged Windows x64 portable EXE:
// - 3x formal runs with --disable-gpu (b6-1, b6-2, b6-3) for apples-to-apples B2/B3/B4/B5 comparison
// - 1x separate default GPU run (b6-gpu-1) with correlated driver->runtime->commit->page->visible gap tracing
// - 1x short interactions check (b6-interactions.json)
// All data, user-data, workspaces, and caches stay strictly on D:/HarnessMate/b6-tmp/w3/.
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const exePath = process.argv[2] || 'D:/HarnessMate/b6-tmp/w3/HarnessMate-Desktop-B6-portable.exe';
const perfRoot = process.argv[3] || 'D:/HarnessMate/b6-tmp/w3/formal-performance';
const summaryOut = process.argv[4] || 'docs/plugin-decoupling-batch-6/reports/evidence/performance-summary.json';

if (!fs.existsSync(exePath)) {
  throw new Error(`Portable EXE not found: ${exePath}`);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const TASKKILL = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe');

function killTree(pid) {
  if (pid) {
    try {
      execFileSync(TASKKILL, ['/F', '/T', '/PID', String(pid)], { stdio: 'ignore' });
    } catch {
      try { process.kill(pid, 'SIGKILL'); } catch { /* ignore */ }
    }
  }
  try {
    execFileSync(TASKKILL, ['/F', '/T', '/IM', 'HarnessMate Desktop.exe'], { stdio: 'ignore' });
  } catch {
    // ignore
  }
}

async function waitForHealth(apiPort, cdpPort, timeoutMs = 90_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const [h, t] = await Promise.all([
        fetch(`http://127.0.0.1:${apiPort}/api/v1/health`),
        fetch(`http://127.0.0.1:${cdpPort}/json/list`),
      ]);
      if (h.ok && t.ok) {
        const list = await t.json();
        if (Array.isArray(list) && list.some((x) => x.type === 'page')) {
          return;
        }
      }
    } catch {
      // retry
    }
    await sleep(500);
  }
  throw new Error(`Timed out waiting for portable EXE health (api=${apiPort}, cdp=${cdpPort})`);
}

async function createReplayWorkspace(apiPort, wsDir) {
  fs.mkdirSync(wsDir, { recursive: true });
  fs.writeFileSync(path.join(wsDir, 'README.md'), '# Replay W3\n\nPerf workspace fixture.\n', 'utf8');
  const res = await fetch(`http://127.0.0.1:${apiPort}/api/v1/workspaces`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ rootPath: wsDir, name: 'Replay W3' }),
  });
  if (!res.ok) {
    throw new Error(`Failed to create Replay W3 workspace: ${res.status} ${await res.text()}`);
  }
}

async function runSingle({ runName, apiPort, cdpPort, disableGpu, includeInteractions = false }) {
  const runDir = path.join(perfRoot, runName);
  fs.rmSync(runDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  const dataDir = path.join(runDir, 'data');
  const userDataDir = path.join(runDir, 'user-data');
  const wsDir = path.join(runDir, 'workspace');
  const tempDir = path.join(runDir, 'temp');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(userDataDir, { recursive: true });
  fs.mkdirSync(wsDir, { recursive: true });
  fs.mkdirSync(tempDir, { recursive: true });

  const args = [`--remote-debugging-port=${cdpPort}`, `--user-data-dir=${userDataDir}`];
  if (disableGpu) args.push('--disable-gpu');

  console.log(`\n=== Launching ${runName} (api=${apiPort}, cdp=${cdpPort}, disableGpu=${disableGpu}) ===`);
  const child = spawn(exePath, args, {
    cwd: runDir,
    stdio: 'ignore',
    env: {
      ...process.env,
      HARNESSMATE_DATA_DIR: dataDir,
      HARNESSMATE_PORT: String(apiPort),
      TEMP: tempDir,
      TMP: tempDir,
    },
  });

  try {
    await waitForHealth(apiPort, cdpPort);
    await sleep(2500);
    await createReplayWorkspace(apiPort, wsDir);

    const outFile = path.join(runDir, 'raw.json');
    execFileSync(
      process.execPath,
      [path.resolve('scripts/b4-w3/performance.mjs'), String(apiPort), String(cdpPort), 'B6', outFile],
      { stdio: 'inherit' },
    );

    if (includeInteractions) {
      const interactOut = path.join(perfRoot, 'b6-interactions.json');
      execFileSync(
        process.execPath,
        [
          path.resolve('scripts/b4-w3/interactions.mjs'),
          String(apiPort),
          String(cdpPort),
          disableGpu ? 'disable-gpu' : 'default-gpu',
          interactOut,
        ],
        { stdio: 'inherit' },
      );
    }
  } finally {
    killTree(child.pid);
    await sleep(2500);
  }
}

await runSingle({ runName: 'b6-1', apiPort: 14911, cdpPort: 19321, disableGpu: true, includeInteractions: true });
await runSingle({ runName: 'b6-2', apiPort: 14912, cdpPort: 19322, disableGpu: true });
await runSingle({ runName: 'b6-3', apiPort: 14913, cdpPort: 19323, disableGpu: true });
await runSingle({ runName: 'b6-gpu-1', apiPort: 14914, cdpPort: 19324, disableGpu: false });

console.log('\n=== Summarizing B2 vs B3 vs B4 vs B5 vs B6 ===');
execFileSync(
  process.execPath,
  [
    path.resolve('scripts/b6-w3/summarize.mjs'),
    'D:/HarnessMate/b3-tmp/w3/formal-performance',
    'D:/HarnessMate/b4-tmp/w3/formal-performance',
    'D:/HarnessMate/b5-tmp/w3/formal-performance',
    perfRoot,
    summaryOut,
    path.join(perfRoot, 'b6-gpu-1'),
  ],
  { stdio: 'inherit' },
);

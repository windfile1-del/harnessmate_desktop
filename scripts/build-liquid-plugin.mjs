#!/usr/bin/env node
/**
 * Builds the independent external plugin `hm.plugin.liquid-studio` (shell + chat modules with
 * self-contained inline CSS) into `plugins/external/hm.plugin.liquid-studio/ui/`.
 *
 * Uses atomic staging + `.tmp` rename so HarnessMate's PluginDevWatcher never reads a partially
 * written bundle during live hot-reload.
 *
 * Usage:
 *   node scripts/build-liquid-plugin.mjs           # one-shot build
 *   node scripts/build-liquid-plugin.mjs --watch   # watch packages/web/src and hot-rebuild on save
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const webDir = path.join(repoRoot, 'packages', 'web');
const targetUiDir = path.join(repoRoot, 'plugins', 'external', 'hm.plugin.liquid-studio', 'ui');
const stageDir = process.env.HM_LIQUID_STAGE_DIR || 'D:/HarnessMate/b5-tmp/liquid-studio-stage';
const isWatch = process.argv.includes('--watch');

const TARGETS = [
  { name: 'shell', config: 'vite.liquid-studio.shell.config.ts', file: 'shell-module.mjs' },
  { name: 'chat', config: 'vite.liquid-studio.chat.config.ts', file: 'chat-module.mjs' },
];

function runViteBuild(target) {
  return new Promise((resolve, reject) => {
    fs.mkdirSync(stageDir, { recursive: true });
    const viteBin = path.join(webDir, 'node_modules', 'vite', 'bin', 'vite.js');
    const child = spawn(process.execPath, [viteBin, 'build', '--config', target.config], {
      cwd: webDir,
      stdio: 'inherit',
      env: {
        ...process.env,
        TEMP: path.dirname(stageDir),
        TMP: path.dirname(stageDir),
        HM_LIQUID_OUT_DIR: stageDir,
      },
    });
    child.on('error', reject);
    child.on('exit', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`Vite build (${target.name}) failed with exit code ${code}`));
    });
  });
}

const DOC_URL_SANITIZE_RE =
  /https:\/\/(github\.com\/(?:highlightjs|rehypejs|remarkjs|syntax-tree)\/|tailwindcss\.com\b)/g;

function atomicDeploy(fileName) {
  fs.mkdirSync(targetUiDir, { recursive: true });
  const src = path.join(stageDir, fileName);
  if (!fs.existsSync(src)) {
    throw new Error(`Expected staged output missing: ${src}`);
  }
  const content = fs.readFileSync(src, 'utf8').replace(DOC_URL_SANITIZE_RE, '$1');
  const dest = path.join(targetUiDir, fileName);
  const tmp = `${dest}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, content, 'utf8');
  fs.renameSync(tmp, dest);
  const kb = (fs.statSync(dest).size / 1024).toFixed(1);
  console.log(`[liquid-studio] deployed ${fileName} (${kb} kB) -> ${dest}`);
}

let building = false;
let pending = false;

async function buildAll(reason) {
  if (building) {
    pending = true;
    return;
  }
  building = true;
  const started = Date.now();
  console.log(`\n[liquid-studio] building external plugin${reason ? ` (${reason})` : ''}...`);
  try {
    await Promise.all(TARGETS.map((t) => runViteBuild(t)));
    for (const t of TARGETS) {
      atomicDeploy(t.file);
    }
    const elapsed = ((Date.now() - started) / 1000).toFixed(2);
    console.log(`[liquid-studio] ready in ${elapsed}s — HarnessMate dev watcher will auto hot-reload!`);
  } catch (err) {
    console.error(`[liquid-studio] build failed:`, err instanceof Error ? err.message : err);
    if (!isWatch) process.exitCode = 1;
  } finally {
    building = false;
    if (pending) {
      pending = false;
      void buildAll('queued changes');
    }
  }
}

await buildAll('initial');

if (isWatch) {
  const watchRoot = path.join(webDir, 'src');
  let timer = null;
  console.log(`[liquid-studio] watching ${watchRoot} for live edits (Ctrl+C to stop)...`);
  fs.watch(watchRoot, { recursive: true }, (_event, filename) => {
    const file = typeof filename === 'string' ? filename.replaceAll('\\', '/') : '';
    if (!file || file.endsWith('.tmp') || file.includes('__tests__')) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      void buildAll(file);
    }, 260);
  });
}

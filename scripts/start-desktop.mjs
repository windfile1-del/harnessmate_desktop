import { spawn, spawnSync } from 'node:child_process';
import { desktopInputs, desktopOutputs } from './desktop-fingerprint.mjs';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const temp = path.join(root, '.tmp', 'desktop-launch');
const electronDir = path.join(root, 'packages/electron');
const liquidId = 'hm.plugin.liquid-studio';
const liquidDir = path.join(root, 'plugins/external', liquidId);

function readJson(file) {
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : undefined;
}

function newestFileTime(directory) {
  let newest = 0;
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) newest = Math.max(newest, newestFileTime(file));
    if (entry.isFile()) newest = Math.max(newest, fs.statSync(file).mtimeMs);
  }
  return newest;
}

function isOlderThan(file, time) {
  return !fs.existsSync(file) || fs.statSync(file).mtimeMs < time;
}

function build(command, env) {
  const result = spawnSync(command, { cwd: root, env, shell: true, stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`构建失败：${command}`);
}

function assertPortFree(port) {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    const inUse = () => reject(new Error(`端口 ${port} 正在使用。如果旧版 HarnessMate 仍在运行，请从系统托盘退出后再双击脚本。`));
    server.once('error', (error) => {
      if (error.code === 'EADDRINUSE') return inUse();
      const socket = net.createConnection({ host: '127.0.0.1', port });
      socket.once('connect', () => { socket.destroy(); inUse(); });
      socket.once('error', () => reject(new Error(`无法监听端口 ${port}：${error.message}`)));
      socket.setTimeout(1000, () => socket.destroy(error));
    });
    server.listen(port, '127.0.0.1', () => server.close(resolve));
  });
}

try {
  const args = process.argv.slice(2);
  if (args.some((arg) => !['--rebuild', '--build-only', '--software-rendering'].includes(arg))) {
    throw new Error('用法：Start-HarnessMate.cmd [--rebuild] [--build-only] [--software-rendering]');
  }
  const rebuild = args.includes('--rebuild');
  const buildOnly = args.includes('--build-only');
  const electronArgs = args.includes('--software-rendering')
    ? ['--disable-gpu', '--disable-software-rasterizer', '--in-process-gpu', electronDir]
    : [electronDir];
  const dataDir = path.resolve(root, process.env.HARNESSMATE_DATA_DIR || path.join(os.homedir(), '.harnessmate-desktop'));
  const port = Number(readJson(path.join(dataDir, 'config.json'))?.port ?? process.env.HARNESSMATE_PORT ?? 4789);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('HarnessMate 后台端口配置无效。');
  if (!buildOnly && port !== 0) await assertPortFree(port);

  const profileKey = createHash('sha256').update(dataDir.toLowerCase()).digest('hex').slice(0, 16);
  const electronProfile = path.join(temp, 'electron', profileKey);
  const env = {
    ...process.env,
    TEMP: temp,
    TMP: temp,
    TMPDIR: temp,
    pnpm_config_verify_deps_before_run: 'false',
    HARNESSMATE_DEV: '0',
    HARNESSMATE_SOURCE_RUN: '1',
    HARNESSMATE_SOURCE_PROFILE: electronProfile,
    HARNESSMATE_PORT: String(port),
    HARNESSMATE_DATA_DIR: dataDir,
    HARNESSMATE_BUNDLES_DIR: path.join(root, 'packages/daemon/src/plugin-host/composition'),
    HM_LIQUID_STAGE_DIR: path.join(temp, 'liquid-studio'),
  };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.HARNESSMATE_SOURCE_RELOAD_PLUGIN;
  fs.mkdirSync(electronProfile, { recursive: true });
  let electron;
  try {
    electron = createRequire(path.join(electronDir, 'package.json'))('electron');
  } catch (error) {
    throw new Error('Electron 依赖尚未就绪，请在项目目录运行 pnpm install。', { cause: error });
  }

  const requiredBuilds = [
    'plugins/bundled/hm.plugin.v10-html-native/ui/index.html',
    'plugins/bundled/hm.plugin.v10-html-native/ui/module.mjs',
    'packages/daemon/dist/index.js', 'packages/web/dist/index.html', 'packages/electron/dist/main.js',
    'plugins/bundled/hm.plugin.shell-default/ui/module.mjs',
    'plugins/bundled/hm.plugin.chat-default/ui/module.mjs',
    'plugins/bundled/hm.plugin.requests-view-default/ui/module.mjs',
    'plugins/bundled/hm.plugin.agy-workbench-default/ui/index.html',
    'plugins/bundled/core.harness.codex/runtime/index.mjs',
  ];
  const buildStamp = path.join(temp, 'desktop-build.json');
  let previous;
  try { previous = readJson(buildStamp); } catch { /* incomplete stamp forces a clean check */ }
  const inputs = desktopInputs(root);
  const missing = () => requiredBuilds.filter(file => !fs.existsSync(path.join(root, file)));
  const shouldBuild = rebuild || previous?.id !== inputs.id || missing().length > 0 ||
    previous.outputs !== desktopOutputs(root);
  if (shouldBuild) {
    build('pnpm build', env);
    if (missing().length) throw new Error('构建后仍缺少产物：' + missing().join(', '));
    if (desktopInputs(root).id !== inputs.id) throw new Error('构建期间源码已变更，请重新运行启动器。');
    fs.writeFileSync(buildStamp, JSON.stringify({ ...inputs, outputs: desktopOutputs(root) }, null, 2));
  }
  env.HARNESSMATE_BUILD_ID = inputs.commit.slice(0, 12) + ' / ' + inputs.id.slice(0, 12);
  console.log('桌面构建 ' + env.HARNESSMATE_BUILD_ID + (shouldBuild ? ' · 已重新构建' : ' · 校验通过'));

  const links = readJson(path.join(dataDir, 'dev-plugins.json'));
  const linkedLiquid = Array.isArray(links) && links.some((entry) => entry?.id === liquidId &&
    typeof entry.dirPath === 'string' && path.relative(liquidDir, entry.dirPath) === '');
  if (linkedLiquid) {
    const sourceTime = newestFileTime(path.join(root, 'packages/web/src'));
    if (shouldBuild || ['chat-module.mjs', 'shell-module.mjs'].some((file) => isOlderThan(path.join(liquidDir, 'ui', file), sourceTime))) {
      build('pnpm build:liquid-plugin', env);
    }
    env.HARNESSMATE_SOURCE_RELOAD_PLUGIN = liquidId;
  }

  if (buildOnly) {
    console.log('构建检查通过，未启动桌面应用。');
    process.exit(0);
  }
  if (port !== 0) await assertPortFree(port);
  console.log(`正在启动 HarnessMate 桌面版（端口 ${port}）…`);
  const log = fs.openSync(path.join(electronProfile, 'startup.log'), 'w');
  try {
    const child = spawn(electron, electronArgs, { cwd: root, env, detached: true, stdio: ['ignore', log, log] });
    await new Promise((resolve, reject) => {
      child.once('spawn', resolve);
      child.once('error', reject);
    });
    child.unref();
  } finally {
    fs.closeSync(log);
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}

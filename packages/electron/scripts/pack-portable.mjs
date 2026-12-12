import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const electronRoot = path.resolve(__dirname, '..');
const requireFromElectron = createRequire(path.join(electronRoot, 'package.json'));

function parseArgs(argv) {
  let skipStage = false;
  let target = 'portable';
  let stageDir = process.env.HARNESSMATE_PACK_STAGE_DIR || '';
  let outputDir = path.join(electronRoot, 'release');
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--skip-stage') {
      skipStage = true;
    } else if (arg === '--target' && argv[i + 1]) {
      target = argv[++i];
      if (!['portable', 'nsis'].includes(target)) {
        throw new Error(`Unsupported target "${target}". Expected "portable" or "nsis".`);
      }
    } else if (arg === '--stage-dir' && argv[i + 1]) {
      stageDir = path.resolve(argv[++i]);
    } else if (arg === '--out-dir' && argv[i + 1]) {
      outputDir = path.resolve(argv[++i]);
    } else {
      throw new Error('Usage: node pack-portable.mjs [--target portable|nsis] [--skip-stage] [--stage-dir <dir>] [--out-dir <dir>]');
    }
  }
  if (!stageDir) {
    const defaultDriveD = process.platform === 'win32' && fs.existsSync('D:\\')
      ? 'D:\\HarnessMate\\tmp\\pack-portable-stage'
      : path.join(os.tmpdir(), 'harnessmate-pack-portable-stage');
    stageDir = defaultDriveD;
  }
  return { skipStage, target, stageDir: path.resolve(stageDir), outputDir: path.resolve(outputDir) };
}

function runOrThrow(command, args, options) {
  const result = spawnSync(command, args, { stdio: 'inherit', ...options });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`Command failed (${result.status}): ${command} ${args.join(' ')}`);
  }
}

const { skipStage, target, stageDir, outputDir } = parseArgs(process.argv.slice(2));
const pkg = JSON.parse(fs.readFileSync(path.join(electronRoot, 'package.json'), 'utf8'));

if (!skipStage) {
  runOrThrow(process.execPath, [path.join(__dirname, 'stage-bundle.mjs')], { cwd: electronRoot });
}

const requiredDirs = ['dist', 'resources', 'build'];
for (const dir of requiredDirs) {
  const full = path.join(electronRoot, dir);
  if (!fs.existsSync(full)) {
    throw new Error(`Missing required Electron directory: ${full}. Run pnpm build and stage first.`);
  }
}

const electronPkgPath = requireFromElectron.resolve('electron/package.json');
const electronPkg = JSON.parse(fs.readFileSync(electronPkgPath, 'utf8'));
const electronVersion = String(electronPkg.version || '').trim();
if (!electronVersion) {
  throw new Error(`Unable to determine installed Electron version from ${electronPkgPath}`);
}
const electronDistDir = path.join(path.dirname(electronPkgPath), 'dist');
if (!fs.existsSync(electronDistDir)) {
  throw new Error(`Missing Electron dist directory at ${electronDistDir}`);
}

const builderPkgPath = requireFromElectron.resolve('electron-builder/package.json');
const builderPkg = JSON.parse(fs.readFileSync(builderPkgPath, 'utf8'));
const builderBinRel = typeof builderPkg.bin === 'string' ? builderPkg.bin : builderPkg.bin?.['electron-builder'];
const builderCli = path.resolve(path.dirname(builderPkgPath), builderBinRel);

const isolatedAppDir = path.join(stageDir, 'app');
const isolatedTempDir = path.join(stageDir, 'tmp');
fs.rmSync(isolatedAppDir, { recursive: true, force: true });
fs.mkdirSync(isolatedAppDir, { recursive: true });
fs.mkdirSync(isolatedTempDir, { recursive: true });

// Copy compiled outputs and resources into a workspace-external directory with a
// dependency-free package.json so electron-builder skips pnpm monorepo scanning.
for (const dir of requiredDirs) {
  fs.cpSync(path.join(electronRoot, dir), path.join(isolatedAppDir, dir), { recursive: true });
}
fs.copyFileSync(
  path.join(electronRoot, 'electron-builder.yml'),
  path.join(isolatedAppDir, 'electron-builder.yml'),
);

const cleanManifest = {
  name: pkg.name,
  version: pkg.version,
  private: true,
  description: pkg.description,
  author: pkg.author,
  main: pkg.main,
};
fs.writeFileSync(path.join(isolatedAppDir, 'package.json'), JSON.stringify(cleanManifest, null, 2) + '\n');

console.log(`Packing Windows ${target} artifact in isolated directory: ${isolatedAppDir}`);
runOrThrow(
  process.execPath,
  [
    builderCli,
    '--win',
    target,
    '--x64',
    '--config',
    'electron-builder.yml',
    `-c.electronVersion=${electronVersion}`,
    `-c.electronDist=${electronDistDir}`,
  ],
  {
    cwd: isolatedAppDir,
    env: {
      ...process.env,
      TEMP: isolatedTempDir,
      TMP: isolatedTempDir,
      TMPDIR: isolatedTempDir,
      ELECTRON_BUILDER_ALLOW_UNRESOLVED_DEPENDENCIES: 'true',
    },
  },
);

const expectedExeName = target === 'nsis'
  ? `HarnessMate-Desktop-${pkg.version}-setup.exe`
  : `HarnessMate-Desktop-${pkg.version}-portable.exe`;
const stagedReleaseDir = path.join(isolatedAppDir, 'release');
const stagedExePath = path.join(stagedReleaseDir, expectedExeName);
if (!fs.existsSync(stagedExePath)) {
  throw new Error(`Expected ${target} artifact not found at ${stagedExePath}`);
}

fs.mkdirSync(outputDir, { recursive: true });
const finalExePath = path.join(outputDir, expectedExeName);
fs.copyFileSync(stagedExePath, finalExePath);

const stat = fs.statSync(finalExePath);
const sha256 = crypto.createHash('sha256').update(fs.readFileSync(finalExePath)).digest('hex');
console.log(`Windows ${target} artifact ready: ${finalExePath}`);
console.log(`Size: ${stat.size} bytes (${(stat.size / (1024 * 1024)).toFixed(2)} MiB)`);
console.log(`SHA-256: ${sha256}`);

#!/usr/bin/env node
/**
 * Builds a HarnessMate plugin hot-update package (directory or .zip) and drops it
 * into the desktop plugin inbox so the app auto-detects baseline compatibility
 * and lets the user apply it in one click.
 *
 * Usage:
 *   node scripts/publish-plugin-update.mjs --version 2026.12.29-3 --plugins hm.plugin.v10-html-native [--zip]
 *   Options:
 *     --version <ver>        Update release version (required, e.g. 2026.12.29-3)
 *     --plugins <id1,id2>    Comma-separated bundled plugin IDs (required)
 *     --base-dir <dir>       Baseline bundled-plugins dir (default: packages/electron/resources/bundled-plugins)
 *     --source-dir <dir>     Updated bundled-plugins dir (default: plugins/bundled)
 *     --out-dir <dir>        Inbox/output dir (default: ~/.harnessmate-desktop/plugin-inbox)
 *     --notes <text>         Optional human-readable release notes
 *     --zip                  Emit a single .zip archive instead of a folder
 *     --allow-large-ui       Allow ui/* files > 2 MiB (still fails > 4 MiB)
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const COMPAT_UI_BYTES = 2 * 1024 * 1024;
const MAX_UI_BYTES = 4 * 1024 * 1024;

function parseArgs(argv) {
  const args = {
    version: '',
    plugins: [],
    baseDir: path.join(repoRoot, 'packages', 'electron', 'resources', 'bundled-plugins'),
    sourceDir: path.join(repoRoot, 'plugins', 'bundled'),
    outDir: path.join(os.homedir(), '.harnessmate-desktop', 'plugin-inbox'),
    notes: '',
    zip: false,
    allowLargeUi: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--version' && argv[i + 1]) args.version = argv[++i];
    else if (a === '--plugins' && argv[i + 1]) args.plugins = argv[++i].split(',').map((s) => s.trim()).filter(Boolean);
    else if (a === '--base-dir' && argv[i + 1]) args.baseDir = path.resolve(argv[++i]);
    else if (a === '--source-dir' && argv[i + 1]) args.sourceDir = path.resolve(argv[++i]);
    else if (a === '--out-dir' && argv[i + 1]) args.outDir = path.resolve(argv[++i]);
    else if (a === '--notes' && argv[i + 1]) args.notes = argv[++i];
    else if (a === '--zip') args.zip = true;
    else if (a === '--allow-large-ui') args.allowLargeUi = true;
    else throw new Error(`Unknown argument: ${a}`);
  }
  if (!args.version || !/^[-+0-9a-zA-Z._]{1,64}$/.test(args.version)) {
    throw new Error('Required: --version <ver>');
  }
  if (args.plugins.length === 0) {
    throw new Error('Required: --plugins <id1,id2>');
  }
  return args;
}

function readPackageFiles(dir) {
  const files = new Map();
  const root = fs.realpathSync(dir);
  const walk = (cur, prefix) => {
    for (const ent of fs.readdirSync(cur, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (!prefix && ['.harnessmate-active.json', '.revisions'].includes(ent.name)) continue;
      const full = path.join(cur, ent.name);
      const rel = prefix ? `${prefix}/${ent.name}` : ent.name;
      if (ent.isDirectory()) walk(full, rel);
      else if (ent.isFile()) files.set(rel, fs.readFileSync(full));
      else throw new Error(`Unsupported entry in ${dir}: ${rel}`);
    }
  };
  walk(root, '');
  return files;
}

function hashFilesCanonical(files) {
  const hash = crypto.createHash('sha256');
  const sorted = [...files.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  for (const [name, buf] of sorted) {
    hash.update(JSON.stringify([name, buf.length]));
    hash.update(buf);
  }
  return hash.digest('hex');
}

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let j = 0; j < 8; j += 1) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[i] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) c = (CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8)) >>> 0;
  return (c ^ 0xffffffff) >>> 0;
}

function writeZip(files, outPath) {
  const sorted = [...files.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const [name, data] of sorted) {
    const nameBuf = Buffer.from(name, 'utf8');
    const sum = crc32(data);
    const deflated = zlib.deflateRawSync(data, { level: 6 });
    const useDeflate = deflated.length < data.length;
    const payload = useDeflate ? deflated : data;
    const method = useDeflate ? 8 : 0;

    const loc = Buffer.alloc(30);
    loc.writeUInt32LE(0x04034b50, 0);
    loc.writeUInt16LE(20, 4);
    loc.writeUInt16LE(0x0800, 6);
    loc.writeUInt16LE(method, 8);
    loc.writeUInt32LE(sum, 14);
    loc.writeUInt32LE(payload.length, 18);
    loc.writeUInt32LE(data.length, 22);
    loc.writeUInt16LE(nameBuf.length, 26);
    locals.push(loc, nameBuf, payload);

    const cen = Buffer.alloc(46);
    cen.writeUInt32LE(0x02014b50, 0);
    cen.writeUInt16LE(20, 4);
    cen.writeUInt16LE(20, 6);
    cen.writeUInt16LE(0x0800, 8);
    cen.writeUInt16LE(method, 10);
    cen.writeUInt32LE(sum, 16);
    cen.writeUInt32LE(payload.length, 20);
    cen.writeUInt32LE(data.length, 24);
    cen.writeUInt16LE(nameBuf.length, 28);
    cen.writeUInt32LE(offset, 42);
    centrals.push(cen, nameBuf);
    offset += loc.length + nameBuf.length + payload.length;
  }
  const cenBuf = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(sorted.length, 8);
  eocd.writeUInt16LE(sorted.length, 10);
  eocd.writeUInt32LE(cenBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  const tmp = `${outPath}.${crypto.randomUUID()}.tmp`;
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(tmp, Buffer.concat([...locals, cenBuf, eocd]), { flag: 'wx' });
  fs.renameSync(tmp, outPath);
}

const args = parseArgs(process.argv.slice(2));
const rootPkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
const pluginApiPkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'packages', 'plugin-api', 'package.json'), 'utf8'));

const updateEntries = [];
const allFiles = new Map();

for (const id of args.plugins) {
  const baseDir = path.join(args.baseDir, id);
  const srcDir = path.join(args.sourceDir, id);
  if (!fs.existsSync(baseDir)) throw new Error(`Baseline plugin dir not found: ${baseDir}`);
  if (!fs.existsSync(srcDir)) throw new Error(`Source plugin dir not found: ${srcDir}`);

  const baseFiles = readPackageFiles(baseDir);
  const srcFiles = readPackageFiles(srcDir);
  const from = hashFilesCanonical(baseFiles);
  const to = hashFilesCanonical(srcFiles);

  // Enforce UI asset budgets before emitting an update package.
  for (const [rel, buf] of srcFiles) {
    if (!/^ui\//i.test(rel)) continue;
    if (buf.length > MAX_UI_BYTES) {
      throw new Error(`${id}/${rel} is ${(buf.length / (1024 * 1024)).toFixed(2)} MiB (> 4 MiB host limit)`);
    }
    if (buf.length > COMPAT_UI_BYTES && !args.allowLargeUi) {
      throw new Error(`${id}/${rel} is ${(buf.length / (1024 * 1024)).toFixed(2)} MiB (> 2 MiB compat limit). Pass --allow-large-ui to override.`);
    }
    if (buf.length > COMPAT_UI_BYTES) {
      console.warn(`[WARN] ${id}/${rel} is ${(buf.length / (1024 * 1024)).toFixed(2)} MiB (> 2 MiB compat limit)`);
    }
  }

  updateEntries.push({ id, from, to });
  for (const [rel, buf] of srcFiles) {
    allFiles.set(`${id}/${rel}`, buf);
  }
}

const manifest = {
  format: 1,
  version: args.version,
  targetHostVersion: `^${rootPkg.version}`,
  pluginApiVersion: `^${pluginApiPkg.version || '4.0.0'}`,
  createdAt: new Date().toISOString(),
  ...(args.notes ? { notes: args.notes } : {}),
  plugins: updateEntries,
};
allFiles.set('harnessmate-update.json', Buffer.from(JSON.stringify(manifest, null, 2) + '\n'));

fs.mkdirSync(args.outDir, { recursive: true });
if (args.zip) {
  const outZip = path.join(args.outDir, `${args.version}.zip`);
  writeZip(allFiles, outZip);
  console.log(`Published ZIP update package: ${outZip}`);
} else {
  const staging = path.join(args.outDir, `.staging-${args.version}-${crypto.randomUUID()}`);
  const finalDir = path.join(args.outDir, args.version);
  try {
    for (const [rel, buf] of allFiles) {
      const dest = path.join(staging, rel);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, buf, { flag: 'wx' });
    }
    fs.rmSync(finalDir, { recursive: true, force: true });
    fs.renameSync(staging, finalDir);
    console.log(`Published directory update package: ${finalDir}`);
  } catch (err) {
    fs.rmSync(staging, { recursive: true, force: true });
    throw err;
  }
}
console.log(JSON.stringify({ version: args.version, plugins: updateEntries }, null, 2));

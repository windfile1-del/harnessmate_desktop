import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(path.join(root, 'packages/electron/package.json'));
const { build } = require('esbuild');

const banner = {
  js: 'import { createRequire as __createRequire } from "node:module"; const require = __createRequire(import.meta.url);',
};

// 1. Build developer-tools (isolated bundled plugin) + testing helper + UI copies
const devToolsOut = path.join(root, 'plugins/bundled/hm.plugin.developer-tools/runtime');
fs.mkdirSync(devToolsOut, { recursive: true });
await build({
  entryPoints: [path.join(root, 'packages/daemon/src/plugins/developer-tools/index.ts')],
  outfile: path.join(devToolsOut, 'index.mjs'),
  platform: 'node',
  target: 'node22',
  format: 'esm',
  banner,
  bundle: true,
  external: ['node:*'],
  logLevel: 'warning',
});
await build({
  entryPoints: [path.join(root, 'packages/plugin-sdk/src/testing.ts')],
  outfile: path.join(devToolsOut, 'plugin-sdk-testing.mjs'),
  platform: 'node',
  target: 'node22',
  format: 'esm',
  banner,
  bundle: true,
  external: ['node:*'],
  logLevel: 'warning',
});
fs.copyFileSync(
  path.join(root, 'docs/plugin-api/ai-builder-context.md'),
  path.join(devToolsOut, 'ai-builder-context.md'),
);
for (const id of ['management-default', 'developer-tools']) {
  const dir = path.join(root, 'plugins/bundled/hm.plugin.' + id);
  fs.mkdirSync(path.join(dir, 'ui'), { recursive: true });
  fs.copyFileSync(path.join(dir, 'view.html'), path.join(dir, 'ui/index.html'));
}

// 2. Build all ordinary bundled in-process plugin runtime entries -> plugins/bundled/<id>/runtime/index.mjs
const entriesDir = path.join(root, 'packages/daemon/src/plugins/bundled-entries');
const entryFiles = fs
  .readdirSync(entriesDir)
  .filter((name) => name.endsWith('.ts') && !name.startsWith('_'))
  .sort();

const entryPoints = {};
for (const file of entryFiles) {
  const pluginId = file.replace(/\.ts$/, '');
  const outDir = path.join(root, 'plugins/bundled', pluginId, 'runtime');
  fs.mkdirSync(outDir, { recursive: true });
  entryPoints[path.join(pluginId, 'runtime', 'index')] = path.join(entriesDir, file);
}

await build({
  entryPoints,
  outdir: path.join(root, 'plugins/bundled'),
  outExtension: { '.js': '.mjs' },
  platform: 'node',
  target: 'node22',
  format: 'esm',
  banner,
  bundle: true,
  external: ['node:*', 'node-pty'],
  logLevel: 'warning',
});

console.log(`Built ${entryFiles.length} bundled plugin runtime entries + developer-tools.`);

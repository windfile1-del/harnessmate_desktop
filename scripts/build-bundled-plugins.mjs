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

const FORBIDDEN_PLUGIN_MODULES = [
  '/tests/support/',
  '/db/sqlite.',
  '/db/sqlite-view.',
  '/db/approval-queries.',
];

const FORBIDDEN_PLUGIN_CONTENT_PATTERNS = [
  { id: 'symbol:HarnessMateStoreView', pattern: /\bHarnessMateStoreView\b/ },
  { id: 'symbol:HarnessMateStore', pattern: /\bHarnessMateStore\b/ },
  { id: 'symbol:getStoreViewFromKernelDb', pattern: /\bgetStoreViewFromKernelDb\b/ },
  { id: 'symbol:openTestStore', pattern: /\bopenTestStore\b/ },
];

// 1. Build developer-tools (isolated bundled plugin) + testing helper + UI copies
const devToolsOut = path.join(root, 'plugins/bundled/hm.plugin.developer-tools/runtime');
fs.mkdirSync(devToolsOut, { recursive: true });
const devToolsBuild = await build({
  entryPoints: [path.join(root, 'packages/daemon/src/plugins/developer-tools/index.ts')],
  outfile: path.join(devToolsOut, 'index.mjs'),
  platform: 'node',
  target: 'node22',
  format: 'esm',
  banner,
  bundle: true,
  metafile: true,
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

const bundledBuild = await build({
  entryPoints,
  outdir: path.join(root, 'plugins/bundled'),
  outExtension: { '.js': '.mjs' },
  platform: 'node',
  target: 'node22',
  format: 'esm',
  banner,
  bundle: true,
  metafile: true,
  external: ['node:*', 'node-pty'],
  logLevel: 'warning',
});

// Audit all emitted production plugin bundles: zero test-support or monolithic store/view reachability
const pluginAuditViolations = [];
const pluginBundleReports = {};

function auditBuildOutputs(metafile) {
  for (const [outRel, info] of Object.entries(metafile?.outputs ?? {})) {
    const normalizedOut = outRel.replaceAll('\\', '/');
    const inputs = Object.keys(info.inputs ?? {}).map((p) => p.replaceAll('\\', '/'));
    const fullOutPath = path.resolve(root, outRel);
    const code = fs.existsSync(fullOutPath) ? fs.readFileSync(fullOutPath, 'utf8') : '';
    const bundleViolations = [];
    for (const inp of inputs) {
      for (const forbidden of FORBIDDEN_PLUGIN_MODULES) {
        if (inp.includes(forbidden)) {
          bundleViolations.push({ kind: 'module_path', input: inp, forbidden });
        }
      }
    }
    for (const rule of FORBIDDEN_PLUGIN_CONTENT_PATTERNS) {
      const m = code.match(rule.pattern);
      if (m) {
        bundleViolations.push({ kind: 'bundle_content', rule: rule.id, sample: m[0] });
      }
    }
    if (bundleViolations.length > 0) {
      pluginAuditViolations.push({ output: normalizedOut, violations: bundleViolations });
    }
    pluginBundleReports[normalizedOut] = {
      bytes: info.bytes,
      inputCount: inputs.length,
      inputs,
    };
  }
}

auditBuildOutputs(devToolsBuild.metafile);
auditBuildOutputs(bundledBuild.metafile);

if (pluginAuditViolations.length > 0) {
  throw new Error(
    `Bundled production plugin(s) failed forbidden-module/content audit:\n${pluginAuditViolations
      .map(
        (item) =>
          `  - ${item.output}:\n` +
          item.violations
            .map((v) =>
              v.kind === 'module_path'
                ? `      [module] ${v.input} (matched ${v.forbidden})`
                : `      [content] ${v.rule}: "${v.sample}"`,
            )
            .join('\n'),
      )
      .join('\n')}`,
  );
}

const metaOutDir = path.join(root, 'packages/daemon/dist');
fs.mkdirSync(metaOutDir, { recursive: true });
fs.writeFileSync(
  path.join(metaOutDir, 'bundled-plugins-metafile.json'),
  JSON.stringify(
    {
      generatedAt: new Date().toISOString(),
      pluginCount: Object.keys(pluginBundleReports).length,
      forbiddenModulesChecked: FORBIDDEN_PLUGIN_MODULES,
      forbiddenContentChecked: FORBIDDEN_PLUGIN_CONTENT_PATTERNS.map((r) => r.id),
      violations: [],
      bundles: pluginBundleReports,
    },
    null,
    2,
  ),
);

console.log(`Built & audited ${entryFiles.length} bundled plugin runtime entries + developer-tools.`);

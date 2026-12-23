import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(path.join(root, 'packages/electron/package.json'));
const { build } = require('esbuild');

// Mirror the release output layout in a private directory for fresh packaging tests.
const args = process.argv.slice(2);
if (args.length && (args.length !== 2 || args[0] !== '--output-root' || !args[1])) {
  throw new Error('Usage: node build-bundled-plugins.mjs [--output-root <directory>]');
}
const outputRoot = args.length ? path.resolve(args[1]) : root;
const bundledOutDir = path.join(outputRoot, 'plugins/bundled');
// A verification build must use current workspace contracts without overwriting production dist.
const stagedAliases = outputRoot === root ? undefined : {
  '@harnessmate/protocol': path.join(root, 'packages/protocol/src/index.ts'),
  '@harnessmate/plugin-api': path.join(root, 'packages/plugin-api/src/index.ts'),
};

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
const devToolsOut = path.join(bundledOutDir, 'hm.plugin.developer-tools/runtime');
fs.mkdirSync(devToolsOut, { recursive: true });
const devToolsBuild = await build({
  absWorkingDir: root,
  entryPoints: [path.join(root, 'packages/daemon/src/plugins/developer-tools/index.ts')],
  outfile: path.join(devToolsOut, 'index.mjs'),
  platform: 'node',
  target: 'node22',
  format: 'esm',
  banner,
  bundle: true,
  alias: stagedAliases,
  metafile: true,
  external: ['node:*'],
  logLevel: 'warning',
});
await build({
  absWorkingDir: root,
  entryPoints: [path.join(root, 'packages/plugin-sdk/src/testing.ts')],
  outfile: path.join(devToolsOut, 'plugin-sdk-testing.mjs'),
  platform: 'node',
  target: 'node22',
  format: 'esm',
  banner,
  bundle: true,
  alias: stagedAliases,
  external: ['node:*'],
  logLevel: 'warning',
});
fs.copyFileSync(
  path.join(root, 'docs/plugin-api/ai-builder-context.md'),
  path.join(devToolsOut, 'ai-builder-context.md'),
);
for (const id of ['management-default', 'developer-tools']) {
  const source = path.join(root, 'plugins/bundled/hm.plugin.' + id, 'view.html');
  const output = path.join(bundledOutDir, 'hm.plugin.' + id, 'ui');
  fs.mkdirSync(output, { recursive: true });
  fs.copyFileSync(source, path.join(output, 'index.html'));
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
  const outDir = path.join(bundledOutDir, pluginId, 'runtime');
  fs.mkdirSync(outDir, { recursive: true });
  entryPoints[path.join(pluginId, 'runtime', 'index')] = path.join(entriesDir, file);
}

if (process.platform === 'win32') {
  const framework = path.join(process.env.SystemRoot, 'Microsoft.NET', 'Framework64', 'v4.0.30319');
  const out = path.join(bundledOutDir, 'hm.plugin.computer-use/runtime/WindowAgent.exe');
  execFileSync(path.join(framework, 'csc.exe'), [
    '/nologo', '/target:winexe', '/codepage:65001', '/optimize+', '/out:' + out,
    '/r:System.Windows.Forms.dll', '/r:System.Drawing.dll', '/r:System.Web.Extensions.dll',
    ...['UIAutomationClient', 'UIAutomationTypes', 'WindowsBase'].map(name => '/r:' + path.join(framework, 'WPF', name + '.dll')),
    path.join(root, 'packages/daemon/src/plugins/interaction/WindowAgent.cs'),
  ], { stdio: 'inherit', windowsHide: true });
}

const bundledBuild = await build({
  absWorkingDir: root,
  entryPoints,
  outdir: bundledOutDir,
  outExtension: { '.js': '.mjs' },
  platform: 'node',
  target: 'node22',
  format: 'esm',
  banner,
  bundle: true,
  alias: stagedAliases,
  metafile: true,
  external: ['node:*', 'node-pty'],
  logLevel: 'warning',
});

// Audit all emitted production plugin bundles: zero test-support or monolithic store/view reachability
const pluginAuditViolations = [];
const pluginBundleReports = {};

function auditBuildOutputs(metafile) {
  const outputs = Object.entries(metafile?.outputs ?? {});
  if (outputs.length === 0) throw new Error('Bundled plugins build returned no esbuild outputs');
  for (const [outRel, info] of outputs) {
    const fullOutPath = path.resolve(root, outRel);
    const normalizedOut = path.relative(outputRoot, fullOutPath).replaceAll('\\', '/');
    const inputs = Object.keys(info.inputs ?? {}).map((p) => p.replaceAll('\\', '/'));
    // Missing output is an audit failure, never a reason to silently scan an empty string.
    const code = fs.readFileSync(fullOutPath, 'utf8');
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

const metaOutDir = path.join(outputRoot, 'packages/daemon/dist');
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

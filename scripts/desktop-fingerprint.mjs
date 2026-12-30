import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const packages = ['daemon', 'web', 'electron', 'plugin-api', 'plugin-sdk', 'protocol'];

function digest(root, entries, include = () => true) {
  const hash = createHash('sha256');
  function visit(name) {
    const file = path.join(root, name);
    if (!fs.existsSync(file)) return;
    if (fs.statSync(file).isDirectory()) {
      for (const child of fs.readdirSync(file, { withFileTypes: true }).sort((a,b) => a.name.localeCompare(b.name, 'en'))) {
        if (!child.isSymbolicLink() && child.name !== 'node_modules') visit(name + '/' + child.name);
      }
    } else if (include(name)) {
      const bytes = fs.readFileSync(file);
      hash.update(JSON.stringify([name, bytes.length])).update(bytes);
    }
  }
  for (const entry of entries) visit(entry);
  return hash.digest('hex');
}

export function desktopInputs(root) {
  const git = spawnSync('git', ['rev-parse', '--verify', 'HEAD'], { cwd: root, encoding: 'utf8', windowsHide: true });
  const commit = git.status === 0 ? git.stdout.trim() : 'unversioned';
  const modules = Object.fromEntries(packages.map(name => {
    const dir = 'packages/' + name;
    const files = ['src', 'package.json', 'tsconfig.json', 'public', 'index.html'];
    if (name === 'web') files.push(...fs.readdirSync(path.join(root, dir)).filter(f => /^vite.*\.ts$/.test(f)).sort());
    if (name === 'daemon') files.push('scripts/copy-runtime-assets.mjs');
    return [name, digest(root, files.map(file => dir + '/' + file))];
  }));
  const input = {
    commit, node: process.versions.node, platform: process.platform + '-' + process.arch,
    lock: digest(root, ['pnpm-lock.yaml']),
    build: digest(root, ['package.json', 'pnpm-workspace.yaml', 'tsconfig.base.json', 'scripts/start-desktop.mjs',
      'scripts/desktop-fingerprint.mjs', 'scripts/build-bundled-plugins.mjs', 'scripts/watch-plugins.mjs',
      'packages/hm-cli/src', 'docs/plugin-api/ai-builder-context.md']),
    modules,
    bundled: digest(root, ['plugins/bundled'], file => !/\/(ui|runtime)\//.test(file)),
  };
  return { ...input, id: createHash('sha256').update(JSON.stringify(input)).digest('hex') };
}

export function desktopOutputs(root) {
  return digest(root, [...packages.map(name => 'packages/' + name + '/dist'), 'plugins/bundled'],
    file => !file.startsWith('plugins/') || /\/(ui|runtime)\//.test(file));
}

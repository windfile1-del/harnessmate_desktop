import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

const ui = {
  'hm.plugin.v10-html-native': ['v10-native', 'v10-native.module'],
  'hm.plugin.chat-default': ['chat', 'chat.module'],
  'hm.plugin.requests-view-default': ['requests', 'requests.module'],
  'hm.plugin.agy-workbench-default': ['agy'],
  'hm.plugin.management-default': ['management'],
  'hm.plugin.developer-tools': ['developer-tools'],
  'core.remote-mobile': ['remote'],
  'hm.plugin.web-use': ['interaction'],
  'hm.plugin.computer-use': ['interaction'],
};
const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const metadata = 'packages/daemon/dist/bundled-plugins-metafile.json';
const normalize = file => file.replaceAll('\\', '/');

export function affectedPlugins(files, bundles) {
  const ids = new Set();
  for (const name of files) {
    const file = normalize(name);
    const plugin = /^plugins\/bundled\/([a-z0-9][a-z0-9._-]*)\//.exec(file)?.[1];
    if (plugin) ids.add(plugin);
    const frontend = /^packages\/web\/src\/plugins\/([^/]+)\//.exec(file)?.[1];
    if (frontend) {
      const matches = Object.keys(ui).filter(id => id.endsWith('.' + frontend) || id.endsWith('.' + frontend + '-default')
        || (frontend === 'interaction' && ui[id].includes('interaction')));
      for (const id of matches) ids.add(id);
    } else if (file.startsWith('packages/web/src/components/')) {
      for (const id of Object.keys(ui)) ids.add(id);
    }
    if (file.startsWith('packages/hm-cli/src/')) ids.add('core.harness.hm');
    if (file.startsWith('packages/daemon/src/plugins/developer-tools/')) ids.add('hm.plugin.developer-tools');
    if (file.endsWith('/WindowAgent.cs')) ids.add('hm.plugin.computer-use');
    for (const [output, info] of Object.entries(bundles)) {
      if (info.inputs.includes(file)) ids.add(output.split('/')[2]);
    }
  }
  return [...ids].sort();
}

function run(cwd, env, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { cwd, env, windowsHide: true, stdio: 'inherit' });
    child.once('error', reject);
    child.once('exit', code => code === 0 ? resolve() : reject(new Error('插件构建失败，保留原版本')));
  });
}

export async function buildPlugins(root, out, ids, env) {
  const web = path.join(root, 'packages/web');
  const require = createRequire(path.join(web, 'package.json'));
  for (const id of ids) {
    if (!/^[a-z0-9][a-z0-9._-]{0,95}$/.test(id)) throw new Error('无效插件名');
    const relative = path.join('plugins/bundled', id);
    const source = path.join(root, relative);
    if (!fs.lstatSync(source).isDirectory()) throw new Error('缺少插件目录 ' + id);
    fs.cpSync(source, path.join(out, relative), { recursive: true, filter(file) {
      if (fs.lstatSync(file).isSymbolicLink()) throw new Error('插件不能包含链接 ' + file);
      return true;
    } });
  }
  await run(root, env, ['scripts/build-bundled-plugins.mjs', '--output-root', out, '--only', ids.join(',')]);
  for (const id of ids) {
    for (const config of ui[id] ?? []) {
      const vite = path.join(path.dirname(require.resolve('vite/package.json')), 'bin/vite.js');
      await run(web, env, [vite, 'build', '--config', 'vite.' + config + '.config.ts',
        '--outDir', path.join(out, 'plugins/bundled', id, 'ui'), '--logLevel', 'warn',
        ...(config === 'interaction' ? ['--mode', id.slice('hm.plugin.'.length)] : [])]);
    }
  }
  return read(path.join(out, metadata)).bundles;
}

export function watchPlugins(root, env) {
  const directory = env.HARNESSMATE_PLUGIN_DEV_DIR;
  const bundles = read(path.join(root, metadata)).bundles;
  const watchers = [];
  const files = new Set();
  const retry = new Set();
  let building = false, stopped = false, timer, receipt;
  // Only discard the unique build directory created for this launch.
  const cleanup = () => {
    const parent = path.resolve(root, '.tmp/desktop-launch');
    if (path.dirname(directory) !== parent || !/^plugin-watch-[a-zA-Z0-9]{6}$/.test(path.basename(directory))) return;
    try {
      if (fs.realpathSync(directory) === path.join(fs.realpathSync(parent), path.basename(directory))) {
        fs.rmSync(directory, { recursive: true, force: true, maxRetries: 3 });
      }
    } catch (error) { console.warn('开发产物仍在使用，已保留', directory, error.message); }
  };
  const schedule = () => {
    clearTimeout(timer);
    if (!building && !stopped && files.size) timer = setTimeout(flush, 350);
  };
  const flush = async () => {
    const changes = [...files];
    files.clear();
    const affected = affectedPlugins(changes, bundles);
    if (!affected.length) {
      console.warn('没有匹配的插件产物，请检查是否需要重启宿主', changes);
      return;
    }
    for (const id of affected) retry.add(id);
    const ids = [...retry];
    const revision = randomUUID();
    const out = path.join(directory, revision);
    building = true;
    console.log('正在更新插件', ids.join(', '));
    try {
      const inputs = await buildPlugins(root, out, ids, env);
      if (stopped) return cleanup();
      Object.assign(bundles, inputs);
      const tmp = path.join(directory, 'request.tmp');
      fs.writeFileSync(tmp, JSON.stringify({ revision, ids }));
      fs.renameSync(tmp, path.join(directory, 'request.json'));
      const file = path.join(directory, 'result.json');
      let ticks = 0;
      receipt = setInterval(() => {
        if (++ticks === 20) console.log('正在等待宿主切换版本，有活动轮次时将延后更新');
        if (!fs.existsSync(file)) return;
        clearInterval(receipt);
        receipt = undefined;
        try {
          const result = read(file);
          fs.unlinkSync(file);
          if (result.revision !== revision) throw new Error('开发版本回执不匹配');
          if (!['applied', 'unchanged'].includes(result.result)) throw new Error(result.result);
          console.log(result.result === 'applied' ? '插件热重载完成' : '产物无变化', ids.join(', '));
          retry.clear();
        } catch (error) { console.error(error); }
        building = false;
        schedule();
      }, 250);
    } catch (error) {
      console.error(error);
      building = false;
      if (stopped) return cleanup();
      schedule();
    }
  };
  for (const base of ['packages/daemon/src', 'packages/hm-cli/src', 'packages/web/src', 'plugins/bundled']) {
    const watcher = fs.watch(path.join(root, base), { recursive: true }, (_, name) => {
      if (!name || /(?:\.tmp|\.swp|~)$/.test(name)) return;
      files.add(base + '/' + normalize(name));
      schedule();
    });
    watcher.on('error', error => console.error('插件监听失败', base, error));
    watchers.push(watcher);
  }
  console.log('正在监听预装插件修改。退出桌面应用后停止监听。');
  return () => {
    stopped = true;
    clearTimeout(timer);
    clearInterval(receipt);
    for (const watcher of watchers) watcher.close();
    if (!building || receipt) cleanup();
  };
}

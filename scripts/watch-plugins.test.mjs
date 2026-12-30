import test from 'node:test';
import assert from 'node:assert/strict';
import { affectedPlugins } from './watch-plugins.mjs';

const shared = 'packages/daemon/src/harnesses/process.ts';
const bundles = {
  'plugins/bundled/core.a/runtime/index.mjs': { inputs: [shared, 'packages/daemon/src/core/a.ts'] },
  'plugins/bundled/core.b/runtime/index.mjs': { inputs: [shared] },
};

test('rebuilds every consumer once, including Windows paths and mixed UI edits', () => {
  assert.deepEqual(affectedPlugins([shared.replaceAll('/', '\\'), 'plugins/bundled/core.a/panel.html',
    'packages/web/src/plugins/v10-html-native/Room.tsx'], bundles),
    ['core.a', 'core.b', 'hm.plugin.v10-html-native']);
  assert.deepEqual(affectedPlugins(['packages/daemon/src/core/a.ts'], bundles), ['core.a']);
  assert.deepEqual(affectedPlugins(['packages/daemon/src/server/app.ts'], bundles), []);
});

test('finds plugin UIs that do not use their package name and the HM worker', () => {
  assert.deepEqual(affectedPlugins(['packages/web/src/plugins/management/Settings.tsx',
    'packages/web/src/plugins/remote-mobile/module.tsx', 'packages/hm-cli/src/engine.mjs'], {}),
    ['core.harness.hm', 'core.remote-mobile', 'hm.plugin.management-default']);
});

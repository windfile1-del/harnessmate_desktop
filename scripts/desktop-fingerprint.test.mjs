import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { desktopInputs, desktopOutputs } from './desktop-fingerprint.mjs';

test('desktop build identity tracks source content, deletion, lockfile and generated assets independently', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'desktop-identity-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const put = (name, value) => {
    const file = path.join(dir, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, value);
    fs.utimesSync(file, 1, 1);
    return file;
  };
  put('packages/web/src/index.ts', 'a');
  const base = desktopInputs(dir);
  put('packages/web/src/index.ts', 'b');
  assert.notEqual(desktopInputs(dir).modules.web, base.modules.web);
  const driver = put('packages/daemon/src/driver.ts', 'cli');
  const before = desktopInputs(dir);
  fs.unlinkSync(driver);
  assert.notEqual(desktopInputs(dir).modules.daemon, before.modules.daemon);
  put('pnpm-lock.yaml', 'updated');
  assert.notEqual(desktopInputs(dir).lock, before.lock);
  put('plugins/bundled/sample/harnessmate-plugin.json', '{}');
  const inputs = desktopInputs(dir);
  const outputs = desktopOutputs(dir);
  put('plugins/bundled/sample/runtime/index.mjs', 'runtime');
  assert.equal(desktopInputs(dir).id, inputs.id);
  assert.notEqual(desktopOutputs(dir), outputs);
  put('plugins/bundled/sample/harnessmate-plugin.json', '{"version":"2"}');
  assert.notEqual(desktopInputs(dir).id, inputs.id);
});

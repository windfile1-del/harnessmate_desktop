import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createModelFixture, toolStep } from '../../../scripts/hm-cli-fixture.mjs';

const cli = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));

async function prepare(t, steps) {
  const root = process.platform === 'win32' ? 'D:/HarnessMate/tmp' : tmpdir();
  await mkdir(root, { recursive: true });
  const cwd = await mkdtemp(path.join(root, 'hm-cli-run-'));
  t.after(() => rm(cwd, { recursive: true, force: true, maxRetries: 5 }));
  await writeFile(path.join(cwd, 'test.txt'), 'before');
  const mock = await createModelFixture(steps);
  t.after(() => mock.close());
  const run = (...args) => promisify(execFile)(process.execPath, [cli, ...args], {
    windowsHide: true, cwd, timeout: 15_000,
    env: { ...process.env, HM_BASE_URL: mock.baseUrl, HM_MODEL: 'fixture', HM_API_KEY: 'fake-credential' },
  });
  return { run, cwd, mock };
}

test('doctor is passive and plan reads context without offering write tools', async t => {
  const { run, mock } = await prepare(t, [
    toolStep('read1', 'read_file', { path: 'test.txt' }),
    { chunks: [{ content: '读取' }, { content: '成功' }] },
  ]);
  const doctor = await run('doctor');
  assert.equal(JSON.parse(doctor.stdout).configured, true);
  assert.equal(mock.requests.length, 0);
  const result = await run('run', 'read test.txt', '--max-steps', '2');
  assert.equal(result.stdout.trim(), '读取成功');
  assert.deepEqual(mock.requests[0].tools.map(item => item.function.name).sort(), ['list_files', 'read_file']);
  assert.match(mock.requests[1].messages.at(-1).content, /before/);
  assert.ok(!JSON.stringify([doctor, result, mock.requests]).includes('fake-credential'));
});

test('JSON output never implicitly authorizes an edit, including in manual mode', async t => {
  const { run, cwd } = await prepare(t, [
    toolStep('edit1', 'edit_file', { path:'test.txt', oldText:'before', newText:'after' }),
  ]);
  await assert.rejects(run('run', 'edit', '--mode', 'manual', '--json'), error => {
    const events = error.stdout.trim().split('\n').map(line => JSON.parse(line));
    assert.ok(events.some(event => event.type === 'approval.requested'));
    assert.equal(events.at(-1).type, 'turn.failed');
    return error.code === 1;
  });
  assert.equal(await readFile(path.join(cwd, 'test.txt'), 'utf8'), 'before');
});

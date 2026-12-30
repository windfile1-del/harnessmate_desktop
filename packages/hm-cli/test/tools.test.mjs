import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { executeTool, toolsFor } from '../src/tools.mjs';

const IS_WIN = process.platform === 'win32';
const NODE_BIN = process.execPath;

function getSafeTempBase() {
  if (IS_WIN) {
    const candidates = [process.env.HM_TEST_TMP, process.env.TEMP, process.env.TMP];
    for (const dir of candidates) {
      if (dir && /^[d-zD-Z]:[\\/]/.test(dir)) {
        return dir;
      }
    }
    return 'D:\\HarnessMate\\tmp\\hm-agent';
  }
  return process.env.TMPDIR || os.tmpdir();
}

function quoteForShell(str) {
  return `"${str.replace(/"/g, '\\"')}"`;
}

function nodeCommand(jsCode) {
  const b64 = Buffer.from(jsCode, 'utf8').toString('base64');
  return `${quoteForShell(NODE_BIN)} -e "eval(Buffer.from('${b64}','base64').toString('utf8'))"`;
}

let suiteRoot;

before(async () => {
  const base = getSafeTempBase();
  await fs.mkdir(base, { recursive: true });
  suiteRoot = await fs.mkdtemp(path.join(base, 'hm-cli-tools-test-'));
});

after(async () => {
  if (suiteRoot) {
    await fs.rm(suiteRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

async function createWorkspaceFixture(prefix = 'ws-') {
  const parent = await fs.mkdtemp(path.join(suiteRoot, prefix));
  const workspace = path.join(parent, 'workspace');
  const outside = path.join(parent, 'outside');
  await fs.mkdir(workspace, { recursive: true });
  await fs.mkdir(outside, { recursive: true });

  await fs.writeFile(path.join(outside, 'secret.txt'), 'OUTSIDE_SECRET', 'utf8');
  await fs.writeFile(path.join(workspace, 'hello.txt'), 'alpha\nbeta\ngamma\n', 'utf8');
  await fs.writeFile(path.join(workspace, '.env'), 'SECRET_KEY=top-secret\n', 'utf8');
  await fs.writeFile(path.join(workspace, '.env.example'), 'PUBLIC_EXAMPLE=1\n', 'utf8');
  await fs.writeFile(path.join(workspace, '.gitignore'), 'node_modules/\n', 'utf8');
  await fs.writeFile(path.join(workspace, 'server.key'), 'PRIVATE KEY DATA', 'utf8');
  await fs.writeFile(path.join(workspace, 'credentials.json'), '{"token":"abc"}', 'utf8');

  await fs.mkdir(path.join(workspace, '.git', 'hooks'), { recursive: true });
  await fs.writeFile(path.join(workspace, '.git', 'config'), '[core]\n\trepositoryformatversion = 0\n', 'utf8');
  await fs.mkdir(path.join(workspace, '.ssh'), { recursive: true });
  await fs.writeFile(path.join(workspace, '.ssh', 'id_rsa'), 'RSA PRIVATE KEY', 'utf8');

  await fs.mkdir(path.join(workspace, 'src'), { recursive: true });
  await fs.writeFile(path.join(workspace, 'src', 'app.mjs'), 'export const value = 1;\n', 'utf8');

  return { parent, workspace, outside };
}

describe('toolsFor(mode)', () => {
  it('returns OpenAI-formatted read-only tools for plan and all non-manual modes', () => {
    for (const mode of ['plan', 'auto', 'readonly', '', undefined, null]) {
      const tools = toolsFor(mode);
      assert.ok(Array.isArray(tools));
      const names = tools.map((t) => t.function.name);
      assert.deepEqual(names, ['list_files', 'read_file']);
      for (const tool of tools) {
        assert.equal(tool.type, 'function');
        assert.equal(typeof tool.function.description, 'string');
        assert.equal(tool.function.parameters.type, 'object');
      }
    }
  });

  it('returns all 4 tools for manual mode and clones definitions per call', () => {
    const toolsA = toolsFor('manual');
    assert.deepEqual(
      toolsA.map((t) => t.function.name),
      ['list_files', 'read_file', 'edit_file', 'run_command'],
    );
    toolsA[0].function.name = 'mutated';
    const toolsB = toolsFor('manual');
    assert.equal(toolsB[0].function.name, 'list_files');
  });
});

describe('permission mode enforcement', () => {
  it('blocks edit_file and run_command in plan and non-manual modes without calling approve', async () => {
    const { workspace } = await createWorkspaceFixture('mode-');
    let approveCalls = 0;
    const approve = async () => {
      approveCalls += 1;
      return true;
    };

    for (const mode of ['plan', 'auto', undefined]) {
      const editRes = await executeTool({
        name: 'edit_file',
        args: { path: 'new.txt', oldText: '', newText: 'nope' },
        cwd: workspace,
        mode,
        approve,
      });
      assert.equal(editRes.status, 'error');

      const cmdRes = await executeTool({
        name: 'run_command',
        args: { command: 'echo forbidden' },
        cwd: workspace,
        mode,
        approve,
      });
      assert.equal(cmdRes.status, 'error');
    }

    assert.equal(approveCalls, 0);
    await assert.rejects(() => fs.stat(path.join(workspace, 'new.txt')));

    // Read-only tools still work in plan mode.
    const readRes = await executeTool({
      name: 'read_file',
      args: { path: 'hello.txt' },
      cwd: workspace,
      mode: 'plan',
    });
    assert.equal(readRes.status, 'success');
    assert.match(readRes.output, /beta/);
  });

  it('fails closed in manual mode when approve handler is missing', async () => {
    const { workspace } = await createWorkspaceFixture('no-approve-');
    const editRes = await executeTool({
      name: 'edit_file',
      args: { path: 'x.txt', oldText: '', newText: 'x' },
      cwd: workspace,
      mode: 'manual',
    });
    assert.equal(editRes.status, 'error');

    const cmdRes = await executeTool({
      name: 'run_command',
      args: { command: 'echo hi' },
      cwd: workspace,
      mode: 'manual',
    });
    assert.equal(cmdRes.status, 'error');
  });
});

describe('workspace boundary, symlink, .git, and sensitive file checks', () => {
  it('rejects path traversal, absolute outside paths, UNC/ADS, .git, and sensitive files', async () => {
    const { workspace, outside } = await createWorkspaceFixture('boundary-');
    const outsideFile = path.join(outside, 'secret.txt');

    const blockedReadPaths = [
      '../outside/secret.txt',
      'src/../../outside/secret.txt',
      outsideFile,
      '.git',
      '.git/config',
      '.env',
      '.env.local',
      'server.key',
      'credentials.json',
      '.ssh/id_rsa',
      '\\\\server\\share\\file.txt',
      ...(IS_WIN ? ['.env.', 'hello.txt:ads'] : []),
    ];

    for (const badPath of blockedReadPaths) {
      const res = await executeTool({
        name: 'read_file',
        args: { path: badPath },
        cwd: workspace,
        mode: 'plan',
      });
      assert.equal(res.status, 'error', `Expected read_file("${badPath}") to fail`);
    }

    const blockedListPaths = ['..', '../outside', outside, '.git', '.ssh'];
    for (const badPath of blockedListPaths) {
      const res = await executeTool({
        name: 'list_files',
        args: { path: badPath },
        cwd: workspace,
        mode: 'plan',
      });
      assert.equal(res.status, 'error', `Expected list_files("${badPath}") to fail`);
    }

    // Safe templates and dotfiles remain readable.
    const envExample = await executeTool({
      name: 'read_file',
      args: { path: '.env.example' },
      cwd: workspace,
      mode: 'plan',
    });
    assert.equal(envExample.status, 'success');
    assert.match(envExample.output, /PUBLIC_EXAMPLE=1/);

    const gitignore = await executeTool({
      name: 'read_file',
      args: { path: '.gitignore' },
      cwd: workspace,
      mode: 'plan',
    });
    assert.equal(gitignore.status, 'success');

    // list_files filters out .git and sensitive entries.
    const listRes = await executeTool({
      name: 'list_files',
      args: { path: '.' },
      cwd: workspace,
      mode: 'plan',
    });
    assert.equal(listRes.status, 'success');
    const listed = listRes.output.split('\n');
    assert.ok(listed.includes('hello.txt'));
    assert.ok(listed.includes('.env.example'));
    assert.ok(listed.includes('src/'));
    assert.ok(!listed.some((entry) => entry.startsWith('.git') && entry !== '.gitignore'));
    assert.ok(!listed.includes('.env'));
    assert.ok(!listed.includes('server.key'));
    assert.ok(!listed.includes('credentials.json'));
    assert.ok(!listed.includes('.ssh/'));
  });

  it('rejects directory junctions / symlinks escaping workspace or targeting .git', async () => {
    const { workspace, outside } = await createWorkspaceFixture('symlink-');
    const escapeLink = path.join(workspace, 'escape-dir');
    const gitLink = path.join(workspace, 'git-alias');
    const linkType = IS_WIN ? 'junction' : 'dir';

    await fs.symlink(outside, escapeLink, linkType);
    await fs.symlink(path.join(workspace, '.git'), gitLink, linkType);

    const readEscape = await executeTool({
      name: 'read_file',
      args: { path: 'escape-dir/secret.txt' },
      cwd: workspace,
      mode: 'plan',
    });
    assert.equal(readEscape.status, 'error');

    const listEscape = await executeTool({
      name: 'list_files',
      args: { path: 'escape-dir' },
      cwd: workspace,
      mode: 'plan',
    });
    assert.equal(listEscape.status, 'error');

    const readGitAlias = await executeTool({
      name: 'read_file',
      args: { path: 'git-alias/config' },
      cwd: workspace,
      mode: 'plan',
    });
    assert.equal(readGitAlias.status, 'error');

    let approveCalled = false;
    const editEscape = await executeTool({
      name: 'edit_file',
      args: { path: 'escape-dir/pwned.txt', oldText: '', newText: 'bad' },
      cwd: workspace,
      mode: 'manual',
      approve: async () => {
        approveCalled = true;
        return true;
      },
    });
    assert.equal(editEscape.status, 'error');
    assert.equal(approveCalled, false);
    await assert.rejects(() => fs.stat(path.join(outside, 'pwned.txt')));

    // Also test file symlink if OS permits creating file symlinks without elevated privileges.
    let fileSymlinkCreated = false;
    const fileLinkPath = path.join(workspace, 'link-to-hello.txt');
    try {
      await fs.symlink(path.join(workspace, 'hello.txt'), fileLinkPath, 'file');
      fileSymlinkCreated = true;
    } catch (err) {
      if (err?.code !== 'EPERM' && err?.code !== 'EACCES') {
        throw err;
      }
    }
    if (fileSymlinkCreated) {
      const editFileLink = await executeTool({
        name: 'edit_file',
        args: { path: 'link-to-hello.txt', oldText: 'alpha', newText: 'ALPHA' },
        cwd: workspace,
        mode: 'manual',
        approve: async () => true,
      });
      assert.equal(editFileLink.status, 'error');
    }
  });
});

describe('edit_file approval, diff, unique match, denial, and concurrent conflicts', () => {
  it('supports creating new files and unique replacements with accurate approval input', async () => {
    const { workspace } = await createWorkspaceFixture('edit-ok-');
    const approvals = [];
    const approve = async (req) => {
      approvals.push(req);
      return true;
    };

    // Create a nested new file.
    const createRes = await executeTool({
      name: 'edit_file',
      args: { path: './nested/sub/created.txt', oldText: '', newText: 'line1\nline2\n' },
      cwd: workspace,
      mode: 'manual',
      approve,
    });
    assert.equal(createRes.status, 'success');
    assert.ok(createRes.diff.includes('--- /dev/null'));
    assert.ok(createRes.diff.includes('+++ b/nested/sub/created.txt'));
    assert.equal(approvals.length, 1);
    assert.equal(approvals[0].input.path, 'nested/sub/created.txt');
    assert.equal(approvals[0].input.oldText, '');
    assert.equal(approvals[0].input.newText, 'line1\nline2\n');
    assert.equal(approvals[0].diffPreview, createRes.diff);
    assert.equal(await fs.readFile(path.join(workspace, 'nested', 'sub', 'created.txt'), 'utf8'), 'line1\nline2\n');

    // Unique replacement on existing file.
    const editRes = await executeTool({
      name: 'edit_file',
      args: { path: 'hello.txt', oldText: 'beta', newText: 'BETA' },
      cwd: workspace,
      mode: 'manual',
      approve,
    });
    assert.equal(editRes.status, 'success');
    assert.ok(editRes.diff.includes('-beta'));
    assert.ok(editRes.diff.includes('+BETA'));
    assert.equal(approvals.length, 2);
    assert.equal(approvals[1].input.path, 'hello.txt');
    assert.equal(await fs.readFile(path.join(workspace, 'hello.txt'), 'utf8'), 'alpha\nBETA\ngamma\n');
  });

  it('rejects non-unique or missing oldText before requesting approval', async () => {
    const { workspace } = await createWorkspaceFixture('edit-match-');
    await fs.writeFile(path.join(workspace, 'dup.txt'), 'foo\nbar\nfoo\n', 'utf8');

    let approveCalls = 0;
    const approve = async () => {
      approveCalls += 1;
      return true;
    };

    const multi = await executeTool({
      name: 'edit_file',
      args: { path: 'dup.txt', oldText: 'foo', newText: 'baz' },
      cwd: workspace,
      mode: 'manual',
      approve,
    });
    assert.equal(multi.status, 'error');
    assert.match(multi.output, /multiple/i);

    const missing = await executeTool({
      name: 'edit_file',
      args: { path: 'dup.txt', oldText: 'not-here', newText: 'baz' },
      cwd: workspace,
      mode: 'manual',
      approve,
    });
    assert.equal(missing.status, 'error');

    const overwriteExistingWithEmpty = await executeTool({
      name: 'edit_file',
      args: { path: 'dup.txt', oldText: '', newText: 'clobber' },
      cwd: workspace,
      mode: 'manual',
      approve,
    });
    assert.equal(overwriteExistingWithEmpty.status, 'error');

    assert.equal(approveCalls, 0);
  });

  it('leaves files untouched when approval is denied', async () => {
    const { workspace } = await createWorkspaceFixture('edit-deny-');
    const res = await executeTool({
      name: 'edit_file',
      args: { path: 'hello.txt', oldText: 'beta', newText: 'DENIED' },
      cwd: workspace,
      mode: 'manual',
      approve: async () => false,
    });
    assert.equal(res.status, 'error');
    assert.match(res.output, /denied/i);
    assert.equal(await fs.readFile(path.join(workspace, 'hello.txt'), 'utf8'), 'alpha\nbeta\ngamma\n');
  });

  it('detects concurrent modification during approval and refuses to overwrite external edits', async () => {
    const { workspace } = await createWorkspaceFixture('edit-conflict-');
    const target = path.join(workspace, 'hello.txt');

    const res = await executeTool({
      name: 'edit_file',
      args: { path: 'hello.txt', oldText: 'beta', newText: 'OURS' },
      cwd: workspace,
      mode: 'manual',
      approve: async () => {
        // Simulate another process editing the file while approval is pending.
        await fs.writeFile(target, 'alpha\nbeta\ngamma\nEXTERNAL_EDIT\n', 'utf8');
        return true;
      },
    });

    assert.equal(res.status, 'error');
    assert.match(res.output, /conflict|modified concurrently/i);
    assert.equal(await fs.readFile(target, 'utf8'), 'alpha\nbeta\ngamma\nEXTERNAL_EDIT\n');
  });

  it('detects concurrent file creation during approval and preserves the external file', async () => {
    const { workspace } = await createWorkspaceFixture('create-conflict-');
    const target = path.join(workspace, 'race.txt');

    const res = await executeTool({
      name: 'edit_file',
      args: { path: 'race.txt', oldText: '', newText: 'OUR_NEW_FILE' },
      cwd: workspace,
      mode: 'manual',
      approve: async () => {
        await fs.writeFile(target, 'THEIR_NEW_FILE', 'utf8');
        return true;
      },
    });

    assert.equal(res.status, 'error');
    assert.match(res.output, /conflict|created concurrently/i);
    assert.equal(await fs.readFile(target, 'utf8'), 'THEIR_NEW_FILE');
  });

  it('cancels cleanly when AbortSignal fires while awaiting approval', async () => {
    const { workspace } = await createWorkspaceFixture('edit-cancel-');
    const controller = new AbortController();

    const promise = executeTool({
      name: 'edit_file',
      args: { path: 'hello.txt', oldText: 'beta', newText: 'CANCELLED' },
      cwd: workspace,
      mode: 'manual',
      signal: controller.signal,
      approve: () => new Promise(() => {
        // Intentionally never settles; abort must cancel immediately.
      }),
    });

    setTimeout(() => controller.abort(), 30);
    const res = await promise;
    assert.equal(res.status, 'cancelled');
    assert.equal(await fs.readFile(path.join(workspace, 'hello.txt'), 'utf8'), 'alpha\nbeta\ngamma\n');
  });
});

describe('run_command execution, streaming, exit codes, limits, cancellation, and credential isolation', () => {
  it('passes exact command to approve and does not execute when denied', async () => {
    const { workspace } = await createWorkspaceFixture('cmd-deny-');
    const marker = path.join(workspace, 'should-not-exist.txt');
    const cmd = nodeCommand(`require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ran')`);
    let seenInput;

    const res = await executeTool({
      name: 'run_command',
      args: { command: cmd },
      cwd: workspace,
      mode: 'manual',
      approve: async (req) => {
        seenInput = req.input;
        return false;
      },
    });

    assert.equal(res.status, 'error');
    assert.equal(seenInput.command, cmd);
    assert.equal(seenInput.cwd, await fs.realpath(workspace));
    await assert.rejects(() => fs.stat(marker));
  });

  it('streams stdout and stderr synchronously via onOutput and reports real exit codes', async () => {
    const { workspace } = await createWorkspaceFixture('cmd-io-');
    const events = [];
    const okCmd = nodeCommand(`process.stdout.write('OUT_LINE\\n'); process.stderr.write('ERR_LINE\\n');`);

    const okRes = await executeTool({
      name: 'run_command',
      args: { command: okCmd },
      cwd: workspace,
      mode: 'manual',
      approve: async () => true,
      onOutput: (chunk, stream) => {
        events.push({ chunk, stream });
      },
    });

    assert.equal(okRes.status, 'success');
    assert.equal(okRes.exitCode, 0);
    assert.match(okRes.output, /OUT_LINE/);
    assert.match(okRes.output, /ERR_LINE/);
    assert.match(okRes.output, /exit code:\s*0/i);
    assert.ok(events.some((e) => e.stream === 'stdout' && e.chunk.includes('OUT_LINE')));
    assert.ok(events.some((e) => e.stream === 'stderr' && e.chunk.includes('ERR_LINE')));

    const failCmd = nodeCommand(`process.stderr.write('BOOM\\n'); process.exit(42);`);
    const failRes = await executeTool({
      name: 'run_command',
      args: { command: failCmd },
      cwd: workspace,
      mode: 'manual',
      approve: async () => true,
    });

    assert.equal(failRes.status, 'error');
    assert.equal(failRes.exitCode, 42);
    assert.match(failRes.output, /BOOM/);
    assert.match(failRes.output, /exit code:\s*42/i);
  });

  it('enforces timeout and AbortSignal cancellation on long-running commands', async () => {
    const { workspace } = await createWorkspaceFixture('cmd-time-');
    const sleepCmd = nodeCommand(`setTimeout(() => console.log('done'), 15000);`);

    const timeoutRes = await executeTool({
      name: 'run_command',
      args: { command: sleepCmd },
      cwd: workspace,
      mode: 'manual',
      approve: async () => true,
      timeoutMs: 250,
    });

    assert.equal(timeoutRes.status, 'error');
    assert.match(timeoutRes.output, /timed out/i);

    const controller = new AbortController();
    const cancelPromise = executeTool({
      name: 'run_command',
      args: { command: sleepCmd },
      cwd: workspace,
      mode: 'manual',
      signal: controller.signal,
      approve: async () => true,
      timeoutMs: 10_000,
    });

    setTimeout(() => controller.abort(), 150);
    const cancelRes = await cancelPromise;
    assert.equal(cancelRes.status, 'cancelled');
    assert.match(cancelRes.output, /cancelled/i);
  });

  it('enforces output byte limits on bounded and runaway output', async () => {
    const { workspace } = await createWorkspaceFixture('cmd-limit-');
    const bigCmd = nodeCommand(`process.stdout.write('A'.repeat(2000));`);
    let streamedBytes = 0;

    const boundedRes = await executeTool({
      name: 'run_command',
      args: { command: bigCmd },
      cwd: workspace,
      mode: 'manual',
      approve: async () => true,
      maxOutputBytes: 256,
      onOutput: (chunk) => {
        streamedBytes += Buffer.byteLength(chunk, 'utf8');
      },
    });

    assert.equal(boundedRes.exitCode, 0);
    assert.ok(streamedBytes <= 256);
    assert.match(boundedRes.output, /truncated/i);

    const runawayCmd = nodeCommand(`for (let i = 0; i < 200; i++) process.stdout.write('B'.repeat(4096));`);
    const runawayRes = await executeTool({
      name: 'run_command',
      args: { command: runawayCmd },
      cwd: workspace,
      mode: 'manual',
      approve: async () => true,
      maxOutputBytes: 256,
    });

    assert.equal(runawayRes.status, 'error');
    assert.match(runawayRes.output, /truncated/i);
  });

  it('isolates child process environment via strict whitelist so credentials never leak', async () => {
    const { workspace } = await createWorkspaceFixture('cmd-env-');
    const injectedSecrets = {
      HM_API_KEY: 'sk-hm-super-secret-12345',
      OPENAI_API_KEY: 'sk-openai-secret-67890',
      ANTHROPIC_API_KEY: 'sk-ant-secret-abcdef',
      AWS_SECRET_ACCESS_KEY: 'aws-secret-value',
      GITHUB_TOKEN: 'ghp_secret_token_value',
      NPM_TOKEN: 'npm_secret_token_value',
      HTTPS_PROXY: 'http://user:proxypass@127.0.0.1:8888',
      HM_CUSTOM_CREDENTIAL: 'do-not-leak',
    };

    const previous = new Map();
    for (const [k, v] of Object.entries(injectedSecrets)) {
      previous.set(k, process.env[k]);
      process.env[k] = v;
    }

    try {
      const inspectCmd = nodeCommand(`
        const snapshot = {
          keys: Object.keys(process.env),
          hmApiKey: process.env.HM_API_KEY ?? null,
          openaiKey: process.env.OPENAI_API_KEY ?? null,
          anthropicKey: process.env.ANTHROPIC_API_KEY ?? null,
          awsSecret: process.env.AWS_SECRET_ACCESS_KEY ?? null,
          githubToken: process.env.GITHUB_TOKEN ?? null,
          npmToken: process.env.NPM_TOKEN ?? null,
          httpsProxy: process.env.HTTPS_PROXY ?? null,
          customCred: process.env.HM_CUSTOM_CREDENTIAL ?? null,
          appData: process.env.APPDATA ?? null,
          hasPath: Boolean(process.env.PATH || process.env.Path),
        };
        process.stdout.write(JSON.stringify(snapshot));
      `);

      const res = await executeTool({
        name: 'run_command',
        args: { command: inspectCmd },
        cwd: workspace,
        mode: 'manual',
        approve: async () => true,
      });

      assert.equal(res.status, 'success');
      assert.equal(res.exitCode, 0);

      const firstLine = res.output.split('\n')[0];
      const parsed = JSON.parse(firstLine);
      assert.equal(parsed.hmApiKey, null);
      assert.equal(parsed.openaiKey, null);
      assert.equal(parsed.anthropicKey, null);
      assert.equal(parsed.awsSecret, null);
      assert.equal(parsed.githubToken, null);
      assert.equal(parsed.npmToken, null);
      assert.equal(parsed.httpsProxy, null);
      assert.equal(parsed.customCred, null);
      assert.equal(parsed.appData, null);
      assert.equal(parsed.hasPath, true);

      const upperKeys = new Set(parsed.keys.map((k) => k.toUpperCase()));
      for (const secretKey of Object.keys(injectedSecrets)) {
        assert.ok(!upperKeys.has(secretKey.toUpperCase()), `Secret env key ${secretKey} leaked to child`);
      }

      for (const secretValue of Object.values(injectedSecrets)) {
        assert.ok(!res.output.includes(secretValue), 'Secret value must never appear in command output');
      }
    } finally {
      for (const [k, prevVal] of previous.entries()) {
        if (prevVal === undefined) {
          delete process.env[k];
        } else {
          process.env[k] = prevVal;
        }
      }
    }
  });
});

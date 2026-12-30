import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { fetchAvailableModels, runTui } from '../src/tui.mjs';

const ANSI_RE = /\x1b\[[0-9;]*[A-Za-z]/g;
const stripAnsi = (text) => String(text).replace(ANSI_RE, '');

const cliPath = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
const execFileAsync = promisify(execFile);

async function makeTempDir(t, prefix) {
  const root = process.platform === 'win32' ? 'D:/HarnessMate/tmp' : tmpdir();
  await mkdir(root, { recursive: true });
  const dir = await mkdtemp(path.join(root, prefix));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5 }));
  return dir;
}

function createStreamHarness() {
  const input = new PassThrough();
  const output = new PassThrough();
  const errorOutput = new PassThrough();
  let stdout = '';
  let stderr = '';
  const listeners = new Set();

  output.setEncoding('utf8');
  errorOutput.setEncoding('utf8');

  output.on('data', (chunk) => {
    stdout += chunk;
    for (const fn of [...listeners]) fn();
  });
  errorOutput.on('data', (chunk) => {
    stderr += chunk;
    for (const fn of [...listeners]) fn();
  });

  function waitFor(predicate, timeoutMs = 5000, label = 'condition') {
    if (predicate(stdout, stderr)) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        listeners.delete(check);
        reject(new Error(`Timed out waiting for ${label}.\n--- stdout ---\n${stdout}\n--- stderr ---\n${stderr}`));
      }, timeoutMs);
      const check = () => {
        if (predicate(stdout, stderr)) {
          clearTimeout(timer);
          listeners.delete(check);
          resolve();
        }
      };
      listeners.add(check);
    });
  }

  return {
    input,
    output,
    errorOutput,
    get stdout() {
      return stdout;
    },
    get stderr() {
      return stderr;
    },
    waitFor,
    waitForPromptAfter(offset) {
      return waitFor((out) => stripAnsi(out.slice(offset)).includes('hm> '), 5000, 'hm> prompt');
    },
    sendLine(line) {
      input.write(`${line}\n`);
    },
  };
}

function writeSseFrame(res, model, choices, usage) {
  const payload = {
    id: 'cmpl-test',
    object: 'chat.completion.chunk',
    model,
    choices,
  };
  if (usage) payload.usage = usage;
  res.write(`data: ${JSON.stringify(payload)}\n\n`);
}

async function createMockApiServer(t, { chatHandler, modelsHandler }) {
  const chatRequests = [];
  const modelsRequests = [];

  const server = createServer(async (req, res) => {
    if (req.method === 'GET' && req.url === '/v1/models') {
      modelsRequests.push({ headers: { ...req.headers } });
      if (modelsHandler) {
        await modelsHandler(req, res);
      } else {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          object: 'list',
          data: [
            { id: 'model-alpha' },
            { id: 'model-beta' },
          ],
        }));
      }
      return;
    }

    if (req.method === 'POST' && req.url === '/v1/chat/completions') {
      let body = '';
      req.setEncoding('utf8');
      for await (const chunk of req) body += chunk;
      const parsed = JSON.parse(body);
      const index = chatRequests.length;
      chatRequests.push({ body: parsed, headers: { ...req.headers } });
      await chatHandler({ req, res, body: parsed, index });
      return;
    }

    res.writeHead(404).end('Not found');
  });

  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await closed;
  });

  return {
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
    chatRequests,
    modelsRequests,
  };
}

test('multi-turn streaming conversation preserves session ID, history, multiline input, and usage', async (t) => {
  const cwd = await makeTempDir(t, 'hm-tui-multi-');
  const secretKey = 'sk-tui-super-secret-value-998877';

  const api = await createMockApiServer(t, {
    async chatHandler({ res, body, index }) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
      if (index === 0) {
        writeSseFrame(res, body.model, [{ index: 0, delta: { role: 'assistant', content: '第一轮' }, finish_reason: null }]);
        writeSseFrame(res, body.model, [{ index: 0, delta: { content: '回复完成' }, finish_reason: null }]);
        writeSseFrame(res, body.model, [{ index: 0, delta: {}, finish_reason: 'stop' }], {
          prompt_tokens: 100,
          completion_tokens: 20,
          prompt_tokens_details: { cached_tokens: 10 },
        });
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }
      writeSseFrame(res, body.model, [{ index: 0, delta: { role: 'assistant', content: '第二轮收到多行输入' }, finish_reason: null }]);
      writeSseFrame(res, body.model, [{ index: 0, delta: {}, finish_reason: 'stop' }], {
        prompt_tokens: 150,
        completion_tokens: 30,
        prompt_tokens_details: { cached_tokens: 40 },
      });
      res.write('data: [DONE]\n\n');
      res.end();
    },
  });

  const io = createStreamHarness();
  const signalSource = new EventEmitter();

  const tuiPromise = runTui({
    config: {
      baseUrl: api.baseUrl,
      apiKey: secretKey,
      model: 'model-alpha',
      cwd,
      permissionMode: 'plan',
    },
    input: io.input,
    output: io.output,
    errorOutput: io.errorOutput,
    env: { NO_COLOR: '1' },
    isTTY: true,
    signalSource,
  });

  await io.waitFor((out) => out.includes('HarnessMate CLI · TUI') && out.includes('hm> '), 5000, 'startup header');
  const idMatch = /会话 ID\s*:\s*([0-9a-f-]{36})/i.exec(io.stdout);
  assert.ok(idMatch, 'header should include session UUID');
  const sessionId = idMatch[1];

  // Turn 1
  let offset = io.stdout.length;
  io.sendLine('你好第一轮');
  await io.waitFor((out) => out.slice(offset).includes('第一轮回复完成') && out.slice(offset).includes('hm> '), 5000, 'turn 1');

  // Turn 2 with multiline continuation
  offset = io.stdout.length;
  io.sendLine('第一行内容\\');
  await io.waitFor((out) => out.slice(offset).includes('... '), 5000, 'continuation prompt');
  io.sendLine('第二行内容');
  await io.waitFor((out) => out.slice(offset).includes('第二轮收到多行输入') && out.slice(offset).includes('hm> '), 5000, 'turn 2');

  // Verify /status shows cumulative usage, turn count = 2, same sessionId, and never leaks secretKey
  offset = io.stdout.length;
  io.sendLine('/status');
  await io.waitFor((out) => out.slice(offset).includes('已完成轮次 : 2') && out.slice(offset).includes('hm> '), 5000, '/status');
  const statusOut = io.stdout.slice(offset);
  assert.ok(statusOut.includes(sessionId));
  assert.ok(statusOut.includes('输入 250 / 输出 50 / 缓存 50 tokens'));
  assert.ok(statusOut.includes('凭据状态   : 已配置'));

  io.sendLine('/exit');
  const result = await tuiPromise;
  assert.equal(result.exitCode, 0);
  assert.equal(result.nativeSessionId, sessionId);

  // Verify message history sent to model on turn 2 contains turn 1 user + assistant + turn 2 multiline user
  assert.equal(api.chatRequests.length, 2);
  const secondMessages = api.chatRequests[1].body.messages;
  assert.ok(secondMessages.some((m) => m.role === 'user' && m.content === '你好第一轮'));
  assert.ok(secondMessages.some((m) => m.role === 'assistant' && m.content === '第一轮回复完成'));
  assert.equal(secondMessages.at(-1).role, 'user');
  assert.equal(secondMessages.at(-1).content, '第一行内容\n第二行内容');

  // Secret key must NEVER appear anywhere in output or stderr
  assert.ok(!io.stdout.includes(secretKey));
  assert.ok(!io.stderr.includes(secretKey));
});

test('manual mode inline approval via single readline: y executes edit, n/empty denies, non-TTY auto-denies', async (t) => {
  const cwd = await makeTempDir(t, 'hm-tui-approval-');
  await writeFile(path.join(cwd, 'note.txt'), 'line1\nold-value\nline3\n', 'utf8');

  const api = await createMockApiServer(t, {
    async chatHandler({ res, body, index }) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
      if (index === 0) {
        // Turn 1: request edit_file -> user will approve with 'y'
        writeSseFrame(res, body.model, [{
          index: 0,
          delta: {
            role: 'assistant',
            tool_calls: [{
              index: 0,
              id: 'call_edit_1',
              type: 'function',
              function: {
                name: 'edit_file',
                arguments: JSON.stringify({ path: 'note.txt', oldText: 'old-value', newText: 'new-value' }),
              },
            }],
          },
          finish_reason: null,
        }]);
        writeSseFrame(res, body.model, [{ index: 0, delta: {}, finish_reason: 'tool_calls' }]);
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }
      if (index === 1) {
        writeSseFrame(res, body.model, [{ index: 0, delta: { content: '编辑已完成' }, finish_reason: null }]);
        writeSseFrame(res, body.model, [{ index: 0, delta: {}, finish_reason: 'stop' }]);
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }
      // Turn 2 & Turn 3: request another edit_file -> user will deny with empty Enter / 'n'
      writeSseFrame(res, body.model, [{
        index: 0,
        delta: {
          role: 'assistant',
          tool_calls: [{
            index: 0,
            id: `call_edit_${index}`,
            type: 'function',
            function: {
              name: 'edit_file',
              arguments: JSON.stringify({ path: 'note.txt', oldText: 'new-value', newText: 'should-not-write' }),
            },
          }],
        },
        finish_reason: null,
      }]);
      writeSseFrame(res, body.model, [{ index: 0, delta: {}, finish_reason: 'tool_calls' }]);
      res.write('data: [DONE]\n\n');
      res.end();
    },
  });

  // Part A: Interactive TTY approval (allow with 'y', then deny with empty Enter)
  const io = createStreamHarness();
  const signalSource = new EventEmitter();
  const tuiPromise = runTui({
    config: {
      baseUrl: api.baseUrl,
      model: 'model-alpha',
      cwd,
      permissionMode: 'manual',
    },
    input: io.input,
    output: io.output,
    errorOutput: io.errorOutput,
    env: {},
    isTTY: true,
    signalSource,
  });

  await io.waitFor((out) => stripAnsi(out).includes('hm> '), 5000, 'initial prompt');

  // Approve edit with 'y'
  let offset = io.stdout.length;
  io.sendLine('把 old-value 改成 new-value');
  await io.waitFor((out) => stripAnsi(out.slice(offset)).includes('允许本次操作？'), 5000, 'approval prompt 1');
  const approvalBlock = io.stdout.slice(offset);
  const plainApproval = stripAnsi(approvalBlock);
  assert.ok(plainApproval.includes('edit_file'));
  assert.ok(plainApproval.includes('-old-value'));
  assert.ok(plainApproval.includes('+new-value'));
  assert.ok(approvalBlock.includes('\x1b[32m+new-value'), 'TTY mode should color + diff lines green');
  assert.ok(approvalBlock.includes('\x1b[31m-old-value'), 'TTY mode should color - diff lines red');

  io.sendLine('y');
  await io.waitFor(
    (out) => stripAnsi(out.slice(offset)).includes('编辑已完成') && stripAnsi(out.slice(offset)).includes('hm> '),
    5000,
    'turn 1 complete',
  );
  assert.ok(stripAnsi(io.stdout.slice(offset)).includes('✓'));
  assert.equal(await readFile(path.join(cwd, 'note.txt'), 'utf8'), 'line1\nnew-value\nline3\n');

  // Deny edit with empty Enter (default n)
  offset = io.stdout.length;
  io.sendLine('再改一次');
  await io.waitFor((out) => stripAnsi(out.slice(offset)).includes('允许本次操作？'), 5000, 'approval prompt 2');
  io.sendLine('');
  await io.waitFor(
    (out) => stripAnsi(out.slice(offset)).includes('已拒绝操作') && stripAnsi(out.slice(offset)).includes('hm> '),
    5000,
    'turn 2 denied',
  );
  assert.ok(stripAnsi(io.stdout.slice(offset)).includes('✗'));
  assert.equal(await readFile(path.join(cwd, 'note.txt'), 'utf8'), 'line1\nnew-value\nline3\n');

  // Cancel while awaiting approval via Ctrl+C returns to hm> without exiting
  offset = io.stdout.length;
  io.sendLine('第三次尝试并取消');
  await io.waitFor((out) => stripAnsi(out.slice(offset)).includes('允许本次操作？'), 5000, 'approval prompt 3');
  signalSource.emit('SIGINT');
  await io.waitFor(
    (out) => stripAnsi(out.slice(offset)).includes('[已取消本轮执行]') && stripAnsi(out.slice(offset)).includes('hm> '),
    5000,
    'approval cancelled by SIGINT',
  );
  assert.equal(await readFile(path.join(cwd, 'note.txt'), 'utf8'), 'line1\nnew-value\nline3\n');

  io.sendLine('/exit');
  assert.equal((await tuiPromise).exitCode, 0);

  // Part B: Non-TTY piped mode auto-denies approval without hanging
  const piped = createStreamHarness();
  const pipedPromise = runTui({
    config: {
      baseUrl: api.baseUrl,
      model: 'model-alpha',
      cwd,
      permissionMode: 'manual',
    },
    input: piped.input,
    output: piped.output,
    errorOutput: piped.errorOutput,
    env: {},
    isTTY: false,
    signalSource: new EventEmitter(),
  });
  piped.sendLine('尝试修改');
  piped.input.end();
  const pipedResult = await pipedPromise;
  assert.equal(pipedResult.exitCode, 0);
  assert.ok(piped.stdout.includes('非交互终端已自动拒绝审批请求'));
  assert.ok(!piped.stdout.includes('\x1b['), 'non-TTY mode must not emit ANSI escapes');
  assert.equal(await readFile(path.join(cwd, 'note.txt'), 'utf8'), 'line1\nnew-value\nline3\n');
});

test('slash commands: /help, /status, /max-steps, /mode, /models, /model, /new, /resume, unknown /nope, /exit', async (t) => {
  const cwd = await makeTempDir(t, 'hm-tui-slash-cwd-');
  const stateDir = await makeTempDir(t, 'hm-tui-slash-state-');
  const secretKey = 'sk-slash-secret-do-not-echo-4242';
  let modelsMode = 'ok';

  const api = await createMockApiServer(t, {
    async modelsHandler(_req, res) {
      if (modelsMode === '404') {
        res.writeHead(404).end('not supported');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        object: 'list',
        data: [
          { id: 'model-alpha' },
          { id: 'model-beta' },
          { id: 'model-gamma' },
        ],
      }));
    },
    async chatHandler({ res, body }) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
      const lastUser = body.messages.at(-1)?.content ?? '';
      writeSseFrame(res, body.model, [{ index: 0, delta: { content: `[${body.model}] 回应: ${lastUser}` }, finish_reason: null }]);
      writeSseFrame(res, body.model, [{ index: 0, delta: {}, finish_reason: 'stop' }]);
      res.write('data: [DONE]\n\n');
      res.end();
    },
  });

  const io = createStreamHarness();
  const tuiPromise = runTui({
    config: {
      baseUrl: api.baseUrl,
      apiKey: secretKey,
      model: 'model-alpha',
      cwd,
      stateDir,
      permissionMode: 'plan',
    },
    input: io.input,
    output: io.output,
    errorOutput: io.errorOutput,
    env: { NO_COLOR: '1' },
    isTTY: true,
    signalSource: new EventEmitter(),
  });

  await io.waitFor((out) => out.includes('hm> '), 5000, 'initial prompt');
  const firstSessionId = /会话 ID\s*:\s*([0-9a-f-]{36})/i.exec(io.stdout)[1];

  // /help
  let offset = io.stdout.length;
  io.sendLine('/help');
  await io.waitForPromptAfter(offset);
  assert.ok(io.stdout.slice(offset).includes('/models'));
  assert.ok(io.stdout.slice(offset).includes('/resume <uuid>'));

  // Unknown command must NOT hit LLM
  offset = io.stdout.length;
  io.sendLine('/nope something');
  await io.waitForPromptAfter(offset);
  assert.ok(io.stdout.slice(offset).includes('未知命令 "/nope"'));
  assert.equal(api.chatRequests.length, 0);

  // /max-steps validation & update
  offset = io.stdout.length;
  io.sendLine('/max-steps 99');
  await io.waitForPromptAfter(offset);
  assert.ok(io.stdout.slice(offset).includes('1 到 40'));

  offset = io.stdout.length;
  io.sendLine('/max-steps 6');
  await io.waitForPromptAfter(offset);
  assert.ok(io.stdout.slice(offset).includes('已更新单轮最大步数为 6'));

  // /mode manual preserves session ID & enables write tools
  offset = io.stdout.length;
  io.sendLine('/mode manual');
  await io.waitForPromptAfter(offset);
  assert.ok(io.stdout.slice(offset).includes(firstSessionId));

  // Send one turn on session 1 so it has persisted history and uses manual tools
  offset = io.stdout.length;
  io.sendLine('记住暗号 ALPHA-42');
  await io.waitForPromptAfter(offset);
  assert.equal(api.chatRequests.length, 1);
  assert.ok(api.chatRequests[0].body.tools.some((tool) => tool.function.name === 'edit_file'));

  // /models returns mock models list and sends Bearer auth to configured origin
  offset = io.stdout.length;
  io.sendLine('/models');
  await io.waitForPromptAfter(offset);
  const modelsOut = io.stdout.slice(offset);
  assert.ok(modelsOut.includes('* model-alpha (当前)'));
  assert.ok(modelsOut.includes('model-beta'));
  assert.ok(modelsOut.includes('model-gamma'));
  assert.equal(api.modelsRequests[0].headers.authorization, `Bearer ${secretKey}`);

  // /models graceful fallback on 404
  modelsMode = '404';
  offset = io.stdout.length;
  io.sendLine('/models');
  await io.waitForPromptAfter(offset);
  assert.ok(io.stdout.slice(offset).includes('当前配置模型: model-alpha'));

  // /model model-beta respects checkpoint binding, warns, prints old session ID, creates fresh session
  offset = io.stdout.length;
  io.sendLine('/model model-beta');
  await io.waitForPromptAfter(offset);
  const switchOut = io.stdout.slice(offset);
  assert.ok(switchOut.includes('model-alpha -> model-beta'));
  assert.ok(switchOut.includes('持久化检查点绑定于原模型'));
  assert.ok(switchOut.includes(firstSessionId));
  const betaIdMatch = /已为你新建会话:\s*([0-9a-f-]{36})/i.exec(switchOut);
  assert.ok(betaIdMatch);
  const betaSessionId = betaIdMatch[1];
  assert.notEqual(betaSessionId, firstSessionId);

  // Trying to resume alpha session while on model-beta fails cleanly and preserves betaSessionId!
  offset = io.stdout.length;
  io.sendLine(`/resume ${firstSessionId}`);
  await io.waitForPromptAfter(offset);
  assert.ok(io.stdout.slice(offset).includes('恢复会话失败'));
  assert.ok(io.stdout.slice(offset).includes(`已保持当前会话 ${betaSessionId}`));

  // /new starts another fresh session
  offset = io.stdout.length;
  io.sendLine('/new');
  await io.waitForPromptAfter(offset);
  const newIdMatch = /已开启新会话:\s*([0-9a-f-]{36})/i.exec(io.stdout.slice(offset));
  assert.ok(newIdMatch);
  assert.notEqual(newIdMatch[1], betaSessionId);

  // Switch back to model-alpha and /resume firstSessionId -> restores persisted history!
  offset = io.stdout.length;
  io.sendLine('/model model-alpha');
  await io.waitForPromptAfter(offset);

  offset = io.stdout.length;
  io.sendLine(`/resume ${firstSessionId}`);
  await io.waitForPromptAfter(offset);
  assert.ok(io.stdout.slice(offset).includes(`已恢复会话: ${firstSessionId}`));

  // Send a turn on resumed session and confirm history from session 1 is present
  offset = io.stdout.length;
  io.sendLine('刚才暗号是什么');
  await io.waitForPromptAfter(offset);
  assert.equal(api.chatRequests.length, 2);
  assert.ok(
    api.chatRequests[1].body.messages.some((m) => m.role === 'user' && m.content.includes('ALPHA-42')),
    'resumed session should include prior persisted history',
  );

  // /status checks
  offset = io.stdout.length;
  io.sendLine('/status');
  await io.waitForPromptAfter(offset);
  const finalStatus = io.stdout.slice(offset);
  assert.ok(finalStatus.includes(`会话 ID    : ${firstSessionId} (已恢复)`));
  assert.ok(finalStatus.includes('最大步数   : 6'));
  assert.ok(finalStatus.includes('权限模式   : manual'));
  assert.ok(finalStatus.includes('凭据状态   : 已配置'));

  io.sendLine('/quit');
  const res = await tuiPromise;
  assert.equal(res.exitCode, 0);
  assert.ok(!io.stdout.includes(secretKey));
  assert.ok(!io.stderr.includes(secretKey));
});

test('Ctrl+C cancels in-flight streaming turn without exiting; double Ctrl+C when idle exits cleanly', async (t) => {
  const cwd = await makeTempDir(t, 'hm-tui-sigint-');
  let holdRes = null;

  const api = await createMockApiServer(t, {
    async chatHandler({ req, res, body }) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
      res.flushHeaders();
      writeSseFrame(res, body.model, [{ index: 0, delta: { role: 'assistant', content: '正在生成中...' }, finish_reason: null }]);
      holdRes = res;
      req.on('close', () => {
        if (!res.writableEnded) res.end();
      });
    },
  });

  const io = createStreamHarness();
  const signalSource = new EventEmitter();
  let fakeNow = 10_000;

  const tuiPromise = runTui({
    config: {
      baseUrl: api.baseUrl,
      model: 'model-alpha',
      cwd,
      permissionMode: 'plan',
    },
    input: io.input,
    output: io.output,
    errorOutput: io.errorOutput,
    env: { NO_COLOR: '1' },
    isTTY: true,
    signalSource,
    now: () => fakeNow,
  });

  await io.waitFor((out) => out.includes('hm> '), 5000, 'initial prompt');

  // Start streaming turn and wait for first chunk
  let offset = io.stdout.length;
  io.sendLine('长任务开始');
  await io.waitFor((out) => out.slice(offset).includes('正在生成中...'), 5000, 'stream chunk');

  // First SIGINT cancels the active turn and returns to hm> without exiting!
  signalSource.emit('SIGINT');
  await io.waitFor(
    (out) => out.slice(offset).includes('[已取消本轮执行]') && out.slice(offset).includes('hm> '),
    5000,
    'cancelled prompt return',
  );
  if (holdRes && !holdRes.writableEnded) holdRes.end();

  // Verify TUI is still alive by running /help
  offset = io.stdout.length;
  io.sendLine('/help');
  await io.waitForPromptAfter(offset);
  assert.ok(io.stdout.slice(offset).includes('可用命令:'));

  // Idle Ctrl+C #1 prints hint and does NOT exit
  offset = io.stdout.length;
  signalSource.emit('SIGINT');
  await io.waitFor(
    (out) => out.slice(offset).includes('再按一次 Ctrl+C 或输入 /exit 退出') && out.slice(offset).includes('hm> '),
    5000,
    'idle sigint hint 1',
  );

  // Advance clock beyond 2s window -> next Ctrl+C still prints hint and does NOT exit
  fakeNow += 2500;
  offset = io.stdout.length;
  signalSource.emit('SIGINT');
  await io.waitFor(
    (out) => out.slice(offset).includes('再按一次 Ctrl+C 或输入 /exit 退出') && out.slice(offset).includes('hm> '),
    5000,
    'idle sigint hint 2',
  );

  // Second Ctrl+C within 2s exits cleanly!
  fakeNow += 500;
  signalSource.emit('SIGINT');
  const result = await tuiPromise;
  assert.equal(result.exitCode, 0);
  assert.ok(io.stdout.includes('已退出 HarnessMate TUI'));
});

test('CLI --help lists hm tui and missing config / disallowed flags fail cleanly with non-zero exit', async () => {
  const cleanEnv = { ...process.env };
  delete cleanEnv.HM_BASE_URL;
  delete cleanEnv.HM_MODEL;
  delete cleanEnv.HM_API_KEY;
  delete cleanEnv.HM_STATE_DIR;

  const helpRes = await execFileAsync(process.execPath, [cliPath, '--help'], {
    windowsHide: true,
    timeout: 10_000,
    env: cleanEnv,
  });
  assert.match(helpRes.stdout, /hm tui/);

  // No-arg invocation prints help and exits 0 without hanging
  const noArgRes = await execFileAsync(process.execPath, [cliPath], {
    windowsHide: true,
    timeout: 10_000,
    env: cleanEnv,
  });
  assert.match(noArgRes.stdout, /hm tui/);

  // Missing HM_BASE_URL / HM_MODEL fails cleanly with exit code 1
  await assert.rejects(
    execFileAsync(process.execPath, [cliPath, 'tui'], {
      windowsHide: true,
      timeout: 10_000,
      env: cleanEnv,
    }),
    (err) => err.code === 1 && /HM_MODEL|HM_BASE_URL/.test(err.stderr),
  );

  // Passing --api-key flag must be rejected
  await assert.rejects(
    execFileAsync(process.execPath, [cliPath, 'tui', '--api-key', 'secret'], {
      windowsHide: true,
      timeout: 10_000,
      env: cleanEnv,
    }),
    (err) => err.code === 1,
  );
});

test('fetchAvailableModels enforces redirect blocking, 512 KiB limit, 200 model cap, and secret redaction', async () => {
  const secret = 'sk-models-secret-token-123456';

  // 1. Redirect blocked
  const redirectRes = await fetchAvailableModels({
    baseUrl: 'http://127.0.0.1:18080/v1',
    apiKey: secret,
    fetchImpl: async (_url, init) => {
      assert.equal(init.redirect, 'error');
      assert.equal(init.headers.Authorization, `Bearer ${secret}`);
      return new Response(null, { status: 302, headers: { Location: 'https://evil.example/models' } });
    },
  });
  assert.equal(redirectRes.ok, false);
  assert.match(redirectRes.reason, /重定向/);

  // 2. Oversized response (> 512 KiB) rejected
  const oversizedRes = await fetchAvailableModels({
    baseUrl: 'http://127.0.0.1:18080/v1',
    apiKey: secret,
    fetchImpl: async () => new Response('x'.repeat(512 * 1024 + 64), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }),
  });
  assert.equal(oversizedRes.ok, false);
  assert.match(oversizedRes.reason, /512 KiB/);

  // 3. Capped at 200 models
  const manyModels = Array.from({ length: 250 }, (_, i) => ({ id: `m-${i}` }));
  const cappedRes = await fetchAvailableModels({
    baseUrl: 'http://127.0.0.1:18080/v1',
    fetchImpl: async () => new Response(JSON.stringify({ data: manyModels }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }),
  });
  assert.equal(cappedRes.ok, true);
  assert.equal(cappedRes.models.length, 200);
  assert.equal(cappedRes.truncated, true);

  // 4. Error messages redact apiKey
  const errRes = await fetchAvailableModels({
    baseUrl: 'http://127.0.0.1:18080/v1',
    apiKey: secret,
    fetchImpl: async () => {
      throw new Error(`connection failed for Bearer ${secret}`);
    },
  });
  assert.equal(errRes.ok, false);
  assert.ok(!errRes.reason.includes(secret));
  assert.ok(errRes.reason.includes('[REDACTED]'));
});

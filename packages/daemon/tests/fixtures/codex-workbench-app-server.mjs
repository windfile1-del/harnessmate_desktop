import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

const [log, storage] = process.argv.slice(2);
const read = () => fs.existsSync(storage) ? JSON.parse(fs.readFileSync(storage, 'utf8')) : {};
const write = value => fs.writeFileSync(storage, JSON.stringify(value));
const send = message => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
const nativeThread = 'fixture-codex-thread';
const input = readline.createInterface({ input: process.stdin });
const accountFile = path.join(process.env.CODEX_HOME ?? path.dirname(storage), 'fixture-account.json');
const accountControl = path.join(path.dirname(accountFile), 'fixture-account-control');
const readAccount = () => fs.existsSync(accountFile) ? JSON.parse(fs.readFileSync(accountFile, 'utf8')) : null;
const mode = () => fs.existsSync(accountControl) ? fs.readFileSync(accountControl, 'utf8') : '';
const loginId = 'fixture-native-login';
let loginTimer;
function completeLogin(success) {
  clearInterval(loginTimer);
  loginTimer = undefined;
  if (success) fs.writeFileSync(accountFile, JSON.stringify({ type: 'chatgpt', email: 'fixture@example.test', planType: 'plus', token: 'synthetic-secret' }));
  send({ method: 'account/login/completed', params: { loginId, success, error: success ? null : 'synthetic-protocol-error' } });
}

input.on('line', line => {
  const { method, id, params, result } = JSON.parse(line);
  fs.appendFileSync(log, JSON.stringify({ method, id, params, result, pid: process.pid, cwd: process.cwd() }) + '\n');
  const reply = result => send({ id, result });
  const notify = (method, params) => send({ method, params: { threadId: nativeThread, ...params } });
  const thread = { id: nativeThread, cwd: process.cwd(), name: 'Codex 原生记录', preview: '工作台验收', updatedAt: 1_795_000_000, ...read() };
  switch (method) {
    case 'initialized': break;
    case 'initialize': reply({}); break;
    case 'account/read': reply({ account: readAccount(), requiresOpenaiAuth: true }); break;
    case 'account/login/start': {
      if (params.type !== 'chatgptDeviceCode') throw new Error('Expected managed device-code login');
      if (mode() === 'unsupported') {
        send({ id, error: { code: -32602, message: 'synthetic-protocol-error' } });
        break;
      }
      if (mode() === 'complete-before-reply') completeLogin(true);
      else {
        loginTimer = setInterval(() => { if (mode() === 'authorize') completeLogin(true); }, 25);
        loginTimer.unref();
      }
      send({ method: 'account/login/completed', params: { loginId: 'some-other-login', success: true } });
      reply({ type: params.type, loginId, userCode: 'TEST-1234', verificationUrl: mode() === 'invalid-url'
        ? 'https://auth.openai.com.example.test/codex/device' : 'https://auth.openai.com/codex/device' });
      break;
    }
    case 'account/login/cancel': {
      if (params.loginId !== loginId) throw new Error('Wrong native login');
      if (mode() === 'complete-on-cancel') {
        reply({ status: 'notFound' });
        setTimeout(() => completeLogin(true), 40);
      } else if (mode() === 'lost-cancel') {
        reply({ status: 'notFound' });
      } else {
        completeLogin(false);
        reply({ status: 'canceled' });
      }
      break;
    }
    case 'account/logout': fs.rmSync(accountFile, { force: true }); reply({}); break;
    case 'thread/start':
    case 'thread/resume': reply({ thread, model: 'fixture-codex' }); break;
    case 'review/start': {
      if (params.threadId !== nativeThread || params.delivery !== 'inline') throw new Error('Unexpected review route');
      const turn = { id: 'fixture-review-turn', status: 'completed' };
      reply({ turn, reviewThreadId: nativeThread });
      notify('turn/started', { turn });
      notify('item/started', { item: { id: 'review-enter', type: 'enteredReviewMode' } });
      notify('item/completed', { item: { id: 'review-exit', type: 'exitedReviewMode', review: '已审阅测试改动' } });
      notify('turn/completed', { turn });
      break;
    }
    case 'turn/start': {
      const turn = { id: 'fixture-approval-turn' };
      reply({ turn });
      notify('turn/started', { turn });
      const request = (id, method, params) => send({ id, method, params: { threadId: nativeThread, turnId: turn.id, ...params } });
      for (const id of [101, 102, 103]) request(id, 'item/permissions/requestApproval', { permissions: { network: { enabled: true } } });
      request(104, 'item/tool/requestUserInput', { questions: [
        { id: 'choice', question: '选择', options: [{ label: 'A' }, { label: 'B' }] },
        { id: 'text', question: '填写' },
      ] });
      request(105, 'mcpServer/elicitation/request', { mode: 'form', requestedSchema: {
        type: 'object', properties: { color: { type: 'string', enum: ['blue', 'green'] } },
      } });
      request(106, 'mcpServer/elicitation/request', { mode: 'url', url: 'https://example.test/auth?code=synthetic' });
      notify('serverRequest/resolved', { requestId: 103 });
      break;
    }
    case 'thread/list':
      reply({ data: [
        ...(Boolean(params.archived) === Boolean(thread.archived) ? [thread] : []),
        { ...thread, id: 'outside', cwd: new URL('../', import.meta.url).pathname },
      ], nextCursor: params.cursor ? null : 'page-2' });
      break;
    case 'thread/read': reply({ thread: params.threadId === nativeThread ? thread : { ...thread, id: params.threadId, cwd: '../other-workspace' } }); break;
    case 'thread/name/set': write({ ...read(), name: params.name }); reply({}); break;
    case 'thread/archive':
    case 'thread/unarchive': write({ ...read(), archived: method === 'thread/archive' }); reply({}); break;
    case 'mcpServerStatus/list': reply({ data: [{ name: 'fixture', authStatus: 'notLoggedIn', tools: { lookup: {} } }] }); break;
    case 'thread/fork': reply({ thread: { id: 'fixture-codex-fork' } }); break;
    case 'thread/turns/list': reply(params.cursor ? { data: [{ id: 'previous' }] } : { data: [{ id: 'latest' }], nextCursor: 'older' }); break;
    case 'thread/revert': reply({}); break;
    case undefined: break;
    default: if (id !== undefined) send({ id, error: { code: -32601, message: `Unknown method ${method}` } });
  }
});

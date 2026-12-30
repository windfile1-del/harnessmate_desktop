#!/usr/bin/env node
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import { parseArgs } from 'node:util';
import { createReverseOrchestratorBridge, DEFAULT_ORCHESTRATOR_TIMEOUT_MS } from './orchestrator-tools.mjs';
import { AgentSession, validateConfig } from './session.mjs';
import { runTui } from './tui.mjs';

const write = data => process.stdout.write(JSON.stringify(data) + '\n');
const apiKey = process.env.HM_API_KEY;
delete process.env.HM_API_KEY;
const rawOrchestratorTimeoutMs = process.env.HM_ORCHESTRATOR_TIMEOUT_MS;
delete process.env.HM_ORCHESTRATOR_TIMEOUT_MS;

function worker() {
  let session;
  let activeTurnPromise = null;
  const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
  const send = payload => write({ jsonrpc: '2.0', ...payload });
  const emit = params => send({ method: 'event', params });
  const reverseBridge = createReverseOrchestratorBridge({
    send,
    defaultTimeoutMs: DEFAULT_ORCHESTRATOR_TIMEOUT_MS,
  });
  input.on('line', line => {
    let id = null;
    try {
      const msg = JSON.parse(line);
      if (!msg || typeof msg !== 'object' || Array.isArray(msg) || msg.jsonrpc !== '2.0') {
        throw new Error('无效的 RPC 请求');
      }
      if (msg.method === undefined && ('result' in msg || 'error' in msg)) {
        if (typeof msg.id === 'string' && msg.id.startsWith('hm-orch-')) {
          reverseBridge.handleResponse(msg);
        }
        return;
      }
      if (!Number.isSafeInteger(msg.id) || typeof msg.method !== 'string') {
        throw new Error('无效的 RPC 请求');
      }
      id = msg.id;
      const p = msg.params ?? {};
      if (msg.method === 'initialize') {
        if (session || p.version !== 1) throw new Error('协议版本或会话状态不匹配');
        const orchestratorTimeoutMs = p.orchestratorTimeoutMs !== undefined
          ? p.orchestratorTimeoutMs
          : (rawOrchestratorTimeoutMs !== undefined && rawOrchestratorTimeoutMs !== '' ? rawOrchestratorTimeoutMs : undefined);
        session = new AgentSession({
          baseUrl: p.baseUrl,
          model: p.model,
          cwd: p.cwd,
          permissionMode: p.permissionMode,
          stateDir: p.stateDir,
          nativeSessionId: p.nativeSessionId,
          apiKey,
          orchestratorTools: p.orchestratorTools,
          orchestratorTimeoutMs,
          invokeOrchestrator: reverseBridge.invoke,
        }, emit);
        const result = { version: 1, nativeSessionId: session.nativeSessionId };
        if (session.resumed) result.resumed = true;
        if (session.orchestratorAvailable) result.orchestratorAvailable = true;
        if (session.pendingSideEffect) {
          result.pendingSideEffect = session.pendingSideEffect;
          result.recoveryNotice = session.recoveryNotice;
        }
        send({ id, result });
        return;
      }
      if (!session) throw new Error('请先初始化');
      if (msg.method === 'turn/start') {
        const done = session.start(p);
        activeTurnPromise = done;
        send({ id, result: { turnId: p.turnId } });
        done
          .catch(() => { process.exitCode = 1; input.close(); })
          .finally(() => {
            if (activeTurnPromise === done) activeTurnPromise = null;
          });
      } else if (msg.method === 'turn/cancel') {
        send({ id, result: { cancelled: Boolean(p.turnId && session.cancel(p.turnId)) } });
      } else if (msg.method === 'approval/resolve') {
        session.resolve(p.nativeRequestId, p.decision);
        send({ id, result: { accepted: true } });
      } else {
        send({ id, error: { code: -32601, message: '未知方法' } });
      }
    } catch (error) {
      send({ id, error: { code: -32602, message: error instanceof SyntaxError ? '无效的 JSON' : error.message } });
    }
  });
  input.on('close', () => {
    const interrupted = reverseBridge.failAll('宿主连接已断开，子代理调用结果未知；不会自动重试，未宣称已撤销在外运行的子任务');
    if (interrupted > 0 && activeTurnPromise) {
      let finalized = false;
      const finalize = () => {
        if (finalized) return;
        finalized = true;
        clearTimeout(fallbackTimer);
        session?.close();
      };
      const fallbackTimer = setTimeout(finalize, 300);
      fallbackTimer.unref?.();
      activeTurnPromise.finally(finalize);
      return;
    }
    session?.close();
  });
  process.stdout.on('error', () => {
    reverseBridge.failAll('宿主输出通道异常，子代理调用结果未知');
    session?.close();
    input.close();
  });
}

async function main() {
  const { values, positionals: [command, ...rest] } = parseArgs({
    allowPositionals: true,
    options: {
      mode: { type: 'string', default: 'plan' },
      model: { type: 'string' },
      'max-steps': { type: 'string', default: '12' },
      resume: { type: 'string' },
      'base-url': { type: 'string' },
      cwd: { type: 'string' },
      json: { type: 'boolean' },
      stdio: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (!command || values.help) {
    console.log(
      'hm doctor | hm run "任务" [--mode plan|manual] [--model ID] [--max-steps 12] [--resume UUID] [--json]\n' +
      'hm tui [--mode plan|manual] [--model ID] [--max-steps 12] [--resume UUID] [--base-url URL] [--cwd DIR]\n' +
      '配置 HM_BASE_URL、HM_MODEL，以及可选的 HM_API_KEY 和 HM_STATE_DIR（独立绝对路径）。默认仅读取文件。',
    );
    return;
  }
  if (command === 'worker' && values.stdio) return worker();
  const rawStateDir = process.env.HM_STATE_DIR;
  const stateDir = rawStateDir === undefined || rawStateDir === '' ? undefined : rawStateDir;
  if (command === 'tui') {
    const tuiConfig = {
      baseUrl: values['base-url'] ?? process.env.HM_BASE_URL,
      apiKey,
      model: values.model ?? process.env.HM_MODEL,
      cwd: values.cwd ?? process.cwd(),
      permissionMode: values.mode,
      stateDir,
      nativeSessionId: values.resume,
    };
    const result = await runTui({
      config: tuiConfig,
      maxSteps: values['max-steps'],
      input: process.stdin,
      output: process.stdout,
      errorOutput: process.stderr,
      env: process.env,
    });
    process.exitCode = result.exitCode ?? 0;
    return;
  }
  const config = {
    baseUrl: process.env.HM_BASE_URL,
    apiKey,
    model: values.model ?? process.env.HM_MODEL,
    cwd: process.cwd(),
    permissionMode: values.mode,
    stateDir,
    nativeSessionId: values.resume,
  };
  if (command === 'doctor') {
    validateConfig(config);
    write({
      configured: true,
      model: config.model,
      credentialPresent: Boolean(apiKey),
      stateConfigured: Boolean(config.stateDir),
      networkProbe: false,
    });
    return;
  }
  if (command !== 'run') throw new Error('未知命令，请使用 hm --help');
  let prompt;
  const session = new AgentSession(config, event => {
    if (values.json) write(event);
    else if (event.type === 'message.assistant.delta') process.stdout.write(event.text);
    else if (event.type === 'message.assistant.completed') process.stdout.write('\n');
    else if (event.type === 'tool.call.started') console.error(event.summary);
    else if (event.type === 'tool.call.completed') console.error(event.toolName, event.status);
    else if (event.type === 'turn.failed') console.error(event.message);
    if (event.type !== 'approval.requested') return;
    const id = event.nativeRequestId;
    if (values.json || !process.stdin.isTTY || !process.stderr.isTTY) {
      session.resolve(id, 'deny');
      return;
    }
    console.error(JSON.stringify(event.input), JSON.stringify(event.diffPreview ?? ''));
    prompt = createInterface({ input: process.stdin, output: process.stderr });
    prompt.once('SIGINT', () => session.cancel());
    prompt.question('仅允许这次操作？[y/N] ', answer => {
      prompt.close();
      session.resolve(id, /^y$/i.test(answer.trim()) ? 'allow_once' : 'deny');
    });
    prompt.once('close', () => {
      if (!process.stdin.readable) session.cancel();
    });
  });

  if (values.json) {
    const ready = { type: 'native_session_ready', nativeSessionId: session.nativeSessionId };
    if (session.resumed) ready.resumed = true;
    if (session.pendingSideEffect) {
      ready.pendingSideEffect = session.pendingSideEffect;
      ready.recoveryNotice = session.recoveryNotice;
    }
    write(ready);
  } else {
    console.error(`${session.resumed ? '已恢复会话' : '会话 ID'}: ${session.nativeSessionId}`);
    if (session.recoveryNotice) console.error(`警告: ${session.recoveryNotice}`);
  }

  const onSigint = () => session.cancel();
  process.on('SIGINT', onSigint);
  try {
    const result = await session.start({ turnId: randomUUID(), text: rest.join(' '), maxSteps: Number(values['max-steps']) });
    process.exitCode = result.type === 'turn.completed' ? 0 : result.type === 'turn.cancelled' ? 130 : 1;
  } finally {
    process.off('SIGINT', onSigint);
    prompt?.close();
    session.close();
  }
}

try { await main(); } catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}

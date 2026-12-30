import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import { normalizeBaseUrl, normalizeUuid, redactSecrets } from './checkpoint.mjs';
import { AgentSession, validateConfig } from './session.mjs';

const DEFAULT_MAX_STEPS = 12;
const MIN_MAX_STEPS = 1;
const MAX_MAX_STEPS = 40;
const MODELS_TIMEOUT_MS = 3000;
const MAX_MODELS_BYTES = 512 * 1024;
const MAX_MODELS_COUNT = 200;
const DOUBLE_SIGINT_WINDOW_MS = 2000;
const MAX_INPUT_PREVIEW_CHARS = 400;
const MAX_DIFF_LINES = 60;
const MAX_DIFF_CHARS = 4000;
const MAX_SUMMARY_CHARS = 160;
const MAX_ERROR_PREVIEW_CHARS = 140;

const APPROVAL_PROMPT = '允许本次操作？[y] 允许一次 / [n] 拒绝（默认 n）: ';
const CONTINUATION_PROMPT = '... ';

function createStyler(enabled) {
  const wrap = (open, close) => (text) => (enabled ? `${open}${text}${close}` : String(text));
  return {
    enabled,
    bold: wrap('\x1b[1m', '\x1b[22m'),
    dim: wrap('\x1b[2m', '\x1b[22m'),
    red: wrap('\x1b[31m', '\x1b[39m'),
    green: wrap('\x1b[32m', '\x1b[39m'),
    yellow: wrap('\x1b[33m', '\x1b[39m'),
    cyan: wrap('\x1b[36m', '\x1b[39m'),
  };
}

function hasNoColor(env) {
  if (!env || typeof env !== 'object') return false;
  return typeof env.NO_COLOR === 'string' && env.NO_COLOR.length > 0;
}

export function parseMaxSteps(rawValue) {
  if (rawValue === undefined || rawValue === null || rawValue === '') {
    return DEFAULT_MAX_STEPS;
  }
  let parsed;
  if (typeof rawValue === 'number') {
    parsed = rawValue;
  } else if (typeof rawValue === 'string' && /^\d+$/.test(rawValue.trim())) {
    parsed = Number(rawValue.trim());
  } else {
    throw new Error(`单轮步数须为 ${MIN_MAX_STEPS} 到 ${MAX_MAX_STEPS} 的整数`);
  }
  if (!Number.isInteger(parsed) || parsed < MIN_MAX_STEPS || parsed > MAX_MAX_STEPS) {
    throw new Error(`单轮步数须为 ${MIN_MAX_STEPS} 到 ${MAX_MAX_STEPS} 的整数`);
  }
  return parsed;
}

function collapseOneLine(text, maxChars) {
  const single = String(text ?? '').replace(/[\r\n\t]+/g, ' ').replace(/\s{2,}/g, ' ').trim();
  if (single.length <= maxChars) return single;
  return `${single.slice(0, Math.max(0, maxChars - 3))}...`;
}

function formatBoundedJsonPreview(value, apiKey, maxChars = MAX_INPUT_PREVIEW_CHARS) {
  let raw;
  try {
    raw = JSON.stringify(value ?? {});
  } catch {
    raw = '[unserializable input]';
  }
  const safe = redactSecrets(raw, apiKey);
  if (safe.length <= maxChars) return safe;
  return `${safe.slice(0, Math.max(0, maxChars - 15))}... [truncated]`;
}

function formatDiffPreview(diffPreview, apiKey, style) {
  if (typeof diffPreview !== 'string' || !diffPreview.trim()) return '';
  const safe = redactSecrets(diffPreview, apiKey).replace(/\r\n/g, '\n');
  let truncated = false;
  let working = safe;
  if (working.length > MAX_DIFF_CHARS) {
    working = working.slice(0, MAX_DIFF_CHARS);
    truncated = true;
  }
  const allLines = working.split('\n');
  let lines = allLines;
  if (allLines.length > MAX_DIFF_LINES) {
    lines = allLines.slice(0, MAX_DIFF_LINES);
    truncated = true;
  }
  const styled = lines.map((line) => {
    if (line.startsWith('+++') || line.startsWith('---')) return style.dim(line);
    if (line.startsWith('@@')) return style.cyan(line);
    if (line.startsWith('+')) return style.green(line);
    if (line.startsWith('-')) return style.red(line);
    return line;
  });
  if (truncated) {
    styled.push(style.dim('... [diff truncated]'));
  }
  return styled.join('\n');
}

function toUint8Array(chunk) {
  if (chunk instanceof Uint8Array) return chunk;
  if (ArrayBuffer.isView(chunk)) {
    return new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
  }
  if (chunk instanceof ArrayBuffer) {
    return new Uint8Array(chunk);
  }
  return new TextEncoder().encode(String(chunk ?? ''));
}

async function readBoundedResponseText(response, maxBytes) {
  if (!response?.body) {
    if (typeof response?.text === 'function') {
      const text = await response.text();
      if (Buffer.byteLength(text, 'utf8') > maxBytes) {
        return { exceeded: true, text: '' };
      }
      return { exceeded: false, text };
    }
    return { exceeded: false, text: '' };
  }

  const decoder = new TextDecoder('utf-8');
  let totalBytes = 0;
  let out = '';

  if (typeof response.body.getReader === 'function') {
    const reader = response.body.getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const bytes = toUint8Array(value);
        totalBytes += bytes.byteLength;
        if (totalBytes > maxBytes) {
          return { exceeded: true, text: '' };
        }
        out += decoder.decode(bytes, { stream: true });
      }
      out += decoder.decode();
      return { exceeded: false, text: out };
    } finally {
      await reader.cancel().catch(() => {});
    }
  }

  if (typeof response.body[Symbol.asyncIterator] === 'function') {
    for await (const chunk of response.body) {
      const bytes = toUint8Array(chunk);
      totalBytes += bytes.byteLength;
      if (totalBytes > maxBytes) {
        return { exceeded: true, text: '' };
      }
      out += decoder.decode(bytes, { stream: true });
    }
    out += decoder.decode();
    return { exceeded: false, text: out };
  }

  return { exceeded: false, text: '' };
}

function validateSafeBaseUrl(baseUrl) {
  const parsed = new URL(String(baseUrl).trim());
  const local = ['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname.toLowerCase());
  if (
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash ||
    !(parsed.protocol === 'https:' || (local && parsed.protocol === 'http:'))
  ) {
    throw new Error('模型端点仅允许 HTTPS 或本机 HTTP，不能在地址中添加凭据或参数');
  }
  const basePath = parsed.pathname.replace(/\/+$/, '');
  return {
    origin: parsed.origin,
    normalized: `${parsed.origin}${basePath}`,
  };
}

export async function fetchAvailableModels({ baseUrl, apiKey, fetchImpl = globalThis.fetch, signal }) {
  const { origin, normalized } = validateSafeBaseUrl(baseUrl);
  const modelsUrl = `${normalized}/models`;
  const targetOrigin = new URL(modelsUrl).origin;

  const headers = { Accept: 'application/json' };
  if (typeof apiKey === 'string' && apiKey.length > 0 && targetOrigin === origin) {
    headers.Authorization = `Bearer ${apiKey}`;
  }

  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, MODELS_TIMEOUT_MS);
  timer.unref?.();

  const onParentAbort = () => controller.abort();
  if (signal) {
    if (signal.aborted) {
      clearTimeout(timer);
      return { ok: false, reason: '已取消查询模型列表' };
    }
    signal.addEventListener('abort', onParentAbort, { once: true });
  }

  try {
    let response;
    try {
      response = await fetchImpl(modelsUrl, {
        method: 'GET',
        headers,
        redirect: 'error',
        signal: controller.signal,
      });
    } catch (err) {
      if (timedOut) {
        return { ok: false, reason: `请求超时（>${MODELS_TIMEOUT_MS / 1000}s）` };
      }
      if (signal?.aborted) {
        return { ok: false, reason: '已取消查询模型列表' };
      }
      const message = redactSecrets(err?.message || '网络连接失败', apiKey);
      return { ok: false, reason: message };
    }

    if (!response || typeof response.status !== 'number') {
      return { ok: false, reason: '端点返回了无效响应' };
    }
    if (response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400)) {
      await response.body?.cancel?.().catch(() => {});
      return { ok: false, reason: `已拦截重定向（HTTP ${response.status || 302}）` };
    }
    if (response.status < 200 || response.status >= 300) {
      await response.body?.cancel?.().catch(() => {});
      return { ok: false, reason: `端点不支持 /models 或返回 HTTP ${response.status}` };
    }

    const bodyResult = await readBoundedResponseText(response, MAX_MODELS_BYTES);
    if (bodyResult.exceeded) {
      return { ok: false, reason: '响应体超出 512 KiB 上限' };
    }

    let payload;
    try {
      payload = JSON.parse(bodyResult.text);
    } catch {
      return { ok: false, reason: '端点返回的 /models 数据不是有效 JSON' };
    }

    const rawItems = Array.isArray(payload?.data)
      ? payload.data
      : Array.isArray(payload?.models)
        ? payload.models
        : Array.isArray(payload)
          ? payload
          : null;

    if (!rawItems) {
      return { ok: false, reason: '端点返回格式不包含模型列表' };
    }

    const seen = new Set();
    const models = [];
    let truncated = false;
    for (const item of rawItems) {
      const rawId = typeof item === 'string'
        ? item
        : (typeof item?.id === 'string' ? item.id : typeof item?.name === 'string' ? item.name : '');
      const cleanId = collapseOneLine(redactSecrets(rawId, apiKey), 120);
      if (!cleanId || seen.has(cleanId)) continue;
      seen.add(cleanId);
      if (models.length >= MAX_MODELS_COUNT) {
        truncated = true;
        break;
      }
      models.push(cleanId);
    }

    return { ok: true, models, truncated };
  } finally {
    clearTimeout(timer);
    if (signal) {
      signal.removeEventListener('abort', onParentAbort);
    }
  }
}

export async function runTui(options = {}) {
  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;
  const errorOutput = options.errorOutput ?? process.stderr;
  const env = options.env ?? process.env;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const sessionFactory = options.sessionFactory ?? ((cfg, emit) => new AgentSession(cfg, emit));
  const signalSource = options.signalSource ?? process;
  const nowFn = options.now ?? (() => Date.now());

  const effectiveIsTTY = options.isTTY !== undefined
    ? Boolean(options.isTTY)
    : Boolean(input.isTTY && output.isTTY);
  const style = createStyler(effectiveIsTTY && !hasNoColor(env));

  let envApiKey;
  if (env && typeof env === 'object' && typeof env.HM_API_KEY === 'string' && env.HM_API_KEY.length > 0) {
    envApiKey = env.HM_API_KEY;
    if (env === process.env) {
      delete process.env.HM_API_KEY;
    }
  }

  const rawConfig = options.config ?? {};
  const rawStateDir = rawConfig.stateDir !== undefined ? rawConfig.stateDir : env?.HM_STATE_DIR;
  const stateDir = rawStateDir === undefined || rawStateDir === null || rawStateDir === '' ? undefined : rawStateDir;
  const apiKey = rawConfig.apiKey !== undefined ? rawConfig.apiKey : envApiKey;
  const initialPermissionMode = rawConfig.permissionMode ?? 'plan';

  const maxSteps = parseMaxSteps(options.maxSteps ?? rawConfig.maxSteps);

  const initialConfig = {
    baseUrl: rawConfig.baseUrl ?? env?.HM_BASE_URL,
    apiKey,
    model: rawConfig.model ?? env?.HM_MODEL,
    cwd: rawConfig.cwd ?? process.cwd(),
    permissionMode: initialPermissionMode,
    stateDir,
    nativeSessionId: rawConfig.nativeSessionId,
  };

  validateConfig(initialConfig);
  if (!['plan', 'manual'].includes(initialConfig.permissionMode)) {
    throw new Error('请选择计划或手动审批模式');
  }

  const sanitizedBaseUrl = normalizeBaseUrl(initialConfig.baseUrl);
  const state = {
    baseUrl: initialConfig.baseUrl,
    sanitizedBaseUrl,
    cwd: initialConfig.cwd,
    stateDir: initialConfig.stateDir,
    model: initialConfig.model.trim(),
    permissionMode: initialConfig.permissionMode,
    maxSteps,
    turnCount: 0,
    usage: { inputTokens: 0, outputTokens: 0, cachedTokens: 0 },
  };

  const writeOut = (text) => {
    output.write(text);
  };
  const writeOutLine = (text = '') => {
    output.write(`${text}\n`);
  };
  const writeErrLine = (text = '') => {
    errorOutput.write(`${text}\n`);
  };

  let mode = 'idle'; // 'idle' | 'running' | 'approval' | 'closing'
  let pendingApproval = null;
  let multilineBuffer = [];
  let lastIdleSigintAt = 0;
  let inputClosed = false;
  let activeTurnPromise = null;
  let activeCommandController = null;
  let streamingTextActive = false;
  let lastStreamEndedWithNewline = true;
  let receivedAnyDelta = false;
  let exitCode = 0;
  let session;
  let rl;
  let finished = false;
  let resolveDone;

  const donePromise = new Promise((resolve) => {
    resolveDone = resolve;
  });

  const mainPrompt = () => `${style.cyan('hm>')} `;

  const ensureFreshLine = () => {
    if (streamingTextActive) {
      if (!lastStreamEndedWithNewline) {
        writeOut('\n');
      }
      streamingTextActive = false;
      lastStreamEndedWithNewline = true;
    }
  };

  const showPrompt = () => {
    if (finished || mode === 'closing' || inputClosed) return;
    if (mode === 'approval') {
      rl.setPrompt(style.yellow(APPROVAL_PROMPT));
      rl.prompt();
      return;
    }
    if (mode !== 'idle') return;
    if (multilineBuffer.length > 0) {
      rl.setPrompt(style.dim(CONTINUATION_PROMPT));
    } else {
      rl.setPrompt(mainPrompt());
    }
    rl.prompt();
  };

  const getSessionConfig = (overrides = {}) => ({
    baseUrl: state.baseUrl,
    apiKey,
    model: state.model,
    cwd: state.cwd,
    permissionMode: state.permissionMode,
    stateDir: state.stateDir,
    ...overrides,
  });

  const handleSessionEvent = (event) => {
    if (!event || typeof event !== 'object') return;
    switch (event.type) {
      case 'turn.started':
        streamingTextActive = false;
        lastStreamEndedWithNewline = true;
        receivedAnyDelta = false;
        break;
      case 'message.assistant.delta':
        if (typeof event.text === 'string' && event.text.length > 0) {
          writeOut(event.text);
          streamingTextActive = true;
          receivedAnyDelta = true;
          lastStreamEndedWithNewline = event.text.endsWith('\n');
        }
        break;
      case 'message.assistant.completed':
        if (streamingTextActive) {
          if (!lastStreamEndedWithNewline) writeOut('\n');
          streamingTextActive = false;
          lastStreamEndedWithNewline = true;
        } else if (!receivedAnyDelta && typeof event.text === 'string' && event.text.length > 0) {
          writeOut(event.text);
          if (!event.text.endsWith('\n')) writeOut('\n');
        }
        break;
      case 'tool.call.started': {
        ensureFreshLine();
        const summary = collapseOneLine(redactSecrets(event.summary || event.toolName || 'tool', apiKey), MAX_SUMMARY_CHARS);
        writeOutLine(`  ${style.cyan('▸')} ${style.dim(summary)}`);
        break;
      }
      case 'tool.call.completed': {
        ensureFreshLine();
        const isSuccess = event.status === 'success';
        const icon = isSuccess ? style.green('✓') : style.red('✗');
        const toolName = redactSecrets(event.toolName || 'tool', apiKey);
        const statusText = event.status || 'unknown';
        const exitSuffix = event.commandEvidence && typeof event.commandEvidence.exitCode === 'number'
          ? ` [exit ${event.commandEvidence.exitCode}]`
          : '';
        let detailSuffix = '';
        if (!isSuccess && typeof event.output === 'string' && event.output.trim()) {
          const preview = collapseOneLine(redactSecrets(event.output, apiKey), MAX_ERROR_PREVIEW_CHARS);
          if (preview) detailSuffix = `: ${style.dim(preview)}`;
        }
        writeOutLine(`  ${icon} ${toolName} (${statusText})${exitSuffix}${detailSuffix}`);
        break;
      }
      case 'usage.updated':
        if (event.usage && typeof event.usage === 'object') {
          state.usage = {
            inputTokens: Number(event.usage.inputTokens) || 0,
            outputTokens: Number(event.usage.outputTokens) || 0,
            cachedTokens: Number(event.usage.cachedTokens) || 0,
          };
        }
        break;
      case 'diagnostic.log':
        ensureFreshLine();
        writeOutLine(`${style.yellow('[警告]')} ${redactSecrets(event.message || '', apiKey)}`);
        break;
      case 'approval.requested': {
        ensureFreshLine();
        const risk = event.riskLevel ? ` (${event.riskLevel})` : '';
        writeOutLine(`${style.yellow('⚠ 请求审批')} ${style.bold(event.toolName || 'tool')}${risk}`);
        if (event.summary) {
          writeOutLine(`  摘要: ${collapseOneLine(redactSecrets(event.summary, apiKey), MAX_SUMMARY_CHARS)}`);
        }
        if (event.securityWarning) {
          writeOutLine(`  ${style.red('安全提示:')} ${redactSecrets(event.securityWarning, apiKey)}`);
        }
        writeOutLine(`  参数: ${style.dim(formatBoundedJsonPreview(event.input, apiKey))}`);
        if (typeof event.diffPreview === 'string' && event.diffPreview.trim()) {
          writeOutLine(formatDiffPreview(event.diffPreview, apiKey, style));
        }

        if (!effectiveIsTTY || inputClosed) {
          writeOutLine(style.yellow('  非交互终端已自动拒绝审批请求。'));
          try {
            session.resolve(event.nativeRequestId, 'deny');
          } catch {
            // Ignore if already withdrawn/cancelled.
          }
          break;
        }

        pendingApproval = {
          nativeRequestId: event.nativeRequestId,
          toolName: event.toolName,
        };
        mode = 'approval';
        showPrompt();
        break;
      }
      case 'approval.withdrawn':
        if (pendingApproval && pendingApproval.nativeRequestId === event.nativeRequestId) {
          pendingApproval = null;
          if (mode === 'approval') mode = 'running';
        }
        break;
      case 'turn.completed':
        ensureFreshLine();
        state.turnCount += 1;
        if (session?.usage) {
          state.usage = { ...session.usage };
        }
        break;
      case 'turn.cancelled':
        ensureFreshLine();
        writeOutLine(style.yellow('[已取消本轮执行]'));
        break;
      case 'turn.failed':
        ensureFreshLine();
        writeOutLine(`${style.red('[错误]')} ${redactSecrets(event.message || '执行失败', apiKey)}`);
        break;
      default:
        break;
    }
  };

  session = sessionFactory(initialConfig, handleSessionEvent);
  if (session.usage) {
    state.usage = { ...session.usage };
  }

  const renderHeaderCard = () => {
    const title = 'HarnessMate CLI · TUI';
    const resumedTag = session.resumed ? ` ${style.yellow('[已恢复]')}` : '';
    writeOutLine(style.cyan('╭──────────────────────────────────────────────────────────╮'));
    writeOutLine(`${style.cyan('│')} ${style.bold(title.padEnd(56))} ${style.cyan('│')}`);
    writeOutLine(style.cyan('╰──────────────────────────────────────────────────────────╯'));
    writeOutLine(`  会话 ID  : ${session.nativeSessionId}${resumedTag}`);
    writeOutLine(`  工作目录 : ${state.cwd}`);
    writeOutLine(`  模型端点 : ${state.sanitizedBaseUrl}`);
    writeOutLine(`  当前模型 : ${style.bold(state.model)}`);
    writeOutLine(`  权限模式 : ${state.permissionMode}   最大步数: ${state.maxSteps}`);
    if (session.recoveryNotice) {
      writeOutLine(`  ${style.yellow('[警告]')} ${redactSecrets(session.recoveryNotice, apiKey)}`);
    }
    writeOutLine(style.dim('  输入任务开始对话，/help 查看命令，末尾 \\ 换行，Ctrl+C 取消或连按两次退出。'));
  };

  const renderHelp = () => {
    writeOutLine(style.bold('可用命令:'));
    writeOutLine('  /help                显示帮助信息');
    writeOutLine('  /status              查看会话状态、用量与凭据配置');
    writeOutLine('  /mode <plan|manual>  切换权限模式（保留当前会话上下文）');
    writeOutLine('  /models              查询当前端点的可用模型列表');
    writeOutLine('  /model <id>          切换模型（按检查点绑定规则新建会话）');
    writeOutLine('  /max-steps <1..40>   设置单轮最大步数');
    writeOutLine('  /new                 关闭当前会话并开启新会话');
    writeOutLine('  /resume <uuid>       恢复指定 UUID 的持久化会话');
    writeOutLine('  /clear               清空终端屏幕');
    writeOutLine('  /exit | /quit        退出 TUI');
    writeOutLine(style.dim('提示: 行尾输入 \\ 可续行；执行中按 Ctrl+C 取消本轮，空闲时 2 秒内连按两次 Ctrl+C 退出。'));
  };

  const renderStatus = () => {
    const resumedTag = session.resumed ? ' (已恢复)' : '';
    writeOutLine(style.bold('会话状态:'));
    writeOutLine(`  会话 ID    : ${session.nativeSessionId}${resumedTag}`);
    writeOutLine(`  工作目录   : ${state.cwd}`);
    writeOutLine(`  模型端点   : ${state.sanitizedBaseUrl}`);
    writeOutLine(`  当前模型   : ${state.model}`);
    writeOutLine(`  权限模式   : ${state.permissionMode}`);
    writeOutLine(`  最大步数   : ${state.maxSteps}`);
    writeOutLine(`  已完成轮次 : ${state.turnCount}`);
    writeOutLine(
      `  累计用量   : 输入 ${state.usage.inputTokens} / 输出 ${state.usage.outputTokens} / 缓存 ${state.usage.cachedTokens} tokens`,
    );
    writeOutLine(`  持久化目录 : ${state.stateDir ?? '未启用（无状态）'}`);
    writeOutLine(`  凭据状态   : ${apiKey ? '已配置' : '未配置'}`);
    if (session.recoveryNotice) {
      writeOutLine(`  ${style.yellow('[警告]')} ${redactSecrets(session.recoveryNotice, apiKey)}`);
    }
  };

  const cleanupAndFinish = (code) => {
    if (finished) return;
    finished = true;
    mode = 'closing';
    exitCode = code;
    if (signalSource && typeof signalSource.off === 'function') {
      signalSource.off('SIGINT', handleSigint);
    }
    try {
      activeCommandController?.abort();
    } catch {
      // Ignore abort errors on shutdown.
    }
    try {
      session?.close();
    } catch {
      // Best-effort close.
    }
    try {
      rl?.close();
    } catch {
      // Ignore close errors.
    }
    resolveDone({ exitCode, nativeSessionId: session?.nativeSessionId });
  };

  const handleSlashCommand = async (trimmed) => {
    const match = /^\/(\S*)(?:\s+([\s\S]*))?$/.exec(trimmed);
    const cmd = (match?.[1] ?? '').toLowerCase();
    const arg = (match?.[2] ?? '').trim();

    if (!cmd) {
      writeOutLine(`${style.red('[错误]')} 未知命令 "/"，输入 /help 查看可用命令。`);
      return;
    }

    switch (cmd) {
      case 'help':
        renderHelp();
        return;
      case 'status':
        renderStatus();
        return;
      case 'mode': {
        if (!arg) {
          writeOutLine(`当前权限模式: ${state.permissionMode}。用法: /mode <plan|manual>`);
          return;
        }
        const nextMode = arg.toLowerCase();
        if (nextMode !== 'plan' && nextMode !== 'manual') {
          writeOutLine(`${style.red('[错误]')} 无效模式 "${arg}"，仅支持 plan 或 manual。`);
          return;
        }
        if (nextMode === state.permissionMode) {
          writeOutLine(`当前已是 ${nextMode} 模式。`);
          return;
        }
        state.permissionMode = nextMode;
        writeOutLine(`已切换权限模式为 ${style.bold(nextMode)}（会话 ${session.nativeSessionId} 与上下文已保留）。`);
        return;
      }
      case 'models': {
        const controller = new AbortController();
        activeCommandController = controller;
        try {
          const result = await fetchAvailableModels({
            baseUrl: state.baseUrl,
            apiKey,
            fetchImpl,
            signal: controller.signal,
          });
          if (!result.ok) {
            writeOutLine(`${style.yellow('[提示]')} 无法获取模型列表（${redactSecrets(result.reason, apiKey)}）。`);
            writeOutLine(`  当前配置模型: ${style.bold(state.model)}`);
            return;
          }
          if (result.models.length === 0) {
            writeOutLine('端点返回空模型列表。');
            writeOutLine(`  当前配置模型: ${style.bold(state.model)}`);
            return;
          }
          writeOutLine(style.bold(`可用模型（共 ${result.models.length}${result.truncated ? '+' : ''} 个）:`));
          for (const id of result.models) {
            const isCurrent = id === state.model;
            const prefix = isCurrent ? style.green('*') : ' ';
            const suffix = isCurrent ? style.dim(' (当前)') : '';
            writeOutLine(`  ${prefix} ${id}${suffix}`);
          }
          if (result.truncated) {
            writeOutLine(style.dim(`  ... 仅展示前 ${MAX_MODELS_COUNT} 个模型`));
          }
        } finally {
          if (activeCommandController === controller) {
            activeCommandController = null;
          }
        }
        return;
      }
      case 'model': {
        if (!arg) {
          writeOutLine(`当前模型: ${state.model}。用法: /model <模型ID>`);
          return;
        }
        if (/[\r\n\0]/.test(arg)) {
          writeOutLine(`${style.red('[错误]')} 模型 ID 不能包含换行或控制字符。`);
          return;
        }
        const nextModel = arg.trim();
        if (nextModel === state.model) {
          writeOutLine(`当前已在使用模型 ${nextModel}。`);
          return;
        }
        const prevSessionId = session.nativeSessionId;
        const prevModel = state.model;
        const hadContext = Boolean(state.stateDir || state.turnCount > 0 || session.resumed);
        let nextSession;
        try {
          nextSession = sessionFactory(
            getSessionConfig({ model: nextModel, nativeSessionId: undefined }),
            handleSessionEvent,
          );
        } catch (err) {
          writeOutLine(`${style.red('[错误]')} 切换模型失败: ${redactSecrets(err?.message || '未知错误', apiKey)}`);
          return;
        }
        const oldSession = session;
        session = nextSession;
        oldSession.close();
        state.model = nextModel;
        state.turnCount = 0;
        state.usage = session.usage ? { ...session.usage } : { inputTokens: 0, outputTokens: 0, cachedTokens: 0 };

        writeOutLine(`已切换模型: ${prevModel} -> ${style.bold(nextModel)}`);
        if (state.stateDir) {
          writeOutLine(
            `${style.yellow('[提示]')} 持久化检查点绑定于原模型，已为你新建会话: ${session.nativeSessionId}`,
          );
          writeOutLine(`  原会话 ID: ${prevSessionId}（已保留，切回原模型后可通过 /resume 恢复）。`);
        } else if (hadContext) {
          writeOutLine(
            `${style.yellow('[提示]')} 会话实例绑定于原模型，已开启新会话: ${session.nativeSessionId}（原会话 ID: ${prevSessionId}）。`,
          );
        } else {
          writeOutLine(`  新会话 ID: ${session.nativeSessionId}（原会话 ID: ${prevSessionId}）。`);
        }
        return;
      }
      case 'max-steps': {
        if (!arg) {
          writeOutLine(`当前单轮最大步数: ${state.maxSteps}。用法: /max-steps <${MIN_MAX_STEPS}..${MAX_MAX_STEPS}>`);
          return;
        }
        let nextSteps;
        try {
          nextSteps = parseMaxSteps(arg);
        } catch (err) {
          writeOutLine(`${style.red('[错误]')} ${err.message}`);
          return;
        }
        state.maxSteps = nextSteps;
        writeOutLine(`已更新单轮最大步数为 ${style.bold(String(nextSteps))}。`);
        return;
      }
      case 'new': {
        const prevSessionId = session.nativeSessionId;
        let nextSession;
        try {
          nextSession = sessionFactory(
            getSessionConfig({ nativeSessionId: undefined }),
            handleSessionEvent,
          );
        } catch (err) {
          writeOutLine(`${style.red('[错误]')} 创建新会话失败: ${redactSecrets(err?.message || '未知错误', apiKey)}`);
          return;
        }
        const oldSession = session;
        session = nextSession;
        oldSession.close();
        state.turnCount = 0;
        state.usage = session.usage ? { ...session.usage } : { inputTokens: 0, outputTokens: 0, cachedTokens: 0 };
        writeOutLine(`已开启新会话: ${style.bold(session.nativeSessionId)}（上一会话: ${prevSessionId}）。`);
        return;
      }
      case 'resume': {
        if (!arg) {
          writeOutLine('用法: /resume <会话-UUID>');
          return;
        }
        let targetId;
        try {
          targetId = normalizeUuid(arg);
        } catch (err) {
          writeOutLine(`${style.red('[错误]')} ${err.message}`);
          return;
        }
        if (!state.stateDir) {
          writeOutLine(`${style.red('[错误]')} 恢复会话需要配置 HM_STATE_DIR。`);
          return;
        }
        if (targetId === session.nativeSessionId) {
          writeOutLine(`当前已处于会话 ${targetId}。`);
          return;
        }
        let nextSession;
        try {
          nextSession = sessionFactory(
            getSessionConfig({ nativeSessionId: targetId }),
            handleSessionEvent,
          );
        } catch (err) {
          writeOutLine(
            `${style.red('[错误]')} 恢复会话失败: ${redactSecrets(err?.message || '未知错误', apiKey)}（已保持当前会话 ${session.nativeSessionId}）。`,
          );
          return;
        }
        const oldSession = session;
        session = nextSession;
        oldSession.close();
        state.turnCount = 0;
        state.usage = session.usage ? { ...session.usage } : { inputTokens: 0, outputTokens: 0, cachedTokens: 0 };
        writeOutLine(`已恢复会话: ${style.bold(session.nativeSessionId)}`);
        if (session.recoveryNotice) {
          writeOutLine(`${style.yellow('[警告]')} ${redactSecrets(session.recoveryNotice, apiKey)}`);
        }
        return;
      }
      case 'clear':
        if (effectiveIsTTY) {
          writeOut('\x1b[2J\x1b[H');
        }
        return;
      case 'exit':
      case 'quit':
        writeOutLine('已退出 HarnessMate TUI。');
        cleanupAndFinish(0);
        return;
      default:
        writeOutLine(`${style.red('[错误]')} 未知命令 "/${cmd}"，输入 /help 查看可用命令。`);
    }
  };

  const runTurn = async (text) => {
    mode = 'running';
    try {
      const promise = session.start({
        turnId: randomUUID(),
        text,
        permissionMode: state.permissionMode,
        maxSteps: state.maxSteps,
      });
      activeTurnPromise = promise;
      await promise;
    } catch (err) {
      ensureFreshLine();
      writeOutLine(`${style.red('[错误]')} ${redactSecrets(err?.message || '执行失败', apiKey)}`);
    } finally {
      activeTurnPromise = null;
      pendingApproval = null;
      if (mode !== 'closing') {
        mode = 'idle';
      }
      if (inputClosed) {
        cleanupAndFinish(exitCode);
      } else if (!finished) {
        showPrompt();
      }
    }
  };

  const idleQueue = [];
  let drainingIdleQueue = false;

  const drainIdleQueue = async () => {
    if (drainingIdleQueue) return;
    drainingIdleQueue = true;
    try {
      while (idleQueue.length > 0 && !finished) {
        if (mode !== 'idle') break;
        const nextText = idleQueue.shift();
        const trimmed = nextText.trim();
        if (!trimmed) {
          showPrompt();
          continue;
        }
        if (trimmed.startsWith('/')) {
          await handleSlashCommand(trimmed);
          if (!finished && mode === 'idle') {
            if (inputClosed && idleQueue.length === 0) {
              cleanupAndFinish(exitCode);
            } else if (idleQueue.length === 0) {
              showPrompt();
            }
          }
        } else {
          await runTurn(nextText);
        }
      }
      if (!finished && inputClosed && mode === 'idle' && idleQueue.length === 0) {
        cleanupAndFinish(exitCode);
      }
    } finally {
      drainingIdleQueue = false;
    }
  };

  const handleSigint = () => {
    if (finished || mode === 'closing') return;

    if (activeCommandController) {
      lastIdleSigintAt = 0;
      writeOut('\n');
      activeCommandController.abort();
      return;
    }

    if (mode === 'approval' || mode === 'running') {
      lastIdleSigintAt = 0;
      if (mode === 'approval') {
        pendingApproval = null;
        mode = 'running';
      }
      const cancelled = session.cancel();
      if (cancelled) {
        writeOut('\n');
      }
      return;
    }

    if (multilineBuffer.length > 0) {
      multilineBuffer = [];
      lastIdleSigintAt = 0;
      writeOutLine('\n[已取消多行输入]');
      showPrompt();
      return;
    }

    const now = nowFn();
    if (lastIdleSigintAt > 0 && now - lastIdleSigintAt <= DOUBLE_SIGINT_WINDOW_MS) {
      writeOutLine('\n已退出 HarnessMate TUI。');
      cleanupAndFinish(0);
      return;
    }

    lastIdleSigintAt = now;
    writeOutLine(`\n${style.yellow('再按一次 Ctrl+C 或输入 /exit 退出')}`);
    showPrompt();
  };

  rl = createInterface({
    input,
    output,
    terminal: Boolean(effectiveIsTTY && input.isTTY && output.isTTY),
    crlfDelay: Infinity,
  });

  rl.on('SIGINT', handleSigint);
  if (signalSource && typeof signalSource.on === 'function') {
    signalSource.on('SIGINT', handleSigint);
  }

  rl.on('line', (rawLine) => {
    if (finished || mode === 'closing') return;

    if (mode === 'approval' && pendingApproval) {
      const { nativeRequestId } = pendingApproval;
      const decision = /^(y|yes)$/i.test(rawLine.trim()) ? 'allow_once' : 'deny';
      pendingApproval = null;
      mode = 'running';
      try {
        session.resolve(nativeRequestId, decision);
      } catch {
        // Ignore if approval already withdrawn/cancelled.
      }
      return;
    }

    if (mode === 'running') {
      if (rawLine.trim().length > 0) {
        writeErrLine(style.dim('[提示] 当前操作正在执行，请等待完成或按 Ctrl+C 取消。'));
      }
      return;
    }

    lastIdleSigintAt = 0;

    if (multilineBuffer.length === 0 && rawLine.trim() === '') {
      showPrompt();
      return;
    }

    if (rawLine.endsWith('\\')) {
      multilineBuffer.push(rawLine.slice(0, -1));
      showPrompt();
      return;
    }

    let fullText;
    if (multilineBuffer.length > 0) {
      multilineBuffer.push(rawLine);
      fullText = multilineBuffer.join('\n');
      multilineBuffer = [];
      if (fullText.trim() === '') {
        showPrompt();
        return;
      }
    } else {
      fullText = rawLine;
    }

    idleQueue.push(fullText);
    void drainIdleQueue();
  });

  rl.on('close', () => {
    if (finished) return;
    inputClosed = true;
    if (mode === 'approval' && pendingApproval) {
      const { nativeRequestId } = pendingApproval;
      pendingApproval = null;
      mode = 'running';
      try {
        session.resolve(nativeRequestId, 'deny');
      } catch {
        // Ignore if already settled.
      }
      return;
    }
    if (mode === 'idle' && !drainingIdleQueue && idleQueue.length === 0) {
      cleanupAndFinish(exitCode);
    }
  });

  renderHeaderCard();
  showPrompt();

  return donePromise;
}

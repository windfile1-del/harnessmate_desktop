import { randomUUID } from 'node:crypto';
import {
  closeSync,
  constants,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';

const IS_WIN = process.platform === 'win32';
const CHECKPOINT_VERSION = 1;
const MAX_CHECKPOINT_BYTES = 512 * 1024;
const MAX_HISTORY_PAIRS = 10;
const MAX_MESSAGE_CHARS = 4000;
const MAX_HISTORY_CHARS = 24_000;
const MAX_TURN_IDS = 200;
const MAX_TARGET_CHARS = 120;
const STALE_LOCK_GRACE_MS = 3000;
const SAFE_CMD_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,39}$/;
const LEADING_ENV_RE = /^[A-Za-z_][A-Za-z0-9_]*=(?:"(?:\\.|[^"])*"|'(?:\\.|[^'])*'|[^\s;|&<>]+)(?:\s+|$)/;

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SIDE_EFFECT_TOOLS = new Set(['edit_file', 'run_command']);

const activeProcessLocks = new Set();

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function normalizePathForCompare(targetPath) {
  const resolved = path.resolve(targetPath);
  return IS_WIN ? resolved.toLowerCase() : resolved;
}

export function isInsideOrEqual(rootPath, candidatePath) {
  const rootCmp = normalizePathForCompare(rootPath);
  const candCmp = normalizePathForCompare(candidatePath);
  if (candCmp === rootCmp) return true;
  const rel = path.relative(rootCmp, candCmp);
  if (rel === '' || rel === '.') return true;
  if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    return false;
  }
  const prefix = rootCmp.endsWith(path.sep) ? rootCmp : `${rootCmp}${path.sep}`;
  return candCmp.startsWith(prefix);
}

export function normalizeBaseUrl(baseUrl) {
  const parsed = new URL(String(baseUrl).trim());
  const basePath = parsed.pathname.replace(/\/+$/, '');
  return `${parsed.origin}${basePath}`;
}

export function normalizeUuid(value) {
  if (typeof value !== 'string' || !UUID_RE.test(value.trim())) {
    throw new Error('会话 ID 必须为有效的 UUID');
  }
  return value.trim().toLowerCase();
}

function validateRawAbsolutePath(rawPath) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) {
    throw new Error('stateDir 必须为非空绝对路径');
  }
  if (rawPath.includes('\0')) {
    throw new Error('stateDir 包含非法空字节');
  }
  const trimmed = rawPath.trim();
  if (trimmed.startsWith('\\\\') || trimmed.startsWith('//')) {
    throw new Error('stateDir 不允许使用 UNC 或设备路径');
  }
  if (IS_WIN) {
    const colonIdx = trimmed.indexOf(':');
    if (colonIdx !== -1) {
      const validDrive = colonIdx === 1 && /^[a-zA-Z]$/.test(trimmed[0]);
      if (!validDrive || trimmed.indexOf(':', colonIdx + 1) !== -1) {
        throw new Error('stateDir 包含非法路径字符');
      }
    }
  }
  if (!path.isAbsolute(trimmed)) {
    throw new Error('stateDir 必须为绝对路径');
  }
  return path.resolve(trimmed);
}

function resolveLogicalStatePath(resolvedPath) {
  const missingSegments = [];
  let current = resolvedPath;

  while (true) {
    let lst;
    try {
      lst = lstatSync(current);
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        const parent = path.dirname(current);
        if (parent === current) {
          throw new Error('stateDir 的根目录无效');
        }
        missingSegments.unshift(path.basename(current));
        current = parent;
        continue;
      }
      throw new Error(`无法访问 stateDir: ${err?.message || '未知错误'}`);
    }

    if (missingSegments.length === 0) {
      if (lst.isSymbolicLink()) {
        throw new Error('stateDir 不允许使用符号链接');
      }
      if (!lst.isDirectory()) {
        throw new Error('stateDir 必须是目录');
      }
      return { exists: true, realPath: realpathSync(current) };
    }

    const ancestorStat = statSync(current);
    if (!ancestorStat.isDirectory()) {
      throw new Error('stateDir 的父路径不是目录');
    }
    const ancestorReal = realpathSync(current);
    return {
      exists: false,
      realPath: path.join(ancestorReal, ...missingSegments),
    };
  }
}

export function validateStateDir(stateDir, cwd) {
  const resolved = validateRawAbsolutePath(stateDir);
  const { exists, realPath } = resolveLogicalStatePath(resolved);
  if (cwd) {
    const cwdReal = realpathSync(cwd);
    if (isInsideOrEqual(cwdReal, realPath)) {
      throw new Error('stateDir 必须独立于工作目录，不能位于工作目录内');
    }
  }
  return { resolved, exists, realPath };
}

export function redactSecrets(text, apiKey) {
  let out = String(text ?? '');
  if (typeof apiKey === 'string' && apiKey.length >= 4) {
    out = out.split(apiKey).join('[REDACTED]');
    try {
      const encoded = encodeURIComponent(apiKey);
      if (encoded && encoded !== apiKey) {
        out = out.split(encoded).join('[REDACTED]');
      }
    } catch {
      // Ignore URI encoding edge cases.
    }
  }
  out = out.replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, '[REDACTED PRIVATE KEY]');
  out = out.replace(/\bBearer\s+[^\s,;'"`]+/gi, 'Bearer [REDACTED]');
  out = out.replace(/\b(?:sk|pk)-[A-Za-z0-9_-]{8,}\b/g, '[REDACTED]');
  out = out.replace(/\b(?:gh[pous]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{20,})\b/g, '[REDACTED]');
  out = out.replace(/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, '[REDACTED]');
  out = out.replace(/\bAIza[0-9A-Za-z_-]{20,}\b/g, '[REDACTED]');
  out = out.replace(/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, '[REDACTED]');
  out = out.replace(/\bnpm_[A-Za-z0-9]{16,}\b/g, '[REDACTED]');
  out = out.replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, '[REDACTED]');
  out = out.replace(
    /\b((?:hm_|openai_|anthropic_)?api[_-]?key|access[_-]?token|secret[_-]?key|auth[_-]?token|authorization|password|passwd|client[_-]?secret|token)\s*([:=])\s*["']?[^\s,;'"`]+["']?/gi,
    '$1$2[REDACTED]',
  );
  return out;
}

function truncateText(text, maxChars) {
  if (text.length <= maxChars) return text;
  const suffix = '... [truncated]';
  return text.slice(0, Math.max(0, maxChars - suffix.length)) + suffix;
}

export function sanitizeHistoryPairs(pairs, apiKey) {
  const cleaned = [];
  for (const item of pairs) {
    if (!item || (item.role !== 'user' && item.role !== 'assistant') || typeof item.content !== 'string') {
      continue;
    }
    const content = truncateText(redactSecrets(item.content, apiKey), MAX_MESSAGE_CHARS);
    cleaned.push({ role: item.role, content });
  }

  // Keep only aligned user/assistant pairs.
  const aligned = [];
  for (let i = 0; i + 1 < cleaned.length; i += 2) {
    if (cleaned[i].role === 'user' && cleaned[i + 1].role === 'assistant') {
      aligned.push(cleaned[i], cleaned[i + 1]);
    }
  }

  // Bound by pair count (newest pairs kept).
  const maxMsgs = MAX_HISTORY_PAIRS * 2;
  let bounded = aligned.length > maxMsgs ? aligned.slice(aligned.length - maxMsgs) : aligned;

  // Bound by total characters, dropping oldest pairs first.
  let totalChars = bounded.reduce((sum, m) => sum + m.content.length, 0);
  while (bounded.length > 2 && totalChars > MAX_HISTORY_CHARS) {
    totalChars -= bounded[0].content.length + bounded[1].content.length;
    bounded = bounded.slice(2);
  }
  return bounded;
}

function summarizeCommandTarget(rawCommand, apiKey) {
  let rest = String(rawCommand ?? '').replace(/[\r\n]+/g, ' ').trim();
  while (rest) {
    const m = LEADING_ENV_RE.exec(rest);
    if (!m) break;
    rest = rest.slice(m[0].length).trimStart();
  }
  if (!rest) return 'run_command';

  let token = '';
  const first = rest[0];
  if (first === '"' || first === "'") {
    let i = 1;
    while (i < rest.length) {
      const ch = rest[i];
      if (ch === '\\' && first === '"' && i + 1 < rest.length && rest[i + 1] === '"') {
        token += '"';
        i += 2;
        continue;
      }
      if (ch === first) break;
      token += ch;
      i += 1;
    }
    if (i >= rest.length || rest[i] !== first) return 'run_command';
  } else {
    const m = /^[^\s;|&<>()$`'"]+/.exec(rest);
    if (!m) return 'run_command';
    token = m[0];
  }

  if (!token || /[;|&<>()$`'"=\r\n\0]/.test(token)) return 'run_command';
  const withoutDrive = /^[A-Za-z]:[\\/]/.test(token) ? token.slice(2) : token;
  if (/[:@]/.test(withoutDrive) || /[\\/]$/.test(token)) return 'run_command';

  const parts = withoutDrive.split(/[\\/]+/).filter(Boolean);
  const base = parts.at(-1) ?? '';
  if (!SAFE_CMD_NAME_RE.test(base)) return 'run_command';
  if (redactSecrets(base, apiKey) !== base) return 'run_command';
  return base;
}

export function sanitizePendingTarget(toolName, input, apiKey) {
  if (toolName === 'run_command') {
    return summarizeCommandTarget(input?.command, apiKey);
  }
  const raw = String(input?.path ?? '').replace(/[\r\n]+/g, ' ').trim();
  const redacted = redactSecrets(raw, apiKey);
  return truncateText(redacted || toolName, MAX_TARGET_CHARS);
}

export function formatRecoveryNotice(pending) {
  if (!pending) return null;
  return `上次会话中的 ${pending.toolName}（${pending.target}，轮次 ${pending.turnId}）在确认结果前中断，结果未知，请先核对磁盘文件与进程状态；系统不会自动重放该操作，本轮仅允许只读核查。`;
}

export function formatModelRecoveryInstruction(pending) {
  if (!pending) return '';
  const opLabel = pending.toolName === 'edit_file'
    ? 'file edit'
    : pending.toolName === 'run_command'
      ? 'command execution'
      : 'side-effect operation';
  return ` Recovery notice: a prior ${opLabel} was interrupted before confirmation; its outcome is UNKNOWN. This recovery turn is restricted to read-only inspection. Do not assume it succeeded or failed and never replay it automatically. Inspect the current workspace state and ask the user to verify first.`;
}

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    if (err && err.code === 'EPERM') return true;
    return false;
  }
}

function writeAtomicFileSync(filePath, content) {
  const dir = path.dirname(filePath);
  const tmpPath = path.join(dir, `.hm-ckpt-${process.pid}-${randomUUID()}.tmp`);
  let fd;
  try {
    fd = openSync(tmpPath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
    writeFileSync(fd, content, 'utf8');
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;

    let lastErr;
    for (let attempt = 0; attempt < 4; attempt += 1) {
      try {
        renameSync(tmpPath, filePath);
        lastErr = null;
        break;
      } catch (err) {
        lastErr = err;
        if (!(IS_WIN && err && (err.code === 'EPERM' || err.code === 'EBUSY'))) {
          throw err;
        }
      }
    }
    if (lastErr) throw lastErr;
  } catch (err) {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
    try { unlinkSync(tmpPath); } catch { /* ignore */ }
    throw err;
  }
}

function assertNotSymlinkIfExists(filePath, label) {
  let lst;
  try {
    lst = lstatSync(filePath);
  } catch (err) {
    if (err && err.code === 'ENOENT') return null;
    throw err;
  }
  if (lst.isSymbolicLink() || !lst.isFile()) {
    throw new Error(`${label}路径无效`);
  }
  return lst;
}

function acquireLock(lockPath) {
  const lockKey = normalizePathForCompare(lockPath);
  if (activeProcessLocks.has(lockKey)) {
    throw new Error('会话正在被其他实例使用，禁止并发写入');
  }

  const token = randomUUID();
  const payload = JSON.stringify({
    pid: process.pid,
    token,
    createdAt: new Date().toISOString(),
  }) + '\n';

  for (let attempt = 0; attempt < 2; attempt += 1) {
    let fd;
    try {
      fd = openSync(lockPath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
      writeFileSync(fd, payload, 'utf8');
      fsyncSync(fd);
      closeSync(fd);
      fd = undefined;
      activeProcessLocks.add(lockKey);
      return { lockKey, token };
    } catch (err) {
      if (fd !== undefined) {
        try { closeSync(fd); } catch { /* ignore */ }
      }
      if (!err || err.code !== 'EEXIST') {
        throw err;
      }

      const lst = assertNotSymlinkIfExists(lockPath, '会话锁');
      if (!lst) continue;

      let existing = null;
      try {
        existing = JSON.parse(readFileSync(lockPath, 'utf8'));
      } catch {
        // Could be mid-write or corrupted from a crash.
      }

      const pid = existing?.pid;
      if (pid === process.pid) {
        throw new Error('会话正在被其他实例使用，禁止并发写入');
      }
      const isDeadOwner = Number.isInteger(pid) && !isProcessAlive(pid);
      const isCorruptStale = !Number.isInteger(pid) && (Date.now() - lst.mtimeMs > STALE_LOCK_GRACE_MS);

      if ((isDeadOwner || isCorruptStale) && attempt === 0) {
        try {
          unlinkSync(lockPath);
        } catch (unlinkErr) {
          if (!unlinkErr || unlinkErr.code !== 'ENOENT') {
            throw new Error('会话正在被其他实例使用，禁止并发写入');
          }
        }
        continue;
      }

      throw new Error('会话正在被其他实例使用，禁止并发写入');
    }
  }

  throw new Error('会话正在被其他实例使用，禁止并发写入');
}

function verifyLockOwnership(lockPath, token) {
  const lst = assertNotSymlinkIfExists(lockPath, '会话锁');
  if (!lst) {
    throw new Error('会话锁已失效，停止写入');
  }
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(lockPath, 'utf8'));
  } catch {
    throw new Error('会话锁已损坏，停止写入');
  }
  if (!parsed || parsed.token !== token || parsed.pid !== process.pid) {
    throw new Error('会话锁已被其他实例接管，停止写入');
  }
}

function parseAndValidateCheckpoint(raw, expectedId, expectedScope) {
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    throw new Error('会话检查点已损坏');
  }

  if (!isPlainObject(data) || data.version !== CHECKPOINT_VERSION) {
    throw new Error('会话检查点格式或版本不受支持');
  }
  if (data.nativeSessionId !== expectedId) {
    throw new Error('会话检查点标识不匹配');
  }
  if (
    !isPlainObject(data.scope) ||
    typeof data.scope.cwd !== 'string' || !data.scope.cwd ||
    typeof data.scope.baseUrl !== 'string' || !data.scope.baseUrl ||
    typeof data.scope.model !== 'string' || !data.scope.model
  ) {
    throw new Error('会话检查点缺少有效范围信息');
  }

  const savedBaseUrl = normalizeBaseUrl(data.scope.baseUrl);
  const sameCwd = normalizePathForCompare(data.scope.cwd) === normalizePathForCompare(expectedScope.cwd);
  const sameBaseUrl = savedBaseUrl === expectedScope.baseUrl;
  const sameModel = data.scope.model === expectedScope.model;
  if (!sameCwd || !sameBaseUrl || !sameModel) {
    const mismatches = [];
    if (!sameCwd) mismatches.push('工作目录');
    if (!sameBaseUrl) mismatches.push('模型端点');
    if (!sameModel) mismatches.push('模型');
    throw new Error(`会话检查点范围不匹配（${mismatches.join('、')}不一致）`);
  }

  if (!Array.isArray(data.history) || data.history.length % 2 !== 0) {
    throw new Error('会话检查点历史格式无效');
  }
  const history = [];
  for (let i = 0; i < data.history.length; i += 1) {
    const entry = data.history[i];
    const expectedRole = i % 2 === 0 ? 'user' : 'assistant';
    if (
      !isPlainObject(entry) ||
      entry.role !== expectedRole ||
      typeof entry.content !== 'string' ||
      'tool_calls' in entry ||
      'tool_call_id' in entry
    ) {
      throw new Error('会话检查点历史包含不受支持的条目');
    }
    history.push({ role: entry.role, content: entry.content });
  }

  if (!isPlainObject(data.usage)) {
    throw new Error('会话检查点用量格式无效');
  }
  const usage = {
    inputTokens: data.usage.inputTokens,
    outputTokens: data.usage.outputTokens,
    cachedTokens: data.usage.cachedTokens,
  };
  for (const val of Object.values(usage)) {
    if (typeof val !== 'number' || !Number.isFinite(val) || val < 0) {
      throw new Error('会话检查点用量数值无效');
    }
  }

  if (!Array.isArray(data.turnIds)) {
    throw new Error('会话检查点轮次记录无效');
  }
  const turnIds = [];
  for (const id of data.turnIds) {
    if (typeof id !== 'string' || !id.trim()) {
      throw new Error('会话检查点轮次 ID 无效');
    }
    turnIds.push(id);
  }

  let pendingSideEffect = null;
  if (data.pendingSideEffect !== null && data.pendingSideEffect !== undefined) {
    const p = data.pendingSideEffect;
    if (
      !isPlainObject(p) ||
      typeof p.toolCallId !== 'string' || !p.toolCallId ||
      typeof p.turnId !== 'string' || !p.turnId ||
      !SIDE_EFFECT_TOOLS.has(p.toolName) ||
      typeof p.target !== 'string' || !p.target ||
      typeof p.startedAt !== 'string' || !p.startedAt
    ) {
      throw new Error('会话检查点未完成副作用标记无效');
    }
    const safeTarget = sanitizePendingTarget(
      p.toolName,
      p.toolName === 'edit_file' ? { path: p.target } : { command: p.target },
    );
    pendingSideEffect = {
      toolCallId: p.toolCallId,
      turnId: p.turnId,
      toolName: p.toolName,
      target: safeTarget,
      startedAt: p.startedAt,
    };
  }

  return {
    nativeSessionId: expectedId,
    scope: expectedScope,
    history,
    usage,
    turnIds,
    pendingSideEffect,
  };
}

export class SessionCheckpoint {
  #filePath;
  #lockPath;
  #lockKey;
  #lockToken;
  #scope;
  #nativeSessionId;
  #released = false;
  #exitHandler;

  constructor({ filePath, lockPath, lockKey, lockToken, scope, nativeSessionId }) {
    this.#filePath = filePath;
    this.#lockPath = lockPath;
    this.#lockKey = lockKey;
    this.#lockToken = lockToken;
    this.#scope = scope;
    this.#nativeSessionId = nativeSessionId;
    this.#exitHandler = () => {
      this.release();
    };
    process.once('exit', this.#exitHandler);
  }

  get filePath() {
    return this.#filePath;
  }

  get released() {
    return this.#released;
  }

  save({ history, usage, turnIds, pendingSideEffect, apiKey }) {
    if (this.#released) {
      throw new Error('会话已关闭，无法写入检查点');
    }
    verifyLockOwnership(this.#lockPath, this.#lockToken);
    assertNotSymlinkIfExists(this.#filePath, '会话检查点');

    const safeHistory = sanitizeHistoryPairs(history, apiKey);
    const boundedTurnIds = turnIds.length > MAX_TURN_IDS
      ? turnIds.slice(turnIds.length - MAX_TURN_IDS)
      : [...turnIds];

    const payload = {
      version: CHECKPOINT_VERSION,
      nativeSessionId: this.#nativeSessionId,
      scope: {
        cwd: this.#scope.cwd,
        baseUrl: this.#scope.baseUrl,
        model: this.#scope.model,
      },
      updatedAt: new Date().toISOString(),
      history: safeHistory,
      usage: {
        inputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens,
        cachedTokens: usage.cachedTokens,
      },
      turnIds: boundedTurnIds,
      pendingSideEffect: pendingSideEffect
        ? {
            toolCallId: pendingSideEffect.toolCallId,
            turnId: pendingSideEffect.turnId,
            toolName: pendingSideEffect.toolName,
            target: sanitizePendingTarget(
              pendingSideEffect.toolName,
              pendingSideEffect.toolName === 'edit_file'
                ? { path: pendingSideEffect.target }
                : { command: pendingSideEffect.target },
              apiKey,
            ),
            startedAt: pendingSideEffect.startedAt,
          }
        : null,
    };

    writeAtomicFileSync(this.#filePath, JSON.stringify(payload, null, 2) + '\n');
  }

  release() {
    if (this.#released) return;
    this.#released = true;
    process.off('exit', this.#exitHandler);
    activeProcessLocks.delete(this.#lockKey);
    try {
      const lst = assertNotSymlinkIfExists(this.#lockPath, '会话锁');
      if (!lst) return;
      const parsed = JSON.parse(readFileSync(this.#lockPath, 'utf8'));
      if (parsed && parsed.token === this.#lockToken && parsed.pid === process.pid) {
        unlinkSync(this.#lockPath);
      }
    } catch {
      // Best-effort release on teardown.
    }
  }
}

export function openSessionCheckpoint({ stateDir, nativeSessionId, cwd, baseUrl, model, apiKey }) {
  const cwdReal = realpathSync(cwd);
  const scope = {
    cwd: cwdReal,
    baseUrl: normalizeBaseUrl(baseUrl),
    model: model.trim(),
  };

  const resuming = nativeSessionId !== undefined && nativeSessionId !== null;
  const sessionId = resuming ? normalizeUuid(nativeSessionId) : randomUUID();

  const dirCheck = validateStateDir(stateDir, cwdReal);
  let stateDirReal;
  if (resuming) {
    if (!dirCheck.exists) {
      throw new Error('找不到对应的会话检查点');
    }
    stateDirReal = dirCheck.realPath;
  } else {
    if (!dirCheck.exists) {
      mkdirSync(dirCheck.resolved, { recursive: true, mode: 0o700 });
    }
    const afterCheck = validateStateDir(stateDir, cwdReal);
    stateDirReal = afterCheck.realPath;
  }

  const filePath = path.join(stateDirReal, `${sessionId}.json`);
  const lockPath = path.join(stateDirReal, `${sessionId}.lock`);

  if (
    path.dirname(filePath) !== stateDirReal ||
    path.dirname(lockPath) !== stateDirReal ||
    !isInsideOrEqual(stateDirReal, filePath) ||
    !isInsideOrEqual(stateDirReal, lockPath)
  ) {
    throw new Error('会话检查点路径越界');
  }

  const { lockKey, token } = acquireLock(lockPath);
  const store = new SessionCheckpoint({
    filePath,
    lockPath,
    lockKey,
    lockToken: token,
    scope,
    nativeSessionId: sessionId,
  });

  try {
    if (resuming) {
      const lst = assertNotSymlinkIfExists(filePath, '会话检查点');
      if (!lst) {
        throw new Error('找不到对应的会话检查点');
      }
      if (lst.size > MAX_CHECKPOINT_BYTES) {
        throw new Error('会话检查点体积超出限制');
      }
      const raw = readFileSync(filePath, 'utf8');
      const state = parseAndValidateCheckpoint(raw, sessionId, scope);
      return { store, resumed: true, state };
    }

    const initial = {
      nativeSessionId: sessionId,
      scope,
      history: [],
      usage: { inputTokens: 0, outputTokens: 0, cachedTokens: 0 },
      turnIds: [],
      pendingSideEffect: null,
    };
    store.save({ ...initial, apiKey });
    return { store, resumed: false, state: initial };
  } catch (err) {
    store.release();
    throw err;
  }
}

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const conflictKey = Symbol.for('harnessmate.codex.account-conflict');

export class CodexAccountConflict extends Error {
  readonly [conflictKey] = true;

  static [Symbol.hasInstance](value: unknown): boolean {
    if (this !== CodexAccountConflict) return Function.prototype[Symbol.hasInstance].call(this, value);
    return value instanceof Error && (value as CodexAccountConflict)[conflictKey] === true;
  }
}

interface AccountState {
  generation: number;
  mutating: boolean;
  opening: number;
  sessions: Set<() => boolean>;
}

// Separate bundled driver entries can point to the same Codex credential directory.
const stateKey = Symbol.for('harnessmate.codex.account-state');
const globals = globalThis as typeof globalThis & { [stateKey]?: Map<string, AccountState> };
const states = globals[stateKey] ??= new Map();

interface BrowserLoginLockState {
  activeOwner: { id: string; label?: string } | null;
}

// Official Codex browser OAuth binds a shared loopback callback server (default 127.0.0.1:1455),
// and starting a second browser login cancels the first one. Enforce a process-wide lock across all instances.
const browserLockKey = Symbol.for('harnessmate.codex.browser-login-lock');
const browserLockGlobals = globalThis as typeof globalThis & { [browserLockKey]?: BrowserLoginLockState };
const browserLoginLock: BrowserLoginLockState = browserLockGlobals[browserLockKey] ??= { activeOwner: null };

function canonicalHome(home: string): string {
  const resolved = path.resolve(home);
  try {
    return fs.realpathSync.native(resolved);
  } catch (error) {
    const parent = path.dirname(resolved);
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || parent === resolved) return resolved;
    return path.join(canonicalHome(parent), path.basename(resolved));
  }
}

export function codexAccountState(home: string): AccountState {
  const canonical = canonicalHome(home);
  const key = process.platform === 'win32' ? canonical.toLowerCase() : canonical;
  let state = states.get(key);
  if (!state) {
    state = { generation: 0, mutating: false, opening: 0, sessions: new Set() };
    states.set(key, state);
  }
  return state;
}

const MAX_FINGERPRINT_FILE_BYTES = 256 * 1024;

/**
 * Computes a lightweight content fingerprint of Codex external state files
 * (`auth.json` and `config.toml`) under `home` so long-lived `codex app-server`
 * processes and cached probes detect external account/workspace/gateway switches.
 */
export function fingerprintCodexHomeConfig(home: string): string {
  const canonical = canonicalHome(home);
  const hash = createHash('sha256');
  for (const name of ['auth.json', 'config.toml']) {
    const filePath = path.join(canonical, name);
    hash.update(name);
    hash.update('\0');
    try {
      const stat = fs.statSync(filePath);
      if (stat.isFile() && stat.size <= MAX_FINGERPRINT_FILE_BYTES) {
        hash.update('file:');
        hash.update(fs.readFileSync(filePath));
      } else {
        hash.update(`stat:${stat.size}:${Math.trunc(stat.mtimeMs)}`);
      }
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code ?? 'ERR';
      hash.update(`missing:${code}`);
    }
    hash.update('\0');
  }
  return hash.digest('hex');
}

export function assertCodexAccountReady(state: AccountState): void {
  if (state.mutating) throw new CodexAccountConflict('此 Codex 目录正在处理账号操作，请完成或取消后重试。');
}

export function beginCodexAccountMutation(state: AccountState): (invalidate: boolean) => void {
  assertCodexAccountReady(state);
  if (state.opening || [...state.sessions].some(isBusy => isBusy())) {
    throw new CodexAccountConflict('此 Codex 目录有会话正在连接或运行，请等待其结束。');
  }
  state.mutating = true;
  return invalidate => {
    if (invalidate) state.generation++;
    state.mutating = false;
  };
}

export function beginCodexAccountDirectoryDeletion(state: AccountState): (invalidate: boolean) => void {
  assertCodexAccountReady(state);
  if (state.opening || state.sessions.size > 0) {
    throw new CodexAccountConflict('此 Codex 目录仍有活动会话，请先关闭相关会话后再删除目录。');
  }
  state.mutating = true;
  return invalidate => {
    if (invalidate) state.generation++;
    state.mutating = false;
  };
}

export function beginCodexBrowserLogin(ownerId: string, ownerLabel?: string): () => void {
  if (browserLoginLock.activeOwner) {
    const active = browserLoginLock.activeOwner;
    const holder = active.label && active.label !== active.id
      ? `${active.label}（${active.id}）`
      : active.id;
    throw new CodexAccountConflict(
      `另一 Codex 实例 ${holder} 正在进行浏览器登录（本地回调端口互斥）。请先完成或取消该登录，或改用「设备码登录」并行授权。`,
    );
  }
  const token = { id: ownerId, label: ownerLabel };
  browserLoginLock.activeOwner = token;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    if (browserLoginLock.activeOwner === token) {
      browserLoginLock.activeOwner = null;
    }
  };
}

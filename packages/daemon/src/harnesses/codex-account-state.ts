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

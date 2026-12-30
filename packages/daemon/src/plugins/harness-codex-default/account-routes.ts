import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { PluginRouteRequest, PluginRouteResponse } from '@harnessmate/plugin-api';
import { CodexAppServerAdapter } from '../../harnesses/codex-adapter.js';
import {
  beginCodexAccountDirectoryDeletion,
  beginCodexBrowserLogin,
  codexAccountState,
  CodexAccountConflict,
} from '../../harnesses/codex-account-state.js';
import type { JsonRpcResponseError, StdioJsonRpcClient } from '../../harnesses/jsonrpc.js';

export const MANAGED_CODEX_INSTANCE_RE = /^codex-[a-f0-9-]{36}$/;
export const SHARED_CODEX_WORKSPACE_DIRS = [
  'sessions',
  'archived_sessions',
  'skills',
  'rules',
  'memories',
  'prompts',
] as const;

const verificationUrl = 'https://auth.openai.com/codex/device';
const ALLOWED_AUTH_ORIGIN = 'https://auth.openai.com';
const ALLOWED_BROWSER_AUTH_PATH = '/oauth/authorize';
const ALLOWED_CALLBACK_PATH = '/auth/callback';
const MAX_AUTH_URL_LENGTH = 4096;
const UNSAFE_URL_CHARS_RE = /[\s\x00-\x1f\x7f"'<>\\`]/;
const PKCE_CHALLENGE_RE = /^[A-Za-z0-9_-]{32,128}$/;
const OAUTH_STATE_RE = /^[A-Za-z0-9._~-]{16,256}$/;
const CALLBACK_CONFLICT_RE = /address already in use|eaddrinuse|port.*in use|\bbind\b|1455|callback server|login server/i;
const DEFAULT_LOGIN_TTL_MS = 15 * 60_000;
const terminalRetentionMs = 60_000;

export type CodexLoginMethod = 'browser' | 'deviceCode';
type LoginStatus = 'pending' | 'succeeded' | 'failed' | 'canceled' | 'expired' | 'unknown';
type TerminalStatus = Exclude<LoginStatus, 'pending'>;
type LoginView = {
  flowId: string;
  method?: CodexLoginMethod;
  status: LoginStatus;
  authUrl?: string;
  verificationUrl?: string;
  userCode?: string;
  expiresAt?: number;
};
export type CodexAccountAdapter = Pick<CodexAppServerAdapter, 'beginAccountMutation' | 'withAccountServer'>;

class AccountRouteError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

export function validateCodexBrowserAuthUrl(rawUrl: unknown): string {
  if (typeof rawUrl !== 'string' || !rawUrl || rawUrl.length > MAX_AUTH_URL_LENGTH) {
    throw new AccountRouteError(502, 'Codex 返回了无效的浏览器授权链接。');
  }
  if (rawUrl !== rawUrl.trim() || UNSAFE_URL_CHARS_RE.test(rawUrl)) {
    throw new AccountRouteError(502, 'Codex 返回的授权链接包含非法字符，已拒绝打开。');
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new AccountRouteError(502, 'Codex 返回了无法解析的浏览器授权链接。');
  }
  if (
    parsed.protocol !== 'https:' ||
    parsed.origin !== ALLOWED_AUTH_ORIGIN ||
    parsed.hostname !== 'auth.openai.com' ||
    parsed.port !== '' ||
    parsed.username !== '' ||
    parsed.password !== '' ||
    parsed.pathname !== ALLOWED_BROWSER_AUTH_PATH ||
    parsed.hash !== ''
  ) {
    throw new AccountRouteError(502, 'Codex 返回了不受信任的授权链接来源，已拒绝打开。');
  }

  const responseType = parsed.searchParams.get('response_type');
  const clientId = parsed.searchParams.get('client_id')?.trim();
  const challengeMethod = parsed.searchParams.get('code_challenge_method');
  const challenge = parsed.searchParams.get('code_challenge')?.trim();
  const state = parsed.searchParams.get('state')?.trim();
  const redirectUriRaw = parsed.searchParams.get('redirect_uri')?.trim();

  if (
    responseType !== 'code' ||
    !clientId ||
    challengeMethod !== 'S256' ||
    !challenge ||
    !PKCE_CHALLENGE_RE.test(challenge) ||
    !state ||
    !OAUTH_STATE_RE.test(state) ||
    !redirectUriRaw ||
    UNSAFE_URL_CHARS_RE.test(redirectUriRaw)
  ) {
    throw new AccountRouteError(502, 'Codex 返回的浏览器授权链接缺少必要的 OAuth 安全参数。');
  }

  let redirect: URL;
  try {
    redirect = new URL(redirectUriRaw);
  } catch {
    throw new AccountRouteError(502, 'Codex 返回了无效的本地回调地址。');
  }
  const portNum = Number(redirect.port);
  if (
    redirect.protocol !== 'http:' ||
    (redirect.hostname !== '127.0.0.1' && redirect.hostname !== 'localhost') ||
    !/^\d{4,5}$/.test(redirect.port) ||
    !Number.isInteger(portNum) ||
    portNum < 1024 ||
    portNum > 65535 ||
    redirect.pathname !== ALLOWED_CALLBACK_PATH ||
    redirect.username !== '' ||
    redirect.password !== '' ||
    redirect.search !== '' ||
    redirect.hash !== ''
  ) {
    throw new AccountRouteError(502, 'Codex 返回了不受信任的 OAuth 回调地址，已拒绝打开。');
  }

  return parsed.toString();
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((onResolve, onReject) => { resolve = onResolve; reject = onReject; });
  return { promise, resolve, reject };
}

class LoginFlow {
  readonly id = randomUUID();
  readonly done = deferred<void>();
  status: LoginStatus = 'pending';
  retainedUntil = Infinity;
  loginId?: string;
  rpc?: StdioJsonRpcClient;
  closing?: Promise<void>;
  canceling?: Promise<void>;
  failureDuringCancel = false;

  constructor(readonly method: CodexLoginMethod) {}

  finish(status: TerminalStatus): void {
    if (this.status !== 'pending') return;
    this.status = status;
    this.retainedUntil = Date.now() + terminalRetentionMs;
    this.done.resolve();
  }

  observe(success: boolean): void {
    if (!success && this.canceling) {
      this.failureDuringCancel = true;
    } else {
      this.finish(success ? 'succeeded' : 'failed');
    }
  }

  view(): LoginView { return { flowId: this.id, status: this.status }; }
}

export interface CodexAccountSessionWorkspace {
  accountId: string;
  name: string | null;
  kind: 'personal' | 'workspace' | null;
  isDeactivated: boolean;
}

export interface CodexAccountSessionSummary {
  sessionId: string;
  email: string | null;
  displayName: string | null;
  isActive: boolean;
  selectedWorkspaceAccountId: string | null;
  workspaces: CodexAccountSessionWorkspace[];
}

export interface CodexAccountSessionsView {
  supported: boolean;
  supportsChatgptAccountSwitching: boolean;
  activeSessionId: string | null;
  sessions: CodexAccountSessionSummary[];
}

function normalizeAccountSessions(raw: unknown): CodexAccountSessionsView {
  const obj = (raw && typeof raw === 'object' ? raw : {}) as {
    supportsChatgptAccountSwitching?: unknown;
    activeSessionId?: unknown;
    sessions?: unknown;
  };
  const rawSessions = Array.isArray(obj.sessions) ? obj.sessions : [];
  const sessions: CodexAccountSessionSummary[] = rawSessions.flatMap((entry) => {
    if (!entry || typeof entry !== 'object') return [];
    const rec = entry as Record<string, unknown>;
    const sessionId = typeof rec.sessionId === 'string' && rec.sessionId.trim() ? rec.sessionId.trim() : '';
    if (!sessionId) return [];
    const rawWorkspaces = Array.isArray(rec.workspaces) ? rec.workspaces : [];
    const workspaces: CodexAccountSessionWorkspace[] = rawWorkspaces.flatMap((ws) => {
      if (!ws || typeof ws !== 'object') return [];
      const w = ws as Record<string, unknown>;
      const accountId = typeof w.accountId === 'string' && w.accountId.trim() ? w.accountId.trim() : '';
      if (!accountId) return [];
      return [{
        accountId,
        name: typeof w.name === 'string' && w.name.trim() ? w.name.trim().slice(0, 160) : null,
        kind: w.kind === 'personal' || w.kind === 'workspace' ? w.kind : null,
        isDeactivated: w.isDeactivated === true,
      }];
    });
    return [{
      sessionId,
      email: typeof rec.email === 'string' && rec.email.trim() ? rec.email.trim().slice(0, 320) : null,
      displayName: typeof rec.displayName === 'string' && rec.displayName.trim() ? rec.displayName.trim().slice(0, 160) : null,
      isActive: rec.isActive === true,
      selectedWorkspaceAccountId:
        typeof rec.selectedWorkspaceAccountId === 'string' && rec.selectedWorkspaceAccountId.trim()
          ? rec.selectedWorkspaceAccountId.trim()
          : null,
      workspaces,
    }];
  });
  return {
    supported: true,
    supportsChatgptAccountSwitching: obj.supportsChatgptAccountSwitching === true,
    activeSessionId: typeof obj.activeSessionId === 'string' && obj.activeSessionId.trim() ? obj.activeSessionId.trim() : null,
    sessions,
  };
}

async function readAccount(rpc: StdioJsonRpcClient) {
  const result = await rpc.request<{
    account?: { type?: string; email?: string; planType?: string; workspaceName?: string };
    userId?: string;
    workspaceRouting?: { chatgptAccountId?: string; backendOrigin?: string };
    requiresOpenaiAuth: boolean;
  }>('account/read', { refreshToken: false }, 8_000);
  if (typeof result?.requiresOpenaiAuth !== 'boolean') throw new Error('Invalid Codex account response');
  const account = result?.account;
  const kind = account?.type === 'chatgpt' ? 'chatgpt' : account?.type === 'apiKey' ? 'apiKey' : account ? 'other' : 'signedOut';
  return {
    kind,
    ...(kind === 'chatgpt' && typeof account?.email === 'string' ? { email: account.email.slice(0, 320) } : {}),
    ...(kind === 'chatgpt' && typeof account?.planType === 'string' ? { planType: account.planType.slice(0, 64) } : {}),
    ...(kind === 'chatgpt' && typeof account?.workspaceName === 'string' && account.workspaceName.trim()
      ? { workspaceName: account.workspaceName.trim().slice(0, 160) }
      : {}),
    ...(kind === 'chatgpt' && typeof result?.workspaceRouting?.chatgptAccountId === 'string' && result.workspaceRouting.chatgptAccountId.trim()
      ? { chatgptAccountId: result.workspaceRouting.chatgptAccountId.trim().slice(0, 128) }
      : {}),
  };
}

class CodexAccountController {
  private login?: LoginFlow;

  constructor(
    private readonly harnessId: string,
    private readonly displayName: string | undefined,
    private readonly adapter: CodexAccountAdapter,
    private readonly cwd: string,
    private readonly lifetime: AbortSignal,
    private readonly loginTtlMs: number,
  ) {}

  read() {
    return this.adapter.withAccountServer(this.cwd, readAccount, this.lifetime);
  }

  listSessions(): Promise<CodexAccountSessionsView> {
    return this.adapter.withAccountServer(this.cwd, async (rpc) => {
      try {
        const res = await rpc.request('accountSession/list', { refreshWorkspaceMetadata: true }, 10_000);
        return normalizeAccountSessions(res);
      } catch (error) {
        const rpcError = error as Partial<JsonRpcResponseError> | undefined;
        if (rpcError?.name === 'JsonRpcResponseError' && (rpcError.code === -32601 || rpcError.code === -32602)) {
          return { supported: false, supportsChatgptAccountSwitching: false, activeSessionId: null, sessions: [] };
        }
        throw error;
      }
    }, this.lifetime);
  }

  async switchSession(sessionId: string, accountId: string) {
    const release = this.adapter.beginAccountMutation(this.cwd);
    let invalidate = false;
    try {
      return await this.adapter.withAccountServer(this.cwd, async (rpc) => {
        try {
          const switched = await rpc.request<Record<string, unknown>>(
            'accountSession/switch',
            { sessionId, accountId, allowBrowserLogin: false },
            15_000,
          );
          if (switched && typeof switched === 'object' && typeof switched.auth_url === 'string') {
            throw new AccountRouteError(409, '目标工作区需要重新进行浏览器 SSO 登录，请点击上方「浏览器登录」或退出后重新登录。');
          }
          invalidate = true;
          const account = await readAccount(rpc).catch(() => null);
          return {
            sessions: normalizeAccountSessions(switched),
            account,
          };
        } catch (error) {
          const rpcError = error as Partial<JsonRpcResponseError> | undefined;
          if (rpcError?.name === 'JsonRpcResponseError' && (rpcError.code === -32601 || rpcError.code === -32602)) {
            throw new AccountRouteError(501, '当前 Codex CLI 版本不支持工作区/账号会话切换。');
          }
          throw error;
        }
      }, this.lifetime);
    } finally {
      release(invalidate);
    }
  }

  async start(method: CodexLoginMethod = 'deviceCode'): Promise<LoginView> {
    const releaseMutation = this.adapter.beginAccountMutation(this.cwd);
    let releaseBrowserLock: (() => void) | undefined;
    if (method === 'browser') {
      try {
        releaseBrowserLock = beginCodexBrowserLogin(this.harnessId, this.displayName);
      } catch (error) {
        releaseMutation(false);
        throw error;
      }
    }
    const release = (invalidate: boolean) => {
      releaseBrowserLock?.();
      releaseMutation(invalidate);
    };
    const flow = this.login = new LoginFlow(method);
    const initial = deferred<LoginView>();
    flow.closing = this.runLogin(flow, initial, release);
    const view = await initial.promise;
    if (view.status !== 'pending') await flow.closing;
    return view;
  }

  private async runLogin(flow: LoginFlow, initial: ReturnType<typeof deferred<LoginView>>, release: (invalidate: boolean) => void) {
    const beforeStartReply = new Map<string, boolean>();
    const abort = () => flow.finish('unknown');
    this.lifetime.addEventListener('abort', abort, { once: true });
    let invalidate = false;
    try {
      await this.adapter.withAccountServer(this.cwd, async rpc => {
        if ((await readAccount(rpc)).kind !== 'signedOut') {
          throw new AccountRouteError(409, '此 Codex 实例已有认证方式，请先检查当前登录状态。');
        }
        invalidate = true;
        let initialPendingPayload: Omit<LoginView, 'flowId' | 'status'>;
        let loginId: string;
        if (flow.method === 'browser') {
          const result = await rpc.request<{ type?: string; loginId?: string; authUrl?: string }>(
            'account/login/start', { type: 'chatgpt' }, 15_000);
          if (result?.type !== 'chatgpt' || typeof result.loginId !== 'string' || !result.loginId) {
            throw new AccountRouteError(502, 'Codex 返回了无法验证的浏览器登录信息。');
          }
          const safeAuthUrl = validateCodexBrowserAuthUrl(result.authUrl);
          loginId = result.loginId;
          initialPendingPayload = { method: 'browser', authUrl: safeAuthUrl };
        } else {
          const result = await rpc.request<{ type?: string; loginId?: string; userCode?: string; verificationUrl?: string }>(
            'account/login/start', { type: 'chatgptDeviceCode' }, 15_000);
          if (result?.type !== 'chatgptDeviceCode' || typeof result.loginId !== 'string' || !result.loginId ||
            typeof result.userCode !== 'string' || !/^[A-Za-z0-9-]{4,32}$/.test(result.userCode) ||
            result.verificationUrl !== verificationUrl) {
            throw new AccountRouteError(502, 'Codex 返回了无法验证的设备码登录信息。');
          }
          loginId = result.loginId;
          initialPendingPayload = { verificationUrl, userCode: result.userCode };
        }
        flow.loginId = loginId;
        flow.rpc = rpc;
        const early = beforeStartReply.get(loginId);
        beforeStartReply.clear();
        if (early !== undefined) flow.observe(early);
        const expiresAt = Date.now() + this.loginTtlMs;
        const timeout = setTimeout(() => flow.finish('expired'), this.loginTtlMs);
        timeout.unref();
        try {
          initial.resolve(flow.status === 'pending'
            ? { ...flow.view(), ...initialPendingPayload, expiresAt }
            : flow.view());
          await flow.done.promise;
        } finally {
          clearTimeout(timeout);
          flow.rpc = undefined;
        }
      }, this.lifetime, {
        onNotification: (method, params) => {
          if (method !== 'account/login/completed' || !params || typeof params !== 'object') return;
          const { loginId, success } = params as { loginId?: unknown; success?: unknown };
          if (typeof loginId !== 'string' || typeof success !== 'boolean') return;
          if (loginId === flow.loginId) flow.observe(success);
          else if (!flow.loginId && beforeStartReply.size < 8) beforeStartReply.set(loginId, success);
        },
        onExit: () => flow.finish('unknown'),
      });
    } catch (error) {
      flow.finish('unknown');
      const rpcError = error as Partial<JsonRpcResponseError> | undefined;
      const isStartRpcError = rpcError?.name === 'JsonRpcResponseError' && rpcError.method === 'account/login/start';
      const unsupported = isStartRpcError && (rpcError.code === -32601 || rpcError.code === -32602);
      const callbackConflict = flow.method === 'browser' && isStartRpcError &&
        typeof rpcError.message === 'string' && CALLBACK_CONFLICT_RE.test(rpcError.message);
      if (unsupported) {
        initial.reject(new AccountRouteError(
          501,
          flow.method === 'browser'
            ? '此 Codex CLI 不支持浏览器直接登录，请升级 CLI 或改用设备码登录。'
            : '此 Codex CLI 不支持设备码登录，请升级 CLI 或在终端登录。',
        ));
      } else if (callbackConflict) {
        initial.reject(new AccountRouteError(
          409,
          '本地 OAuth 回调端口被其他登录进程占用，请先关闭其他正在登录的 Codex 进程，或改用「设备码登录」。',
        ));
      } else {
        initial.reject(error);
      }
    } finally {
      this.lifetime.removeEventListener('abort', abort);
      release(invalidate);
    }
  }

  async status(id: unknown, cancel: boolean): Promise<LoginView> {
    const flow = this.login;
    if (!flow || flow.id !== id || flow.retainedUntil <= Date.now()) {
      throw new AccountRouteError(404, '登录流程已失效，请检查当前账号状态。');
    }
    if (cancel && flow.status === 'pending' && flow.rpc && flow.loginId) {
      await (flow.canceling ??= this.cancel(flow, flow.rpc, flow.loginId));
    }
    if (flow.status !== 'pending') await flow.closing;
    return flow.view();
  }

  private async cancel(flow: LoginFlow, rpc: StdioJsonRpcClient, loginId: string) {
    try {
      const result = await rpc.request<{ status?: string }>('account/login/cancel', { loginId }, 5_000);
      if (result?.status === 'canceled') {
        flow.finish('canceled');
        return;
      }
      await Promise.race([flow.done.promise, delay(1000, undefined, { ref: false })]);
    } catch {
      // A lost reply leaves the result uncertain unless the completion notification settled it.
    }
    flow.finish(flow.failureDuringCancel ? 'failed' : 'unknown');
  }

  async logout() {
    const release = this.adapter.beginAccountMutation(this.cwd);
    let invalidate = false;
    try {
      return await this.adapter.withAccountServer(this.cwd, async rpc => {
        if ((await readAccount(rpc)).kind !== 'chatgpt') {
          throw new AccountRouteError(409, '此 Codex 实例当前没有已登录的 ChatGPT 账号。');
        }
        invalidate = true;
        await rpc.request('account/logout', undefined, 8_000);
        return readAccount(rpc);
      }, this.lifetime);
    } finally {
      release(invalidate);
    }
  }
}

function normalizePathForCompare(p: string): string {
  const resolved = path.resolve(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function unlinkDirectSymlinksInDir(dirPath: string): void {
  let entries: string[];
  try {
    entries = fs.readdirSync(dirPath);
  } catch {
    return;
  }
  for (const name of entries) {
    const full = path.join(dirPath, name);
    try {
      const st = fs.lstatSync(full);
      if (st.isSymbolicLink()) {
        fs.unlinkSync(full);
      }
    } catch {
      // ignore transient entry errors
    }
  }
}

export function linkSharedCodexWorkspaceDirs(sourceHome: string, targetHome: string): string[] {
  const syncedDirs: string[] = [];
  const linkType: fs.symlink.Type = process.platform === 'win32' ? 'junction' : 'dir';
  for (const dirName of SHARED_CODEX_WORKSPACE_DIRS) {
    const srcDir = path.join(sourceHome, dirName);
    const dstDir = path.join(targetHome, dirName);
    try {
      const srcStat = fs.statSync(srcDir);
      if (!srcStat.isDirectory()) continue;
    } catch {
      continue;
    }
    try {
      const existing = fs.lstatSync(dstDir);
      if (existing.isSymbolicLink()) {
        syncedDirs.push(dirName);
        continue;
      }
      // Leave pre-existing real directory untouched
      continue;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') continue;
    }
    try {
      fs.symlinkSync(srcDir, dstDir, linkType);
      syncedDirs.push(dirName);
    } catch {
      // Non-fatal if OS rejects symlink for an optional dir
    }
  }
  return syncedDirs;
}

export async function provisionWorkspaceEngineHome(params: {
  dataDir: string;
  instanceId: string;
  sourceHome: string;
  sessionId: string;
  accountId: string;
  binaryOverride?: string;
  extraArgs?: string[];
  lifetime: AbortSignal;
}): Promise<{
  instanceId: string;
  homeDir: string;
  account: Awaited<ReturnType<typeof readAccount>> | null;
  syncedDirs: string[];
}> {
  if (!MANAGED_CODEX_INSTANCE_RE.test(params.instanceId)) {
    throw new AccountRouteError(400, '无效的托管目录实例 ID。');
  }
  const sourceHome = path.resolve(params.sourceHome || path.join(os.homedir(), '.codex'));
  const sourceAuth = path.join(sourceHome, 'auth.json');
  if (!fs.existsSync(sourceAuth)) {
    throw new AccountRouteError(400, '主 Codex 目录尚未登录（未找到 auth.json），请先登录主账号。');
  }

  const profilesRoot = path.resolve(params.dataDir, 'codex-profiles');
  fs.mkdirSync(profilesRoot, { recursive: true, mode: 0o700 });
  if (fs.lstatSync(profilesRoot).isSymbolicLink()) {
    throw new AccountRouteError(403, '托管目录根路径异常（拒绝访问符号链接）。');
  }
  const targetDir = path.resolve(profilesRoot, params.instanceId);
  if (normalizePathForCompare(path.dirname(targetDir)) !== normalizePathForCompare(profilesRoot)) {
    throw new AccountRouteError(403, '目标目录超出托管目录边界。');
  }
  const existedBefore = fs.existsSync(targetDir);
  fs.mkdirSync(targetDir, { recursive: true, mode: 0o700 });
  if (fs.lstatSync(targetDir).isSymbolicLink()) {
    throw new AccountRouteError(403, '目标目录为符号链接，已拒绝写入。');
  }

  const cleanupOnFail = () => {
    if (existedBefore) return;
    try {
      unlinkDirectSymlinksInDir(targetDir);
      fs.rmSync(targetDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    } catch {
      // ignore cleanup error
    }
  };

  try {
    // Copy local login credentials + base config & model cache so zero extra login is needed
    fs.copyFileSync(sourceAuth, path.join(targetDir, 'auth.json'));
    try {
      fs.chmodSync(path.join(targetDir, 'auth.json'), 0o600);
    } catch {
      // ignore chmod on Windows
    }
    for (const fileName of ['config.toml', 'models_cache.json']) {
      const srcFile = path.join(sourceHome, fileName);
      if (fs.existsSync(srcFile)) {
        try {
          fs.copyFileSync(srcFile, path.join(targetDir, fileName));
        } catch {
          // non-fatal
        }
      }
    }

    // Switch this profile's JWT access_token silently to the target ChatGPT workspace BEFORE linking
    // large session directories so startup & token exchange finish in seconds.
    const tempAdapter = new CodexAppServerAdapter(
      params.binaryOverride,
      params.extraArgs ?? ['app-server', '--stdio'],
      { instanceId: params.instanceId, codexHome: targetDir },
    );
    const account = await tempAdapter.withAccountServer(
      params.dataDir,
      async (rpc) => {
        const switched = await rpc.request<Record<string, unknown>>(
          'accountSession/switch',
          { sessionId: params.sessionId, accountId: params.accountId, allowBrowserLogin: false },
          20_000,
        );
        if (switched && typeof switched === 'object' && typeof switched.auth_url === 'string') {
          throw new AccountRouteError(
            409,
            '目标工作区需要单独进行浏览器 SSO 授权，无法免登录复用。请新建独立托管账号并浏览器登录。',
          );
        }
        return readAccount(rpc).catch(() => null);
      },
      params.lifetime,
    );

    // Link shared session history, skills, rules, and memories to the primary ~/.codex directory
    const syncedDirs = linkSharedCodexWorkspaceDirs(sourceHome, targetDir);

    return {
      instanceId: params.instanceId,
      homeDir: targetDir,
      account,
      syncedDirs,
    };
  } catch (error) {
    cleanupOnFail();
    if (error instanceof AccountRouteError) throw error;
    const rpcError = error as Partial<JsonRpcResponseError> | undefined;
    if (rpcError?.name === 'JsonRpcResponseError' && (rpcError.code === -32601 || rpcError.code === -32602)) {
      throw new AccountRouteError(501, '当前 Codex CLI 版本不支持免登录工作区切换。');
    }
    throw new AccountRouteError(
      502,
      error instanceof Error ? `初始化工作区引擎失败：${error.message}` : '初始化工作区引擎失败。',
    );
  }
}

export function deleteManagedCodexHome(dataDir: string, instanceId: string): { deleted: boolean; existed: boolean } {
  if (!MANAGED_CODEX_INSTANCE_RE.test(instanceId)) {
    throw new AccountRouteError(400, '无效的托管目录实例 ID。');
  }
  const profilesRoot = path.resolve(dataDir, 'codex-profiles');
  let rootStat: fs.Stats;
  try {
    rootStat = fs.lstatSync(profilesRoot);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { deleted: false, existed: false };
    }
    throw new AccountRouteError(500, '无法检查托管目录根路径。');
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new AccountRouteError(403, '托管目录根路径异常（拒绝访问符号链接或非目录路径）。');
  }
  const profilesRootReal = fs.realpathSync.native(profilesRoot);
  const targetPath = path.resolve(profilesRoot, instanceId);
  if (
    normalizePathForCompare(path.dirname(targetPath)) !== normalizePathForCompare(profilesRoot) ||
    normalizePathForCompare(path.basename(targetPath)) !== normalizePathForCompare(instanceId)
  ) {
    throw new AccountRouteError(403, '目标目录超出托管目录边界。');
  }
  let targetStat: fs.Stats;
  try {
    targetStat = fs.lstatSync(targetPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { deleted: false, existed: false };
    }
    throw new AccountRouteError(500, '无法检查目标托管目录。');
  }
  if (targetStat.isSymbolicLink()) {
    throw new AccountRouteError(403, '拒绝删除符号链接或目录联接。');
  }
  if (!targetStat.isDirectory()) {
    throw new AccountRouteError(400, '目标路径不是目录。');
  }
  const targetReal = fs.realpathSync.native(targetPath);
  const expectedReal = path.resolve(profilesRootReal, instanceId);
  if (
    normalizePathForCompare(path.dirname(targetReal)) !== normalizePathForCompare(profilesRootReal) ||
    normalizePathForCompare(path.basename(targetReal)) !== normalizePathForCompare(instanceId) ||
    normalizePathForCompare(targetReal) !== normalizePathForCompare(expectedReal)
  ) {
    throw new AccountRouteError(403, '目标目录超出托管目录边界或包含符号链接/联接。');
  }

  const release = beginCodexAccountDirectoryDeletion(codexAccountState(targetReal));
  let deleted = false;
  try {
    // Always unlink shared directory junctions (sessions, skills, rules, memories) BEFORE
    // removing the managed profile folder so primary ~/.codex history is NEVER touched.
    unlinkDirectSymlinksInDir(targetReal);
    fs.rmSync(targetReal, { recursive: true, force: false, maxRetries: 3, retryDelay: 50 });
    deleted = true;
    return { deleted: true, existed: true };
  } finally {
    release(deleted);
  }
}

export interface CodexAccountRouteOptions {
  allowManagedHomeDeletion?: boolean;
  isConfiguredInstance?: (instanceId: string) => boolean;
  displayNames?: ReadonlyMap<string, string>;
  resolveSourceHome?: (harnessId: string) => string;
  binaryOverride?: string;
  extraArgs?: string[];
  loginTtlMs?: number;
}

export function createCodexAccountRoute(
  adapters: ReadonlyMap<string, CodexAccountAdapter>,
  cwd: string,
  runId: string,
  lifetime: AbortSignal,
  options?: CodexAccountRouteOptions,
) {
  const effectiveLoginTtlMs = options?.loginTtlMs && options.loginTtlMs > 0 ? options.loginTtlMs : DEFAULT_LOGIN_TTL_MS;
  const controllers = new Map(
    Array.from(adapters, ([id, adapter]) => [
      id,
      new CodexAccountController(id, options?.displayNames?.get(id), adapter, cwd, lifetime, effectiveLoginTtlMs),
    ]),
  );
  return async (req: PluginRouteRequest): Promise<PluginRouteResponse> => {
    const headers = { 'Cache-Control': 'no-store' };
    const fail = (status: number, message: string) => ({ status, headers, body: { ok: false, error: { message } } });
    if (req.principal?.kind !== 'local') return fail(403, '账号操作仅在本机可用。');
    if (req.method !== 'POST') return { ...fail(405, '此接口仅支持 POST。'), headers: { ...headers, Allow: 'POST' } };
    const body = req.body as {
      harnessId?: unknown;
      instanceId?: unknown;
      runId?: unknown;
      action?: unknown;
      flowId?: unknown;
      method?: unknown;
      sessionId?: unknown;
      accountId?: unknown;
    } | undefined;
    if (body?.runId !== runId) return fail(409, 'Codex 驱动已重新加载，请重新打开设置。');
    let loginMethod: CodexLoginMethod = 'deviceCode';
    try {
      lifetime.throwIfAborted();
      if (body?.action === 'deleteManagedHome') {
        if (!options?.allowManagedHomeDeletion) {
          return fail(403, '仅主 Codex 驱动实例支持删除托管目录。');
        }
        const instanceId = typeof body?.instanceId === 'string' ? body.instanceId : '';
        if (!MANAGED_CODEX_INSTANCE_RE.test(instanceId)) {
          return fail(400, '无效的托管目录实例 ID。');
        }
        if (controllers.has(instanceId) || options.isConfiguredInstance?.(instanceId)) {
          return fail(409, '请先从账号配置中移除此条目，再删除托管目录。');
        }
        const value = deleteManagedCodexHome(cwd, instanceId);
        return { headers, body: { ok: true, value } };
      }
      if (body?.action === 'provisionWorkspaceEngine') {
        if (!options?.allowManagedHomeDeletion) {
          return fail(403, '仅主 Codex 驱动实例支持创建工作区共享引擎。');
        }
        const sourceHarnessId = typeof body?.harnessId === 'string' ? body.harnessId.trim() : '';
        const instanceId = typeof body?.instanceId === 'string' ? body.instanceId.trim() : '';
        const sessionId = typeof body?.sessionId === 'string' ? body.sessionId.trim() : '';
        const accountId = typeof body?.accountId === 'string' ? body.accountId.trim() : '';
        if (!MANAGED_CODEX_INSTANCE_RE.test(instanceId)) {
          return fail(400, '无效的托管目录实例 ID。');
        }
        if (!sessionId || !accountId) {
          return fail(400, '缺少目标会话 ID 或工作区 ID。');
        }
        const sourceHome =
          options.resolveSourceHome?.(sourceHarnessId) ||
          process.env.CODEX_HOME?.trim() ||
          path.join(os.homedir(), '.codex');
        const value = await provisionWorkspaceEngineHome({
          dataDir: cwd,
          instanceId,
          sourceHome,
          sessionId,
          accountId,
          binaryOverride: options.binaryOverride,
          extraArgs: options.extraArgs,
          lifetime,
        });
        return { headers, body: { ok: true, value } };
      }
      const controller = typeof body?.harnessId === 'string' ? controllers.get(body.harnessId) : undefined;
      if (!controller) return fail(404, '当前驱动实例未提供此 Codex 账号操作。');
      let value;
      switch (body?.action) {
        case 'read': value = await controller.read(); break;
        case 'listSessions': value = await controller.listSessions(); break;
        case 'switchSession': {
          const sessionId = typeof body.sessionId === 'string' ? body.sessionId.trim() : '';
          const accountId = typeof body.accountId === 'string' ? body.accountId.trim() : '';
          if (!sessionId || !accountId) {
            return fail(400, '缺少目标会话 ID 或工作区 ID。');
          }
          value = await controller.switchSession(sessionId, accountId);
          break;
        }
        case 'start': {
          if (body.method !== undefined && body.method !== 'browser' && body.method !== 'deviceCode') {
            return fail(400, '无效的登录方式。');
          }
          loginMethod = body.method === 'browser' ? 'browser' : 'deviceCode';
          value = await controller.start(loginMethod);
          break;
        }
        case 'status': value = await controller.status(body.flowId, false); break;
        case 'cancel': value = await controller.status(body.flowId, true); break;
        case 'logout': value = await controller.logout(); break;
        default: return fail(400, '无效的账号操作。');
      }
      return { headers, body: { ok: true, value } };
    } catch (error) {
      if (lifetime.aborted) return fail(503, 'Codex 驱动已停用。');
      if (error instanceof AccountRouteError) return fail(error.status, error.message);
      if (error instanceof CodexAccountConflict) return fail(409, error.message);
      if (body?.action === 'deleteManagedHome') return fail(502, '删除托管目录失败，请确认目录未被其他进程占用。');
      if (body?.action === 'logout') return fail(502, '无法确认退出结果，请重新检查登录状态。');
      if (body?.action === 'start') {
        return fail(
          502,
          loginMethod === 'browser'
            ? '无法启动浏览器登录，请检查 Codex CLI 版本或改用设备码登录。'
            : '无法生成设备码，请检查 CLI 版本及 ChatGPT 的设备码授权设置。',
        );
      }
      return fail(502, '无法读取 Codex 账号，请检查 CLI 后重试。');
    }
  };
}

import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { PluginRouteRequest, PluginRouteResponse } from '@harnessmate/plugin-api';
import type { CodexAppServerAdapter } from '../../harnesses/codex-adapter.js';
import { CodexAccountConflict } from '../../harnesses/codex-account-state.js';
import type { JsonRpcResponseError, StdioJsonRpcClient } from '../../harnesses/jsonrpc.js';

const verificationUrl = 'https://auth.openai.com/codex/device';
const loginTtlMs = 15 * 60_000;
const terminalRetentionMs = 60_000;

type LoginStatus = 'pending' | 'succeeded' | 'failed' | 'canceled' | 'expired' | 'unknown';
type TerminalStatus = Exclude<LoginStatus, 'pending'>;
type LoginView = { flowId: string; status: LoginStatus; verificationUrl?: string; userCode?: string; expiresAt?: number };
export type CodexAccountAdapter = Pick<CodexAppServerAdapter, 'beginAccountMutation' | 'withAccountServer'>;

class AccountRouteError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((onResolve, onReject) => { resolve = onResolve; reject = onReject; });
  return { promise, resolve, reject };
}

class DeviceLogin {
  readonly id = randomUUID();
  readonly done = deferred<void>();
  status: LoginStatus = 'pending';
  retainedUntil = Infinity;
  loginId?: string;
  rpc?: StdioJsonRpcClient;
  closing?: Promise<void>;
  canceling?: Promise<void>;
  failureDuringCancel = false;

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

async function readAccount(rpc: StdioJsonRpcClient) {
  const result = await rpc.request<{ account?: { type?: string; email?: string; planType?: string }; requiresOpenaiAuth: boolean }>(
    'account/read', { refreshToken: false }, 8_000);
  if (typeof result?.requiresOpenaiAuth !== 'boolean') throw new Error('Invalid Codex account response');
  const account = result?.account;
  const kind = account?.type === 'chatgpt' ? 'chatgpt' : account?.type === 'apiKey' ? 'apiKey' : account ? 'other' : 'signedOut';
  return {
    kind,
    ...(kind === 'chatgpt' && typeof account?.email === 'string' ? { email: account.email.slice(0, 320) } : {}),
    ...(kind === 'chatgpt' && typeof account?.planType === 'string' ? { planType: account.planType.slice(0, 64) } : {}),
  };
}

class CodexAccountController {
  private login?: DeviceLogin;

  constructor(private readonly adapter: CodexAccountAdapter, private readonly cwd: string, private readonly lifetime: AbortSignal) {}

  read() {
    return this.adapter.withAccountServer(this.cwd, readAccount, this.lifetime);
  }

  async start(): Promise<LoginView> {
    const release = this.adapter.beginAccountMutation(this.cwd);
    const flow = this.login = new DeviceLogin();
    const initial = deferred<LoginView>();
    flow.closing = this.runLogin(flow, initial, release);
    const view = await initial.promise;
    if (view.status !== 'pending') await flow.closing;
    return view;
  }

  private async runLogin(flow: DeviceLogin, initial: ReturnType<typeof deferred<LoginView>>, release: (invalidate: boolean) => void) {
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
        const result = await rpc.request<{ type?: string; loginId?: string; userCode?: string; verificationUrl?: string }>(
          'account/login/start', { type: 'chatgptDeviceCode' }, 15_000);
        if (result?.type !== 'chatgptDeviceCode' || typeof result.loginId !== 'string' || !result.loginId ||
          typeof result.userCode !== 'string' || !/^[A-Za-z0-9-]{4,32}$/.test(result.userCode) ||
          result.verificationUrl !== verificationUrl) {
          throw new AccountRouteError(502, 'Codex 返回了无法验证的设备码登录信息。');
        }
        flow.loginId = result.loginId;
        flow.rpc = rpc;
        const early = beforeStartReply.get(result.loginId);
        beforeStartReply.clear();
        if (early !== undefined) flow.observe(early);
        const expiresAt = Date.now() + loginTtlMs;
        const timeout = setTimeout(() => flow.finish('expired'), loginTtlMs);
        timeout.unref();
        try {
          initial.resolve(flow.status === 'pending'
            ? { ...flow.view(), verificationUrl, userCode: result.userCode, expiresAt }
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
      const unsupported = rpcError?.name === 'JsonRpcResponseError' && rpcError.method === 'account/login/start' &&
        (rpcError.code === -32601 || rpcError.code === -32602);
      initial.reject(unsupported
        ? new AccountRouteError(501, '此 Codex CLI 不支持设备码登录，请升级 CLI 或在终端登录。')
        : error);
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

  private async cancel(flow: DeviceLogin, rpc: StdioJsonRpcClient, loginId: string) {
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

export function createCodexAccountRoute(adapters: ReadonlyMap<string, CodexAccountAdapter>, cwd: string, runId: string, lifetime: AbortSignal) {
  const controllers = new Map(Array.from(adapters, ([id, adapter]) => [id, new CodexAccountController(adapter, cwd, lifetime)]));
  return async (req: PluginRouteRequest): Promise<PluginRouteResponse> => {
    const headers = { 'Cache-Control': 'no-store' };
    const fail = (status: number, message: string) => ({ status, headers, body: { ok: false, error: { message } } });
    if (req.principal?.kind !== 'local') return fail(403, '账号操作仅在本机可用。');
    if (req.method !== 'POST') return { ...fail(405, '此接口仅支持 POST。'), headers: { ...headers, Allow: 'POST' } };
    const body = req.body as { harnessId?: unknown; runId?: unknown; action?: unknown; flowId?: unknown } | undefined;
    if (body?.runId !== runId) return fail(409, 'Codex 驱动已重新加载，请重新打开设置。');
    const controller = typeof body?.harnessId === 'string' ? controllers.get(body.harnessId) : undefined;
    if (!controller) return fail(404, '当前驱动实例未提供此 Codex 账号操作。');
    try {
      lifetime.throwIfAborted();
      let value;
      switch (body?.action) {
        case 'read': value = await controller.read(); break;
        case 'start': value = await controller.start(); break;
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
      if (body?.action === 'logout') return fail(502, '无法确认退出结果，请重新检查登录状态。');
      if (body?.action === 'start') return fail(502, '无法生成设备码，请检查 CLI 版本及 ChatGPT 的设备码授权设置。');
      return fail(502, '无法读取 Codex 账号，请检查 CLI 后重试。');
    }
  };
}

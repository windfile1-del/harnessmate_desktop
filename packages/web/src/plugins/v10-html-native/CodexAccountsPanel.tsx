import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { HarnessInfo, PluginSettingsDescriptorV1 } from '@harnessmate/protocol';
import { Surface } from './blue-ui';
import type { DeskApp } from './desk-types';
import codexAccountsCss from './codex-accounts.css?inline';

export interface CodexProfileEntry {
  instanceId: string;
  driverId: string;
  displayName: string;
  enabled: boolean;
  managedHome?: boolean;
  homeDir?: string;
  description?: string;
  binaryPath?: string;
  extraArgs?: string[];
  envWhitelist?: Record<string, string>;
  defaultServiceTier?: 'default' | 'fast';
  continuationKey?: string;
}

export interface CodexAuthReadValue {
  kind: 'chatgpt' | 'apiKey' | 'other' | 'signedOut';
  email?: string;
  planType?: string;
  workspaceName?: string;
  chatgptAccountId?: string;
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

export type CodexLoginMethod = 'browser' | 'deviceCode';

export interface CodexLoginView {
  flowId: string;
  method?: CodexLoginMethod;
  status: 'pending' | 'succeeded' | 'failed' | 'canceled' | 'expired' | 'unknown';
  authUrl?: string;
  verificationUrl?: string;
  userCode?: string;
  expiresAt?: number;
}

export type CodexDeviceLoginView = CodexLoginView;

interface AuthStateEntry {
  status: 'idle' | 'loading' | 'ready' | 'error';
  data?: CodexAuthReadValue;
  error?: string;
  checkedAt?: number;
}

export interface CodexAccountsPanelProps {
  app: DeskApp;
  providerInstanceId?: string;
  focusHarnessId?: string;
  masked?: boolean;
  onToggleMasked?: () => void;
  variant?: 'box' | 'surface';
  onChanged?: () => void | Promise<void>;
  initialCreateMode?: 'managed' | 'external';
  initialProfiles?: readonly CodexProfileEntry[];
}

const VERIFICATION_URL = 'https://auth.openai.com/codex/device';
const ALLOWED_BROWSER_AUTH_ORIGIN = 'https://auth.openai.com';
const ALLOWED_BROWSER_AUTH_PATH = '/oauth/authorize';
const ALLOWED_CALLBACK_PATH = '/auth/callback';
const UNSAFE_URL_CHARS_RE = /[\s\x00-\x1f\x7f"'<>\\`]/;
const PKCE_CHALLENGE_RE = /^[A-Za-z0-9_-]{32,128}$/;
const OAUTH_STATE_RE = /^[A-Za-z0-9._~-]{16,256}$/;

type PickDirectoryFn = () => Promise<string | null>;
type OpenExternalFn = (url: string) => Promise<void>;

function getPickDirectory(): PickDirectoryFn | undefined {
  if (typeof window === 'undefined') return undefined;
  return (window as unknown as { harnessMateBridge?: { pickDirectory?: PickDirectoryFn } }).harnessMateBridge?.pickDirectory;
}

function getOpenExternal(): OpenExternalFn | undefined {
  if (typeof window === 'undefined') return undefined;
  return (window as unknown as { harnessMateBridge?: { openExternal?: OpenExternalFn } }).harnessMateBridge?.openExternal;
}

export function validateCodexBrowserAuthUrl(rawUrl: unknown): string | null {
  if (typeof rawUrl !== 'string' || !rawUrl || rawUrl.length > 4096) return null;
  if (rawUrl !== rawUrl.trim() || UNSAFE_URL_CHARS_RE.test(rawUrl)) return null;
  try {
    const parsed = new URL(rawUrl);
    if (
      parsed.protocol !== 'https:' ||
      parsed.origin !== ALLOWED_BROWSER_AUTH_ORIGIN ||
      parsed.hostname !== 'auth.openai.com' ||
      parsed.port !== '' ||
      parsed.username !== '' ||
      parsed.password !== '' ||
      parsed.pathname !== ALLOWED_BROWSER_AUTH_PATH ||
      parsed.hash !== ''
    ) {
      return null;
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
      return null;
    }
    const redirect = new URL(redirectUriRaw);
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
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

export async function openTrustedCodexUrl(rawUrl: string): Promise<'bridge' | 'window' | 'blocked'> {
  const safeUrl = rawUrl === VERIFICATION_URL ? VERIFICATION_URL : validateCodexBrowserAuthUrl(rawUrl);
  if (!safeUrl) {
    throw new Error('拒绝打开不受信任的 Codex 授权链接。');
  }
  if (typeof window === 'undefined') return 'blocked';
  const bridgeOpen = getOpenExternal();
  if (typeof bridgeOpen === 'function') {
    await bridgeOpen(safeUrl);
    return 'bridge';
  }
  const opened = window.open(safeUrl, '_blank', 'noopener,noreferrer');
  return opened ? 'window' : 'blocked';
}

function getFailureMessage(error: unknown): string {
  return error instanceof Error ? error.message : '操作失败';
}

export function maskCodexEmail(label: string): string {
  const at = label.lastIndexOf('@');
  if (at > 1) return `${label[0]}•••${label.slice(at)}`;
  if (at === 1) return `*${label.slice(at)}`;
  return '••••';
}

export function isValidAbsoluteCodexHome(input: string): boolean {
  const trimmed = input.trim();
  if (!trimmed || trimmed.includes('\0')) return false;
  return /^(?:[A-Za-z]:[\\/]|\\\\[^\\/]+[\\/][^\\/]+|\/)/.test(trimmed);
}

function normalizePathKey(input: string): string {
  return input.trim().replace(/[\\/]+$/, '').replaceAll('\\', '/').toLowerCase();
}

function generateInstanceId(prefix: 'codex' | 'codex-ext'): string {
  const randomUuid =
    typeof globalThis.crypto?.randomUUID === 'function'
      ? globalThis.crypto.randomUUID()
      : `${Date.now().toString(16)}-${Math.random().toString(16).slice(2, 10)}`;
  if (prefix === 'codex') {
    return `codex-${randomUuid}`;
  }
  const short = randomUuid.replace(/[^a-f0-9]/gi, '').slice(0, 8) || 'ext';
  return `codex-ext-${short}`;
}

function resolveCodexProviderId(app: DeskApp, explicit?: string): string | undefined {
  if (explicit) return explicit;
  const primary = app.harnesses.find(
    (h) =>
      h.providerPluginId === 'core.harness.codex' &&
      ['harness-codex', 'core.harness.codex'].includes(h.providerInstanceId ?? ''),
  );
  if (primary?.providerInstanceId) return primary.providerInstanceId;
  const anyCodex = app.harnesses.find((h) => h.providerPluginId === 'core.harness.codex' && h.providerInstanceId);
  if (anyCodex?.providerInstanceId) return anyCodex.providerInstanceId;
  if (app.harnesses.some((h) => h.kind === 'codex' || h.driverId === 'codex')) return 'harness-codex';
  return undefined;
}

function formatTerminalHint(entry: { isDefault?: boolean; managedHome?: boolean; homeDir?: string; instanceId: string }): {
  title: string;
  command?: string;
  note?: string;
} {
  if (entry.isDefault) {
    return { title: '终端备用登录命令', command: 'codex login' };
  }
  if (entry.managedHome) {
    return {
      title: '托管目录提示',
      note: `此账号使用数据目录 codex-profiles/${entry.instanceId} 下的独立目录，建议直接使用上方「浏览器登录」或「设备码登录」；如需终端登录，请将环境变量 CODEX_HOME 指向该目录后执行 codex login。`,
    };
  }
  if (entry.homeDir?.trim()) {
    const dir = entry.homeDir.trim();
    const isWindowsPath = /^[A-Za-z]:[\\/]|^\\\\/.test(dir);
    return {
      title: '终端备用登录命令',
      command: isWindowsPath
        ? `$env:CODEX_HOME="${dir}"; codex login`
        : `CODEX_HOME="${dir}" codex login`,
    };
  }
  return { title: '终端备用登录命令', command: 'codex login' };
}

function CodexInstanceLoginRow({
  app,
  provider,
  harness,
  auth,
  masked,
  activeBrowserLogin,
  onBrowserLoginChange,
  onRefreshAuth,
  onAuthChanged,
  knownWorkspaceAccountIds,
  onAddWorkspaceEngines,
}: {
  app: DeskApp;
  provider: string;
  harness: HarnessInfo;
  auth: AuthStateEntry;
  masked: boolean;
  activeBrowserLogin: { harnessId: string; displayName: string } | null;
  onBrowserLoginChange: (active: boolean) => void;
  onRefreshAuth: () => void;
  onAuthChanged: () => void | Promise<void>;
  knownWorkspaceAccountIds?: ReadonlySet<string>;
  onAddWorkspaceEngines?: (
    sourceHarness: HarnessInfo,
    sessionId: string,
    workspaces: CodexAccountSessionWorkspace[],
  ) => Promise<void>;
}) {
  const [flow, setFlow] = useState<CodexLoginView | undefined>();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [openWarning, setOpenWarning] = useState('');
  const [pollError, setPollError] = useState('');
  const [copiedCode, setCopiedCode] = useState(false);
  const [copiedUrl, setCopiedUrl] = useState(false);
  const [sessionsView, setSessionsView] = useState<CodexAccountSessionsView | null>(null);
  const [loadingSessions, setLoadingSessions] = useState(false);
  const [switchingWorkspace, setSwitchingWorkspace] = useState(false);
  const mountedRef = useRef(true);
  const pendingFlowIdRef = useRef<string | undefined>(undefined);
  const pendingMethodRef = useRef<CodexLoginMethod>('deviceCode');
  const onBrowserLoginChangeRef = useRef(onBrowserLoginChange);
  onBrowserLoginChangeRef.current = onBrowserLoginChange;

  const routePath = `/api/v1/plugin-instances/${encodeURIComponent(provider)}/routes/account`;
  const runId = harness.providerRunId;

  const callAccount = useCallback(
    async <T,>(
      action: string,
      opts?: { flowId?: string; method?: CodexLoginMethod; sessionId?: string; accountId?: string },
    ): Promise<T> => {
      if (!runId) throw new Error('Codex 驱动运行标识缺失，请刷新页面。');
      const response = await app.api.request<{ ok: boolean; value: T; error?: { message: string } }>(routePath, {
        method: 'POST',
        body: {
          action,
          ...(opts?.flowId ? { flowId: opts.flowId } : {}),
          ...(opts?.method ? { method: opts.method } : {}),
          ...(opts?.sessionId ? { sessionId: opts.sessionId } : {}),
          ...(opts?.accountId ? { accountId: opts.accountId } : {}),
          harnessId: harness.id,
          runId,
        },
      });
      if (!response.ok) throw new Error(response.error?.message ?? '账号操作失败');
      return response.value;
    },
    [app.api, harness.id, routePath, runId],
  );

  const loadAccountSessions = useCallback(async () => {
    if (!app.connected || !runId || loadingSessions) return;
    setLoadingSessions(true);
    try {
      const view = await callAccount<CodexAccountSessionsView>('listSessions');
      if (mountedRef.current) setSessionsView(view);
    } catch (error) {
      if (mountedRef.current) setMessage(`读取工作区列表失败：${getFailureMessage(error)}`);
    } finally {
      if (mountedRef.current) setLoadingSessions(false);
    }
  }, [app.connected, callAccount, loadingSessions, runId]);

  const switchAccountWorkspace = useCallback(
    async (sessionId: string, accountId: string) => {
      if (switchingWorkspace || busy) return;
      setSwitchingWorkspace(true);
      setMessage('');
      try {
        const res = await callAccount<{ sessions: CodexAccountSessionsView; account?: CodexAuthReadValue | null }>(
          'switchSession',
          { sessionId, accountId },
        );
        if (!mountedRef.current) return;
        setSessionsView(res.sessions);
        setMessage('已切换 Codex 工作区，活跃会话连接将自动使用新工作区。');
        onRefreshAuth();
        await onAuthChanged();
      } catch (error) {
        if (mountedRef.current) setMessage(`切换工作区失败：${getFailureMessage(error)}`);
      } finally {
        if (mountedRef.current) setSwitchingWorkspace(false);
      }
    },
    [busy, callAccount, onAuthChanged, onRefreshAuth, switchingWorkspace],
  );

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (pendingFlowIdRef.current && runId) {
        void callAccount('cancel', { flowId: pendingFlowIdRef.current }).catch(() => {});
      }
      onBrowserLoginChangeRef.current(false);
    };
  }, [callAccount, runId]);

  const openAuthInBrowser = useCallback(async (url: string) => {
    setOpenWarning('');
    try {
      const outcome = await openTrustedCodexUrl(url);
      if (mountedRef.current && outcome === 'blocked') {
        setOpenWarning('浏览器拦截了自动弹出窗口，请点击下方「打开授权页」或「复制授权链接」手动在外部浏览器中打开。');
      }
    } catch (error) {
      if (mountedRef.current) {
        setOpenWarning(`未能自动打开外部浏览器：${getFailureMessage(error)}。可点击「复制授权链接」手动打开，或改用设备码登录。`);
      }
    }
  }, []);

  const act = useCallback(
    async (action: 'start' | 'status' | 'cancel' | 'logout', method?: CodexLoginMethod) => {
      if (busy) return;
      if (
        action === 'logout' &&
        !(await app.confirm('退出此 Codex 账号？', '会退出该独立目录下共享登录状态的 CLI，已有本地会话历史保留。'))
      ) {
        return;
      }
      const requestedMethod: CodexLoginMethod = action === 'start' ? (method ?? 'browser') : pendingMethodRef.current;
      setBusy(true);
      if (action !== 'status') {
        setMessage('');
        setOpenWarning('');
        setPollError('');
      }
      try {
        const result = await callAccount<CodexLoginView | CodexAuthReadValue>(action, {
          flowId: action === 'status' || action === 'cancel' ? pendingFlowIdRef.current : undefined,
          method: action === 'start' ? requestedMethod : undefined,
        });
        if (!mountedRef.current) {
          if (action === 'start' && 'status' in result && result.status === 'pending' && 'flowId' in result) {
            await callAccount('cancel', { flowId: result.flowId }).catch(() => {});
          }
          return;
        }
        if (action !== 'logout' && 'status' in result && result.status === 'pending') {
          if (action === 'start') {
            if (requestedMethod === 'browser') {
              const safeUrl = validateCodexBrowserAuthUrl(result.authUrl);
              if (!safeUrl) {
                await callAccount('cancel', { flowId: result.flowId }).catch(() => {});
                onBrowserLoginChangeRef.current(false);
                setMessage('Codex 返回的浏览器授权链接未通过安全校验，已自动取消本次登录。请改用设备码登录或升级 CLI。');
                return;
              }
              pendingFlowIdRef.current = result.flowId;
              pendingMethodRef.current = 'browser';
              setFlow({ ...result, method: 'browser', authUrl: safeUrl });
              setCopiedUrl(false);
              onBrowserLoginChangeRef.current(true);
              void openAuthInBrowser(safeUrl);
              return;
            }
            pendingFlowIdRef.current = result.flowId;
            pendingMethodRef.current = 'deviceCode';
            setFlow({ ...result, method: 'deviceCode' });
            setCopiedCode(false);
            return;
          }
          setPollError('');
          return;
        }
        const finishedMethod = pendingMethodRef.current;
        pendingFlowIdRef.current = undefined;
        setFlow(undefined);
        setOpenWarning('');
        setPollError('');
        onBrowserLoginChangeRef.current(false);
        if (action === 'logout') {
          setMessage('已退出当前 Codex 账号。');
        } else if ('status' in result) {
          if (finishedMethod === 'browser') {
            setMessage(
              result.status === 'succeeded'
                ? '浏览器登录成功，正在刷新账号信息。'
                : result.status === 'canceled'
                  ? '已取消浏览器登录。'
                  : result.status === 'expired'
                    ? '浏览器登录已超时，请重新发起登录或改用设备码登录。'
                    : '浏览器登录未完成，请重试、检查状态或改用设备码登录。',
            );
          } else {
            setMessage(
              result.status === 'succeeded'
                ? '设备码登录成功。'
                : result.status === 'canceled'
                  ? '已取消设备码登录。'
                  : result.status === 'expired'
                    ? '设备码已过期，请重新发起登录。'
                    : '登录未完成，请重试或检查状态。',
            );
          }
        }
        onRefreshAuth();
        await onAuthChanged();
      } catch (error) {
        if (!mountedRef.current) return;
        const failText = getFailureMessage(error);
        if (action === 'status' && flow) {
          const expired = Boolean(flow.expiresAt && Date.now() > flow.expiresAt + 10_000);
          if (expired || /已失效|未提供|重新加载/.test(failText)) {
            pendingFlowIdRef.current = undefined;
            setFlow(undefined);
            setOpenWarning('');
            setPollError('');
            onBrowserLoginChangeRef.current(false);
            setMessage(failText);
            onRefreshAuth();
          } else {
            setPollError(failText);
          }
        } else {
          setMessage(failText);
        }
      } finally {
        if (mountedRef.current) setBusy(false);
      }
    },
    [app, busy, callAccount, flow, onAuthChanged, onRefreshAuth, openAuthInBrowser],
  );

  useEffect(() => {
    if (!flow || busy) return;
    const intervalMs = pollError ? 4000 : flow.method === 'browser' ? 1500 : 3000;
    const timer = setTimeout(() => {
      void act('status');
    }, intervalMs);
    return () => clearTimeout(timer);
  }, [act, busy, flow, pollError]);

  useEffect(() => {
    if (flow?.method !== 'browser' || typeof window === 'undefined') return;
    const checkOnReturn = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      if (!busy && pendingFlowIdRef.current) {
        void act('status');
      }
    };
    window.addEventListener('focus', checkOnReturn);
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', checkOnReturn);
    }
    return () => {
      window.removeEventListener('focus', checkOnReturn);
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', checkOnReturn);
      }
    };
  }, [act, busy, flow?.method]);

  const copyText = async (value: string, kind: 'code' | 'url') => {
    const label = kind === 'code' ? '设备码' : '授权链接';
    try {
      if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(value);
        if (kind === 'code') setCopiedCode(true);
        else setCopiedUrl(true);
        app.notify(`已复制${label}`, 'ok');
      } else {
        app.notify(`当前环境不支持剪贴板复制，请手动复制${label}`, 'info');
      }
    } catch {
      app.notify(`复制${label}失败，请手动复制`, 'error');
    }
  };

  const kind = auth.status === 'ready' ? auth.data?.kind : undefined;
  const isUnknown = auth.status === 'idle' || auth.status === 'error';
  const showLogin = kind === 'signedOut' || isUnknown;
  const showLogout = kind === 'chatgpt' || isUnknown;
  const otherBrowserLogin = activeBrowserLogin && activeBrowserLogin.harnessId !== harness.id ? activeBrowserLogin : null;
  const authSummary =
    auth.status === 'loading'
      ? { tone: '', label: '检测登录状态…', detail: '' }
      : auth.status === 'error'
        ? { tone: 'is-bad', label: '状态未知 / CLI 异常', detail: auth.error || '无法读取 Codex 账号状态' }
        : kind === 'chatgpt'
          ? {
              tone: 'is-good',
              label: 'ChatGPT 已登录',
              detail: [
                auth.data?.email ? (masked ? maskCodexEmail(auth.data.email) : auth.data.email) : '',
                auth.data?.workspaceName ? `工作区 ${masked ? maskCodexEmail(auth.data.workspaceName) : auth.data.workspaceName}` : '',
                auth.data?.planType ? `套餐 ${auth.data.planType}` : '',
              ]
                .filter(Boolean)
                .join(' · '),
            }
          : kind === 'apiKey'
            ? { tone: 'is-accent', label: 'API Key / 第三方中转', detail: '当前目录通过 API Key 或中转认证，无需 ChatGPT 登录' }
            : kind === 'other'
              ? { tone: 'is-accent', label: '其他认证方式', detail: '当前目录已配置非 ChatGPT 认证' }
              : kind === 'signedOut'
                ? { tone: 'is-warn', label: '未登录', detail: '可使用下方浏览器登录（推荐）、设备码登录或终端登录' }
                : { tone: '', label: '状态未检测', detail: '点击刷新状态检查当前认证' };

  return (
    <>
      <div className="cx-meta">
        <span className={`cx-pill ${authSummary.tone}`}>{authSummary.label}</span>
        {authSummary.detail && <span>{authSummary.detail}</span>}
      </div>

      {flow?.method === 'browser' && flow.authUrl ? (
        <div className="cx-device-box cx-browser-box" role="region" aria-label="Codex 浏览器登录">
          <div className="cx-browser-title">正在等待系统浏览器完成 OpenAI 官方授权…</div>
          <div className="cx-muted">
            已在外部浏览器打开官方授权页（<code>auth.openai.com</code>）。完成授权后，本实例的登录状态、邮箱与套餐信息会自动更新；离开此页将尝试取消本次登录。
          </div>
          {openWarning && (
            <p className="cx-alert" role="alert">
              {openWarning}
            </p>
          )}
          {pollError && (
            <p className="cx-status-note" role="status">
              状态同步暂时受阻：{pollError}（将自动重试）
            </p>
          )}
          <div className="cx-actions">
            <button
              type="button"
              className="cx-btn is-primary"
              onClick={() => void openAuthInBrowser(flow.authUrl!)}
            >
              打开授权页
            </button>
            <button
              type="button"
              className="cx-btn"
              onClick={() => void copyText(flow.authUrl!, 'url')}
            >
              {copiedUrl ? '已复制授权链接' : '复制授权链接'}
            </button>
            <button type="button" className="cx-btn" disabled={busy} onClick={() => void act('status')}>
              立即检查状态
            </button>
            <button type="button" className="cx-btn is-danger" disabled={busy} onClick={() => void act('cancel')}>
              取消登录
            </button>
          </div>
        </div>
      ) : flow ? (
        <div className="cx-device-box" role="region" aria-label="Codex 设备码登录">
          <div className="cx-muted">
            请打开授权页面：
            <a
              className="cx-device-link"
              href={flow.verificationUrl || VERIFICATION_URL}
              target="_blank"
              rel="noopener noreferrer"
              onClick={(e) => {
                if (getOpenExternal()) {
                  e.preventDefault();
                  void openTrustedCodexUrl(VERIFICATION_URL).catch(() => {});
                }
              }}
            >
              {flow.verificationUrl || VERIFICATION_URL}
            </a>
          </div>
          {flow.userCode && (
            <div className="cx-device-code-row">
              <span className="cx-muted">设备码：</span>
              <code className="cx-device-code">{flow.userCode}</code>
              <button
                type="button"
                className="cx-btn"
                onClick={() => void copyText(flow.userCode!, 'code')}
              >
                {copiedCode ? '已复制设备码' : '复制设备码'}
              </button>
            </div>
          )}
          <div className="cx-muted">切勿分享设备码；完成浏览器确认后状态会自动更新，离开此页将尝试取消本次登录。</div>
          {pollError && (
            <p className="cx-status-note" role="status">
              状态同步暂时受阻：{pollError}（将自动重试）
            </p>
          )}
          <div className="cx-actions">
            <button type="button" className="cx-btn" disabled={busy} onClick={() => void act('status')}>
              立即检查状态
            </button>
            <button type="button" className="cx-btn is-danger" disabled={busy} onClick={() => void act('cancel')}>
              取消登录
            </button>
          </div>
        </div>
      ) : (
        <div className="cx-actions">
          <button
            type="button"
            className="cx-btn"
            disabled={busy || !app.connected || !runId || auth.status === 'loading'}
            onClick={onRefreshAuth}
          >
            刷新状态
          </button>
          {showLogin && (
            <>
              <button
                type="button"
                className="cx-btn is-primary"
                disabled={busy || !app.connected || !runId}
                onClick={() => void act('start', 'browser')}
              >
                浏览器登录
              </button>
              <button
                type="button"
                className="cx-btn"
                disabled={busy || !app.connected || !runId}
                onClick={() => void act('start', 'deviceCode')}
              >
                设备码登录
              </button>
            </>
          )}
          {kind === 'chatgpt' && (
            <button
              type="button"
              className="cx-btn"
              disabled={busy || loadingSessions || switchingWorkspace || !app.connected || !runId}
              onClick={() => void loadAccountSessions()}
            >
              {loadingSessions ? '读取工作区…' : '切换工作区'}
            </button>
          )}
          {showLogout && (
            <button
              type="button"
              className="cx-btn"
              disabled={busy || !app.connected || !runId}
              onClick={() => void act('logout')}
            >
              退出登录
            </button>
          )}
        </div>
      )}
      {!flow && sessionsView && (
        <div className="cx-device-box" role="region" aria-label="Codex 工作区切换">
          {!sessionsView.supported ? (
            <div className="cx-muted">当前 Codex CLI 版本不支持工作区/账号会话切换。</div>
          ) : (
            <>
              <div className="cx-muted">
                可用工作区（可直接切换当前实例，或「添加为独立引擎」免二次登录并行使用并同步会话历史）：
              </div>
              {onAddWorkspaceEngines &&
                sessionsView.sessions.map((sess) => {
                  const addable = sess.workspaces.filter(
                    (ws) =>
                      !ws.isDeactivated &&
                      !(
                        sess.isActive &&
                        (sess.selectedWorkspaceAccountId === ws.accountId ||
                          auth.data?.chatgptAccountId === ws.accountId)
                      ) &&
                      !knownWorkspaceAccountIds?.has(ws.accountId),
                  );
                  if (addable.length === 0) return null;
                  return (
                    <div key={`batch:${sess.sessionId}`} className="cx-actions">
                      <button
                        type="button"
                        className="cx-btn is-primary"
                        disabled={switchingWorkspace || busy}
                        onClick={() => {
                          setSwitchingWorkspace(true);
                          setMessage('');
                          void onAddWorkspaceEngines(harness, sess.sessionId, addable)
                            .catch((err) => {
                              if (mountedRef.current) setMessage(getFailureMessage(err));
                            })
                            .finally(() => {
                              if (mountedRef.current) setSwitchingWorkspace(false);
                            });
                        }}
                      >
                        {switchingWorkspace
                          ? '正在创建工作区引擎…'
                          : `＋ 一键将其他 ${addable.length} 个工作区添加为独立引擎（共享历史 · 免登录）`}
                      </button>
                    </div>
                  );
                })}
              <div className="cx-actions" style={{ flexDirection: 'column', alignItems: 'stretch', gap: '8px' }}>
                {sessionsView.sessions.flatMap((sess) =>
                  sess.workspaces
                    .filter((ws) => !ws.isDeactivated)
                    .map((ws) => {
                      const isCurrent =
                        sess.isActive &&
                        (sess.selectedWorkspaceAccountId === ws.accountId ||
                          auth.data?.chatgptAccountId === ws.accountId);
                      const alreadyEngine = isCurrent || Boolean(knownWorkspaceAccountIds?.has(ws.accountId));
                      const wsLabel =
                        ws.name ||
                        (ws.kind === 'personal' ? '个人空间' : `工作区 ${ws.accountId.slice(0, 8)}`);
                      const emailLabel = sess.email ? (masked ? maskCodexEmail(sess.email) : sess.email) : '';
                      const fullLabel =
                        sessionsView.sessions.length > 1 && emailLabel ? `${emailLabel} · ${wsLabel}` : wsLabel;
                      return (
                        <div
                          key={`${sess.sessionId}:${ws.accountId}`}
                          className="cx-actions"
                          style={{ justifyContent: 'space-between', alignItems: 'center' }}
                        >
                          <span>
                            <strong>{fullLabel}</strong>
                            {isCurrent && <span className="cx-pill is-good" style={{ marginLeft: '6px' }}>当前工作区</span>}
                            {!isCurrent && alreadyEngine && (
                              <span className="cx-pill is-accent" style={{ marginLeft: '6px' }}>已添加为独立引擎</span>
                            )}
                          </span>
                          <span className="cx-actions">
                            <button
                              type="button"
                              className={`cx-btn ${isCurrent ? 'is-primary' : ''}`}
                              disabled={isCurrent || switchingWorkspace || busy}
                              onClick={() => void switchAccountWorkspace(sess.sessionId, ws.accountId)}
                            >
                              {isCurrent ? '当前使用中' : '切到此工作区'}
                            </button>
                            {onAddWorkspaceEngines && !alreadyEngine && (
                              <button
                                type="button"
                                className="cx-btn is-primary"
                                disabled={switchingWorkspace || busy}
                                onClick={() => {
                                  setSwitchingWorkspace(true);
                                  setMessage('');
                                  void onAddWorkspaceEngines(harness, sess.sessionId, [ws])
                                    .catch((err) => {
                                      if (mountedRef.current) setMessage(getFailureMessage(err));
                                    })
                                    .finally(() => {
                                      if (mountedRef.current) setSwitchingWorkspace(false);
                                    });
                                }}
                              >
                                ＋ 添加为独立引擎
                              </button>
                            )}
                          </span>
                        </div>
                      );
                    }),
                )}
              </div>
            </>
          )}
        </div>
      )}
      {!flow && showLogin && otherBrowserLogin && (
        <p className="cx-status-note" role="status">
          提示：实例「{otherBrowserLogin.displayName}」正在进行浏览器登录（本地回调端口互斥）；如需同时登录本实例，请使用「设备码登录」。
        </p>
      )}
      {message && (
        <p className="cx-status-note" role="status">
          {message}
        </p>
      )}
    </>
  );
}

export function CodexAccountsPanel({
  app,
  providerInstanceId,
  focusHarnessId,
  masked,
  onToggleMasked,
  variant = 'box',
  onChanged,
  initialCreateMode = 'managed',
  initialProfiles,
}: CodexAccountsPanelProps) {
  const provider = resolveCodexProviderId(app, providerInstanceId);
  const settingsUrl = provider ? `/api/v1/plugins/${encodeURIComponent(provider)}/settings` : '';

  const [profiles, setProfiles] = useState<CodexProfileEntry[]>(() => (initialProfiles ? [...initialProfiles] : []));
  const [loadedSettings, setLoadedSettings] = useState(() => Boolean(initialProfiles));
  const [createMode, setCreateMode] = useState<'managed' | 'external'>(initialCreateMode);
  const [alias, setAlias] = useState('');
  const [externalDir, setExternalDir] = useState('');
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingName, setEditingName] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [localMasked, setLocalMasked] = useState(true);
  const [authById, setAuthById] = useState<Record<string, AuthStateEntry>>({});
  const [activeBrowserLogin, setActiveBrowserLogin] = useState<{ harnessId: string; displayName: string } | null>(null);

  const handleBrowserLoginChange = useCallback((harnessId: string, displayName: string, active: boolean) => {
    setActiveBrowserLogin((prev) => {
      if (active) return { harnessId, displayName };
      return prev?.harnessId === harnessId ? null : prev;
    });
  }, []);

  const isMasked = masked ?? localMasked;
  const toggleMasked = onToggleMasked ?? (() => setLocalMasked((prev) => !prev));
  const pickDirectory = getPickDirectory();

  const registeredCodex = useMemo(
    () =>
      app.harnesses.filter(
        (h) =>
          (h.providerPluginId === 'core.harness.codex' || h.kind === 'codex' || h.driverId === 'codex') &&
          (!provider || !h.providerInstanceId || h.providerInstanceId === provider),
      ),
    [app.harnesses, provider],
  );

  const registeredById = useMemo(() => new Map(registeredCodex.map((h) => [h.id, h])), [registeredCodex]);
  const primaryHarness = useMemo(
    () => registeredCodex.find((h) => h.id === 'codex') ?? registeredCodex.find((h) => !profiles.some((p) => p.instanceId === h.id)),
    [profiles, registeredCodex],
  );
  const displayedProfiles = useMemo<CodexProfileEntry[]>(() => {
    if (loadedSettings) return profiles;
    const seen = new Set(profiles.map((p) => p.instanceId));
    const inferred: CodexProfileEntry[] = [];
    for (const h of registeredCodex) {
      if (h.id === primaryHarness?.id || seen.has(h.id)) continue;
      inferred.push({
        instanceId: h.id,
        driverId: 'codex',
        displayName: h.displayName,
        enabled: true,
        managedHome: /^codex-[a-f0-9-]{36}$/.test(h.id),
      });
    }
    return [...profiles, ...inferred];
  }, [loadedSettings, primaryHarness?.id, profiles, registeredCodex]);

  const readSettings = useCallback(async () => {
    if (!settingsUrl) throw new Error('未找到 Codex 驱动插件实例。');
    const descriptor = await app.api.get<PluginSettingsDescriptorV1>(settingsUrl);
    if (descriptor.pluginId !== 'core.harness.codex') {
      throw new Error('Codex 驱动插件实例已变更，请刷新。');
    }
    const entries = (descriptor.config.instances ?? []) as CodexProfileEntry[];
    if (!Array.isArray(entries)) {
      throw new Error('Codex 账号实例配置格式不正确。');
    }
    return { descriptor, entries };
  }, [app.api, settingsUrl]);

  const reloadProfiles = useCallback(async () => {
    if (!app.connected || !settingsUrl) return;
    try {
      const { entries } = await readSettings();
      setProfiles(entries.filter((item) => item.driverId === 'codex'));
      setLoadedSettings(true);
      setError('');
    } catch (err) {
      setError(getFailureMessage(err));
    }
  }, [app.connected, readSettings, settingsUrl]);

  useEffect(() => {
    void reloadProfiles();
  }, [reloadProfiles]);

  const checkAuthForHarness = useCallback(
    async (harness: HarnessInfo) => {
      if (!app.connected || !provider || !harness.providerRunId) return;
      const routePath = `/api/v1/plugin-instances/${encodeURIComponent(provider)}/routes/account`;
      setAuthById((prev) => ({
        ...prev,
        [harness.id]: { ...prev[harness.id], status: 'loading' },
      }));
      try {
        const res = await app.api.request<{ ok: boolean; value: CodexAuthReadValue; error?: { message: string } }>(
          routePath,
          {
            method: 'POST',
            body: { action: 'read', harnessId: harness.id, runId: harness.providerRunId },
          },
        );
        if (!res.ok) throw new Error(res.error?.message ?? '无法读取 Codex 账号状态');
        setAuthById((prev) => ({
          ...prev,
          [harness.id]: { status: 'ready', data: res.value, checkedAt: Date.now() },
        }));
      } catch (err) {
        setAuthById((prev) => ({
          ...prev,
          [harness.id]: { status: 'error', error: getFailureMessage(err), checkedAt: Date.now() },
        }));
      }
    },
    [app.api, app.connected, provider],
  );

  const checkAllAuth = useCallback(() => {
    for (const h of registeredCodex) {
      if (h.providerRunId) void checkAuthForHarness(h);
    }
  }, [checkAuthForHarness, registeredCodex]);

  const runSignature = registeredCodex.map((h) => `${h.id}:${h.providerRunId ?? ''}`).join('|');
  useEffect(() => {
    if (!app.connected || !provider || registeredCodex.length === 0) return;
    checkAllAuth();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [app.connected, provider, runSignature]);

  const notifyAfterChange = useCallback(async () => {
    await onChanged?.();
    await app.refresh();
  }, [app, onChanged]);

  const knownWorkspaceAccountIds = useMemo(() => {
    const ids = new Set<string>();
    for (const entry of Object.values(authById)) {
      if (entry.status === 'ready' && entry.data?.chatgptAccountId) {
        ids.add(entry.data.chatgptAccountId);
      }
    }
    return ids;
  }, [authById]);

  const handleAddWorkspaceEngines = useCallback(
    async (
      sourceHarness: HarnessInfo,
      sessionId: string,
      targets: CodexAccountSessionWorkspace[],
    ) => {
      if (busy || !app.connected || !provider || !settingsUrl || !sourceHarness.providerRunId || targets.length === 0) {
        return;
      }
      const names = targets.map(
        (ws) => ws.name || (ws.kind === 'personal' ? '个人空间' : `工作区 ${ws.accountId.slice(0, 8)}`),
      );
      const ok = await app.confirm(
        `添加 ${targets.length} 个工作区为独立 Codex 引擎？`,
        `将为「${names.join('、')}」复用本机登录凭据（无需再次登录），并与 ~/.codex 同步会话历史、技能和规则。添加后可在聊天引擎下拉框中直接并行切换使用。`,
      );
      if (!ok) return;

      setBusy(true);
      setError('');
      setNotice('');
      try {
        const routePath = `/api/v1/plugin-instances/${encodeURIComponent(provider)}/routes/account`;
        const createdEntries: CodexProfileEntry[] = [];
        for (const ws of targets) {
          const wsLabel = ws.name || (ws.kind === 'personal' ? '个人空间' : `工作区 ${ws.accountId.slice(0, 8)}`);
          const instanceId = generateInstanceId('codex');
          const res = await app.api.request<{
            ok: boolean;
            value?: { instanceId: string; syncedDirs?: string[] };
            error?: { message?: string };
          }>(routePath, {
            method: 'POST',
            body: {
              action: 'provisionWorkspaceEngine',
              harnessId: sourceHarness.id,
              runId: sourceHarness.providerRunId,
              instanceId,
              sessionId,
              accountId: ws.accountId,
            },
          });
          if (!res.ok) {
            throw new Error(res.error?.message ?? `创建工作区引擎「${wsLabel}」失败`);
          }
          createdEntries.push({
            instanceId,
            driverId: 'codex',
            displayName: `Codex · ${wsLabel}`,
            description: `复用本机登录 · 同步会话历史 · 工作区 ${wsLabel}`,
            enabled: true,
            managedHome: true,
          });
        }

        const { descriptor, entries } = await readSettings();
        const nextInstances = [...entries, ...createdEntries];
        await app.api.request(settingsUrl, {
          method: 'PUT',
          body: {
            config: { ...descriptor.config, instances: nextInstances },
            schemaVersion: descriptor.schemaVersion,
            expectedVersion: descriptor.version,
          },
        });
        setProfiles(nextInstances.filter((item) => item.driverId === 'codex'));
        setNotice(
          `已将「${names.join('、')}」添加为独立 Codex 引擎（免登录 · 同步会话历史），现在可直接在引擎选择器中切换或并行使用。`,
        );
        await notifyAfterChange();
      } catch (err) {
        setError(getFailureMessage(err));
        throw err;
      } finally {
        setBusy(false);
      }
    },
    [app, busy, notifyAfterChange, provider, readSettings, settingsUrl],
  );

  const saveInstances = async (
    confirmTitle: string,
    confirmDesc: string,
    mutate: (entries: CodexProfileEntry[]) => CodexProfileEntry[],
    successNote: string,
  ): Promise<boolean> => {
    if (busy || !app.connected || !settingsUrl) return false;
    if (!(await app.confirm(confirmTitle, confirmDesc))) return false;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const { descriptor, entries } = await readSettings();
      const nextInstances = mutate(entries);
      await app.api.request(settingsUrl, {
        method: 'PUT',
        body: {
          config: { ...descriptor.config, instances: nextInstances },
          schemaVersion: descriptor.schemaVersion,
          expectedVersion: descriptor.version,
        },
      });
      setProfiles(nextInstances.filter((item) => item.driverId === 'codex'));
      setNotice(successNote);
      await notifyAfterChange();
      return true;
    } catch (err) {
      setError(getFailureMessage(err));
      return false;
    } finally {
      setBusy(false);
    }
  };

  const handleCreate = async () => {
    const trimmedAlias = alias.trim();
    if (!trimmedAlias) {
      setError('请输入账号别名。');
      return;
    }
    if (createMode === 'external') {
      const trimmedDir = externalDir.trim();
      if (!isValidAbsoluteCodexHome(trimmedDir)) {
        setError('请输入有效的绝对路径作为外部 CODEX_HOME 目录（例如 D:\\codex-work 或 /home/user/.codex-work）。');
        return;
      }
      const norm = normalizePathKey(trimmedDir);
      if (profiles.some((p) => !p.managedHome && p.homeDir && normalizePathKey(p.homeDir) === norm)) {
        setError('该 CODEX_HOME 目录已关联到现有 Codex 账号，请勿重复添加。');
        return;
      }
      const ok = await saveInstances(
        '关联外部 CODEX_HOME 账号？',
        '保存后会重新加载 Codex 驱动，可能影响进行中的会话。不会修改原目录内的任何凭据文件。',
        (entries) => [
          ...entries,
          {
            instanceId: generateInstanceId('codex-ext'),
            driverId: 'codex',
            displayName: trimmedAlias,
            enabled: true,
            managedHome: false,
            homeDir: trimmedDir,
          },
        ],
        `已关联外部目录账号「${trimmedAlias}」。`,
      );
      if (ok) {
        setAlias('');
        setExternalDir('');
      }
      return;
    }

    const ok = await saveInstances(
      '创建独立托管 Codex 账号？',
      '将在数据目录创建隔离的 CODEX_HOME 文件夹并重新加载 Codex 驱动，可能影响进行中的会话。',
      (entries) => [
        ...entries,
        {
          instanceId: generateInstanceId('codex'),
          driverId: 'codex',
          displayName: trimmedAlias,
          enabled: true,
          managedHome: true,
        },
      ],
      `已创建独立账号「${trimmedAlias}」，请在下方使用浏览器登录或设备码登录。`,
    );
    if (ok) {
      setAlias('');
    }
  };

  const handleBrowseDir = async () => {
    if (!pickDirectory) return;
    try {
      const picked = await pickDirectory();
      if (picked && picked.trim()) {
        setExternalDir(picked.trim());
        setError('');
      }
    } catch (err) {
      setError(getFailureMessage(err));
    }
  };

  const handleRenameSave = async (profile: CodexProfileEntry) => {
    const trimmed = editingName.trim();
    if (!trimmed) {
      setError('账号别名不能为空。');
      return;
    }
    if (trimmed === profile.displayName) {
      setEditingId(null);
      return;
    }
    const ok = await saveInstances(
      '重命名 Codex 账号？',
      '保存后会重新加载 Codex 驱动，可能影响进行中的会话。独立目录与登录态保持不变。',
      (entries) => {
        const exists = entries.some((p) => p.instanceId === profile.instanceId);
        if (!exists) throw new Error('该账号配置已变更，请刷新后重试。');
        return entries.map((p) => (p.instanceId === profile.instanceId ? { ...p, displayName: trimmed } : p));
      },
      `已将账号重命名为「${trimmed}」。`,
    );
    if (ok) {
      setEditingId(null);
      setEditingName('');
    }
  };

  const handleToggleEnabled = async (profile: CodexProfileEntry) => {
    await saveInstances(
      profile.enabled ? '停用此 Codex 账号？' : '启用此 Codex 账号？',
      '会重新加载 Codex 驱动，可能影响进行中的会话。登录目录和历史记录会保留。',
      (entries) => {
        const target = entries.find((p) => p.instanceId === profile.instanceId);
        if (!target || target.enabled !== profile.enabled) {
          throw new Error('账号配置已变更，请刷新后重试。');
        }
        return entries.map((p) => (p.instanceId === profile.instanceId ? { ...p, enabled: !p.enabled } : p));
      },
      profile.enabled ? `已停用账号「${profile.displayName}」。` : `已启用账号「${profile.displayName}」。`,
    );
  };

  const handleRemoveConfigOnly = async (profile: CodexProfileEntry) => {
    await saveInstances(
      '移除账号配置（保留目录）？',
      '仅从 HarnessMate 移除此账号配置，不会删除磁盘上的独立目录、凭据或历史记录。保存后会重新加载 Codex 驱动。',
      (entries) => {
        const exists = entries.some((p) => p.instanceId === profile.instanceId);
        if (!exists) throw new Error('账号配置已变更，请刷新后重试。');
        return entries.filter((p) => p.instanceId !== profile.instanceId);
      },
      `已移除账号「${profile.displayName}」的配置，磁盘目录已保留。`,
    );
  };

  const handleRemoveAndDeleteManagedDir = async (profile: CodexProfileEntry) => {
    if (!profile.managedHome || busy || !app.connected || !provider || !settingsUrl) return;
    const confirmed1 = await app.confirm(
      '移除配置并删除托管目录？',
      `将先移除「${profile.displayName}」配置（重新加载 Codex 驱动），然后永久删除 codex-profiles/${profile.instanceId} 下的独立目录及登录态。`,
    );
    if (!confirmed1) return;
    const confirmed2 = await app.confirm(
      '二次确认：永久删除磁盘目录',
      `确定要永久删除「${profile.displayName}」(${profile.instanceId}) 的托管目录吗？此操作不可撤销，请确认该账号没有活动会话。`,
    );
    if (!confirmed2) return;

    setBusy(true);
    setError('');
    setNotice('');
    try {
      const { descriptor, entries } = await readSettings();
      const target = entries.find((p) => p.instanceId === profile.instanceId);
      if (!target || !target.managedHome) {
        throw new Error('该条目不再是托管目录账号，已中止删除。');
      }
      const nextInstances = entries.filter((p) => p.instanceId !== profile.instanceId);
      await app.api.request(settingsUrl, {
        method: 'PUT',
        body: {
          config: { ...descriptor.config, instances: nextInstances },
          schemaVersion: descriptor.schemaVersion,
          expectedVersion: descriptor.version,
        },
      });
      setProfiles(nextInstances.filter((item) => item.driverId === 'codex'));

      const harnessesRes = await app.api.get<{ harnesses: HarnessInfo[] }>('/api/v1/harnesses');
      const freshCodex = harnessesRes.harnesses.find(
        (h) => h.providerPluginId === 'core.harness.codex' && h.providerInstanceId === provider && h.providerRunId,
      );
      if (!freshCodex?.providerRunId) {
        throw new Error('配置已移除，但未能获取新的 Codex 驱动 runId，托管目录已安全保留。');
      }
      const delRes = await app.api.request<{ ok: boolean; value?: { deleted: boolean; existed: boolean }; error?: { message: string } }>(
        `/api/v1/plugin-instances/${encodeURIComponent(provider)}/routes/account`,
        {
          method: 'POST',
          body: {
            action: 'deleteManagedHome',
            instanceId: profile.instanceId,
            runId: freshCodex.providerRunId,
          },
        },
      );
      if (!delRes.ok) {
        throw new Error(`账号配置已移除，但托管目录未删除：${delRes.error?.message ?? '目录操作被拒绝'}`);
      }
      setNotice(
        delRes.value?.deleted
          ? `已移除「${profile.displayName}」并永久删除其托管目录。`
          : `已移除「${profile.displayName}」（托管目录此前已不存在）。`,
      );
      await notifyAfterChange();
    } catch (err) {
      setError(getFailureMessage(err));
      await notifyAfterChange();
    } finally {
      setBusy(false);
    }
  };

  if (!provider) return null;

  const content = (
    <div className={`cx-panel${variant === 'box' ? ' is-box' : ''}`} data-panel="codex-accounts">
      <style>{codexAccountsCss}</style>

      <div className="cx-head">
        <div className="cx-head-title">
          <strong>Codex 多账号隔离管理</strong>
          <small>支持同时运行默认账号、独立托管目录账号与外部 CODEX_HOME 目录，彼此隔离凭据、会话与额度。</small>
        </div>
        <div className="cx-head-actions">
          <button type="button" className="cx-btn" aria-pressed={isMasked} onClick={toggleMasked}>
            {isMasked ? '显示邮箱' : '隐藏邮箱'}
          </button>
          <button
            type="button"
            className="cx-btn"
            disabled={!app.connected || registeredCodex.length === 0}
            onClick={checkAllAuth}
          >
            刷新登录状态
          </button>
        </div>
      </div>

      <div className="cx-create" aria-label="添加 Codex 隔离账号">
        <div className="cx-mode-tabs" role="group" aria-label="添加账号方式">
          <button
            type="button"
            className="cx-btn"
            aria-pressed={createMode === 'managed'}
            onClick={() => {
              setCreateMode('managed');
              setError('');
            }}
          >
            新建独立托管账号
          </button>
          <button
            type="button"
            className="cx-btn"
            aria-pressed={createMode === 'external'}
            onClick={() => {
              setCreateMode('external');
              setError('');
            }}
          >
            关联外部 CODEX_HOME 目录
          </button>
        </div>

        <div className="cx-form-row">
          <input
            className="cx-input"
            aria-label={createMode === 'managed' ? '账号别名' : '外部目录账号别名'}
            maxLength={60}
            placeholder={createMode === 'managed' ? '输入独立账号别名（例如：工作号 / 备用号）' : '输入账号别名（例如：公司中转 / 已有目录）'}
            value={alias}
            disabled={busy || !app.connected}
            onChange={(e) => setAlias(e.target.value)}
          />
          {createMode === 'managed' && (
            <button
              type="button"
              className="cx-btn is-primary"
              disabled={busy || !app.connected || !alias.trim()}
              onClick={() => void handleCreate()}
            >
              ＋ 创建独立账号
            </button>
          )}
        </div>

        {createMode === 'external' && (
          <div className="cx-form-row">
            <input
              className="cx-input"
              aria-label="CODEX_HOME 目录路径"
              placeholder="输入已有 CODEX_HOME 绝对路径（例如 D:\codex-work 或 /home/user/.codex-work）"
              value={externalDir}
              disabled={busy || !app.connected}
              onChange={(e) => setExternalDir(e.target.value)}
            />
            {pickDirectory && (
              <button
                type="button"
                className="cx-btn"
                disabled={busy || !app.connected}
                onClick={() => void handleBrowseDir()}
              >
                选择目录…
              </button>
            )}
            <button
              type="button"
              className="cx-btn is-primary"
              disabled={busy || !app.connected || !alias.trim() || !externalDir.trim()}
              onClick={() => void handleCreate()}
            >
              ＋ 关联目录账号
            </button>
          </div>
        )}

        <small className="cx-muted">
          {createMode === 'managed'
            ? '自动在本地数据目录 codex-profiles/ 下创建隔离目录（权限 0700），不读写或暴露 auth.json 明文。'
            : '直接挂载本机已有的 CODEX_HOME 绝对目录（支持已登录的 ChatGPT 或第三方中转 config.toml / auth.json）。'}
        </small>
      </div>

      {error && (
        <p className="cx-alert" role="alert">
          {error}
        </p>
      )}
      {notice && (
        <p className="cx-status-note" role="status">
          {notice}
        </p>
      )}

      <div className="cx-list">
        {primaryHarness && (
          <article
            className={`cx-card${focusHarnessId === primaryHarness.id ? ' is-focused' : ''}`}
            data-codex-profile={primaryHarness.id}
          >
            <div className="cx-card-top">
              <div className="cx-card-id">
                <div className="cx-title-row">
                  <strong>{primaryHarness.displayName}</strong>
                  <span className="cx-pill is-accent">默认实例</span>
                  <span className="cx-pill">~/.codex</span>
                  {focusHarnessId === primaryHarness.id && <span className="cx-pill is-good">当前查看</span>}
                </div>
                <div className="cx-meta">
                  <span>ID: <code>{primaryHarness.id}</code></span>
                  {primaryHarness.version && <span>CLI v{primaryHarness.version}</span>}
                </div>
              </div>
            </div>

            <CodexInstanceLoginRow
              key={`${primaryHarness.id}:${primaryHarness.providerRunId ?? 'none'}`}
              app={app}
              provider={provider}
              harness={primaryHarness}
              auth={authById[primaryHarness.id] ?? { status: 'idle' }}
              masked={isMasked}
              activeBrowserLogin={activeBrowserLogin}
              onBrowserLoginChange={(active) => handleBrowserLoginChange(primaryHarness.id, primaryHarness.displayName, active)}
              onRefreshAuth={() => void checkAuthForHarness(primaryHarness)}
              onAuthChanged={notifyAfterChange}
              knownWorkspaceAccountIds={knownWorkspaceAccountIds}
              onAddWorkspaceEngines={handleAddWorkspaceEngines}
            />

            <div className="cx-hint">
              终端备用登录命令：<code>codex login</code>
            </div>
          </article>
        )}

        {displayedProfiles.map((profile) => {
          const harness = registeredById.get(profile.instanceId);
          const isEditing = editingId === profile.instanceId;
          const hint = formatTerminalHint({
            managedHome: profile.managedHome,
            homeDir: profile.homeDir,
            instanceId: profile.instanceId,
          });
          return (
            <article
              key={profile.instanceId}
              className={`cx-card${!profile.enabled ? ' is-disabled' : ''}${focusHarnessId === profile.instanceId ? ' is-focused' : ''}`}
              data-codex-profile={profile.instanceId}
            >
              <div className="cx-card-top">
                <div className="cx-card-id">
                  {isEditing ? (
                    <div className="cx-form-row">
                      <input
                        className="cx-input"
                        aria-label="编辑账号别名"
                        maxLength={60}
                        value={editingName}
                        disabled={busy}
                        onChange={(e) => setEditingName(e.target.value)}
                      />
                      <button
                        type="button"
                        className="cx-btn is-primary"
                        disabled={busy || !editingName.trim()}
                        onClick={() => void handleRenameSave(profile)}
                      >
                        保存别名
                      </button>
                      <button
                        type="button"
                        className="cx-btn"
                        disabled={busy}
                        onClick={() => {
                          setEditingId(null);
                          setEditingName('');
                        }}
                      >
                        取消
                      </button>
                    </div>
                  ) : (
                    <div className="cx-title-row">
                      <strong>{profile.displayName}</strong>
                      <span className={`cx-pill ${profile.managedHome ? 'is-accent' : ''}`}>
                        {profile.managedHome ? '独立托管目录' : profile.homeDir ? '外部 CODEX_HOME' : '自定义实例'}
                      </span>
                      {profile.description?.includes('同步会话历史') && (
                        <span className="cx-pill is-good">共享本机历史 · 免登录</span>
                      )}
                      <span className={`cx-pill ${profile.enabled ? 'is-good' : 'is-warn'}`}>
                        {profile.enabled ? '已启用' : '已停用'}
                      </span>
                      {focusHarnessId === profile.instanceId && <span className="cx-pill is-good">当前查看</span>}
                    </div>
                  )}

                  <div className="cx-meta">
                    <span>ID: <code>{profile.instanceId}</code></span>
                    {!profile.managedHome && profile.homeDir && (
                      <span>目录: <code>{profile.homeDir}</code></span>
                    )}
                    {profile.managedHome && <span>隔离目录: <code>codex-profiles/{profile.instanceId}</code></span>}
                  </div>
                </div>

                {!isEditing && (
                  <div className="cx-actions">
                    <button
                      type="button"
                      className="cx-btn"
                      disabled={busy || !app.connected}
                      onClick={() => {
                        setEditingId(profile.instanceId);
                        setEditingName(profile.displayName);
                        setError('');
                      }}
                    >
                      重命名
                    </button>
                    <button
                      type="button"
                      className="cx-btn"
                      disabled={busy || !app.connected}
                      onClick={() => void handleToggleEnabled(profile)}
                    >
                      {profile.enabled ? '停用' : '启用'}
                    </button>
                    <button
                      type="button"
                      className="cx-btn"
                      disabled={busy || !app.connected}
                      onClick={() => void handleRemoveConfigOnly(profile)}
                    >
                      移除配置
                    </button>
                    {profile.managedHome && (
                      <button
                        type="button"
                        className="cx-btn is-danger"
                        disabled={busy || !app.connected}
                        onClick={() => void handleRemoveAndDeleteManagedDir(profile)}
                      >
                        移除并删除目录
                      </button>
                    )}
                  </div>
                )}
              </div>

              {profile.enabled && harness ? (
                <CodexInstanceLoginRow
                  key={`${harness.id}:${harness.providerRunId ?? 'none'}`}
                  app={app}
                  provider={provider}
                  harness={harness}
                  auth={authById[harness.id] ?? { status: 'idle' }}
                  masked={isMasked}
                  activeBrowserLogin={activeBrowserLogin}
                  onBrowserLoginChange={(active) => handleBrowserLoginChange(harness.id, profile.displayName, active)}
                  onRefreshAuth={() => void checkAuthForHarness(harness)}
                  onAuthChanged={notifyAfterChange}
                />
              ) : (
                <div className="cx-meta">
                  <span className="cx-pill">{profile.enabled ? '等待驱动注册…' : '账号已停用（保留目录与历史）'}</span>
                </div>
              )}

              <div className="cx-hint">
                {hint.command ? (
                  <>
                    {hint.title}：<code>{hint.command}</code>
                  </>
                ) : (
                  hint.note
                )}
              </div>
            </article>
          );
        })}

        {loadedSettings && profiles.length === 0 && (
          <small className="cx-muted">尚未添加额外的隔离账号。可在上方新建独立托管账号，或关联已有的外部 CODEX_HOME 目录。</small>
        )}
      </div>
    </div>
  );

  if (variant === 'surface') {
    return (
      <Surface title="Codex 多账号隔离与登录">
        {content}
      </Surface>
    );
  }
  return content;
}

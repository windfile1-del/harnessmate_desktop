import type { HarnessAccountUsage, HarnessInfo, Workspace } from '@harnessmate/protocol';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CodexAccountsPanel,
  isValidAbsoluteCodexHome,
  maskCodexEmail,
  openTrustedCodexUrl,
  validateCodexBrowserAuthUrl,
  type CodexProfileEntry,
} from '../src/plugins/v10-html-native/CodexAccountsPanel';
import { UsageAccounts } from '../src/plugins/v10-html-native/UsageAccounts';
import { ToolsPages } from '../src/plugins/v10-html-native/ToolsPages';
import type { DeskApp, PageId } from '../src/plugins/v10-html-native/desk-types';

const workspace = { id: 'ws-1', name: 'Demo', rootPath: '/repo/demo', gitBranch: 'main' } as Workspace;

const codexDefault = {
  id: 'codex',
  kind: 'codex',
  driverId: 'codex',
  providerPluginId: 'core.harness.codex',
  providerInstanceId: 'harness-codex',
  providerRunId: 'run-codex-1',
  displayName: 'Codex CLI',
  description: 'Default Codex',
  protocolLabel: 'codex app-server',
  health: 'ready',
  version: '0.118.0',
  binaryPath: '/usr/local/bin/codex',
  models: [{ id: 'gpt-5.4', displayName: 'GPT-5.4' }],
  defaultModelId: 'gpt-5.4',
} as HarnessInfo;

const codexManaged = {
  ...codexDefault,
  id: 'codex-11111111-1111-4111-8111-111111111111',
  displayName: '工作账号 A',
} as HarnessInfo;

const claudeEngine = {
  id: 'claude',
  kind: 'claude',
  driverId: 'claude',
  providerPluginId: 'core.harness.claude',
  providerInstanceId: 'harness-claude',
  displayName: 'Claude Code',
  description: 'Claude',
  protocolLabel: 'stream-json',
  health: 'ready',
  models: [],
} as HarnessInfo;

function makeApp(overrides: Partial<DeskApp> & { route?: { page: PageId; id?: string; tab?: string } } = {}): DeskApp {
  return {
    route: overrides.route ?? { page: 'engine-detail', id: 'codex' },
    workspace,
    workspaces: [workspace],
    sessions: [],
    harnesses: overrides.harnesses ?? [codexDefault, codexManaged, claudeEngine],
    plugins: [],
    events: [],
    eventsLoading: false,
    eventsMore: false,
    connected: true,
    tone: 'light',
    reducedMotion: false,
    pinned: new Set<string>(),
    draft: '',
    draftAttachments: [],
    verifiedContext: null,
    go: vi.fn(),
    setTone: vi.fn(),
    setReducedMotion: vi.fn(),
    openDialog: vi.fn(),
    closeDialog: vi.fn(),
    chooseWorkspace: vi.fn(),
    openSession: vi.fn(),
    refresh: vi.fn(async () => {}),
    loadMoreEvents: vi.fn(async () => {}),
    notify: vi.fn(),
    confirm: vi.fn(async () => true),
    setDraft: vi.fn(),
    appendDraft: vi.fn(),
    attachFiles: vi.fn(async () => {}),
    attachReference: vi.fn(async () => {}),
    detachFile: vi.fn(),
    sendDraft: vi.fn(async () => {}),
    interrupt: vi.fn(async () => {}),
    togglePin: vi.fn(async () => {}),
    api: { get: vi.fn(), request: vi.fn(), invoke: vi.fn() },
    ...overrides,
  } as unknown as DeskApp;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('V10 Codex multi-account isolation UI', () => {
  it('validates absolute CODEX_HOME paths and masks emails safely', () => {
    expect(isValidAbsoluteCodexHome('D:\\codex-work')).toBe(true);
    expect(isValidAbsoluteCodexHome('C:/Users/alice/.codex-work')).toBe(true);
    expect(isValidAbsoluteCodexHome('/home/alice/.codex-alt')).toBe(true);
    expect(isValidAbsoluteCodexHome('\\\\server\\share\\codex')).toBe(true);
    expect(isValidAbsoluteCodexHome('')).toBe(false);
    expect(isValidAbsoluteCodexHome('relative/codex')).toBe(false);
    expect(isValidAbsoluteCodexHome('D:\\bad\0path')).toBe(false);
    expect(maskCodexEmail('alice@example.com')).toBe('a•••@example.com');
    expect(maskCodexEmail('opaque-user')).toBe('••••');
  });

  it('validates official Codex browser OAuth URLs and opens them safely via external browser only', async () => {
    const validAuthUrl =
      'https://auth.openai.com/oauth/authorize?response_type=code&client_id=app_EMoamEEZ73f0CkXaXp7hrann&redirect_uri=http%3A%2F%2F127.0.0.1%3A1455%2Fauth%2Fcallback&code_challenge=TNOaeP_pPvIeuU6908ew1LWde9cRT6-9PYtkqeHRQl4&code_challenge_method=S256&state=uzKYYFa2N6ytmkX3BFNpHQ6LqbXsryuSPBamlzdcF0w';
    expect(validateCodexBrowserAuthUrl(validAuthUrl)).toBe(validAuthUrl);
    expect(validateCodexBrowserAuthUrl(validAuthUrl.replace('127.0.0.1%3A1455', 'localhost%3A1457'))).toBeTruthy();

    expect(validateCodexBrowserAuthUrl('https://auth.openai.com.evil.test/oauth/authorize?state=aaaaaaaaaaaaaaaa')).toBeNull();
    expect(validateCodexBrowserAuthUrl(`${validAuthUrl}\r\n`)).toBeNull();
    expect(validateCodexBrowserAuthUrl('javascript:alert(1)')).toBeNull();
    expect(
      validateCodexBrowserAuthUrl(
        validAuthUrl.replace(
          encodeURIComponent('http://127.0.0.1:1455/auth/callback'),
          encodeURIComponent('https://evil.example/auth/callback'),
        ),
      ),
    ).toBeNull();

    // Electron Desktop path: delegates strictly to harnessMateBridge.openExternal
    const openExternal = vi.fn(async () => {});
    const windowOpen = vi.fn(() => ({}));
    vi.stubGlobal('window', {
      harnessMateBridge: { openExternal },
      open: windowOpen,
    });
    expect(await openTrustedCodexUrl(validAuthUrl)).toBe('bridge');
    expect(openExternal).toHaveBeenCalledWith(validAuthUrl);
    expect(windowOpen).not.toHaveBeenCalled();

    // Device verification URL is also allowed through external opener
    expect(await openTrustedCodexUrl('https://auth.openai.com/codex/device')).toBe('bridge');
    expect(openExternal).toHaveBeenCalledWith('https://auth.openai.com/codex/device');

    // Untrusted URLs are rejected before reaching openExternal or window.open
    await expect(openTrustedCodexUrl('https://evil.example/oauth/authorize')).rejects.toThrow('拒绝打开不受信任');
    expect(openExternal).toHaveBeenCalledTimes(2);

    // Non-Electron browser fallback uses noopener,noreferrer and reports blocked popups
    vi.stubGlobal('window', { open: vi.fn(() => null) });
    expect(await openTrustedCodexUrl(validAuthUrl)).toBe('blocked');
    vi.stubGlobal('window', { open: windowOpen });
    expect(await openTrustedCodexUrl(validAuthUrl)).toBe('window');
    expect(windowOpen).toHaveBeenCalledWith(validAuthUrl, '_blank', 'noopener,noreferrer');
  });

  it('renders managed creation, external CODEX_HOME link inputs, Electron directory picker, and profile controls', () => {
    vi.stubGlobal('window', {
      harnessMateBridge: { pickDirectory: vi.fn(async () => 'D:\\picked-codex') },
    });
    const profiles: CodexProfileEntry[] = [
      {
        instanceId: codexManaged.id,
        driverId: 'codex',
        displayName: '工作账号 A',
        enabled: true,
        managedHome: true,
      },
      {
        instanceId: 'codex-ext-team01',
        driverId: 'codex',
        displayName: '团队中转目录',
        enabled: false,
        managedHome: false,
        homeDir: 'D:\\codex-team',
      },
    ];
    const app = makeApp();

    const managedHtml = renderToStaticMarkup(
      <CodexAccountsPanel app={app} focusHarnessId={codexManaged.id} initialProfiles={profiles} />,
    );
    expect(managedHtml).toContain('data-panel="codex-accounts"');
    expect(managedHtml).toContain('新建独立托管账号');
    expect(managedHtml).toContain('关联外部 CODEX_HOME 目录');
    expect(managedHtml).toContain('＋ 创建独立账号');
    expect(managedHtml).toContain('工作账号 A');
    expect(managedHtml).toContain('团队中转目录');
    expect(managedHtml).toContain('重命名');
    expect(managedHtml).toContain('停用');
    expect(managedHtml).toContain('启用');
    expect(managedHtml).toContain('移除配置');
    expect(managedHtml).toContain('移除并删除目录');
    expect(managedHtml).toContain('浏览器登录');
    expect(managedHtml).toContain('设备码登录');
    // Both default instance and enabled managed instance offer browser login & device-code fallback
    expect(managedHtml.match(/浏览器登录/g)?.length).toBeGreaterThanOrEqual(2);
    expect(managedHtml.match(/设备码登录/g)?.length).toBeGreaterThanOrEqual(2);
    expect(managedHtml).toContain('D:\\codex-team');
    expect(managedHtml).toContain('$env:CODEX_HOME=&quot;D:\\codex-team&quot;; codex login');
    // Managed delete button should only appear once (for the managed profile, NOT the external directory profile)
    expect(managedHtml.match(/移除并删除目录/g)?.length).toBe(1);

    const externalHtml = renderToStaticMarkup(
      <CodexAccountsPanel app={app} initialCreateMode="external" initialProfiles={profiles} />,
    );
    expect(externalHtml).toContain('aria-label="CODEX_HOME 目录路径"');
    expect(externalHtml).toContain('选择目录…');
    expect(externalHtml).toContain('＋ 关联目录账号');
  });

  it('mounts CodexAccountsPanel in UsageAccounts manage mode without duplicate login controls and keeps overview clean', () => {
    const app = makeApp();
    const accounts: HarnessAccountUsage[] = [
      {
        harnessId: 'codex',
        displayName: 'Codex CLI',
        accountLabel: 'owner@example.com',
        loggedIn: true,
        rateLimits: [{ label: '5 小时周期限额', usedPercent: 25 }],
      } as HarnessAccountUsage,
    ];

    const manageHtml = renderToStaticMarkup(
      <UsageAccounts app={app} accounts={accounts} manage={true} reload={() => {}} />,
    );
    expect(manageHtml).toContain('data-panel="codex-accounts"');
    expect(manageHtml).toContain('Codex 多账号隔离管理');
    expect(manageHtml).not.toContain('owner@example.com');
    // Ensure no duplicate old uc-profile / uc-login blocks exist outside CodexAccountsPanel
    expect(manageHtml).not.toContain('uc-profile');
    expect(manageHtml).not.toContain('uc-login');

    const overviewHtml = renderToStaticMarkup(
      <UsageAccounts app={app} accounts={accounts} manage={false} reload={() => {}} />,
    );
    expect(overviewHtml).not.toContain('data-panel="codex-accounts"');
    expect(overviewHtml).toContain('剩余 75%');
  });

  it('exposes CodexAccountsPanel on ToolsPages engine-detail for Codex engines only', () => {
    const codexDetail = renderToStaticMarkup(
      <ToolsPages app={makeApp({ route: { page: 'engine-detail', id: 'codex' } })} />,
    );
    expect(codexDetail).toContain('data-view="engine-detail"');
    expect(codexDetail).toContain('Codex 多账号隔离与登录');
    expect(codexDetail).toContain('data-panel="codex-accounts"');

    const managedCodexDetail = renderToStaticMarkup(
      <ToolsPages app={makeApp({ route: { page: 'engine-detail', id: codexManaged.id } })} />,
    );
    expect(managedCodexDetail).toContain('data-panel="codex-accounts"');
    expect(managedCodexDetail).toContain('当前查看');

    const claudeDetail = renderToStaticMarkup(
      <ToolsPages app={makeApp({ route: { page: 'engine-detail', id: 'claude' } })} />,
    );
    expect(claudeDetail).toContain('data-view="engine-detail"');
    expect(claudeDetail).not.toContain('data-panel="codex-accounts"');
  });
});

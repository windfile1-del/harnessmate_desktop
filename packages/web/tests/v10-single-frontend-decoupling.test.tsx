import fs from 'node:fs';
import path from 'node:path';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getInitialKernelTheme } from '../src/stores/kernel-store';
import { createStore } from 'zustand';
import type { CanonicalEvent, GitStatusSummary, HarnessInfo, Session } from '@harnessmate/protocol';
import { ComposerControls, getActualEfforts } from '../src/plugins/v10-html-native/Controls';
import { buildTimeline, extractLiveActivity } from '../src/plugins/v10-html-native/RoomProjection';
import { SettingsView } from '../src/plugins/management/SettingsView';
import { ManagementStoreContext, type ManagementState } from '../src/plugins/management/store';
import { GitWorkspaceActions } from '../src/plugins/v10-html-native/GitActions';
import { RoomInspector } from '../src/plugins/v10-html-native/RoomInspector';
import { ToolsPages } from '../src/plugins/v10-html-native/ToolsPages';
import type { DeskApp } from '../src/plugins/v10-html-native/desk-types';
import type { TrustedModulePageBridge } from '../src/slots/TrustedPluginModuleHost';
import type { PublicSlotItemSummary } from '../src/slots/surface-mounter';

const REPO_ROOT = path.resolve(__dirname, '../../..');

describe('Single default frontend & theme decoupling regressions', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('removes legacy shell-default, liquid-studio, and atmosphere/blue-fold frontends', () => {
    expect(fs.existsSync(path.join(REPO_ROOT, 'plugins/bundled/hm.plugin.shell-default'))).toBe(false);
    expect(fs.existsSync(path.join(REPO_ROOT, 'plugins/external/hm.plugin.liquid-studio'))).toBe(false);
    expect(fs.existsSync(path.join(REPO_ROOT, 'packages/web/src/plugins/shell-default'))).toBe(false);
    expect(fs.existsSync(path.join(REPO_ROOT, 'packages/web/src/plugins/liquid-studio'))).toBe(false);
    expect(fs.existsSync(path.join(REPO_ROOT, 'packages/web/src/lib/atmosphere.ts'))).toBe(false);
    expect(fs.existsSync(path.join(REPO_ROOT, 'packages/web/src/lib/blue-fold-appearance.ts'))).toBe(false);
    expect(fs.existsSync(path.join(REPO_ROOT, 'plugins/bundled/hm.plugin.v10-html-native/harnessmate-plugin.json'))).toBe(true);
  });

  it('aligns initial kernel theme with V10 default (light) and respects persisted tone', () => {
    const storage = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => storage.set(k, v),
    });

    expect(getInitialKernelTheme()).toBe('light');

    storage.set('hm-native-v10:tone', 'dark');
    expect(getInitialKernelTheme()).toBe('dark');

    storage.set('hm_desktop_theme', 'light');
    expect(getInitialKernelTheme()).toBe('light');
  });

  it('renders clean light/dark controls in management SettingsView without legacy atmosphere/particle/Loomi UI', () => {
    const fakeBridge = {
      instanceId: 'hm.plugin.management-default',
      props: {},
      session: null,
      onContext: () => () => {},
      onShellState: () => () => {},
      kernel: {
        getSnapshot: () => ({ theme: 'light' as const, plugins: [], sessionBindingsBySession: {} }),
        subscribe: () => () => {},
        setTheme: vi.fn(),
        refreshPlugins: vi.fn(async () => {}),
      },
      contributions: {
        query: () => [],
        subscribe: () => () => {},
        execute: vi.fn(),
      },
      surfaces: {
        listSlots: () => [],
        onSlotsChanged: () => () => {},
        mountSlotItem: vi.fn(),
      },
    } as unknown as TrustedModulePageBridge;

    const store = createStore<ManagementState>(() => ({
      harnesses: [],
      refreshPlugins: vi.fn(async () => {}),
    }) as unknown as ManagementState);
    const html = renderToStaticMarkup(
      <ManagementStoreContext.Provider value={store}>
        <SettingsView bridge={fakeBridge} />
      </ManagementStoreContext.Provider>,
    );
    expect(html).toContain('桌面外观');
    expect(html).toContain('浅色');
    expect(html).toContain('深色');
    expect(html).not.toContain('星尘粒子');
    expect(html).not.toContain('水晶微音效');
    expect(html).not.toContain('星鼯 Loomi');
  });

  it('wires bidirectional kernel theme sync, panel navigation, and unique slot projection in V10', () => {
    const nativeDeskSrc = fs.readFileSync(
      path.join(REPO_ROOT, 'packages/web/src/plugins/v10-html-native/NativeDesk.tsx'),
      'utf8',
    );
    expect(nativeDeskSrc).toContain('bridge.kernel.subscribe');
    expect(nativeDeskSrc).toContain('requestedInspect');

    const workspacePagesSrc = fs.readFileSync(
      path.join(REPO_ROOT, 'packages/web/src/plugins/v10-html-native/WorkspacePages.tsx'),
      'utf8',
    );
    expect(workspacePagesSrc).toContain("target.kind==='panel'");
    expect(workspacePagesSrc).toContain('useId()');
  });

  it('exposes plugin inspector.tabs in RoomInspector and Git write controls in GitWorkspaceActions', () => {
    const session = {
      id: 's_v10_1',
      workspaceId: 'w_1',
      title: 'Test Session',
      status: 'idle',
      harnessId: 'agy',
      harnessKind: 'agy',
      cwd: 'D:/Repo',
      pendingApprovalCount: 0,
      updatedAt: 1,
    } as unknown as Session;
    const deskApp = {
      session,
      workspace: { id: 'w_1', name: 'Repo', rootPath: 'D:/Repo' },
      workspaces: [],
      sessions: [session],
      harnesses: [],
      plugins: [],
      events: [],
      connected: true,
      api: { get: vi.fn(), request: vi.fn(), invoke: vi.fn() },
      notify: vi.fn(),
      confirm: vi.fn(async () => true),
      refresh: vi.fn(async () => {}),
    } as unknown as DeskApp;

    const agyTab: PublicSlotItemSummary = {
      registrationKey: 'hm.plugin.agy-workbench-default:inspector.tabs:agy-native-runtime',
      slot: 'inspector.tabs',
      id: 'agy-native-runtime',
      instanceId: 'hm.plugin.agy-workbench-default',
      pluginName: 'AGY 原生工作台',
      title: 'AGY Native Runtime',
    };

    const inspectorHtml = renderToStaticMarkup(
      <RoomInspector
        app={deskApp}
        inspectorSlots={[agyTab]}
        view={{ tab: 'overview' }}
        choose={vi.fn()}
        close={vi.fn()}
        marks={[]}
        jump={vi.fn()}
        openFile={vi.fn()}
        onTasksChanged={vi.fn()}
      />,
    );
    expect(inspectorHtml).toContain('AGY Native Runtime');
    expect(inspectorHtml).toContain(`data-tab="slot:${agyTab.registrationKey}"`);

    const dirtyGit: GitStatusSummary = {
      isGitRepo: true,
      branch: 'main',
      changes: [{ path: 'src/index.ts', status: 'M', staged: false }],
    } as unknown as GitStatusSummary;
    const gitHtml = renderToStaticMarkup(
      <GitWorkspaceActions app={deskApp} root="/api/v1/sessions/s_v10_1" git={dirtyGit} locked={false} onChanged={vi.fn()} />,
    );
    expect(gitHtml).toContain('拉取 (Pull)');
    expect(gitHtml).toContain('推送 (Push)');
    expect(gitHtml).toContain('提交说明');

    const uninitGit: GitStatusSummary = { isGitRepo: false, branch: null, changes: [] } as unknown as GitStatusSummary;
    const initHtml = renderToStaticMarkup(
      <GitWorkspaceActions app={deskApp} root="/api/v1/sessions/s_v10_1" git={uninitGit} locked={false} onChanged={vi.fn()} />,
    );
    expect(initHtml).toContain('初始化 Git 仓库');
  });

  it('mounts harness.settings slots and workbench jump buttons in V10 EngineDetail and AgyPanel', () => {
    vi.stubGlobal('window', { harnessMateBridge: { daemonUrl: 'http://127.0.0.1:4789' } });
    vi.stubGlobal('location', { origin: 'http://127.0.0.1:4789' });
    const codexHarness = {
      id: 'codex',
      kind: 'codex',
      driverId: 'codex',
      displayName: 'Codex CLI',
      health: 'ready',
      models: [],
      capabilities: {},
    } as unknown as HarnessInfo;
    const agyHarness = {
      id: 'agy',
      kind: 'agy',
      driverId: 'agy',
      displayName: 'Antigravity CLI',
      health: 'ready',
      models: [],
      capabilities: {},
    } as unknown as HarnessInfo;

    const settingsSlot: PublicSlotItemSummary = {
      registrationKey: 'hm.plugin.codex-workbench:harness.settings:codex-diagnostics',
      slot: 'harness.settings',
      id: 'codex-diagnostics',
      instanceId: 'hm.plugin.codex-workbench',
      pluginName: 'Codex 工作台',
      title: 'Codex CLI 诊断',
      key: 'codex',
    };
    const workbenchPage: PublicSlotItemSummary = {
      registrationKey: 'hm.plugin.codex-workbench:workspace.pages:codex-workbench',
      slot: 'workspace.pages',
      id: 'codex-workbench',
      instanceId: 'hm.plugin.codex-workbench',
      pluginName: 'Codex 工作台',
      title: 'Codex 工作台',
    };

    const bridge = {
      navigation: { navigate: vi.fn(async () => ({ requestId: '1', status: 'accepted' })) },
      surfaces: {
        listSlots: vi.fn((slot: string) => (slot === 'harness.settings' ? [settingsSlot] : slot === 'workspace.pages' ? [workbenchPage] : [])),
        onSlotsChanged: () => () => {},
        mountSlotItem: vi.fn(() => ({ update: () => {}, dispose: () => {} })),
      },
    } as unknown as TrustedModulePageBridge;

    const baseApp = {
      harnesses: [codexHarness, agyHarness],
      plugins: [],
      sessions: [],
      workspaces: [],
      connected: true,
      api: { get: vi.fn(), request: vi.fn(), invoke: vi.fn() },
      go: vi.fn(),
      notify: vi.fn(),
    } as unknown as DeskApp;

    const detailHtml = renderToStaticMarkup(
      <ToolsPages app={{ ...baseApp, route: { page: 'engine-detail', id: 'codex' } }} bridge={bridge} />,
    );
    expect(detailHtml).toContain('引擎专属工作台');
    expect(detailHtml).toContain('打开 Codex 工作台');
    expect(detailHtml).toContain('Codex CLI 诊断');

    const agyHtml = renderToStaticMarkup(
      <ToolsPages app={{ ...baseApp, route: { page: 'connect', tab: 'agy' } }} bridge={bridge} />,
    );
    expect(agyHtml).toContain('打开完整 AGY 原生工作台');
  });

  it('tracks live thinking/tool/responding activity and turn_block.ext steps in RoomProjection', () => {
    const base = { sessionId: 's_live', turnId: 't1', createdAt: 1000 };
    const events: CanonicalEvent[] = [
      { ...base, seq: 1, type: 'message.user', payload: { text: 'hello' } },
      { ...base, seq: 2, type: 'thinking.delta', createdAt: 1100, payload: { text: '分析模块结构' } },
      { ...base, seq: 3, type: 'tool.call.started', createdAt: 1200, payload: { toolCallId: 'tc1', toolName: 'read_file', summary: '读取 Room.tsx' } },
      { ...base, seq: 4, type: 'turn_block.ext', createdAt: 1250, payload: { itemId: 'agy_plan_1', blockType: 'ext:agy.plan', title: 'AGY 执行步骤', fallbackSummary: '[in_progress] 检查流式同步', status: 'running' } },
    ] as unknown as CanonicalEvent[];

    const duringTool = extractLiveActivity(events, 's_live');
    expect(duringTool.phase).toBe('tool');
    expect(duringTool.activeToolTitle).toBe('读取 Room.tsx');
    expect(duringTool.thinkingText).toContain('分析模块结构');

    const rows = buildTimeline(events, 's_live');
    const run = rows.find((r) => r.kind === 'run');
    expect(run && run.kind === 'run' ? run.steps.map((s) => s.title) : []).toEqual([
      '读取 Room.tsx',
      'AGY 执行步骤',
    ]);

    const afterTool = extractLiveActivity(
      [
        ...events,
        { ...base, seq: 5, type: 'tool.call.completed', createdAt: 1400, payload: { toolCallId: 'tc1', status: 'success' } } as unknown as CanonicalEvent,
        { ...base, seq: 6, type: 'message.assistant.delta', createdAt: 1500, payload: { text: '已定位原因' } } as unknown as CanonicalEvent,
      ],
      's_live',
    );
    expect(afterTool.phase).toBe('responding');
  });

  it('resolves collapsed AGY base models and infers effort for legacy effort-suffixed sessions', () => {
    const agyHarness = {
      id: 'agy',
      kind: 'agy',
      driverId: 'agy',
      displayName: 'Antigravity CLI',
      health: 'ready',
      defaultModelId: 'gemini-4-neon',
      models: [
        {
          id: 'gemini-4-neon',
          displayName: 'Gemini 4 Neon',
          group: 'Google Gemini',
          isDefault: true,
          supportedEfforts: ['low', 'medium', 'high', 'xhigh'],
          defaultEffort: 'high',
        },
      ],
      capabilities: { reasoningEfforts: ['low', 'medium', 'high', 'xhigh'], permissionModes: ['auto'] },
    } as unknown as HarnessInfo;

    const legacySession = {
      id: 's_legacy_agy',
      workspaceId: 'w1',
      harnessId: 'agy',
      harnessKind: 'agy',
      title: 'Legacy AGY session',
      status: 'idle',
      model: 'gemini-4-neon-xhigh',
      reasoningEffort: null,
      permissionMode: 'auto',
      lastSeq: 1,
      pendingApprovalCount: 0,
    } as unknown as Session;

    expect(getActualEfforts(agyHarness, legacySession.model)).toEqual(['low', 'medium', 'high', 'xhigh']);

    const controlsHtml = renderToStaticMarkup(
      <ComposerControls
        app={{
          session: legacySession,
          harnesses: [agyHarness],
          connected: true,
          dialog: null,
          openDialog: vi.fn(),
        } as unknown as DeskApp}
      />,
    );
    expect(controlsHtml).toContain('Gemini 4 Neon');
    expect(controlsHtml).toContain('极高');
    expect(controlsHtml).not.toContain('gemini-4-neon-xhigh');
  });
});

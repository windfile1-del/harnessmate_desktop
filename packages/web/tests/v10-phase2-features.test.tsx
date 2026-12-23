import type { HarnessInfo, InstalledPluginInfo, Session, Workspace } from '@harnessmate/protocol';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DeskApp, PageId } from '../src/plugins/v10-html-native/desk-types';
import {
  BUILTIN_PROMPT_TEMPLATES,
  extractTemplateVariables,
  listAllPromptTemplates,
  loadCustomPromptTemplates,
  renderPromptTemplate,
  saveCustomPromptTemplates,
} from '../src/plugins/v10-html-native/prompt-templates';
import {
  loadPromptHistory,
  loadSessionTags,
  recordPromptHistory,
  toggleSessionTag,
} from '../src/plugins/v10-html-native/session-tags';
import { ToolsPages } from '../src/plugins/v10-html-native/ToolsPages';
import { findEntries } from '../src/plugins/v10-html-native/QuickFind';
import { RecordIndex, StepReader, stepLabel } from '../src/plugins/v10-html-native/Activity';
import { buildTimeline, extractLiveActivity, type TimelineRecord } from '../src/plugins/v10-html-native/RoomProjection';

function stubStorage() {
  const store = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => {
      store.set(k, v);
    },
    removeItem: (k: string) => {
      store.delete(k);
    },
    clear: () => store.clear(),
  });
  return store;
}

const workspace = {
  id: 'ws-phase2',
  name: 'Phase2 Demo',
  rootPath: 'D:/HarnessMate/demo',
  gitBranch: 'main',
  isGitRepo: true,
} as Workspace;

const harnesses: HarnessInfo[] = [
  {
    id: 'codex-default',
    kind: 'codex',
    health: 'ready',
    displayName: 'Codex',
    defaultModelId: 'gpt-6-luna',
    models: [{ id: 'gpt-6-luna', displayName: 'GPT-6 Luna' }],
  } as HarnessInfo,
  {
    id: 'claude-default',
    kind: 'claude',
    health: 'ready',
    displayName: 'Claude Code',
    defaultModelId: 'codex/gpt-6-luna',
    models: [{ id: 'codex/gpt-6-luna', displayName: 'GPT-6 Luna · ChatGPT' }],
  } as HarnessInfo,
  {
    id: 'agy-default',
    kind: 'antigravity',
    health: 'ready',
    displayName: 'Antigravity',
    defaultModelId: 'gemini-helium',
    models: [{ id: 'gemini-helium', displayName: 'Gemini Helium' }],
  } as HarnessInfo,
];

const session: Session = {
  id: 'sess-1',
  workspaceId: 'ws-phase2',
  harnessId: 'codex-default',
  harnessKind: 'codex',
  title: '优化构建流水线',
  status: 'idle',
  pendingApprovalCount: 0,
  updatedAt: Date.now(),
  createdAt: Date.now(),
} as Session;

const plugin: InstalledPluginInfo = {
  id: 'hm.plugin.v10-html-native',
  instanceId: 'hm.plugin.v10-html-native',
  name: 'V10 原生工作台',
  description: '默认桌面布局',
  version: '1.0.0',
  permissions: [],
  enabled: true,
  runtimeState: 'ACTIVE',
} as InstalledPluginInfo;

function makeApp(page: PageId, id?: string, tab?: string): DeskApp {
  const noop = () => {};
  return {
    route: { page, id, tab },
    workspace,
    workspaces: [workspace],
    sessions: [session],
    session,
    harnesses,
    plugins: [plugin],
    pinned: new Set<string>(),
    connected: true,
    tone: 'light',
    reducedMotion: false,
    go: noop,
    openSession: noop,
    openDialog: noop,
    closeDialog: noop,
    chooseWorkspace: noop,
    refresh: async () => {},
    setTone: noop,
    setDraft: noop,
    appendDraft: noop,
    confirm: async () => true,
    api: { get: vi.fn(), request: vi.fn(), invoke: vi.fn() },
    notify: noop,
  } as unknown as DeskApp;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('Phase 2 desktop features', () => {
  it('extracts and renders prompt template variables and persists custom templates', () => {
    stubStorage();
    expect(BUILTIN_PROMPT_TEMPLATES.length).toBeGreaterThanOrEqual(6);
    expect(extractTemplateVariables('检查 {{target}} 在 {{branch}} 分支的 {{target}} 变更')).toEqual([
      'target',
      'branch',
    ]);
    expect(
      renderPromptTemplate('项目 {{workspace}}：修复 {{issue}}，保留 {{untouched}}', {
        workspace: 'HarnessMate',
        issue: '竞态问题',
      }),
    ).toBe('项目 HarnessMate：修复 竞态问题，保留 {{untouched}}');

    expect(
      saveCustomPromptTemplates([
        {
          id: 'custom-1',
          title: '自定义安全巡检',
          category: 'review',
          description: '检查权限与输入校验',
          body: '请对 {{module}} 执行安全巡检。',
          updatedAt: 1700000000000,
        },
      ]),
    ).toBe(true);
    expect(loadCustomPromptTemplates()).toHaveLength(1);
    expect(listAllPromptTemplates()[0]?.id).toBe('custom-1');
  });

  it('toggles session tags and records workspace prompt history cleanly', () => {
    stubStorage();
    const dispatched: string[] = [];
    vi.stubGlobal('window', {
      dispatchEvent: (e: Event) => {
        dispatched.push(e.type);
        return true;
      },
    });

    const added = toggleSessionTag('sess-1', '代码审查');
    expect(added['sess-1']).toEqual(['代码审查']);
    expect(loadSessionTags()['sess-1']).toEqual(['代码审查']);
    expect(dispatched).toContain('hm-v10-tags-changed');

    const removed = toggleSessionTag('sess-1', '代码审查');
    expect(removed['sess-1']).toBeUndefined();

    recordPromptHistory('ws-phase2', '/help');
    expect(loadPromptHistory('ws-phase2')).toEqual([]);

    recordPromptHistory('ws-phase2', '第一条指令');
    recordPromptHistory('ws-phase2', '第二条指令');
    recordPromptHistory('ws-phase2', '第一条指令');
    expect(loadPromptHistory('ws-phase2')).toEqual(['第一条指令', '第二条指令']);
  });

  it('renders new Phase 2 tool routes and shortcut guide in ToolsPages', () => {
    stubStorage();
    const indexHtml = renderToStaticMarkup(<ToolsPages app={makeApp('tools')} />);
    expect(indexHtml).toContain('多引擎对比');
    expect(indexHtml).toContain('提示词模板库');
    expect(indexHtml).toContain('系统健康体检');

    const arenaHtml = renderToStaticMarkup(<ToolsPages app={makeApp('tool-detail', 'arena')} />);
    expect(arenaHtml).toContain('配置多引擎对比任务');
    expect(arenaHtml).toContain('Codex');
    expect(arenaHtml).toContain('Claude Code');
    expect(arenaHtml).toContain('Antigravity');

    const tplHtml = renderToStaticMarkup(<ToolsPages app={makeApp('tool-detail', 'templates')} />);
    expect(tplHtml).toContain('新建模板');
    expect(tplHtml).toContain('深度代码审查');

    const diagHtml = renderToStaticMarkup(<ToolsPages app={makeApp('tool-detail', 'diagnostics')} />);
    expect(diagHtml).toContain('系统健康体检');
    expect(diagHtml).toContain('CLI 引擎就绪矩阵');
    expect(diagHtml).toContain('复制脱敏诊断报告');

    const usageHtml = renderToStaticMarkup(<ToolsPages app={makeApp('tool-detail', 'usage')} />);
    expect(usageHtml).toContain('导出 CSV');
    expect(usageHtml).toContain('导出 JSON');
    expect(usageHtml).toContain('缓存命中率');

    const settingsHtml = renderToStaticMarkup(<ToolsPages app={makeApp('settings')} />);
    expect(settingsHtml).toContain('Ctrl / ⌘ + B');
    expect(settingsHtml).toContain('Ctrl / ⌘ + /');
    expect(settingsHtml).toContain('Alt + ↑ / ↓');
  });

  it('finds Phase 2 tools, session tags, and prompt templates in QuickFind', () => {
    stubStorage();
    vi.stubGlobal('window', { dispatchEvent: () => true });
    toggleSessionTag('sess-1', '性能优化');

    const app = makeApp('home');
    const byTag = findEntries(app, [], '性能优化');
    expect(byTag.some((e) => e.id === 'session-sess-1')).toBe(true);

    const byArena = findEntries(app, [], '多引擎');
    expect(byArena.some((e) => e.id === 'arena')).toBe(true);

    const byTemplate = findEntries(app, [], '审查');
    expect(byTemplate.some((e) => e.id.startsWith('tpl-'))).toBe(true);
  });

  it('includes user prompt turns in RecordIndex and unwraps structured shell JSON output in RoomProjection', () => {
    const rows: TimelineRecord[] = [
      { kind: 'user', id: 'u1', at: Date.now(), text: '检查 [math.mjs](file:///D:/repo/math.mjs) 边界条件' },
      { kind: 'assistant', id: 'a1', key: 'reply-1', at: Date.now(), text: '已完成检查' },
    ];
    const html = renderToStaticMarkup(<RecordIndex rows={rows} jump={() => {}} locate={() => {}} />);
    expect(html).toContain('data-kind="提问"');
    expect(html).toContain('data-kind="回复"');

    const timeline = buildTimeline(
      [
        {
          seq: 1,
          sessionId: 'sess-1',
          turnId: 't1',
          type: 'tool.call.started',
          createdAt: 1000,
          payload: { toolCallId: 'c1', toolName: 'run_command', toolKind: 'command', input: { command: 'npm test' } },
        },
        {
          seq: 2,
          sessionId: 'sess-1',
          turnId: 't1',
          type: 'tool.call.completed',
          createdAt: 1200,
          payload: {
            toolCallId: 'c1',
            status: 'completed',
            output: '{"output":"ALL_TESTS_PASSED\\n","exit_code":0}',
          },
        },
      ] as unknown as Parameters<typeof buildTimeline>[0],
      'sess-1',
    );
    const run = timeline.find((r) => r.kind === 'run');
    expect(run && run.kind === 'run' ? run.steps[0]?.output : '').toContain('ALL_TESTS_PASSED');
    expect(run && run.kind === 'run' ? run.steps[0]?.output : '').toContain('[exit_code: 0]');
    expect(run && run.kind === 'run' ? run.steps[0]?.output : '').not.toContain('{"output"');
  });

  it('compacts long approval commands to a single-line header and avoids duplicating command in StepReader', () => {
    const longCmd = '$scratch = "C:\\\\Users\\\\demo\\\\scratch";\n$html = Get-Content -Raw "D:\\\\app\\\\index.html";\nnode --check $jsPath';
    const timeline = buildTimeline(
      [
        {
          seq: 1,
          sessionId: 'sess-1',
          turnId: 't1',
          type: 'approval.requested',
          createdAt: 1000,
          payload: {
            approval: {
              id: 'ap-1',
              kind: 'command_approval',
              toolName: longCmd,
              summary: longCmd,
              status: 'approved',
            },
          },
        },
      ] as unknown as Parameters<typeof buildTimeline>[0],
      'sess-1',
    );
    const run = timeline.find((r) => r.kind === 'run');
    const step = run && run.kind === 'run' ? run.steps[0] : undefined;
    expect(step?.command).toBe(longCmd);
    const label = stepLabel(step!);
    expect(label.title).toBe('请求审批');
    expect(label.hint).not.toContain('\n');
    expect(label.hint).toContain('$scratch =');

    const readerHtml = renderToStaticMarkup(<StepReader step={step!} />);
    expect(readerHtml).toContain('>命令<');
    expect(readerHtml).not.toContain('>输入<');
  });

  it('extracts live tool commands, streaming output tails, and approved-command execution state', () => {
    const events = [
      { seq: 1, sessionId: 'sess-1', turnId: 't1', type: 'message.user', createdAt: 1000, payload: { text: '截图复核' } },
      {
        seq: 2,
        sessionId: 'sess-1',
        turnId: 't1',
        type: 'tool.call.started',
        createdAt: 2000,
        payload: { toolCallId: 'tc-1', toolName: 'run_command', toolKind: 'shell', summary: 'run_command', input: {} },
      },
      {
        seq: 3,
        sessionId: 'sess-1',
        turnId: 't1',
        type: 'tool.call.delta',
        createdAt: 3500,
        payload: {
          toolCallId: 'tc-1',
          command: 'chrome.exe --headless=new --screenshot=v2_hero.png ai-chat.html',
          outputDelta: 'Launching headless chrome...\nWriting v2_hero.png\n',
          status: 'in_progress',
        },
      },
    ] as unknown as Parameters<typeof extractLiveActivity>[0];

    const live = extractLiveActivity(events, 'sess-1');
    expect(live.phase).toBe('tool');
    expect(live.activeTools).toHaveLength(1);
    expect(live.activeTools[0]?.kindLabel).toBe('执行命令');
    expect(live.activeTools[0]?.command).toContain('chrome.exe --headless=new');
    expect(live.activeTools[0]?.outputPreview).toContain('Writing v2_hero.png');

    const tl = buildTimeline(events, 'sess-1');
    const run = tl.find((r) => r.kind === 'run');
    expect(run && run.kind === 'run' ? run.steps[0]?.command : '').toContain('chrome.exe --headless=new');

    // After approval is granted (before next tool event arrives), stay in tool execution state rather than falsely flipping to thinking
    const postApproval = extractLiveActivity(
      [
        { seq: 1, sessionId: 'sess-2', turnId: 't2', type: 'message.user', createdAt: 1000, payload: { text: '运行检查' } },
        {
          seq: 2,
          sessionId: 'sess-2',
          turnId: 't2',
          type: 'approval.requested',
          createdAt: 1500,
          payload: { approval: { id: 'ap-2', kind: 'command_approval', summary: 'node --check app.js', status: 'pending' } },
        },
        {
          seq: 3,
          sessionId: 'sess-2',
          turnId: 't2',
          type: 'approval.resolved',
          createdAt: 2500,
          payload: { approvalId: 'ap-2', decision: 'allow_once', status: 'approved' },
        },
      ] as unknown as Parameters<typeof extractLiveActivity>[0],
      'sess-2',
    );
    expect(postApproval.phase).toBe('tool');
    expect(postApproval.activeTools[0]?.command).toBe('node --check app.js');
    expect(postApproval.activeTools[0]?.synthetic).toBe(true);

    // Terminal turn events must clear stale previous-turn tools/thinking/timestamps
    const afterDone = extractLiveActivity(
      [
        ...events,
        { seq: 4, sessionId: 'sess-1', turnId: 't1', type: 'turn.completed', createdAt: 4000, payload: {} },
      ] as unknown as Parameters<typeof extractLiveActivity>[0],
      'sess-1',
    );
    expect(afterDone.activeTools).toHaveLength(0);
    expect(afterDone.startedAt).toBeUndefined();

    // Denied approval via status='denied' (without decision='deny') must NOT inject a fake running tool
    const afterDenied = extractLiveActivity(
      [
        { seq: 1, sessionId: 'sess-3', turnId: 't3', type: 'message.user', createdAt: 1000, payload: { text: 'test' } },
        { seq: 2, sessionId: 'sess-3', turnId: 't3', type: 'approval.requested', createdAt: 1500, payload: { approval: { id: 'ap-3', kind: 'command_approval', summary: 'rm -rf tmp', status: 'pending' } } },
        { seq: 3, sessionId: 'sess-3', turnId: 't3', type: 'approval.resolved', createdAt: 2000, payload: { approvalId: 'ap-3', status: 'denied' } },
      ] as unknown as Parameters<typeof extractLiveActivity>[0],
      'sess-3',
    );
    expect(afterDenied.activeTools).toHaveLength(0);

    // Early tool.call.delta before tool.call.started must backfill started metadata cleanly
    const earlyDeltaTl = buildTimeline(
      [
        { seq: 1, sessionId: 'sess-4', turnId: 't4', type: 'tool.call.delta', createdAt: 1000, payload: { toolCallId: 'tc-early', outputDelta: 'line 1\n' } },
        { seq: 2, sessionId: 'sess-4', turnId: 't4', type: 'tool.call.started', createdAt: 1100, payload: { toolCallId: 'tc-early', toolName: 'run_command', toolKind: 'shell', summary: 'npm test', input: { command: 'npm test' } } },
      ] as unknown as Parameters<typeof buildTimeline>[0],
      'sess-4',
    );
    const earlyRun = earlyDeltaTl.find((r) => r.kind === 'run');
    expect(earlyRun && earlyRun.kind === 'run' ? earlyRun.steps[0]?.command : '').toBe('npm test');
    expect(earlyRun && earlyRun.kind === 'run' ? earlyRun.steps[0]?.output : '').toContain('line 1');
  });
});

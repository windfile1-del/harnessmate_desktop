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
import { RecordIndex } from '../src/plugins/v10-html-native/Activity';
import { buildTimeline, type TimelineRecord } from '../src/plugins/v10-html-native/RoomProjection';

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
});

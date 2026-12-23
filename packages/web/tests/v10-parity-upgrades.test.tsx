import fs from 'node:fs';
import path from 'node:path';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { CanonicalEvent, HarnessInfo, SessionTriageState, TurnBlockRecord } from '@harnessmate/protocol';
import {
  readSessionHistoryCache,
  writeSessionHistoryCache,
  type CachedSessionHistory,
} from '../src/plugins/v10-html-native/use-desk-app';
import { Answer } from '../src/plugins/v10-html-native/Answer';
import {
  V10_HTML_RENDER_MAX_BYTES,
  V10_HTML_RENDER_STRICT_CSP,
  V10HtmlRenderCard,
  V10OrchestratorCohortCard,
  buildV10SandboxedHtmlSrcDoc,
  isRichTurnBlock,
} from '../src/plugins/v10-html-native/ChatBlocks';
import { BranchPage, ParallelPages } from '../src/plugins/v10-html-native/ParallelPages';
import type { SubagentRunRecord } from '@harnessmate/protocol';
import { WorkPage, classifyInboxItem } from '../src/plugins/v10-html-native/WorkPages';
import type { DeskApp } from '../src/plugins/v10-html-native/desk-types';

function makeApp(overrides: Partial<DeskApp> = {}): DeskApp {
  return {
    route: { page: 'home' },
    dialog: null,
    session: null,
    workspace: null,
    workspaces: [],
    sessions: [],
    harnesses: [],
    plugins: [],
    events: [],
    eventsLoading: false,
    eventsMore: false,
    connected: true,
    tone: 'light',
    reducedMotion: false,
    pinned: new Set<string>(),
    api: {
      get: async () => ({}),
      request: async () => ({}),
      invoke: async () => [],
    },
    go: () => {},
    openSession: () => {},
    notify: () => {},
    confirm: async () => true,
    refresh: async () => {},
    openDialog: () => {},
    closeDialog: () => {},
    draft: '',
    setDraft: () => {},
    appendDraft: () => {},
    draftAttachments: [],
    attachFiles: async () => {},
    detachFile: () => {},
    sendDraft: async () => '',
    interrupt: async () => {},
    loadMoreEvents: async () => {},
    togglePin: async () => {},
    ...overrides,
  } as unknown as DeskApp;
}

describe('V10 parity upgrades', () => {
  it('displays raw engine instance IDs in Parallel Workbench engine picker', () => {
    const harnesses = [
      { id: 'codex-work', kind: 'codex', displayName: 'Codex Work', health: 'ready' },
      { id: 'claude', kind: 'claude', displayName: 'Claude Code', health: 'ready' },
    ] as unknown as HarnessInfo[];
    const html = renderToStaticMarkup(
      <ParallelPages app={makeApp({ route: { page: 'batch-new' }, harnesses })} />,
    );
    expect(html).toContain('Codex Work');
    expect(html).toContain('<code>codex-work</code>');
    expect(html).toContain('<code>claude</code>');
  });

  it('builds strictly isolated HTML preview cards without allow-same-origin and enforces 512KB cap', () => {
    const srcDoc = buildV10SandboxedHtmlSrcDoc({
      html: '<main><h1>Preview</h1></main>',
      theme: 'dark',
      renderId: 'r1',
    });
    expect(srcDoc).toContain('Content-Security-Policy');
    expect(srcDoc).toContain("connect-src 'none'");
    expect(V10_HTML_RENDER_STRICT_CSP).toContain("default-src 'none'");

    const item: TurnBlockRecord = {
      itemId: 'html:r1',
      schemaVersion: 2,
      sessionId: 's1',
      turnId: 't1',
      seq: 3,
      instanceId: 'agy',
      driverId: 'agy',
      blockType: 'html_render',
      status: 'completed',
      title: '交互图表',
      textBody: '<svg></svg>',
      payload: { renderId: 'r1', title: '交互图表', html: '<svg></svg>', byteLength: 11 },
      outputOmitted: false,
      omittedBytes: 0,
      createdAt: 1,
      updatedAt: 1,
    };
    const html = renderToStaticMarkup(<V10HtmlRenderCard item={item} theme="light" />);
    expect(html).toContain('data-block-type="html_render"');
    expect(html).toContain('sandbox="allow-scripts"');
    expect(html).not.toContain('allow-same-origin');
    expect(html).toContain('交互图表');

    const oversizedItem: TurnBlockRecord = {
      ...item,
      itemId: 'html:big',
      payload: { renderId: 'big', title: '超大预览', html: 'x'.repeat(20), byteLength: V10_HTML_RENDER_MAX_BYTES + 1 },
    };
    const oversizedHtml = renderToStaticMarkup(<V10HtmlRenderCard item={oversizedItem} theme="light" />);
    expect(oversizedHtml).toContain('超过 512 KB 安全上限');
    expect(oversizedHtml).not.toContain('<iframe');
  });

  it('renders orchestrator cohort summary cards with instance IDs and session links', () => {
    const item: TurnBlockRecord = {
      itemId: 'orchestrator:cohort:c1',
      schemaVersion: 2,
      sessionId: 'parent-1',
      turnId: null,
      seq: 5,
      instanceId: 'agy',
      driverId: 'agy',
      blockType: 'ext:orchestrator.cohort',
      status: 'completed',
      title: '并行协作批次 · 1/1 完成',
      textBody: '',
      payload: {
        cohortId: 'cohort_abc',
        parentSessionId: 'parent-1',
        total: 1,
        completedCount: 1,
        subagents: [
          {
            subagentId: 'sub_1',
            childSessionId: 'child_1',
            targetInstanceId: 'codex',
            roleTitle: '只读审计',
            isolation: 'read_only',
            status: 'completed',
            summary: '未发现阻塞问题',
          },
        ],
      },
      outputOmitted: false,
      omittedBytes: 0,
      createdAt: 1,
      updatedAt: 1,
    };
    expect(isRichTurnBlock(item)).toBe(true);
    const html = renderToStaticMarkup(<V10OrchestratorCohortCard item={item} app={makeApp()} />);
    expect(html).toContain('cohort_abc');
    expect(html).toContain('<code>codex</code>');
    expect(html).toContain('只读审计');
    expect(html).toContain('打开子会话');
    expect(html).toContain('打开并行工作台');
  });

  it('keeps remote markdown images inert by default while allowing safe base64 inline images', () => {
    const remoteHtml = renderToStaticMarkup(<Answer text="![远程图](https://example.com/a.png)" />);
    expect(remoteHtml).toContain('[图片 · 远程图]');
    expect(remoteHtml).toContain('点击加载');
    expect(remoteHtml).not.toContain('<img');

    const inlineHtml = renderToStaticMarkup(
      <Answer text="![内联图](data:image/png;base64,iVBORw0KGgo=)" />,
    );
    expect(inlineHtml).toContain('<img');
    expect(inlineHtml).toContain('v10-inline-img');

    const svgDataHtml = renderToStaticMarkup(
      <Answer text="![恶意SVG](data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=)" />,
    );
    expect(svgDataHtml).not.toContain('<img');
    expect(svgDataHtml).toContain('[图片 · 恶意SVG]');
  });

  it('classifies inbox triage priority and exposes pending/deferred filter tabs in V10 Inbox', () => {
    const baseMeta = {
      pinned: false,
      settled: false,
      forceUnread: false,
      lastViewedTurnSeq: 5,
      snoozedUntilMs: null,
      updatedAt: 100,
    };
    const makeTriage = (patch: Partial<SessionTriageState>, metaPatch: Partial<SessionTriageState['meta']> = {}): SessionTriageState => ({
      sessionId: 's1',
      status: 'idle',
      pendingApprovalCount: 0,
      hasRunningSubagents: false,
      sessionSeq: 5,
      latestTurnSeq: 5,
      meta: { ...baseMeta, ...metaPatch },
      ...patch,
    });

    expect(classifyInboxItem(makeTriage({ pendingApprovalCount: 1 }))).toBe('needs_attention');
    expect(classifyInboxItem(makeTriage({ latestTurnSeq: 6 }))).toBe('unread');
    expect(classifyInboxItem(makeTriage({ status: 'running' }))).toBe('running');
    expect(classifyInboxItem(makeTriage({}, { snoozedUntilMs: Date.now() + 60_000 }))).toBe('snoozed');
    expect(classifyInboxItem(makeTriage({}, { settled: true }))).toBe('settled');
    expect(classifyInboxItem(makeTriage({}, { pinned: true }))).toBe('pinned');

    const inboxHtml = renderToStaticMarkup(<WorkPage app={makeApp({ route: { page: 'inbox' } })} />);
    expect(inboxHtml).toContain('待处理');
    expect(inboxHtml).toContain('未读');
    expect(inboxHtml).toContain('已延后/已处理');
  });

  it('pins Blue V10 as the default application.view.v1 layout in harnessmate-core.json', () => {
    const coreJsonPath = path.resolve(
      process.cwd(),
      '../daemon/src/plugin-host/composition/harnessmate-core.json',
    );
    const core = JSON.parse(fs.readFileSync(coreJsonPath, 'utf8')) as {
      bindings?: Record<string, string>;
    };
    expect(core.bindings?.['application.view.v1']).toBe('hm.plugin.v10-html-native');
  });

  it('renders model pickers populated from harness.models on Parallel Workbench batch-new', () => {
    const harnesses = [
      {
        id: 'codex',
        kind: 'codex',
        displayName: 'Codex CLI',
        health: 'ready',
        defaultModelId: 'gpt-6.3-astra',
        models: [
          { id: 'gpt-6.3-astra', displayName: 'GPT-6.3-Astra', group: 'OpenAI Codex' },
          { id: 'gpt/gpt-6.2-sol', displayName: 'GPT-6.2 Sol · 福利站GPT', group: 'gpt' },
        ],
      },
    ] as unknown as HarnessInfo[];
    const html = renderToStaticMarkup(
      <ParallelPages app={makeApp({ route: { page: 'batch-new' }, harnesses })} />,
    );
    expect(html).toContain('模型 A（可选）');
    expect(html).toContain('模型 B（可选）');
    expect(html).toContain('引擎默认 (gpt-6.3-astra)');
  });

  it('caches session events with LRU eviction and tail trimming for instant return', () => {
    const cache = new Map<string, CachedSessionHistory>();
    const makeEvents = (id: string, count: number): CanonicalEvent[] =>
      Array.from({ length: count }, (_, idx) => ({
        sessionId: id,
        seq: idx + 1,
        turnId: 't1',
        type: 'message.user',
        payload: { text: `m${idx}` },
        createdAt: idx + 1,
      }));

    writeSessionHistoryCache(cache, { id: 's1', all: makeEvents('s1', 5), shown: 1000, cursor: 5 }, 2, 3);
    expect(readSessionHistoryCache(cache, 's1')?.all.map((e) => e.seq)).toEqual([3, 4, 5]);
    expect(readSessionHistoryCache(cache, 's1')?.cursor).toBe(5);

    writeSessionHistoryCache(cache, { id: 's2', all: makeEvents('s2', 2), shown: 1000, cursor: 2 }, 2, 3);
    // Touch s1 so s2 becomes oldest
    expect(readSessionHistoryCache(cache, 's1')?.id).toBe('s1');
    writeSessionHistoryCache(cache, { id: 's3', all: makeEvents('s3', 2), shown: 1000, cursor: 2 }, 2, 3);
    expect(cache.has('s2')).toBe(false);
    expect(cache.has('s1')).toBe(true);
    expect(cache.has('s3')).toBe(true);
  });
});

it('shows shared workspace review without any branch merge controls', () => {
  const branch = { subagentId: 'sub-shared', childSessionId: 'child-shared', status: 'completed', targetInstanceId: 'agy', roleTitle: 'Shared editor', isolation: 'shared_write', effectiveApprovalPolicy: 'manual', summary: 'Shared result' } as SubagentRunRecord;
  const view = (item: SubagentRunRecord) => renderToStaticMarkup(<BranchPage app={makeApp()} branch={item} finished back={()=>{}} refreshed={()=>{}}/>);
  const shared = view(branch);
  expect(shared).toContain('共享工作区写入');
  expect(shared).toContain('无需分支合回');
  expect(shared).not.toContain('预检合并冲突');
  expect(shared).not.toContain('合回这一条分支');
  const isolated = view({ ...branch, isolation: 'worktree_write', branchName: 'hm/fixture' });
  expect(isolated).toContain('预检合并冲突');
  expect(isolated).toContain('合回这一条分支');
});

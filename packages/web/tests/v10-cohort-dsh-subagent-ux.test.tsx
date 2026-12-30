import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { CanonicalEvent, HarnessInfo, Session, TurnBlockRecord, Workspace } from '@harnessmate/protocol';
import {
  V10NativeSubagentCard,
  V10OrchestratorCohortCard,
  V10RichTurnBlocks,
  buildCohortContinuationPrompt,
  cohortVisibilityKey,
  isCohortDefaultCollapsed,
  isRichTurnBlock,
} from '../src/plugins/v10-html-native/ChatBlocks';
import { buildTimeline, interleaveTimelineWithRichBlocks } from '../src/plugins/v10-html-native/RoomProjection';
import { AgyNativeSubagentsCard } from '../src/plugins/v10-html-native/RoomInspector';
import { getCliEngineProfile } from '../src/plugins/v10-html-native/engine-profiles';
import { EngineConfigSurface } from '../src/plugins/v10-html-native/ToolsPages';
import {
  V10_IN_APP_ATTENTION_EVENT,
  dispatchAttentionNotice,
  formatAttentionNotice,
  resetAttentionNotifierDedupeForTest,
} from '../src/plugins/v10-html-native/attention-notifier';
import { defaultV10Preferences } from '../src/plugins/v10-html-native/tools-preferences';
import type { DeskApp } from '../src/plugins/v10-html-native/desk-types';

function makeSession(overrides: Partial<Session> = {}): Session {
  return {
    id: 'parent-1',
    workspaceId: 'w1',
    title: 'Main Session',
    harnessId: 'agy-personal',
    harnessKind: 'agy',
    nativeSessionId: 'native-1',
    parentSessionId: null,
    forkMode: null,
    cwd: 'D:\\Project',
    worktreeBranch: null,
    status: 'idle',
    model: null,
    reasoningEffort: null,
    permissionMode: 'auto',
    lastSeq: 10,
    pendingApprovalCount: 0,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  } as Session;
}

function makeApp(session: Session = makeSession()): DeskApp {
  const workspace: Workspace = {
    id: 'w1',
    name: 'Project',
    rootPath: 'D:\\Project',
    isGitRepo: false,
    gitBranch: null,
    createdAt: 1,
  };
  return {
    api: {
      get: async () => ({ subagents: [] }) as never,
      request: async () => ({}) as never,
      invoke: async () => ({}) as never,
    },
    route: { page: 'work', id: session.id },
    dialog: null,
    session,
    workspace,
    workspaces: [workspace],
    sessions: [session],
    harnesses: [],
    plugins: [],
    events: [],
    eventsLoading: false,
    eventsMore: false,
    connected: true,
    tone: 'light',
    reducedMotion: true,
    pinned: new Set(),
    draft: '',
    draftAttachments: [],
    verifiedContext: null,
    go: () => {},
    setTone: () => {},
    setReducedMotion: () => {},
    openDialog: () => {},
    closeDialog: () => {},
    chooseWorkspace: () => {},
    openSession: () => {},
    refresh: async () => {},
    loadMoreEvents: async () => {},
    notify: () => {},
    confirm: async () => true,
    setDraft: () => {},
    appendDraft: () => {},
    attachFiles: async () => {},
    attachReference: async () => {},
    detachFile: () => {},
    sendDraft: async () => {},
    sendText: async () => true,
    interrupt: async () => {},
    togglePin: async () => {},
  };
}

function makeCohortItem(overrides: Partial<TurnBlockRecord> = {}): TurnBlockRecord {
  return {
    itemId: 'orchestrator:cohort:cohort_1',
    schemaVersion: 2,
    sessionId: 'parent-1',
    turnId: 't1',
    seq: 5,
    instanceId: 'agy-personal',
    driverId: 'agy',
    blockType: 'ext:orchestrator.cohort',
    status: 'completed',
    title: '并行协作批次 · 2/2 完成',
    textBody: '### 并行协作批次汇总 (cohort_1)\nResult body',
    payload: {
      cohortId: 'cohort_1',
      parentSessionId: 'parent-1',
      total: 2,
      completedCount: 2,
      failedCount: 0,
      runningCount: 0,
      subagents: [
        {
          subagentId: 'sub_1',
          childSessionId: 'child_1',
          targetInstanceId: 'codex',
          roleTitle: '后端审查',
          isolation: 'read_only',
          status: 'completed',
          summary: '检查通过',
        },
      ],
    },
    outputOmitted: false,
    omittedBytes: 0,
    createdAt: 100,
    updatedAt: 200,
    ...overrides,
  };
}

describe('V10 cohort card collapse, hide/restore, wakeup notice, and chronological placement', () => {
  it('defaults completed cohorts to collapsed and running/failed cohorts to expanded', () => {
    const completed = makeCohortItem({ status: 'completed' });
    const running = makeCohortItem({
      status: 'running',
      payload: {
        cohortId: 'cohort_run',
        parentSessionId: 'parent-1',
        total: 2,
        completedCount: 1,
        runningCount: 1,
        subagents: [{ subagentId: 's1', childSessionId: 'c1', targetInstanceId: 'codex', roleTitle: 'R1', status: 'running' }],
      },
    });
    const failed = makeCohortItem({
      status: 'failed',
      payload: {
        cohortId: 'cohort_fail',
        parentSessionId: 'parent-1',
        total: 1,
        completedCount: 0,
        failedCount: 1,
        subagents: [{ subagentId: 's2', childSessionId: 'c2', targetInstanceId: 'codex', roleTitle: 'R2', status: 'failed', error: 'boom' }],
      },
    });

    expect(isCohortDefaultCollapsed(completed)).toBe(true);
    expect(isCohortDefaultCollapsed(running)).toBe(false);
    expect(isCohortDefaultCollapsed(failed)).toBe(false);

    const completedHtml = renderToStaticMarkup(
      <V10OrchestratorCohortCard item={completed} app={makeApp()} onHide={() => {}} />,
    );
    expect(completedHtml).toContain('data-collapsed="true"');
    expect(completedHtml).toContain('aria-expanded="false"');
    expect(completedHtml).toContain('>展开<');
    expect(completedHtml).toContain('data-act="cohort-hide"');

    const runningHtml = renderToStaticMarkup(
      <V10OrchestratorCohortCard item={running} app={makeApp()} onHide={() => {}} />,
    );
    expect(runningHtml).toContain('data-collapsed="false"');
    expect(runningHtml).toContain('aria-expanded="true"');
    expect(runningHtml).toContain('>收起<');
  });

  it('hides cohort cards non-destructively and renders restore bar when hidden', () => {
    const item = makeCohortItem();
    const hidden = new Set([cohortVisibilityKey('parent-1', 'cohort_1')]);
    const html = renderToStaticMarkup(
      <V10RichTurnBlocks items={[item]} app={makeApp()} hiddenCohorts={hidden} />,
    );
    expect(html).not.toContain('data-cohort-id="cohort_1"');
    expect(html).toContain('已隐藏 1 张协作卡片');
    expect(html).toContain('恢复显示');
  });

  it('shows compliant consumer AGY wakeup skipped notice and one-click continuation button', () => {
    const item = makeCohortItem({
      payload: {
        ...(makeCohortItem().payload as Record<string, unknown>),
        wakeupSkippedReason: 'consumer_agy_policy',
        wakeupSkippedAt: 1700000000000,
      },
    });
    const html = renderToStaticMarkup(<V10OrchestratorCohortCard item={item} app={makeApp()} />);
    expect(html).toContain('data-wakeup-skipped-reason="consumer_agy_policy"');
    expect(html).toContain('主会话为个人 OAuth AGY，按合规护栏未自动注入唤醒轮次');
    expect(html).toContain('将结果发回主会话继续');
    expect(html).toContain('data-act="cohort-continue"');

    const prompt = buildCohortContinuationPrompt(item);
    expect(prompt).toContain('cohort_1');
    expect(prompt).toContain('Result body');
  });

  it('interleaves rich turn blocks chronologically between timeline turns', () => {
    const events: CanonicalEvent[] = [
      { sessionId: 'parent-1', seq: 1, turnId: 't1', type: 'message.user', payload: { text: 'Turn 1' }, createdAt: 10 },
      { sessionId: 'parent-1', seq: 2, turnId: 't1', type: 'message.assistant.completed', payload: { text: 'Answer 1' }, createdAt: 20 },
      { sessionId: 'parent-1', seq: 6, turnId: 't2', type: 'message.user', payload: { text: 'Turn 2' }, createdAt: 60 },
      { sessionId: 'parent-1', seq: 7, turnId: 't2', type: 'message.assistant.completed', payload: { text: 'Answer 2' }, createdAt: 70 },
    ];
    const rows = buildTimeline(events, 'parent-1');
    const midCohort = makeCohortItem({ itemId: 'c-mid', seq: 4 });
    const endHtml = makeCohortItem({ itemId: 'c-end', blockType: 'html_render', seq: 20 });
    const unmapped = makeCohortItem({ itemId: 'c-zero', seq: 0 });
    const entries = interleaveTimelineWithRichBlocks(rows, [endHtml, unmapped, midCohort]);

    const order = entries.map((e) => (e.kind === 'row' ? `${e.row.kind}:${e.row.seq}` : `rich:${e.item.itemId}`));
    expect(order).toEqual([
      'user:1',
      'assistant:2',
      'rich:c-mid',
      'user:6',
      'assistant:7',
      'rich:c-end',
      'rich:c-zero',
    ]);
  });
});

describe('V10 native Codex & AGY subagent cards and inspector', () => {
  it('renders ext:agy.subagent_batch and ext:codex.subagent distinctly from orchestrator cohorts', () => {
    const agyItem: TurnBlockRecord = {
      itemId: 'agy_subagent_1',
      schemaVersion: 2,
      sessionId: 'parent-1',
      turnId: 't1',
      seq: 3,
      instanceId: 'agy',
      driverId: 'agy',
      blockType: 'ext:agy.subagent_batch',
      status: 'running',
      title: '子 Agent · Codebase Researcher',
      textBody: 'research: Codebase Researcher',
      payload: { toolCallId: 'tc1', role: 'Codebase Researcher', typeName: 'research' },
      outputOmitted: false,
      omittedBytes: 0,
      createdAt: 1,
      updatedAt: 1,
    };
    const codexItem: TurnBlockRecord = {
      itemId: 'codex_subagent_1',
      schemaVersion: 2,
      sessionId: 'parent-1',
      turnId: 't1',
      seq: 4,
      instanceId: 'codex',
      driverId: 'codex',
      blockType: 'ext:codex.subagent',
      status: 'completed',
      title: '创建子 Agent · Fix tests',
      textBody: '[thread_child_1 · completed] All green',
      payload: {
        tool: 'spawnAgent',
        actionLabel: '创建子 Agent',
        role: 'Fix tests',
        receiverThreadIds: ['thread_child_1'],
        model: 'gpt-5.3-codex',
        summary: '[thread_child_1 · completed] All green',
      },
      outputOmitted: false,
      omittedBytes: 0,
      createdAt: 2,
      updatedAt: 2,
    };

    expect(isRichTurnBlock(agyItem)).toBe(true);
    expect(isRichTurnBlock(codexItem)).toBe(true);

    const agyHtml = renderToStaticMarkup(<V10NativeSubagentCard item={agyItem} />);
    expect(agyHtml).toContain('AGY 原生');
    expect(agyHtml).toContain('Codebase Researcher');
    expect(agyHtml).toContain('运行中');
    expect(agyHtml).not.toContain('打开并行工作台');

    const codexHtml = renderToStaticMarkup(<V10NativeSubagentCard item={codexItem} />);
    expect(codexHtml).toContain('Codex 原生');
    expect(codexHtml).toContain('创建子 Agent');
    expect(codexHtml).toContain('thread_child_1');
    expect(codexHtml).toContain('All green');
    expect(codexHtml).not.toContain('打开并行工作台');
  });

  it('renders read-only CLI native subagent section in AGY inspector', () => {
    const html = renderToStaticMarkup(
      <AgyNativeSubagentsCard app={makeApp()} sessionId="parent-1" />,
    );
    expect(html).toContain('原生子 Agent');
    expect(html).toContain('CLI 原生');
    expect(html).toContain('data-act="agy-native-subagents-toggle"');
  });
});

describe('V10 DeepSeek Harness config fields & safe password rendering', () => {
  it('exposes apiBaseUrl and password authToken with clarified dsh web / DSH_HOME login guidance', () => {
    const profile = getCliEngineProfile({ kind: 'deepseekharness', id: 'deepseekharness' });
    expect(profile).toBeDefined();
    expect(profile!.loginHint).toContain('dsh --profile acp');
    expect(profile!.loginHint).toContain('dsh web');
    expect(profile!.loginHint).toContain('DSH_HOME');
    expect(profile!.loginHint).toContain('~/.dsh');

    const apiField = profile!.configFields.find((f) => f.key === 'apiBaseUrl');
    const keyField = profile!.configFields.find((f) => f.key === 'authToken');
    expect(apiField?.kind).toBe('text');
    expect(apiField?.label).toContain('DEEPSEEK_BASE_URL');
    expect(keyField?.kind).toBe('password');
    expect(keyField?.label).toContain('DEEPSEEK_API_KEY');

    const harness: HarnessInfo = {
      id: 'deepseekharness',
      kind: 'deepseekharness',
      driverId: 'deepseekharness',
      providerInstanceId: 'harness-deepseekharness',
      displayName: 'DeepSeek Harness',
      health: 'unauthenticated',
      models: [],
      capabilities: { streaming: true, interactiveApproval: true, sessionResume: true, imageInput: false, subagents: false },
    };
    const html = renderToStaticMarkup(
      <EngineConfigSurface
        app={makeApp()}
        harness={harness}
        fields={profile!.configFields}
        configHint={profile!.configHint}
        onSaved={async () => {}}
      />,
    );
    expect(html).toContain('type="password"');
    expect(html).toMatch(/autocomplete="new-password"/i);
    expect(html).toContain('DEEPSEEK_BASE_URL');
    expect(html).toContain('DEEPSEEK_API_KEY');
  });
});

describe('V10 attention notifier wakeup handling & deduplication', () => {
  it('ignores generic session_updated, formats actionable wakeup_skipped, and deduplicates immediate chime after cohort_finished', () => {
    resetAttentionNotifierDedupeForTest();
    expect(
      formatAttentionNotice({
        kind: 'session_updated',
        sessionId: 'parent-1',
        sessionTitle: 'Main',
        harnessId: 'agy',
        summary: 'Title updated',
        timestamp: 1000,
      }),
    ).toBeNull();

    const cohortNotice = formatAttentionNotice({
      kind: 'cohort_finished',
      sessionId: 'parent-1',
      sessionTitle: 'Main',
      harnessId: 'agy',
      summary: '并行协作批次 cohort_1 完成（1/1 成功）',
      timestamp: 1000,
    });
    const skippedNotice = formatAttentionNotice({
      kind: 'session_updated',
      sessionId: 'parent-1',
      sessionTitle: 'Main',
      harnessId: 'agy',
      summary: '子任务批次（cohort_1）已结束；因主会话为个人 OAuth AGY，已按合规护栏跳过自动唤醒，请在主会话手动查看结果。',
      timestamp: 1020,
    });

    expect(cohortNotice?.eventKind).toBe('cohort_finished');
    expect(skippedNotice?.eventKind).toBe('wakeup_skipped');
    expect(skippedNotice?.title).toContain('需手动继续');

    const osNotify = vi.fn();
    const dispatchedBannerEvents: CustomEvent[] = [];
    const origWindow = (globalThis as Record<string, unknown>).window;
    const origDocument = (globalThis as Record<string, unknown>).document;
    (globalThis as Record<string, unknown>).window = {
      harnessMateBridge: { notify: osNotify },
      dispatchEvent: (ev: CustomEvent) => {
        if (ev.type === V10_IN_APP_ATTENTION_EVENT) dispatchedBannerEvents.push(ev);
        return true;
      },
    };
    (globalThis as Record<string, unknown>).document = { hidden: true, hasFocus: () => false };
    try {
      const prefs = { ...defaultV10Preferences, desktopNotifications: true, notificationSound: false, notifyOnlyWhenUnfocused: true };
      dispatchAttentionNotice(cohortNotice!, prefs, { now: 10_000 });
      // Immediate follow-up wakeup_skipped within 5s must update in-app banner without firing a second OS notification.
      dispatchAttentionNotice(skippedNotice!, prefs, { now: 10_500 });
      expect(osNotify).toHaveBeenCalledTimes(1);
      expect(dispatchedBannerEvents).toHaveLength(2);

      // Even when window IS focused (notifyOnlyWhenUnfocused=true suppresses OS toast), in-app banner still fires!
      (globalThis as Record<string, unknown>).document = { hidden: false, hasFocus: () => true };
      const laterCohort = formatAttentionNotice({
        kind: 'cohort_finished',
        sessionId: 'parent-2',
        sessionTitle: 'Focused',
        harnessId: 'agy',
        summary: '并行协作批次 cohort_2 完成（1/1 成功）',
        timestamp: 20_000,
      });
      dispatchAttentionNotice(laterCohort!, prefs, { now: 20_000 });
      expect(osNotify).toHaveBeenCalledTimes(1);
      expect(dispatchedBannerEvents).toHaveLength(3);
    } finally {
      if (origWindow === undefined) delete (globalThis as Record<string, unknown>).window;
      else (globalThis as Record<string, unknown>).window = origWindow;
      if (origDocument === undefined) delete (globalThis as Record<string, unknown>).document;
      else (globalThis as Record<string, unknown>).document = origDocument;
    }
  });
});

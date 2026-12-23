import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { CanonicalEvent, HarnessInfo, Session, Workspace } from '@harnessmate/protocol';
import { AgySettingsSlot } from '../src/components/agy/AgySettingsSlot';
import { Room } from '../src/plugins/v10-html-native/Room';
import { extractLiveActivity } from '../src/plugins/v10-html-native/RoomProjection';
import type { DeskApp } from '../src/plugins/v10-html-native/desk-types';

const workspace: Workspace = {
  id: 'ws_1',
  name: 'Test WS',
  rootPath: 'D:/HarnessMate/hm-test-workspace',
  isGitRepo: false,
  createdAt: 1,
  lastOpenedAt: 1,
};

const session: Session = {
  id: 'sess_1',
  workspaceId: 'ws_1',
  title: 'Long script test',
  harnessKind: 'agy',
  harnessId: 'agy',
  nativeSessionId: 'nat_1',
  model: null,
  actualModel: null,
  reasoningEffort: null,
  permissionMode: 'manual',
  status: 'running',
  pendingApprovalCount: 0,
  lastSeq: 4,
  createdAt: 1000,
  updatedAt: 2000,
};

const harness: HarnessInfo = {
  id: 'agy',
  driverId: 'agy',
  kind: 'agy',
  displayName: 'Antigravity CLI',
  description: 'AGY',
  protocolLabel: 'ACP',
  binaryPath: 'agy',
  version: '1.0',
  health: 'ready',
  models: [],
  capabilities: {
    streaming: true,
    interactiveApproval: true,
    reasoningEfforts: [],
    permissionModes: ['manual'],
    sessionResume: true,
    sessionFork: false,
    imageInput: true,
    subagents: true,
  },
};

function makeDeskApp(overrides: Partial<DeskApp> = {}): DeskApp {
  return {
    api: {
      get: vi.fn(async () => ({ items: [] })),
      request: vi.fn(async () => ({})),
      invoke: vi.fn(async () => ({ steps: [] })),
    },
    route: { page: 'work', id: 'sess_1' },
    dialog: null,
    session,
    workspace,
    workspaces: [workspace],
    sessions: [session],
    harnesses: [harness],
    plugins: [],
    slashCommands: [],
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
    go: vi.fn(),
    chooseWorkspace: vi.fn(),
    openSession: vi.fn(),
    refresh: vi.fn(async () => {}),
    loadMoreEvents: vi.fn(async () => {}),
    notify: vi.fn(),
    confirm: vi.fn(async () => true),
    setTone: vi.fn(),
    setReducedMotion: vi.fn(),
    openDialog: vi.fn(),
    closeDialog: vi.fn(),
    importContribution: vi.fn(),
    setDraft: vi.fn(),
    appendDraft: vi.fn(),
    attachFiles: vi.fn(async () => {}),
    attachReference: vi.fn(async () => {}),
    detachFile: vi.fn(),
    sendDraft: vi.fn(async () => undefined),
    interrupt: vi.fn(async () => {}),
    togglePin: vi.fn(async () => {}),
    ...overrides,
  };
}

describe('v10 history loading, running task tray, and AGY settings isolation fixes', () => {
  it('shows calm blank loading placeholder instead of empty suggestions while cold-loading', () => {
    const html = renderToStaticMarkup(
      <Room
        app={makeDeskApp({
          session: { ...session, status: 'idle' },
          events: [],
          eventsLoading: true,
        })}
      />,
    );
    expect(html).toContain('data-testid="v10-history-loading"');
    expect(html).toContain('正在加载最新会话记录');
    expect(html).not.toContain('接下来要做什么？');
  });

  it('extracts active turn_block.ext tasks, closes on completed, and renders running task tray', () => {
    const now = Date.now();
    const events: CanonicalEvent[] = [
      {
        sessionId: 'sess_1',
        seq: 1,
        type: 'message.user',
        turnId: 't1',
        createdAt: now - 90_000,
        payload: { text: 'run long script' },
      },
      {
        sessionId: 'sess_1',
        seq: 2,
        type: 'tool.call.started',
        turnId: 't1',
        createdAt: now - 85_000,
        payload: { toolCallId: 'cmd1', toolKind: 'shell', toolName: 'run_command', command: 'python train.py', summary: 'Run train.py' },
      },
      {
        sessionId: 'sess_1',
        seq: 3,
        type: 'tool.call.delta',
        turnId: 't1',
        createdAt: now - 2_000,
        payload: { toolCallId: 'cmd1', outputDelta: 'epoch 3/10 complete\n' },
      },
      {
        sessionId: 'sess_1',
        seq: 4,
        type: 'turn_block.ext' as CanonicalEvent['type'],
        turnId: 't1',
        createdAt: now - 1_000,
        payload: { itemId: 'bg1', title: 'Background sync', status: 'running', fallbackSummary: 'syncing 42%' },
      },
    ];

    const activity = extractLiveActivity(events, 'sess_1');
    expect(activity.activeTools.length).toBe(2);

    const closed = extractLiveActivity(
      [
        ...events,
        {
          sessionId: 'sess_1',
          seq: 5,
          type: 'turn_block.ext' as CanonicalEvent['type'],
          turnId: 't1',
          createdAt: now,
          payload: { itemId: 'bg1', title: 'Background sync', status: 'completed' },
        },
      ],
      'sess_1',
    );
    expect(closed.activeTools.length).toBe(1);

    const html = renderToStaticMarkup(<Room app={makeDeskApp({ events })} />);
    expect(html).toContain('data-testid="v10-running-tasks-tray"');
    expect(html).toContain('运行中任务 (2)');
    expect(html).toContain('输出活跃');
    expect(html).toContain('python train.py');
    expect(html).toContain('epoch 3/10 complete');
  });

  it('lists saved isolated AGY accounts on the primary agy settings card', () => {
    const html = renderToStaticMarkup(
      <AgySettingsSlot
        harness={harness}
        onRefresh={vi.fn()}
        initialEntries={[
          {
            profile: {
              instanceId: 'agy',
              displayName: 'Antigravity CLI',
              isolationMode: 'official_default',
              authMethod: 'oauth-personal',
              appDataDirName: 'antigravity',
              defaults: { linkGlobalSkills: true, syncGlobalRules: true, additionalDirectories: [] },
              enabled: true,
            },
            authState: { instanceId: 'agy', phase: 'idle', flowId: null, authorizationUrl: null, expiresAt: null, message: null },
          },
          {
            profile: {
              instanceId: 'jio-pro',
              displayName: 'jio-pro',
              isolationMode: 'profile_isolated',
              authMethod: 'oauth-personal',
              appDataDirName: 'antigravity-cli',
              defaults: { linkGlobalSkills: true, syncGlobalRules: true, additionalDirectories: [] },
              enabled: true,
            },
            authState: { instanceId: 'jio-pro', phase: 'authenticated', flowId: null, authorizationUrl: null, expiresAt: null, message: null },
          },
          {
            profile: {
              instanceId: 'jio-pro-2',
              displayName: 'jio-pro-2',
              isolationMode: 'profile_isolated',
              authMethod: 'oauth-personal',
              appDataDirName: 'antigravity-cli',
              defaults: { linkGlobalSkills: true, syncGlobalRules: true, additionalDirectories: [] },
              enabled: true,
            },
            authState: { instanceId: 'jio-pro-2', phase: 'authenticated', flowId: null, authorizationUrl: null, expiresAt: null, message: null },
          },
        ]}
      />,
    );
    expect(html).toContain('已保存的隔离账号实例（2）');
    expect(html).toContain('jio-pro');
    expect(html).toContain('jio-pro-2');
    expect(html).toContain('新增独立 Google 账号 Profile');
  });
});

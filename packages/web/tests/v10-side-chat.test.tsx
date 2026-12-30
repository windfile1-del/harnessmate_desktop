import type { HarnessInfo, Session, SideChatMessage } from '@harnessmate/protocol';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { SideChatView } from '../src/components/SideChatDrawer';
import type { DeskApp } from '../src/plugins/v10-html-native/desk-types';
import { SideChat } from '../src/plugins/v10-html-native/SessionExtras';
import {
  applySideChatEngineChange,
  applySideChatModelChange,
  buildSideChatRequestPayload,
  DEFAULT_SIDE_CHAT_SELECTION,
  resolveSideChatSelection,
} from '../src/plugins/v10-html-native/side-chat-state';

const agyHarness: HarnessInfo = {
  id: 'agy',
  kind: 'agy',
  displayName: 'Antigravity CLI',
  description: 'AGY',
  protocolLabel: 'acp',
  binaryPath: 'C:/agy/agy.exe',
  version: '1.6.3',
  health: 'ready',
  capabilities: {
    streaming: true,
    interactiveApproval: true,
    reasoningEfforts: ['low', 'medium', 'high', 'xhigh'],
    permissionModes: ['plan', 'manual', 'accept_edits', 'auto'],
    sessionResume: true,
    sessionFork: true,
    imageInput: true,
    subagents: true,
  },
  capabilitiesV2: {
    streaming: true,
    interactiveApproval: true,
    reasoningEfforts: ['low', 'medium', 'high', 'xhigh'],
    permissionModes: ['plan', 'manual', 'accept_edits', 'auto'],
    sessionResume: true,
    sessionFork: true,
    imageInput: true,
    subagents: true,
    transport: 'acp_stdio',
    historyInjectionMode: 'embedded_context',
    supportsNativeRollback: false,
    supportsNativeSideChat: false,
    supportsActiveSteering: true,
    supportsUsageLimits: true,
    supportsDynamicOptions: true,
    nativeCommands: ['plan', 'compact'],
    optionDescriptors: [],
  },
  defaultModelId: 'gemini-4-neon',
  models: [
    {
      id: 'gemini-4-neon',
      displayName: 'Gemini Neon',
      isDefault: true,
      supportedEfforts: ['low', 'medium', 'high', 'xhigh'],
    },
    {
      id: 'claude-opus-5-5',
      displayName: 'Claude Opus 5.5',
      supportedEfforts: ['low', 'medium', 'high'],
    },
  ],
};

const codexHarness: HarnessInfo = {
  id: 'codex',
  kind: 'codex',
  displayName: 'Codex CLI',
  description: 'Codex',
  protocolLabel: 'jsonrpc',
  binaryPath: 'C:/codex/codex.exe',
  version: '0.177.1',
  health: 'ready',
  capabilities: {
    streaming: true,
    interactiveApproval: true,
    reasoningEfforts: ['low', 'medium', 'high'],
    permissionModes: ['plan', 'manual', 'accept_edits', 'auto'],
    sessionResume: true,
    sessionFork: true,
    imageInput: true,
    subagents: true,
  },
  capabilitiesV2: {
    streaming: true,
    interactiveApproval: true,
    reasoningEfforts: ['low', 'medium', 'high'],
    permissionModes: ['plan', 'manual', 'accept_edits', 'auto'],
    sessionResume: true,
    sessionFork: true,
    imageInput: true,
    subagents: true,
    transport: 'jsonrpc_stdio',
    historyInjectionMode: 'native_items',
    supportsNativeRollback: false,
    supportsNativeSideChat: true,
    supportsActiveSteering: false,
    supportsUsageLimits: true,
    supportsDynamicOptions: false,
    nativeCommands: [],
    optionDescriptors: [],
  },
  defaultModelId: 'gpt-5.3-codex',
  models: [
    {
      id: 'gpt-5.3-codex',
      displayName: 'GPT-5.3 Codex',
      isDefault: true,
      supportedEfforts: ['low', 'medium', 'high'],
    },
    {
      id: 'gpt-5-mini',
      displayName: 'GPT-5 Mini',
      supportedEfforts: ['low', 'medium'],
    },
  ],
};

const mainSession: Session = {
  id: 'sess_v10_side',
  workspaceId: 'ws_1',
  harnessId: 'agy',
  harnessKind: 'agy',
  nativeSessionId: 'nat_agy_1',
  participatingHarnesses: ['agy'],
  contextSyncMode: 'auto',
  cwd: 'D:/HarnessMate',
  title: 'Side Chat UX Verification',
  status: 'idle',
  model: 'gemini-4-neon',
  reasoningEffort: 'xhigh',
  permissionMode: 'manual',
  lastSeq: 420,
  usage: null,
  pendingApprovalCount: 0,
  createdAt: 1_000,
  updatedAt: 2_000,
};

function makeMockDeskApp(session: Session): DeskApp {
  return {
    api: {
      get: async <T,>() => ({ messages: [] } as T),
      request: async <T,>() => ({ messages: [] } as T),
      invoke: async <T,>() => ([] as T),
    },
    route: { page: 'work', id: session.id, tab: 'side-chat' },
    dialog: null,
    session,
    workspace: null,
    workspaces: [],
    sessions: [session],
    harnesses: [agyHarness, codexHarness],
    plugins: [],
    events: [],
    eventsLoading: false,
    eventsMore: false,
    connected: true,
    tone: 'light',
    reducedMotion: false,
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
    interrupt: async () => {},
    togglePin: async () => {},
  };
}

describe('V10 Side Chat · Inheritance, Model Selection, Engine-Switch Reset & Payloads', () => {
  const harnesses = [agyHarness, codexHarness];

  it('defaults to inheriting main session engine, model, and compatible reasoningEffort', () => {
    const resolved = resolveSideChatSelection(DEFAULT_SIDE_CHAT_SELECTION, mainSession, harnesses);
    expect(resolved.isFollowingMainEngine).toBe(true);
    expect(resolved.isFollowingMain).toBe(true);
    expect(resolved.effectiveHarnessId).toBe('agy');
    expect(resolved.effectiveModel).toBe('gemini-4-neon');
    expect(resolved.effectiveEffort).toBe('xhigh');
    expect(resolved.expectedMode).toBe('context_injection');
    expect(resolved.models.map((m) => m.id)).toEqual(['gemini-4-neon', 'claude-opus-5-5']);

    const payload = buildSideChatRequestPayload(
      '  Explain the latest failure  ',
      DEFAULT_SIDE_CHAT_SELECTION,
      mainSession,
      harnesses,
    );
    expect(payload).toEqual({
      text: 'Explain the latest failure',
      harnessId: 'agy',
      model: 'gemini-4-neon',
      reasoningEffort: 'xhigh',
    });
  });

  it('resets model and reasoningEffort on cross-engine switch so main session config never bleeds', () => {
    // Switch from agy (gemini-4-neon / xhigh) -> codex
    const switched = applySideChatEngineChange(DEFAULT_SIDE_CHAT_SELECTION, 'codex', mainSession);
    expect(switched).toEqual({ engine: 'codex', model: '', reasoningEffort: '' });

    const resolved = resolveSideChatSelection(switched, mainSession, harnesses);
    expect(resolved.isFollowingMainEngine).toBe(false);
    expect(resolved.isFollowingMain).toBe(false);
    expect(resolved.effectiveHarnessId).toBe('codex');
    expect(resolved.effectiveModel).toBe('gpt-5.3-codex');
    expect(resolved.effectiveEffort).toBeNull();
    expect(resolved.models.map((m) => m.id)).toEqual(['gpt-5.3-codex', 'gpt-5-mini']);

    // Request payload sends model: null & reasoningEffort: null (target engine default, zero bleed!)
    const defaultPayload = buildSideChatRequestPayload('Check edge cases', switched, mainSession, harnesses);
    expect(defaultPayload).toEqual({
      text: 'Check edge cases',
      harnessId: 'codex',
      model: null,
      reasoningEffort: null,
    });

    // Explicitly pick a model on codex
    const withModel = applySideChatModelChange(switched, 'gpt-5-mini', mainSession, harnesses);
    const modelPayload = buildSideChatRequestPayload('Use mini model', withModel, mainSession, harnesses);
    expect(modelPayload).toEqual({
      text: 'Use mini model',
      harnessId: 'codex',
      model: 'gpt-5-mini',
      reasoningEffort: null,
    });

    // Switching back to main engine ('agy' or '') restores full inheritance
    const backToMain = applySideChatEngineChange(withModel, 'agy', mainSession);
    expect(backToMain).toEqual(DEFAULT_SIDE_CHAT_SELECTION);
  });

  it('drops incompatible reasoningEffort when switching to another model on the same engine', () => {
    const pickedModel = applySideChatModelChange(
      { engine: '', model: 'gemini-4-neon', reasoningEffort: 'xhigh' },
      'claude-opus-5-5',
      mainSession,
      harnesses,
    );
    // claude-opus-5-5 only supports low/medium/high -> xhigh must be cleared
    expect(pickedModel.reasoningEffort).toBe('');

    const payload = buildSideChatRequestPayload('Review with Opus', pickedModel, mainSession, harnesses);
    expect(payload).toEqual({
      text: 'Review with Opus',
      harnessId: 'agy',
      model: 'claude-opus-5-5',
      reasoningEffort: null,
    });
  });

  it('reports native mode badge honestly only when engine supports native side chat and selection follows main session', () => {
    const codexSession: Session = {
      ...mainSession,
      harnessId: 'codex',
      harnessKind: 'codex',
      model: 'gpt-5.3-codex',
      reasoningEffort: 'high',
    };
    const nativeResolved = resolveSideChatSelection(DEFAULT_SIDE_CHAT_SELECTION, codexSession, harnesses);
    expect(nativeResolved.expectedMode).toBe('native');

    // Overriding model falls back to context_injection mode indicator
    const overrideResolved = resolveSideChatSelection(
      { engine: '', model: 'gpt-5-mini', reasoningEffort: '' },
      codexSession,
      harnesses,
    );
    expect(overrideResolved.expectedMode).toBe('context_injection');
  });

  it('renders V10 SideChat with inherited engine/model controls, mode badge, quick prompts, and promote/clear actions', () => {
    const html = renderToStaticMarkup(
      <SideChat app={makeMockDeskApp(mainSession)} path="/api/v1/sessions/sess_v10_side/side-chat" />,
    );
    expect(html).toContain('只读旁路');
    expect(html).toContain('Antigravity CLI · Gemini Neon · xhigh');
    expect(html).toContain('跟随主会话');
    expect(html).toContain('aria-label="侧聊引擎"');
    expect(html).toContain('aria-label="侧聊模型"');
    expect(html).toContain('aria-label="侧聊思考强度"');
    expect(html).toContain('总结当前进展');
    expect(html).toContain('解释刚才的报错');
    expect(html).toContain('梳理下一步风险');
    expect(html).toContain('转为分叉');
    expect(html).toContain('seq #420');
  });

  it('renders legacy SideChatView with engine/model pickers, mode badge, and reply metadata', () => {
    const msgs: SideChatMessage[] = [
      {
        id: 'm1',
        role: 'user',
        text: 'Explain regression',
        harnessId: 'agy',
        model: 'gemini-4-neon',
        createdAt: 1_500,
      },
      {
        id: 'm2',
        role: 'assistant',
        text: 'Pagination was reading seq 1..200.',
        harnessId: 'agy',
        model: 'gemini-4-neon',
        mode: 'context_injection',
        contextMeta: {
          totalTurns: 18,
          injectedRecentStart: 11,
          injectedRecentEnd: 18,
          summaryLabel: '共 18 轮；已注入早期要点 + 最近 8 轮 [第 11–18 轮]',
        },
        createdAt: 1_600,
      },
    ];
    const html = renderToStaticMarkup(
      <SideChatView
        session={mainSession}
        harnesses={harnesses}
        messages={msgs}
        sending={false}
        promoting={false}
        onSend={() => {}}
        onClear={() => {}}
        onPromote={() => {}}
      />,
    );
    expect(html).toContain('Side Chat 侧栏问答');
    expect(html).toContain('aria-label="侧聊引擎"');
    expect(html).toContain('aria-label="侧聊模型"');
    expect(html).toContain('只读旁路');
    expect(html).toContain('gemini-4-neon');
    expect(html).toContain('共 18 轮；已注入早期要点 + 最近 8 轮 [第 11–18 轮]');
  });
});

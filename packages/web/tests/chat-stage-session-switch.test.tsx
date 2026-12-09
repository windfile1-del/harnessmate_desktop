import fs from 'node:fs';
import path from 'node:path';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CanonicalEvent, Session } from '@harnessmate/protocol';
import { ChatStage } from '../src/plugins/chat-default/ChatStage';
import { useAppStore } from '../src/plugins/chat-default/store';
import { clearChatBridge, getActiveBridge, setChatBridge, type PageBridge } from '../src/plugins/chat-default/transport';

vi.mock('../src/plugins/chat-default/store', async (importOriginal) => {
  const original = await importOriginal<typeof import('../src/plugins/chat-default/store')>();
  const bound = original.useAppStore;
  return {
    ...original,
    useAppStore: Object.assign(
      (selector?: (state: ReturnType<typeof bound.getState>) => unknown) =>
        selector ? selector(bound.getState()) : bound.getState(),
      bound,
    ),
  };
});

function makeSession(id: string, title: string): Session {
  return {
    id,
    workspaceId: 'ws-1',
    title,
    cwd: 'D:/HarnessMate/harnessmate_desktop',
    harnessId: 'claude-default',
    harnessKind: 'claude',
    participatingHarnesses: ['claude-default'],
    status: 'idle',
    permissionMode: 'manual',
    pendingApprovalCount: 0,
    lastSeq: 2,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_001_000,
  } as Session;
}

describe('ChatStage session transition & hook-order stability', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    useAppStore.setState({
      sessions: [],
      selectedSessionId: null,
      eventsBySession: {},
      eventChunksBySession: {},
      turnItemsBySession: {},
    });
  });

  it('never calls React hooks after the `if (!session)` early return inside ChatStage', () => {
    const src = fs.readFileSync(
      path.resolve(__dirname, '../src/plugins/chat-default/ChatStage.tsx'),
      'utf8',
    );
    const fnStart = src.indexOf('export function ChatStage()');
    const earlyReturn = src.indexOf('if (!session) {', fnStart);
    const nextTopLevelFn = src.indexOf('\nfunction readFileAsBase64', earlyReturn);
    expect(fnStart).toBeGreaterThan(-1);
    expect(earlyReturn).toBeGreaterThan(fnStart);
    expect(nextTopLevelFn).toBeGreaterThan(earlyReturn);

    const afterEarlyReturn = src.slice(earlyReturn, nextTopLevelFn);
    expect(afterEarlyReturn).not.toMatch(/\buse(?:State|Effect|LayoutEffect|Ref|Memo|Callback)\s*(?:<[^>]*>)?\s*\(/);
  });

  it('renders AtelierWelcome for null session and renders existing session conversation history cleanly', () => {
    const session = makeSession('sess-old-1', '历史重构会话');
    const historyEvents: CanonicalEvent[] = [
      {
        seq: 1,
        sessionId: session.id,
        turnId: 'turn-1',
        type: 'message.user',
        createdAt: 1_700_000_000_100,
        payload: { text: '帮我检查一下之前的历史对话是否能正常渲染' },
      } as unknown as CanonicalEvent,
      {
        seq: 2,
        sessionId: session.id,
        turnId: 'turn-1',
        type: 'message.assistant.completed',
        createdAt: 1_700_000_000_500,
        payload: { text: '历史对话已完整加载，所有记录正常显示。' },
      } as unknown as CanonicalEvent,
    ];

    useAppStore.setState({
      sessions: [session],
      selectedSessionId: null,
      eventsBySession: { [session.id]: historyEvents },
      eventChunksBySession: { [session.id]: [historyEvents] },
    });
    const welcomeHtml = renderToStaticMarkup(<ChatStage />);
    expect(welcomeHtml).toContain('你的 Agent');

    useAppStore.setState({ selectedSessionId: session.id });
    const sessionHtml = renderToStaticMarkup(<ChatStage />);
    expect(sessionHtml).toContain('历史重构会话');
    expect(sessionHtml).toContain('帮我检查一下之前的历史对话是否能正常渲染');
    expect(sessionHtml).toContain('历史对话已完整加载，所有记录正常显示。');
    // Normal chat composer no longer includes the old "插件开发" toggle button
    expect(sessionHtml).not.toContain('插件开发');
  });

  it('prevents stale chat unmount from wiping a newer mounted bridge and keeps radial menu free of transform-overriding animate-fade-up', () => {
    const bridgeA = { instanceId: 'a' } as unknown as PageBridge;
    const bridgeB = { instanceId: 'b' } as unknown as PageBridge;
    setChatBridge(bridgeA);
    setChatBridge(bridgeB);
    clearChatBridge(bridgeA);
    expect(getActiveBridge()).toBe(bridgeB);
    clearChatBridge(bridgeB);
    expect(getActiveBridge()).toBeUndefined();

    const radialSrc = fs.readFileSync(
      path.resolve(__dirname, '../src/components/spatial/RadialMenu.tsx'),
      'utf8',
    );
    expect(radialSrc).not.toContain('animate-fade-up');
    expect(radialSrc).toContain('hm-radial-item');
  });
});

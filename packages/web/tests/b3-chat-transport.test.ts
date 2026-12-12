import { createStore } from 'zustand';
import { afterEach, expect, it, vi } from 'vitest';
import type { PageBridge } from '../src/plugins/chat-default/transport';

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.resetModules(); });

it('subscribes before the history boundary, deduplicates live races, restores the newer draft and cancels on unmount', async () => {
  const listeners = new Map<string, (batch: any) => void>();
  const release = vi.fn();
  const e = (seq: number) => ({ sessionId: 's', seq, type: 'message.assistant.delta', payload: { text: String(seq) }, turnId: 't', createdAt: seq });
  const bridge = {
    instanceId: 'chat', runId: 'generation', session: { id: 's', workspaceId: 'w' }, props: {},
    onContext: () => release,
    call: vi.fn(async (method: string) => method === 'shell.snapshot'
      ? { sessions: [{ id: 's' }], selectedSessionId: 's' } : { status: 'ready', instanceId: 'data' }),
    services: {
      subscribe: vi.fn(async (options: any, callback: (batch: any) => void) => {
        listeners.set(options.contract, callback);
        if (options.contract === 'chat.view.v1') callback({ events: [{ payload: { sessionId: 's', state: { text: 'new draft', revision: 2 } } }] });
        else callback({ reset: true, events: [] });
        return release;
      }),
      call: vi.fn(async (contract: string, method: string) => {
        let value: any;
        if (method === 'readViewState') value = { state: { text: 'old snapshot', revision: 1 } };
        if (method === 'getStreamInfo') value = { stream: { providerInstanceId: 'data', streamId: 'stream', runId: 'data-run' } };
        if (method === 'getSession') value = { session: { lastSeq: 2 } };
        if (method === 'listEvents') {
          expect(listeners.has('session.data.v1')).toBe(true);
          listeners.get('session.data.v1')!({ events: [{ payload: { sessionId: 's', events: [e(2), e(3)] } }] });
          value = { events: [e(1), e(2)] };
        }
        return { value: { ok: true, value } };
      }),
    },
  };
  vi.stubGlobal('window', { harnessMate: bridge, addEventListener: vi.fn(), removeEventListener: vi.fn() });
  const store = createStore<any>(() => ({
    selectedSessionId: null, sessions: [], draftTextBySession: {}, draftAttachmentsBySession: {},
    pendingTerminalChipsBySession: {}, eventsBySession: {}, traitsByScope: {},
    refreshTurnItems: vi.fn(), refreshPendingApprovals: vi.fn(), refreshContextPreview: vi.fn(), pushToast: vi.fn(),
  }));
  const { startView } = await import('../src/plugins/chat-default/transport');
  const dispose = startView(store);
  await vi.waitFor(() => expect(store.getState().eventsBySession.s?.length).toBe(3));
  expect(store.getState().eventsBySession.s.map((event: any) => event.seq)).toEqual([1, 2, 3]);
  expect(store.getState().draftTextBySession.s).toBe('new draft');
  expect(bridge.services.call.mock.calls.some(call => call[1] === 'sendTurn')).toBe(false);
  dispose();
  expect(release).toHaveBeenCalledTimes(3);
  listeners.get('session.data.v1')!({ events: [{ payload: { sessionId: 's', events: [e(4)] } }] });
  expect(store.getState().eventsBySession.s).toHaveLength(3);
});

type Batch = Parameters<Parameters<PageBridge['services']['subscribe']>[1]>[0];

async function recoveryFixture(options: { failFirstStreamRead?: boolean; failFirstWrite?: boolean; blueFold?: boolean; failFirstPermission?: boolean } = {}) {
  const { startView } = await import('../src/plugins/chat-default/transport');
  const { rememberTimelinePosition } = await import('../src/plugins/chat-default/work-groups');
  const a = { id: 'a', workspaceId: 'workspace-a' };
  const b = { id: 'b', workspaceId: 'workspace-b' };
  let onContext: (session: PageBridge['session'], props: Record<string, unknown>) => void = () => {};
  const listeners = new Map<string, (batch: Batch) => void>();
  const writes: Array<{ id: string; patch: Record<string, unknown>; workspaceId: unknown }> = [];
  const recorded = new Map<string, Record<string, unknown>>([
    [a.id, { revision: 1, text: 'old saved draft' }],
  ]);
  let reads = 0;
  const bridge: PageBridge = {
    instanceId: 'chat',
    session: a,
    props: options.blueFold ? { hmChatAppearance: 'blue-fold-v10' } : {},
    call: async <T,>(method: string) => (method === 'shell.snapshot' ? { sessions: [a, b] } : { status: 'ready', instanceId: 'data' }) as T,
    navigateToFile: async () => undefined,
    onContext: (listener) => { onContext = listener; return () => {}; },
    onShellState: () => () => {},
    services: {
      subscribe: async (options, listener) => {
        listeners.set((options as { contract: string }).contract, listener);
        listener({ reset: true, events: [] } as unknown as Batch);
        return () => {};
      },
      call: async (_contract, method, args, scope) => {
        let value: unknown;
        if (method === 'readViewState') {
          const { sessionId } = args[0] as { sessionId: string };
          value = { state: recorded.get(sessionId) };
        } else if (method === 'writeViewState') {
          const { sessionId, patch } = args[0] as { sessionId: string; patch: Record<string, unknown> };
          writes.push({ id: sessionId, patch, workspaceId: (scope as { workspaceId?: string }).workspaceId });
          if (options.failFirstWrite && writes.length === 1) {
            return { value: { ok: false, error: { message: 'temporary write failure' } } };
          }
          const state = { ...recorded.get(sessionId), ...patch, revision: (Number(recorded.get(sessionId)?.revision) || 0) + 1 };
          recorded.set(sessionId, state);
          value = { state };
        } else if (method === 'getStreamInfo') {
          reads += 1;
          if (options.failFirstStreamRead && reads === 1) throw new Error('temporary snapshot failure');
          if (options.failFirstPermission && reads === 1) {
            throw Object.assign(new Error('explicit permission denied'), { code: 'E_PERMISSION_DENIED' });
          }
          value = { stream: { providerInstanceId: 'data', streamId: 'stream', runId: 'data-run' } };
        } else if (method === 'getSession') {
          value = { session: { lastSeq: 0 } };
        }
        return { value: { ok: true, value } };
      },
    },
  };
  const store = createStore<any>(() => ({
    selectedSessionId: null, sessions: [], draftTextBySession: {}, draftAttachmentsBySession: {},
    pendingTerminalChipsBySession: {}, eventsBySession: {}, eventChunksBySession: {}, traitsByScope: {},
    refreshTurnItems: vi.fn(), refreshContextPreview: vi.fn(), pushToast: vi.fn(),
  }));
  const dispose = startView(store, bridge);
  return {
    store, dispose, writes, recorded, rememberTimelinePosition,
    reads: () => reads,
    goToB() {
      bridge.session = b;
      onContext(b, {});
    },
    reset(contract: 'session.data.v1' | 'chat.view.v1') {
      listeners.get(contract)!({ reset: true, events: [] } as unknown as Batch);
    },
    emitContextReport(seq: number, snapshot: Record<string, unknown> | null) {
      listeners.get('session.data.v1')!({
        events: [{ payload: {
          sessionId: a.id,
          events: [{
            sessionId: a.id, seq, type: 'usage.updated', turnId: 't', createdAt: seq,
            payload: { harnessId: 'codex-a', contextSnapshot: snapshot },
          }],
        } }],
      } as unknown as Batch);
    },
    emitDelta() {
      listeners.get('session.data.v1')!({
        events: [{ payload: {
          sessionId: a.id,
          events: [{ sessionId: a.id, seq: 1, type: 'message.assistant.delta', payload: { text: 'recovered' }, turnId: 't' }],
        } }],
      } as unknown as Batch);
    },
  };
}

it('recovers the first failed history snapshot on reconnect without losing buffered and live deltas', async () => {
  vi.useFakeTimers();
  const f = await recoveryFixture({ failFirstStreamRead: true });
  try {
    await vi.advanceTimersByTimeAsync(0);
    expect(f.store.getState().chatSyncIssue?.message).toBe('temporary snapshot failure');

    f.reset('session.data.v1');
    f.emitDelta();
    await vi.advanceTimersByTimeAsync(0);

    expect(f.reads()).toBe(2);
    expect(f.store.getState().chatSyncIssue).toBeUndefined();
    expect(f.store.getState().eventsBySession.a.map((event: { seq: number }) => event.seq)).toEqual([1]);
    expect(f.store.getState().refreshTurnItems).toHaveBeenCalledWith('a');
  } finally {
    f.dispose();
  }
});

it('automatically retries a failed initial snapshot even without a reconnect or live event', async () => {
  vi.useFakeTimers();
  const f = await recoveryFixture({ failFirstStreamRead: true });
  try {
    await vi.advanceTimersByTimeAsync(999);
    expect(f.reads()).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(f.reads()).toBe(2);
    expect(f.store.getState().chatSyncIssue).toBeUndefined();
  } finally {
    f.dispose();
  }
});

it('does not let a scoped timeline save cancel or overwrite a different session draft', async () => {
  vi.useFakeTimers();
  const f = await recoveryFixture();
  try {
    await vi.advanceTimersByTimeAsync(0);
    f.rememberTimelinePosition('a', 77, false);
    f.goToB();
    await vi.advanceTimersByTimeAsync(0);
    f.store.setState((state) => ({ draftTextBySession: { ...state.draftTextBySession, b: 'new B draft' } }));
    // An old scroll event can arrive after navigation started, as its DOM updates are queued.
    f.rememberTimelinePosition('a', 88, false);
    await vi.advanceTimersByTimeAsync(600);

    expect(f.writes[0]).toEqual({ id: 'a', patch: { timeline: { scrollTop: 77, followBottom: false } }, workspaceId: 'workspace-a' });
    expect(f.writes[1]).toEqual({ id: 'a', patch: { timeline: { scrollTop: 88, followBottom: false } }, workspaceId: 'workspace-a' });
    expect(f.writes[2]).toEqual({ id: 'b', patch: { text: 'new B draft' }, workspaceId: 'workspace-b' });
    expect(f.recorded.get('a')?.text).toBe('old saved draft');
    expect(f.recorded.get('b')?.text).toBe('new B draft');
  } finally {
    f.dispose();
  }
});

it('keeps a draft when the service rejects a save and replays only the unsaved edit on reconnect', async () => {
  vi.useFakeTimers();
  const f = await recoveryFixture({ failFirstWrite: true });
  try {
    await vi.advanceTimersByTimeAsync(0);
    f.store.setState({ draftTextBySession: { a: 'unsaved local draft' } });
    await vi.advanceTimersByTimeAsync(350);
    expect(f.recorded.get('a')?.text).toBe('old saved draft');
    expect(f.store.getState().pushToast).toHaveBeenCalledWith(expect.objectContaining({ title: '暂未保存草稿' }));

    f.reset('chat.view.v1');
    await vi.advanceTimersByTimeAsync(0);
    expect(f.writes).toHaveLength(2);
    expect(f.store.getState().draftTextBySession.a).toBe('unsaved local draft');
    expect(f.recorded.get('a')?.text).toBe('unsaved local draft');
  } finally {
    f.dispose();
  }
});

it('verifies first-turn context identity once through the real session read before showing usage', async () => {
  vi.useFakeTimers();
  const f = await recoveryFixture({ blueFold: true });
  try {
    await vi.advanceTimersByTimeAsync(0);
    const { daemonApi } = await import('../src/api/client');
    const verified = {
      id: 'a', workspaceId: 'workspace-a', harnessId: 'codex-a', nativeSessionId: 'native-a',
      model: null, actualModel: 'actual-test', lastSeq: 4,
    };
    f.store.setState({
      sessions: [{ ...verified, nativeSessionId: null, lastSeq: 0 }],
    });
    let complete!: () => void;
    const details = new Promise<Awaited<ReturnType<typeof daemonApi.getSession>>>((resolve) => {
      complete = () => resolve({ session: verified } as Awaited<ReturnType<typeof daemonApi.getSession>>);
    });
    const read = vi.spyOn(daemonApi, 'getSession').mockReturnValue(details);
    const snapshot = {
      harnessId: 'codex-a', nativeSessionId: 'native-a', requestedModel: null, actualModel: 'actual-test',
      contextTokens: 4400, modelContextWindow: 24000,
    };
    f.emitContextReport(1, null);
    f.emitContextReport(2, { ...snapshot, nativeSessionId: 'bad-no-window', modelContextWindow: null });
    await vi.advanceTimersByTimeAsync(0);
    expect(read).not.toHaveBeenCalled();
    f.emitContextReport(3, snapshot);
    f.emitContextReport(4, snapshot);
    await vi.advanceTimersByTimeAsync(0);
    expect(read).toHaveBeenCalledExactlyOnceWith('a');
    expect(f.store.getState().sessions[0].nativeSessionId).toBeNull();
    complete();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.store.getState().sessions[0].nativeSessionId).toBe('native-a');
    f.emitContextReport(5, snapshot);
    await vi.advanceTimersByTimeAsync(0);
    expect(read).toHaveBeenCalledTimes(1);
  } finally {
    f.dispose();
    vi.restoreAllMocks();
  }
});

it('keeps a permission denial visible and cancels automatic timed sync retries', async () => {
  vi.useFakeTimers();
  const f = await recoveryFixture({ failFirstPermission: true });
  try {
    await vi.advanceTimersByTimeAsync(15_000);
    expect(f.reads()).toBe(1);
    expect(f.store.getState().chatSyncIssue).toMatchObject({
      permissionDenied: true, message: 'explicit permission denied',
    });
    f.store.getState().chatSyncIssue?.retry();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.reads()).toBe(2);
    expect(f.store.getState().chatSyncIssue).toBeUndefined();
  } finally {
    f.dispose();
  }
});

import type { CanonicalEvent, NavigationRequestV1, NavigationResultV1, WsServerFrame } from '@harnessmate/protocol';
import type { StoreApi } from 'zustand';
import { daemonApi, type ServiceBatch } from '../../api/client';
import { frontendPerfDiagnostics } from '../../lib/perf-diagnostics';
import type { AppState } from '../../stores/app-store';
import { createViewStatePersistence, type ViewStatePatch } from './view-state-persistence';
import { restoreTimelinePosition, setTimelinePersistence } from './work-groups';
import { readRuntimeContextSnapshot } from './blue-fold-context';
import { isBlueFoldAppearance } from '../../lib/blue-fold-appearance';

export interface PageBridge {
  instanceId: string;
  runId?: string;
  session: { id: string; workspaceId: string } | null;
  props: Record<string, unknown>;
  call<T = any>(method: string, params?: unknown, options?: { signal?: AbortSignal }): Promise<T>;
  navigate?(request: NavigationRequestV1): Promise<NavigationResultV1>;
  navigateToFile(params: unknown): Promise<unknown>;
  onContext(listener: (session: PageBridge['session'], props: Record<string, unknown>) => void): () => void;
  onShellState?(listener: (patch: Record<string, unknown>) => void): () => void;
  onCommandOutput?(listener: (frame: Extract<WsServerFrame, { op: 'command_output' }>) => void): () => void;
  services: {
    call(contract: string, method: string, args: unknown[], options?: unknown): Promise<{ value: any }>;
    subscribe(options: unknown, listener: (batch: ServiceBatch) => void): Promise<() => void>;
  };
}

export interface ChatHistoryMeta {
  earliestSeq: number;
  hasEarlier: boolean;
  loadingEarlier: boolean;
  totalBoundarySeq: number;
}

export type ChatPluginState = AppState & {
  eventChunksBySession: Record<string, CanonicalEvent[][]>;
  historyMetaBySession: Record<string, ChatHistoryMeta>;
  loadEarlierHistory: (sessionId: string) => Promise<boolean>;
  chatSyncIssue?: { sessionId: string; message: string; retry: () => void; permissionDenied: boolean };
};

const INITIAL_TAIL_EVENTS = 400;
const EARLIER_PAGE_EVENTS = 400;
const EVENT_CHUNK_SIZE = 256;
const SAVE_DEBOUNCE_MS = 350;
const SYNC_RETRY_INITIAL_MS = 1_000;
const SYNC_RETRY_MAX_MS = 12_000;

function appendToChunks(
  existing: CanonicalEvent[][] | undefined,
  incoming: CanonicalEvent[],
): CanonicalEvent[][] {
  if (!incoming.length) return existing ?? [];
  const next = existing ? existing.slice() : [];
  let offset = 0;
  if (next.length > 0) {
    const last = next[next.length - 1]!;
    const room = EVENT_CHUNK_SIZE - last.length;
    if (room > 0) {
      const take = Math.min(room, incoming.length);
      next[next.length - 1] = last.concat(incoming.slice(0, take));
      offset += take;
    }
  }
  while (offset < incoming.length) {
    next.push(incoming.slice(offset, offset + EVENT_CHUNK_SIZE));
    offset += EVENT_CHUNK_SIZE;
  }
  return next;
}

function prependToChunks(
  older: CanonicalEvent[],
  existing: CanonicalEvent[][] | undefined,
): CanonicalEvent[][] {
  const olderChunks = appendToChunks(undefined, older);
  if (!existing || !existing.length) return olderChunks;
  return olderChunks.concat(existing);
}

let activeBridgeOverride: PageBridge | undefined;

export function setChatBridge(next?: PageBridge): void {
  activeBridgeOverride = next;
}

/**
 * Only clears the active bridge if it still matches `expected`, preventing a deferred React
 * unmount of a previous chat instance from wiping out a newly mounted chat instance's bridge.
 */
export function clearChatBridge(expected?: PageBridge): void {
  if (!expected || activeBridgeOverride === expected) {
    activeBridgeOverride = undefined;
  }
}

export function getActiveBridge(): PageBridge {
  return (activeBridgeOverride ??
    (typeof window !== 'undefined' ? (window as unknown as { harnessMate: PageBridge }).harnessMate : undefined))!;
}

export const bridge = (typeof window !== 'undefined' ? (window as unknown as { harnessMate: PageBridge }).harnessMate : undefined)!;

export function callPeer(contract: string, method: string, args: unknown[], scope: Record<string, unknown> = {}) {
  return callWithBridge(getActiveBridge(), contract, method, args, scope);
}

async function callWithBridge(
  b: PageBridge,
  contract: string,
  method: string,
  args: unknown[],
  scope: Record<string, unknown>,
) {
  const result = await b.services.call(contract, method, args, {
    sessionId: b.session?.id,
    workspaceId: b.session?.workspaceId ?? b.props.workspaceId,
    ...scope,
  });
  return result.value;
}

function unwrap<T>(result: { ok: boolean; value: T; error?: { message: string } }): T {
  if (!result.ok) throw new Error(result.error?.message ?? '服务调用失败');
  return result.value;
}

type EarlierLoader = (sessionId: string) => Promise<boolean>;
let activeEarlierLoader: EarlierLoader | undefined;

export async function triggerLoadEarlierHistory(sessionId: string): Promise<boolean> {
  if (!activeEarlierLoader) return false;
  return activeEarlierLoader(sessionId);
}

/** Owns the page projection. The host forwards batches; it never supplies its Zustand object. */
export function startView(store: StoreApi<ChatPluginState>, bridgeOverride?: PageBridge): () => void {
  if (bridgeOverride) setChatBridge(bridgeOverride);
  const activeBridge = getActiveBridge();

  let epoch = 0;
  let releaseFeed: (() => void) | undefined;
  let releaseView: (() => void) | undefined;
  const sourceId = crypto.randomUUID();
  let disposed = false;
  let scopeKey = '';
  let activeDataProvider = '';
  let activeSession: PageBridge['session'] = null;
  let scopeAbort: AbortController | undefined;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let retryDelay = SYNC_RETRY_INITIAL_MS;

  const persistence = createViewStatePersistence(
    async (sessionId, patch) => {
      const workspaceId = store.getState().sessions.find((s) => s.id === sessionId)?.workspaceId
        ?? (activeSession?.id === sessionId ? activeSession.workspaceId : undefined);
      const result = unwrap<{ state?: { revision?: number } }>(
        await callWithBridge(activeBridge, 'chat.view.v1', 'writeViewState', [{ sessionId, patch, sourceId }], {
          instanceId: activeBridge.instanceId,
          sessionId,
          workspaceId,
        }),
      );
      return result.state?.revision;
    },
    (error) => {
      if (!disposed) store.getState().pushToast({ kind: 'error', title: '暂未保存草稿', body: String(error) });
    },
  );

  let restoring = false;
  const releaseTimeline = setTimelinePersistence((sessionId, position) => {
    persistence.queue(sessionId, 'timeline', { timeline: position }, 250);
  });

  const releaseStore = store.subscribe((state, prev) => {
    if (restoring) return;
    const patches = new Map<string, ViewStatePatch>();
    const forSession = (id: string) => {
      const patch = patches.get(id) ?? {};
      patches.set(id, patch);
      return patch;
    };
    const collect = <T>(
      key: string,
      next: Record<string, T>,
      old: Record<string, T>,
      empty: T,
    ) => {
      if (next === old) return;
      for (const id of new Set([...Object.keys(next), ...Object.keys(old)])) {
        if (next[id] !== old[id]) forSession(id)[key] = next[id] ?? empty;
      }
    };
    collect('text', state.draftTextBySession, prev.draftTextBySession, '');
    collect('attachments', state.draftAttachmentsBySession, prev.draftAttachmentsBySession, []);
    collect('terminalContexts', state.pendingTerminalChipsBySession, prev.pendingTerminalChipsBySession, []);
    if (state.selectedSessionId && state.traitsByScope !== prev.traitsByScope) {
      forSession(state.selectedSessionId).traitsByScope = state.traitsByScope;
    }
    for (const [id, patch] of patches) {
      // Flush cleared drafts straight away so that switching after send
      // does not resurrect a submitted message.
      const cleared = patch.text === '' && Boolean(prev.draftTextBySession[id]);
      persistence.queue(id, 'draft', patch, cleared ? 0 : SAVE_DEBOUNCE_MS);
    }
  });

  const clearRetryTimer = () => {
    if (retryTimer === undefined) return;
    clearTimeout(retryTimer);
    retryTimer = undefined;
    frontendPerfDiagnostics.adjustPluginTimer(-1);
  };

  let rafFlushId: number | null = null;
  let fallbackFlushTimer: ReturnType<typeof setTimeout> | undefined;
  let frameBuffer: CanonicalEvent[] = [];
  let frameBufferEnqueuedAt = 0;

  const cancelFrameFlush = () => {
    if (rafFlushId !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(rafFlushId);
      rafFlushId = null;
    }
    if (fallbackFlushTimer) {
      clearTimeout(fallbackFlushTimer);
      fallbackFlushTimer = undefined;
      frontendPerfDiagnostics.adjustPluginTimer(-1);
    }
  };

  const updateContext = async (session: PageBridge['session'], forceReload = false) => {
    const key = `${activeBridge.instanceId}:${session?.id ?? ''}`;
    if (!forceReload && scopeKey === key) return;
    if (activeSession && activeSession.id !== session?.id) persistence.flushSession(activeSession.id);
    if (scopeKey !== key) retryDelay = SYNC_RETRY_INITIAL_MS;
    scopeKey = key;
    activeSession = session;
    activeDataProvider = '';
    const generation = ++epoch;
    clearRetryTimer();
    scopeAbort?.abort();
    const controller = new AbortController();
    scopeAbort = controller;
    const { signal } = controller;
    cancelFrameFlush();
    frameBuffer = [];
    frameBufferEnqueuedAt = 0;
    releaseFeed?.();
    releaseFeed = undefined;
    releaseView?.();
    releaseView = undefined;
    activeEarlierLoader = undefined;
    const current = () => !disposed && generation === epoch;
    store.setState((state) => ({
      selectedSessionId: state.selectedSessionId === session?.id ? state.selectedSessionId : null,
      chatSyncIssue: state.chatSyncIssue?.sessionId === session?.id ? state.chatSyncIssue : undefined,
    }));

    const reportSyncError = (error: unknown, retry: () => void) => {
      if (!current() || !session) return;
      const retryNow = () => {
        if (!current()) return;
        clearRetryTimer();
        retry();
      };
      const permissionDenied = error instanceof Error && 'code' in error && error.code === 'E_PERMISSION_DENIED';
      store.setState({
        chatSyncIssue: { sessionId: session.id, message: error instanceof Error ? error.message : String(error), retry: retryNow, permissionDenied },
      });
      if (permissionDenied) {
        clearRetryTimer();
        return;
      }
      if (retryTimer !== undefined) return;
      frontendPerfDiagnostics.adjustPluginTimer(1);
      retryTimer = setTimeout(retryNow, retryDelay);
      retryDelay = Math.min(retryDelay * 2, SYNC_RETRY_MAX_MS);
    };

    try {
      const shell = await activeBridge.call<Partial<AppState>>('shell.snapshot', undefined, { signal });
      if (!current()) return;
      store.setState((state) => ({ ...shell, selectedSessionId: state.selectedSessionId }));
      if (!session) return;
      const id = session.id;
      store.setState((state) => ({
        eventsBySession: { ...state.eventsBySession, [id]: [] },
        eventChunksBySession: { ...state.eventChunksBySession, [id]: [] },
        historyMetaBySession: {
          ...state.historyMetaBySession,
          [id]: { earliestSeq: 0, hasEarlier: false, loadingEarlier: false, totalBoundarySeq: 0 },
        },
      }));
      let revision = -1;
      const applyState = (received: Record<string, any>) => {
        if (!current() || (received.revision ?? 0) < Math.max(revision, persistence.acknowledgedRevision(id))) return;
        revision = received.revision ?? 0;
        const pending = persistence.protectedFields(id);
        if (received.timeline && !('timeline' in pending)) restoreTimelinePosition(id, received.timeline);
        restoring = true;
        try {
          store.setState((state) => ({
            ...(!('text' in pending) && {
              draftTextBySession: { ...state.draftTextBySession, [id]: typeof received.text === 'string' ? received.text : '' },
            }),
            ...(!('attachments' in pending) && {
              draftAttachmentsBySession: {
                ...state.draftAttachmentsBySession,
                [id]: Array.isArray(received.attachments) ? received.attachments : [],
              },
            }),
            ...(!('terminalContexts' in pending) && {
              pendingTerminalChipsBySession: {
                ...state.pendingTerminalChipsBySession,
                [id]: Array.isArray(received.terminalContexts) ? received.terminalContexts : [],
              },
            }),
            ...(!('traitsByScope' in pending) && received.traitsByScope
              ? { traitsByScope: received.traitsByScope } : {}),
          }));
        } finally {
          restoring = false;
        }
      };
      const peer = (contract: string, method: string, args: unknown[], instanceId: string) =>
        callWithBridge(activeBridge, contract, method, args, { instanceId, sessionId: id, workspaceId: session.workspaceId, signal });
      const readViewState = async () => {
        const own = unwrap<{ state?: Record<string, unknown> }>(
          await peer('chat.view.v1', 'readViewState', [{ sessionId: id }], activeBridge.instanceId),
        );
        applyState(own.state ?? {});
      };

      let ownSubscribed = false;
      const releaseOwn = await activeBridge.services.subscribe(
        { contract: 'chat.view.v1', instanceId: activeBridge.instanceId, signal },
        (batch) => {
          if (!current()) return;
          if (batch.reset && ownSubscribed) {
            persistence.retryFailed();
            void readViewState().catch(() => {});
          }
          for (const { payload } of batch.events) {
            if (payload.sessionId !== id || payload.sourceId === sourceId || !payload.state) continue;
            applyState(payload.state);
          }
        },
      );
      if (!current()) {
        releaseOwn();
        return;
      }
      releaseView = releaseOwn;
      ownSubscribed = true;
      await readViewState();
      if (!current()) return;
      store.setState({ selectedSessionId: id });

      const selection = await activeBridge.call<any>('services.resolve', {
        contract: 'session.data.v1',
        sessionId: id,
        workspaceId: session.workspaceId,
      }, { signal });
      if (!current()) return;
      if (selection.status !== 'ready') throw new Error(`会话数据不可用 (${selection.status})`);
      const provider = selection.instanceId;
      activeDataProvider = provider;
      const data = async (method: string, args: unknown[]) =>
        unwrap<any>(await peer('session.data.v1', method, args, provider));

      let loading = true;
      let queued: ServiceBatch[] = [];
      let cursor = 0;
      let earliestLoadedSeq = 0;
      let hasEarlierHistory = false;
      let loadingEarlier = false;
      let stream = '';
      let syncing: Promise<void> | undefined;
      let overflowed = false;
      const pending = new Map<number, CanonicalEvent>();

      let lastFrameCommitAt = 0;
      const seenAssistantTurns = new Set<string>();
      let requestedContextIdentityRefresh: string | undefined;

      const commitReadyEvents = (ready: CanonicalEvent[]) => {
        if (!ready.length || !current()) return;
        lastFrameCommitAt = Date.now();
        store.setState((state) => {
          // Structural sharing: copy only the <=256-item tail chunk (O(1) per frame, zero O(N^2) full-array copy)
          const nextChunks = appendToChunks(state.eventChunksBySession?.[id], ready);
          // Maintain eventsBySession[id] in-place for legacy tests/consumers without full-array reallocation
          const existing = state.eventsBySession[id];
          let nextFlat: CanonicalEvent[];
          if (existing) {
            existing.push(...ready);
            nextFlat = existing;
          } else {
            nextFlat = ready.slice();
          }
          // Apply session.model_confirmed in-place to avoid an HTTP getSession() + full sessions re-render right before first delta
          let nextSessions = state.sessions;
          for (const ev of ready) {
            if (ev.type === 'session.model_confirmed') {
              const actualModel = typeof ev.payload?.actualModel === 'string' ? ev.payload.actualModel : null;
              const reroutedReason =
                typeof ev.payload?.modelReroutedReason === 'string' ? ev.payload.modelReroutedReason : null;
              const originatingHarness = ev.payload.harnessId;
              if (actualModel !== null) {
                nextSessions = nextSessions.map((item) =>
                  item.id === id && (typeof originatingHarness !== 'string' || item.harnessId === originatingHarness)
                    ? { ...item, actualModel, ...(reroutedReason !== null ? { modelReroutedReason: reroutedReason } : {}) }
                    : item,
                );
              }
            }
          }
          return {
            ...(nextSessions !== state.sessions ? { sessions: nextSessions } : {}),
            eventChunksBySession: {
              ...state.eventChunksBySession,
              [id]: nextChunks,
            },
            eventsBySession: existing
              ? state.eventsBySession
              : { ...state.eventsBySession, [id]: nextFlat },
          };
        });
        // Native readiness can update the session DTO without a status event. Resolve
        // the claimed identity through the bound session read before the meter uses it.
        const selected = store.getState().sessions.find((item) => item.id === id);
        let contextIdentityToVerify: string | undefined;
        if (selected && isBlueFoldAppearance(activeBridge.props.hmChatAppearance)) {
          const latest = ready.findLast((event) =>
            event.type === 'session.harness_switched' ||
            (event.type === 'usage.updated' && event.payload.harnessId === selected.harnessId),
          );
          const snapshot = latest ? readRuntimeContextSnapshot(latest) : null;
          if (snapshot && latest?.sessionId === id && snapshot.requestedModel === selected.model &&
            (snapshot.nativeSessionId !== selected.nativeSessionId || snapshot.actualModel !== (selected.actualModel ?? null))) {
            const key = JSON.stringify([snapshot.harnessId, snapshot.nativeSessionId, snapshot.requestedModel, snapshot.actualModel]);
            if (key !== requestedContextIdentityRefresh) {
              requestedContextIdentityRefresh = key;
              contextIdentityToVerify = key;
            }
          }
        }
        const needsSessionRefresh = Boolean(contextIdentityToVerify) || ready.some(
          (event) =>
            event.type === 'turn.completed' ||
            event.type === 'turn.failed' ||
            event.type === 'turn.cancelled' ||
            event.type === 'session.status' ||
            event.type === 'session.harness_switched',
        );
        if (needsSessionRefresh) {
          void daemonApi
            .getSession(id)
            .then((detail) => {
              if (!current()) return;
              store.setState((state) => ({
                sessions: state.sessions.map((item) =>
                  item.id === id && detail.session.lastSeq >= item.lastSeq ? detail.session : item,
                ),
              }));
            })
            .catch(() => {
              if (contextIdentityToVerify === requestedContextIdentityRefresh) requestedContextIdentityRefresh = undefined;
            });
        }
        if (ready.some(({ type }) => type === 'turn.completed' || type === 'turn.failed' || type === 'turn.cancelled')) {
          void store.getState().refreshTurnItems(id);
        }
      };

      const flushFrameBuffer = () => {
        cancelFrameFlush();
        if (!frameBuffer.length || !current()) {
          frameBuffer = [];
          frameBufferEnqueuedAt = 0;
          return;
        }
        const toCommit = frameBuffer;
        const backlogMs = frameBufferEnqueuedAt ? Math.max(0, Date.now() - frameBufferEnqueuedAt) : 0;
        frameBuffer = [];
        frameBufferEnqueuedAt = 0;
        frontendPerfDiagnostics.recordPluginQueue(pending.size, backlogMs, toCommit.length);
        commitReadyEvents(toCommit);
      };

      const scheduleFrameFlush = () => {
        if (rafFlushId !== null || fallbackFlushTimer !== undefined) return;
        if (typeof requestAnimationFrame === 'function' && typeof document !== 'undefined' && document.visibilityState !== 'hidden') {
          rafFlushId = requestAnimationFrame(() => {
            rafFlushId = null;
            flushFrameBuffer();
          });
          // Safety net in case RAF is throttled in hidden Electron window
          frontendPerfDiagnostics.adjustPluginTimer(1);
          fallbackFlushTimer = setTimeout(() => {
            fallbackFlushTimer = undefined;
            frontendPerfDiagnostics.adjustPluginTimer(-1);
            flushFrameBuffer();
          }, 24);
        } else {
          flushFrameBuffer();
        }
      };

      const append = (events: CanonicalEvent[], immediate = false) => {
        for (const event of events) {
          if (event.seq > cursor && event.sessionId === id) pending.set(event.seq, event);
        }
        const ready: CanonicalEvent[] = [];
        while (pending.has(cursor + 1)) {
          ready.push(pending.get(++cursor)!);
          pending.delete(cursor);
        }
        if (!ready.length || !current()) return;
        let hasFirstAssistantDelta = false;
        for (const ev of ready) {
          if (ev.type === 'message.assistant.delta') {
            const turnKey = ev.turnId ?? '__default__';
            if (!seenAssistantTurns.has(turnKey)) {
              if (seenAssistantTurns.size >= 512) seenAssistantTurns.clear();
              seenAssistantTurns.add(turnKey);
              hasFirstAssistantDelta = true;
            }
          }
        }
        const now = Date.now();
        // Leading-edge immediate commit when idle or on the very first assistant delta of a turn
        // so first-segment visibility doesn't wait an extra 16-24ms RAF cycle.
        const leadingEdge = !frameBuffer.length && (hasFirstAssistantDelta || now - lastFrameCommitAt >= 16);
        if (immediate || leadingEdge) {
          flushFrameBuffer();
          frontendPerfDiagnostics.recordPluginQueue(pending.size, 0, ready.length);
          commitReadyEvents(ready);
          return;
        }
        if (!frameBuffer.length) frameBufferEnqueuedAt = now;
        frameBuffer.push(...ready);
        frontendPerfDiagnostics.recordPluginQueue(frameBuffer.length + pending.size);
        scheduleFrameFlush();
      };

      const sync = (): Promise<void> =>
        (syncing ??= (async () => {
          const info = await data('getStreamInfo', []);
          if (!current()) return;
          const nextStream = JSON.stringify([info.stream.providerInstanceId, info.stream.streamId, info.stream.runId]);
          if (stream && nextStream !== stream) {
            cursor = 0;
            earliestLoadedSeq = 0;
            hasEarlierHistory = false;
            pending.clear();
            cancelFrameFlush();
            frameBuffer = [];
            frameBufferEnqueuedAt = 0;
            store.setState((state) => ({
              eventsBySession: { ...state.eventsBySession, [id]: [] },
              eventChunksBySession: { ...state.eventChunksBySession, [id]: [] },
            }));
          }
          stream = nextStream;
          const detail = await data('getSession', [{ sessionId: id }]);
          const boundary = detail.session?.lastSeq ?? 0;

          if (cursor === 0 && boundary > INITIAL_TAIL_EVENTS) {
            // Snapshot-boundary tail pagination: load only the latest tail window first (covering recent turns even if
            // trailing metadata events exist), then stitch seamlessly with live stream > boundary.
            const page = await data('listEvents', [
              {
                sessionId: id,
                throughSeq: boundary,
                beforeSeq: boundary + 1,
                tail: true,
                minTurnEvents: 160,
                limit: INITIAL_TAIL_EVENTS,
              },
            ]);
            if (!current()) return;
            const pageEvents = (page.events ?? []) as CanonicalEvent[];
            if (pageEvents.length > 0) {
              const firstSeq = pageEvents[0]!.seq;
              const lastSeq = pageEvents[pageEvents.length - 1]!.seq;
              // Ensure provider honored tail pagination cleanly; otherwise fall back to forward pagination
              if (lastSeq >= boundary || page.earliestSeq !== undefined) {
                earliestLoadedSeq = firstSeq;
                hasEarlierHistory = page.hasEarlier ?? firstSeq > 1;
                cursor = firstSeq - 1;
                store.setState((state) => ({
                  historyMetaBySession: {
                    ...state.historyMetaBySession,
                    [id]: {
                      earliestSeq: earliestLoadedSeq,
                      hasEarlier: hasEarlierHistory,
                      loadingEarlier: false,
                      totalBoundarySeq: boundary,
                    },
                  },
                }));
                append(pageEvents, true);
                // If somehow boundary > lastSeq, catch up the tiny remaining gap
                let afterSeq = cursor;
                const extra: CanonicalEvent[] = [];
                while (afterSeq < boundary && current()) {
                  const gapPage = await data('listEvents', [
                    { sessionId: id, afterSeq, throughSeq: boundary, limit: 1000 },
                  ]);
                  if (!gapPage.events.length) break;
                  extra.push(...gapPage.events);
                  const next = gapPage.events.at(-1).seq;
                  if (next <= afterSeq) break;
                  afterSeq = next;
                }
                if (extra.length && current()) append(extra, true);
                return;
              }
            }
          }

          let afterSeq = cursor;
          const history: CanonicalEvent[] = [];
          while (afterSeq < boundary && current()) {
            const page = await data('listEvents', [
              { sessionId: id, afterSeq, throughSeq: boundary, limit: 1000 },
            ]);
            if (!page.events.length) throw new Error(`事件存在间隙: ${afterSeq}/${boundary}`);
            history.push(...page.events);
            const next = page.events.at(-1).seq;
            if (next <= afterSeq) throw new Error('事件游标没有前进');
            afterSeq = next;
          }
          if (!current()) return;
          if (history.length > 0 && earliestLoadedSeq === 0) {
            earliestLoadedSeq = history[0]!.seq;
            hasEarlierHistory = earliestLoadedSeq > 1;
            store.setState((state) => ({
              historyMetaBySession: {
                ...state.historyMetaBySession,
                [id]: {
                  earliestSeq: earliestLoadedSeq,
                  hasEarlier: hasEarlierHistory,
                  loadingEarlier: false,
                  totalBoundarySeq: boundary,
                },
              },
            }));
          }
          append(history, true);
        })().finally(() => {
          syncing = undefined;
        }));

      activeEarlierLoader = async (targetSessionId: string): Promise<boolean> => {
        if (!current() || targetSessionId !== id || !hasEarlierHistory || loadingEarlier || earliestLoadedSeq <= 1) {
          return false;
        }
        loadingEarlier = true;
        store.setState((state) => ({
          historyMetaBySession: {
            ...state.historyMetaBySession,
            [id]: {
              ...(state.historyMetaBySession[id] ?? {
                earliestSeq: earliestLoadedSeq,
                hasEarlier: hasEarlierHistory,
                totalBoundarySeq: cursor,
              }),
              loadingEarlier: true,
            },
          },
        }));
        try {
          const page = await data('listEvents', [
            { sessionId: id, beforeSeq: earliestLoadedSeq, tail: true, limit: EARLIER_PAGE_EVENTS },
          ]);
          if (!current()) return false;
          const older = ((page.events ?? []) as CanonicalEvent[]).filter(
            (ev) => ev.sessionId === id && ev.seq < earliestLoadedSeq,
          );
          if (!older.length) {
            hasEarlierHistory = false;
          } else {
            earliestLoadedSeq = older[0]!.seq;
            hasEarlierHistory = page.hasEarlier ?? earliestLoadedSeq > 1;
            store.setState((state) => {
              const existing = state.eventsBySession[id] ?? [];
              return {
                eventChunksBySession: {
                  ...state.eventChunksBySession,
                  [id]: prependToChunks(older, state.eventChunksBySession?.[id]),
                },
                eventsBySession: {
                  ...state.eventsBySession,
                  [id]: older.concat(existing),
                },
              };
            });
          }
          store.setState((state) => ({
            historyMetaBySession: {
              ...state.historyMetaBySession,
              [id]: {
                earliestSeq: earliestLoadedSeq,
                hasEarlier: hasEarlierHistory,
                loadingEarlier: false,
                totalBoundarySeq: state.historyMetaBySession[id]?.totalBoundarySeq ?? cursor,
              },
            },
          }));
          return older.length > 0;
        } catch {
          if (current()) {
            store.setState((state) => ({
              historyMetaBySession: {
                ...state.historyMetaBySession,
                [id]: {
                  ...(state.historyMetaBySession[id] ?? {
                    earliestSeq: earliestLoadedSeq,
                    hasEarlier: hasEarlierHistory,
                    totalBoundarySeq: cursor,
                  }),
                  loadingEarlier: false,
                },
              },
            }));
          }
          return false;
        } finally {
          loadingEarlier = false;
        }
      };

      let subscribed = false;
      let syncingHistory = false;
      let syncAgain = false;

      function requestSync(followUp = false) {
        if (!current() || !subscribed) return;
        if (syncingHistory) {
          syncAgain ||= followUp;
          return;
        }
        clearRetryTimer();
        syncingHistory = true;
        void sync()
          .then(() => {
            if (!current()) return;
            retryDelay = SYNC_RETRY_INITIAL_MS;
            if (store.getState().chatSyncIssue?.sessionId === id) store.setState({ chatSyncIssue: undefined });
            if (!loading) return;

            // Preserve subscribe-before-snapshot and deduplicate by sequence
            // even if a transient failure required multiple snapshot attempts.
            loading = false;
            const initial = queued;
            queued = [];
            for (const batch of initial) consume(batch);
            if (overflowed) {
              overflowed = false;
              syncAgain = true;
            }
            void store.getState().refreshTurnItems(id);
            void store.getState().refreshContextPreview(id);
          })
          .catch((error) => {
            syncAgain = false;
            reportSyncError(error, requestSync);
          })
          .finally(() => {
            syncingHistory = false;
            if (syncAgain && current()) {
              syncAgain = false;
              requestSync();
            }
          });
      }

      const consume = (batch: ServiceBatch) => {
        if (!current()) return;
        const pluginReceivedAt = Date.now();
        if (batch.reset) {
          if (subscribed) requestSync(true);
          if (!batch.events.length) return;
        }
        if (loading) {
          if (queued.length < 512) queued.push(batch);
          else {
            queued = [];
            overflowed = true;
          }
          frontendPerfDiagnostics.recordPluginQueue(queued.length);
          return;
        }
        if (typeof window !== 'undefined' && (window as unknown as { __HM_REPLAY_BATCH_HOOK__?: (b: ServiceBatch, at: number) => void }).__HM_REPLAY_BATCH_HOOK__) {
          (window as unknown as { __HM_REPLAY_BATCH_HOOK__: (b: ServiceBatch, at: number) => void }).__HM_REPLAY_BATCH_HOOK__(batch, pluginReceivedAt);
        }
        const events = batch.events.flatMap(({ payload }) =>
          payload.sessionId === id && Array.isArray(payload.events) ? payload.events : [],
        ) as CanonicalEvent[];
        if (!events.length) return;
        append(events);
        if (pending.size && retryTimer === undefined) requestSync(true);
      };

      const release = await activeBridge.services.subscribe(
        { contract: 'session.data.v1', instanceId: provider, filter: { sessionId: id }, signal },
        consume,
      );
      if (!current()) {
        release();
        return;
      }
      releaseFeed = release;
      subscribed = true;
      requestSync();
    } catch (error) {
      reportSyncError(error, () => { void updateContext(session, true); });
    }
  };

  const handleShellPatch = (patch: Record<string, unknown>) => {
    const { selectedSessionId: _selected, ...rest } = patch;
    const reconnected = rest.connected === true && !store.getState().connected;
    store.setState(rest as Partial<AppState>);
    if (reconnected) {
      persistence.retryFailed();
      store.getState().chatSyncIssue?.retry();
    }
    if (
      patch.workspaceBindingsByWorkspace ||
      patch.sessionBindingsBySession ||
      patch.compositionBindings ||
      patch.plugins
    ) {
      const currentSession = activeBridge.session;
      if (!currentSession || !activeDataProvider) return;
      const generation = epoch;
      // Only re-sync if the resolved session.data.v1 provider instance actually changed.
      void activeBridge
        .call<any>('services.resolve', {
          contract: 'session.data.v1',
          sessionId: currentSession.id,
          workspaceId: currentSession.workspaceId,
        })
        .then((res) => {
          if (disposed || generation !== epoch || !activeDataProvider) return;
          const nextProvider = res?.status === 'ready' ? res.instanceId : '';
          if (nextProvider !== activeDataProvider) void updateContext(activeBridge.session, true);
        })
        .catch(() => {});
    }
  };

  const handleCommandOutput = (frame: Extract<WsServerFrame, { op: 'command_output' }>) => {
    const key = `${frame.sessionId}::${frame.toolCallId}`;
    store.setState((state) => ({
      liveCommandOutputByKey: {
        ...state.liveCommandOutputByKey,
        [key]: {
          text: frame.snapshot ? frame.chunk : (state.liveCommandOutputByKey[key]?.text ?? '') + frame.chunk,
          done: Boolean(frame.done),
          updatedAt: frame.timestamp,
        },
      },
    }));
  };

  const releaseContext = activeBridge.onContext((session) => {
    void updateContext(session);
  });

  let releaseShell: (() => void) | undefined;
  let releaseOutput: (() => void) | undefined;
  let onMessage: ((event: MessageEvent) => void) | undefined;

  if (typeof activeBridge.onShellState === 'function') {
    releaseShell = activeBridge.onShellState(handleShellPatch);
    releaseOutput = activeBridge.onCommandOutput?.(handleCommandOutput);
  } else if (typeof window !== 'undefined') {
    onMessage = (event: MessageEvent) => {
      if (event.source !== parent || event.data?.runId !== activeBridge.runId) return;
      if (event.data.type === 'hm:shell:state') handleShellPatch(event.data.patch);
      if (event.data.type === 'hm:output') handleCommandOutput(event.data.frame);
    };
    window.addEventListener('message', onMessage);
  }

  void updateContext(activeBridge.session);

  return () => {
    releaseTimeline();
    persistence.dispose();
    clearRetryTimer();
    cancelFrameFlush();
    disposed = true;
    ++epoch;
    scopeAbort?.abort();
    activeEarlierLoader = undefined;
    releaseFeed?.();
    releaseView?.();
    releaseContext();
    releaseStore();
    releaseShell?.();
    releaseOutput?.();
    if (onMessage && typeof window !== 'undefined') {
      window.removeEventListener('message', onMessage);
    }
  };
}

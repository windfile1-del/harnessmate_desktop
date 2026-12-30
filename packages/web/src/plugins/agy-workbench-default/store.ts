import type {
  AgyAuthState,
  ApprovalRequest,
  Session,
} from '@harnessmate/protocol';
import { create } from 'zustand';
import {
  DEFAULT_WORKBENCH_ROUTE,
  type WorkbenchRouteState,
} from '../../components/agy/native/shared/workbench-registry';
import {
  applyNativeEventBatch,
  createNativeIdempotencyKey,
  defaultNativeTransport,
  NativeClientError,
  type ActivityId,
  type CapabilityDescriptor,
  type NativeAgentId,
  type NativeCanonicalEvent,
  type NativeCommandSubmitRequest,
  type NativeControlRequest,
  type NativeFeedSyncState,
  type NativeRuntimeProjection,
  type NativeRuntimeTransport,
  type NativeTimelinePageResponse,
  type NativeWorkflowResourcePageResponse,
  type RuntimeBinding,
  type WorkflowId,
} from '../../lib/native-client';
import type { AppState, NativeSessionRuntimeSlice, ToastNotice } from '../../stores/app-store';

export interface WorkbenchBridge {
  instanceId: string;
  slotId: string;
  slot: string;
  session: Session | null;
  props: Record<string, unknown>;
  call<T = unknown>(method: string, params?: unknown): Promise<T>;
  onContext(listener: (session: Session | null, props: Record<string, unknown>) => void): () => void;
  services: {
    call(contract: string, method: string, args: unknown[], options?: unknown): Promise<{ value: unknown }>;
    subscribe(
      options: unknown,
      listener: (batch: { reset?: boolean; events: Array<{ payload: Record<string, unknown> }> }) => void,
    ): Promise<() => void>;
  };
}

export const workbenchBridge = (
  typeof window !== 'undefined'
    ? (window as unknown as { harnessMate?: WorkbenchBridge }).harnessMate
    : undefined
);

function createEmptyNativeSlice(): NativeSessionRuntimeSlice {
  return {
    projection: null,
    capabilities: [],
    syncState: {
      phase: 'idle',
      resyncCount: 0,
      droppedStaleEvents: 0,
      lastError: null,
      lastSyncedAt: null,
    },
    route: { ...DEFAULT_WORKBENCH_ROUTE, surface: 'runtime' },
    selectedModeId: 'normal',
    commandSubmission: null,
  };
}

async function callAgyRuntime<T>(
  method: string,
  input: Record<string, unknown>,
  sessionId: string,
): Promise<T> {
  if (!workbenchBridge) {
    throw new NativeClientError('AGY 工作台桥接尚未就绪', 503, 'ENDPOINT_UNAVAILABLE');
  }
  const envelope = (await workbenchBridge.services.call(
    'agy.runtime.v1',
    method,
    [input],
    { sessionId },
  )) as {
    value?: {
      ok?: boolean;
      value?: T & {
        __nativeError?: {
          statusCode?: number;
          code?: string;
          message?: string;
          retryable?: boolean;
          details?: Record<string, string | number | boolean | null>;
        };
      };
      error?: { code?: string; message?: string };
    };
  };
  const payload = envelope?.value;
  if (!payload || payload.ok === false) {
    throw new NativeClientError(
      payload?.error?.message ?? `AGY 运行时调用失败 (${method})`,
      400,
      (payload?.error?.code as never) ?? 'INVALID_REQUEST',
    );
  }
  const value = payload.value;
  if (value && typeof value === 'object' && '__nativeError' in value && value.__nativeError) {
    const ne = value.__nativeError;
    throw new NativeClientError(
      ne.message ?? `AGY 原生操作失败 (${method})`,
      ne.statusCode ?? 400,
      (ne.code as never) ?? 'INVALID_REQUEST',
      { retryable: ne.retryable, details: ne.details },
    );
  }
  return value as T;
}

function createWorkbenchBridgeTransport(): NativeRuntimeTransport {
  return {
    mode: 'http',
    async getSnapshot(sessionId: string, signal?: AbortSignal) {
      if (!workbenchBridge) return defaultNativeTransport.getSnapshot(sessionId, signal);
      const res = await callAgyRuntime<{ snapshot: Awaited<ReturnType<NativeRuntimeTransport['getSnapshot']>> }>(
        'getSnapshot',
        { sessionId },
        sessionId,
      );
      return res.snapshot;
    },
    async getCapabilities(sessionId: string, signal?: AbortSignal) {
      if (!workbenchBridge) return defaultNativeTransport.getCapabilities(sessionId, signal);
      const res = await callAgyRuntime<{ capabilities: Awaited<ReturnType<NativeRuntimeTransport['getCapabilities']>> }>(
        'getCapabilities',
        { sessionId },
        sessionId,
      );
      return res.capabilities;
    },
    async getEvents(sessionId, params, signal) {
      if (!workbenchBridge) return defaultNativeTransport.getEvents(sessionId, params, signal);
      return callAgyRuntime<Awaited<ReturnType<NativeRuntimeTransport['getEvents']>>>(
        'readEvents',
        {
          sessionId,
          afterSeq: params.afterSeq,
          ...(params.limit !== undefined ? { limit: params.limit } : {}),
          ...(params.cursor ? { cursor: params.cursor } : {}),
          ...(params.generation ? { generation: params.generation } : {}),
        },
        sessionId,
      );
    },
    async getActivityTimeline(
      sessionId: string,
      activityId: ActivityId,
      params?: { pageToken?: string | null; limit?: number },
      signal?: AbortSignal,
    ): Promise<NativeTimelinePageResponse> {
      if (!workbenchBridge) {
        return defaultNativeTransport.getActivityTimeline(sessionId, activityId, params, signal);
      }
      return callAgyRuntime<NativeTimelinePageResponse>(
        'readTimeline',
        {
          sessionId,
          scopeKind: 'activity',
          scopeId: activityId,
          ...(params?.pageToken ? { pageToken: params.pageToken } : {}),
          ...(params?.limit !== undefined ? { limit: params.limit } : {}),
        },
        sessionId,
      );
    },
    async getAgentTimeline(
      sessionId: string,
      agentId: NativeAgentId,
      params?: { pageToken?: string | null; limit?: number },
      signal?: AbortSignal,
    ): Promise<NativeTimelinePageResponse> {
      if (!workbenchBridge) {
        return defaultNativeTransport.getAgentTimeline(sessionId, agentId, params, signal);
      }
      return callAgyRuntime<NativeTimelinePageResponse>(
        'readTimeline',
        {
          sessionId,
          scopeKind: 'agent',
          scopeId: agentId,
          ...(params?.pageToken ? { pageToken: params.pageToken } : {}),
          ...(params?.limit !== undefined ? { limit: params.limit } : {}),
        },
        sessionId,
      );
    },
    async getWorkflowResource(
      sessionId: string,
      workflowId: WorkflowId,
      resource: string,
      params?: { pageToken?: string | null; limit?: number },
      signal?: AbortSignal,
    ): Promise<NativeWorkflowResourcePageResponse> {
      if (!workbenchBridge) {
        return defaultNativeTransport.getWorkflowResource(sessionId, workflowId, resource, params, signal);
      }
      return callAgyRuntime<NativeWorkflowResourcePageResponse>(
        'readWorkflowResource',
        {
          sessionId,
          workflowId,
          resource,
          ...(params?.pageToken ? { pageToken: params.pageToken } : {}),
          ...(params?.limit !== undefined ? { limit: params.limit } : {}),
        },
        sessionId,
      );
    },
    async submitCommand(sessionId: string, body: NativeCommandSubmitRequest, signal?: AbortSignal) {
      if (!workbenchBridge) return defaultNativeTransport.submitCommand(sessionId, body, signal);
      const res = await callAgyRuntime<{ body: Awaited<ReturnType<NativeRuntimeTransport['submitCommand']>> }>(
        'submitCommand',
        { sessionId, body },
        sessionId,
      );
      return res.body;
    },
    async dispatchControl(sessionId: string, body: NativeControlRequest, signal?: AbortSignal) {
      if (!workbenchBridge) return defaultNativeTransport.dispatchControl(sessionId, body, signal);
      const res = await callAgyRuntime<{ body: Awaited<ReturnType<NativeRuntimeTransport['dispatchControl']>> }>(
        'dispatchControl',
        { sessionId, body },
        sessionId,
      );
      return res.body;
    },
    async resolveNativeRequest(sessionId, approvalId, req, signal) {
      if (!workbenchBridge) {
        return defaultNativeTransport.resolveNativeRequest(sessionId, approvalId, req, signal);
      }
      const res = await callAgyRuntime<{ body: Awaited<ReturnType<NativeRuntimeTransport['resolveNativeRequest']>> }>(
        'resolveNativeRequest',
        { sessionId, requestId: approvalId, body: req },
        sessionId,
      );
      return res.body;
    },
  };
}

let activeTransport: NativeRuntimeTransport = createWorkbenchBridgeTransport();
const sourceId =
  typeof crypto !== 'undefined' && crypto.randomUUID ? crypto.randomUUID() : `wb-${Date.now()}`;

/**
 * Plugin-owned AGY workbench store. Never shares or imports the host Zustand instance.
 */
type WorkbenchState = AppState & { pendingApprovals: ApprovalRequest[] };
export const useAppStore = create<WorkbenchState>((set, get) => {
  const pushToast = (toast: Omit<ToastNotice, 'id'>) => {
    const id = `wb-toast-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    set((state) => ({ toasts: [...(state.toasts ?? []), { ...toast, id }].slice(-5) }));
    void workbenchBridge?.call('ui.toast', toast).catch(() => {});
  };

  const persistRoute = async (sessionId: string, route: WorkbenchRouteState) => {
    if (!workbenchBridge) return;
    try {
      await workbenchBridge.services.call(
        'agy.workbench.v1',
        'writeWorkbenchState',
        [{ sessionId, patch: route, sourceId }],
        { instanceId: workbenchBridge.instanceId, sessionId },
      );
    } catch {
      // Ignore persistence errors during unmount
    }
  };

  const state: Partial<WorkbenchState> = {
    sessions: [],
    workspaces: [],
    harnesses: [],
    pendingApprovals: [],
    plugins: [],
    selectedSessionId: null,
    selectedWorkspaceId: null,
    agyAuthStates: {},
    agyNativeWorkbenchEnabled: true,
    nativeRuntimeBySession: {},
    toasts: [],
    pushToast,
    setAgyNativeWorkbenchEnabled: (enabled: boolean) => set({ agyNativeWorkbenchEnabled: enabled }),
    setNativeTransport: (transport: NativeRuntimeTransport | null) => {
      activeTransport = transport ?? createWorkbenchBridgeTransport();
    },
    setNativeWorkbenchRoute: (sessionId: string, patch: Partial<WorkbenchRouteState>) => {
      set((cur) => {
        const prev = cur.nativeRuntimeBySession[sessionId] ?? createEmptyNativeSlice();
        const nextRoute: WorkbenchRouteState = { ...prev.route, ...patch };
        void persistRoute(sessionId, nextRoute);
        return {
          nativeRuntimeBySession: {
            ...cur.nativeRuntimeBySession,
            [sessionId]: { ...prev, route: nextRoute },
          },
        };
      });
    },
    setNativeAgentMode: (sessionId: string, modeId: string) => {
      set((cur) => {
        const prev = cur.nativeRuntimeBySession[sessionId] ?? createEmptyNativeSlice();
        return {
          nativeRuntimeBySession: {
            ...cur.nativeRuntimeBySession,
            [sessionId]: { ...prev, selectedModeId: modeId },
          },
        };
      });
    },
    ingestNativeProjectionFixture: (
      sessionId: string,
      projection: NativeRuntimeProjection,
      capabilities: readonly CapabilityDescriptor[] = [],
    ) => {
      set((cur) => {
        const prev = cur.nativeRuntimeBySession[sessionId] ?? createEmptyNativeSlice();
        return {
          nativeRuntimeBySession: {
            ...cur.nativeRuntimeBySession,
            [sessionId]: {
              ...prev,
              projection,
              capabilities: [...capabilities],
              syncState: {
                phase: 'live',
                resyncCount: prev.syncState.resyncCount,
                droppedStaleEvents: prev.syncState.droppedStaleEvents,
                lastError: null,
                lastSyncedAt: Date.now(),
              },
            },
          },
        };
      });
    },
    clearNativeSessionState: (sessionId: string) => {
      set((cur) => {
        const next = { ...cur.nativeRuntimeBySession };
        delete next[sessionId];
        return { nativeRuntimeBySession: next };
      });
    },
    hydrateNativeRuntime: async (sessionId: string) => {
      try {
        const [snapRes, capRes] = await Promise.all([
          activeTransport.getSnapshot(sessionId),
          activeTransport.getCapabilities(sessionId),
        ]);
        set((cur) => {
          const prev = cur.nativeRuntimeBySession[sessionId] ?? createEmptyNativeSlice();
          const projection: NativeRuntimeProjection = snapRes.projection;
          const capabilities: CapabilityDescriptor[] = capRes.descriptors;
          const syncState: NativeFeedSyncState = {
            phase: 'live',
            resyncCount: prev.syncState.resyncCount,
            droppedStaleEvents: prev.syncState.droppedStaleEvents,
            lastError: null,
            lastSyncedAt: Date.now(),
          };
          return {
            nativeRuntimeBySession: {
              ...cur.nativeRuntimeBySession,
              [sessionId]: {
                ...prev,
                projection,
                capabilities,
                syncState,
              },
            },
          };
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        set((cur) => {
          const prev = cur.nativeRuntimeBySession[sessionId] ?? createEmptyNativeSlice();
          return {
            nativeRuntimeBySession: {
              ...cur.nativeRuntimeBySession,
              [sessionId]: {
                ...prev,
                syncState: { ...prev.syncState, phase: 'error', lastError: msg },
              },
            },
          };
        });
      }
    },
    applyNativeEvents: (sessionId: string, events: readonly NativeCanonicalEvent[]) => {
      if (!events.length) return;
      set((cur) => {
        const prev = cur.nativeRuntimeBySession[sessionId];
        if (!prev?.projection) return cur;
        const applied = applyNativeEventBatch(prev.projection, events);
        return {
          nativeRuntimeBySession: {
            ...cur.nativeRuntimeBySession,
            [sessionId]: {
              ...prev,
              projection: applied.projection,
              syncState: {
                ...prev.syncState,
                droppedStaleEvents:
                  prev.syncState.droppedStaleEvents + applied.droppedStaleGenerationCount,
                lastSyncedAt: Date.now(),
              },
            },
          },
        };
      });
    },
    submitNativeCommand: async (sessionId, req) => {
      const slice = get().nativeRuntimeBySession[sessionId];
      const binding = req.expectedBinding ?? slice?.projection?.binding;
      if (!binding) return false;
      const idempotencyKey =
        req.idempotencyKey ?? createNativeIdempotencyKey('cmd', `${req.capabilityId}_${req.actionKey}`);
      const body: NativeCommandSubmitRequest = {
        bindingGeneration: binding.generation,
        catalogRevision: req.expectedCapabilitiesRevision ?? slice?.projection?.capabilitiesRevision ?? 0,
        idempotencyKey,
        capabilityId: req.capabilityId,
        actionKey: req.actionKey,
        args: req.args,
      };
      try {
        await activeTransport.submitCommand(sessionId, body);
        await get().hydrateNativeRuntime(sessionId);
        return true;
      } catch (err) {
        const msg = err instanceof NativeClientError ? err.message : String(err);
        pushToast({ kind: 'error', title: 'AGY 原生命令失败', body: msg });
        return false;
      }
    },
    dispatchNativeControl: async (sessionId, req) => {
      const slice = get().nativeRuntimeBySession[sessionId];
      const binding = req.expectedBinding ?? slice?.projection?.binding;
      if (!binding) return;
      const idempotencyKey =
        req.idempotencyKey ?? createNativeIdempotencyKey('ctrl', `${req.target.type}_${req.action}`);
      const body: NativeControlRequest = {
        generation: binding.generation,
        idempotencyKey,
        target: req.target,
        action: req.action,
        expectedRevision: req.expectedRevision,
      };
      try {
        await activeTransport.dispatchControl(sessionId, body);
        await get().hydrateNativeRuntime(sessionId);
      } catch (err) {
        const msg = err instanceof NativeClientError ? err.message : String(err);
        pushToast({ kind: 'error', title: 'AGY 原生控制失败', body: msg });
      }
    },
    loadNativeTimeline: (sessionId, scope, pageToken, signal) =>
      scope.kind === 'activity'
        ? activeTransport.getActivityTimeline(sessionId, scope.id as ActivityId, { pageToken }, signal)
        : activeTransport.getAgentTimeline(sessionId, scope.id as NativeAgentId, { pageToken }, signal),
    loadNativeWorkflowResource: (sessionId, workflowId, resource, pageToken, signal) =>
      activeTransport.getWorkflowResource(sessionId, workflowId, resource, { pageToken }, signal),
    switchHarness: async (_sessionId, req) => {
      if (workbenchBridge) {
        await workbenchBridge.call('session.switchHarness', req);
      }
    },
    openInspectorFile: (sessionId: string, path: string, line?: number) => {
      void workbenchBridge?.call('shell.openFile', { sessionId, path, line }).catch(() => {});
      return { opened: true, sessionId, path, line };
    },
    setInspectorOpen: (open) => {
      void workbenchBridge?.call('shell.setInspectorOpen', { open }).catch(() => {});
    },
    setInspectorTab: (tab) => {
      void workbenchBridge?.call('shell.setInspectorTab', { tab }).catch(() => {});
    },
    setDraftText: (text: string) => {
      void workbenchBridge?.call('composer.setDraft', { text }).catch(() => {});
    },
  };

  return state as WorkbenchState;
});

export function startWorkbenchBridgeSync(): () => void {
  if (!workbenchBridge) return () => {};
  let disposed = false;
  let releaseWorkbenchSub: (() => void) | undefined;
  let releaseRuntimeSub: (() => void) | undefined;
  let releaseAccountsSub: (() => void) | undefined;

  let lastContextKey = '';
  const syncContext = async (session: Session | null) => {
    if (disposed) return;
    const contextKey = `${session?.id ?? ''}:${session?.harnessKind ?? ''}:${session?.harnessId ?? ''}`;
    if (contextKey === lastContextKey) return;
    lastContextKey = contextKey;
    try {
      const snap = (await workbenchBridge.call<Partial<WorkbenchState>>('shell.snapshot')) ?? {};
      if (disposed) return;
      useAppStore.setState({
        sessions: snap.sessions ?? [],
        workspaces: snap.workspaces ?? [],
        harnesses: snap.harnesses ?? [],
        pendingApprovals: snap.pendingApprovals ?? [],
        plugins: snap.plugins ?? [],
        agyAuthStates: (snap.agyAuthStates ?? {}) as Record<string, AgyAuthState>,
        selectedSessionId: session?.id ?? null,
        selectedWorkspaceId: session?.workspaceId ?? snap.selectedWorkspaceId ?? null,
      });
    } catch {
      // ignore initial snapshot failures
    }

    if (session && session.harnessKind === 'agy') {
      try {
        const res = (await workbenchBridge.services.call(
          'agy.workbench.v1',
          'readWorkbenchState',
          [{ sessionId: session.id }],
          { instanceId: workbenchBridge.instanceId, sessionId: session.id },
        )) as { value?: { ok?: boolean; value?: { state?: Partial<WorkbenchRouteState> } } };
        const stored = res?.value?.ok ? res.value.value?.state : undefined;
        if (stored && !disposed) {
          useAppStore.setState((cur) => {
            const prev = cur.nativeRuntimeBySession[session.id] ?? createEmptyNativeSlice();
            return {
              nativeRuntimeBySession: {
                ...cur.nativeRuntimeBySession,
                [session.id]: { ...prev, route: { ...prev.route, ...stored } },
              },
            };
          });
        }
      } catch {
        // ignore
      }
      void useAppStore.getState().hydrateNativeRuntime(session.id);
    }
  };

  const unsubContext = workbenchBridge.onContext((session) => {
    void syncContext(session);
  });

  void workbenchBridge.services
    .subscribe({ contract: 'agy.workbench.v1', instanceId: workbenchBridge.instanceId }, (batch) => {
      for (const { payload } of batch.events) {
        if (disposed || payload.sourceId === sourceId) continue;
        const sid = typeof payload.sessionId === 'string' ? payload.sessionId : '';
        const st = payload.state as Partial<WorkbenchRouteState> | undefined;
        if (sid && st) {
          useAppStore.setState((cur) => {
            const prev = cur.nativeRuntimeBySession[sid] ?? createEmptyNativeSlice();
            return {
              nativeRuntimeBySession: {
                ...cur.nativeRuntimeBySession,
                [sid]: { ...prev, route: { ...prev.route, ...st } },
              },
            };
          });
        }
      }
    })
    .then((unsub) => {
      if (disposed) unsub();
      else releaseWorkbenchSub = unsub;
    })
    .catch(() => {});

  void workbenchBridge.services
    .subscribe({ contract: 'agy.runtime.v1' }, (batch) => {
      for (const { payload } of batch.events) {
        if (disposed) continue;
        const sid = typeof payload.sessionId === 'string' ? payload.sessionId : '';
        const ev = payload.nativeEvent as NativeCanonicalEvent | undefined;
        if (sid && ev) {
          useAppStore.getState().applyNativeEvents(sid, [ev]);
        }
      }
    })
    .then((unsub) => {
      if (disposed) unsub();
      else releaseRuntimeSub = unsub;
    })
    .catch(() => {});

  void workbenchBridge.services
    .subscribe({ contract: 'agy.accounts.v1' }, (batch) => {
      for (const { payload } of batch.events) {
        if (disposed) continue;
        const st = payload.state as AgyAuthState | undefined;
        if (st?.instanceId) {
          useAppStore.setState((cur) => ({
            agyAuthStates: { ...cur.agyAuthStates, [st.instanceId]: st },
          }));
        }
      }
    })
    .then((unsub) => {
      if (disposed) unsub();
      else releaseAccountsSub = unsub;
    })
    .catch(() => {});

  void syncContext(workbenchBridge.session);

  return () => {
    disposed = true;
    unsubContext();
    releaseWorkbenchSub?.();
    releaseRuntimeSub?.();
    releaseAccountsSub?.();
  };
}

import { create } from 'zustand';
import type { RuntimeRequestDto, RequestModeReceiptDto, ServiceResolutionV1 } from '@harnessmate/plugin-api';
import type { Session } from '@harnessmate/protocol';

export type RequestViewBridge = {
  readonly slotId?: string;
  session: Session | null;
  call<T = unknown>(method: string, params?: unknown): Promise<T>;
  onContext(fn: (session: Session | null) => void): () => void;
  services: {
    call(contract: string, method: string, args: unknown[], options?: unknown): Promise<{ value: unknown }>;
    subscribe(options: unknown, fn: (batch: unknown) => void): Promise<() => void>;
  };
};
type Bridge = RequestViewBridge;
let activeRequestBridgeOverride: Bridge | undefined;
export function setRequestViewBridge(bridge?: Bridge) {
  activeRequestBridgeOverride = bridge;
}
export function getActiveRequestBridge(): Bridge | undefined {
  return activeRequestBridgeOverride ?? (typeof window === 'undefined' ? undefined : (window as unknown as { harnessMate?: Bridge }).harnessMate);
}
export const requestBridge = typeof window === 'undefined' ? undefined : (window as unknown as { harnessMate?: Bridge }).harnessMate;
export async function requestCall<T>(method: string, input: unknown, active = getActiveRequestBridge()): Promise<T> {
  if (!active) throw new Error('请求插件连接不可用');
  const response = await active.services.call('runtime.requests.v1', method, [input]);
  const result = response.value as { ok: boolean; value: T; error?: { message: string } };
  if (!result?.ok) throw new Error(result?.error?.message ?? '请求服务不可用');
  return result.value;
}
const message = (error: unknown) => error instanceof Error ? error.message : String(error);
const backoff = (failures: number) => Math.min(30_000, 1000 * 2 ** Math.min(failures - 1, 5));
let refreshRevision = 0;
let viewBridge: Bridge | undefined;
export const useRequestViewStore = create<{
  session: Session | null;
  requests: RuntimeRequestDto[];
  mode: RequestModeReceiptDto | null;
  error: string | null;
  modeError: string | null;
  subscriptionError: string | null;
  pushToast: (input: { title: string; body?: string; kind?: string }) => void;
  refresh: () => Promise<void>;
}>((set, get) => ({
  session: requestBridge?.session ?? null, requests: [], mode: null, error: null,
  modeError: null, subscriptionError: null,
  pushToast: input => set({ error: input.body ?? input.title }),
  refresh: async () => {
    const revision = ++refreshRevision;
    const sessionId = get().session?.id;
    const bridge = viewBridge ?? getActiveRequestBridge();
    const current = () => revision === refreshRevision && sessionId === get().session?.id;
    await Promise.all([
      requestCall<{ requests: RuntimeRequestDto[] }>('snapshot', { includeHistory: true }, bridge)
        .then(snapshot => { if (current()) set({ requests: snapshot.requests, error: null }); })
        .catch(error => { if (current()) set({ error: '审批列表未更新，正在重试：' + message(error) }); }),
      sessionId && requestCall<RequestModeReceiptDto | null>('getMode', { sessionId }, bridge)
        .then(mode => { if (current()) set({ mode, modeError: null }); })
        .catch(error => { if (current()) set({ modeError: '审批模式未更新：' + message(error) }); }),
    ]);
  },
}));

export function startRequestView(bridgeOverride?: Bridge) {
  const activeBridge = bridgeOverride ?? getActiveRequestBridge();
  viewBridge = activeBridge;
  let stopped = false;
  let unsubscribe: (() => void) | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let reconnect: ReturnType<typeof setTimeout> | undefined;
  let lastSessionKey = '';
  let inFlight = false;
  let queued = false;
  let failures = 0;
  let subscriptionFailures = 0;
  let subscribedSessionId: string | null | undefined;
  let subscriptionRevision = 0;

  const refresh = () => {
    if (stopped) return;
    if (timer) clearTimeout(timer);
    if (inFlight) { queued = true; return; }
    inFlight = true;
    void useRequestViewStore.getState().refresh().finally(() => {
      inFlight = false;
      if (stopped) return;
      if (queued) { queued = false; refresh(); return; }
      const { error, modeError, requests, subscriptionError } = useRequestViewStore.getState();
      failures = error || modeError ? failures + 1 : 0;
      if (failures || subscriptionError || requests.some(r => r.status === 'pending')) {
        timer = setTimeout(refresh, failures ? backoff(failures) : 2000);
      }
    });
  };

  const syncSubscription = async (sessionId: string | null) => {
    const revision = ++subscriptionRevision;
    if (reconnect) clearTimeout(reconnect);
    unsubscribe?.();
    unsubscribe = undefined;
    try {
      const contract = 'runtime.requests.v1';
      if (!activeBridge) throw new Error('请求插件连接不可用');
      const resolved = await activeBridge.call<ServiceResolutionV1>('services.resolve', { contract, sessionId });
      if (stopped || revision !== subscriptionRevision) return;
      if (resolved.status !== 'ready' || !resolved.instanceId) throw new Error('审批提供方未就绪');
      const dispose = await activeBridge.services.subscribe({
        contract, instanceId: resolved.instanceId, sessionId,
      }, refresh);
      if (stopped || revision !== subscriptionRevision) { dispose(); return; }
      unsubscribe = dispose;
      subscriptionFailures = 0;
      useRequestViewStore.setState({ subscriptionError: null });
      refresh(); // close the snapshot / subscription race
    } catch (error) {
      if (stopped || revision !== subscriptionRevision) return;
      useRequestViewStore.setState({ subscriptionError: '实时更新已中断，正在重连：' + message(error) });
      reconnect = setTimeout(() => void syncSubscription(sessionId), backoff(++subscriptionFailures));
      refresh();
    }
  };

  const syncContext = (session: Session | null) => {
    const nextKey = [session?.id, session?.permissionMode, session?.pendingApprovalCount].join(':');
    if (stopped || nextKey === lastSessionKey) return;
    lastSessionKey = nextKey;
    const id = session?.id ?? null;
    if (subscribedSessionId !== id) {
      ++refreshRevision;
      subscribedSessionId = id;
      subscriptionFailures = failures = 0;
      useRequestViewStore.setState({ session, requests: [], mode: null, modeError: null, error: null, subscriptionError: null });
      void syncSubscription(id);
    } else useRequestViewStore.setState({ session });
    refresh();
  };
  const context = activeBridge?.onContext(syncContext);
  syncContext(activeBridge?.session ?? null);
  return () => {
    stopped = true;
    ++refreshRevision;
    viewBridge = undefined;
    if (timer) clearTimeout(timer);
    if (reconnect) clearTimeout(reconnect);
    unsubscribe?.();
    context?.();
    useRequestViewStore.setState({ requests: [], mode: null, error: null, modeError: null, subscriptionError: null });
  };
}

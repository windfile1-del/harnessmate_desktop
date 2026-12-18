import type { NavigationHandler } from '../../src/kernel/navigation-bus';
import { useAppStore } from '../../src/stores/app-store';

/**
 * Test-only navigation handler exercising NavigationBus against the legacy app-store
 * in historical B1/B2/B5 kernel-bus unit tests. Never imported by production code.
 */
export function createTestShellNavigationHandler(): NavigationHandler {
  return async (req) => {
    const store = useAppStore.getState();
    const ctx = req.context ?? {};
    const { requestId, target } = req;

    if (ctx.signal instanceof AbortSignal && ctx.signal.aborted) {
      return { requestId, status: 'failed', code: 'E_ABORTED' };
    }

    if (target.kind === 'external' && typeof target.uri === 'string') {
      const opener =
        typeof window !== 'undefined'
          ? (window as unknown as { harnessMateBridge?: { openExternal?: (u: string) => Promise<void> | void } })
              .harnessMateBridge?.openExternal
          : undefined;
      if (opener) {
        await opener(target.uri);
        return { requestId, status: 'accepted', placement: 'external' };
      }
      return { requestId, status: 'unavailable', code: 'E_NOT_SUPPORTED' };
    }

    if (target.kind === 'file' && typeof target.uri === 'string') {
      const res = store.navigateToFile({
        path: target.uri,
        line: typeof ctx.line === 'number' ? ctx.line : undefined,
        column: typeof ctx.column === 'number' ? ctx.column : undefined,
        sessionId: typeof ctx.sessionId === 'string' ? ctx.sessionId : undefined,
        workspaceId: typeof ctx.workspaceId === 'string' ? ctx.workspaceId : undefined,
        openInspector: true,
        preserveSession: true,
      });
      if (!res.opened) {
        return {
          requestId,
          status: 'unavailable',
          code: res.errorCode ?? 'E_UNAVAILABLE',
          message: res.message,
        };
      }
      return {
        requestId,
        status: 'accepted',
        placement: req.placement ?? 'side',
        detail: res as unknown as Record<string, unknown>,
      };
    }

    if (target.kind === 'session' && typeof ctx.sessionId === 'string') {
      const sessionId = ctx.sessionId;
      if (!store.sessions.some((s) => s.id === sessionId)) {
        const synced = await store.syncImportedSession(sessionId);
        if (ctx.signal instanceof AbortSignal && ctx.signal.aborted) {
          return { requestId, status: 'failed', code: 'E_ABORTED' };
        }
        if (!synced) {
          return { requestId, status: 'unavailable', code: 'E_NOT_FOUND' };
        }
      }
      store.selectSession(sessionId);
      if (ctx.closeWorkspace !== false) {
        useAppStore.setState({ activePluginPage: null });
      }
      if (typeof ctx.turnId === 'string') {
        store.focusTurn({
          sessionId,
          turnId: ctx.turnId,
          itemId: typeof ctx.itemId === 'string' ? ctx.itemId : undefined,
        });
      }
      return { requestId, status: 'accepted', placement: req.placement ?? 'primary' };
    }

    return { requestId, status: 'unavailable', code: 'E_NOT_SUPPORTED' };
  };
}

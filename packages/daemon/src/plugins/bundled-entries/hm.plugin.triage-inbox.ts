import { PLUGIN_EVENT_VERSION } from '@harnessmate/plugin-api';
import { TRIAGE_INBOX_PLUGIN_ID, type Session, type SessionTriageState, type TriageSnoozeExpired } from '@harnessmate/protocol';
import type { SessionChangeFeedService } from '../../core/session-change-feed.js';
import { TriageInboxService } from '../../core/triage-inbox-service.js';
import { INBOX, SNOOZE } from '../../plugin-host/builtin/session-assistance.js';
import type { HostPluginContext } from '../../plugin-host/runtime/lifecycle.js';
import { requireKernelRuntime } from './_kernel-runtime.js';

export function apply(ctx: HostPluginContext): void {
  const kernel = requireKernelRuntime(ctx, TRIAGE_INBOX_PLUGIN_ID);
  const store = kernel.getStoreView();
  const plugins = kernel.pluginManager;
  const instanceId = ctx.instanceId ?? TRIAGE_INBOX_PLUGIN_ID;

  const selected = (contract: string, session?: Session) =>
    plugins.resolveServiceSelection(contract, {
      sessionId: session?.id,
      workspaceId: session?.workspaceId,
      allowSingleCandidate: true,
    });
  const owns = (contract: string, instId: string, session: Session) => {
    const resolution = selected(contract, session);
    return resolution.status === 'ready' && resolution.instanceId === instId;
  };

  const inboxUpdated = (session: SessionTriageState, event?: TriageSnoozeExpired) => {
    ctx.ws?.broadcastLocal({ op: 'triage_updated', session, ...(event ? { event } : {}) });
    if (event) {
      void plugins.dispatchLifecycleEvent(
        {
          version: PLUGIN_EVENT_VERSION,
          type: event.type,
          sessionId: event.sessionId,
          turnId: null,
          seq: null,
          createdAt: event.createdAt,
          data: { snoozedUntilMs: event.snoozedUntilMs },
        },
        store.getSession(event.sessionId)?.workspaceId,
      );
    }
  };

  const service = new TriageInboxService(
    store,
    inboxUpdated,
    instanceId,
    (session) => owns(INBOX, instanceId, session),
    (session) => selected(SNOOZE, session).status === 'ready',
  );
  ctx.provide('triage-inbox', service);
  ctx.provide(INBOX, {
    list: service.list.bind(service),
    update: service.update.bind(service),
    markViewed: service.markViewed.bind(service),
  });

  ctx.effect(() => {
    let stop: (() => void) | undefined;
    const attach = () => {
      if (stop) return;
      const changes = ctx.host?.get<SessionChangeFeedService>('session.change-feed.internal');
      if (!changes) return;
      stop = service.start(kernel.eventBus, changes);
    };
    attach();
    const unsubSvc = ctx.host?.onServicesChanged(() => attach());
    return () => {
      unsubSvc?.();
      stop?.();
    };
  });
}

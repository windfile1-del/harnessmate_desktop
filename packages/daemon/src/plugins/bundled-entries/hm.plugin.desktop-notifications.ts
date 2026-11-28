import { findSessionWithProvider } from '../../core/session-peer-router.js';
import { NOTIFICATIONS, type SessionNotificationIntent } from '../../plugin-host/builtin/session-assistance.js';
import type { HostPluginContext } from '../../plugin-host/runtime/lifecycle.js';
import { requireKernelRuntime } from './_kernel-runtime.js';

export function apply(ctx: HostPluginContext): void {
  const kernel = requireKernelRuntime(ctx, 'hm.plugin.desktop-notifications');
  const store = kernel.getStoreView();
  ctx.provide(NOTIFICATIONS, {
    plan: async (intent: SessionNotificationIntent) => {
      const session =
        store.getSession(intent.sessionId) ??
        (kernel.pluginManager.hasLoadedRegistry()
          ? (await findSessionWithProvider(kernel.pluginManager, intent.sessionId))?.session
          : undefined);
      if (!session) return null;
      return {
        id: [intent.kind, session.id, intent.identity].join(':'),
        title: intent.kind === 'approval' ? 'HarnessMate 需要审批' : 'HarnessMate 延后提醒',
        body: [session.title, intent.summary].filter(Boolean).join(': '),
      };
    },
  });
}

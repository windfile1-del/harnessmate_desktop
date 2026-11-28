import type { SessionManager } from '../../core/session-manager.js';
import type { HostPluginContext } from '../../plugin-host/runtime/lifecycle.js';
import { createOrchestratorPlugin, ORCHESTRATOR_PLUGIN_ID } from '../orchestrator-default/index.js';
import { requireKernelRuntime } from './_kernel-runtime.js';

export function apply(ctx: HostPluginContext, config: Readonly<Record<string, unknown>>): void {
  const kernel = requireKernelRuntime(ctx, ORCHESTRATOR_PLUGIN_ID);
  const store = kernel.getStoreView();
  const getSm = () => ctx.host?.get<SessionManager>('session.manager.internal');
  const plugin = createOrchestratorPlugin({
    store,
    registry: kernel.registry,
    getPluginManager: () => kernel.pluginManager,
    bridge: {
      emitCanonical: (sessionId, type, payload, turnId) => {
        const sm = getSm();
        if (!sm) throw new Error('Session runtime is unavailable');
        return sm.emitCanonical(sessionId, type, payload, turnId ?? null);
      },
      publishAttention: (item) => kernel.eventBus.publishAttention(item),
      sendTurn: async (sessionId, text, turnOpts) => {
        const sm = getSm();
        if (!sm) throw new Error('Session runtime is unavailable');
        return sm.sendTurn(sessionId, text, undefined, turnOpts);
      },
      interruptSession: async (sessionId) => {
        const sm = getSm();
        if (!sm) throw new Error('Session runtime is unavailable');
        return sm.interruptSession(sessionId);
      },
      disposeSessionHandles: async (sessionId) => {
        const sm = getSm();
        if (!sm) return;
        return sm.disposeSessionHandles(sessionId);
      },
    },
  });
  plugin.apply(ctx, config);
}

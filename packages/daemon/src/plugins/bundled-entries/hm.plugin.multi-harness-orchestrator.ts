import { PluginApiError } from '@harnessmate/plugin-api';
import type { SessionManager } from '../../core/session-manager.js';
import type { HostPluginContext } from '../../plugin-host/runtime/lifecycle.js';
import { createOrchestratorPlugin, ORCHESTRATOR_PLUGIN_ID } from '../orchestrator-default/index.js';
import { requireKernelRuntime } from './_kernel-runtime.js';

export function apply(ctx: HostPluginContext, config: Readonly<Record<string, unknown>>): void {
  if (!ctx.db) {
    throw new PluginApiError('E_SERVICE_UNAVAILABLE', `${ORCHESTRATOR_PLUGIN_ID} requires public ctx.db`);
  }
  const kernel = requireKernelRuntime(ctx, ORCHESTRATOR_PLUGIN_ID);
  const getSm = () => ctx.host?.get<SessionManager>('session.manager.internal');
  let tornDown = false;
  const scopedDb = kernel.kernelDb.createScopedSqlResource(() => {
    if (tornDown) throw new PluginApiError('E_STALE_RUN', `${ORCHESTRATOR_PLUGIN_ID} has been unloaded`);
  });
  const plugin = createOrchestratorPlugin({
    db: scopedDb,
    kernelDb: kernel.kernelDb,
    registry: kernel.registry,
    getPluginManager: () => kernel.pluginManager,
    bridge: {
      async commitCohort(sessionId, payload) {
        const sm = getSm();
        if (!sm) throw new Error('Session runtime is unavailable');
        await sm.emitCanonicalAsync(sessionId, 'subagent.cohort_completed', payload, null);
      },
      emitCanonical: (sessionId, type, payload, turnId) => {
        const sm = getSm();
        if (sm) {
          void sm.emitCanonicalAsync(sessionId, type, payload, turnId ?? null).catch(() => {});
        }
        return { sessionId, seq: 0, turnId: turnId ?? null, type, payload, createdAt: Date.now() };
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
  ctx.effect(() => () => {
    // Allow async onPluginDisabled() DB settlement to complete before fencing stale handles
    setTimeout(() => {
      tornDown = true;
    }, 500).unref();
  });
}

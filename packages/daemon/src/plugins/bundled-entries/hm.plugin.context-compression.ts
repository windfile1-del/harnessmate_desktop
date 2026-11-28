import type { SessionManager } from '../../core/session-manager.js';
import type { HostPluginContext } from '../../plugin-host/runtime/lifecycle.js';
import {
  CONTEXT_COMPRESSION_PLUGIN_ID,
  createContextCompressionPlugin,
} from '../context-compression-default/index.js';
import { requireKernelRuntime } from './_kernel-runtime.js';

export function apply(ctx: HostPluginContext, config: Readonly<Record<string, unknown>>): void {
  const kernel = requireKernelRuntime(ctx, CONTEXT_COMPRESSION_PLUGIN_ID);
  const store = kernel.getStoreView();
  const plugin = createContextCompressionPlugin({
    store,
    registry: kernel.registry,
    emitCanonical: (sessionId, type, payload, turnId) => {
      const sm = ctx.host?.get<SessionManager>('session.manager.internal');
      if (!sm) throw new Error('Session runtime is unavailable');
      return sm.emitCanonical(sessionId, type, payload, turnId ?? null);
    },
    getPluginManager: () => kernel.pluginManager,
  });
  plugin.apply(ctx, config);
}

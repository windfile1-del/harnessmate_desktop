import { PluginApiError } from '@harnessmate/plugin-api';
import type { HostPluginContext } from '../../plugin-host/runtime/lifecycle.js';
import { createRequestsPlugin, REQUESTS_PLUGIN_ID } from '../requests-default/index.js';
import { requireKernelRuntime } from './_kernel-runtime.js';

export function apply(ctx: HostPluginContext, config: Readonly<Record<string, unknown>>): void {
  if (!ctx.db) {
    throw new PluginApiError('E_SERVICE_UNAVAILABLE', `${REQUESTS_PLUGIN_ID} requires public ctx.db`);
  }
  const kernel = requireKernelRuntime(ctx, REQUESTS_PLUGIN_ID);
  let tornDown = false;
  ctx.effect(() => () => {
    tornDown = true;
  });
  const scopedDb = kernel.kernelDb.createScopedSqlResource(() => {
    if (tornDown) throw new PluginApiError('E_STALE_RUN', `${REQUESTS_PLUGIN_ID} has been unloaded`);
  });
  const plugin = createRequestsPlugin({
    db: scopedDb,
    kv: kernel.kernelDb,
    eventBus: kernel.eventBus,
    getPluginManager: () => kernel.pluginManager,
  });
  plugin.apply(ctx, config);
}

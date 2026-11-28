import type { HostPluginContext } from '../../plugin-host/runtime/lifecycle.js';
import { createRequestsPlugin } from '../requests-default/index.js';
import { requireKernelRuntime } from './_kernel-runtime.js';

export function apply(ctx: HostPluginContext, config: Readonly<Record<string, unknown>>): void {
  const kernel = requireKernelRuntime(ctx, 'hm.plugin.approval-center');
  const plugin = createRequestsPlugin({
    store: kernel.getStoreView(),
    eventBus: kernel.eventBus,
    getPluginManager: () => kernel.pluginManager,
  });
  plugin.apply(ctx, config);
}

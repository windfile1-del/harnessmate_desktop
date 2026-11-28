import type { HostPluginContext } from '../../plugin-host/runtime/lifecycle.js';
import { createAcpDriverPlugin, HARNESS_ACP_PLUGIN_ID } from '../harness-acp-default/index.js';
import { requireKernelRuntime } from './_kernel-runtime.js';

export function apply(ctx: HostPluginContext, config: Readonly<Record<string, unknown>>): void {
  const kernel = requireKernelRuntime(ctx, HARNESS_ACP_PLUGIN_ID);
  const plugin = createAcpDriverPlugin({
    registry: kernel.registry,
    config: kernel.config,
  });
  plugin.apply(ctx, config);
}

import type { HostPluginContext } from '../../plugin-host/runtime/lifecycle.js';
import {
  createOpenCodeDriverPlugin,
  HARNESS_OPENCODE_PLUGIN_ID,
} from '../harness-opencode-default/index.js';
import { requireKernelRuntime } from './_kernel-runtime.js';

export function apply(ctx: HostPluginContext, config: Readonly<Record<string, unknown>>): void {
  const kernel = requireKernelRuntime(ctx, HARNESS_OPENCODE_PLUGIN_ID);
  const plugin = createOpenCodeDriverPlugin({
    registry: kernel.registry,
    config: kernel.config,
    overrides: kernel.customAdapters ?? [],
  });
  plugin.apply(ctx, config);
}

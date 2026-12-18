import type { HostPluginContext } from '../../plugin-host/runtime/lifecycle.js';
import {
  createCopilotDriverPlugin,
  HARNESS_COPILOT_PLUGIN_ID,
} from '../harness-copilot-default/index.js';
import { requireKernelRuntime } from './_kernel-runtime.js';

export function apply(ctx: HostPluginContext, config: Readonly<Record<string, unknown>>): void {
  const kernel = requireKernelRuntime(ctx, HARNESS_COPILOT_PLUGIN_ID);
  const plugin = createCopilotDriverPlugin({
    registry: kernel.registry,
    config: kernel.config,
    overrides: kernel.customAdapters ?? [],
  });
  plugin.apply(ctx, config);
}

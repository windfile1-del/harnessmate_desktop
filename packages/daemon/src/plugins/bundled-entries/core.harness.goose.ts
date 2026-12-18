import type { HostPluginContext } from '../../plugin-host/runtime/lifecycle.js';
import {
  createGooseDriverPlugin,
  HARNESS_GOOSE_PLUGIN_ID,
} from '../harness-goose-default/index.js';
import { requireKernelRuntime } from './_kernel-runtime.js';

export function apply(ctx: HostPluginContext, config: Readonly<Record<string, unknown>>): void {
  const kernel = requireKernelRuntime(ctx, HARNESS_GOOSE_PLUGIN_ID);
  const plugin = createGooseDriverPlugin({
    registry: kernel.registry,
    config: kernel.config,
    overrides: kernel.customAdapters ?? [],
  });
  plugin.apply(ctx, config);
}

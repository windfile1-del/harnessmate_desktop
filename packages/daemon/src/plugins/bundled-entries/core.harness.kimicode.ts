import type { HostPluginContext } from '../../plugin-host/runtime/lifecycle.js';
import {
  createKimiCodeDriverPlugin,
  HARNESS_KIMICODE_PLUGIN_ID,
} from '../harness-kimicode-default/index.js';
import { requireKernelRuntime } from './_kernel-runtime.js';

export function apply(ctx: HostPluginContext, config: Readonly<Record<string, unknown>>): void {
  const kernel = requireKernelRuntime(ctx, HARNESS_KIMICODE_PLUGIN_ID);
  const plugin = createKimiCodeDriverPlugin({
    registry: kernel.registry,
    config: kernel.config,
    overrides: kernel.customAdapters ?? [],
  });
  plugin.apply(ctx, config);
}

import type { HostPluginContext } from '../../plugin-host/runtime/lifecycle.js';
import {
  createDeepSeekHarnessDriverPlugin,
  HARNESS_DEEPSEEKHARNESS_PLUGIN_ID,
} from '../harness-deepseekharness-default/index.js';
import { requireKernelRuntime } from './_kernel-runtime.js';

export function apply(ctx: HostPluginContext, config: Readonly<Record<string, unknown>>): void {
  const kernel = requireKernelRuntime(ctx, HARNESS_DEEPSEEKHARNESS_PLUGIN_ID);
  const plugin = createDeepSeekHarnessDriverPlugin({
    registry: kernel.registry,
    config: kernel.config,
    overrides: kernel.customAdapters ?? [],
  });
  plugin.apply(ctx, config);
}

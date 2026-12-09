import type { HostPluginContext } from '../../plugin-host/runtime/lifecycle.js';
import { createCodexDriverPlugin, HARNESS_CODEX_DEFAULT_INSTANCE_ID, HARNESS_CODEX_PLUGIN_ID } from '../harness-codex-default/index.js';
import { registerCodexRuntime } from '../harness-codex-default/runtime-service.js';
import { requireKernelRuntime } from './_kernel-runtime.js';

export function apply(ctx: HostPluginContext, config: Readonly<Record<string, unknown>>): void {
  const kernel = requireKernelRuntime(ctx, HARNESS_CODEX_PLUGIN_ID);
  const plugin = createCodexDriverPlugin({
    registry: kernel.registry,
    config: kernel.config,
    dataDir: kernel.paths.dataDir,
    overrides: kernel.customAdapters ?? [],
  });
  plugin.apply(ctx, config);
  registerCodexRuntime(ctx, kernel, ctx.instanceId ?? HARNESS_CODEX_DEFAULT_INSTANCE_ID);
}

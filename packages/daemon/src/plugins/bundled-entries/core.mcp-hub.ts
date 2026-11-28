import { McpService } from '../../core/mcp-service.js';
import { mcpConfigContract } from '../../plugin-host/builtin/harness-integration.js';
import { registerMcpPage } from '../../plugin-host/builtin/harness-pages.js';
import type { HostPluginContext } from '../../plugin-host/runtime/lifecycle.js';
import { requireKernelRuntime } from './_kernel-runtime.js';

export function apply(ctx: HostPluginContext): void {
  const kernel = requireKernelRuntime(ctx, 'core.mcp-hub');
  const config = new McpService(kernel.registry, kernel.config.binaryOverrides);
  registerMcpPage(ctx, config, () => kernel.pluginManager);
  ctx.provide(mcpConfigContract, {
    list: config.listAllServers.bind(config),
    add: config.addServer.bind(config),
    toggle: config.toggleServer.bind(config),
    remove: config.removeServer.bind(config),
  });
  ctx.effect(() => () => config.stop());
}

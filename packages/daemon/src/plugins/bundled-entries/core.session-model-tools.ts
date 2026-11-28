import { ORCHESTRATOR_PLUGIN_ID } from '../../core/orchestrator-service.js';
import type { SessionManager } from '../../core/session-manager.js';
import { modelToolsContract } from '../../plugin-host/builtin/harness-integration.js';
import type { HostPluginContext } from '../../plugin-host/runtime/lifecycle.js';
import { createDynamicFastifyAdapter } from '../../server/kernel-http-router.js';
import { registerPluginMcp } from '../plugin-mcp.js';
import { requireKernelRuntime } from './_kernel-runtime.js';

export function apply(ctx: HostPluginContext): void {
  const kernel = requireKernelRuntime(ctx, 'core.session-model-tools');
  if (!kernel.pluginCapabilities || !ctx.instanceId) return;
  const router = kernel.pluginCapabilities.createToolRouter(ctx.instanceId);
  ctx.provide(modelToolsContract, router);
  ctx.effect(() => () => router.stop());

  if (ctx.http) {
    // MCP endpoint authenticates via its own per-turn lease bearer token and loopback check
    const dynamicApp = createDynamicFastifyAdapter(ctx.http, 'public');
    registerPluginMcp(dynamicApp, kernel.pluginCapabilities, kernel.getStoreView(), {
      getOrchestrator: () => ctx.host?.get<SessionManager>('session.manager.internal')?.getOrchestratorIfEnabled(),
      isOrchestratorEnabled: () => kernel.pluginManager.isPluginEnabled(ORCHESTRATOR_PLUGIN_ID),
    });
  }
}

import os from 'node:os';
import path from 'node:path';
import type { SessionManager } from '../../core/session-manager.js';
import { NativeWsFeedGateway } from '../../harnesses/agy/native/wiring/ws-feed.js';
import { invalidateAccountUsage } from '../../plugin-host/builtin/harness-integration.js';
import type { HostPluginContext } from '../../plugin-host/runtime/lifecycle.js';
import { createAgyDriverPlugin, HARNESS_AGY_PLUGIN_ID } from '../harness-agy-default/index.js';
import { requireKernelRuntime } from './_kernel-runtime.js';

export function apply(ctx: HostPluginContext, config: Readonly<Record<string, unknown>>): void {
  const kernel = requireKernelRuntime(ctx, HARNESS_AGY_PLUGIN_ID);
  const profilesRootDir =
    kernel.paths.agyProfilesDir ?? path.join(os.homedir(), '.harnessmate-desktop', 'agy-profiles');

  const productionNativeDefaults = !process.env.VITEST
    ? {
        enabled: true,
        nativeLifecycle: true,
        nativePermissions: true,
        nativeCommands: true,
        nativeWorkflowObservation: true,
        nativeTasksObservation: true,
        observatoryTap: true,
        acpV2Preview: false,
      }
    : undefined;

  const plugin = createAgyDriverPlugin({
    kernelDb: kernel.kernelDb,
    registry: kernel.registry,
    config: kernel.config,
    profilesRootDir,
    overrides: kernel.customAdapters ?? [],
    initialNativeFeatureFlags: {
      ...productionNativeDefaults,
      ...kernel.nativeFeatureFlags,
    },
    getSessionManager: () => ctx.host?.get<SessionManager>('session.manager.internal'),
    getPluginManager: () => kernel.pluginManager,
    onConfigSave: kernel.onConfigSave,
    onAuthStateChanged: (state) => {
      ctx.ws?.broadcastLocal({ op: 'agy_auth_state', state });
    },
    onUsageCacheInvalidate: (instanceId) => invalidateAccountUsage(kernel.pluginManager, instanceId),
    getPendingSettlementSink: () =>
      ctx.host?.get<SessionManager>('session.manager.internal')?.createSettlementSink(),
  });
  plugin.apply(ctx, config);

  if (ctx.ws && kernel.auth) {
    const nativeWsGateway = new NativeWsFeedGateway({
      auth: kernel.auth,
      getSessionManager: () => ctx.host?.get<SessionManager>('session.manager.internal'),
      pluginManager: kernel.pluginManager,
      store: kernel.kernelDb,
    });
    ctx.ws.registerUpgradeHandler(
      (url) => nativeWsGateway.canHandlePath(url.pathname),
      (req, socket, head) => {
        nativeWsGateway.handleUpgrade(req, socket, head);
      },
    );
    ctx.effect(() => () => {
      nativeWsGateway.close();
    });
  }
}

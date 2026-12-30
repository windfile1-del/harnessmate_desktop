import { PEER_CONTRACTS, type SessionDataServiceV1 } from '@harnessmate/plugin-api';
import { HarnessWiringService } from '../../core/gateway/harness-wiring.js';
import { LocalGatewayServer } from '../../core/gateway/server.js';
import { GatewayStore } from '../../core/gateway/store.js';
import { UsageService } from '../../core/usage-service.js';
import {
  modelCatalogContract,
  usageContract,
  type ModelCatalog,
  type UsageContract,
} from '../../plugin-host/builtin/harness-integration.js';
import { registerUsagePage } from '../../plugin-host/builtin/harness-pages.js';
import type { HostPluginContext } from '../../plugin-host/runtime/lifecycle.js';
import { requireKernelRuntime } from './_kernel-runtime.js';

export function apply(ctx: HostPluginContext): void {
  const kernel = requireKernelRuntime(ctx, 'core.account-usage');
  const gatewayStore = new GatewayStore(kernel.paths.dataDir);
  const gatewayServer = new LocalGatewayServer(gatewayStore);
  const harnessWiring = new HarnessWiringService(kernel, gatewayStore, gatewayServer);

  const usage = new UsageService(null, kernel.registry, {
    getSessionDataServices: () => {
      const pm = kernel.pluginManager;
      return pm.host
        .listServiceProviders(PEER_CONTRACTS.sessionData)
        .filter((p) => !pm.isInstanceKnownDisabled(p.instanceId))
        .map((p) => pm.host.getServiceByInstance<SessionDataServiceV1>(p.instanceId, PEER_CONTRACTS.sessionData))
        .filter((svc): svc is SessionDataServiceV1 => Boolean(svc));
    },
    getGatewayCalls: (sinceMs) => gatewayStore.readUsageAsLocalCalls(sinceMs),
  });

  registerUsagePage(ctx, usage, () => kernel.pluginManager, {
    store: gatewayStore,
    server: gatewayServer,
    wiring: harnessWiring,
  });

  ctx.provide('usage', usage);
  ctx.provide(usageContract, {
    listAccounts: usage.collectAccountUsage.bind(usage),
    collectInstanceUsage: usage.collectInstanceUsage.bind(usage),
    invalidateCache: usage.invalidateCache.bind(usage),
    getKnownBillingTier: usage.getKnownBillingTier.bind(usage),
  } satisfies UsageContract);
  ctx.provide(modelCatalogContract, {
    async listModels({ harnessInstanceId, refresh }) {
      let info = await kernel.registry.probeInstance(harnessInstanceId, refresh);
      if (!info) return null;
      if (!refresh && info.health === 'ready' && info.models.length === 0) {
        const refreshed = await kernel.registry.probeInstance(harnessInstanceId, true);
        if (refreshed) info = refreshed;
      }
      const { models, defaultModelId, health, healthMessage } = info;
      return { models, defaultModelId, health, healthMessage };
    },
  } satisfies ModelCatalog);

  ctx.effect(() => {
    if (gatewayStore.getServerConfig().enabled) {
      void gatewayServer.start().catch((err) => {
        kernel.report(err);
      });
    }
    const warmTimer = setTimeout(() => {
      usage.prewarmModelCalls();
    }, 1500);
    warmTimer.unref?.();
    return () => {
      clearTimeout(warmTimer);
      usage.dispose();
      void gatewayServer.stop();
    };
  });
}

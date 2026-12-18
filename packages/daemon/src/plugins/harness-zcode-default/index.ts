import { HARNESS_DRIVER_ZCODE_CONTRACT } from '@harnessmate/plugin-api';
import type { DaemonPersistedConfig } from '../../config.js';
import { ZCodeAdapter, type ZCodeTransportMode } from '../../harnesses/zcode-adapter.js';
import type { HarnessRegistry } from '../../harnesses/registry.js';
import type { HarnessAdapter } from '../../harnesses/types.js';
import type { HostPlugin } from '../../plugin-host/runtime/lifecycle.js';
import { createStandardDriverPlugin } from '../harness-driver-factory.js';

export const HARNESS_ZCODE_PLUGIN_ID = 'core.harness.zcode';
export const HARNESS_ZCODE_DEFAULT_INSTANCE_ID = 'harness-zcode';

function normalizeTransport(raw: unknown): ZCodeTransportMode | undefined {
  return raw === 'auto' || raw === 'acp' || raw === 'app-server' ? raw : undefined;
}

export function createZCodeDriverPlugin(params: {
  registry: HarnessRegistry;
  config: DaemonPersistedConfig;
  overrides?: readonly HarnessAdapter[];
}): Omit<HostPlugin, 'id' | 'enabled' | 'revision'> {
  return createStandardDriverPlugin(
    {
      pluginId: HARNESS_ZCODE_PLUGIN_ID,
      defaultInstanceId: HARNESS_ZCODE_DEFAULT_INSTANCE_ID,
      driverId: 'zcode',
      categoryContract: HARNESS_DRIVER_ZCODE_CONTRACT,
      legacyServiceName: 'harness.zcode',
      createPrimaryAdapter: ({ defaultHarnessId, binaryOverride, settings }) =>
        new ZCodeAdapter(binaryOverride, {
          instanceId: defaultHarnessId,
          ...(settings.displayName ? { displayName: settings.displayName } : {}),
          ...(settings.description ? { description: settings.description } : {}),
          ...(normalizeTransport(settings.transport)
            ? { transport: normalizeTransport(settings.transport) }
            : {}),
          ...(Array.isArray(settings.extraArgs) ? { extraArgs: settings.extraArgs } : {}),
          ...(settings.homeDir ? { homeDir: settings.homeDir } : {}),
          ...(settings.continuationKey ? { continuationKey: settings.continuationKey } : {}),
          ...(settings.apiBaseUrl ? { apiBaseUrl: settings.apiBaseUrl } : {}),
          ...(settings.authToken ? { authToken: settings.authToken } : {}),
          ...(settings.envWhitelist ? { envWhitelist: settings.envWhitelist } : {}),
        }),
      createSecondaryAdapter: ({ instance, binaryOverride }) =>
        new ZCodeAdapter(binaryOverride, {
          instanceId: instance.instanceId,
          displayName: instance.displayName,
          description: instance.description,
          extraArgs: instance.extraArgs,
          homeDir: instance.homeDir,
          continuationKey: instance.continuationKey,
          apiBaseUrl: instance.apiBaseUrl,
          authToken: instance.authToken,
          envWhitelist: instance.envWhitelist,
        }),
    },
    params,
  );
}

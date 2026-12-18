import { HARNESS_DRIVER_KIMICODE_CONTRACT } from '@harnessmate/plugin-api';
import type { DaemonPersistedConfig } from '../../config.js';
import { KimiCodeAdapter } from '../../harnesses/kimicode-adapter.js';
import type { HarnessRegistry } from '../../harnesses/registry.js';
import type { HarnessAdapter } from '../../harnesses/types.js';
import type { HostPlugin } from '../../plugin-host/runtime/lifecycle.js';
import { createStandardDriverPlugin } from '../harness-driver-factory.js';

export const HARNESS_KIMICODE_PLUGIN_ID = 'core.harness.kimicode';
export const HARNESS_KIMICODE_DEFAULT_INSTANCE_ID = 'harness-kimicode';

export function createKimiCodeDriverPlugin(params: {
  registry: HarnessRegistry;
  config: DaemonPersistedConfig;
  overrides?: readonly HarnessAdapter[];
}): Omit<HostPlugin, 'id' | 'enabled' | 'revision'> {
  return createStandardDriverPlugin(
    {
      pluginId: HARNESS_KIMICODE_PLUGIN_ID,
      defaultInstanceId: HARNESS_KIMICODE_DEFAULT_INSTANCE_ID,
      driverId: 'kimicode',
      categoryContract: HARNESS_DRIVER_KIMICODE_CONTRACT,
      legacyServiceName: 'harness.kimicode',
      createPrimaryAdapter: ({ defaultHarnessId, binaryOverride, settings }) =>
        new KimiCodeAdapter(binaryOverride, {
          instanceId: defaultHarnessId,
          ...(settings.displayName ? { displayName: settings.displayName } : {}),
          ...(settings.description ? { description: settings.description } : {}),
          ...(Array.isArray(settings.extraArgs) ? { extraArgs: settings.extraArgs } : {}),
          ...(settings.homeDir ? { homeDir: settings.homeDir } : {}),
          ...(settings.continuationKey ? { continuationKey: settings.continuationKey } : {}),
          ...(settings.apiBaseUrl ? { apiBaseUrl: settings.apiBaseUrl } : {}),
          ...(settings.authToken ? { authToken: settings.authToken } : {}),
          ...(settings.envWhitelist ? { envWhitelist: settings.envWhitelist } : {}),
        }),
      createSecondaryAdapter: ({ instance, binaryOverride }) =>
        new KimiCodeAdapter(binaryOverride, {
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

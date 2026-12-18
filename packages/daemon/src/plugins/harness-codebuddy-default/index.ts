import { HARNESS_DRIVER_CODEBUDDY_CONTRACT } from '@harnessmate/plugin-api';
import type { DaemonPersistedConfig } from '../../config.js';
import { CodeBuddyAdapter } from '../../harnesses/codebuddy-adapter.js';
import type { HarnessRegistry } from '../../harnesses/registry.js';
import type { HarnessAdapter } from '../../harnesses/types.js';
import type { HostPlugin } from '../../plugin-host/runtime/lifecycle.js';
import { createStandardDriverPlugin } from '../harness-driver-factory.js';

export const HARNESS_CODEBUDDY_PLUGIN_ID = 'core.harness.codebuddy';
export const HARNESS_CODEBUDDY_DEFAULT_INSTANCE_ID = 'harness-codebuddy';

export function createCodeBuddyDriverPlugin(params: {
  registry: HarnessRegistry;
  config: DaemonPersistedConfig;
  overrides?: readonly HarnessAdapter[];
}): Omit<HostPlugin, 'id' | 'enabled' | 'revision'> {
  return createStandardDriverPlugin(
    {
      pluginId: HARNESS_CODEBUDDY_PLUGIN_ID,
      defaultInstanceId: HARNESS_CODEBUDDY_DEFAULT_INSTANCE_ID,
      driverId: 'codebuddy',
      categoryContract: HARNESS_DRIVER_CODEBUDDY_CONTRACT,
      legacyServiceName: 'harness.codebuddy',
      createPrimaryAdapter: ({ defaultHarnessId, binaryOverride, settings }) =>
        new CodeBuddyAdapter(binaryOverride, {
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
        new CodeBuddyAdapter(binaryOverride, {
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

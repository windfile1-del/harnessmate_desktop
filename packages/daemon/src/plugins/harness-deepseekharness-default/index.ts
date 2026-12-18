import { HARNESS_DRIVER_DEEPSEEKHARNESS_CONTRACT } from '@harnessmate/plugin-api';
import type { DaemonPersistedConfig } from '../../config.js';
import { DeepSeekHarnessAdapter } from '../../harnesses/deepseek-harness-adapter.js';
import type { HarnessRegistry } from '../../harnesses/registry.js';
import type { HarnessAdapter } from '../../harnesses/types.js';
import type { HostPlugin } from '../../plugin-host/runtime/lifecycle.js';
import { createStandardDriverPlugin } from '../harness-driver-factory.js';

export const HARNESS_DEEPSEEKHARNESS_PLUGIN_ID = 'core.harness.deepseekharness';
export const HARNESS_DEEPSEEKHARNESS_DEFAULT_INSTANCE_ID = 'harness-deepseekharness';

export function createDeepSeekHarnessDriverPlugin(params: {
  registry: HarnessRegistry;
  config: DaemonPersistedConfig;
  overrides?: readonly HarnessAdapter[];
}): Omit<HostPlugin, 'id' | 'enabled' | 'revision'> {
  return createStandardDriverPlugin(
    {
      pluginId: HARNESS_DEEPSEEKHARNESS_PLUGIN_ID,
      defaultInstanceId: HARNESS_DEEPSEEKHARNESS_DEFAULT_INSTANCE_ID,
      driverId: 'deepseekharness',
      categoryContract: HARNESS_DRIVER_DEEPSEEKHARNESS_CONTRACT,
      legacyServiceName: 'harness.deepseekharness',
      createPrimaryAdapter: ({ defaultHarnessId, binaryOverride, settings }) =>
        new DeepSeekHarnessAdapter(binaryOverride, {
          instanceId: defaultHarnessId,
          ...(settings.displayName ? { displayName: settings.displayName } : {}),
          ...(settings.description ? { description: settings.description } : {}),
          ...(typeof settings.profile === 'string' ? { profile: settings.profile } : {}),
          ...(Array.isArray(settings.patchPaths)
            ? { patchPaths: settings.patchPaths.filter((p): p is string => typeof p === 'string') }
            : {}),
          ...(Array.isArray(settings.extraArgs) ? { extraArgs: settings.extraArgs } : {}),
          ...(settings.homeDir ? { homeDir: settings.homeDir } : {}),
          ...(settings.continuationKey ? { continuationKey: settings.continuationKey } : {}),
          ...(settings.apiBaseUrl ? { apiBaseUrl: settings.apiBaseUrl } : {}),
          ...(settings.authToken ? { authToken: settings.authToken } : {}),
          ...(settings.envWhitelist ? { envWhitelist: settings.envWhitelist } : {}),
        }),
      createSecondaryAdapter: ({ instance, binaryOverride }) =>
        new DeepSeekHarnessAdapter(binaryOverride, {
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

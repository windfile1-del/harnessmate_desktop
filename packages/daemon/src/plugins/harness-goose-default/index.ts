import { HARNESS_DRIVER_GOOSE_CONTRACT } from '@harnessmate/plugin-api';
import type { DaemonPersistedConfig } from '../../config.js';
import { GooseAdapter } from '../../harnesses/goose-adapter.js';
import type { HarnessRegistry } from '../../harnesses/registry.js';
import type { HarnessAdapter } from '../../harnesses/types.js';
import type { HostPlugin } from '../../plugin-host/runtime/lifecycle.js';
import { createStandardDriverPlugin } from '../harness-driver-factory.js';

export const HARNESS_GOOSE_PLUGIN_ID = 'core.harness.goose';
export const HARNESS_GOOSE_DEFAULT_INSTANCE_ID = 'harness-goose';

export function createGooseDriverPlugin(params: {
  registry: HarnessRegistry;
  config: DaemonPersistedConfig;
  overrides?: readonly HarnessAdapter[];
}): Omit<HostPlugin, 'id' | 'enabled' | 'revision'> {
  return createStandardDriverPlugin(
    {
      pluginId: HARNESS_GOOSE_PLUGIN_ID,
      defaultInstanceId: HARNESS_GOOSE_DEFAULT_INSTANCE_ID,
      driverId: 'goose',
      categoryContract: HARNESS_DRIVER_GOOSE_CONTRACT,
      legacyServiceName: 'harness.goose',
      createPrimaryAdapter: ({ defaultHarnessId, binaryOverride, settings }) => {
        const configDir = typeof settings.configDir === 'string' ? settings.configDir : undefined;
        const provider = typeof settings.provider === 'string' ? settings.provider : undefined;
        const defaultModel = typeof settings.defaultModel === 'string' ? settings.defaultModel : undefined;
        return new GooseAdapter(binaryOverride, {
          instanceId: defaultHarnessId,
          ...(configDir ? { configDir } : {}),
          ...(provider ? { provider } : {}),
          ...(defaultModel ? { defaultModel } : {}),
          ...(settings.displayName ? { displayName: settings.displayName } : {}),
          ...(settings.description ? { description: settings.description } : {}),
          ...(Array.isArray(settings.extraArgs) ? { extraArgs: settings.extraArgs } : {}),
          ...(settings.homeDir ? { homeDir: settings.homeDir } : {}),
          ...(settings.continuationKey ? { continuationKey: settings.continuationKey } : {}),
          ...(settings.envWhitelist ? { envWhitelist: settings.envWhitelist } : {}),
        });
      },
      createSecondaryAdapter: ({ instance, binaryOverride }) =>
        new GooseAdapter(binaryOverride, {
          instanceId: instance.instanceId,
          displayName: instance.displayName,
          description: instance.description,
          extraArgs: instance.extraArgs,
          homeDir: instance.homeDir,
          continuationKey: instance.continuationKey,
          envWhitelist: instance.envWhitelist,
        }),
    },
    params,
  );
}

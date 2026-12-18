import { HARNESS_DRIVER_OPENCODE_CONTRACT } from '@harnessmate/plugin-api';
import type { DaemonPersistedConfig } from '../../config.js';
import { OpenCodeAdapter } from '../../harnesses/opencode-adapter.js';
import type { HarnessRegistry } from '../../harnesses/registry.js';
import type { HarnessAdapter } from '../../harnesses/types.js';
import type { HostPlugin } from '../../plugin-host/runtime/lifecycle.js';
import { createStandardDriverPlugin } from '../harness-driver-factory.js';

export const HARNESS_OPENCODE_PLUGIN_ID = 'core.harness.opencode';
export const HARNESS_OPENCODE_DEFAULT_INSTANCE_ID = 'harness-opencode';

export function createOpenCodeDriverPlugin(params: {
  registry: HarnessRegistry;
  config: DaemonPersistedConfig;
  overrides?: readonly HarnessAdapter[];
}): Omit<HostPlugin, 'id' | 'enabled' | 'revision'> {
  return createStandardDriverPlugin(
    {
      pluginId: HARNESS_OPENCODE_PLUGIN_ID,
      defaultInstanceId: HARNESS_OPENCODE_DEFAULT_INSTANCE_ID,
      driverId: 'opencode',
      categoryContract: HARNESS_DRIVER_OPENCODE_CONTRACT,
      legacyServiceName: 'harness.opencode',
      createPrimaryAdapter: ({ defaultHarnessId, binaryOverride, settings }) => {
        const configFile = typeof settings.configFile === 'string' ? settings.configFile : undefined;
        const configDir = typeof settings.configDir === 'string' ? settings.configDir : undefined;
        return new OpenCodeAdapter(binaryOverride, {
          instanceId: defaultHarnessId,
          ...(configFile ? { configFile } : {}),
          ...(configDir ? { configDir } : {}),
          ...(settings.displayName ? { displayName: settings.displayName } : {}),
          ...(settings.description ? { description: settings.description } : {}),
          ...(Array.isArray(settings.extraArgs) ? { extraArgs: settings.extraArgs } : {}),
          ...(settings.homeDir ? { homeDir: settings.homeDir } : {}),
          ...(settings.continuationKey ? { continuationKey: settings.continuationKey } : {}),
          ...(settings.envWhitelist ? { envWhitelist: settings.envWhitelist } : {}),
        });
      },
      createSecondaryAdapter: ({ instance, binaryOverride }) =>
        new OpenCodeAdapter(binaryOverride, {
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

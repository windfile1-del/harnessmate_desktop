import { HARNESS_DRIVER_COPILOT_CONTRACT } from '@harnessmate/plugin-api';
import type { DaemonPersistedConfig } from '../../config.js';
import { CopilotCliAdapter } from '../../harnesses/copilot-cli-adapter.js';
import type { HarnessRegistry } from '../../harnesses/registry.js';
import type { HarnessAdapter } from '../../harnesses/types.js';
import type { HostPlugin } from '../../plugin-host/runtime/lifecycle.js';
import { createStandardDriverPlugin } from '../harness-driver-factory.js';

export const HARNESS_COPILOT_PLUGIN_ID = 'core.harness.copilot';
export const HARNESS_COPILOT_DEFAULT_INSTANCE_ID = 'harness-copilot';

export function createCopilotDriverPlugin(params: {
  registry: HarnessRegistry;
  config: DaemonPersistedConfig;
  overrides?: readonly HarnessAdapter[];
}): Omit<HostPlugin, 'id' | 'enabled' | 'revision'> {
  return createStandardDriverPlugin(
    {
      pluginId: HARNESS_COPILOT_PLUGIN_ID,
      defaultInstanceId: HARNESS_COPILOT_DEFAULT_INSTANCE_ID,
      driverId: 'copilot',
      categoryContract: HARNESS_DRIVER_COPILOT_CONTRACT,
      legacyServiceName: 'harness.copilot',
      createPrimaryAdapter: ({ defaultHarnessId, binaryOverride, settings }) => {
        const defaultModel = typeof settings.defaultModel === 'string' ? settings.defaultModel : undefined;
        return new CopilotCliAdapter(binaryOverride, {
          instanceId: defaultHarnessId,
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
        new CopilotCliAdapter(binaryOverride, {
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

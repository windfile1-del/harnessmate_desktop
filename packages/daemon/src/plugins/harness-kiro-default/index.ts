import { HARNESS_DRIVER_KIRO_CONTRACT } from '@harnessmate/plugin-api';
import type { DaemonPersistedConfig } from '../../config.js';
import { KiroCliAdapter } from '../../harnesses/kiro-cli-adapter.js';
import type { HarnessRegistry } from '../../harnesses/registry.js';
import type { HarnessAdapter } from '../../harnesses/types.js';
import type { HostPlugin } from '../../plugin-host/runtime/lifecycle.js';
import { createStandardDriverPlugin } from '../harness-driver-factory.js';

export const HARNESS_KIRO_PLUGIN_ID = 'core.harness.kiro';
export const HARNESS_KIRO_DEFAULT_INSTANCE_ID = 'harness-kiro';

export function createKiroDriverPlugin(params: {
  registry: HarnessRegistry;
  config: DaemonPersistedConfig;
  overrides?: readonly HarnessAdapter[];
}): Omit<HostPlugin, 'id' | 'enabled' | 'revision'> {
  return createStandardDriverPlugin(
    {
      pluginId: HARNESS_KIRO_PLUGIN_ID,
      defaultInstanceId: HARNESS_KIRO_DEFAULT_INSTANCE_ID,
      driverId: 'kiro',
      categoryContract: HARNESS_DRIVER_KIRO_CONTRACT,
      legacyServiceName: 'harness.kiro',
      createPrimaryAdapter: ({ defaultHarnessId, binaryOverride, settings }) => {
        const rawEngine = typeof settings.agentEngine === 'string' ? settings.agentEngine : 'auto';
        const agentEngine = rawEngine === 'v3' || rawEngine === 'v2' ? rawEngine : 'auto';
        const agentName = typeof settings.agentName === 'string' ? settings.agentName : undefined;
        return new KiroCliAdapter(binaryOverride, {
          instanceId: defaultHarnessId,
          agentEngine,
          ...(agentName ? { agentName } : {}),
          ...(settings.displayName ? { displayName: settings.displayName } : {}),
          ...(settings.description ? { description: settings.description } : {}),
          ...(Array.isArray(settings.extraArgs) ? { extraArgs: settings.extraArgs } : {}),
          ...(settings.homeDir ? { homeDir: settings.homeDir } : {}),
          ...(settings.continuationKey ? { continuationKey: settings.continuationKey } : {}),
          ...(settings.envWhitelist ? { envWhitelist: settings.envWhitelist } : {}),
        });
      },
      createSecondaryAdapter: ({ instance, binaryOverride }) =>
        new KiroCliAdapter(binaryOverride, {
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

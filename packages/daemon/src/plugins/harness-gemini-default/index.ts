import { HARNESS_DRIVER_GEMINI_CONTRACT } from '@harnessmate/plugin-api';
import type { DaemonPersistedConfig } from '../../config.js';
import { GeminiCliAdapter } from '../../harnesses/gemini-cli-adapter.js';
import type { HarnessRegistry } from '../../harnesses/registry.js';
import type { HarnessAdapter } from '../../harnesses/types.js';
import type { HostPlugin } from '../../plugin-host/runtime/lifecycle.js';
import { createStandardDriverPlugin } from '../harness-driver-factory.js';

export const HARNESS_GEMINI_PLUGIN_ID = 'core.harness.gemini';
export const HARNESS_GEMINI_DEFAULT_INSTANCE_ID = 'harness-gemini';

export function createGeminiDriverPlugin(params: {
  registry: HarnessRegistry;
  config: DaemonPersistedConfig;
  overrides?: readonly HarnessAdapter[];
}): Omit<HostPlugin, 'id' | 'enabled' | 'revision'> {
  return createStandardDriverPlugin(
    {
      pluginId: HARNESS_GEMINI_PLUGIN_ID,
      defaultInstanceId: HARNESS_GEMINI_DEFAULT_INSTANCE_ID,
      driverId: 'gemini',
      categoryContract: HARNESS_DRIVER_GEMINI_CONTRACT,
      legacyServiceName: 'harness.gemini',
      createPrimaryAdapter: ({ defaultHarnessId, binaryOverride, settings }) => {
        const acpFlagMode = settings.acpFlagMode === 'experimental-acp' ? 'experimental-acp' : 'acp';
        const defaultModel = typeof settings.defaultModel === 'string' ? settings.defaultModel : undefined;
        return new GeminiCliAdapter(binaryOverride, {
          instanceId: defaultHarnessId,
          acpFlagMode,
          ...(defaultModel ? { defaultModel } : {}),
          ...(settings.displayName ? { displayName: settings.displayName } : {}),
          ...(settings.description ? { description: settings.description } : {}),
          ...(Array.isArray(settings.extraArgs) ? { extraArgs: settings.extraArgs } : {}),
          ...(settings.homeDir ? { homeDir: settings.homeDir } : {}),
          ...(settings.continuationKey ? { continuationKey: settings.continuationKey } : {}),
          ...(settings.apiBaseUrl ? { apiBaseUrl: settings.apiBaseUrl } : {}),
          ...(settings.authToken ? { authToken: settings.authToken } : {}),
          ...(settings.envWhitelist ? { envWhitelist: settings.envWhitelist } : {}),
        });
      },
      createSecondaryAdapter: ({ instance, binaryOverride }) =>
        new GeminiCliAdapter(binaryOverride, {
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

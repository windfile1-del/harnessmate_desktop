import { randomUUID } from 'node:crypto';
import {
  HARNESS_DRIVER_CONTRACT,
  HARNESS_DRIVER_CONTRACT_VERSION,
  type DriverCommandCapability,
  type DriverRegistrationEntry,
  type HarnessDriverProviderServiceV1,
} from '@harnessmate/plugin-api';
import type { HarnessInstanceConfig } from '@harnessmate/protocol';
import type { DaemonPersistedConfig } from '../config.js';
import { sanitizeInstanceEnv, type HarnessRegistry } from '../harnesses/registry.js';
import type { AdapterSessionHandle, HarnessAdapter } from '../harnesses/types.js';
import type { HostPlugin } from '../plugin-host/runtime/lifecycle.js';

export const STANDARD_ACP_DRIVER_COMMANDS: DriverCommandCapability[] = [
  {
    command: 'model',
    description: '查看列表或切换当前会话的模型',
    argumentHint: '[模型 ID | default]',
    supported: true,
    source: 'builtin',
  },
  {
    command: 'plan',
    description: '进入计划模式，或用 off 退出',
    argumentHint: '[任务 | off]',
    supported: true,
    source: 'builtin',
  },
  {
    command: 'usage',
    description: '查看底层 CLI 提供的用量或额度',
    supported: false,
    reason: '当前 ACP 驱动仅通过会话事件上报本地上下文用量',
    source: 'builtin',
  },
  {
    command: 'compact',
    description: '压缩原生会话的模型上下文',
    supported: false,
    reason: '当前 ACP 驱动暂不支持 /compact',
    source: 'builtin',
  },
  {
    command: 'goal',
    description: '查看或设置原生目标',
    supported: false,
    reason: '当前 ACP 驱动暂不支持 /goal',
    source: 'builtin',
  },
  {
    command: 'plugin',
    description: '列出或安装底层 CLI 插件',
    supported: false,
    reason: '当前 ACP 驱动暂不支持 /plugin',
    source: 'builtin',
  },
  {
    command: 'skills',
    description: '列出此工作区可调用的原生技能',
    supported: false,
    reason: '当前 ACP 驱动暂不支持 /skills',
    source: 'builtin',
  },
  {
    command: 'skill',
    description: '调用指定技能',
    supported: false,
    reason: '当前 ACP 驱动暂不支持 /skill',
    source: 'builtin',
  },
];

export interface StandardDriverPluginSettings {
  instances?: HarnessInstanceConfig[];
  harnessId?: string;
  displayName?: string;
  description?: string;
  binaryPath?: string;
  homeDir?: string;
  extraArgs?: string[];
  continuationKey?: string;
  apiBaseUrl?: string;
  authToken?: string;
  envWhitelist?: Record<string, string>;
  [key: string]: unknown;
}

export interface CreateStandardDriverPluginSpec {
  pluginId: string;
  defaultInstanceId: string;
  driverId: string;
  categoryContract: string;
  legacyServiceName: string;
  supportedCommands?: DriverCommandCapability[];
  createPrimaryAdapter: (params: {
    defaultHarnessId: string;
    binaryOverride?: string;
    settings: StandardDriverPluginSettings;
  }) => HarnessAdapter;
  createSecondaryAdapter: (params: {
    instance: HarnessInstanceConfig;
    binaryOverride?: string;
  }) => HarnessAdapter;
}

function wrapDriverAdapterLifecycle(
  base: HarnessAdapter,
  identity: {
    pluginId: string;
    instanceId: string;
    driverId: string;
    runId: string;
    supportedCommands: DriverCommandCapability[];
  },
  activeHandles: Set<AdapterSessionHandle>,
  lifetime: AbortSignal,
): HarnessAdapter {
  return {
    id: base.id,
    kind: base.kind,
    driverId: base.driverId ?? identity.driverId,
    providerPluginId: identity.pluginId,
    providerInstanceId: identity.instanceId,
    providerRunId: identity.runId,
    continuationKey: base.continuationKey,
    displayName: base.displayName,
    description: base.description,
    protocolLabel: base.protocolLabel,
    get capabilities() {
      return base.capabilities;
    },
    get capabilitiesV2() {
      return base.capabilitiesV2;
    },
    presentation: base.presentation,
    supportedCommands: base.supportedCommands ?? identity.supportedCommands,
    isCustom: base.isCustom,
    ...(typeof base.supportsStrictReadOnly === 'boolean'
      ? { supportsStrictReadOnly: base.supportsStrictReadOnly }
      : {}),
    pluginMcpTransport: base.pluginMcpTransport,
    ...(base.probePassive ? { probePassive: () => base.probePassive!() } : {}),
    probe: () => base.probe(),
    ...(base.readUsageLimits ? { readUsageLimits: () => base.readUsageLimits!() } : {}),
    createSession: async (sessionConfig) => {
      lifetime.throwIfAborted();
      const handle = await base.createSession(sessionConfig);
      if (lifetime.aborted) {
        await handle.dispose();
        throw new Error(`${identity.driverId} driver was disabled while opening a session`);
      }
      activeHandles.add(handle);
      const originalDispose = handle.dispose.bind(handle);
      handle.dispose = async () => {
        activeHandles.delete(handle);
        return originalDispose();
      };
      return handle;
    },
  };
}

export function createStandardDriverPlugin(
  spec: CreateStandardDriverPluginSpec,
  params: {
    registry: HarnessRegistry;
    config: DaemonPersistedConfig;
    overrides?: readonly HarnessAdapter[];
  },
): Omit<HostPlugin, 'id' | 'enabled' | 'revision'> {
  const supportedCommands = spec.supportedCommands ?? STANDARD_ACP_DRIVER_COMMANDS;

  return {
    provides: [HARNESS_DRIVER_CONTRACT, spec.categoryContract, spec.legacyServiceName],
    apply(ctx, rawSettings) {
      ctx.host?.setRegistryBridge(params.registry);
      const providerInstanceId = ctx.instanceId ?? spec.defaultInstanceId;
      const isPrimaryInstance =
        providerInstanceId === spec.defaultInstanceId || providerInstanceId === spec.pluginId;
      const runId = ctx.runId ?? `${spec.driverId}-run-${randomUUID()}`;
      const activeHandles = new Set<AdapterSessionHandle>();
      const lifetime = new AbortController();

      const cfg = (rawSettings ?? {}) as StandardDriverPluginSettings;
      const registeredEntries: Array<{ harnessId: string; driverId: string; adapter: HarnessAdapter }> = [];
      const defaultHarnessId = cfg.harnessId?.trim() || (isPrimaryInstance ? spec.driverId : providerInstanceId);
      const overrideAdapter = isPrimaryInstance
        ? params.overrides?.find((candidate) => candidate.id === spec.driverId)
        : undefined;

      const binaryOverride = cfg.binaryPath ?? params.config.binaryOverrides[spec.driverId];
      const baseAdapter =
        overrideAdapter ??
        spec.createPrimaryAdapter({
          defaultHarnessId,
          binaryOverride,
          settings: cfg,
        });

      const primaryWrapped = wrapDriverAdapterLifecycle(
        baseAdapter,
        {
          pluginId: spec.pluginId,
          instanceId: providerInstanceId,
          driverId: spec.driverId,
          runId,
          supportedCommands,
        },
        activeHandles,
        lifetime.signal,
      );

      params.registry.registerProviderDriver({
        pluginId: spec.pluginId,
        providerInstanceId,
        providerRunId: runId,
        driverId: spec.driverId,
        harnessId: primaryWrapped.id,
        isDefault: isPrimaryInstance,
        adapter: primaryWrapped,
        instanceConfig: {
          binaryPath: binaryOverride,
          homeDir: cfg.homeDir,
          extraArgs: cfg.extraArgs,
          envWhitelist: cfg.envWhitelist,
          apiBaseUrl: cfg.apiBaseUrl,
          authToken: cfg.authToken,
          displayName: primaryWrapped.displayName,
          description: primaryWrapped.description,
          continuationKey: primaryWrapped.continuationKey,
          enabled: true,
        },
      });
      registeredEntries.push({
        harnessId: primaryWrapped.id,
        driverId: spec.driverId,
        adapter: primaryWrapped,
      });

      if (isPrimaryInstance) {
        for (const inst of cfg.instances ?? params.config.harnessInstances ?? []) {
          if (inst.driverId !== spec.driverId || !inst.enabled) continue;
          if (inst.instanceId === primaryWrapped.id) continue;
          const secondaryBase = spec.createSecondaryAdapter({
            instance: inst,
            binaryOverride: inst.binaryPath ?? params.config.binaryOverrides[spec.driverId],
          });
          const wrapped = wrapDriverAdapterLifecycle(
            secondaryBase,
            {
              pluginId: spec.pluginId,
              instanceId: providerInstanceId,
              driverId: spec.driverId,
              runId,
              supportedCommands,
            },
            activeHandles,
            lifetime.signal,
          );
          params.registry.registerProviderDriver({
            pluginId: spec.pluginId,
            providerInstanceId,
            providerRunId: runId,
            driverId: spec.driverId,
            harnessId: wrapped.id,
            isDefault: false,
            adapter: wrapped,
            instanceConfig: {
              ...inst,
              continuationKey: wrapped.continuationKey ?? `${inst.driverId}:instance:${inst.instanceId}`,
              sanitizedEnv: sanitizeInstanceEnv(inst.envWhitelist),
            },
          });
          registeredEntries.push({
            harnessId: wrapped.id,
            driverId: spec.driverId,
            adapter: wrapped,
          });
        }
      }

      const toRegEntry = (item: {
        harnessId: string;
        driverId: string;
        adapter: HarnessAdapter;
      }): DriverRegistrationEntry => ({
        key: `${providerInstanceId}::${item.driverId}::${item.harnessId}`,
        pluginId: spec.pluginId,
        instanceId: providerInstanceId,
        driverId: item.driverId,
        harnessId: item.harnessId,
        runId,
        displayName: item.adapter.displayName,
        description: item.adapter.description,
        protocolLabel: item.adapter.protocolLabel,
        continuationKey: item.adapter.continuationKey,
        isDefault: isPrimaryInstance && item.harnessId === primaryWrapped.id,
        capabilities: item.adapter.capabilities,
        capabilitiesV2: item.adapter.capabilitiesV2,
        presentation: item.adapter.presentation,
        supportedCommands: item.adapter.supportedCommands,
      });

      const driverService: HarnessDriverProviderServiceV1 = {
        async getProviderInfo() {
          return {
            ok: true,
            value: {
              pluginId: spec.pluginId,
              instanceId: providerInstanceId,
              runId,
              driverIds: [spec.driverId],
              harnessIds: registeredEntries.map((r) => r.harnessId),
            },
          };
        },
        async listHarnessInstances() {
          return { ok: true, value: { instances: registeredEntries.map(toRegEntry) } };
        },
        async probe(req) {
          const targets = registeredEntries.filter(
            (r) => !req?.harnessId || r.harnessId === req.harnessId,
          );
          const probes = await Promise.all(
            targets.map(async (r) => {
              const info = await (!req?.forceRefresh && r.adapter.probePassive
                ? r.adapter.probePassive()
                : r.adapter.probe());
              return {
                harnessId: r.harnessId,
                driverId: r.driverId,
                providerPluginId: spec.pluginId,
                providerInstanceId,
                providerRunId: runId,
                binaryPath: info.binaryPath,
                version: info.version,
                health: info.health,
                healthMessage: info.healthMessage,
                models: info.models,
                defaultModelId: info.defaultModelId,
                accountSummary: info.accountSummary,
                supportedCommands: r.adapter.supportedCommands,
              };
            }),
          );
          return { ok: true, value: { probes } };
        },
        async listCommands() {
          return { ok: true, value: { commands: supportedCommands } };
        },
      };

      ctx.provide(HARNESS_DRIVER_CONTRACT, driverService, {
        version: HARNESS_DRIVER_CONTRACT_VERSION,
        metadata: { driverId: spec.driverId, harnessId: primaryWrapped.id },
        runId,
      });
      ctx.provide(spec.categoryContract, driverService, {
        version: HARNESS_DRIVER_CONTRACT_VERSION,
        metadata: { driverId: spec.driverId, harnessId: primaryWrapped.id },
        runId,
      });
      ctx.provide(spec.legacyServiceName, primaryWrapped);

      ctx.effect(() => () => {
        lifetime.abort(new Error(`${spec.pluginId} disabled`));
        for (const item of registeredEntries) {
          params.registry.unregisterProviderDriver(providerInstanceId, item.driverId, item.harnessId);
        }
        for (const handle of [...activeHandles]) {
          void handle.dispose().catch(() => {});
        }
        activeHandles.clear();
      });
    },
  };
}

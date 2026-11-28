import os from 'node:os';
import path from 'node:path';
import type { HostPluginContext } from '../../plugin-host/runtime/lifecycle.js';
import type { DaemonPersistedConfig, DaemonRuntimePaths } from '../../config.js';
import type { DaemonEventBus } from '../../core/event-bus.js';
import type { KernelDatabase } from '../../db/kernel-db.js';
import { HarnessMateStore } from '../../db/sqlite.js';
import type { HarnessRegistry } from '../../harnesses/registry.js';
import type { HarnessAdapter } from '../../harnesses/types.js';
import type { AgyNativeFeatureFlags } from '../../harnesses/agy/native/wiring/types.js';
import type { PluginCapabilities } from '../plugin-capabilities.js';
import type { PluginManager } from '../plugin-manager.js';
import type { KernelAuthRegistry } from '../../server/auth.js';
import type { WsGateway } from '../../server/ws.js';

export interface KernelRuntimeBag {
  kernelDb: KernelDatabase;
  getStoreView(): HarnessMateStore;
  registry: HarnessRegistry;
  pluginManager: PluginManager;
  config: DaemonPersistedConfig;
  paths: DaemonRuntimePaths;
  eventBus: DaemonEventBus;
  auth: KernelAuthRegistry;
  wsGateway?: WsGateway;
  pluginCapabilities?: PluginCapabilities;
  customAdapters?: readonly HarnessAdapter[];
  nativeFeatureFlags?: Partial<AgyNativeFeatureFlags>;
  getBoundPort(): number;
  getBoundHost(): string;
  onConfigSave(): void;
  report(error: unknown): void;
}

const storeViewCache = new WeakMap<KernelDatabase, HarnessMateStore>();

export function getStoreViewFromKernelDb(kernelDb: KernelDatabase): HarnessMateStore {
  let cached = storeViewCache.get(kernelDb);
  if (!cached) {
    cached = HarnessMateStore.fromKernel(kernelDb);
    storeViewCache.set(kernelDb, cached);
  }
  return cached;
}

export function requireKernelRuntime(ctx: HostPluginContext, pluginId: string): KernelRuntimeBag {
  const raw = ctx.kernel as Partial<KernelRuntimeBag> | undefined;
  if (!raw?.kernelDb || !raw.registry || !raw.pluginManager) {
    throw new Error(`${pluginId} requires kernel runtime resources`);
  }
  const kernelDb = raw.kernelDb;
  const fallbackDataDir = path.join(os.tmpdir(), 'harnessmate-runtime');
  return {
    kernelDb,
    getStoreView: raw.getStoreView ?? (() => getStoreViewFromKernelDb(kernelDb)),
    registry: raw.registry,
    pluginManager: raw.pluginManager,
    config: raw.config ?? {
      port: 0,
      desktopId: 'hm-standalone',
      desktopName: 'HarnessMate',
      localToken: '',
      lanEnabled: false,
      disabledPlugins: [],
      customAcpHarnesses: [],
      harnessInstances: [],
      binaryOverrides: {},
      agyProfiles: [],
      pluginConfig: {},
    },
    paths: raw.paths ?? {
      dataDir: fallbackDataDir,
      configPath: path.join(fallbackDataDir, 'config.json'),
      dbPath: path.join(fallbackDataDir, 'harnessmate.db'),
      attachmentsDir: path.join(fallbackDataDir, 'attachments'),
      pluginsDir: path.join(fallbackDataDir, 'plugins'),
      agyProfilesDir: path.join(fallbackDataDir, 'agy-profiles'),
      webDistDir: null,
    },
    eventBus: raw.eventBus!,
    auth: raw.auth!,
    wsGateway: raw.wsGateway,
    pluginCapabilities: raw.pluginCapabilities,
    customAdapters: raw.customAdapters ?? [],
    nativeFeatureFlags: raw.nativeFeatureFlags,
    getBoundPort: raw.getBoundPort ?? (() => 0),
    getBoundHost: raw.getBoundHost ?? (() => '127.0.0.1'),
    onConfigSave: raw.onConfigSave ?? (() => {}),
    report: raw.report ?? ((err) => console.error(err)),
  };
}

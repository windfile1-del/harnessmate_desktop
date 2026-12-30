import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import {
  FILE_PREVIEW_PERMISSION,
  FilePreviewResultSchema,
  PEER_CONTRACTS,
  PluginApiError,
  isBuiltinPublicService,
  isPeerContractName,
  isReservedServiceName,
  isThirdPartyCustomServiceName,
  normalizePluginSlotKey,
  serviceResolutionErrorCode,
  type FilePreviewRequest,
  type FilePreviewResult,
  type PluginEventV4,
  type PluginRouteAuthMode,
  type PluginRouteRequest,
  type PluginRouteResponse,
  type ResolveServiceSelectionOptions,
  type ServiceResolutionV1,
} from '@harnessmate/plugin-api';
import {
  HarnessCommandNameSchema,
  GeneratedPluginManifestSchema,
  PluginManifestSchema,
  type Attachment,
  type CanonicalEvent,
  type InstalledPluginInfo,
  type InstallPluginRequest,
  type PluginCatalogItem,
  type PluginLogEntryDto,
  type PluginManifest,
  type PluginMcpPreset,
  type PluginSlashCommand,
} from '@harnessmate/protocol';
import { DaemonEventBus } from '../core/event-bus.js';
import type { KernelDatabase } from '../db/kernel-db.js';
import type { HarnessRegistry } from '../harnesses/registry.js';
import type { HarnessAdapter } from '../harnesses/types.js';
import { MANIFEST_FILE, hashFiles, manifestPluginPackage, readPluginPackage, readRevisionPointer, requiresPluginTrust, revisionDirectory, writeRevision,
  writeRevisionPointer, type PluginPackage } from './plugin-package.js';
import { PluginRuntime } from './plugin-runtime.js';
import { normalizePluginManifest } from '../plugin-host/manifest/normalize.js';
import { PluginHost, type HostPlugin, type HostPluginContext } from '../plugin-host/runtime/lifecycle.js';
import { toPluginEvent } from '../plugin-host/runtime/map-event.js';
import { PluginComposition, type CompositionLayerEntry } from '../plugin-host/composition/profile.js';
import {
  resolveCapabilityBinding,
  resolveServiceSelection as resolveServiceSelectionImpl,
  type ResolvedCapabilityBinding,
} from '../plugin-host/composition/bindings.js';
import { BUNDLED_TRUSTED_LOCAL_IDS, discoverBundledPluginIds } from '../plugin-host/builtin/manifests.js';
import { IsolatedPluginManager } from '../plugin-host/isolation/isolated-manager.js';
import type { CrashPolicy } from '../plugin-host/isolation/isolated-process.js';
import { PluginSecretStore } from '../plugin-host/isolation/plugin-secrets.js';
import { GLOBAL_WORKSPACE_SCOPE, PluginPermissionService } from '../plugin-host/permissions/permissions.js';
import { CURATED_PLUGIN_CATALOG } from './plugin-catalog.js';
import { PluginDevWatcher, type DevPluginLink } from './plugin-dev-mode.js';
import { DesktopPluginEdits, createPagePlugin, exportPluginFiles, readPluginUpdate, type DesktopEditRequest, type BundledRevision } from './desktop-plugin-edits.js';
import { DesktopImportQueue } from './desktop-import-queue.js';
import {
  archiveInboxEntry,
  inspectPluginInbox,
  PluginInboxWatcher,
  type PluginInboxScanResult,
} from './plugin-inbox.js';
import { PluginRegistryService } from './plugin-registry.js';

export interface PluginTurnHookContext {
  sessionId: string;
  harnessId: string;
  cwd: string;
  text: string;
  attachments?: Attachment[];
}

interface LoadedPluginRecord {
  info: InstalledPluginInfo;
  runtime?: PluginRuntime;
  packageRoot?: string;
  digest?: string;
}

// The desktop peer grant is host-owned, never read from a package manifest.
function hasLocalTrust(info: InstalledPluginInfo): boolean {
  return !!info.desktopPeer || !!info.devTrustedLocal ||
    (info.sourceKind === 'bundled' &&
      (info.executionMode === 'in-process' || BUNDLED_TRUSTED_LOCAL_IDS.has(info.id)));
}

interface DesktopReview {
  id: string;
  directory: string;
  digest: string;
  expected: string | null;
}

export class PluginRevisionConflictError extends PluginApiError {
  constructor() {
    super('E_CONFLICT', '已安装的插件版本已变更，请重新预览后再安装');
  }
}

export interface PluginManagerOptions {
  getInstanceConfig?: (instanceId: string) => Record<string, unknown> | undefined;
  requestHost?: (request: { method?: string; path: string; body?: unknown }) => Promise<unknown>;
  safeMode?: boolean;
  kernelDb?: KernelDatabase;
  authRegistry?: import('../server/auth.js').KernelAuthRegistry;
  permissions?: PluginPermissionService;
  pluginSecrets?: PluginSecretStore;
  crashPolicy?: CrashPolicy;
  bundledPluginsDir?: string;
  hostVersion?: string;
  onDevReload?: () => void;
  onInboxChanged?: () => void;
  isBusy?: () => boolean;
}

function resolveBundledPluginsDir(explicitDir?: string): string | undefined {
  const candidates = [
    explicitDir,
    process.env.HARNESSMATE_BUNDLED_PLUGINS_DIR,
    typeof (process as unknown as { resourcesPath?: string }).resourcesPath === 'string'
      ? path.resolve((process as unknown as { resourcesPath: string }).resourcesPath, 'bundled-plugins')
      : undefined,
    path.resolve(process.cwd(), 'plugins', 'bundled'),
    path.resolve(process.cwd(), '..', '..', 'plugins', 'bundled'),
  ];
  for (const candidate of candidates) {
    if (candidate && fs.existsSync(candidate) && fs.statSync(candidate).isDirectory()) {
      return fs.realpathSync(candidate);
    }
  }
  return undefined;
}

export class PluginManager {
  private plugins = new Map<string, LoadedPluginRecord>();
  private instances = new Map<string, LoadedPluginRecord>();
  private readonly pluginHarnesses = new Map<string, { adapter: HarnessAdapter; config: string }>();
  private mutation = Promise.resolve();
  private switchingBundled?: Promise<void>;
  private readonly developmentRoots = new Map<string, string>();
  private readonly edits: DesktopPluginEdits;
  private readonly inbox: PluginInboxWatcher;
  private readonly hostVersion: string;
  private inboxChangeListener?: () => void;
  readonly desktopImports = new DesktopImportQueue(
    () => this.isBusy(), (review,watch,peer) => this.desktopImport(review,watch,peer));
  private readonly isBusy: () => boolean;
  private readonly notifyChange: () => void;
  private registryChanged = false;
  private readonly composition: PluginComposition;
  private readonly safeComposition?: PluginComposition;
  private compositionError?: string;
  private readonly restartGeneration = new Map<string, number>();
  private readonly permissionRevision = new Map<string, number>();
  private readonly hostLogs = new Map<string, PluginLogEntryDto[]>();
  private readonly loadedInProcessEntries = new Set<string>();
  private hasLoadedRegistryFlag = false;
  private bootstrapPromise: Promise<void> | null = null;
  private readonly dataDir: string;
  private readonly getInstanceConfig?: PluginManagerOptions['getInstanceConfig'];
  private readonly kernelDb?: KernelDatabase;
  private readonly bundledPluginsDir?: string;
  readonly host = new PluginHost((error) => console.error('插件生命周期错误', error));
  readonly permissions?: PluginPermissionService;
  readonly pluginSecrets?: PluginSecretStore;
  readonly isolated?: IsolatedPluginManager;
  readonly registryService: PluginRegistryService;
  readonly devWatcher: PluginDevWatcher;

  constructor(
    private readonly pluginsDir: string,
    private readonly registry: HarnessRegistry,
    private readonly getDisabledIds: () => string[],
    options?: PluginManagerOptions,
  ) {
    fs.mkdirSync(this.pluginsDir, { recursive: true });
    this.pluginsDir = fs.realpathSync(this.pluginsDir);
    this.dataDir = path.dirname(this.pluginsDir);
    this.kernelDb = options?.kernelDb;
    this.getInstanceConfig = options?.getInstanceConfig;
    this.bundledPluginsDir = resolveBundledPluginsDir(options?.bundledPluginsDir);
    this.hostVersion = options?.hostVersion || process.env.HARNESSMATE_HOST_VERSION || '0.6.2';
    this.inboxChangeListener = options?.onInboxChanged;
    const bundledIds = discoverBundledPluginIds(this.bundledPluginsDir);
    this.composition = new PluginComposition(this.dataDir, bundledIds);
    if (options?.safeMode) this.safeComposition = new PluginComposition(this.dataDir, bundledIds);
    this.registryService = new PluginRegistryService(this.dataDir);
    this.isBusy = options?.isBusy ?? (() => false);
    this.notifyChange = () => options?.onDevReload?.();
    this.inbox = new PluginInboxWatcher(this.dataDir, this.bundledPluginsDir, () => this.emitInboxChanged());
    this.edits = new DesktopPluginEdits(this.dataDir, async id => {
      try { await this.desktopEdit({ id, action: 'refresh' }, true); }
      catch (error) {
        this.appendHostLog(id, 'error', '自定义插件重载失败 ' + String(error));
        throw error;
      }
    });
    this.devWatcher = new PluginDevWatcher(this.dataDir, (pluginId, filename) => {
      this.appendHostLog(pluginId, 'info', `检测到源码变更${filename ? ` (${filename})` : ''}，正在热重载…`);
      void this.reloadDevPlugin(pluginId, false).catch((err: unknown) => {
        this.appendHostLog(pluginId, 'error', `开发模式热重载失败: ${err instanceof Error ? err.message : String(err)}`);
      }).finally(() => options?.onDevReload?.());
    });
    if (this.kernelDb) {
      this.permissions = options?.permissions ?? new PluginPermissionService(this.kernelDb);
      this.pluginSecrets = options?.pluginSecrets ?? new PluginSecretStore();
      this.host.setKernelResources({
        kernelDb: this.kernelDb,
        runtime: {
          kernelDb: this.kernelDb,
          registry: this.registry,
          pluginManager: this,
          eventBus: new DaemonEventBus(),
        },
      });
      this.isolated = new IsolatedPluginManager({
        dataDirectory: this.dataDir,
        requestHost: async input => {
          // In-process transport only. This is never registered as an HTTP endpoint.
          if (input.path === '/api/v1/plugins/desktop-project' && input.method === 'POST') {
            return this.desktopProject(input.body as Record<string,string>);
          }
          if (!options?.requestHost) throw new Error('无本地宿主连接');
          return options.requestHost(input);
        },
        authRegistry: options?.authRegistry,
        kernelDb: this.kernelDb,
        host: this.host,
        permissions: this.permissions,
        pluginSecrets: this.pluginSecrets,
        getPluginInfo: (id) => this.instances.get(id)?.info ?? this.plugins.get(id)?.info,
        requestRestart: (instanceId) => this.restartIsolatedPlugin(instanceId),
        crashPolicy: options?.crashPolicy,
        resolveServiceSelection: (contract, resolveOpts) => this.resolveServiceSelection(contract, resolveOpts),
      });
    }
  }

  getLoadedInProcessEntries(): string[] {
    return [...this.loadedInProcessEntries].sort();
  }

  getRouteAuthMode(instanceId: string, reqPath: string): PluginRouteAuthMode | undefined {
    const hostMode = this.host.getRouteAuthMode(instanceId, reqPath);
    if (hostMode) return hostMode;
    return this.isolated?.getRouteAuthMode(instanceId, reqPath);
  }

  appendHostLog(
    pluginId: string,
    level: PluginLogEntryDto['level'],
    message: string,
    meta?: Record<string, unknown>,
  ): void {
    const list = this.hostLogs.get(pluginId) ?? [];
    list.push({
      timestamp: Date.now(),
      pluginId,
      runId: this.isolated?.getRunId(pluginId) ?? 'host',
      level,
      source: 'host',
      message: message.slice(0, 2000),
      meta,
    });
    if (list.length > 200) list.splice(0, list.length - 200);
    this.hostLogs.set(pluginId, list);
  }

  getLogs(pluginId: string): PluginLogEntryDto[] {
    const hostEntries = this.hostLogs.get(pluginId) ?? [];
    const pluginEntries: PluginLogEntryDto[] = (this.isolated?.getLogs(pluginId) ?? []).map((entry) => ({
      ...entry,
      source: 'plugin',
    }));
    return [...hostEntries, ...pluginEntries].sort((a, b) => a.timestamp - b.timestamp);
  }

  getAllLogs(): PluginLogEntryDto[] {
    const hostEntries = [...this.hostLogs.values()].flat();
    const pluginEntries: PluginLogEntryDto[] = (this.isolated?.getAllLogs() ?? []).map((entry) => ({
      ...entry,
      source: 'plugin',
    }));
    return [...hostEntries, ...pluginEntries].sort((a, b) => a.timestamp - b.timestamp).slice(-400);
  }

  clearLogs(pluginId?: string): void {
    if (pluginId) this.hostLogs.delete(pluginId);
    else this.hostLogs.clear();
    this.isolated?.clearLogs(pluginId);
  }

  private restartIsolatedPlugin(instanceId: string): Promise<void> {
    return this.serialize(async () => {
      const inst = this.instances.get(instanceId);
      const pluginId = inst?.info.id ?? instanceId;
      if (!this.plugins.has(pluginId) && !inst) return;
      this.restartGeneration.set(instanceId, (this.restartGeneration.get(instanceId) ?? 0) + 1);
      await this.activate(this.plugins);
    });
  }

  reconcilePermissionsChange(pluginId: string): Promise<void> {
    return this.serialize(async () => {
      const record = this.plugins.get(pluginId);
      if (!record?.info.main) return;
      this.isolated?.clearCrashHistory(pluginId);
      for (const [instId, inst] of this.instances) {
        if (inst.info.id === pluginId) this.isolated?.clearCrashHistory(instId);
      }
      this.permissionRevision.set(pluginId, (this.permissionRevision.get(pluginId) ?? 0) + 1);
      await this.activate(this.plugins);
    });
  }

  private installedNames(records = this.plugins): string[] {
    return [...records.values()]
      .filter(({ info }) => !info.builtin && info.sourceKind !== 'bundled' && !info.id.startsWith('broken.'))
      .map(({ info }) => info.id);
  }

  isEmptyComposition(): boolean {
    return !this.safeComposition && !this.compositionError && this.composition.isEmptyComposition;
  }

  private resolvedComposition(records = this.plugins) {
    if (this.safeComposition) return this.safeComposition.resolve([]);
    const resolved = this.composition.resolve(this.installedNames(records));
    if (this.compositionError) {
      // A failed load leaves the default (or last good) layers in memory. They
      // cannot prove a third-party package is still meant to run.
      for (const entry of resolved.entries) {
        const record = records.get(entry.name) ?? records.get(entry.id);
        if (!record?.info.builtin) entry.disabled = true;
      }
    }
    return resolved;
  }

  getComposition() {
    const resolved = this.resolvedComposition();
    return {
      ...resolved,
      emptyComposition: this.isEmptyComposition(),
      serviceProviders: this.listServiceProviders(),
      error: this.compositionError,
      safeMode: Boolean(this.safeComposition),
      canRestore: this.composition.canRestore(),
    };
  }

  listServiceProviders(contract?: string) {
    return this.host.listServiceProviders(contract).map((item) => ({
      ...item,
      state: this.host.status(item.instanceId)?.state ?? 'DISPOSED',
      name: this.instances.get(item.instanceId)?.info.name ?? this.plugins.get(item.pluginId)?.info.name ?? item.pluginId,
      sourceKind: this.instances.get(item.instanceId)?.info.sourceKind ?? this.plugins.get(item.pluginId)?.info.sourceKind ?? 'installed',
    }));
  }

  private isEntryInComposition(instanceId: string): boolean {
    const resolved = this.resolvedComposition();
    return resolved.entries.some((entry) => entry.id === instanceId && !entry.disabled);
  }

  resolveCapabilityBinding(contract: string, scope?: { sessionId?: string; workspaceId?: string }): ResolvedCapabilityBinding {
    return resolveCapabilityBinding({
      contract,
      sessionId: scope?.sessionId,
      workspaceId: scope?.workspaceId,
      store: this.kernelDb,
      composition: this.safeComposition ?? this.composition,
      isEntryInComposition: (instanceId) => this.isEntryInComposition(instanceId),
    });
  }

  private isInstanceServiceActive(instanceId: string): boolean {
    if (this.host.status(instanceId)?.state !== 'ACTIVE') return false;
    const inst = this.instances.get(instanceId);
    if (!inst) return true;
    if (!inst.info.enabled || inst.runtime?.failed) return false;
    const isInProcess = inst.info.executionMode === 'in-process' && hasLocalTrust(inst.info);
    if (inst.info.main && !isInProcess && this.isolated && !this.isolated.getActive(instanceId)?.process.alive) {
      return false;
    }
    return true;
  }

  isInstanceKnownDisabled(instanceId: string): boolean {
    const inst = this.instances.get(instanceId);
    if (inst) return !inst.info.enabled;
    const pkg = this.plugins.get(instanceId);
    if (pkg) return !pkg.info.enabled;
    const resolved = this.resolvedComposition();
    return Boolean(resolved.entries.find((entry) => entry.id === instanceId)?.disabled);
  }

  resolveServiceSelection(
    contract: string,
    options?: ResolveServiceSelectionOptions,
  ): ServiceResolutionV1 {
    return resolveServiceSelectionImpl({
      contract,
      options,
      host: this.host,
      composition: this.safeComposition ?? this.composition,
      store: this.kernelDb,
      isInstanceActive: (instanceId) => this.isInstanceServiceActive(instanceId),
      isInstanceDisabled: (instanceId) => this.isInstanceKnownDisabled(instanceId),
    });
  }

  async invokeServiceSelection<T = unknown>(
    contract: string,
    method: string,
    args: unknown[] = [],
    options?: ResolveServiceSelectionOptions,
  ): Promise<{ resolution: ServiceResolutionV1; value: T }> {
    const resolution = this.resolveServiceSelection(contract, options);
    if (resolution.status !== 'ready') {
      throw new PluginApiError(
        serviceResolutionErrorCode(resolution.status),
        `服务 ${contract} 不可用 (${resolution.status})`,
      );
    }
    const rec = this.host.getServiceRecordByInstance(resolution.instanceId, contract);
    const service = this.host.getServiceByInstance<Record<string, unknown>>(resolution.instanceId, contract);
    if (!rec || !service) {
      throw new PluginApiError('E_SERVICE_UNAVAILABLE', `服务 ${contract}@${resolution.instanceId} 不可用`);
    }
    const fn = service[method];
    if (typeof fn !== 'function') {
      throw new PluginApiError('E_SERVICE_UNAVAILABLE', `服务 ${contract}.${method} 不存在`);
    }
    const value = (await (fn as (...callArgs: unknown[]) => unknown)(...args)) as T;
    return { resolution, value };
  }

  hasInstanceRoutes(instanceId: string): boolean {
    return this.host.hasRoutes(instanceId) || Boolean(this.isolated?.listRoutes(instanceId).length);
  }

  async dispatchPluginRoute(instanceId: string, req: PluginRouteRequest): Promise<PluginRouteResponse> {
    if (this.host.hasRoutes(instanceId)) {
      return this.host.dispatchRoute(instanceId, req);
    }
    if (this.isInstanceKnownDisabled(instanceId)) {
      throw new PluginApiError('E_PLUGIN_DISABLED', `插件实例 ${instanceId} 当前已停用`);
    }
    if (this.isolated?.getActive(instanceId)) {
      return this.isolated.dispatchRoute(instanceId, req);
    }
    const inst = this.instances.get(instanceId);
    if (inst && !inst.info.main) {
      throw new PluginApiError('E_SERVICE_UNAVAILABLE', `插件实例 ${instanceId} 未注册路由或未就绪`);
    }
    if (!this.isolated) {
      throw new PluginApiError('E_NOT_SUPPORTED', '隔离插件运行时不可用');
    }
    return this.isolated.dispatchRoute(instanceId, req);
  }

  setCompositionBinding(contract: string, instanceId: string | null): Promise<void> {
    return this.serialize(async () => {
      if (this.safeComposition || this.compositionError) {
        throw new PluginApiError('E_SERVICE_UNAVAILABLE', '请在组合配置可用的正常模式中修改默认提供方');
      }
      if (instanceId !== null) {
        const prov = this.host.listServiceProviders(contract).find((p) => p.instanceId === instanceId);
        if (!prov && !this.instances.has(instanceId) && !this.plugins.has(instanceId)) {
          throw new PluginApiError('E_SERVICE_UNAVAILABLE', `实例 ${instanceId} 不存在或未提供 ${contract}`);
        }
      }
      this.composition.setContractBinding(contract, instanceId);
      this.host.setDefaultBindings(this.composition.contractBindings);
    });
  }

  setWorkspaceBinding(workspaceId: string, contract: string, instanceId: string | null): Promise<void> {
    return this.serialize(async () => {
      if (!this.kernelDb) throw new PluginApiError('E_NOT_SUPPORTED', '未启用持久化存储');
      let exists = Boolean(this.kernelDb.getResourceOwner('workspace', workspaceId, 'session.data.v1'));
      if (!exists) {
        for (const prov of this.host.listServiceProviders('session.data.v1')) {
          const svc = this.host.getServiceByInstance<{
            getWorkspace?: (req: { workspaceId: string }) => Promise<{ ok: boolean; value?: { workspace?: unknown } }>;
          }>(prov.instanceId, 'session.data.v1');
          if (!svc?.getWorkspace) continue;
          try {
            const res = await svc.getWorkspace({ workspaceId });
            if (res.ok && res.value?.workspace) {
              exists = true;
              break;
            }
          } catch {
            // ignore provider lookup error
          }
        }
      }
      if (!exists) throw new PluginApiError('E_INVALID_INPUT', '工作区不存在');
      this.kernelDb.setCapabilityBinding('workspace', workspaceId, contract, instanceId);
    });
  }

  setSessionBinding(sessionId: string, contract: string, instanceId: string | null): Promise<void> {
    return this.serialize(async () => {
      if (!this.kernelDb) throw new PluginApiError('E_NOT_SUPPORTED', '未启用持久化存储');
      let exists = Boolean(this.kernelDb.getResourceOwner('session', sessionId, 'session.data.v1'));
      if (!exists) {
        for (const prov of this.host.listServiceProviders('session.data.v1')) {
          const svc = this.host.getServiceByInstance<{
            getSession?: (req: { sessionId: string }) => Promise<{ ok: boolean; value?: { session?: unknown } }>;
          }>(prov.instanceId, 'session.data.v1');
          if (!svc?.getSession) continue;
          try {
            const res = await svc.getSession({ sessionId });
            if (res.ok && res.value?.session) {
              exists = true;
              break;
            }
          } catch {
            // ignore provider lookup error
          }
        }
      }
      if (!exists) throw new PluginApiError('E_INVALID_INPUT', '会话不存在');
      this.kernelDb.setCapabilityBinding('session', sessionId, contract, instanceId);
    });
  }

  upsertCompositionInstance(entry: CompositionLayerEntry): Promise<InstalledPluginInfo[]> {
    return this.serialize(async () => {
      if (this.safeComposition || this.compositionError) {
        throw new PluginApiError('E_SERVICE_UNAVAILABLE', '请在组合配置可用的正常模式中修改组合实例');
      }
      const pluginId = entry.name ?? entry.id;
      if (!this.plugins.has(pluginId)) {
        throw new PluginApiError('E_INVALID_INPUT', `插件 ${pluginId} 未安装`);
      }
      this.composition.upsertInstance(entry);
      await this.activate(this.plugins);
      return this.listInstalled();
    });
  }

  removeCompositionInstance(instanceId: string): Promise<InstalledPluginInfo[]> {
    return this.serialize(async () => {
      if (this.safeComposition || this.compositionError) {
        throw new PluginApiError('E_SERVICE_UNAVAILABLE', '请在组合配置可用的正常模式中修改组合实例');
      }
      this.composition.removeInstance(instanceId);
      await this.activate(this.plugins);
      await this.isolated?.awaitPendingDisposals();
      return this.listInstalled();
    });
  }

  authorizeInstanceView(
    instanceId: string,
    runId: string,
    permission = 'browser:preview',
  ): { ok: true } | { ok: false; status: 403 | 409; code: 'E_PERMISSION_DENIED' | 'E_STALE_RUN'; error: string } {
    const pkg = this.getInstancePackageRoot(instanceId);
    const inst = this.instances.get(instanceId) ?? this.plugins.get(instanceId);
    if (!pkg || !inst || !this.isInstanceEnabled(instanceId) || runId !== (pkg.runId ?? pkg.digest)) {
      return { ok: false, status: 409, code: 'E_STALE_RUN', error: '插件实例已停止或已更新' };
    }
    if (this.permissions && !this.permissions.isGranted(inst.info, permission)) {
      return { ok: false, status: 403, code: 'E_PERMISSION_DENIED', error: `请在插件中心授权 ${permission}` };
    }
    return { ok: true };
  }

  get filePreviewProviderId(): string | undefined {
    if (this.safeComposition || this.compositionError) return;
    return this.composition.extensionBindings?.filePreviewProvider;
  }

  private readyFilePreviewProvider(instanceId: string) {
    const entry = this.isolated?.getActive(instanceId);
    if (entry?.process.alive && entry.handshake?.hasFilePreview && entry.info.contributes.filePreview
      && this.isInstanceEnabled(instanceId)) return entry;
  }

  listFilePreviewProviders(workspaceId?: string) {
    return this.listFilePreviewViewers(workspaceId).map(({ instanceId, name, extensions, ready, authorized }) => ({
      id: instanceId,
      name,
      extensions,
      ready,
      authorized,
    }));
  }

  listFilePreviewViewers(workspaceId?: string) {
    const viewers: Array<{
      instanceId: string;
      pluginId: string;
      name: string;
      extensions: string[];
      viewerKind: 'text' | 'markdown' | 'custom';
      ready: boolean;
      authorized: boolean;
      sourceKind: string;
    }> = [];
    const candidates = new Map<string, LoadedPluginRecord>();
    for (const [instId, rec] of this.instances) {
      if (rec.info.contributes.filePreview) candidates.set(instId, rec);
    }
    for (const [pluginId, rec] of this.plugins) {
      if (rec.info.contributes.filePreview && !candidates.has(pluginId)) candidates.set(pluginId, rec);
    }
    for (const [instanceId, rec] of candidates) {
      const fp = rec.info.contributes.filePreview;
      if (!fp) continue;
      const entry = this.readyFilePreviewProvider(instanceId);
      const ready = Boolean(entry);
      const authorized = Boolean(workspaceId && entry && this.permissions?.isGranted(entry.info, FILE_PREVIEW_PERMISSION, workspaceId));
      viewers.push({
        instanceId,
        pluginId: rec.info.id,
        name: rec.info.name,
        extensions: fp.extensions,
        viewerKind: fp.viewerKind ?? (fp.extensions.includes('*') ? 'text' : fp.extensions.includes('.md') ? 'markdown' : 'custom'),
        ready,
        authorized,
        sourceKind: rec.info.sourceKind ?? (rec.info.builtin ? 'kernel' : 'installed'),
      });
    }
    return viewers;
  }

  setFilePreviewProvider(pluginId: string | null, workspaceId?: string): Promise<void> {
    return this.serialize(async () => {
      if (this.safeComposition || this.compositionError) {
        throw new PluginApiError('E_SERVICE_UNAVAILABLE', '请在组合配置可用的正常模式中切换文件预览');
      }
      if (pluginId !== null) {
        const entry = this.readyFilePreviewProvider(pluginId);
        if (!entry) throw new PluginApiError('E_SERVICE_UNAVAILABLE', '文件预览提供方尚未就绪');
        if (!workspaceId || !this.permissions?.isGranted(entry.info, FILE_PREVIEW_PERMISSION, workspaceId)) {
          throw new PluginApiError('E_PERMISSION_DENIED', '请先为当前工作区授权 file:preview');
        }
      }
      this.composition.setFilePreviewProvider(pluginId);
      this.host.setDefaultBindings(this.composition.contractBindings);
    });
  }

  async renderPeerFilePreview(
    workspaceId: string,
    request: FilePreviewRequest,
    opts?: { sessionId?: string; explicitInstanceId?: string; requireExplicitMatch?: boolean },
  ): Promise<{
    preview: (FilePreviewResult & { pluginId: string; instanceId: string; pluginName: string }) | null;
    resolvedInstanceId: string | null;
    boundInstanceId: string | null;
    boundSource: string;
    dependencyStatus: 'ready' | 'unavailable' | 'unauthorized' | 'unsupported_extension' | 'failed';
    dependencyMessage?: string;
  }> {
    const resolvedBinding = this.resolveCapabilityBinding(PEER_CONTRACTS.filePreview, {
      sessionId: opts?.sessionId,
      workspaceId,
    });
    const targetId = opts?.explicitInstanceId ?? resolvedBinding.instanceId;
    if (!targetId) {
      return {
        preview: null,
        resolvedInstanceId: null,
        boundInstanceId: resolvedBinding.instanceId,
        boundSource: resolvedBinding.source,
        dependencyStatus: 'unavailable',
        dependencyMessage: '当前组合未启用任何文件预览插件',
      };
    }

    const entry = this.readyFilePreviewProvider(targetId);
    if (!entry) {
      return {
        preview: null,
        resolvedInstanceId: targetId,
        boundInstanceId: resolvedBinding.instanceId,
        boundSource: resolvedBinding.source,
        dependencyStatus: 'unavailable',
        dependencyMessage: `文件查看器 ${targetId} 当前已停用或未就绪`,
      };
    }

    if (!this.permissions?.isGranted(entry.info, FILE_PREVIEW_PERMISSION, workspaceId)) {
      return {
        preview: null,
        resolvedInstanceId: targetId,
        boundInstanceId: resolvedBinding.instanceId,
        boundSource: resolvedBinding.source,
        dependencyStatus: 'unauthorized',
        dependencyMessage: `文件查看器 ${entry.info.name} 未获得此工作区的 file:preview 权限`,
      };
    }

    const exts = entry.info.contributes.filePreview?.extensions ?? [];
    const ext = path.extname(request.relativePath).toLowerCase();
    if (!exts.includes('*') && !exts.includes(ext)) {
      return {
        preview: null,
        resolvedInstanceId: targetId,
        boundInstanceId: resolvedBinding.instanceId,
        boundSource: resolvedBinding.source,
        dependencyStatus: 'unsupported_extension',
      };
    }

    const bindingsBefore = this.composition.extensionBindings;
    const contractBindingsBefore = this.composition.contractBindings;
    let revoked = false;
    const unsubscribe = this.permissions.onChange((event) => {
      if (event.pluginId === entry.pluginId && event.capability === FILE_PREVIEW_PERMISSION
        && event.workspaceId === workspaceId && !this.permissions?.isGranted(entry.info, FILE_PREVIEW_PERMISSION, workspaceId)) {
        revoked = true;
      }
    });
    try {
      const result = await entry.process.call<unknown>('host.filePreview.render', { request }, 600, entry.runId);
      if (
        revoked
        || this.readyFilePreviewProvider(targetId) !== entry
        || !this.permissions.isGranted(entry.info, FILE_PREVIEW_PERMISSION, workspaceId)
        || (opts?.requireExplicitMatch && (bindingsBefore !== this.composition.extensionBindings || this.filePreviewProviderId !== targetId))
        || (!opts?.explicitInstanceId && contractBindingsBefore['filePreview.v1'] !== this.composition.contractBindings['filePreview.v1'])
      ) {
        return {
          preview: null,
          resolvedInstanceId: targetId,
          boundInstanceId: resolvedBinding.instanceId,
          boundSource: resolvedBinding.source,
          dependencyStatus: 'failed',
          dependencyMessage: '查看器状态或权限已变更，已丢弃过期结果',
        };
      }
      if (result === null) {
        return {
          preview: null,
          resolvedInstanceId: targetId,
          boundInstanceId: resolvedBinding.instanceId,
          boundSource: resolvedBinding.source,
          dependencyStatus: 'ready',
        };
      }
      const parsed = FilePreviewResultSchema.safeParse(result);
      if (!parsed.success) {
        this.appendHostLog(entry.pluginId, 'warn', '文件预览返回了无效的结果，已使用内置预览');
        return {
          preview: null,
          resolvedInstanceId: targetId,
          boundInstanceId: resolvedBinding.instanceId,
          boundSource: resolvedBinding.source,
          dependencyStatus: 'failed',
          dependencyMessage: '文件查看器返回了无效的输出格式',
        };
      }
      return {
        preview: { ...parsed.data, pluginId: entry.pluginId, instanceId: targetId, pluginName: entry.info.name },
        resolvedInstanceId: targetId,
        boundInstanceId: resolvedBinding.instanceId,
        boundSource: resolvedBinding.source,
        dependencyStatus: 'ready',
      };
    } catch (error) {
      const reason = error instanceof PluginApiError ? error.code : 'E_INTERNAL';
      this.appendHostLog(entry.pluginId, 'warn', `文件预览调用失败，已使用内置预览 (${reason})`);
      return {
        preview: null,
        resolvedInstanceId: targetId,
        boundInstanceId: resolvedBinding.instanceId,
        boundSource: resolvedBinding.source,
        dependencyStatus: 'failed',
        dependencyMessage: `文件查看器调用失败 (${reason})`,
      };
    } finally {
      unsubscribe();
    }
  }

  async renderFilePreview(workspaceId: string, request: FilePreviewRequest) {
    const pluginId = this.filePreviewProviderId;
    if (!pluginId) return null;
    const res = await this.renderPeerFilePreview(workspaceId, request, {
      explicitInstanceId: pluginId,
      requireExplicitMatch: true,
    });
    return res.preview;
  }

  restoreComposition(modeOrUseDefaults: boolean | 'previous' | 'builtin' | 'empty'): Promise<void> {
    return this.serialize(async () => {
      if (modeOrUseDefaults === 'empty') {
        this.composition.restore(undefined, { empty: true });
      } else {
        const useDefaults = modeOrUseDefaults === true || modeOrUseDefaults === 'builtin';
        this.composition.restore(useDefaults ? this.installedNames() : undefined);
      }
      await this.loadRegistry();
      await this.isolated?.awaitPendingDisposals();
    });
  }

  private serialize<T>(action: () => Promise<T>): Promise<T> {
    const result = this.mutation.then(action);
    this.mutation = result.then(() => undefined, () => undefined);
    return result;
  }

  takeRegistryChanged(): boolean {
    const changed = this.registryChanged;
    this.registryChanged = false;
    return changed;
  }

  hasLoadedRegistry(): boolean {
    return this.hasLoadedRegistryFlag;
  }

  ensureBootstrapped(): Promise<void> {
    if (this.hasLoadedRegistryFlag) return Promise.resolve();
    if (!this.bootstrapPromise) {
      this.bootstrapPromise = this.reloadAll()
        .then(() => undefined)
        .finally(() => {
          this.bootstrapPromise = null;
        });
    }
    return this.bootstrapPromise;
  }

  reloadAll(): Promise<InstalledPluginInfo[]> {
    return this.serialize(async () => {
      await this.loadRegistry();
      return this.listInstalled();
    });
  }

  private bundledRecord({ pack, dir }: BundledRevision, enabled: boolean): LoadedPluginRecord {
    return {
      info: { ...pack.manifest, builtin: true, sourceKind: 'bundled', instanceId: pack.manifest.id,
        enabled, sourcePath: null, loadError: null,
        hasRuntimeHook: Boolean(pack.manifest.contributes.hooks?.length), packageDigest: pack.digest },
      packageRoot: dir, digest: pack.digest,
    };
  }

  private async replaceBundled(next: Map<string, LoadedPluginRecord>, commit: () => void) {
    const previous = new Map(this.plugins);
    const active = [...this.instances.keys()].filter(id => this.host.status(id)?.state === 'ACTIVE');
    let release!: () => void;
    this.switchingBundled = new Promise<void>(resolve => { release = resolve; });
    try {
      await this.activate(next);
      await this.isolated?.awaitPendingDisposals();
      for (const id of active) {
        const status = this.host.status(id);
        if (status?.state !== 'ACTIVE') throw new Error(`${id} 更新失败：${status?.error ?? status?.state}`);
      }
      commit();
    } catch (error) {
      await this.activate(previous);
      await this.isolated?.awaitPendingDisposals();
      throw error;
    } finally {
      this.switchingBundled = undefined;
      release();
    }
  }

  /** Only accepted from the desktop parent process, never from the HTTP bridge. */
  private readUpdate(directory:string) {
    if (this.safeComposition || this.compositionError || !this.bundledPluginsDir) throw Error('当前不能更新插件');
    return readPluginUpdate(directory,this.bundledPluginsDir,id=>{
      const old=this.plugins.get(id);
      if (this.developmentRoots.has(id)||this.edits.status(id).directory) throw Error(id+' 正在监听工作目录，已保留本地修改');
      return old?.info.sourceKind==='bundled'&&old.digest?{digest:old.digest,release:this.edits.status(id).release}:undefined;
    });
  }

  desktopPreview(directory: string) {
    if (this.safeComposition || this.compositionError) throw new Error('请先退出恢复模式');
    if (fs.existsSync(path.join(directory,'harnessmate-update.json'))) return this.readUpdate(directory).review;
    const pack = readPluginPackage(directory);
    const {id, name, version, permissions, executionMode} = pack.manifest;
    const old = this.plugins.get(id);
    if (!old?.info.builtin) this.validateManifest(pack.manifest, this.plugins, true);
    return {id, name, version, permissions, executionMode, builtin: !!old?.info.builtin,
      directory, digest: pack.digest, expected: old?.digest ?? null};
  }

  async desktopProject(input:Record<string,string>):Promise<unknown> {
    const {action,directory,id} = input;
    if (this.safeComposition || this.compositionError) throw new Error('恢复模式不能修改插件');
    if (!directory || !path.isAbsolute(directory) || fs.realpathSync(directory)!==directory) throw new Error('工作区目录无效');
    if (action==='create') return {...createPagePlugin(directory),state:'created',next:'编辑 ui/index.html 和 harnessmate-plugin.json，然后 check 和 connect'};
    if (action==='export' && id) return this.desktopEdit({action:'copy',id,directory});
    if (action==='baseline' && id && this.bundledPluginsDir && this.plugins.get(id)?.info.builtin) {
      return {from:readPluginPackage(path.join(this.bundledPluginsDir,id)).digest};
    }
    if (action==='status') {
      const currentId=id||this.desktopImports.status(directory,input.sessionId!)?.id||readPluginPackage(directory).manifest.id;
      const record=this.plugins.get(currentId);
      const info=record?.info;
      const edit=info?.builtin?this.edits.status(currentId,record?.digest):undefined;
      return {id:currentId,version:info?.version,digest:record?.digest,enabled:info?.enabled,release:edit?.release,
        runtime:info && this.host.status(info.instanceId??currentId)?.state,
        linked:edit?edit.directory===directory&&edit.watching:info?.devSourceDir===directory&&this.devWatcher.isWatching(currentId),
        error:edit?.error||info?.loadError,request:this.desktopImports.status(directory,input.sessionId!)};
    }
    const review=this.desktopPreview(directory);
    if(id&&id!==review.id) throw new Error('插件 ID 与工作目录不匹配');
    if(action==='check') return {...review,state:'validated',unchanged:review.id!=='@update'&&review.digest===review.expected};
    if(action==='reload') {
      const current=this.plugins.get(review.id);
      if (current?.info.builtin && this.edits.status(review.id).directory===directory) {
        await this.desktopEdit({id:review.id,action:'refresh'},true);
      } else if (current?.info.devSourceDir===directory) {
        await this.reloadDevPlugin(review.id,false);
        this.notifyChange();
      } else throw new Error('此目录未关联，请先 connect');
      const status=await this.desktopProject({...input,action:'status',id:review.id}) as {digest?:string};
      return {...status,savedDigest:review.digest,loaded:status.digest===review.digest};
    }
    if (!['connect','install'].includes(action!) || !input.sessionId) throw new Error('不支持的操作');
    if(action==='connect'&&review.id==='@update')throw Error('更新包请使用 install');
    return this.desktopImports.submit(review,action==='connect',input.sessionId);
  }

  async desktopImport(review: DesktopReview, watch: boolean, peer=true) {
    const { id, directory, digest, expected } = review;
    if (!id || !digest || expected === undefined || !path.isAbsolute(directory) ||
        fs.realpathSync(directory) !== directory) throw new Error('请重新选择插件目录并确认版本');
    if (id==='@update') return this.serialize(async()=>{
      if (!peer || watch || this.isBusy()) throw Error('请在空闲时确认安装更新包');
      const batch=this.readUpdate(directory);
      if(batch.review.digest!==digest||expected!==batch.review.expected)throw new PluginRevisionConflictError();
      await this.edits.installBatch(batch.items,batch.review.version,async(targets,commit)=>{
        const next=new Map(this.plugins);
        for(const [name,target] of targets)next.set(name,this.bundledRecord(target,next.get(name)!.info.enabled));
        await this.replaceBundled(next,commit);
      });
      this.notifyChange();
      return batch.review;
    });
    if (this.plugins.get(id)?.info.builtin) {
      if (!peer) throw new Error('修改内置插件需要本机信任');
      if (!expected) throw new PluginRevisionConflictError();
      return this.desktopEdit({action:watch?'watch':'install',id, directory, digest, expected});
    }
    const plugins = watch ? await this.linkDevPlugin(directory, peer?id:undefined, review)
      : await this.installPlugin({mode:'local_dir', dirPath:directory, expectedDigest:digest,
          expectedInstalledDigest:expected, trustCode:true}, peer?review:undefined);
    this.notifyChange();
    const plugin = plugins.find(p=>p.id===id);
    return {id, digest:plugin?.packageDigest, active:plugin?.runtimeState==='ACTIVE',
      directory:watch?directory:undefined, error:plugin?.loadError};
  }

  private emitInboxChanged(): void {
    try { this.inboxChangeListener?.(); } catch { /* Best-effort UI notification. */ }
  }

  setInboxChangeListener(listener: () => void): void {
    this.inboxChangeListener = listener;
  }

  startInboxWatch(): void {
    if (this.safeComposition || this.compositionError) return;
    this.inbox.start();
  }

  getPluginInboxDir(): string {
    return this.inbox.ensureDir();
  }

  setPluginInboxDir(nextDir: string | null): PluginInboxScanResult {
    this.inbox.setDir(nextDir);
    return this.scanPluginInbox();
  }

  scanPluginInbox(): PluginInboxScanResult {
    return inspectPluginInbox({
      dataDir: this.dataDir,
      inboxDir: this.inbox.getDir(),
      defaultInboxDir: this.inbox.defaultDir,
      isCustomDir: this.inbox.isCustomDir(),
      bundledPluginsDir: this.bundledPluginsDir,
      hostVersion: this.hostVersion,
      safeMode: Boolean(this.safeComposition || this.compositionError),
      jobs: this.desktopImports.listJobs(),
      getLivePlugin: (id) => {
        const record = this.plugins.get(id);
        if (!record) return undefined;
        const editStatus = record.info.sourceKind === 'bundled' ? this.edits.status(id, record.digest) : undefined;
        return {
          id,
          name: record.info.name,
          version: record.info.version,
          builtin: Boolean(record.info.builtin),
          sourceKind: record.info.sourceKind,
          digest: record.digest,
          executionMode: record.info.executionMode,
          release: editStatus?.release,
          isWatchingWorkdir: Boolean(editStatus?.directory),
          isDevWatcherActive: this.developmentRoots.has(id) || this.devWatcher.isWatching(id),
        };
      },
      validateStandalone: (pack) => this.validateManifest(pack.manifest, this.plugins, true),
    });
  }

  installPluginInbox(req: {
    sourcePath: string;
    digest: string;
    expected: string | null;
    peer: boolean;
  }) {
    if (this.safeComposition || this.compositionError) throw new Error('请先退出恢复模式');
    const scan = this.scanPluginInbox();
    const pkg = scan.packages.find((item) => item.sourcePath === req.sourcePath);
    if (!pkg) throw new Error('收件箱中已找不到该更新包，请刷新检测');
    if (pkg.status !== 'ready') throw new Error(pkg.reason || '该更新包当前不可安装');
    if (!pkg.digest || pkg.digest !== req.digest || pkg.expected !== req.expected) {
      throw new PluginRevisionConflictError();
    }
    if (pkg.builtin && !req.peer) throw new Error('更新内置插件需要本机信任');
    const job = this.desktopImports.enqueueApproved(
      pkg.sourcePath,
      {
        id: pkg.reviewId,
        directory: pkg.directory,
        digest: pkg.digest,
        expected: pkg.expected,
        builtin: pkg.builtin,
      },
      false,
      req.peer,
      {
        onStateChange: () => this.emitInboxChanged(),
        onApplied: () => {
          try { archiveInboxEntry(pkg.sourcePath, this.inbox.getDir()); } catch { /* Best-effort archive. */ }
          this.notifyChange();
        },
      },
    );
    return {
      job,
      busy: this.isBusy(),
      package: pkg,
    };
  }

  cancelPluginInbox(sourcePath: string) {
    const cancelled = this.desktopImports.cancel(sourcePath);
    if (cancelled) this.emitInboxChanged();
    return { cancelled };
  }

  archivePluginInbox(sourcePath: string) {
    const archivedTo = archiveInboxEntry(sourcePath, this.inbox.getDir());
    this.emitInboxChanged();
    return { archivedTo };
  }

  listCustomizedBundledPlugins() {
    return {
      safeMode: !!this.safeComposition,
      items: this.edits.listCustomized((id) => this.plugins.get(id)?.digest),
    };
  }

  desktopRecoveryBatch(action: 'rollback-all' | 'reset-all') {
    return this.serialize(async () => {
      if (!this.bundledPluginsDir) throw new Error('当前环境没有预装插件目录');
      if ((this.safeComposition || this.compositionError) && action !== 'reset-all') {
        throw new Error('恢复模式只能恢复随包原版');
      }
      if (this.isBusy()) throw new Error('有活动轮次，请等待结束后再回退插件');
      const result = await this.edits.recoverBatch(
        action,
        (id) => {
          const old = this.plugins.get(id);
          if (old?.info.sourceKind !== 'bundled') return undefined;
          const dir = path.join(this.bundledPluginsDir!, id);
          if (!fs.existsSync(dir)) return undefined;
          const pack = readPluginPackage(dir);
          if (pack.manifest.id !== id) return undefined;
          return { dir, pack };
        },
        async (targets, commit) => {
          const next = new Map(this.plugins);
          for (const [id, target] of targets) {
            const old = next.get(id);
            if (!old) continue;
            next.set(id, this.bundledRecord(target, old.info.enabled));
          }
          await this.replaceBundled(next, commit);
        },
      );
      if (result.count > 0) {
        this.notifyChange();
        for (const id of result.ids) {
          this.appendHostLog(id, 'info', `批量恢复 ${action} · ${this.plugins.get(id)?.digest?.slice(0, 12)}`);
        }
      }
      return result;
    });
  }

  desktopEdit(req: DesktopEditRequest, automatic = false) {
    return this.serialize(() => this.desktopEditUnlocked(req, automatic));
  }

  private async desktopEditUnlocked(req: DesktopEditRequest, automatic = false) {
    const { id, action } = req;
    const old = this.plugins.get(id);
    if (action === 'copy' && old?.packageRoot && !old.info.builtin && req.directory) {
      const pack = readPluginPackage(old.packageRoot);
      if (pack.digest !== old.digest || pack.manifest.id !== id) throw new PluginRevisionConflictError();
      return { directory: exportPluginFiles(req.directory, id, pack.files) };
    }
    if (!/^[a-z0-9][a-z0-9._-]{0,95}$/.test(id) || old?.info.sourceKind !== 'bundled'
        || !old.packageRoot || !old.digest || !this.bundledPluginsDir) throw new Error('找不到对应的内置插件');
    if (action === 'status') return { ...this.edits.status(id, old.digest), safeMode: !!this.safeComposition };
    if ((this.safeComposition || this.compositionError) && action !== 'reset') throw new Error('恢复模式只能恢复随包原版');
    if (this.developmentRoots.has(id)) throw new Error('源码监听正在接管此插件，请在普通模式自定义');
    if (this.isBusy() && !['copy', 'preview', 'detach'].includes(action)) {
      if (automatic) { this.edits.schedule(id, 1000); return { pending: true }; }
      throw new Error('有活动轮次，请等待结束后再切换插件');
    }
    const dir = path.join(this.bundledPluginsDir, id);
    const pack = readPluginPackage(dir);
    if (pack.manifest.id !== id) throw new Error('内置插件身份不匹配');
    const result = await this.edits.change(req, { dir, pack }, { dir: old.packageRoot, digest: old.digest },
      async (target, commit) => {
        if (target.dir === old.packageRoot && target.pack.digest === old.digest) return commit();
        await this.replaceBundled(new Map(this.plugins).set(id, this.bundledRecord(target, old.info.enabled)), commit);
      });
    if (action !== 'copy' && action !== 'preview') {
      this.notifyChange();
      this.appendHostLog(id, 'info', `自定义插件 ${action} · ${this.plugins.get(id)?.digest?.slice(0, 12)}`);
    }
    return result;
  }

  /** Only the local source launcher supplies these immutable build directories.
   * Installed plugins and the HTTP DevMode API never acquire bundled trust. */
  applyBundledBuild(root: string, ids: readonly string[], busy: (changedIds?: readonly string[]) => boolean): Promise<'busy' | 'unchanged' | 'applied'> {
    return this.serialize(async () => {
      if (this.safeComposition || this.compositionError) throw new Error('恢复模式下不能替换预装插件');
      const next = new Map(this.plugins);
      const changed = new Map<string, string>();
      for (const id of ids) {
        const old = this.plugins.get(id);
        if (this.edits.status(id).customized) throw new Error(`请先恢复 ${id} 的随包版本，避免覆盖自定义修改`);
        if (!/^[a-z0-9][a-z0-9._-]{0,95}$/.test(id) || old?.info.sourceKind !== 'bundled') {
          throw new Error(`只能更新已预装的插件：${id}`);
        }
        const dir = path.join(root, id);
        if (fs.realpathSync(dir) !== dir) throw new Error('开发产物目录不能是链接');
        const pack = readPluginPackage(dir);
        if (pack.manifest.id !== id || pack.manifest.executionMode !== old.info.executionMode) {
          throw new Error(`插件身份或执行模式变化，请重新启动：${id}`);
        }
        if (pack.digest === old.digest) continue;
        next.set(id, this.bundledRecord({ pack, dir }, old.info.enabled));
        changed.set(id, dir);
      }
      if (!changed.size) return 'unchanged';
      if (busy([...changed.keys()])) return 'busy';
      await this.replaceBundled(next, () => {});
      for (const [id, dir] of changed) {
        this.developmentRoots.set(id, dir);
        this.appendHostLog(id, 'info', `开发构建已切换 ${next.get(id)?.digest?.slice(0, 12)}`);
      }
      return 'applied';
    });
  }

  private async loadRegistry(): Promise<void> {
    this.hasLoadedRegistryFlag = true;
    const next = new Map<string, LoadedPluginRecord>();
    const originals = new Map<string, LoadedPluginRecord>();
    try {
      this.composition.reload(this.getDisabledIds(), Boolean(this.safeComposition));
      this.compositionError = undefined;
    } catch (error) {
      this.compositionError = error instanceof Error ? error.message : String(error);
    }

    if (this.bundledPluginsDir && fs.existsSync(this.bundledPluginsDir)) {
      const bundledDirs = fs
        .readdirSync(this.bundledPluginsDir, { withFileTypes: true })
        .sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of bundledDirs) {
        if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
        const dir = this.developmentRoots.get(entry.name) ?? path.join(this.bundledPluginsDir, entry.name);
        if (!fs.existsSync(path.join(dir, MANIFEST_FILE))) continue;
        try {
          const pack = readPluginPackage(dir);
          const enabled = this.desiredEnabled(pack.manifest.id, true);
          const id = pack.manifest.id;
          const baseline = this.bundledRecord({ pack, dir }, enabled);
          next.set(id, baseline);
          if (!this.safeComposition && !this.compositionError && !this.developmentRoots.has(id)) {
            try {
              const custom = this.edits.restore(pack);
              if (custom) {
                originals.set(id, baseline);
                next.set(id, this.bundledRecord(custom, enabled));
              }
            } catch (error) {
              this.edits.fail(id, error);
              this.appendHostLog(id, 'error', '已使用随包原版 ' + String(error));
            }
          }
        } catch (error) {
          this.appendHostLog(entry.name, 'error', `预装插件加载失败: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    }

    const directories = fs.readdirSync(this.pluginsDir, { withFileTypes: true });
    for (const entry of directories) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
      const root = path.join(this.pluginsDir, entry.name);
      let manifest: PluginManifest | undefined;
      try {
        const pointer = readRevisionPointer(root);
        const directory = pointer ? revisionDirectory(root, pointer.current) : root;
        if (!pointer && !fs.existsSync(path.join(root, MANIFEST_FILE))) continue;
        const pack = readPluginPackage(directory, pointer?.currentDigest);
        manifest = pack.manifest;
        if (pointer?.currentDigest && pointer.currentDigest !== pack.digest) {
          throw new Error('插件文件已变更，请重新预览并安装');
        }
        if (next.has(pack.manifest.id)) throw new Error('插件 ID 重复');
        if (this.devWatcher.has(pack.manifest.id)) continue; // do not initialize the shadowed package
        const peer = !!(pointer?.currentLocal && pointer.currentTrusted && pointer.currentDigest === pack.digest);
        this.validateManifest(pack.manifest, next, peer);
        if (pointer?.currentDigest === pack.digest && requiresPluginTrust(manifest) && !pointer.currentTrusted) {
          // Keep a verified snapshot discoverable, but expose no executable
          // contributions or runtime until the user previews and accepts it.
          next.set(manifest.id, { digest: pack.digest, info: {
            id: manifest.id, name: manifest.name, version: manifest.version,
            description: manifest.description, category: manifest.category, contributes: {},
            builtin: false, enabled: false, sourcePath: root, packageDigest: pack.digest,
            requiresReconfirmation: true, canRollback: Boolean(pointer.previous), hasRuntimeHook: false,
            loadError: '此版本缺少信任确认，请在插件中心重新预览并确认信任',
          } });
          continue;
        }
        this.checkPackageTrust(pack, pointer?.currentDigest, pointer?.currentTrusted);
        const enabled = this.desiredEnabled(pack.manifest.id, false);
        const record = await this.prepare(pack, directory, root, enabled, Boolean(pointer?.previous));
        if (peer) record.info.desktopPeer = true;
        next.set(pack.manifest.id, record);
      } catch (error) {
        const previous = [...this.plugins.values()].find((record) => record.info.sourcePath === root);
        const message = error instanceof Error ? error.message : String(error);
        if (previous?.packageRoot && !next.has(previous.info.id) && !previous.runtime?.failed && !requiresPluginTrust(previous.info)) {
          previous.info.loadError = message;
          next.set(previous.info.id, previous);
        } else {
          const preferredId = previous?.info.id ?? manifest?.id;
          const id = preferredId && !next.has(preferredId) && !preferredId.startsWith('core.')
            ? preferredId : `broken.${entry.name}`;
          next.set(id, { info: {
            ...previous?.info,
            id, name: previous?.info.name ?? manifest?.name ?? entry.name,
            version: previous?.info.version ?? manifest?.version ?? '0.0.0',
            description: previous?.info.description ?? manifest?.description ?? '插件加载失败',
            category: previous?.info.category ?? manifest?.category ?? 'workflow',
            contributes: {}, builtin: false, enabled: false, packageDigest: undefined, requiresReconfirmation: undefined,
            sourcePath: root, hasRuntimeHook: false, loadError: message,
            canRollback: Boolean(this.tryPrevious(root)),
          } });
        }
      }
    }

    // Use the last accepted revision on startup, even when the source has unapplied edits.
    for (const devLink of this.devWatcher.list()) {
      if (next.get(devLink.id)?.info.builtin) continue;
      try {
        const record = await this.prepareDevRevision(devLink, this.desiredEnabled(devLink.id, false), next);
        next.set(devLink.id, record);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.appendHostLog(devLink.id, 'error', `开发插件加载失败: ${message}`);
        next.set(devLink.id, {
          info: {
            id: devLink.id,
            name: devLink.id,
            version: '0.0.0-dev',
            description: '开发模式插件加载失败',
            category: 'workflow',
            contributes: {},
            builtin: false,
            enabled: false,
            sourcePath: devLink.dirPath,
            devMode: true,
            devSourceDir: devLink.dirPath,
            devTrustedLocal: devLink.trustedLocal,
            canRollback: Boolean(devLink.previous),
            hasRuntimeHook: false,
            loadError: message,
          },
        });
      }
    }
    if (this.safeComposition || this.compositionError) this.devWatcher.close();
    else this.devWatcher.startAllWatchers();

    await this.activate(next);
    const restored = new Map(this.plugins);
    for (const [id, baseline] of originals) {
      if (this.enabledInstanceIds(id).some(instance => this.host.status(instance)?.state === 'FAILED')) {
        this.edits.fail(id, '自定义版本启动失败，已使用随包原版');
        restored.set(id, baseline);
        originals.delete(id);
      }
    }
    if ([...restored].some(([id, record]) => record !== this.plugins.get(id))) await this.activate(restored);
    this.edits.watch(new Set(originals.keys()));
  }

  private tryPrevious(root: string): string | undefined {
    try { return readRevisionPointer(root)?.previous; } catch { return undefined; }
  }

  private async activate(next: Map<string, LoadedPluginRecord>): Promise<void> {
    const previousAdapters = this.registry.listAdapters();
    const composition = this.resolvedComposition(next);
    this.host.setDefaultBindings(composition.bindings ?? {});

    const nextInstances = new Map<string, LoadedPluginRecord>();
    const definitions: HostPlugin[] = [];
    const seenPlugins = new Set<string>();

    for (const entry of composition.entries) {
      const pkg = next.get(entry.name) ?? next.get(entry.id);
      if (!pkg) continue;
      seenPlugins.add(pkg.info.id);
      const { info, digest, packageRoot } = pkg;
      const enabled = !entry.disabled && !info.requiresReconfirmation && (!info.loadError || Boolean(packageRoot)) &&
        (!this.safeComposition || info.builtin);
      const trustedLocal = hasLocalTrust(info);
      const isInProcessPackage = Boolean(
        info.main &&
        packageRoot &&
        info.executionMode === 'in-process' &&
        trustedLocal,
      );
      const revision = JSON.stringify([
        digest,
        trustedLocal,
        { ...this.getInstanceConfig?.(entry.id), ...entry.config },
        entry.bindings,
        info.inject,
        info.provides,
        this.restartGeneration.get(entry.id) ?? this.restartGeneration.get(info.id) ?? 0,
        this.permissionRevision.get(info.id) ?? 0,
      ]);
      const instRecord: LoadedPluginRecord = {
        ...pkg,
        info: {
          ...info,
          instanceId: entry.id,
          enabled,
          bindings: Object.keys(entry.bindings).length > 0 ? entry.bindings : undefined,
        },
      };
      nextInstances.set(entry.id, instRecord);
      if (entry.id === info.id || !nextInstances.has(info.id)) {
        next.set(info.id, instRecord);
      }
      if (isInProcessPackage && info.main && packageRoot) {
        const entryFile = path.resolve(packageRoot, info.main.replace(/\\/g, '/'));
        definitions.push({
          id: entry.id,
          pluginId: info.id,
          enabled,
          revision,
          inject: info.inject,
          provides: info.provides,
          dependencies: info.dependencies ? Object.values(info.dependencies) : undefined,
          bindings: entry.bindings,
          config: { ...this.getInstanceConfig?.(entry.id), ...entry.config },
          apply: async (ctx: HostPluginContext, cfg: Readonly<Record<string, unknown>>) => {
            this.loadedInProcessEntries.add(entryFile);
            const url = pathToFileURL(entryFile);
            // A full rescan can find new bytes at the same URL. Development builds
            // also change the directory so imports of sibling modules are fresh.
            if (digest) url.searchParams.set('revision', digest);
            const mod = (await import(url.href)) as {
              apply?: (c: HostPluginContext, config: Readonly<Record<string, unknown>>) => void | Promise<void>;
              default?: { apply?: (c: HostPluginContext, config: Readonly<Record<string, unknown>>) => void | Promise<void> } | ((c: HostPluginContext, config: Readonly<Record<string, unknown>>) => void | Promise<void>);
            };
            const fn =
              typeof mod.apply === 'function'
                ? mod.apply
                : typeof mod.default === 'function'
                  ? mod.default
                  : typeof mod.default?.apply === 'function'
                    ? mod.default.apply
                    : null;
            if (!fn) {
              throw new PluginApiError('E_INVALID_INPUT', `插件 ${info.id} 入口缺少 apply 导出`);
            }
            await fn(ctx, cfg);
          },
        });
      } else if (info.main && packageRoot && digest && this.isolated) {
        definitions.push(this.isolated.createHostPlugin({
          info: instRecord.info,
          instanceId: entry.id,
          packageRoot,
          entryRelativePath: info.main,
          digest,
          enabled,
          config: { ...this.getInstanceConfig?.(entry.id), ...entry.config },
          bindings: entry.bindings,
          trustedLocal,
          revision,
        }));
      } else {
        definitions.push({
          id: entry.id,
          pluginId: info.id,
          enabled,
          revision,
          error: info.loadError && !packageRoot && !info.builtin ? info.loadError : undefined,
          inject: info.inject,
          provides: info.provides,
          dependencies: info.dependencies ? Object.values(info.dependencies) : undefined,
          bindings: entry.bindings,
          apply: () => {},
          config: { ...this.getInstanceConfig?.(entry.id), ...entry.config },
        });
      }
    }

    // Ensure non-composition records (e.g. broken.* or empty composition disabled records) reflect disabled state
    for (const [id, pkg] of next) {
      if (!seenPlugins.has(id)) {
        pkg.info.enabled = false;
      }
    }

    await this.host.reconcileAsync(definitions);
    this.instances = nextInstances;

    const wanted = new Map<string, NonNullable<PluginManifest['contributes']['harnesses']>[number]>();
    const hasAcpProvider = Boolean(
      this.host.get('harness.acp') || this.host.listServiceProviders('harness.driver.acp.v1').length > 0,
    );
    for (const [instanceId, rec] of nextInstances) {
      if (!rec.info.enabled || this.host.status(instanceId)?.state !== 'ACTIVE' || !hasAcpProvider) continue;
      for (const config of rec.info.contributes.harnesses ?? []) wanted.set(config.id, config);
    }
    for (const [id, record] of this.pluginHarnesses) {
      if (!wanted.has(id)) {
        if (this.registry.get(id) === record.adapter) this.registry.unregister(id);
        this.pluginHarnesses.delete(id);
        this.registryChanged = true;
      }
    }
    for (const [id, config] of wanted) {
      const old = this.pluginHarnesses.get(id);
      const current = this.registry.get(id);
      if (current && current !== old?.adapter) continue;
      const signature = JSON.stringify(config);
      if (current && old?.config === signature) continue;
      this.registry.registerCustomAcp(config);
      this.pluginHarnesses.set(id, { adapter: this.registry.get(id)!, config: signature });
      this.registryChanged = true;
    }
    for (const [id, record] of this.plugins) {
      if (record.runtime !== next.get(id)?.runtime) record.runtime?.retire();
    }
    this.plugins = next;
    const adapters = this.registry.listAdapters();
    this.registryChanged ||= adapters.length !== previousAdapters.length ||
      previousAdapters.some((adapter) => this.registry.get(adapter.id) !== adapter);
  }

  private desiredEnabled(id: string, builtin: boolean): boolean {
    if (this.safeComposition) {
      return builtin && !this.safeComposition.resolve([]).entries.find((e) => e.id === id || e.name === id)?.disabled;
    }
    if (this.compositionError && !builtin) return false;
    const installed = this.installedNames();
    if (!builtin && !installed.includes(id)) installed.push(id);
    return this.composition.resolve(installed).entries.some((e) => (e.id === id || e.name === id) && !e.disabled);
  }

  private async prepare(pack: PluginPackage, directory: string, root: string, enabled: boolean, canRollback: boolean) {
    const record: LoadedPluginRecord = {
      info: { ...pack.manifest, builtin: false, enabled, sourcePath: root, canRollback, loadError: null, packageDigest: pack.digest },
      packageRoot: directory,
      digest: pack.digest,
    };
    if (enabled && pack.manifest.entry) {
      const old = this.plugins.get(pack.manifest.id);
      if (old?.packageRoot === directory && old.digest === pack.digest && old.runtime?.reusable) {
        record.runtime = old.runtime;
      } else {
        const runtime = new PluginRuntime(path.join(directory, pack.manifest.entry.replace(/\\/g, '/')), (error) => {
          const active = this.plugins.get(pack.manifest.id);
          if (active?.runtime === runtime) active.info.loadError = error.message;
        });
        try {
          await runtime.initialize();
          if (!runtime.hooks.length) throw new Error('入口需导出 beforeTurn 或 onEvent');
          record.runtime = runtime;
        } catch (error) {
          runtime.retire();
          throw error;
        }
      }
      record.info.hasRuntimeHook = true;
    }
    return record;
  }

  validateManifest(manifest: PluginManifest, occupied = this.plugins, desktopPeer = false): void {
    const normalized = normalizePluginManifest(manifest);
    if (manifest.id.startsWith('core.') || manifest.id.startsWith('broken.')) throw new Error('插件 ID 使用了保留前缀');
    for (const service of normalized.provides ?? []) {
      if (isReservedServiceName(service)) {
        throw new PluginApiError('E_PERMISSION_DENIED', `服务 ${service} 为内置核心服务，不允许第三方提供`);
      }
      if (isBuiltinPublicService(service)) {
        if (!desktopPeer && !normalized.permissions?.includes(`service:provide:${service}`)) {
          throw new PluginApiError('E_PERMISSION_DENIED', `替换公共服务 ${service} 必须在 permissions 中声明 service:provide:${service}`);
        }
      } else if (!isPeerContractName(service) && !isThirdPartyCustomServiceName(service)) {
        throw new PluginApiError('E_INVALID_INPUT', `第三方服务 ${service} 必须带命名空间前缀，例如 acme.service`);
      }
    }
    if (normalized.provides?.length && !normalized.main) {
      throw new PluginApiError('E_INVALID_INPUT', '提供服务的插件必须声明 main 代码入口');
    }
    const other = [...occupied.values()].filter(({ info }) => info.id !== manifest.id);
    const commands = new Set<string>([...HarnessCommandNameSchema.options, 'quota', 'plugins']);
    const contributedHarnesses = new Set<string>();
    const commandNames = (plugin: PluginManifest) => [
      ...(plugin.contributes.slashCommands ?? []).map(({ command }) => command),
      ...(plugin.contributes.commands ?? []).map(({ command }) => command),
      ...(plugin.contributes.actions ?? []).map(({ command }) => command),
      ...(plugin.contributes.dataPanels ?? []).flatMap(({ copySummary }) => copySummary?.command ? [copySummary.command] : []),
    ];
    for (const { info } of other) {
      for (const name of commandNames(info)) commands.add(name);
      for (const config of info.contributes.harnesses ?? []) contributedHarnesses.add(config.id);
    }
    const owns = new Set((occupied.get(manifest.id)?.info.contributes.harnesses ?? []).map(({ id }) => id));
    for (const name of commandNames(manifest)) {
      if (commands.has(name)) throw new Error(`指令 /${name} 已被占用`);
      commands.add(name);
    }
    for (const config of manifest.contributes.harnesses ?? []) {
      const current = this.registry.get(config.id);
      const owned = (owns.has(config.id) || this.plugins.get(manifest.id)?.info.contributes.harnesses?.some(({ id }) => id === config.id))
        && this.pluginHarnesses.get(config.id)?.adapter === current;
      if (this.registry.isReserved(config.id) || contributedHarnesses.has(config.id) || (current && !owned)) {
        throw new Error(`Harness ID ${config.id} 已被占用`);
      }
      contributedHarnesses.add(config.id);
    }
    const panelIds = new Set<string>();
    const ownCommands = new Set(manifest.contributes.slashCommands?.map(({ command }) => command));
    for (const panel of manifest.contributes.panels ?? []) {
      if (panelIds.has(panel.id)) throw new Error(`面板 ID ${panel.id} 重复`);
      panelIds.add(panel.id);
      for (const action of panel.actions) {
        if (!ownCommands.has(action.command)) throw new Error(`面板操作必须引用本插件的指令 /${action.command}`);
      }
    }
    const { projections, dataPanels, actions, programs } = normalized.contributes;
    const programIds = new Set(programs?.map(({ id }) => id));
    if (programIds.size !== (programs?.length ?? 0)) throw new Error('插件处理程序 ID 不能重复');
    for (const action of actions ?? []) {
      if (action.kind === 'program' && !programIds.has(action.program)) {
        throw new Error(`动作 /${action.command} 引用了不存在的处理程序 ${action.program}`);
      }
    }
    const projectionIds = new Set<string>();
    for (const projection of projections ?? []) {
      if (projectionIds.has(projection.id)) throw new Error(`事件投影 ID ${projection.id} 重复`);
      if (new Set(projection.events).size !== projection.events.length) throw new Error(`事件投影 ${projection.id} 含有重复事件`);
      projectionIds.add(projection.id);
    }
    for (const panel of dataPanels ?? []) {
      if (panelIds.has(panel.id)) throw new Error(`面板 ID ${panel.id} 重复`);
      if (!projectionIds.has(panel.projection)) throw new Error(`面板 ${panel.id} 引用了不存在的事件投影 ${panel.projection}`);
      if (panel.defaultEvent && (!panel.filters?.includes('status') ||
        !projections?.find(({ id }) => id === panel.projection)?.events.includes(panel.defaultEvent))) {
        throw new Error(`面板 ${panel.id} 的默认事件需要状态筛选器与对应的投影事件`);
      }
      if (new Set(panel.columns.map(({ field }) => field)).size !== panel.columns.length) throw new Error(`面板 ${panel.id} 含有重复列`);
      panelIds.add(panel.id);
    }
    const slotKeys = new Set<string>();
    for (const slot of normalized.contributes.slots ?? []) {
      const slotKey = `${normalizePluginSlotKey(slot.slot)}:${slot.id}`;
      if (slotKeys.has(slotKey)) throw new Error(`UI 插槽项 ${slotKey} 重复`);
      slotKeys.add(slotKey);
    }
  }

  getInstancePackageRoot(instanceId: string): { packageRoot: string; digest?: string; runId?: string } | undefined {
    const rec = this.instances.get(instanceId) ?? this.plugins.get(instanceId);
    if (!rec || !rec.packageRoot || !this.isInstanceEnabled(instanceId)) return undefined;
    return {
      packageRoot: rec.packageRoot,
      digest: rec.digest,
      runId: this.isolated?.getRunId(instanceId),
    };
  }

  getPluginPackageRoot(pluginId: string): { packageRoot: string; digest?: string; runId?: string } | undefined {
    return this.getInstancePackageRoot(pluginId);
  }

  // During a hot swap the old instance can already be stopped while the
  // candidate is still starting. Resolve UI assets only from a settled instance.
  async getPluginUiRoot(id: string) {
    if (this.switchingBundled && !this.isInstanceEnabled(id)) await this.switchingBundled;
    return this.getPluginPackageRoot(id);
  }

  getDataPanel(pluginId: string, panelId: string) {
    const plugin = this.plugins.get(pluginId)?.info;
    if (!plugin || !this.isPluginEnabled(pluginId)) return undefined;
    const panel = plugin.contributes.dataPanels?.find(({ id }) => id === panelId);
    const projection = plugin.contributes.projections?.find(({ id }) => id === panel?.projection);
    return panel && projection ? { panel, projection } : undefined;
  }

  private toInstalledInfo(instanceId: string, { info, runtime }: LoadedPluginRecord): InstalledPluginInfo {
    const status = this.host.status(instanceId);
    const runId = this.isolated?.getRunId(instanceId);
    const runtimeSlots = this.isolated?.listSlots(instanceId);
    const routes = this.isolated?.listRoutes(instanceId);
    const providedContracts = this.host.listServiceProviders()
      .filter((p) => p.instanceId === instanceId)
      .map(({ contract, version, metadata }) => ({ contract, version, ...(metadata ? { metadata } : {}) }));
    const isTrustedLocal = hasLocalTrust(info);
    const runtimeMode = isTrustedLocal ? 'trusted-local' :
      (info.main || info.entry) ? 'isolated' : 'declarative';
    return {
      ...info,
      instanceId,
      sourceKind: info.sourceKind ?? (info.devMode ? 'dev' : info.builtin ? 'bundled' : 'installed'),
      runtimeState: runtime?.failed ? 'FAILED' : status?.state,
      missingServices: status?.missingServices,
      loadError: status?.error ?? info.loadError,
      ...(runId ? { runId } : {}),
      ...(runtimeSlots?.length ? { runtimeSlots } : {}),
      ...(routes?.length ? { routes } : {}),
      ...(providedContracts.length ? { providedContracts } : {}),
      runtimeMode,
    };
  }

  listInstalled(): InstalledPluginInfo[] {
    const out: InstalledPluginInfo[] = [];
    const emitted = new Set<string>();
    for (const [id, rec] of this.plugins) {
      out.push(this.toInstalledInfo(rec.info.instanceId ?? id, rec));
      emitted.add(rec.info.instanceId ?? id);
    }
    for (const [instanceId, rec] of this.instances) {
      if (!emitted.has(instanceId)) {
        out.push(this.toInstalledInfo(instanceId, rec));
      }
    }
    return out;
  }

  private isInstalledRelease(id: string, version: string, digest?: string): boolean {
    const current = this.plugins.get(id);
    return Boolean(current?.packageRoot && !current.info.loadError && current.info.version === version &&
      (!digest || current.digest === digest));
  }

  listCatalog(): PluginCatalogItem[] {
    const builtinItems: PluginCatalogItem[] = CURATED_PLUGIN_CATALOG.map((item) => ({
      ...item,
      installed: this.isInstalledRelease(item.id, item.version),
      source: 'builtin',
      compatible: true,
      incompatibleReason: null,
    }));
    const remoteItems: PluginCatalogItem[] = this.registryService.listEntries().map((item) => ({
      id: item.entry.id,
      name: item.entry.name,
      version: item.entry.version,
      description: item.entry.description,
      author: item.entry.author ?? item.publisherName,
      category: item.entry.category,
      engines: item.entry.engines,
      contributes: {},
      installed: this.isInstalledRelease(item.entry.id, item.entry.version, item.entry.packageDigest),
      tags: item.entry.tags,
      source: 'remote',
      registryUrl: item.registryUrl,
      publisherId: item.entry.publisherId,
      publisherName: item.publisherName,
      packageDigest: item.entry.packageDigest,
      signatureStatus: item.signatureStatus,
      compatible: item.compatible,
      incompatibleReason: item.incompatibleReason,
    }));
    return [...remoteItems, ...builtinItems];
  }

  /** Raw desktop resource services are reserved to bundled/trusted-local pages, not sandboxed plugin pages. */
  isTrustedLocalUiCaller(instanceId: string): boolean {
    const info = (this.instances.get(instanceId) ?? this.plugins.get(instanceId))?.info;
    return !!info && hasLocalTrust(info);
  }

  isInstanceEnabled(instanceId: string): boolean {
    const rec = this.instances.get(instanceId) ?? this.plugins.get(instanceId);
    return Boolean(rec?.info.enabled && this.host.status(instanceId)?.state === 'ACTIVE' && !rec.runtime?.failed);
  }

  isPluginEnabled(id: string): boolean {
    // Commands and grants belong to the package. Runtime access still uses
    // isInstanceEnabled with the exact instance id (including aliases).
    for (const [instanceId, record] of this.instances) {
      if (record.info.id === id && this.isInstanceEnabled(instanceId)) return true;
    }
    return false;
  }

  listActiveSlashCommands(): Array<PluginSlashCommand & { pluginId: string; pluginName: string }> {
    const cmds: Array<PluginSlashCommand & { pluginId: string; pluginName: string }> = [];
    for (const rec of this.plugins.values()) {
      if (!this.isPluginEnabled(rec.info.id)) continue;
      for (const cmd of rec.info.contributes.slashCommands ?? []) {
        cmds.push({
          ...cmd,
          pluginId: rec.info.id,
          pluginName: rec.info.name,
        });
      }
    }
    return cmds;
  }

  listActiveMcpPresets(): Array<PluginMcpPreset & { pluginId: string; pluginName: string }> {
    const presets: Array<PluginMcpPreset & { pluginId: string; pluginName: string }> = [];
    for (const rec of this.plugins.values()) {
      if (!this.isPluginEnabled(rec.info.id)) continue;
      for (const preset of rec.info.contributes.mcpPresets ?? []) {
        presets.push({
          ...preset,
          pluginId: rec.info.id,
          pluginName: rec.info.name,
        });
      }
    }
    return presets;
  }

  togglePlugin(id: string, enabled: boolean): Promise<InstalledPluginInfo[]> {
    return this.serialize(async () => {
      const record = this.instances.get(id) ?? this.plugins.get(id);
      if (!record) throw new Error(`Plugin not found: ${id}`);
      if (this.safeComposition && (enabled || record.info.builtin)) {
        throw new PluginApiError('E_NOT_SUPPORTED', '安全模式只允许停用第三方插件');
      }
      if (this.compositionError) throw new PluginApiError('E_INVALID_INPUT', '请先在「查看完整组合」中恢复组合配置');
      const pluginId = record.info.id;
      let candidate: LoadedPluginRecord = { ...record, info: { ...record.info, enabled }, runtime: undefined };
      if (enabled && !record.info.builtin) {
        if (!record.packageRoot) throw new Error('请先修复或回退损坏的插件');
        const pack = readPluginPackage(record.packageRoot, record.digest);
        if (record.packageRoot !== record.info.devSourceDir && record.digest !== pack.digest) {
          throw new Error('插件文件已变更，请重新预览并安装');
        }
        const occupied = new Map(this.plugins);
        occupied.delete(pluginId);
        this.validateManifest(pack.manifest, occupied, record.info.desktopPeer);
        candidate = await this.prepare(pack, record.packageRoot, record.info.sourcePath!, true, Boolean(record.info.canRollback));
        if (record.info.desktopPeer) candidate.info.desktopPeer = true;
        if (record.info.devMode) {
          candidate.info.devMode = true;
          candidate.info.devSourceDir = record.info.devSourceDir;
          candidate.info.devTrustedLocal = record.info.devTrustedLocal;
        }
      }
      try {
        this.composition.setEnabled(id, enabled, this.installedNames());
      } catch (error) {
        if (candidate.runtime !== record.runtime) candidate.runtime?.retire();
        throw error;
      }
      if (enabled) this.isolated?.clearCrashHistory(id);
      const nextPlugins = new Map(this.plugins);
      // Legacy entry hooks are shared by all instances of a package.
      if (enabled || !this.desiredEnabled(pluginId, record.info.builtin)) nextPlugins.set(pluginId, candidate);
      await this.activate(nextPlugins);
      if (!enabled) await this.isolated?.awaitPendingDisposals();
      return this.listInstalled();
    });
  }

  private checkInstalledDigest(id: string, expected: string | null | undefined) {
    const current = this.plugins.get(id);
    if (expected !== undefined && expected !== (current?.digest ?? null)) throw new PluginRevisionConflictError();
    return current;
  }

  getAuthoringBase(id: string, digest: string): PluginManifest {
    const current = this.checkInstalledDigest(id, digest);
    if (!current || current.info.builtin) throw new Error('找不到可修改的插件');
    return GeneratedPluginManifestSchema.parse(PluginManifestSchema.parse(current.info));
  }

  reviewManifest(manifest: PluginManifest, expectedInstalledDigest?: string | null) {
    const current = this.checkInstalledDigest(manifest.id, expectedInstalledDigest);
    this.validateManifest(manifest);
    return {
      manifest,
      installedVersion: current?.info.version,
      installedManifest: current?.packageRoot ? PluginManifestSchema.parse(current.info) : undefined,
      installedDigest: current?.digest ?? null,
      installedEnabled: current?.info.enabled,
      missingServices: manifest.inject?.filter((name) => !this.host.get(name)) ?? [],
    };
  }

  inspectPackage(directory: string, expectedInstalledDigest?: string | null) {
    const { manifest, digest, files } = readPluginPackage(directory);
    return { ...this.reviewManifest(manifest, expectedInstalledDigest), digest, fileCount: files.size };
  }

  private checkPackageTrust(pack: PluginPackage, digest?: string, trusted?: boolean): void {
    const manifest = pack.manifest;
    if (requiresPluginTrust(manifest) && (digest !== pack.digest || trusted !== true)) {
      throw new Error('请在插件中心重新预览并确认信任此插件包');
    }
  }

  private resolveInstallPackage(req: InstallPluginRequest): PluginPackage {
    if (req.mode === 'remote_index') {
      throw new PluginApiError('E_INVALID_INPUT', '远程索引插件请使用异步预览或安装接口');
    }
    if (req.mode === 'local_dir') return readPluginPackage(req.dirPath);
    if (req.mode === 'installed') {
      const current = this.plugins.get(req.pluginId);
      const root = current?.info.sourcePath;
      if (!root || !current.info.requiresReconfirmation || !current.digest) {
        throw new PluginApiError('E_INVALID_INPUT', '当前插件没有可重新确认的版本');
      }
      this.checkPluginRoot(root);
      const pointer = readRevisionPointer(root);
      if (!pointer || pointer.currentDigest !== current.digest || pointer.currentTrusted) throw new PluginRevisionConflictError();
      const pack = readPluginPackage(revisionDirectory(root, pointer.current), current.digest);
      if (pack.manifest.id !== req.pluginId || pack.digest !== current.digest || !requiresPluginTrust(pack.manifest)) {
        throw new PluginRevisionConflictError();
      }
      return pack;
    }
    const source = req.mode === 'manifest' ? req.manifest : CURATED_PLUGIN_CATALOG.find(({ id }) => id === req.catalogId);
    if (!source) throw new Error('找不到目录中的插件');
    const manifest = PluginManifestSchema.parse(source);
    if (manifest.entry || manifest.main) throw new Error('带 JavaScript 入口的插件必须通过本地目录导入');
    return manifestPluginPackage(manifest);
  }

  private async resolveInstallPackageAsync(req: InstallPluginRequest): Promise<PluginPackage> {
    if (req.mode === 'remote_index') {
      const { pack } = await this.registryService.resolveRemotePackage(req.pluginId, req.version, {
        allowUntrusted: req.allowUntrusted,
        registryUrl: req.registryUrl,
        packageDigest: req.packageDigest,
      });
      return pack;
    }
    return this.resolveInstallPackage(req);
  }

  previewInstall(req: InstallPluginRequest) {
    const { manifest, files, digest } = this.resolveInstallPackage(req);
    return { ...this.reviewManifest(manifest, req.expectedInstalledDigest), digest, fileCount: files.size,
      requiresTrust: requiresPluginTrust(manifest) };
  }

  async previewInstallAsync(req: InstallPluginRequest) {
    const { manifest, files, digest } = await this.resolveInstallPackageAsync(req);
    return { ...this.reviewManifest(manifest, req.expectedInstalledDigest), digest, fileCount: files.size,
      requiresTrust: requiresPluginTrust(manifest) };
  }

  private enabledInstanceIds(pluginId: string): string[] {
    return [...this.instances].filter(([, rec]) => rec.info.id === pluginId && rec.info.enabled)
      .map(([instanceId]) => instanceId);
  }

  installPlugin(req: InstallPluginRequest, review?: DesktopReview): Promise<InstalledPluginInfo[]> {
    return this.serialize(async () => {
      if (this.safeComposition || this.compositionError) throw new PluginApiError('E_NOT_SUPPORTED', '请恢复组合配置并正常启动后安装插件');
      const pack = await this.resolveInstallPackageAsync(req);
      if (review) {
        if (this.isBusy()) throw new Error('请等待活动轮次结束后更新插件');
        if (req.mode !== 'local_dir' || req.dirPath !== review.directory || review.id !== pack.manifest.id ||
            review.digest !== pack.digest || review.expected !== req.expectedInstalledDigest) throw new PluginRevisionConflictError();
      }
      if (req.expectedDigest && req.expectedDigest !== pack.digest) throw new Error('插件文件已更改，请重新预览');
      const trusted = requiresPluginTrust(pack.manifest);
      if (trusted && (!req.trustCode || !req.expectedDigest)) throw new Error('请预览并确认信任此插件包');
      this.validateManifest(pack.manifest, this.plugins, !!review);
      const id = pack.manifest.id;
      this.appendHostLog(id, 'info', `正在安装插件 v${pack.manifest.version} (${req.mode})`);
      const old = this.checkInstalledDigest(id, req.expectedInstalledDigest);
      if (old?.info.builtin || old?.info.devMode) {
        throw new PluginApiError('E_CONFLICT', '不能覆盖预装或正在关联开发目录的插件');
      }
      const broken = this.plugins.get(`broken.${id}`);
      const root = old?.info.sourcePath ?? broken?.info.sourcePath ?? path.join(this.pluginsDir, id);
      this.checkPluginRoot(root);
      const pointer = readRevisionPointer(root);
      // Pre-canonical revisions can have a different digest for identical bytes.
      // Preserve their rollback target, but still publish the newly reviewed digest.
      const sameRevision = pointer !== undefined && (pointer.currentDigest === pack.digest ||
        (pointer.currentDigest !== undefined && old?.info.version === pack.manifest.version &&
          hashFiles(pack.files, pointer.currentDigest) === pointer.currentDigest));
      if (req.mode === 'installed' && (!sameRevision || req.expectedInstalledDigest !== pack.digest)) {
        throw new PluginRevisionConflictError();
      }
      // A no-op reimport must not rotate an older, distinct rollback revision.
      // Still verify the installed bytes: a damaged copy must remain repairable.
      if (sameRevision && old?.packageRoot && !old.info.loadError && old.digest === pack.digest &&
          (!review || pointer.currentLocal) && (!trusted || pointer.currentTrusted) && old.packageRoot === revisionDirectory(root, pointer.current)) {
        try {
          if (readPluginPackage(old.packageRoot, old.digest).digest === pack.digest) return this.listInstalled();
        } catch { /* replace the damaged copy with the reviewed package below */ }
      }
      const previousRecords = new Map(this.plugins);
      const activeIds = this.enabledInstanceIds(id).filter((instanceId) => this.isInstanceEnabled(instanceId));
      const previousRuntime = old?.runtime && old.packageRoot ? readPluginPackage(old.packageRoot, old.digest) : undefined;
      if (previousRuntime && previousRuntime.digest !== old?.digest) throw new PluginRevisionConflictError();
      const legacy = !pointer && old?.packageRoot ? readPluginPackage(old.packageRoot, old.digest) : undefined;
      const previous = sameRevision ? pointer.previous : pointer?.current ?? (legacy ? writeRevision(root, legacy.files) : undefined);
      const previousDigest = sameRevision ? pointer.previousDigest : pointer?.currentDigest ?? old?.digest ?? legacy?.digest;
      const previousTrusted = sameRevision ? pointer.previousTrusted : pointer?.currentTrusted;
      const previousLocal = sameRevision ? pointer.previousLocal : pointer?.currentLocal;
      const enabled = this.desiredEnabled(id, false);
      let candidate: LoadedPluginRecord | undefined;
      let revision: string | undefined;
      let activating = false;
      try {
        revision = req.mode === 'installed' && pointer ? pointer.current : writeRevision(root, pack.files);
        const directory = revisionDirectory(root, revision);
        const saved = readPluginPackage(directory, pack.digest);
        if (saved.digest !== pack.digest) throw new PluginApiError('E_CONFLICT', '待安装插件包内容发生变化');
        candidate = await this.prepare(saved, directory, root, enabled, Boolean(previous));
        if (review) candidate.info.desktopPeer = true;
        this.isolated?.clearCrashHistory(id);
        const next = new Map(previousRecords);
        for (const [otherId, record] of next) {
          if (otherId !== id && otherId.startsWith('broken.') && record.info.sourcePath === root) next.delete(otherId);
        }
        activating = true;
        await this.activate(next.set(id, candidate));
        // A new installation may legitimately be waiting for a service/permission,
        // but an update cannot take an already active instance out of service.
        const inactive = activeIds.find((instanceId) => !this.isInstanceEnabled(instanceId));
        if (inactive) {
          const status = this.host.status(inactive);
          const reason = status?.error || status?.missingServices.join('、') || status?.state || inactive;
          throw new PluginApiError('E_SERVICE_UNAVAILABLE', `升级版本未就绪，已保留原版本：${reason}`);
        }
        const { info } = candidate;
        const awaitingProvidePermission = (info.provides ?? []).some(
          (service) => isBuiltinPublicService(service) && !this.permissions?.isGranted(info, `service:provide:${service}`, GLOBAL_WORKSPACE_SCOPE),
        );
        if (info.main && !awaitingProvidePermission) {
          for (const instanceId of this.enabledInstanceIds(id)) {
            const status = this.host.status(instanceId);
            if (status?.state === 'FAILED' && !status.error?.includes('E_CONFLICT') && !status.error?.includes('已经')) {
              throw new Error(status.error ?? '隔离插件激活失败');
            }
          }
        }
        writeRevisionPointer(root, { current: revision, previous, currentDigest: candidate.digest,
          previousDigest, currentTrusted: trusted || !!review, previousTrusted,
          currentLocal: !!review, previousLocal });
      } catch (error) {
        if (candidate?.runtime !== old?.runtime) candidate?.runtime?.retire();
        if (activating) {
          if (previousRuntime && old?.packageRoot && !old.runtime?.reusable) {
            const restored = await this.prepare(previousRuntime, old.packageRoot, root, true, Boolean(old.info.canRollback));
            previousRecords.set(id, { ...restored, info: old.info });
          }
          await this.activate(previousRecords);
          await this.isolated?.awaitPendingDisposals();
        }
        if (revision && revision !== pointer?.current) this.removeRevision(root, revision);
        if (!pointer && previous) this.removeRevision(root, previous);
        throw error;
      }
      const expired = sameRevision ? pointer.current : pointer?.previous;
      if (expired && expired !== revision && expired !== previous) this.removeRevision(root, expired);
      return this.listInstalled();
    });
  }

  rollbackPlugin(id: string): Promise<InstalledPluginInfo[]> {
    return this.serialize(async () => {
      const dev = this.devWatcher.get(id);
      if (dev) {
        if (!dev.previous || !dev.current) throw new Error('没有可回退的开发版本');
        await this.activateDevRevision({ ...dev, current: dev.previous, previous: dev.current });
        return this.listInstalled();
      }
      const previousRecords = new Map(this.plugins);
      const current = previousRecords.get(id);
      if (current?.info.sourceKind === 'bundled' && this.edits.status(id, current.digest).customized) {
        const action = this.safeComposition || this.compositionError ? 'reset' : 'rollback';
        await this.desktopEditUnlocked({ action, id });
        return this.listInstalled();
      }
      const root = current?.info.sourcePath;
      const pointer = root ? readRevisionPointer(root) : undefined;
      if (!root || !pointer?.previous) throw new Error('没有可回退的版本');
      this.checkPluginRoot(root);
      const directory = revisionDirectory(root, pointer.previous);
      const pack = readPluginPackage(directory, pointer.previousDigest);
      if (pointer.previousDigest && pointer.previousDigest !== pack.digest) {
        throw new Error('回退版本的插件文件已变更，请重新预览并安装');
      }
      if (pack.manifest.id !== id) throw new Error('回退版本的插件 ID 不匹配');
      this.checkPackageTrust(pack, pointer.previousDigest, pointer.previousTrusted);
      const occupied = new Map(previousRecords);
      occupied.delete(id);
      const peer = !!(pointer.previousLocal && pointer.previousTrusted && pointer.previousDigest === pack.digest);
      this.validateManifest(pack.manifest, occupied, peer);
      const currentPackage = current?.runtime && current.packageRoot ? readPluginPackage(current.packageRoot, current.digest) : undefined;
      if (currentPackage && currentPackage.digest !== current?.digest) {
        throw new Error('当前版本文件已变更，请在安全模式中回退');
      }
      const candidate = await this.prepare(pack, directory, root, this.desiredEnabled(pack.manifest.id, false), true);
      if (peer) candidate.info.desktopPeer = true;
      this.isolated?.clearCrashHistory(id);
      try {
        await this.activate(new Map(previousRecords).set(id, candidate));
        for (const instanceId of this.enabledInstanceIds(id)) {
          const status = this.host.status(instanceId);
          if (status?.state !== 'ACTIVE') throw new Error(status?.error || '回退版本未就绪，请检查授权或服务依赖');
        }
        writeRevisionPointer(root, { current: pointer.previous, previous: pointer.current,
          currentDigest: pack.digest, previousDigest: pointer.currentDigest,
          currentTrusted: pointer.previousTrusted, previousTrusted: pointer.currentTrusted,
          currentLocal: pointer.previousLocal, previousLocal: pointer.currentLocal });
      } catch (error) {
        candidate.runtime?.retire();
        if (currentPackage && current?.packageRoot) {
          const restored = await this.prepare(currentPackage, current.packageRoot, root, current.info.enabled, true);
          previousRecords.set(id, restored);
        }
        await this.activate(previousRecords);
        await this.isolated?.awaitPendingDisposals();
        throw error;
      }
      await this.isolated?.awaitPendingDisposals();
      return this.listInstalled();
    });
  }

  uninstallPlugin(id: string): Promise<InstalledPluginInfo[]> {
    if (this.devWatcher.has(id) || this.plugins.get(id)?.info.devMode) {
      return this.unlinkDevPlugin(id);
    }
    return this.serialize(async () => {
      const root = this.plugins.get(id)?.info.sourcePath;
      if (!root) throw new Error('只能卸载外部插件');
      this.checkPluginRoot(root);
      this.isolated?.clearCrashHistory(id);
      const previous = new Map(this.plugins);
      const next = new Map(this.plugins);
      next.delete(id);
      // Stop any isolated child process holding a CWD handle inside `root` before renaming/deleting on Windows.
      await this.activate(next);
      await this.isolated?.awaitPendingDisposals();
      const removed = path.join(this.pluginsDir, `.uninstalled-${randomUUID()}`);
      try {
        fs.renameSync(root, removed);
        try {
          if (!this.compositionError) this.composition.removePlugin(id);
        } catch (error) {
          fs.renameSync(removed, root);
          throw error;
        }
      } catch (error) {
        await this.activate(previous);
        throw error;
      }
      try { fs.rmSync(removed, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* Loaded files may still be open. */ }
      this.appendHostLog(id, 'info', '插件已卸载');
      return this.listInstalled();
    });
  }

  previewDevPlugin(dirPath: string): { dirPath: string; id: string; name: string; hasBackend: boolean } {
    const resolved = fs.realpathSync(dirPath);
    const { manifest } = readPluginPackage(resolved);
    this.validateManifest(manifest);
    return { dirPath: resolved, id: manifest.id, name: manifest.name, hasBackend: Boolean(manifest.main) };
  }

  private devRevisionRoot(id: string): string {
    const root = path.join(this.pluginsDir, `.dev-${id}`);
    this.checkPluginRoot(root);
    return root;
  }

  private async prepareDevRevision(
    link: DevPluginLink, enabled: boolean, occupied: ReadonlyMap<string, LoadedPluginRecord>,
  ): Promise<LoadedPluginRecord> {
    const directory = link.current
      ? revisionDirectory(this.devRevisionRoot(link.id), link.current.revision)
      : link.dirPath;
    const pack = readPluginPackage(directory, link.current?.digest);
    if (pack.manifest.id !== link.id || (link.current && pack.digest !== link.current.digest)) {
      throw new PluginApiError('E_CONFLICT', '开发插件的 ID 或保存版本摘要不匹配');
    }
    if (link.trustedLocal && !link.current) {
      throw new PluginApiError('E_NOT_SUPPORTED', '可信本地运行须使用已确认的代码快照');
    }
    this.validateManifest(pack.manifest, new Map(occupied), link.desktopPeer);
    const record = await this.prepare(pack, directory, link.dirPath, enabled, Boolean(link.previous));
    Object.assign(record.info, { devMode: true, devSourceDir: link.dirPath, devTrustedLocal: link.trustedLocal,
      desktopPeer: !!link.desktopPeer && !!link.trustedLocal });
    return record;
  }

  private async activateDevRevision(link: DevPluginLink): Promise<void> {
    const previous = new Map(this.plugins);
    const existing = previous.get(link.id);
    const enabled = this.desiredEnabled(link.id, false);
    const candidate = await this.prepareDevRevision(link, enabled, previous);
    this.isolated?.clearCrashHistory(link.id);
    try {
      await this.activate(new Map(previous).set(link.id, candidate));
      await this.isolated?.awaitPendingDisposals();
      const status = this.enabledInstanceIds(link.id).map((instanceId) => this.host.status(instanceId))
        .find((item) => item?.state !== 'ACTIVE');
      const awaitingPermission = candidate.info.provides?.some(
        (service) => isBuiltinPublicService(service) &&
          !this.permissions?.isGranted(candidate.info, `service:provide:${service}`, GLOBAL_WORKSPACE_SCOPE),
      );
      const waitingForSetup = !existing?.digest && (awaitingPermission || status?.state === 'PENDING');
      if (enabled && status && !waitingForSetup) {
        throw new Error(status?.error || '候选版本未就绪，请检查授权或服务依赖');
      }
      this.devWatcher.set(link);
    } catch (error) {
      candidate.runtime?.retire();
      if (existing?.runtime && !existing.runtime.reusable && existing.packageRoot) {
        const saved = readPluginPackage(existing.packageRoot, existing.digest);
        const restored = await this.prepare(saved, existing.packageRoot, existing.info.sourcePath!,
          existing.info.enabled, Boolean(existing.info.canRollback));
        previous.set(link.id, { ...restored, info: existing.info });
      }
      await this.activate(previous);
      await this.isolated?.awaitPendingDisposals();
      throw error;
    }
  }

  private async stageDevRevision(link: DevPluginLink, pack: PluginPackage): Promise<void> {
    const root = this.devRevisionRoot(link.id);
    const revision = writeRevision(root, pack.files);
    try {
      await this.activateDevRevision({
        ...link,
        previous: link.current,
        current: { revision, digest: pack.digest },
      });
    } catch (error) {
      this.removeRevision(root, revision);
      throw error;
    }
    if (link.previous) this.removeRevision(root, link.previous.revision);
  }

  linkDevPlugin(dirPath: string, trustedId?: string, review?: DesktopReview): Promise<InstalledPluginInfo[]> {
    return this.serialize(async () => {
      if (this.safeComposition || this.compositionError) throw new PluginApiError('E_NOT_SUPPORTED', '请恢复组合配置并正常启动后关联开发插件');
      const resolvedDir = fs.realpathSync(dirPath);
      const pack = readPluginPackage(resolvedDir);
      const id = pack.manifest.id;
      if (review) {
        if (trustedId && this.isBusy()) throw new Error('请等待活动轮次结束后关联插件');
        if (review.id !== id || pack.digest !== review.digest || review.directory !== resolvedDir) throw new PluginRevisionConflictError();
        this.checkInstalledDigest(id, review.expected);
      }
      if (this.plugins.get(id)?.info.builtin) throw new Error('请通过桌面插件详情自定义内置插件');
      if (trustedId && (trustedId !== id || resolvedDir !== dirPath)) {
        throw new PluginApiError('E_CONFLICT', '开发目录或插件 ID 已变更，请重新确认信任');
      }
      if (trustedId && !this.isolated && pack.manifest.main && pack.manifest.executionMode !== 'in-process') throw new PluginApiError('E_NOT_SUPPORTED', '当前宿主未启用代码插件进程');
      const existing = this.devWatcher.get(id);
      const sameSource = existing?.dirPath === resolvedDir ? existing : undefined;
      const desktopPeer = review ? !!trustedId : !!sameSource?.desktopPeer;
      this.validateManifest(pack.manifest, this.plugins, desktopPeer);
      const trustedLocal = Boolean(trustedId || (!review && sameSource?.trustedLocal));
      const link: DevPluginLink = { ...(desktopPeer && !sameSource?.desktopPeer ? {} : sameSource),
        id, dirPath: resolvedDir, linkedAt: Date.now(), trustedLocal, desktopPeer };
      if (link.current?.digest === pack.digest && sameSource?.trustedLocal === trustedLocal) {
        await this.activateDevRevision(link);
      } else {
        await this.stageDevRevision(link, pack);
      }
      if (!sameSource && existing) this.removeDevRevisions(existing);
      this.appendHostLog(id, 'info', `已关联${trustedLocal ? '可信本地' : ''}开发目录: ${resolvedDir}`);
      this.notifyChange();
      return this.listInstalled();
    });
  }

  reloadDevPlugin(id: string, force = true): Promise<InstalledPluginInfo[]> {
    return this.serialize(async () => {
      if (this.safeComposition || this.compositionError) throw new PluginApiError('E_NOT_SUPPORTED', '请恢复组合配置并正常启动后重载开发插件');
      const link = this.devWatcher.get(id);
      if (!link) throw new PluginApiError('E_INVALID_INPUT', `插件 ${id} 未处于开发模式`);
      if(link.desktopPeer&&this.isBusy()) {
        if(force)throw Error('请等待活动轮次结束后重载');
        this.devWatcher.defer(id);
        return this.listInstalled();
      }
      try {
        if (!this.desiredEnabled(id, false)) return this.listInstalled();
        if (fs.realpathSync(link.dirPath) !== link.dirPath) {
          throw new PluginApiError('E_CONFLICT', '开发目录已指向其他位置，请重新关联');
        }
        const pack = readPluginPackage(link.dirPath, link.current?.digest);
        if (pack.manifest.id !== id) {
          throw new PluginApiError('E_CONFLICT', `开发目录清单 ID (${pack.manifest.id}) 与已关联 ID (${id}) 不一致`);
        }
        if (link.current?.digest === pack.digest) {
          if (!force) return this.listInstalled();
          this.restartGeneration.set(id, (this.restartGeneration.get(id) ?? 0) + 1);
          await this.activateDevRevision(link);
        } else {
          await this.stageDevRevision(link, pack);
        }
        this.appendHostLog(id, 'info', `开发模式热重载完成 (v${pack.manifest.version}, digest ${pack.digest.slice(0, 8)})`);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.appendHostLog(id, 'error', `开发模式热重载失败: ${message}`);
        const existing = this.plugins.get(id);
        if (existing) existing.info.loadError = message;
        throw error;
      }
      return this.listInstalled();
    });
  }

  revokeDevTrust(id: string): Promise<InstalledPluginInfo[]> {
    return this.serialize(async () => {
      const link = this.devWatcher.get(id);
      if (!link?.trustedLocal) throw new PluginApiError('E_INVALID_INPUT', '插件未获得可信本地授权');
      this.devWatcher.set({ ...link, trustedLocal: false, desktopPeer: false });
      const next = new Map(this.plugins);
      const record = next.get(id);
      if (record) {
        this.isolated?.clearCrashHistory(id);
        next.set(id, { ...record, info: { ...record.info, devTrustedLocal: false, desktopPeer:false } });
        await this.activate(next);
        await this.isolated?.awaitPendingDisposals();
      }
      this.appendHostLog(id, 'info', '已撤销可信本地授权');
      return this.listInstalled();
    });
  }

  private removeDevRevisions(link: DevPluginLink): void {
    for (const saved of [link.current, link.previous]) {
      if (saved) this.removeRevision(this.devRevisionRoot(link.id), saved.revision);
    }
  }

  unlinkDevPlugin(id: string): Promise<InstalledPluginInfo[]> {
    return this.serialize(async () => {
      const link = this.devWatcher.get(id);
      const existed = this.devWatcher.unlink(id);
      if (!existed && !this.plugins.get(id)?.info.devMode) {
        throw new PluginApiError('E_INVALID_INPUT', `插件 ${id} 未处于开发模式`);
      }
      this.isolated?.clearCrashHistory(id);
      // Resolve through the same trust and digest checks used at startup, so
      // a normal installation hidden under a dev link is restored immediately.
      await this.loadRegistry();
      if (!this.plugins.has(id) && !this.compositionError && !this.safeComposition) {
        this.composition.removePlugin(id);
      }
      await this.isolated?.awaitPendingDisposals();
      if (link) this.removeDevRevisions(link);
      this.appendHostLog(id, 'info', '已取消关联开发模式插件（源码目录已保留）');
      return this.listInstalled();
    });
  }

  private checkPluginRoot(root: string): void {
    if (path.dirname(root) !== this.pluginsDir || (fs.existsSync(root) && fs.realpathSync(root) !== root)) {
      throw new Error('插件安装路径无效');
    }
  }

  private removeRevision(root: string, revision: string): void {
    try { fs.rmSync(revisionDirectory(root, revision), { recursive: true, force: true }); }
    catch { /* An inactive revision can be removed on the next maintenance pass. */ }
  }

  async dispatchLifecycleEvent(event: PluginEventV4, workspaceId?: string): Promise<void> {
    await this.host.events.dispatch(event);
    await this.isolated?.dispatchEvent(event, workspaceId);
  }

  notifyEvent(event: CanonicalEvent, workspaceId?: string): void {
    const mapped = toPluginEvent(event);
    if (!mapped) return;
    void this.host.events.dispatch(mapped);
    void this.isolated?.dispatchEvent(mapped, workspaceId);
    if (mapped.type !== 'turn.completed' && mapped.type !== 'turn.failed' && mapped.type !== 'turn.cancelled') return;
    const { harnessKind, model, actualModel, code, maintenance } = event.payload;
    const legacy = { sessionId: event.sessionId, seq: event.seq, type: mapped.type, turnId: event.turnId,
      createdAt: event.createdAt, payload: { ...mapped.data,
        ...(typeof harnessKind === 'string' ? { harnessKind } : {}),
        ...(typeof model === 'string' || model === null ? { model } : {}),
        ...(typeof actualModel === 'string' || actualModel === null ? { actualModel } : {}),
        ...(typeof code === 'string' ? { code } : {}),
        ...(maintenance === true ? { maintenance } : {}),
      } };
    for (const record of this.plugins.values()) {
      if (!this.isPluginEnabled(record.info.id) || !record.runtime?.hooks.includes('onEvent')) continue;
      const hooks = record.info.contributes.hooks ?? [];
      if (!hooks.includes('on_event') && !hooks.includes('after_turn')) continue;
      void record.runtime.request('onEvent', legacy).catch((error: Error) => {
        record.info.loadError = error.message;
      });
    }
  }

  async close(): Promise<void> {
    this.inbox.close();
    this.desktopImports.close();
    this.devWatcher.close();
    this.edits.close();
    await this.mutation;
    for (const record of this.plugins.values()) record.runtime?.retire();
    await this.isolated?.close();
    this.host.reconcile([]);
  }

  expandSlashCommand(input: string): {
    text: string;
    expandedCommand?: string;
  } {
    let text = input;
    let expandedCommand: string | undefined;

    const trimmed = text.trim();
    if (trimmed.startsWith('/')) {
      const match = trimmed.match(/^\/([a-z0-9][a-z0-9_-]*)(?:\s+([\s\S]*))?$/i);
      if (match?.[1]) {
        const cmdName = match[1].toLowerCase();
        if ([...this.plugins.values()].some(({ info }) => this.isPluginEnabled(info.id) &&
          (info.contributes.dataPanels?.some(({ copySummary }) => copySummary?.command === cmdName) ||
            info.contributes.actions?.some(({ command }) => command === cmdName)))) {
          throw new Error(`/${cmdName} 是桌面插件面板命令或动作，请在桌面聊天中使用`);
        }
        const args = (match[2] ?? '').trim();
        const found = this.listActiveSlashCommands().find((c) => c.command === cmdName);
        if (found) {
          text = found.template.replace(/\{\{args\}\}/g, () => args || '（无额外参数）');
          expandedCommand = `/${cmdName}`;
        }
      }
    }

    return { text, expandedCommand };
  }

  async suggestBeforeTurn(ctx: PluginTurnHookContext): Promise<{ text: string; pluginNames: string[] } | null> {
    const expanded = this.expandSlashCommand(ctx.text);
    let text = expanded.text;
    const pluginNames: string[] = [];
    const deadline = Date.now() + 1500;
    for (const rec of this.plugins.values()) {
      if (!this.isPluginEnabled(rec.info.id) || !rec.runtime?.hooks.includes('beforeTurn')) continue;
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      try {
        const res = await rec.runtime.request('beforeTurn', { ...ctx, text }, Math.min(800, remaining)) as { text?: string } | undefined;
        if (res && typeof res.text === 'string' && res.text !== text && res.text.trim() &&
          res.text.length <= Math.max(100_000, text.length) && this.plugins.get(rec.info.id)?.runtime === rec.runtime) {
          text = res.text;
          pluginNames.push(rec.info.name);
        }
      } catch (error) {
        rec.info.loadError = error instanceof Error ? error.message : String(error);
      }
    }

    return text !== expanded.text ? { text, pluginNames } : null;
  }
}

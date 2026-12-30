import fs from 'node:fs';
import { shouldDeferBundledReload, watchBundledBuilds } from '../plugins/bundled-build-watcher.js';
import { createServer as createHttpsServer, type Server as HttpsServer } from 'node:https';
import type { IncomingMessage } from 'node:http';
import cors from '@fastify/cors';
import fastifyStatic from '@fastify/static';
import Fastify, { type FastifyInstance } from 'fastify';
import {
  AGY_ACCOUNTS_CONTRACT,
  AGY_RUNTIME_CONTRACT,
  AGY_WORKBENCH_CONTRACT,
  FILE_PREVIEW_PERMISSION,
  PEER_CONTRACTS,
  PluginApiError,
  type AuthPrincipalV1,
  type PluginRouteAuthMode,
} from '@harnessmate/plugin-api';
import {
  AddTrustedPublisherRequestSchema,
  InstallPluginRequestSchema,
  LinkDevPluginRequestSchema,
  PROTOCOL_VERSION,
  PluginUiMessageRequestSchema,
  SetPluginPermissionRequestSchema,
  TogglePluginRequestSchema,
  UpdatePluginRegistryConfigRequestSchema,
} from '@harnessmate/protocol';
import {
  loadOrCreateConfig,
  resolveRuntimePaths,
  saveConfig,
  type DaemonPersistedConfig,
  type DaemonRuntimePaths,
} from '../config.js';
import { DaemonEventBus } from '../core/event-bus.js';
import { perfDiagnostics } from '../core/perf-diagnostics.js';
import { httpStatusForPluginError } from '../core/w1-service-helpers.js';
import { KernelDatabase } from '../db/kernel-db.js';
import type { AgyNativeFeatureFlags } from '../harnesses/agy/native/wiring/types.js';
import type { AgyNativeRuntimeRegistry } from '../harnesses/agy/native/wiring/registry.js';
import { HarnessRegistry } from '../harnesses/registry.js';
import type { HarnessAdapter } from '../harnesses/types.js';
import type { CommandOutputHub } from '../core/command-output-hub.js';
import type { EffectOutboxWorker } from '../core/effect-outbox.js';
import type { SessionManager } from '../core/session-manager.js';
import type { TerminalWorkspaceService } from '../core/terminal-workspace-service.js';
import { authorizeLegacyPluginBrowserView } from '../plugin-host/compat/legacy-compat.js';
import { registerServiceResolutionRoute } from '../plugin-host/composition/resolve-route.js';
import type { CrashPolicy } from '../plugin-host/isolation/isolated-process.js';
import { PluginSecretStore } from '../plugin-host/isolation/plugin-secrets.js';
import { GLOBAL_WORKSPACE_SCOPE, PluginPermissionService } from '../plugin-host/permissions/permissions.js';
import { PluginCapabilities } from '../plugins/plugin-capabilities.js';
import { PluginManager, PluginRevisionConflictError } from '../plugins/plugin-manager.js';
import { SANDBOX_IFRAME_CSP, buildSandboxedPluginHtml, resolvePluginUiAsset } from '../plugins/plugin-ui.js';
import type { RemoteMobileService } from '../plugins/remote-mobile/index.js';
import {
  KernelAuthRegistry, getRequestPrincipal, isAllowedDesktopTransport, isDesktopOrigin, isEncryptedSocket,
  isLocalBrowserRequest, isLoopbackAddress, readBearerHeader,
} from './auth.js';
import { KernelHttpRouter } from './kernel-http-router.js';
import { registerPluginSettings } from './routes/plugin-settings.js';
import { registerUiServices } from './routes/ui-services.js';
import { WsGateway } from './ws.js';
import { inspectRemoteTlsConfig, type RemoteTlsConfig, type RemoteTlsInspectionResult } from './remote-tls.js';
import {
  detectLocalLanAddresses,
  readManagedRemoteTlsRecord,
  writeManagedRemoteTls,
} from './self-signed-tls.js';

export interface CreateDaemonOptions {
  dataDir?: string;
  port?: number;
  hostOverride?: string;
  customAdapters?: HarnessAdapter[];
  binaryOverrides?: Record<string, string>;
  webDistDir?: string | null;
  pluginCrashPolicy?: CrashPolicy;
  pluginSafeMode?: boolean;
  bundledPluginsDir?: string;
  nativeFeatureFlags?: Partial<AgyNativeFeatureFlags>;
}

export interface DaemonAuthFacade {
  authenticate(remoteAddress: string | undefined, bearerToken?: string): Promise<AuthPrincipalV1 | null>;
  listProviders(): Array<{ ownerInstanceId: string; runId: string }>;
  generatePairingCode(ttlMs?: number): { code: string; expiresAt: number };
  getActivePairing(): { code: string; expiresAt: number } | null;
  exchangePairingCode(
    code: string,
    deviceName: string,
    platform: 'android' | 'ios' | 'web',
  ): { device: import('@harnessmate/protocol').PairedDevice; token: string };
  listDevices(): import('@harnessmate/protocol').PairedDevice[];
  revokeDevice(deviceId: string): boolean;
}

export interface DaemonInstance {
  app: FastifyInstance;
  kernelDb: KernelDatabase;
  registry: HarnessRegistry;
  pluginManager: PluginManager;
  pluginSecrets: PluginSecretStore;
  sessionManager: SessionManager;
  nativeRegistry: AgyNativeRuntimeRegistry;
  commandOutputHub: CommandOutputHub;
  terminalWorkspace: TerminalWorkspaceService;
  outboxWorker: EffectOutboxWorker;
  auth: DaemonAuthFacade;
  config: DaemonPersistedConfig;
  paths: DaemonRuntimePaths;
  start(): Promise<{ port: number; host: string }>;
  stop(): Promise<void>;
}

const PLUGIN_INSTANCE_ROUTE_RE = /^\/api\/v1\/plugin-instances\/([^/]+)\/routes(\/.*)?$/;

export function createDaemon(opts: CreateDaemonOptions = {}): DaemonInstance {
  const boundHost = opts.hostOverride ?? '127.0.0.1';
  if (!isLoopbackAddress(boundHost)) {
    throw new Error('Desktop HTTP must bind to loopback; configure the HTTPS LAN listener for remote access');
  }
  const paths = resolveRuntimePaths(opts.dataDir);
  if (opts.webDistDir !== undefined) {
    paths.webDistDir = opts.webDistDir;
  }
  const config = loadOrCreateConfig(paths.configPath, opts.port);
  if (opts.binaryOverrides) {
    config.binaryOverrides = { ...config.binaryOverrides, ...opts.binaryOverrides };
  }

  // Minimal kernel database: initializes ONLY the 6 kernel tables (zero domain tables).
  const kernelDb = new KernelDatabase(paths.dbPath);
  const eventBus = new DaemonEventBus();
  const registry = new HarnessRegistry();
  if (opts.customAdapters) {
    for (const adapter of opts.customAdapters) {
      if (!registry.isReserved(adapter.id)) registry.register(adapter);
    }
  }

  const pluginPermissions = new PluginPermissionService(kernelDb);
  const pluginSecrets = new PluginSecretStore();
  const authRegistry = new KernelAuthRegistry(config.localToken);
  const httpRouter = new KernelHttpRouter();

  let boundPort = config.port;
  const hasExplicitTlsEnv = (env: NodeJS.ProcessEnv = process.env): boolean =>
    Boolean(
      env.HARNESSMATE_LAN_HTTPS_URL?.trim() ||
        env.HARNESSMATE_LAN_HTTPS_CERT?.trim() ||
        env.HARNESSMATE_LAN_HTTPS_KEY?.trim(),
    );

  const inspectActiveRemoteTls = (): RemoteTlsInspectionResult => {
    if (hasExplicitTlsEnv()) {
      return inspectRemoteTlsConfig();
    }
    const managed = readManagedRemoteTlsRecord(paths.dataDir);
    if (managed) {
      return inspectRemoteTlsConfig({
        HARNESSMATE_LAN_HTTPS_URL: managed.url,
        HARNESSMATE_LAN_HTTPS_CERT: managed.certPath,
        HARNESSMATE_LAN_HTTPS_KEY: managed.keyPath,
        HARNESSMATE_LAN_HTTPS_BIND: managed.bindHost,
      });
    }
    return inspectRemoteTlsConfig();
  };

  let remoteTlsInspection: RemoteTlsInspectionResult = inspectActiveRemoteTls();
  let remoteTls: RemoteTlsConfig | undefined = remoteTlsInspection.config;
  let remoteHttps: HttpsServer | undefined;
  const getRemoteUrl = () => config.lanEnabled && remoteHttps?.listening ? remoteTls?.origin : undefined;
  const allowsTransport = (request: IncomingMessage): boolean => {
    const encrypted = isEncryptedSocket(request.socket);
    return isAllowedDesktopTransport(request.socket.remoteAddress, encrypted) && (!encrypted || Boolean(getRemoteUrl()));
  };
  let wsGateway: WsGateway;
  let stopWatchingBuilds: (() => void) | undefined;

  const app = Fastify({ logger: false, bodyLimit: 24 * 1024 * 1024 });

  async function startRemoteAccess(): Promise<{ started: boolean; error?: string }> {
    if (!config.lanEnabled || !remoteTls) return { started: false };
    if (remoteHttps?.listening) {
      await stopRemoteAccess();
    }
    // A separate TLS listener uses the same Fastify routing and authorization. The Electron URL remains loopback HTTP.
    const server = createHttpsServer({
      cert: remoteTls.cert, key: remoteTls.key, minVersion: 'TLSv1.2',
      handshakeTimeout: 10_000, headersTimeout: 15_000, requestTimeout: 30_000,
    }, app.routing);
    server.on('upgrade', (req, socket, head) => wsGateway.handleUpgrade(req, socket, head));
    server.on('error', (error) => app.log.error(error));
    remoteHttps = server;
    const outcome = await new Promise<{ started: boolean; error?: string }>((resolve) => {
      const failed = (err: Error) => resolve({ started: false, error: err.message });
      server.once('error', failed);
      server.listen(remoteTls!.port, remoteTls!.host, () => {
        server.off('error', failed);
        resolve({ started: true });
      });
    });
    if (!outcome.started && remoteHttps === server) remoteHttps = undefined;
    return outcome;
  }

  async function stopRemoteAccess(): Promise<void> {
    const server = remoteHttps;
    remoteHttps = undefined;
    wsGateway.closeRemote();
    if (!server) return;
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
  }

  async function provisionManagedRemoteTls(input: { host?: string; port?: number }): Promise<void> {
    if (hasExplicitTlsEnv()) {
      throw new PluginApiError('E_CONFLICT', '当前已通过环境变量配置远程 HTTPS，如需自动生成请先清除 HARNESSMATE_LAN_HTTPS_* 环境变量');
    }
    const detected = detectLocalLanAddresses();
    const targetHost = (input.host?.trim() || detected.lanAddresses[0] || detected.tailscaleAddresses[0] || '').trim();
    if (!targetHost) {
      throw new PluginApiError('E_INVALID_INPUT', '未检测到可用局域网 IP，请手动输入本机局域网 IP 或域名');
    }
    const targetPort = input.port ?? 8443;
    const record = writeManagedRemoteTls(paths.dataDir, targetHost, targetPort, {
      commonName: config.desktopName || 'HarnessMate Desktop',
    });
    const nextInspection = inspectRemoteTlsConfig({
      HARNESSMATE_LAN_HTTPS_URL: record.url,
      HARNESSMATE_LAN_HTTPS_CERT: record.certPath,
      HARNESSMATE_LAN_HTTPS_KEY: record.keyPath,
      HARNESSMATE_LAN_HTTPS_BIND: record.bindHost,
    });
    if (!nextInspection.config) {
      throw new PluginApiError('E_INVALID_INPUT', nextInspection.diagnostic?.hint ?? '生成的 TLS 证书校验失败');
    }
    remoteTlsInspection = nextInspection;
    remoteTls = nextInspection.config;
    config.lanEnabled = true;
    saveConfig(paths.configPath, config);
    const listenResult = await startRemoteAccess();
    if (!listenResult.started) {
      throw new PluginApiError(
        'E_CONFLICT',
        `证书已生成，但无法监听端口 ${targetPort}：${listenResult.error ?? '端口可能已被占用，请更换端口重试'}`,
      );
    }
  }

  const pluginManager: PluginManager = new PluginManager(
    paths.pluginsDir,
    registry,
    () => config.disabledPlugins,
    {
      getInstanceConfig: (id) => config.pluginConfig?.[id],
      requestHost: async (input) => {
        const response = await app.inject({
          method: (input.method ?? 'GET') as import('fastify').HTTPMethods,
          url: input.path,
          payload: input.body as Record<string, unknown> | undefined,
          remoteAddress: '127.0.0.1',
          headers: { host: '127.0.0.1', 'content-type': 'application/json' },
        });
        const value = response.json();
        if (response.statusCode >= 400) {
          throw new PluginApiError(value.code ?? 'E_INVALID_INPUT', value.error ?? `HTTP ${response.statusCode}`);
        }
        return value;
      },
      kernelDb,
      authRegistry,
      permissions: pluginPermissions,
      pluginSecrets,
      crashPolicy: opts.pluginCrashPolicy,
      safeMode: opts.pluginSafeMode,
      bundledPluginsDir: opts.bundledPluginsDir,
      isBusy: () => Boolean(pluginManager.host.get<SessionManager>('session.manager.internal')
        ?.getRuntimeController?.()?.listActiveTurnSessionIds().length),
      onDevReload: () => wsGateway?.notifyPluginsChanged(),
    },
  );

  const pluginCapabilities = new PluginCapabilities(
    pluginManager,
    () => `http://127.0.0.1:${boundPort}/api/v1/plugin-tools`,
    pluginPermissions,
  );

  wsGateway = new WsGateway({
    desktopId: config.desktopId,
    desktopName: config.desktopName,
    auth: authRegistry,
    pluginManager,
    allowTransport: allowsTransport,
  });

  pluginManager.host.setKernelResources({
    kernelDb,
    authRegistry,
    httpRouter,
    wsGateway,
    runtime: {
      kernelDb,
      registry,
      pluginManager,
      config,
      paths,
      eventBus,
      auth: authRegistry,
      wsGateway,
      pluginCapabilities,
      customAdapters: opts.customAdapters ?? [],
      nativeFeatureFlags: opts.nativeFeatureFlags,
      getBoundPort: () => boundPort,
      getBoundHost: () => boundHost,
      getRemoteUrl,
      getRemoteTlsState: () => ({
        configured: remoteTls !== undefined,
        fingerprint256: remoteTls?.fingerprint256,
        validTo: remoteTls?.validTo,
        diagnostic: remoteTlsInspection.diagnostic,
      }),
      get remoteTlsConfigured() {
        return remoteTls !== undefined;
      },
      get remoteTlsFingerprint256() {
        return remoteTls?.fingerprint256;
      },
      get remoteTlsValidTo() {
        return remoteTls?.validTo;
      },
      get remoteTlsDiagnostic() {
        return remoteTlsInspection.diagnostic;
      },
      startRemoteAccess,
      stopRemoteAccess,
      provisionManagedRemoteTls,
      detectLocalLanAddresses,
      onConfigSave: () => saveConfig(paths.configPath, config),
      report: (error: unknown) => app.log.error(error),
    },
  });

  pluginManager.host.events.on('plugin.state', () => {
    wsGateway.notifyPluginsChanged();
  });
  pluginPermissions.onChange(({ capability }) => {
    if (capability === FILE_PREVIEW_PERMISSION) wsGateway.notifyPluginsChanged();
  });

  app.addHook('onRequest', async (request, reply) => {
    if (!allowsTransport(request.raw)) {
      return reply.code(403).send({ code: 'SECURE_TRANSPORT_REQUIRED', error: 'Remote access requires configured HTTPS' });
    }
    if (isEncryptedSocket(request.socket) && !request.url.startsWith('/api/v1/')) {
      return reply.code(404).send({ error: 'Not found' });
    }
  });

  void app.register(cors, {
    origin: (origin, callback) => callback(null, origin !== undefined && isDesktopOrigin(origin, boundPort)),
    methods: ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'],
  });

  app.addHook('onRequest', async (request, reply) => {
    const urlPath = request.url.split('?')[0] ?? '';
    if (!urlPath.startsWith('/api/v1/')) return;
    if (urlPath === '/api/v1/health') return;

    await pluginManager.ensureBootstrapped();

    // Determine required auth mode from registered plugin routes (public | authenticated | local)
    // Only plugin-owned routes can opt in a paired principal. A valid phone
    // token is not permission to manage the kernel or alter capability bindings.
    const dynamicRoute = request.routeOptions.url === '/api/v1/*';
    let requiredAuth: PluginRouteAuthMode = dynamicRoute ? 'authenticated' : 'local';
    const instRouteMatch = PLUGIN_INSTANCE_ROUTE_RE.exec(urlPath);
    if (instRouteMatch) {
      const instanceId = decodeURIComponent(instRouteMatch[1]!);
      const subPath = instRouteMatch[2] || '/';
      requiredAuth = pluginManager.getRouteAuthMode(instanceId, subPath) ?? 'local';
    } else if (dynamicRoute) {
      const matchedHttp = httpRouter.match(request.method, urlPath);
      if (matchedHttp) {
        requiredAuth = matchedHttp.route.auth;
      }
    }

    if (requiredAuth === 'public') {
      return;
    }

    const principal = await authRegistry.authenticate(
      request.socket.remoteAddress, readBearerHeader(request.headers.authorization),
    );
    if (!principal) {
      return reply.code(401).send({ error: 'Unauthorized', code: 'AUTH_REQUIRED' });
    }
    if (principal.kind === 'local' && (isEncryptedSocket(request.socket) || !isLocalBrowserRequest(request.headers))) {
      return reply.code(403).send({ error: 'Local API origin or host is not allowed' });
    }
    if (
      requiredAuth === 'local' &&
      (principal.kind !== 'local' || !isLoopbackAddress(request.socket.remoteAddress))
    ) {
      return reply.code(403).send({ error: '该接口仅允许本机访问', code: 'E_PERMISSION_DENIED' });
    }
    if (
      urlPath.startsWith('/api/v1/plugins/') &&
      (request.method !== 'GET' || urlPath === '/api/v1/plugins/composition') &&
      (principal.kind !== 'local' || !isLoopbackAddress(request.socket.remoteAddress))
    ) {
      return reply.code(403).send({ error: '插件管理仅在本机可用' });
    }
    if (
      urlPath.startsWith('/api/v1/plugin-instances/') &&
      !instRouteMatch &&
      request.method !== 'GET' &&
      (principal.kind !== 'local' || !isLoopbackAddress(request.socket.remoteAddress))
    ) {
      return reply.code(403).send({ error: '插件管理仅在本机可用' });
    }
    (request as unknown as { principal: AuthPrincipalV1 }).principal = principal;
  });

  const sendPluginError = (reply: import('fastify').FastifyReply, err: unknown, fallbackStatus = 400) => {
    if (err instanceof PluginApiError) {
      const mapped = httpStatusForPluginError(err);
      return reply.code(mapped.status).send({ error: mapped.message, code: mapped.code });
    }
    if (err && typeof err === 'object' && 'code' in err && (err as { code?: unknown }).code === 'E_PLUGIN_DISABLED') {
      return reply.code(409).send({
        error: err instanceof Error ? err.message : String(err),
        code: 'E_PLUGIN_DISABLED',
      });
    }
    return reply.code(fallbackStatus).send({ error: err instanceof Error ? err.message : String(err) });
  };

  // ── Kernel Health, Lifecycle & Diagnostics ───────────────────────────

  app.get('/api/v1/health', async () => ({
    status: 'ok',
    daemonVersion: process.env.HARNESSMATE_APP_VERSION || '0.6.0',
    pluginSafeMode: Boolean(opts.pluginSafeMode),
    emptyComposition: pluginManager.isEmptyComposition(),
    protocolVersion: PROTOCOL_VERSION,
    desktopId: config.desktopId,
    desktopName: config.desktopName,
    port: boundPort,
    lanEnabled: Boolean(getRemoteUrl()),
    uptimeSec: Math.floor(process.uptime()),
  }));

  app.post('/api/v1/shutdown', async (request, reply) => {
    if (!isLoopbackAddress(request.socket.remoteAddress)) {
      return reply.code(403).send({ error: 'Shutdown only allowed from loopback' });
    }
    reply.send({ shuttingDown: true });
    setTimeout(() => {
      void (async () => {
        wsGateway.close();
        await stopRemoteAccess();
        await app.close();
        await pluginManager.close();
        kernelDb.close();
        process.exit(0);
      })();
    }, 80);
    return reply;
  });

  app.get('/api/v1/diagnostics/perf', async (request, reply) => {
    if (!isLoopbackAddress(request.socket.remoteAddress)) {
      return reply.code(403).send({ error: 'Performance diagnostics only allowed from loopback' });
    }
    const query = request.query as { traces?: string };
    const includeTraces = query.traces === '1' || query.traces === 'true' || perfDiagnostics.isEnabled();
    return perfDiagnostics.snapshot(includeTraces);
  });

  app.post('/api/v1/diagnostics/perf', async (request, reply) => {
    if (!isLoopbackAddress(request.socket.remoteAddress)) {
      return reply.code(403).send({ error: 'Performance diagnostics only allowed from loopback' });
    }
    const body = (request.body ?? {}) as { enabled?: boolean; reset?: boolean };
    if (typeof body.enabled === 'boolean') {
      perfDiagnostics.setEnabled(body.enabled, Boolean(body.reset));
    } else if (body.reset) {
      perfDiagnostics.reset();
    }
    return perfDiagnostics.snapshot(perfDiagnostics.isEnabled());
  });

  app.get('/api/v1/diagnostics/kernel', async (request, reply) => {
    if (!isLoopbackAddress(request.socket.remoteAddress)) {
      return reply.code(403).send({ error: 'Kernel diagnostics only allowed from loopback' });
    }
    const activeIsolated = pluginManager
      .listInstalled()
      .filter((p) => Boolean(pluginManager.isolated?.getActive(p.instanceId ?? p.id)?.process.alive))
      .map((p) => p.instanceId ?? p.id);
    return {
      emptyComposition: pluginManager.isEmptyComposition(),
      tables: kernelDb.listTables(),
      loadedInProcessEntries: pluginManager.getLoadedInProcessEntries(),
      activeIsolatedInstances: activeIsolated,
      authProviders: authRegistry.listProviders(),
      httpRoutes: httpRouter.listRoutes(),
    };
  });

  // ── Kernel Plugin Management & Composition (/api/v1/plugins/*) ───────

  const buildPluginPayload = () => ({
    plugins: pluginManager.listInstalled(),
    catalog: pluginManager.listCatalog(),
    slashCommands: pluginManager.listActiveSlashCommands(),
    mcpPresets: pluginManager.listActiveMcpPresets(),
    pluginsDir: paths.pluginsDir,
    emptyComposition: pluginManager.isEmptyComposition(),
  });

  const updatedPlugins = async () => {
    const harnesses = pluginManager.takeRegistryChanged() ? await registry.probeAll(false) : undefined;
    wsGateway.notifyPluginsChanged();
    return { ...buildPluginPayload(), ...(harnesses ? { harnesses } : {}) };
  };

  const workspaceExists = async (workspaceId: string): Promise<boolean> => {
    if (workspaceId === GLOBAL_WORKSPACE_SCOPE) return true;
    if (kernelDb.getResourceOwner('workspace', workspaceId, PEER_CONTRACTS.sessionData)) return true;
    for (const prov of pluginManager.host.listServiceProviders(PEER_CONTRACTS.sessionData)) {
      const svc = pluginManager.host.getServiceByInstance<{
        getWorkspace?: (req: { workspaceId: string }) => Promise<{ ok: boolean; value?: { workspace?: unknown } }>;
      }>(prov.instanceId, PEER_CONTRACTS.sessionData);
      if (svc?.getWorkspace) {
        try {
          const res = await svc.getWorkspace({ workspaceId });
          if (res.ok && res.value?.workspace) return true;
        } catch {
          // ignore
        }
      }
    }
    return false;
  };

  const findSessionWorkspaceId = async (sessionId: string): Promise<{ exists: boolean; workspaceId?: string }> => {
    const owner = kernelDb.getResourceOwner('session', sessionId, PEER_CONTRACTS.sessionData);
    if (owner) {
      return { exists: true, ...(owner.workspaceId ? { workspaceId: owner.workspaceId } : {}) };
    }
    for (const prov of pluginManager.host.listServiceProviders(PEER_CONTRACTS.sessionData)) {
      const svc = pluginManager.host.getServiceByInstance<{
        getSession?: (req: { sessionId: string }) => Promise<{ ok: boolean; value?: { session?: { workspaceId?: string } | null } }>;
      }>(prov.instanceId, PEER_CONTRACTS.sessionData);
      if (svc?.getSession) {
        try {
          const res = await svc.getSession({ sessionId });
          if (res.ok && res.value?.session) {
            return { exists: true, workspaceId: res.value.session.workspaceId };
          }
        } catch {
          // ignore
        }
      }
    }
    return { exists: false };
  };

  app.get('/api/v1/plugins', async () => buildPluginPayload());
  registerPluginSettings(app, pluginManager, config, paths, () => wsGateway.notifyPluginsChanged());
  app.get('/api/v1/plugins/services', async (request) => {
    const { contract } = request.query as { contract?: string };
    return {
      providers: pluginManager.listServiceProviders(
        typeof contract === 'string' && contract.trim() ? contract.trim() : undefined,
      ),
    };
  });
  registerServiceResolutionRoute(app, pluginManager);
  registerUiServices(app, pluginManager);

  app.get('/api/v1/plugins/composition', async (request) => {
    const { workspaceId } = request.query as { workspaceId?: string };
    const resolvedWsId = typeof workspaceId === 'string' && (await workspaceExists(workspaceId)) ? workspaceId : undefined;
    return {
      ...pluginManager.getComposition(),
      filePreviewProviders: pluginManager.listFilePreviewProviders(resolvedWsId),
      filePreviewViewers: pluginManager.listFilePreviewViewers(resolvedWsId),
    };
  });

  app.get('/api/v1/plugins/:id/permissions', async (request, reply) => {
    const { id } = request.params as { id: string };
    const { workspaceId } = request.query as { workspaceId?: string };
    const wsExists = typeof workspaceId === 'string' && (await workspaceExists(workspaceId));
    if (!wsExists) {
      return reply.code(404).send({ error: '工作区不存在' });
    }
    return { permissions: pluginCapabilities.listPermissions(workspaceId as string, id) };
  });

  app.put('/api/v1/plugins/:id/permissions', async (request, reply) => {
    const { id } = request.params as { id: string };
    const parsed = SetPluginPermissionRequestSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: '插件授权参数无效' });
    try {
      return { permissions: await pluginCapabilities.setPermission(id, parsed.data) };
    } catch (error) {
      return reply.code(400).send({
        error: error instanceof Error ? error.message : String(error),
        code: error instanceof PluginApiError ? error.code : 'E_INVALID_INPUT',
      });
    }
  });

  app.get('/api/v1/plugins/logs', async () => ({ logs: pluginManager.getAllLogs() }));
  app.delete('/api/v1/plugins/logs', async () => {
    pluginManager.clearLogs();
    return { ok: true };
  });
  app.get('/api/v1/plugins/:id/logs', async (request) => {
    const { id } = request.params as { id: string };
    return { logs: pluginManager.getLogs(id) };
  });
  app.delete('/api/v1/plugins/:id/logs', async (request) => {
    const { id } = request.params as { id: string };
    pluginManager.clearLogs(id);
    return { ok: true };
  });

  app.post('/api/v1/plugins/dev/preview', async (request, reply) => {
    const parsed = LinkDevPluginRequestSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: '请提供有效的本地插件源码目录', code: 'E_INVALID_INPUT' });
    try {
      return pluginManager.previewDevPlugin(parsed.data.dirPath);
    } catch (error) {
      return reply.code(400).send({
        error: error instanceof Error ? error.message : String(error),
        code: error instanceof PluginApiError ? error.code : 'E_INVALID_INPUT',
      });
    }
  });

  app.post('/api/v1/plugins/dev/link', async (request, reply) => {
    const parsed = LinkDevPluginRequestSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: '请提供有效的本地插件源码目录', code: 'E_INVALID_INPUT' });
    try {
      await pluginManager.linkDevPlugin(parsed.data.dirPath, parsed.data.trustedId);
      return await updatedPlugins();
    } catch (error) {
      return reply.code(400).send({
        error: error instanceof Error ? error.message : String(error),
        code: error instanceof PluginApiError ? error.code : 'E_INVALID_INPUT',
      });
    } finally {
      wsGateway.notifyPluginsChanged();
    }
  });

  app.post('/api/v1/plugins/dev/:id/reload', async (request, reply) => {
    const { id } = request.params as { id: string };
    try {
      await pluginManager.reloadDevPlugin(id);
      return await updatedPlugins();
    } catch (error) {
      return reply.code(400).send({
        error: error instanceof Error ? error.message : String(error),
        code: error instanceof PluginApiError ? error.code : 'E_INVALID_INPUT',
      });
    } finally {
      wsGateway.notifyPluginsChanged();
    }
  });

  app.delete('/api/v1/plugins/dev/:id/trust', async (request, reply) => {
    const { id } = request.params as { id: string };
    try {
      await pluginManager.revokeDevTrust(id);
      return await updatedPlugins();
    } catch (error) {
      return reply.code(400).send({
        error: error instanceof Error ? error.message : String(error),
        code: error instanceof PluginApiError ? error.code : 'E_INVALID_INPUT',
      });
    } finally {
      wsGateway.notifyPluginsChanged();
    }
  });

  app.delete('/api/v1/plugins/dev/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    try {
      await pluginManager.unlinkDevPlugin(id);
      return await updatedPlugins();
    } catch (error) {
      return reply.code(400).send({
        error: error instanceof Error ? error.message : String(error),
        code: error instanceof PluginApiError ? error.code : 'E_INVALID_INPUT',
      });
    }
  });

  app.get('/api/v1/plugins/registry', async () => ({
    registry: pluginManager.registryService.getState(),
    catalog: pluginManager.listCatalog(),
  }));

  app.post('/api/v1/plugins/registry/refresh', async () => {
    const { state } = await pluginManager.registryService.refresh();
    return { registry: state, ...buildPluginPayload() };
  });

  app.put('/api/v1/plugins/registry/config', async (request, reply) => {
    const parsed = UpdatePluginRegistryConfigRequestSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: '远程插件索引配置无效', code: 'E_INVALID_INPUT' });
    try {
      pluginManager.registryService.updateConfig(parsed.data);
      const { state } = await pluginManager.registryService.refresh();
      return { registry: state, ...buildPluginPayload() };
    } catch (error) {
      return reply.code(400).send({
        error: error instanceof Error ? error.message : String(error),
        code: error instanceof PluginApiError ? error.code : 'E_INVALID_INPUT',
      });
    }
  });

  app.post('/api/v1/plugins/registry/publishers', async (request, reply) => {
    const parsed = AddTrustedPublisherRequestSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: '发布者公钥参数无效', code: 'E_INVALID_INPUT' });
    try {
      const state = pluginManager.registryService.addTrustedPublisher(parsed.data);
      return reply.code(201).send({ registry: state, ...buildPluginPayload() });
    } catch (error) {
      return reply.code(400).send({
        error: error instanceof Error ? error.message : String(error),
        code: error instanceof PluginApiError ? error.code : 'E_INVALID_INPUT',
      });
    }
  });

  app.delete('/api/v1/plugins/registry/publishers/:id', async (request) => {
    const { id } = request.params as { id: string };
    const state = pluginManager.registryService.removeTrustedPublisher(id);
    return { registry: state, ...buildPluginPayload() };
  });

  app.get('/api/v1/plugins/:id/ui-doc', async (request, reply) => {
    const { id } = request.params as { id: string };
    const { path: uiPath } = request.query as { path?: string };
    if (typeof uiPath !== 'string' || !uiPath.trim()) {
      return reply.code(400).send({ error: '缺少 UI 入口路径 path', code: 'E_INVALID_INPUT' });
    }
    const pkg = await pluginManager.getPluginUiRoot(id);
    if (!pkg) {
      return reply.code(404).send({ error: '插件不存在或未启用', code: 'E_SERVICE_UNAVAILABLE' });
    }
    try {
      const doc = buildSandboxedPluginHtml(pkg.packageRoot, uiPath);
      return {
        pluginId: id,
        digest: pkg.digest ?? null,
        runId: pkg.runId ?? pkg.digest ?? 'declarative',
        path: doc.normalizedPath,
        csp: doc.csp,
        html: doc.html,
      };
    } catch (error) {
      const code = error instanceof PluginApiError ? error.code : 'E_INVALID_INPUT';
      const status = code === 'E_PERMISSION_DENIED' ? 403 : code === 'E_LIMIT_EXCEEDED' ? 413 : 400;
      return reply.code(status).send({ error: error instanceof Error ? error.message : String(error), code });
    }
  });

  app.get('/api/v1/plugins/:id/ui/*', async (request, reply) => {
    const { id, '*': wildcardPath } = request.params as { id: string; '*': string };
    const pkg = await pluginManager.getPluginUiRoot(id);
    if (!pkg) {
      return reply.code(404).send({ error: '插件不存在或未启用', code: 'E_SERVICE_UNAVAILABLE' });
    }
    try {
      const asset = resolvePluginUiAsset(pkg.packageRoot, wildcardPath);
      reply.header('Content-Type', asset.contentType);
      if (!asset.contentType.includes('javascript')) {
        reply.header('Content-Security-Policy', `${SANDBOX_IFRAME_CSP}; sandbox allow-scripts`);
      }
      reply.header('X-Content-Type-Options', 'nosniff');
      reply.header('Cache-Control', 'no-store');
      return reply.send(asset.buffer);
    } catch (error) {
      const code = error instanceof PluginApiError ? error.code : 'E_INVALID_INPUT';
      const status = code === 'E_PERMISSION_DENIED' ? 403 : code === 'E_LIMIT_EXCEEDED' ? 413 : 404;
      return reply.code(status).send({ error: error instanceof Error ? error.message : String(error), code });
    }
  });

  app.post('/api/v1/plugins/:id/browser-authorize', async (request, reply) => {
    const { id } = request.params as { id: string };
    const { runId } = (request.body ?? {}) as { runId?: unknown };
    if (typeof runId !== 'string') {
      return reply.code(409).send({ error: '插件实例已停止或已更新', code: 'E_STALE_RUN' });
    }
    const authResult = authorizeLegacyPluginBrowserView(pluginManager, id, runId);
    if (!authResult.ok) {
      return reply.code(authResult.status).send({ error: authResult.error, code: authResult.code });
    }
    return { ok: true };
  });

  app.post('/api/v1/plugin-instances/:instanceId/view-authorize', async (request, reply) => {
    const { instanceId } = request.params as { instanceId: string };
    const { runId, permission } = (request.body ?? {}) as { runId?: unknown; permission?: unknown };
    if (typeof runId !== 'string') {
      return reply.code(409).send({ error: '插件实例已停止或已更新', code: 'E_STALE_RUN' });
    }
    const perm = typeof permission === 'string' && permission.trim() ? permission.trim() : 'browser:preview';
    const authResult = pluginManager.authorizeInstanceView(instanceId, runId, perm);
    if (!authResult.ok) {
      return reply.code(authResult.status).send({ error: authResult.error, code: authResult.code });
    }
    return { ok: true };
  });

  app.all('/api/v1/plugin-instances/:instanceId/routes/*', async (request, reply) => {
    const { instanceId, '*': wildcardPath } = request.params as { instanceId: string; '*': string };
    const principal = getRequestPrincipal(request);
    try {
      const routePath = `/${(wildcardPath ?? '').replace(/^\/+/, '')}`;
      const query: Record<string, string> = {};
      if (request.query && typeof request.query === 'object') {
        for (const [k, v] of Object.entries(request.query as Record<string, unknown>)) {
          if (typeof v === 'string') query[k] = v;
        }
      }
      const headers: Record<string, string> = {};
      for (const [k, v] of Object.entries(request.headers)) {
        if (typeof v === 'string') headers[k] = v;
      }
      const res = await pluginManager.dispatchPluginRoute(instanceId, {
        method: request.method,
        path: routePath,
        query,
        headers,
        body: request.body,
        ...(principal ? { principal } : {}),
        remoteAddress: request.socket.remoteAddress,
      });
      if (res?.headers) {
        for (const [k, v] of Object.entries(res.headers)) reply.header(k, v);
      }
      return reply.code(res?.status ?? 200).send(res?.body ?? { ok: true });
    } catch (error) {
      const code = error instanceof PluginApiError ? error.code : 'E_INTERNAL';
      const status =
        code === 'E_PERMISSION_DENIED'
          ? 403
          : code === 'E_PLUGIN_DISABLED' || code === 'E_SERVICE_UNAVAILABLE' || code === 'E_STALE_RUN'
            ? 503
            : code === 'E_TIMEOUT'
              ? 504
              : 400;
      return reply.code(status).send({ error: error instanceof Error ? error.message : String(error), code });
    }
  });

  app.post('/api/v1/plugins/:id/ui-message', async (request, reply) => {
    const { id } = request.params as { id: string };
    const parsed = PluginUiMessageRequestSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: '插件 UI 消息参数无效', code: 'E_INVALID_INPUT' });
    if (!pluginManager.isolated) {
      return reply.code(400).send({ error: '当前宿主未启用隔离插件运行时', code: 'E_NOT_SUPPORTED' });
    }
    try {
      const result = await pluginManager.isolated.sendSlotMessage(
        id,
        parsed.data.slotId,
        parsed.data.runId,
        parsed.data.payload,
        parsed.data.sessionId ?? null,
        parsed.data.slot,
      );
      return { result };
    } catch (error) {
      const code = error instanceof PluginApiError ? error.code : 'E_INVALID_INPUT';
      const status = code === 'E_STALE_RUN' ? 409 : code === 'E_TIMEOUT' ? 504 : 400;
      return reply.code(status).send({ error: error instanceof Error ? error.message : String(error), code });
    }
  });

  app.put('/api/v1/plugins/composition/file-preview', async (request, reply) => {
    const { pluginId, workspaceId } = (request.body ?? {}) as { pluginId?: unknown; workspaceId?: unknown };
    const wsExists = typeof workspaceId === 'string' && (await workspaceExists(workspaceId));
    if (pluginId !== null && (typeof pluginId !== 'string' || !wsExists)) {
      return reply.code(400).send({ error: '请选择文件预览提供方和工作区' });
    }
    try {
      await pluginManager.setFilePreviewProvider(pluginId, typeof workspaceId === 'string' ? workspaceId : undefined);
      wsGateway.notifyPluginsChanged();
      return { ok: true };
    } catch (error) {
      return reply.code(400).send({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  app.put('/api/v1/plugins/composition/bindings', async (request, reply) => {
    const { contract, instanceId } = (request.body ?? {}) as { contract?: unknown; instanceId?: unknown };
    if (typeof contract !== 'string' || !contract.trim() || (instanceId !== null && typeof instanceId !== 'string')) {
      return reply.code(400).send({ error: '请提供有效的契约名与实例 ID' });
    }
    try {
      await pluginManager.setCompositionBinding(contract.trim(), instanceId as string | null);
      wsGateway.notifyPluginsChanged();
      return { ok: true, composition: pluginManager.getComposition() };
    } catch (error) {
      return reply.code(400).send({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  app.put('/api/v1/plugins/composition/instances', async (request, reply) => {
    const body = (request.body ?? {}) as {
      id?: unknown;
      name?: unknown;
      disabled?: unknown;
      config?: unknown;
      bindings?: unknown;
    };
    if (typeof body.id !== 'string' || !body.id.trim()) {
      return reply.code(400).send({ error: '请提供有效的实例 ID' });
    }
    try {
      await pluginManager.upsertCompositionInstance({
        id: body.id.trim(),
        ...(typeof body.name === 'string' && body.name.trim() ? { name: body.name.trim() } : {}),
        ...(typeof body.disabled === 'boolean' ? { disabled: body.disabled } : {}),
        ...(body.config && typeof body.config === 'object' && !Array.isArray(body.config)
          ? { config: body.config as Record<string, unknown> }
          : {}),
        ...(body.bindings && typeof body.bindings === 'object' && !Array.isArray(body.bindings)
          ? { bindings: body.bindings as Record<string, string> }
          : {}),
      });
      wsGateway.notifyPluginsChanged();
      return await updatedPlugins();
    } catch (error) {
      return reply.code(400).send({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  app.delete('/api/v1/plugins/composition/instances/:instanceId', async (request, reply) => {
    const { instanceId } = request.params as { instanceId: string };
    try {
      await pluginManager.removeCompositionInstance(instanceId);
      wsGateway.notifyPluginsChanged();
      return await updatedPlugins();
    } catch (error) {
      return reply.code(400).send({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  app.post('/api/v1/plugins/composition/restore', async (request, reply) => {
    const source = (request.body as { source?: unknown } | null)?.source;
    if (source !== 'previous' && source !== 'builtin' && source !== 'empty') {
      return reply.code(400).send({ error: '请选择要恢复的组合配置' });
    }
    try {
      await pluginManager.restoreComposition(source);
      wsGateway.notifyPluginsChanged();
      return await updatedPlugins();
    } catch (error) {
      return reply.code(400).send({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  app.post('/api/v1/plugins/preview', async (request, reply) => {
    const parsed = InstallPluginRequestSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: '插件清单或目录无效' });
    try {
      return await pluginManager.previewInstallAsync(parsed.data);
    } catch (error) {
      const code = error instanceof PluginApiError ? error.code : 'E_INVALID_INPUT';
      return reply
        .code(error instanceof PluginRevisionConflictError ? 409 : code === 'E_PERMISSION_DENIED' ? 403 : 400)
        .send({ error: error instanceof Error ? error.message : String(error), code });
    }
  });

  app.post('/api/v1/plugins/:id/rollback', async (request, reply) => {
    const { id } = request.params as { id: string };
    try {
      await pluginManager.rollbackPlugin(id);
      return await updatedPlugins();
    } catch (error) {
      return reply.code(400).send({ error: error instanceof Error ? error.message : String(error) });
    } finally {
      wsGateway.notifyPluginsChanged();
    }
  });

  app.post('/api/v1/plugins/install', async (request, reply) => {
    const parsed = InstallPluginRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.issues[0]?.message ?? 'Invalid plugin install payload' });
    }
    try {
      await pluginManager.installPlugin(parsed.data);
      return reply.code(201).send(await updatedPlugins());
    } catch (err) {
      return reply.code(err instanceof PluginRevisionConflictError ? 409 : 400).send({
        error: err instanceof Error ? err.message : String(err),
        code: err instanceof PluginApiError ? err.code : 'E_INVALID_INPUT',
      });
    }
  });

  app.patch('/api/v1/plugins/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const parsed = TogglePluginRequestSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: 'Invalid toggle payload' });
    try {
      await pluginManager.togglePlugin(id, parsed.data.enabled);
      return await updatedPlugins();
    } catch (err) {
      return reply.code(404).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/v1/plugins/reload', async (_request, reply) => {
    try {
      await pluginManager.reloadAll();
      return await updatedPlugins();
    } catch (error) {
      return reply.code(400).send({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  app.delete('/api/v1/plugins/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    try {
      await pluginManager.uninstallPlugin(id);
      kernelDb.clearPluginPermissions(id);
      return await updatedPlugins();
    } catch (err) {
      return reply.code(400).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  // ── Kernel Scoped Capability Bindings ────────────────────────────────

  app.get('/api/v1/workspaces/:id/bindings', async (request, reply) => {
    const { id } = request.params as { id: string };
    if (!(await workspaceExists(id))) return reply.code(404).send({ error: 'Workspace not found' });
    return {
      workspaceId: id,
      bindings: kernelDb.listCapabilityBindings('workspace', id),
      resolved: {
        'session.data.v1': pluginManager.resolveServiceSelection(PEER_CONTRACTS.sessionData, { workspaceId: id, allowSingleCandidate: true }),
        'session.runtime.v1': pluginManager.resolveServiceSelection(PEER_CONTRACTS.sessionRuntime, { workspaceId: id, allowSingleCandidate: true }),
        'browser.v1': pluginManager.resolveCapabilityBinding('browser.v1', { workspaceId: id }),
        'filePreview.v1': pluginManager.resolveCapabilityBinding('filePreview.v1', { workspaceId: id }),
        'approval.policy.v1': pluginManager.resolveCapabilityBinding('approval.policy.v1', { workspaceId: id }),
        'history.import.v1': pluginManager.resolveCapabilityBinding('history.import.v1', { workspaceId: id }),
        'session.search.v1': pluginManager.resolveCapabilityBinding('session.search.v1', { workspaceId: id }),
        'git.workspace.v1': pluginManager.resolveCapabilityBinding('git.workspace.v1', { workspaceId: id }),
        'git.checkpoint.v1': pluginManager.resolveCapabilityBinding('git.checkpoint.v1', { workspaceId: id }),
        'terminal.workspace.v1': pluginManager.resolveCapabilityBinding('terminal.workspace.v1', { workspaceId: id }),
        'terminal.runner.v1': pluginManager.resolveCapabilityBinding('terminal.runner.v1', { workspaceId: id }),
        'workspace.files.v1': pluginManager.resolveCapabilityBinding('workspace.files.v1', { workspaceId: id }),
        'session.attachments.v1': pluginManager.resolveCapabilityBinding('session.attachments.v1', { workspaceId: id }),
        'workspace.rules.v1': pluginManager.resolveCapabilityBinding('workspace.rules.v1', { workspaceId: id }),
        'harness.driver.codex.v1': pluginManager.resolveServiceSelection('harness.driver.codex.v1', { workspaceId: id, allowSingleCandidate: true }),
        'harness.driver.claude.v1': pluginManager.resolveServiceSelection('harness.driver.claude.v1', { workspaceId: id, allowSingleCandidate: true }),
        'harness.driver.acp.v1': pluginManager.resolveServiceSelection('harness.driver.acp.v1', { workspaceId: id, allowSingleCandidate: true }),
        'harness.driver.agy.v1': pluginManager.resolveServiceSelection('harness.driver.agy.v1', { workspaceId: id, allowSingleCandidate: true }),
        'harness.driver.deepseekharness.v1': pluginManager.resolveServiceSelection('harness.driver.deepseekharness.v1', { workspaceId: id, allowSingleCandidate: true }),
        'harness.driver.zcode.v1': pluginManager.resolveServiceSelection('harness.driver.zcode.v1', { workspaceId: id, allowSingleCandidate: true }),
        'harness.driver.kimicode.v1': pluginManager.resolveServiceSelection('harness.driver.kimicode.v1', { workspaceId: id, allowSingleCandidate: true }),
        'harness.driver.codebuddy.v1': pluginManager.resolveServiceSelection('harness.driver.codebuddy.v1', { workspaceId: id, allowSingleCandidate: true }),
        'harness.driver.gemini.v1': pluginManager.resolveServiceSelection('harness.driver.gemini.v1', { workspaceId: id, allowSingleCandidate: true }),
        'harness.driver.opencode.v1': pluginManager.resolveServiceSelection('harness.driver.opencode.v1', { workspaceId: id, allowSingleCandidate: true }),
        'harness.driver.qwen.v1': pluginManager.resolveServiceSelection('harness.driver.qwen.v1', { workspaceId: id, allowSingleCandidate: true }),
        'harness.driver.copilot.v1': pluginManager.resolveServiceSelection('harness.driver.copilot.v1', { workspaceId: id, allowSingleCandidate: true }),
        'harness.driver.goose.v1': pluginManager.resolveServiceSelection('harness.driver.goose.v1', { workspaceId: id, allowSingleCandidate: true }),
        'harness.driver.kiro.v1': pluginManager.resolveServiceSelection('harness.driver.kiro.v1', { workspaceId: id, allowSingleCandidate: true }),
        'agy.runtime.v1': pluginManager.resolveServiceSelection(AGY_RUNTIME_CONTRACT, { workspaceId: id, allowSingleCandidate: true }),
        'agy.accounts.v1': pluginManager.resolveServiceSelection(AGY_ACCOUNTS_CONTRACT, { workspaceId: id, allowSingleCandidate: true }),
        'agy.workbench.v1': pluginManager.resolveServiceSelection(AGY_WORKBENCH_CONTRACT, { workspaceId: id, allowSingleCandidate: true }),
        'session.handoff.v1': pluginManager.resolveServiceSelection('session.handoff.v1', { workspaceId: id, allowSingleCandidate: true }),
        'session.compression.v1': pluginManager.resolveServiceSelection('session.compression.v1', { workspaceId: id, allowSingleCandidate: true }),
        'session.collaboration.v1': pluginManager.resolveServiceSelection('session.collaboration.v1', { workspaceId: id, allowSingleCandidate: true }),
        'session.orchestration.v1': pluginManager.resolveServiceSelection('session.orchestration.v1', { workspaceId: id, allowSingleCandidate: true }),
        'remote.access.v1': pluginManager.resolveServiceSelection(PEER_CONTRACTS.remoteAccess, { workspaceId: id, allowSingleCandidate: true }),
      },
    };
  });

  app.put('/api/v1/workspaces/:id/bindings', async (request, reply) => {
    const { id } = request.params as { id: string };
    if (!(await workspaceExists(id))) return reply.code(404).send({ error: 'Workspace not found' });
    const { contract, instanceId } = (request.body ?? {}) as { contract?: unknown; instanceId?: unknown };
    if (typeof contract !== 'string' || !contract.trim() || (instanceId !== null && typeof instanceId !== 'string')) {
      return reply.code(400).send({ error: '请提供有效的契约名与实例 ID' });
    }
    try {
      await pluginManager.setWorkspaceBinding(id, contract.trim(), instanceId as string | null);
      return {
        workspaceId: id,
        bindings: kernelDb.listCapabilityBindings('workspace', id),
        resolved: pluginManager.resolveCapabilityBinding(contract.trim(), { workspaceId: id }),
      };
    } catch (error) {
      return sendPluginError(reply, error, 400);
    }
  });

  app.get('/api/v1/sessions/:id/bindings', async (request, reply) => {
    const { id } = request.params as { id: string };
    const found = await findSessionWorkspaceId(id);
    if (!found.exists) return reply.code(404).send({ error: 'Session not found' });
    return {
      sessionId: id,
      bindings: kernelDb.listCapabilityBindings('session', id),
      resolved: {
        'session.data.v1': pluginManager.resolveServiceSelection(PEER_CONTRACTS.sessionData, { sessionId: id, workspaceId: found.workspaceId, allowSingleCandidate: true }),
        'session.runtime.v1': pluginManager.resolveServiceSelection(PEER_CONTRACTS.sessionRuntime, { sessionId: id, workspaceId: found.workspaceId, allowSingleCandidate: true }),
        'browser.v1': pluginManager.resolveCapabilityBinding('browser.v1', { sessionId: id, workspaceId: found.workspaceId }),
        'filePreview.v1': pluginManager.resolveCapabilityBinding('filePreview.v1', { sessionId: id, workspaceId: found.workspaceId }),
        'approval.policy.v1': pluginManager.resolveCapabilityBinding('approval.policy.v1', { sessionId: id, workspaceId: found.workspaceId }),
        'git.workspace.v1': pluginManager.resolveCapabilityBinding('git.workspace.v1', { sessionId: id, workspaceId: found.workspaceId }),
        'git.checkpoint.v1': pluginManager.resolveCapabilityBinding('git.checkpoint.v1', { sessionId: id, workspaceId: found.workspaceId }),
        'terminal.workspace.v1': pluginManager.resolveCapabilityBinding('terminal.workspace.v1', { sessionId: id, workspaceId: found.workspaceId }),
        'terminal.runner.v1': pluginManager.resolveCapabilityBinding('terminal.runner.v1', { sessionId: id, workspaceId: found.workspaceId }),
        'workspace.files.v1': pluginManager.resolveCapabilityBinding('workspace.files.v1', { sessionId: id, workspaceId: found.workspaceId }),
        'session.attachments.v1': pluginManager.resolveCapabilityBinding('session.attachments.v1', { sessionId: id, workspaceId: found.workspaceId }),
        'workspace.rules.v1': pluginManager.resolveCapabilityBinding('workspace.rules.v1', { sessionId: id, workspaceId: found.workspaceId }),
      },
    };
  });

  app.put('/api/v1/sessions/:id/bindings', async (request, reply) => {
    const { id } = request.params as { id: string };
    const found = await findSessionWorkspaceId(id);
    if (!found.exists) return reply.code(404).send({ error: 'Session not found' });
    const { contract, instanceId } = (request.body ?? {}) as { contract?: unknown; instanceId?: unknown };
    if (typeof contract !== 'string' || !contract.trim() || (instanceId !== null && typeof instanceId !== 'string')) {
      return reply.code(400).send({ error: '请提供有效的契约名与实例 ID' });
    }
    try {
      await pluginManager.setSessionBinding(id, contract.trim(), instanceId as string | null);
      return {
        sessionId: id,
        bindings: kernelDb.listCapabilityBindings('session', id),
        resolved: pluginManager.resolveCapabilityBinding(contract.trim(), { sessionId: id, workspaceId: found.workspaceId }),
      };
    } catch (error) {
      return sendPluginError(reply, error, 400);
    }
  });

  // ── Dynamic Plugin-Registered HTTP Route Dispatcher ──────────────────

  app.all('/api/v1/*', async (request, reply) => {
    const matched = httpRouter.match(request.method, request.url);
    if (!matched) {
      return reply.code(404).send({ error: 'Not found' });
    }
    return matched.route.handler(request, reply, matched.params);
  });

  // ── Optional Static Web Host Bundle ──────────────────────────────────

  if (paths.webDistDir && fs.existsSync(paths.webDistDir)) {
    const distRoot = paths.webDistDir;
    void app.register(fastifyStatic, {
      root: distRoot,
      prefix: '/',
    });
    app.setNotFoundHandler((req, reply) => {
      if (req.url.startsWith('/api/')) {
        return reply.code(404).send({ error: 'Not found' });
      }
      return reply.sendFile('index.html', distRoot);
    });
  }

  app.server.on('upgrade', (req, socket, head) => {
    wsGateway.handleUpgrade(req, socket, head);
  });

  const requireRemoteService = (): RemoteMobileService => {
    const svc = pluginManager.host.get<RemoteMobileService>('remote.internal');
    if (!svc) {
      throw new PluginApiError('E_PLUGIN_DISABLED', '远程访问插件 (core.remote-mobile) 已停用或未加载');
    }
    return svc;
  };

  const authFacade: DaemonAuthFacade = {
    authenticate: (remoteAddress, bearerToken) => authRegistry.authenticate(remoteAddress, bearerToken),
    listProviders: () => authRegistry.listProviders(),
    generatePairingCode: (ttlMs) => requireRemoteService().generatePairingCode(ttlMs),
    getActivePairing: () => pluginManager.host.get<RemoteMobileService>('remote.internal')?.getActivePairing() ?? null,
    exchangePairingCode: (code, deviceName, platform) =>
      requireRemoteService().exchangePairingCode(code, deviceName, platform),
    listDevices: () => pluginManager.host.get<RemoteMobileService>('remote.internal')?.listDevices() ?? [],
    revokeDevice: (deviceId) => requireRemoteService().revokeDevice(deviceId),
  };

  return {
    app,
    kernelDb,
    registry,
    pluginManager,
    pluginSecrets,
    get sessionManager(): SessionManager {
      return pluginManager.host.get<SessionManager>('session.manager.internal') as SessionManager;
    },
    get nativeRegistry(): AgyNativeRuntimeRegistry {
      const internal = pluginManager.host.get<{ nativeRegistry?: AgyNativeRuntimeRegistry }>('agy.runtime.internal');
      return internal?.nativeRegistry as AgyNativeRuntimeRegistry;
    },
    get commandOutputHub(): CommandOutputHub {
      return pluginManager.host.get<CommandOutputHub>('session.command-output-hub.internal') as CommandOutputHub;
    },
    get terminalWorkspace(): TerminalWorkspaceService {
      return pluginManager.host.get<TerminalWorkspaceService>('terminal-workspace') as TerminalWorkspaceService;
    },
    get outboxWorker(): EffectOutboxWorker {
      return pluginManager.host.get<EffectOutboxWorker>('session.outbox.internal') as EffectOutboxWorker;
    },
    auth: authFacade,
    config,
    paths,
    async start() {
      await pluginManager.reloadAll();
      pluginManager.takeRegistryChanged();
      for (const prov of pluginManager.host.listServiceProviders(PEER_CONTRACTS.sessionRuntime)) {
        const svc = pluginManager.host.getServiceByInstance<{ recoverStaleRuns?: () => ReturnType<import('@harnessmate/plugin-api').SessionRuntimeServiceV1['recoverStaleRuns']> }>(
          prov.instanceId,
          PEER_CONTRACTS.sessionRuntime,
        );
        if (svc?.recoverStaleRuns) {
          try {
            const recovery = await svc.recoverStaleRuns();
            if (!recovery.ok) console.warn('[startup] ' + prov.instanceId + ': ' + recovery.error.message);
          } catch (error) {
            console.warn('[startup] ' + prov.instanceId + ' 恢复异常', error);
          }
        }
      }
      await app.listen({ port: config.port, host: boundHost });
      const addrObj = app.server.address();
      if (addrObj && typeof addrObj === 'object') {
        boundPort = addrObj.port;
      }
      await startRemoteAccess();
      const watchRoot = process.env.HARNESSMATE_PLUGIN_DEV_DIR;
      if (watchRoot && process.env.HARNESSMATE_SOURCE_RUN === '1' && !opts.pluginSafeMode) {
        stopWatchingBuilds = watchBundledBuilds(watchRoot, pluginManager, (changedIds) => {
          const controller = pluginManager.host.get<SessionManager>('session.manager.internal')?.getRuntimeController?.();
          if (!controller) return false;
          if (!controller.listActiveTurnContexts) {
            return Boolean(controller.listActiveTurnSessionIds().length);
          }
          return shouldDeferBundledReload({
            changedIds,
            activeTurns: controller.listActiveTurnContexts(),
            plugins: pluginManager.listInstalled(),
            resolveDriverInstanceId: (harnessId) => registry.get(harnessId)?.providerInstanceId,
          });
        }, () => wsGateway.notifyPluginsChanged());
      }
      return { port: boundPort, host: boundHost };
    },
    async stop() {
      stopWatchingBuilds?.();
      wsGateway.close();
      await stopRemoteAccess();
      await app.close();
      const sm = pluginManager.host.get<SessionManager>('session.manager.internal');
      if (sm && typeof sm.shutdown === 'function') {
        await sm.shutdown().catch(() => {});
      }
      await pluginManager.close();
      kernelDb.close();
    },
  };
}

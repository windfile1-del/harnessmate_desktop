import { readTaskLog } from './task-log.js';
import {
  AGY_ACCOUNTS_CONTRACT,
  AGY_RUNTIME_CONTRACT,
  HARNESS_DRIVER_ACP_CONTRACT,
  PEER_CONTRACTS,
  PluginApiError,
  type SessionDataChannelEvent,
  type SessionDataStreamIdentity,
} from '@harnessmate/plugin-api';
import {
  AgyAuthCancelRequestSchema,
  AgyAuthLogoutRequestSchema,
  AgyAuthRespondRequestSchema,
  CreateCustomRiskRuleRequestSchema,
  CreateSessionRequestSchema,
  CreateWorkspaceRequestSchema,
  UpdateWorkspaceSettingsRequestSchema,
  CustomAcpHarnessConfigSchema,
  DelegateSubagentRequestSchema,
  DelegateManualReviewSubagentRequestSchema,
  DryRunSubagentMergeRequestSchema,
  FailoverRequestSchema,
  ForkSessionRequestSchema,
  SummaryForkSessionRequestSchema,
  ManualCompressRequestSchema,
  MergeBackRequestSchema,
  MergeSubagentRequestSchema,
  PluginDataPanelSchema,
  PluginPanelQuerySchema,
  PluginProjectionSchema,
  ResolveApprovalRequestSchema,
  RunHarnessCommandRequestSchema,
  RunPluginActionRequestSchema,
  SendToSubagentRequestSchema,
  SendTurnRequestSchema,
  SideChatPromoteRequestSchema,
  SideChatRequestSchema,
  SwitchHarnessRequestSchema,
  UpdateCompressionConfigRequestSchema,
  UpdateHarnessNativeConfigRequestSchema,
  RollbackHarnessNativeConfigRequestSchema,
  UpdateSessionRequestSchema,
  WsClientFrameSchema,
  type CanonicalEvent,
  type ContextSyncMode,
} from '@harnessmate/protocol';
import type { FastifyReply } from 'fastify';
import { saveConfig } from '../../config.js';
import {
  listActiveAgyAccountsProviders,
  resolveAgyAccountsProvider,
  resolveAgyRuntimeProvider,
} from '../../core/agy-peer-router.js';
import type { CommandOutputHub } from '../../core/command-output-hub.js';
import { CONTEXT_COMPRESSION_PLUGIN_ID } from '../../core/context-compression-service.js';
import {
  applyHarnessNativeConfigUpdate,
  getNativeContextSpecsForHarness,
  inspectHarnessNativeConfig,
  rollbackHarnessNativeConfig,
} from '../../core/harness-native-config.js';
import { enrichHarnessModelsWithContext } from '../../core/model-catalog-specs.js';
import type { HistoryImportAdapter } from '../../core/history-import-adapter.js';
import { SessionDataClient } from '../../core/session-data-client.js';
import type { SessionManager } from '../../core/session-manager.js';
import type { TerminalWorkspaceService } from '../../core/terminal-workspace-service.js';
import { httpStatusForPluginError, resolveTerminalProviderForTerminalIdAsync } from '../../core/w1-service-helpers.js';
import { mintAgyDispatchProvenance, registerAgyNativeRoutes } from '../../harnesses/agy/native/wiring/index.js';
import type { HostPluginContext } from '../../plugin-host/runtime/lifecycle.js';
import { getRequestPrincipal, isLoopbackAddress } from '../../server/auth.js';
import { createDynamicFastifyAdapter } from '../../server/kernel-http-router.js';
import { registerCheckpointsCompatRoutes } from '../../server/routes/checkpoints-compat.js';
import { registerFilesAttachmentsRulesCompatRoutes } from '../../server/routes/files-attachments-rules-compat.js';
import { registerGitWorktreesCompatRoutes } from '../../server/routes/git-worktrees-compat.js';
import { registerHarnessIntegrationCompat } from '../../server/routes/harness-integration-compat.js';
import { registerHistoryImportCompatRoutes } from '../../server/routes/history-import-compat.js';
import { readSessionLedger, registerSessionAssistanceCompatRoutes } from '../../server/routes/session-assistance-compat.js';
import { registerSessionSearchCompatRoutes } from '../../server/routes/session-search-compat.js';
import { registerTerminalCompatRoutes } from '../../server/routes/terminal-compat.js';
import type { AcpPluginFacade } from '../harness-acp-default/index.js';
import { readPluginPanel } from '../plugin-panels.js';
import { requireKernelRuntime } from '../bundled-entries/_kernel-runtime.js';
import { mobileApproval, withPairedMobile } from './mobile-bridge.js';
import { approvedCwd, safeEvent } from './mobile-safety.js';

export const LEGACY_COMPAT_PLUGIN_ID = 'hm.plugin.legacy-compat';

function createLazyServiceProxy<T extends object>(getter: () => T | undefined, unavailableMessage: string): T {
  return new Proxy({} as T, {
    get(_target, prop, receiver) {
      const target = getter();
      if (!target) {
        throw new PluginApiError('E_SERVICE_UNAVAILABLE', unavailableMessage);
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

function getErrorCode(err: unknown): string | undefined {
  if (err && typeof err === 'object' && 'code' in err && typeof (err as { code?: unknown }).code === 'string') {
    return (err as { code: string }).code;
  }
  return undefined;
}

function getErrorName(err: unknown): string | undefined {
  if (err instanceof Error) return err.name;
  if (err && typeof err === 'object' && 'name' in err && typeof (err as { name?: unknown }).name === 'string') {
    return (err as { name: string }).name;
  }
  return undefined;
}

export function apply(ctx: HostPluginContext): void {
  const kernel = requireKernelRuntime(ctx, LEGACY_COMPAT_PLUGIN_ID);
  const { registry, pluginManager, config, paths, eventBus, kernelDb } = kernel;
  const dataClient = new SessionDataClient(pluginManager);
  const terminalSessionOwners = new Map<string, string>();

  const getSessionManager = () => ctx.host?.get<SessionManager>('session.manager.internal');
  const requireSessionManager = (): SessionManager => {
    const sm = getSessionManager();
    if (!sm) throw new PluginApiError('E_SERVICE_UNAVAILABLE', '会话运行时插件已停用或不可用');
    return sm;
  };
  const sessionManagerProxy = createLazyServiceProxy<SessionManager>(
    getSessionManager,
    '会话运行时插件已停用或不可用',
  );
  const historyImportProxy = createLazyServiceProxy<HistoryImportAdapter>(
    () => ctx.host?.get<HistoryImportAdapter>('history.import-adapter.internal'),
    '会话数据插件已停用或不可用',
  );

  // Sync terminal owner exit/close events into session history when terminal-workspace is active
  const terminalOwnerStatusUnsubs = new Map<string, () => void>();
  const syncTerminalOwnerListeners = () => {
    const activeIds = new Set<string>();
    const candidates = [
      ...pluginManager.host.listServiceProviders(PEER_CONTRACTS.terminalWorkspace),
      ...pluginManager.host.listServiceProviders('terminal-workspace'),
    ];
    for (const prov of candidates) {
      activeIds.add(prov.instanceId);
      if (terminalOwnerStatusUnsubs.has(prov.instanceId)) continue;
      const svc =
        pluginManager.host.getServiceByInstance<TerminalWorkspaceService>(prov.instanceId, 'terminal-workspace') ??
        pluginManager.host.getServiceByInstance<TerminalWorkspaceService>(prov.instanceId, PEER_CONTRACTS.terminalWorkspace);
      if (svc && typeof svc.subscribeStatus === 'function') {
        terminalOwnerStatusUnsubs.set(
          prov.instanceId,
          svc.subscribeStatus(({ terminal, event }) => {
            const ownerSessionId = terminalSessionOwners.get(terminal.terminalId);
            if (ownerSessionId && event === 'exited') {
              void getSessionManager()?.recordTerminalEventAsync(ownerSessionId, 'terminal.exited', {
                terminalId: terminal.terminalId,
                title: terminal.title,
                cwd: terminal.cwd,
                exitCode: terminal.exitCode ?? null,
              }).catch(() => {});
            }
            if (event === 'closed') {
              terminalSessionOwners.delete(terminal.terminalId);
            }
          }),
        );
      }
    }
    for (const [instId, unsub] of terminalOwnerStatusUnsubs) {
      if (!activeIds.has(instId)) {
        unsub();
        terminalOwnerStatusUnsubs.delete(instId);
      }
    }
  };
  syncTerminalOwnerListeners();
  const unsubState = pluginManager.host.events.on('plugin.state', syncTerminalOwnerListeners);
  ctx.effect(() => () => {
    unsubState();
    for (const unsub of terminalOwnerStatusUnsubs.values()) unsub();
    terminalOwnerStatusUnsubs.clear();
  });

  ctx.provide('legacy.compat.v1', { available: () => true }, {
    version: '1.0.0',
    metadata: { title: 'B1-B4 兼容路由与旧 WS 帧适配插件' },
  });

  if (ctx.http) {
    const app = createDynamicFastifyAdapter(withPairedMobile(ctx.http, {
      registry, pluginManager, kernelDb, sm: sessionManagerProxy, pluginId: LEGACY_COMPAT_PLUGIN_ID,
    }), 'authenticated');

    const sendPluginError = (reply: FastifyReply, err: unknown, fallbackStatus = 400) => {
      if (err instanceof PluginApiError) {
        const mapped = httpStatusForPluginError(err);
        return reply.code(mapped.status).send({ error: mapped.message, code: mapped.code });
      }
      if (getErrorCode(err) === 'E_PLUGIN_DISABLED') {
        return reply.code(409).send({
          error: err instanceof Error ? err.message : String(err),
          code: 'E_PLUGIN_DISABLED',
        });
      }
      return reply.code(fallbackStatus).send({ error: err instanceof Error ? err.message : String(err) });
    };

    const mapAgyPeerError = (reply: FastifyReply, error: { code: string; message: string }) => {
      switch (error.code) {
        case 'plugin_disabled':
        case 'E_PLUGIN_DISABLED':
          return reply.code(409).send({ error: error.message, code: 'E_PLUGIN_DISABLED' });
        case 'conflict':
          return reply.code(409).send({ error: error.message, code: 'E_CONFLICT' });
        case 'not_found':
        case 'NOT_FOUND':
          return reply.code(404).send({ error: error.message });
        default:
          return reply.code(400).send({ error: error.message });
      }
    };

    const resolveAccountsProviderForProfile = async (
      profileId: string,
      explicitProviderInstanceId?: string,
    ) => {
      if (explicitProviderInstanceId) {
        return resolveAgyAccountsProvider(pluginManager, {
          explicitInstanceId: explicitProviderInstanceId,
        });
      }
      const entry = registry.getEntry(profileId);
      if (entry?.providerInstanceId) {
        return resolveAgyAccountsProvider(pluginManager, {
          explicitInstanceId: entry.providerInstanceId,
        });
      }
      const activeProviders = listActiveAgyAccountsProviders(pluginManager);
      for (const prov of activeProviders) {
        const info = await prov.service.getProviderInfo();
        if (info.ok && info.value.managedHarnessIds.includes(profileId)) {
          return prov;
        }
      }
      return resolveAgyAccountsProvider(pluginManager, { allowSingleCandidate: true });
    };

    const toLegacyAuthState = (state: {
      instanceId: string;
      phase: string;
      flowId?: string | null;
      authUrl?: string | null;
      message?: string | null;
      error?: string | null;
    }) => ({
      instanceId: state.instanceId,
      phase: state.phase,
      flowId: state.flowId ?? null,
      authorizationUrl: state.authUrl ?? null,
      expiresAt: null,
      message: state.message ?? state.error ?? null,
    });

    // ── Harnesses ────────────────────────────────────────────────────────

    const resolveHarnessPluginSettings = (harness: { providerInstanceId?: string; id: string }): Readonly<Record<string, unknown>> | undefined => {
      const pid = harness.providerInstanceId;
      if (!pid) return undefined;
      return config.pluginConfig?.[pid];
    };

    const enrichWithNativeContext = (list: Awaited<ReturnType<typeof registry.probeAll>>) =>
      list.map((h) => {
        const nativeSpecs = getNativeContextSpecsForHarness({
          driverId: h.driverId ?? h.kind,
          pluginSettings: resolveHarnessPluginSettings(h),
          activeModelId: h.defaultModelId ?? h.models[0]?.id ?? null,
        });
        if (
          !nativeSpecs.nativeGlobalContextWindow &&
          !nativeSpecs.nativeGlobalMaxOutputTokens &&
          nativeSpecs.perModelNativeSpecs.size === 0
        ) {
          return h;
        }
        return {
          ...h,
          models: enrichHarnessModelsWithContext(h.models, {
            driverId: h.driverId ?? h.kind,
            ...nativeSpecs,
          }),
        };
      });

    app.get('/api/v1/harnesses', async (request) => {
      const query = request.query as { refresh?: string; workspaceId?: string; sessionId?: string };
      const harnesses = enrichWithNativeContext(
        await registry.probeAll(query.refresh === '1' || query.refresh === 'true'),
      );
      if (query.workspaceId || query.sessionId) {
        const selectedByCategory: Record<string, string | null> = {};
        for (const category of new Set([
          ...registry.listDrivers(),
          'codex',
          'claude',
          'acp',
          'agy',
          'deepseekharness',
          'zcode',
          'kimicode',
          'codebuddy',
          'gemini',
          'opencode',
          'qwen',
          'copilot',
          'goose',
          'kiro',
        ])) {
          const res = pluginManager.resolveServiceSelection(`harness.driver.${category}.v1`, {
            workspaceId: query.workspaceId,
            sessionId: query.sessionId,
            allowSingleCandidate: true,
          });
          selectedByCategory[category] = res.status === 'ready' ? (res.instanceId ?? null) : null;
        }
        return { harnesses, selectedByCategory };
      }
      return { harnesses };
    });

    app.get('/api/v1/harnesses/:id/native-config', async (request, reply) => {
      const { id } = request.params as { id: string };
      const probed = await registry.probeInstance(id, false);
      if (!probed) {
        return reply.code(404).send({ error: `未找到引擎: ${id}` });
      }
      const inspection = inspectHarnessNativeConfig({
        harness: probed,
        dataDir: paths.dataDir,
        pluginSettings: resolveHarnessPluginSettings(probed),
      });
      return { inspection };
    });

    app.put('/api/v1/harnesses/:id/native-config', async (request, reply) => {
      const { id } = request.params as { id: string };
      const parsed = UpdateHarnessNativeConfigRequestSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({ error: parsed.error.issues[0]?.message ?? '无效的底层配置参数' });
      }
      const probed = await registry.probeInstance(id, false);
      if (!probed) {
        return reply.code(404).send({ error: `未找到引擎: ${id}` });
      }
      try {
        const pluginSettings = resolveHarnessPluginSettings(probed);
        const result = applyHarnessNativeConfigUpdate({
          harness: probed,
          dataDir: paths.dataDir,
          pluginSettings,
          values: parsed.data.values,
          summary: parsed.data.summary,
        });
        registry.invalidateProbeCache(id);
        const refreshed = (await registry.probeInstance(id, false)) ?? probed;
        const inspection = inspectHarnessNativeConfig({
          harness: refreshed,
          dataDir: paths.dataDir,
          pluginSettings,
        });
        return { inspection, appliedKeys: result.appliedKeys, backupId: result.backupId };
      } catch (err) {
        return reply.code(400).send({ error: err instanceof Error ? err.message : String(err) });
      }
    });

    app.post('/api/v1/harnesses/:id/native-config/rollback', async (request, reply) => {
      const { id } = request.params as { id: string };
      const parsed = RollbackHarnessNativeConfigRequestSchema.safeParse(request.body ?? {});
      if (!parsed.success) {
        return reply.code(400).send({ error: parsed.error.issues[0]?.message ?? '无效的回退参数' });
      }
      const probed = await registry.probeInstance(id, false);
      if (!probed) {
        return reply.code(404).send({ error: `未找到引擎: ${id}` });
      }
      try {
        const pluginSettings = resolveHarnessPluginSettings(probed);
        const result = rollbackHarnessNativeConfig({
          harness: probed,
          dataDir: paths.dataDir,
          pluginSettings,
          backupId: parsed.data.backupId,
        });
        registry.invalidateProbeCache(id);
        const refreshed = (await registry.probeInstance(id, false)) ?? probed;
        const inspection = inspectHarnessNativeConfig({
          harness: refreshed,
          dataDir: paths.dataDir,
          pluginSettings,
        });
        return { inspection, restoredBackupId: result.restoredBackupId };
      } catch (err) {
        return reply.code(400).send({ error: err instanceof Error ? err.message : String(err) });
      }
    });

    app.post('/api/v1/harnesses/custom', async (request, reply) => {
      const acpResolution = pluginManager.resolveServiceSelection(HARNESS_DRIVER_ACP_CONTRACT, {
        allowSingleCandidate: true,
      });
      const acpFacade = pluginManager.host.get<AcpPluginFacade>('harness.acp');
      if (acpResolution.status === 'disabled' || !acpFacade) {
        return reply.code(409).send({ error: '自定义 ACP 引擎插件已停用', code: 'E_PLUGIN_DISABLED' });
      }
      const parsed = CustomAcpHarnessConfigSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({ error: parsed.error.issues[0]?.message ?? 'Invalid harness config' });
      }
      const existingIdx = config.customAcpHarnesses.findIndex((h) => h.id === parsed.data.id);
      if (registry.isReserved(parsed.data.id) || (existingIdx < 0 && registry.get(parsed.data.id))) {
        return reply.code(409).send({ error: 'Harness ID 已被内置或插件引擎使用' });
      }
      if (existingIdx >= 0) {
        config.customAcpHarnesses[existingIdx] = parsed.data;
      } else {
        config.customAcpHarnesses.push(parsed.data);
      }
      saveConfig(paths.configPath, config);
      if (typeof acpFacade.registerCustomHarness === 'function') {
        acpFacade.registerCustomHarness(parsed.data);
      } else {
        registry.registerCustomAcp(parsed.data);
      }
      const harnesses = await registry.probeAll(true);
      return { harnesses };
    });

    app.delete('/api/v1/harnesses/custom/:id', async (request, reply) => {
      const acpFacade = pluginManager.host.get<AcpPluginFacade>('harness.acp');
      if (!acpFacade) {
        return reply.code(409).send({ error: '自定义 ACP 引擎插件已停用', code: 'E_PLUGIN_DISABLED' });
      }
      const { id } = request.params as { id: string };
      const before = config.customAcpHarnesses.length;
      config.customAcpHarnesses = config.customAcpHarnesses.filter((h) => h.id !== id);
      if (config.customAcpHarnesses.length === before) {
        return reply.code(404).send({ error: 'Custom harness not found' });
      }
      saveConfig(paths.configPath, config);
      if (typeof acpFacade.unregisterCustomHarness === 'function') {
        acpFacade.unregisterCustomHarness(id);
      } else if (!registry.isReserved(id) && registry.get(id)?.isCustom) {
        registry.unregister(id);
      }
      const harnesses = await registry.probeAll(false);
      return { harnesses };
    });

    // ── AGY Accounts & Auth Compat Routes ────────────────────────────────

    app.get('/api/v1/harnesses/agy/instances', async (request, reply) => {
      const q = request.query as { providerInstanceId?: string; workspaceId?: string };
      try {
        if (q.providerInstanceId || q.workspaceId) {
          const provider = resolveAgyAccountsProvider(pluginManager, {
            explicitInstanceId: q.providerInstanceId,
            workspaceId: q.workspaceId,
            allowSingleCandidate: true,
          });
          const res = await provider.service.listInstances();
          if (!res.ok) return mapAgyPeerError(reply, res.error);
          return {
            instances: res.value.instances.map((item) => ({
              identity: item.identity,
              profile: item.profile,
              authState: toLegacyAuthState(item.authState),
            })),
          };
        }
        const providers = listActiveAgyAccountsProviders(pluginManager);
        if (providers.length === 0) {
          resolveAgyAccountsProvider(pluginManager, { allowSingleCandidate: true });
        }
        const instances: Array<Record<string, unknown>> = [];
        for (const provider of providers) {
          const res = await provider.service.listInstances();
          if (!res.ok) continue;
          for (const item of res.value.instances) {
            instances.push({
              identity: item.identity,
              profile: item.profile,
              authState: toLegacyAuthState(item.authState),
            });
          }
        }
        return { instances };
      } catch (err) {
        return sendPluginError(reply, err, 409);
      }
    });

    app.post('/api/v1/harnesses/agy/instances', async (request, reply) => {
      if (!isLoopbackAddress(request.socket.remoteAddress)) {
        return reply.code(403).send({ error: 'AGY profiles can only be modified locally from Desktop' });
      }
      const q = request.query as { providerInstanceId?: string; workspaceId?: string };
      try {
        const provider = resolveAgyAccountsProvider(pluginManager, {
          explicitInstanceId: q.providerInstanceId,
          workspaceId: q.workspaceId,
          allowSingleCandidate: true,
        });
        const res = await provider.service.upsertInstance({
          profile: (request.body ?? {}) as Record<string, unknown>,
        });
        if (!res.ok) return mapAgyPeerError(reply, res.error);
        const harnesses = await registry.probeAll(true);
        return {
          identity: res.value.identity,
          profile: res.value.profile,
          authState: toLegacyAuthState(res.value.authState),
          harnesses,
        };
      } catch (err) {
        return sendPluginError(reply, err, 409);
      }
    });

    app.delete('/api/v1/harnesses/agy/instances/:id', async (request, reply) => {
      if (!isLoopbackAddress(request.socket.remoteAddress)) {
        return reply.code(403).send({ error: 'AGY profiles can only be deleted locally from Desktop' });
      }
      const { id } = request.params as { id: string };
      const q = request.query as { purgeData?: string; providerInstanceId?: string };
      try {
        const provider = await resolveAccountsProviderForProfile(id, q.providerInstanceId);
        const res = await provider.service.deleteInstance({
          profileInstanceId: id,
          purgeData: q.purgeData === '1' || q.purgeData === 'true',
        });
        if (!res.ok) return mapAgyPeerError(reply, res.error);
        const harnesses = await registry.probeAll(false);
        return { deleted: res.value.deleted, instanceId: res.value.instanceId, harnesses };
      } catch (err) {
        return sendPluginError(reply, err, 409);
      }
    });

    app.get('/api/v1/harnesses/agy/instances/:id/auth/state', async (request, reply) => {
      const { id } = request.params as { id: string };
      const q = request.query as { providerInstanceId?: string };
      try {
        const provider = await resolveAccountsProviderForProfile(id, q.providerInstanceId);
        const res = await provider.service.getAuthState({ profileInstanceId: id });
        if (!res.ok) return mapAgyPeerError(reply, res.error);
        return { state: toLegacyAuthState(res.value.state) };
      } catch (err) {
        return sendPluginError(reply, err, 409);
      }
    });

    app.post('/api/v1/harnesses/agy/instances/:id/auth/start', async (request, reply) => {
      if (!isLoopbackAddress(request.socket.remoteAddress)) {
        return reply.code(403).send({ error: 'AGY login can only be started locally from Desktop' });
      }
      const { id } = request.params as { id: string };
      const q = request.query as { providerInstanceId?: string };
      try {
        const provider = await resolveAccountsProviderForProfile(id, q.providerInstanceId);
        const res = await provider.service.startLogin({ profileInstanceId: id });
        if (!res.ok) return mapAgyPeerError(reply, res.error);
        return { state: toLegacyAuthState(res.value.state) };
      } catch (err) {
        return sendPluginError(reply, err, 409);
      }
    });

    app.post('/api/v1/harnesses/agy/instances/:id/auth/respond', async (request, reply) => {
      if (!isLoopbackAddress(request.socket.remoteAddress)) {
        return reply.code(403).send({ error: 'AGY login code can only be submitted locally from Desktop' });
      }
      const { id } = request.params as { id: string };
      const q = request.query as { providerInstanceId?: string };
      const parsed = AgyAuthRespondRequestSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({ error: parsed.error.issues[0]?.message ?? 'Invalid login response payload' });
      }
      try {
        const provider = await resolveAccountsProviderForProfile(id, q.providerInstanceId);
        const res = await provider.service.respondLogin({
          profileInstanceId: id,
          flowId: parsed.data.flowId,
          codeOrUrl: parsed.data.codeOrUrl,
        });
        if (!res.ok) return mapAgyPeerError(reply, res.error);
        const harnesses = await registry.probeAll(true);
        return { state: toLegacyAuthState(res.value.state), harnesses };
      } catch (err) {
        return sendPluginError(reply, err, 409);
      }
    });

    app.post('/api/v1/harnesses/agy/instances/:id/auth/cancel', async (request, reply) => {
      if (!isLoopbackAddress(request.socket.remoteAddress)) {
        return reply.code(403).send({ error: 'AGY login cancellation is local only' });
      }
      const { id } = request.params as { id: string };
      const q = request.query as { providerInstanceId?: string };
      const parsed = AgyAuthCancelRequestSchema.safeParse(request.body ?? {});
      if (!parsed.success) {
        return reply.code(400).send({ error: 'Invalid cancel payload' });
      }
      try {
        const provider = await resolveAccountsProviderForProfile(id, q.providerInstanceId);
        const res = await provider.service.cancelLogin({
          profileInstanceId: id,
          flowId: parsed.data.flowId,
        });
        if (!res.ok) return mapAgyPeerError(reply, res.error);
        return { state: toLegacyAuthState(res.value.state) };
      } catch (err) {
        return sendPluginError(reply, err, 409);
      }
    });

    app.post('/api/v1/harnesses/agy/instances/:id/auth/logout', async (request, reply) => {
      if (!isLoopbackAddress(request.socket.remoteAddress)) {
        return reply.code(403).send({ error: 'AGY logout can only be triggered locally from Desktop' });
      }
      const { id } = request.params as { id: string };
      const q = request.query as { providerInstanceId?: string };
      const parsed = AgyAuthLogoutRequestSchema.safeParse(request.body ?? {});
      if (!parsed.success) {
        return reply.code(400).send({ error: 'Invalid logout payload' });
      }
      try {
        const provider = await resolveAccountsProviderForProfile(id, q.providerInstanceId);
        const res = await provider.service.logout({
          profileInstanceId: id,
          confirmSharedKeyring: parsed.data.confirmSharedKeyring,
        });
        if (!res.ok) return mapAgyPeerError(reply, res.error);
        const harnesses = await registry.probeAll(true);
        return { state: toLegacyAuthState(res.value.state), harnesses };
      } catch (err) {
        return sendPluginError(reply, err, 409);
      }
    });

    // ── Modularized Compat Route Groups ──────────────────────────────────

    registerHistoryImportCompatRoutes(app, {
      pluginManager,
      adapter: historyImportProxy,
    });
    registerSessionSearchCompatRoutes(app, {
      pluginManager,
      sessionManager: sessionManagerProxy,
      allowLegacyFallback: false,
    });
    registerHarnessIntegrationCompat(app, pluginManager, registry);
    registerSessionAssistanceCompatRoutes(app, pluginManager);
    registerFilesAttachmentsRulesCompatRoutes(app, {
      pluginManager,
      sessionManager: sessionManagerProxy,
      attachmentsRoot: paths.attachmentsDir,
    });
    registerTerminalCompatRoutes(app, {
      pluginManager,
      sessionManager: sessionManagerProxy,
      terminalSessionOwners,
    });
    registerGitWorktreesCompatRoutes(app, { kernelKv: kernelDb, pluginManager, sessionManager: sessionManagerProxy });
    registerCheckpointsCompatRoutes(app, { registry, pluginManager, sessionManager: sessionManagerProxy });
    registerAgyNativeRoutes(app, {
      sessionManager: sessionManagerProxy,
      harnessRegistry: registry,
      pluginManager,
      store: kernelDb,
    });

    app.post('/api/v1/plugins/actions/:sessionId', async (request, reply) => {
      const { sessionId } = request.params as { sessionId: string };
      const parsed = RunPluginActionRequestSchema.safeParse(request.body);
      if (!parsed.success) return reply.code(400).send({ error: '插件动作参数无效' });
      try {
        return await requireSessionManager().runPluginAction(sessionId, parsed.data);
      } catch (error) {
        return reply.code(400).send({ error: error instanceof Error ? error.message : String(error) });
      }
    });

    // ── Workspaces ───────────────────────────────────────────────────────

    app.get('/api/v1/workspaces', async (_request, reply) => {
      try {
        return { workspaces: await requireSessionManager().listWorkspacesAsync() };
      } catch (err) {
        return sendPluginError(reply, err, 500);
      }
    });

    app.post('/api/v1/workspaces', async (request, reply) => {
      const parsed = CreateWorkspaceRequestSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({ error: parsed.error.issues[0]?.message ?? 'Invalid workspace' });
      }
      try {
        const workspace = await requireSessionManager().addWorkspace(
          parsed.data.rootPath,
          parsed.data.name,
          parsed.data.dataInstanceId,
        );
        return reply.code(201).send({ workspace });
      } catch (err) {
        return sendPluginError(reply, err, 400);
      }
    });

    app.get('/api/v1/workspaces/:id/settings', async (request, reply) => {
      const principal = (request as unknown as { principal?: { kind: string } }).principal;
      if (principal?.kind !== 'local' || !isLoopbackAddress(request.socket.remoteAddress)) {
        return reply.code(403).send({code:'E_PERMISSION_DENIED',error:'项目设置仅在本机可用。'});
      }
      const {id} = request.params as {id:string};
      try {
        const settings = await requireSessionManager().getWorkspaceSettings(id);
        if (!settings) return reply.code(404).send({error:'项目不存在。'});
        return settings;
      } catch (error) { return sendPluginError(reply,error); }
    });

    app.patch('/api/v1/workspaces/:id/settings', async (request, reply) => {
      const principal = (request as unknown as { principal?: { kind: string } }).principal;
      if (principal?.kind !== 'local' || !isLoopbackAddress(request.socket.remoteAddress)) {
        return reply.code(403).send({code:'E_PERMISSION_DENIED',error:'项目设置仅在本机可用。'});
      }
      const {id} = request.params as {id:string};
      const parsed = UpdateWorkspaceSettingsRequestSchema.safeParse(request.body);
      if (!parsed.success) return reply.code(400).send({error:parsed.error.issues[0]?.message??'项目设置无效。'});
      try {
        const workspace = await requireSessionManager().updateWorkspaceSettings(id,parsed.data);
        if (!workspace) return reply.code(404).send({error:'项目不存在。'});
        return {workspace};
      } catch (error) { return sendPluginError(reply,error); }
    });

    app.delete('/api/v1/workspaces/:id', async (request, reply) => {
      const { id } = request.params as { id: string };
      try {
        const deleted = await requireSessionManager().deleteWorkspace(id);
        if (!deleted) return reply.code(404).send({ error: 'Workspace not found' });
        return { deleted: true };
      } catch (err) {
        return sendPluginError(reply, err, 400);
      }
    });

    // ── Sessions ─────────────────────────────────────────────────────────

    app.get('/api/v1/sessions', async (request, reply) => {
      const q = request.query as { workspaceId?: string; harnessId?: string; includeArchived?: string };
      try {
        const sessions = await requireSessionManager().listSessionsAsync({
          workspaceId: q.workspaceId,
          harnessId: q.harnessId,
          includeArchived: q.includeArchived === '1' || q.includeArchived === 'true',
        });
        return { sessions };
      } catch (err) {
        return sendPluginError(reply, err, 500);
      }
    });

    app.post('/api/v1/sessions', async (request, reply) => {
      const parsed = CreateSessionRequestSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({ error: parsed.error.issues[0]?.message ?? 'Invalid session payload' });
      }
      try {
        const session = await requireSessionManager().createSession(parsed.data);
        return reply.code(201).send({ session });
      } catch (err) {
        return sendPluginError(reply, err, 400);
      }
    });

    app.get('/api/v1/sessions/:id', async (request, reply) => {
      const { id } = request.params as { id: string };
      let session;
      try {
        session = await requireSessionManager().getSessionAsync(id);
      } catch (err) {
        return sendPluginError(reply, err, 400);
      }
      if (!session) return reply.code(404).send({ error: 'Session not found' });
      const pendingApprovals = requireSessionManager().listPendingApprovals(id);
      const taskState = await readSessionLedger(pluginManager, id);
      return { session, pendingApprovals, taskState };
    });

    app.patch('/api/v1/sessions/:id', async (request, reply) => {
      const { id } = request.params as { id: string };
      const parsed = UpdateSessionRequestSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({ error: parsed.error.issues[0]?.message ?? 'Invalid update' });
      }
      try {
        const session = await requireSessionManager().updateSession(id, parsed.data);
        return { session };
      } catch (err) {
        return sendPluginError(reply, err, 404);
      }
    });

    app.delete('/api/v1/sessions/:id', async (request, reply) => {
      const { id } = request.params as { id: string };
      try {
        const deleted = await requireSessionManager().deleteSession(id);
        if (!deleted) return reply.code(404).send({ error: 'Session not found' });
        return { deleted: true };
      } catch (err) {
        return sendPluginError(reply, err, 400);
      }
    });

    app.post('/api/v1/sessions/:id/turn-projection', async (request, reply) => {
      const session = await requireSessionManager().getSessionAsync((request.params as { id: string }).id);
      if (!session) return reply.code(404).send({ error: '会话不存在' });
      const body = request.body as { panel: unknown; projection: unknown; query: unknown };
      try {
        const panel = PluginDataPanelSchema.parse(body.panel);
        const projection = PluginProjectionSchema.parse(body.projection);
        const query = PluginPanelQuerySchema.parse(body.query ?? {});
        return await readPluginPanel(dataClient, session, panel, projection, query);
      } catch (error) {
        return reply.code(400).send({ error: String(error) });
      }
    });

    app.get('/api/v1/sessions/:id/events', async (request, reply) => {
      const { id } = request.params as { id: string };
      let session;
      try {
        session = await requireSessionManager().getSessionAsync(id);
      } catch (err) {
        return sendPluginError(reply, err, 400);
      }
      if (!session) return reply.code(404).send({ error: 'Session not found' });
      const q = request.query as { afterSeq?: string; beforeSeq?: string; tail?: string; limit?: string };
      const parsedSeq = Number(q.afterSeq ?? 0);
      if (!Number.isSafeInteger(parsedSeq) || parsedSeq < 0) return reply.code(400).send({ error: 'Invalid event cursor' });
      const tail = q.tail === '1' || q.tail === 'true';
      let beforeSeq: number | undefined;
      if (q.beforeSeq !== undefined && q.beforeSeq !== '') {
        const parsedBefore = Number(q.beforeSeq);
        if (!Number.isSafeInteger(parsedBefore) || parsedBefore <= 0) return reply.code(400).send({ error: 'Invalid beforeSeq cursor' });
        beforeSeq = parsedBefore;
      }
      let limit: number | undefined;
      if (q.limit !== undefined && q.limit !== '') {
        const parsedLimit = Number(q.limit);
        if (!Number.isSafeInteger(parsedLimit) || parsedLimit < 1 || parsedLimit > 4000) return reply.code(400).send({ error: 'Invalid event limit' });
        limit = parsedLimit;
      }
      try {
        const page = await requireSessionManager().getSessionEventsPageAsync(id, parsedSeq, {
          ...(beforeSeq !== undefined ? { beforeSeq } : {}),
          ...(tail ? { tail: true } : {}),
          ...(limit !== undefined ? { limit } : {}),
        });
        return {
          events: page.events,
          lastSeq: page.lastSeq,
          hasMore: page.hasMore,
          earliestSeq: page.earliestSeq,
          hasEarlier: page.hasEarlier,
          ...(page.stream ? { stream: page.stream } : {}),
        };
      } catch (err) {
        return sendPluginError(reply, err, 400);
      }
    });

    app.get('/api/v1/sessions/:id/plugin-panels/:pluginId/:panelId', async (request, reply) => {
      const { id, pluginId, panelId } = request.params as { id: string; pluginId: string; panelId: string };
      const session = await requireSessionManager().getSessionAsync(id);
      const contribution = pluginManager.getDataPanel(pluginId, panelId);
      if (!session || !contribution) return reply.code(404).send({ error: '会话或插件面板不存在' });
      const query = PluginPanelQuerySchema.safeParse(request.query);
      if (!query.success) return reply.code(400).send({ error: '面板筛选条件无效' });
      return await readPluginPanel(dataClient, session, contribution.panel, contribution.projection, query.data);
    });

    app.get('/api/v1/sessions/:id/commands', async (request, reply) => {
      const { id } = request.params as { id: string };
      const sm = requireSessionManager();
      const session = await sm.getSessionAsync(id);
      if (!session) return reply.code(404).send({ error: 'Session not found' });
      const pluginCommands =
        pluginManager.isolated?.listCommands().map(({ pluginId, pluginName, command, description, argumentHint }) => ({
          pluginId,
          pluginName,
          command,
          description,
          argumentHint,
        })) ?? [];
      return {
        commands: await sm.getHarnessCommandsAsync(session),
        pluginActions: await sm.listPluginActionsAsync(session),
        pluginCommands,
        modelTools: sm.getModelPluginTools(session),
      };
    });

    app.post('/api/v1/sessions/:id/commands', async (request, reply) => {
      if (!isLoopbackAddress(request.socket.remoteAddress)) {
        return reply.code(403).send({ error: 'Native CLI commands are local only' });
      }
      const { id } = request.params as { id: string };
      const parsed = RunHarnessCommandRequestSchema.safeParse(request.body);
      if (!parsed.success) return reply.code(400).send({ error: 'Invalid CLI command input' });
      try {
        return await requireSessionManager().runHarnessCommand(
          id,
          parsed.data,
          mintAgyDispatchProvenance('human_direct', 'desktop', 'POST /api/v1/sessions/:id/commands'),
        );
      } catch (err) {
        return reply.code(400).send({ error: err instanceof Error ? err.message : String(err) });
      }
    });

    app.post('/api/v1/sessions/:id/turns', async (request, reply) => {
      const { id } = request.params as { id: string };
      const parsed = SendTurnRequestSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({ error: parsed.error.issues[0]?.message ?? 'Invalid turn input' });
      }
      try {
        const principal = (request as unknown as { principal?: { kind: 'local' | 'device' } }).principal;
        const actor = principal?.kind === 'device' ? 'mobile' : 'desktop';
        const result = await requireSessionManager().sendTurn(id, parsed.data.text, parsed.data.attachments, {
          expectedTurnId: parsed.data.expectedTurnId,
          requestId: parsed.data.requestId,
          harnessId: parsed.data.harnessId,
          model: parsed.data.model,
          turnOptions: parsed.data.turnOptions,
          omitHandoff: parsed.data.omitHandoff,
          literalText: parsed.data.literalText,
          mode: parsed.data.mode,
          terminalContexts: parsed.data.terminalContexts,
          dispatchProvenance: mintAgyDispatchProvenance('human_direct', actor, 'POST /api/v1/sessions/:id/turns'),
        });
        return reply.code(202).send(result);
      } catch (err) {
        return sendPluginError(reply, err, 400);
      }
    });

    app.post('/api/v1/sessions/:id/turn-suggestion', async (request, reply) => {
      if (!isLoopbackAddress(request.socket.remoteAddress)) {
        return reply.code(403).send({ error: '插件建议仅在本机预览' });
      }
      const { id } = request.params as { id: string };
      const parsed = SendTurnRequestSchema.safeParse(request.body);
      if (!parsed.success) return reply.code(400).send({ error: '消息草稿无效' });
      try {
        return {
          suggestion: await requireSessionManager().previewTurnSuggestionAsync(id, parsed.data.text, parsed.data.attachments),
        };
      } catch (err) {
        return sendPluginError(reply, err, 400);
      }
    });

    app.post('/api/v1/sessions/:id/switch-harness', async (request, reply) => {
      const { id } = request.params as { id: string };
      const parsed = SwitchHarnessRequestSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({ error: parsed.error.issues[0]?.message ?? 'Invalid switch payload' });
      }
      try {
        return await requireSessionManager().switchHarness(id, parsed.data);
      } catch (err) {
        return sendPluginError(reply, err, 400);
      }
    });

    app.get('/api/v1/sessions/:id/context-preview', async (request, reply) => {
      const { id } = request.params as { id: string };
      const q = request.query as { targetHarnessId?: string; syncMode?: ContextSyncMode };
      try {
        const preview = await requireSessionManager().getContextPreview(id, q.targetHarnessId, q.syncMode);
        return { preview };
      } catch (err) {
        return sendPluginError(reply, err, 404);
      }
    });

    app.post('/api/v1/sessions/:id/failover', async (request, reply) => {
      const { id } = request.params as { id: string };
      const parsed = FailoverRequestSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({ error: parsed.error.issues[0]?.message ?? 'Invalid failover payload' });
      }
      try {
        const principal = (request as unknown as { principal?: { kind: 'local' | 'device' } }).principal;
        const provenance =
          principal?.kind === 'local' && isLoopbackAddress(request.socket.remoteAddress)
            ? mintAgyDispatchProvenance('manual_user_switch', 'desktop', 'POST /api/v1/sessions/:id/failover')
            : undefined;
        return await requireSessionManager().failoverSession(id, parsed.data, provenance);
      } catch (err) {
        return reply.code(400).send({ error: err instanceof Error ? err.message : String(err) });
      }
    });

    app.post('/api/v1/sessions/:id/interrupt', async (request, reply) => {
      const { id } = request.params as { id: string };
      let session;
      try {
        session = await requireSessionManager().getSessionAsync(id);
      } catch (err) {
        return sendPluginError(reply, err, 400);
      }
      if (!session) return reply.code(404).send({ error: 'Session not found' });
      try {
        await requireSessionManager().interruptSession(id);
        return { interrupted: true };
      } catch (err) {
        return sendPluginError(reply, err, 400);
      }
    });

    app.post('/api/v1/sessions/:id/browser/open', async (request, reply) => {
      const { id } = request.params as { id: string };
      const session = await requireSessionManager().getSessionAsync(id);
      if (!session) return reply.code(404).send({ error: 'Session not found' });
      const { url, instanceId: explicitInstanceId } = (request.body ?? {}) as { url?: unknown; instanceId?: unknown };
      if (typeof url !== 'string' || !url.trim()) {
        return reply.code(400).send({ error: '请提供要打开的网址' });
      }
      const availableBrowsers = pluginManager.listServiceProviders('browser.v1');
      const resolved = pluginManager.resolveCapabilityBinding('browser.v1', {
        sessionId: session.id,
        workspaceId: session.workspaceId,
      });
      const targetId =
        typeof explicitInstanceId === 'string' && explicitInstanceId.trim()
          ? explicitInstanceId.trim()
          : resolved.instanceId;
      if (!targetId) {
        return {
          ok: false,
          dependencyStatus: 'unavailable',
          instanceId: null,
          boundSource: resolved.source,
          dependencyMessage: '当前没有可用的浏览器插件实例',
          availableBrowsers,
        };
      }
      const service = pluginManager.host.getServiceByInstance<Record<string, (...args: unknown[]) => Promise<unknown>>>(
        targetId,
        'browser.v1',
      );
      if (!service || typeof service.open !== 'function' || !pluginManager.isInstanceEnabled(targetId)) {
        return {
          ok: false,
          dependencyStatus: 'unavailable',
          instanceId: targetId,
          boundSource: resolved.source,
          dependencyMessage: `浏览器实例 ${targetId} 当前已停用或未就绪`,
          availableBrowsers,
        };
      }
      try {
        const result = await service.open(url.trim(), session.id);
        const slots = pluginManager.isolated?.listSlots(targetId) ?? [];
        const pageSlot = slots.find((s) => s.slot === 'workspace.pages');
        return {
          ok: true,
          dependencyStatus: 'ready',
          instanceId: targetId,
          boundSource: resolved.source,
          pageKey: pageSlot ? `${targetId}:${pageSlot.id}` : null,
          result,
          availableBrowsers,
        };
      } catch (error) {
        return {
          ok: false,
          dependencyStatus: 'failed',
          instanceId: targetId,
          boundSource: resolved.source,
          dependencyMessage: error instanceof Error ? error.message : String(error),
          availableBrowsers,
        };
      }
    });

    app.post('/api/v1/sessions/:id/handoff', async (request, reply) => {
      const { id } = request.params as { id: string };
      const body = request.body as { targetHarnessId?: string; targetModel?: string | null };
      if (!body?.targetHarnessId) return reply.code(400).send({ error: 'targetHarnessId is required' });
      try {
        const res = await requireSessionManager().handoffSession(id, body.targetHarnessId, body.targetModel);
        return reply.code(201).send(res);
      } catch (err) {
        return sendPluginError(reply, err, 400);
      }
    });

    app.get('/api/v1/sessions/:id/export', async (request, reply) => {
      const { id } = request.params as { id: string };
      const q = request.query as { format?: string; redact?: string };
      const format = q.format === 'json_bundle' ? 'json_bundle' : 'markdown';
      const redact = q.redact === '1' || q.redact === 'true';
      try {
        return await requireSessionManager().exportSession(id, format, { redact });
      } catch (err) {
        return sendPluginError(reply, err, 404);
      }
    });

    app.post('/api/v1/sessions/:id/fork', async (request, reply) => {
      const { id } = request.params as { id: string };
      const parsed = ForkSessionRequestSchema.safeParse(request.body ?? {});
      if (!parsed.success) {
        return reply.code(400).send({ error: parsed.error.issues[0]?.message ?? 'Invalid fork payload' });
      }
      try {
        const result = await requireSessionManager().forkSession(id, parsed.data);
        return reply.code(201).send(result);
      } catch (err) {
        return sendPluginError(reply, err, 400);
      }
    });

    app.post('/api/v1/sessions/:id/fork/summary', async (request, reply) => {
      const { id } = request.params as { id: string };
      const parsed = SummaryForkSessionRequestSchema.safeParse(request.body ?? {});
      if (!parsed.success) return reply.code(400).send({ error: '请输入 1–12000 个字符的明确摘要，不支持附带历史或工作树参数。' });
      try {
        const result = await requireSessionManager().forkSessionFromSummary(id, parsed.data);
        return reply.code(201).send(result);
      } catch (err) {
        return sendPluginError(reply, err, 400);
      }
    });

    app.post('/api/v1/sessions/:id/merge-back', async (request, reply) => {
      const { id } = request.params as { id: string };
      const parsed = MergeBackRequestSchema.safeParse(request.body ?? {});
      if (!parsed.success) {
        return reply.code(400).send({ error: parsed.error.issues[0]?.message ?? 'Invalid merge-back payload' });
      }
      try {
        return await requireSessionManager().mergeBackSession(id, parsed.data);
      } catch (err) {
        return sendPluginError(reply, err, 400);
      }
    });

    // ── Multi-Harness Parallel Orchestrator ──────────────────────────────

    app.get('/api/v1/sessions/:id/subagents', async (request, reply) => {
      const { id } = request.params as { id: string };
      if (!(await requireSessionManager().getSessionAsync(id))) return reply.code(404).send({ error: 'Session not found' });
      try {
        return requireSessionManager().getOrchestratorService(id).getBoard(id);
      } catch (err) {
        return sendPluginError(reply, err, 400);
      }
    });

    app.post('/api/v1/sessions/:id/subagents', async (request, reply) => {
      const { id } = request.params as { id: string };
      const parsed = DelegateSubagentRequestSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({ error: parsed.error.issues[0]?.message ?? 'Invalid delegation payload' });
      }
      try {
        const subagent = await requireSessionManager().getOrchestratorService(id).delegateTask(id, parsed.data);
        return reply.code(201).send({ subagent });
      } catch (err) {
        const code = getErrorCode(err) ?? 'E_DELEGATE_FAILED';
        const status = code === 'E_PLUGIN_DISABLED' ? 409 : code === 'E_SESSION_NOT_FOUND' ? 404 : 400;
        return reply.code(status).send({ error: err instanceof Error ? err.message : String(err), code });
      }
    });

    app.get('/api/v1/sessions/:id/task-log', async (request, reply) => {
      if (getRequestPrincipal(request)?.kind !== 'local' || !isLoopbackAddress(request.socket.remoteAddress)) {
        return reply.code(403).send({ error: '仅限本机桌面查看任务日志' });
      }
      const { id } = request.params as { id: string };
      const { seq, cursor } = request.query as { seq?: string; cursor?: string };
      if (!Number.isSafeInteger(Number(seq)) || Number(seq)<1) return reply.code(400).send({error:'无效任务'});
      reply.header('Cache-Control','no-store');
      const session = await dataClient.getSession(id);
      if (!session || session.importMode === 'mirror') return reply.code(404).send({error:'会话不可用'});
      const { events } = await dataClient.listEvents({sessionId:id,afterSeq:Number(seq)-1,limit:1});
      const ev = events[0];
      if (!ev || ev.seq!==Number(seq) || ev.type!=='tool.call.started' || ev.payload.toolKind!=='shell') return {source:'stream'};
      const input = ev.payload.input as Record<string,unknown> | undefined;
      const command = String(input?.command ?? input?.CommandLine ?? input?.cmd ?? ev.payload.summary ?? '');
      let harnessId = typeof ev.payload.harnessId === 'string' && ev.payload.harnessId.trim()
        ? ev.payload.harnessId.trim()
        : '';
      if (!harnessId && ev.turnId) {
        let beforeSeq = ev.seq;
        for (let pageIndex = 0; pageIndex < 5 && beforeSeq > 1 && !harnessId; pageIndex += 1) {
          const prior = await dataClient.listEvents({ sessionId: id, beforeSeq, tail: true, limit: 200 });
          for (let i = prior.events.length - 1; i >= 0; i -= 1) {
            const p = prior.events[i]!;
            if (p.type === 'turn.started' && p.turnId === ev.turnId && typeof p.payload.harnessId === 'string' && p.payload.harnessId.trim()) {
              harnessId = p.payload.harnessId.trim();
              break;
            }
          }
          const first = prior.events[0]?.seq;
          if (!first || first >= beforeSeq || prior.hasEarlier === false) break;
          beforeSeq = first;
        }
      }
      harnessId = harnessId || session.harnessId;
      const adapter = registry.get(harnessId);
      const ctx = adapter?.kind==='agy' && 'getLaunchContextSync' in adapter && typeof adapter.getLaunchContextSync==='function'
        ? adapter.getLaunchContextSync() : undefined;
      const binding = ctx ? await dataClient.getHarnessBinding(id,harnessId) : null;
      const agy = binding?.nativeSessionId && ctx?.appDataPath
        ? {appDataPath:ctx.appDataPath,nativeSessionId:binding.nativeSessionId} : undefined;
      const result = await readTaskLog({cwd:session.cwd,command,startedAt:ev.createdAt,cursor,agy});
      return result ?? {source:'stream'};
    });

    app.post('/api/v1/sessions/:id/subagents/manual-review', async (request, reply) => {
      if (getRequestPrincipal(request)?.kind !== 'local' || !isLoopbackAddress(request.socket.remoteAddress)) {
        return reply.code(403).send({ error: '手动审查批次仅可从本机桌面发起。' });
      }
      const { id } = request.params as { id: string };
      const parsed = DelegateManualReviewSubagentRequestSchema.safeParse(request.body);
      if (!parsed.success) return reply.code(400).send({ error: '手动审查批次必须指定批次 ID 和独立 Git 工作树。' });
      try {
        const service = requireSessionManager().getOrchestratorService(id);
        if (typeof service.delegateManualReviewTask !== 'function') {
          return reply.code(409).send({ error: '当前并行服务不支持手动继续主会话，没有启动任务。' });
        }
        const subagent = await service.delegateManualReviewTask(id, parsed.data);
        return reply.code(201).send({ subagent });
      } catch (err) {
        const code = getErrorCode(err) ?? 'E_DELEGATE_FAILED';
        const status = code === 'E_PLUGIN_DISABLED' ? 409 : code === 'E_SESSION_NOT_FOUND' ? 404 : 400;
        return reply.code(status).send({ error: err instanceof Error ? err.message : String(err), code });
      }
    });

    app.get('/api/v1/subagents/:subagentId', async (request, reply) => {
      const { subagentId } = request.params as { subagentId: string };
      try {
        return requireSessionManager().getOrchestratorService().getSubagentResult(subagentId);
      } catch (err) {
        const code = getErrorCode(err) ?? 'E_SUBAGENT_NOT_FOUND';
        const status = code === 'E_PLUGIN_DISABLED' ? 409 : code === 'E_SUBAGENT_NOT_FOUND' ? 404 : 400;
        return reply.code(status).send({ error: err instanceof Error ? err.message : String(err), code });
      }
    });

    app.post('/api/v1/subagents/:subagentId/send', async (request, reply) => {
      const { subagentId } = request.params as { subagentId: string };
      const parsed = SendToSubagentRequestSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({ error: parsed.error.issues[0]?.message ?? 'Invalid subagent message' });
      }
      try {
        return await requireSessionManager().getOrchestratorService().sendToSubagent(subagentId, parsed.data.text);
      } catch (err) {
        const code = getErrorCode(err) ?? 'E_SUBAGENT_SEND_FAILED';
        const status = code === 'E_SUBAGENT_NOT_FOUND' ? 404 : code === 'E_PLUGIN_DISABLED' || code === 'E_SUBAGENT_BUSY' ? 409 : 400;
        return reply.code(status).send({ error: err instanceof Error ? err.message : String(err), code });
      }
    });

    app.post('/api/v1/subagents/:subagentId/stop', async (request, reply) => {
      const { subagentId } = request.params as { subagentId: string };
      const body = (request.body ?? {}) as { reason?: string };
      try {
        const subagent = await requireSessionManager().getOrchestratorService().stopSubagent(subagentId, body.reason);
        return { subagent };
      } catch (err) {
        const code = getErrorCode(err) ?? 'E_SUBAGENT_STOP_FAILED';
        const status = code === 'E_PLUGIN_DISABLED' ? 409 : code === 'E_SUBAGENT_NOT_FOUND' ? 404 : 400;
        return reply.code(status).send({ error: err instanceof Error ? err.message : String(err), code });
      }
    });

    app.post('/api/v1/subagents/:subagentId/dry-run-merge', async (request, reply) => {
      const { subagentId } = request.params as { subagentId: string };
      const parsed = DryRunSubagentMergeRequestSchema.safeParse(request.body ?? {});
      if (!parsed.success) {
        return reply.code(400).send({ error: parsed.error.issues[0]?.message ?? 'Invalid dry-run merge request' });
      }
      try {
        return await requireSessionManager().getOrchestratorService().dryRunMergeSubagent(subagentId, parsed.data.baseBranch);
      } catch (err) {
        const code = getErrorCode(err) ?? 'E_MERGE_PRECHECK_FAILED';
        const status = code === 'E_PLUGIN_DISABLED' ? 409 : code === 'E_SUBAGENT_NOT_FOUND' ? 404 : 400;
        return reply.code(status).send({ error: err instanceof Error ? err.message : String(err), code });
      }
    });

    app.post('/api/v1/subagents/:subagentId/merge-back', async (request, reply) => {
      const { subagentId } = request.params as { subagentId: string };
      const parsed = MergeSubagentRequestSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({ error: parsed.error.issues[0]?.message ?? 'Invalid merge-back request' });
      }
      try {
        return await requireSessionManager().getOrchestratorService().mergeBackSubagent(subagentId, parsed.data);
      } catch (err) {
        const code = getErrorCode(err) ?? 'E_MERGE_FAILED';
        const conflictFiles =
          err && typeof err === 'object' && 'conflictFiles' in err
            ? (err as { conflictFiles?: string[] }).conflictFiles
            : undefined;
        const status =
          code === 'E_PLUGIN_DISABLED' || code === 'E_MERGE_CONFLICT' || code === 'E_SUBAGENT_ACTIVE'
            ? 409
            : code === 'E_SUBAGENT_NOT_FOUND'
              ? 404
              : 400;
        return reply.code(status).send({
          error: err instanceof Error ? err.message : String(err),
          code,
          ...(conflictFiles ? { conflictFiles } : {}),
        });
      }
    });

    app.delete('/api/v1/subagents/:subagentId/worktree', async (request, reply) => {
      const { subagentId } = request.params as { subagentId: string };
      const q = request.query as { force?: string; deleteBranch?: string };
      const body = (request.body && typeof request.body === 'object' ? request.body : {}) as {
        force?: boolean;
        deleteBranch?: boolean;
      };
      try {
        return await requireSessionManager().getOrchestratorService().cleanupSubagentWorktree(subagentId, {
          force: body.force ?? (q.force === '1' || q.force === 'true'),
          deleteBranch: body.deleteBranch ?? (q.deleteBranch === '1' || q.deleteBranch === 'true'),
        });
      } catch (err) {
        const code = getErrorCode(err) ?? 'E_WORKTREE_REMOVE_FAILED';
        const status =
          code === 'E_PLUGIN_DISABLED' || code === 'E_WORKTREE_BUSY' || code === 'E_SUBAGENT_ACTIVE'
            ? 409
            : code === 'E_SUBAGENT_NOT_FOUND'
              ? 404
              : 400;
        return reply.code(status).send({ error: err instanceof Error ? err.message : String(err), code });
      }
    });

    app.delete('/api/v1/subagents/:subagentId', async (request, reply) => {
      const { subagentId } = request.params as { subagentId: string };
      const q = request.query as { force?: string };
      const body = (request.body && typeof request.body === 'object' ? request.body : {}) as {
        force?: boolean;
      };
      try {
        const deleted = requireSessionManager().getOrchestratorService().deleteSubagent(subagentId, {
          force: body.force ?? (q.force === '1' || q.force === 'true'),
        });
        return { deleted: true, subagent: deleted };
      } catch (err) {
        const code = getErrorCode(err) ?? 'E_SUBAGENT_DELETE_FAILED';
        const status =
          code === 'E_PLUGIN_DISABLED' || code === 'E_WORKTREE_BUSY' || code === 'E_SUBAGENT_ACTIVE'
            ? 409
            : code === 'E_SUBAGENT_NOT_FOUND'
              ? 404
              : 400;
        return reply.code(status).send({ error: err instanceof Error ? err.message : String(err), code });
      }
    });

    // ── AI Context Compression & Side Chat ───────────────────────────────

    app.get('/api/v1/sessions/:id/compression', async (request, reply) => {
      const { id } = request.params as { id: string };
      if (!(await requireSessionManager().getSessionAsync(id))) return reply.code(404).send({ error: 'Session not found' });
      try {
        return await requireSessionManager().getContextCompressionService(id).getSessionStatus(id);
      } catch (err) {
        const code = getErrorCode(err) ?? 'E_COMPRESSION_STATUS_FAILED';
        const status = code === 'E_PLUGIN_DISABLED' ? 409 : code === 'E_SESSION_NOT_FOUND' ? 404 : 400;
        return reply.code(status).send({ error: err instanceof Error ? err.message : String(err), code });
      }
    });

    app.post('/api/v1/sessions/:id/compression/compress', async (request, reply) => {
      const { id } = request.params as { id: string };
      const session = await requireSessionManager().getSessionAsync(id);
      if (!session) return reply.code(404).send({ error: 'Session not found' });
      if (!pluginManager.isPluginEnabled(CONTEXT_COMPRESSION_PLUGIN_ID)) {
        return reply.code(409).send({
          error: '上下文压缩与符号索引插件当前未启用，请先在插件管理中启用。',
          code: 'E_PLUGIN_DISABLED',
        });
      }
      const parsed = ManualCompressRequestSchema.safeParse(request.body ?? {});
      if (!parsed.success) {
        return reply.code(400).send({ error: parsed.error.issues[0]?.message ?? 'Invalid compression payload' });
      }
      try {
        const svc = requireSessionManager().getContextCompressionService(id);
        const result = await svc.compressRange(
          id,
          parsed.data.fromSeq ?? 1,
          parsed.data.toSeq ?? session.lastSeq,
          parsed.data.budgetChars ?? 6_000,
          { forceRecompute: parsed.data.forceRecompute },
        );
        const status = await svc.getSessionStatus(id);
        return { result, status };
      } catch (err) {
        const code = getErrorCode(err) ?? 'E_COMPRESS_FAILED';
        const status = code === 'E_PLUGIN_DISABLED' ? 409 : code === 'E_SESSION_NOT_FOUND' ? 404 : 400;
        return reply.code(status).send({ error: err instanceof Error ? err.message : String(err), code });
      }
    });

    app.delete('/api/v1/sessions/:id/compression/cache', async (request, reply) => {
      const { id } = request.params as { id: string };
      if (!(await requireSessionManager().getSessionAsync(id))) return reply.code(404).send({ error: 'Session not found' });
      try {
        const svc = requireSessionManager().getContextCompressionService(id);
        const cleared = svc.clearSessionCache(id);
        const status = await svc.getSessionStatus(id);
        return { ...cleared, status };
      } catch (err) {
        const code = getErrorCode(err) ?? 'E_CACHE_CLEAR_FAILED';
        const status = code === 'E_PLUGIN_DISABLED' ? 409 : code === 'E_SESSION_NOT_FOUND' ? 404 : 400;
        return reply.code(status).send({ error: err instanceof Error ? err.message : String(err), code });
      }
    });

    app.get('/api/v1/compression/config', async (_request, reply) => {
      try {
        const svc = requireSessionManager().getContextCompressionService();
        return { enabled: pluginManager.isPluginEnabled(CONTEXT_COMPRESSION_PLUGIN_ID), config: svc.getConfig() };
      } catch (err) {
        return sendPluginError(reply, err, 409);
      }
    });

    app.put('/api/v1/compression/config', async (request, reply) => {
      const parsed = UpdateCompressionConfigRequestSchema.safeParse(request.body ?? {});
      if (!parsed.success) {
        return reply.code(400).send({ error: parsed.error.issues[0]?.message ?? 'Invalid compression config' });
      }
      try {
        const svc = requireSessionManager().getContextCompressionService();
        const cfg = svc.updateConfig(parsed.data);
        return { enabled: pluginManager.isPluginEnabled(CONTEXT_COMPRESSION_PLUGIN_ID), config: cfg };
      } catch (err) {
        return sendPluginError(reply, err, 409);
      }
    });

    app.get('/api/v1/sessions/:id/side-chat', async (request, reply) => {
      const { id } = request.params as { id: string };
      if (!(await requireSessionManager().getSessionAsync(id))) return reply.code(404).send({ error: 'Session not found' });
      try {
        return { messages: requireSessionManager().getSideChat(id) };
      } catch (err) {
        return sendPluginError(reply, err, 400);
      }
    });

    app.post('/api/v1/sessions/:id/side-chat', async (request, reply) => {
      const { id } = request.params as { id: string };
      const parsed = SideChatRequestSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({ error: parsed.error.issues[0]?.message ?? 'Invalid side chat prompt' });
      }
      try {
        return await requireSessionManager().sendSideChat(id, parsed.data);
      } catch (err) {
        return sendPluginError(reply, err, 400);
      }
    });

    app.delete('/api/v1/sessions/:id/side-chat', async (request, reply) => {
      const { id } = request.params as { id: string };
      if (!(await requireSessionManager().getSessionAsync(id))) return reply.code(404).send({ error: 'Session not found' });
      try {
        requireSessionManager().clearSideChat(id);
        return { ok: true };
      } catch (err) {
        return sendPluginError(reply, err, 400);
      }
    });

    app.post('/api/v1/sessions/:id/side-chat/promote', async (request, reply) => {
      const { id } = request.params as { id: string };
      const parsed = SideChatPromoteRequestSchema.safeParse(request.body ?? {});
      if (!parsed.success) return reply.code(400).send({ error: 'Invalid side chat promote payload' });
      try {
        const result = await requireSessionManager().promoteSideChatToFork(id, parsed.data);
        return reply.code(201).send(result);
      } catch (err) {
        return sendPluginError(reply, err, 400);
      }
    });

    // ── Approvals & Rules ────────────────────────────────────────────────

    app.get('/api/v1/approvals', async (request, reply) => {
      const q = request.query as { sessionId?: string; includeHistory?: string };
      try {
        const sm = requireSessionManager();
        if (q.includeHistory === '1' || q.includeHistory === 'true') {
          return { approvals: sm.getRequestBroker(q.sessionId).list(q.sessionId, true).map((f) => f.approval) };
        }
        return { approvals: sm.listPendingApprovals(q.sessionId) };
      } catch (err) {
        return sendPluginError(reply, err, 409);
      }
    });

    app.post('/api/v1/approvals/:id/resolve', async (request, reply) => {
      const { id } = request.params as { id: string };
      const parsed = ResolveApprovalRequestSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({ error: parsed.error.issues[0]?.message ?? 'Invalid decision' });
      }
      const principal = (request as unknown as { principal?: { kind: 'local' | 'device' } }).principal;
      const resolvedBy: 'desktop' | 'mobile' = principal?.kind === 'device' ? 'mobile' : parsed.data.resolvedBy;
      try {
        const outcome = await requireSessionManager().resolveRuntimeRequest(id, parsed.data, resolvedBy);
        if (outcome.conflict) {
          return reply.code(409).send({
            error: 'Already Resolved',
            code: 'E_ALREADY_RESOLVED',
            resolvedBy: outcome.approval.resolvedBy ?? null,
            approval: outcome.approval,
          });
        }
        return { approval: outcome.approval };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const status = msg.includes('not found') ? 404 : 400;
        return reply.code(status).send({ error: msg });
      }
    });

    app.post('/api/v1/approvals/:id/close', async (request, reply) => {
      const { id } = request.params as { id: string };
      try {
        const closed = requireSessionManager().getRequestBroker(undefined, id).close(id);
        return reply.code(closed ? 200 : 409).send({ closed });
      } catch (err) {
        return sendPluginError(reply, err, 409);
      }
    });

    app.post('/api/v1/sessions/:id/edit-directories', async (request, reply) => {
      if (getRequestPrincipal(request)?.kind !== 'local' || !isLoopbackAddress(request.socket.remoteAddress)) {
        return reply.code(403).send({error:'仅限本机桌面管理目录授权'});
      }
      const { id } = request.params as {id:string};
      const session = await dataClient.getSession(id);
      if (!session || session.importMode==='mirror' || session.status==='archived') return reply.code(404).send({error:'会话不可用'});
      const {action,directory} = (request.body ?? {}) as {action:string;directory?:string};
      try {
        const grants=requireSessionManager().getRequestBroker(id).rules.editGrants;
        if (action!=='list' && (!(action==='grant'||action==='revoke') || typeof directory!=='string')) throw Error('无效的目录操作');
        const entries=action==='list'?grants.list(id):grants.change(id,session.cwd,directory!,action==='revoke');
        return {directories:entries.map(g=>g.directory)};
      } catch(error) {return reply.code(400).send({error:error instanceof Error?error.message:'无法更新目录授权'});}
    });

    app.get('/api/v1/sessions/:id/request-mode', async (request, reply) => {
      const { id } = request.params as { id: string };
      try {
        return requireSessionManager().getRequestBroker(id).service.getMode({ sessionId: id });
      } catch (err) {
        return sendPluginError(reply, err, 409);
      }
    });

    app.get('/api/v1/approval-center/rules', async (_request, reply) => {
      try {
        return { rules: requireSessionManager().getApprovalCenter().listRules() };
      } catch (err) {
        return sendPluginError(reply, err, 409);
      }
    });

    app.post('/api/v1/approval-center/rules', async (request, reply) => {
      const parsed = CreateCustomRiskRuleRequestSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({ error: parsed.error.issues[0]?.message ?? 'Invalid risk rule payload' });
      }
      try {
        const ac = requireSessionManager().getApprovalCenter();
        const rule = ac.addCustomRule(parsed.data);
        return reply.code(201).send({ rule, rules: ac.listRules() });
      } catch (err) {
        return reply.code(400).send({ error: err instanceof Error ? err.message : String(err) });
      }
    });

    // Bind read and write to one local principal and one actual current provider.
    // Do not add a general callable rule-write method to runtime.requests.v1.
    app.get('/api/v1/approval-center/rules/:ruleId', async (request, reply) => {
      const principal = (request as unknown as { principal?: { kind: string } }).principal;
      if (principal?.kind !== 'local' || !isLoopbackAddress(request.socket.remoteAddress)) {
        return reply.code(403).send({ error: '风险规则编辑仅可在本机桌面使用', code: 'E_PERMISSION_DENIED' });
      }
      const { ruleId } = request.params as { ruleId: string };
      try {
        const broker = requireSessionManager().getRequestBroker();
        const rule = broker.rules.listRules().find(item => item.id === ruleId);
        if (!rule) return reply.code(404).send({ error: '找不到该风险规则', code: 'E_RISK_RULE_NOT_FOUND' });
        reply.header('cache-control', 'no-store');
        return { providerId: broker.instanceId, rule };
      } catch (err) {
        return sendPluginError(reply, err, 409);
      }
    });

    app.patch('/api/v1/approval-center/rules/:ruleId', async (request, reply) => {
      const principal = (request as unknown as { principal?: { kind: string } }).principal;
      if (principal?.kind !== 'local' || !isLoopbackAddress(request.socket.remoteAddress)) {
        return reply.code(403).send({ error: '风险规则编辑仅可在本机桌面使用', code: 'E_PERMISSION_DENIED' });
      }
      const { ruleId } = request.params as { ruleId: string };
      const body = request.body as Record<string, unknown> | null;
      if (!body || typeof body !== 'object' || Object.keys(body).length !== 3 || typeof body.expectedProviderId !== 'string' ||
          !Object.hasOwn(body, 'expected') || !Object.hasOwn(body, 'replacement')) {
        return reply.code(400).send({ error: '编辑必须包含规则原值、完整新值和来源实例', code: 'E_RISK_RULE_VALIDATION' });
      }
      try {
        const broker = requireSessionManager().getRequestBroker();
        if (broker.instanceId !== body.expectedProviderId) {
          return reply.code(409).send({ error: '审批规则提供方已切换，未保存', code: 'E_RISK_RULE_CONFLICT' });
        }
        if (typeof broker.rules.updateCustomRule !== 'function') {
          return reply.code(503).send({ error: '当前审批服务尚不支持原子编辑', code: 'E_RISK_RULE_UNAVAILABLE' });
        }
        const rule = broker.rules.updateCustomRule(ruleId, body.expected, body.replacement);
        request.log.info({ ruleId, providerId: broker.instanceId, actor: 'local-desktop' }, 'Custom approval risk rule updated');
        reply.header('cache-control', 'no-store');
        return { providerId: broker.instanceId, rule };
      } catch (err) {
        const code = err && typeof err === 'object' && 'code' in err ? err.code : undefined;
        const status = code === 'E_RISK_RULE_FORBIDDEN' ? 403 : code === 'E_RISK_RULE_NOT_FOUND' ? 404
          : code === 'E_RISK_RULE_UNAVAILABLE' ? 503 : code === 'E_RISK_RULE_CONFLICT' ? 409 : 400;
        if (typeof code === 'string' && code.startsWith('E_RISK_RULE_')) {
          return reply.code(status).send({ error: err instanceof Error ? err.message : '风险规则未保存', code });
        }
        return sendPluginError(reply, err, status);
      }
    });

    app.delete('/api/v1/approval-center/rules/:ruleId', async (request, reply) => {
      const { ruleId } = request.params as { ruleId: string };
      try {
        const ac = requireSessionManager().getApprovalCenter();
        const deleted = ac.deleteCustomRule(ruleId);
        if (!deleted) return reply.code(404).send({ error: 'Rule not found' });
        return { deleted: true, rules: ac.listRules() };
      } catch (err) {
        return reply.code(400).send({ error: err instanceof Error ? err.message : String(err) });
      }
    });

    // ── Turn Items, Runs & AGY Session Observation ───────────────────────

    app.get('/api/v1/sessions/:id/items', async (request, reply) => {
      const { id } = request.params as { id: string };
      let session;
      try {
        session = await requireSessionManager().getSessionAsync(id);
      } catch (err) {
        return sendPluginError(reply, err, 400);
      }
      if (!session) return reply.code(404).send({ error: 'Session not found' });
      const q = request.query as { afterSeq?: string; turnId?: string; limit?: string };
      const rawItems = await requireSessionManager().getSessionTurnItemsAsync(id, {
        afterSeq: q.afterSeq !== undefined ? Number(q.afterSeq) : undefined,
        turnId: q.turnId || undefined,
        limit: q.limit !== undefined ? Number(q.limit) : undefined,
      });
      const items = rawItems.map((item) =>
        item.outputOmitted && item.textBody.length > 16_384
          ? { ...item, textBody: item.textBody.slice(0, 16_384) }
          : item,
      );
      return { items };
    });

    app.get('/api/v1/sessions/:id/items/:itemId', async (request, reply) => {
      const { id, itemId } = request.params as { id: string; itemId: string };
      let session;
      try {
        session = await requireSessionManager().getSessionAsync(id);
      } catch (err) {
        return sendPluginError(reply, err, 400);
      }
      if (!session) return reply.code(404).send({ error: 'Session not found' });
      const q = request.query as { textOffset?: string; maxChars?: string };
      const textOffset = Math.max(0, Number(q.textOffset ?? 0) || 0);
      const maxChars = Math.min(262_144, Math.max(256, Number(q.maxChars ?? 65_536) || 65_536));
      const slice = await requireSessionManager().getSessionTurnItemSliceAsync(id, itemId, { textOffset, maxChars });
      if (!slice) return reply.code(404).send({ error: 'Turn item not found' });
      return slice;
    });

    app.get('/api/v1/sessions/:id/runs', async (request, reply) => {
      const { id } = request.params as { id: string };
      let session;
      try {
        session = await requireSessionManager().getSessionAsync(id);
      } catch (err) {
        return sendPluginError(reply, err, 400);
      }
      if (!session) return reply.code(404).send({ error: 'Session not found' });
      return { runs: await requireSessionManager().getSessionRunsAsync(id) };
    });

    app.get('/api/v1/sessions/:id/agy/subagents', async (request, reply) => {
      const { id } = request.params as { id: string };
      const session = await requireSessionManager().getSessionAsync(id);
      if (!session) return reply.code(404).send({ error: 'Session not found' });
      if (session.harnessKind !== 'agy') return reply.code(400).send({ error: 'Session is not bound to an AGY adapter' });
      try {
        const provider = resolveAgyRuntimeProvider(pluginManager, {
          sessionId: session.id,
          workspaceId: session.workspaceId,
          driverProviderInstanceId: registry.get(session.harnessId)?.providerInstanceId,
          store: kernelDb,
          allowSingleCandidate: true,
        });
        if (!provider.service.listSubagents) return { subagents: [] };
        const res = await provider.service.listSubagents({ sessionId: session.id });
        if (!res.ok) return mapAgyPeerError(reply, res.error);
        return res.value;
      } catch (err) {
        return sendPluginError(reply, err, 409);
      }
    });

    app.get('/api/v1/sessions/:id/agy/subagents/:subagentId', async (request, reply) => {
      const { id, subagentId } = request.params as { id: string; subagentId: string };
      const session = await requireSessionManager().getSessionAsync(id);
      if (!session) return reply.code(404).send({ error: 'Session not found' });
      if (session.harnessKind !== 'agy') return reply.code(400).send({ error: 'Session is not bound to an AGY adapter' });
      try {
        const provider = resolveAgyRuntimeProvider(pluginManager, {
          sessionId: session.id,
          workspaceId: session.workspaceId,
          driverProviderInstanceId: registry.get(session.harnessId)?.providerInstanceId,
          store: kernelDb,
          allowSingleCandidate: true,
        });
        if (!provider.service.readSubagentDetail) return reply.code(404).send({ error: 'Subagent trace not found' });
        const res = await provider.service.readSubagentDetail({ sessionId: session.id, subagentId });
        if (!res.ok) return mapAgyPeerError(reply, res.error);
        return res.value;
      } catch (err) {
        return sendPluginError(reply, err, 409);
      }
    });

    app.get('/api/v1/sessions/:id/agy/artifacts', async (request, reply) => {
      const { id } = request.params as { id: string };
      const session = await requireSessionManager().getSessionAsync(id);
      if (!session) return reply.code(404).send({ error: 'Session not found' });
      if (session.harnessKind !== 'agy') return reply.code(400).send({ error: 'Session is not bound to an AGY adapter' });
      try {
        const provider = resolveAgyRuntimeProvider(pluginManager, {
          sessionId: session.id,
          workspaceId: session.workspaceId,
          driverProviderInstanceId: registry.get(session.harnessId)?.providerInstanceId,
          store: kernelDb,
          allowSingleCandidate: true,
        });
        if (!provider.service.listArtifacts) return { artifacts: [] };
        const res = await provider.service.listArtifacts({ sessionId: session.id });
        if (!res.ok) return mapAgyPeerError(reply, res.error);
        return res.value;
      } catch (err) {
        return sendPluginError(reply, err, 409);
      }
    });

    app.get('/api/v1/sessions/:id/agy/artifacts/:name', async (request, reply) => {
      const { id, name } = request.params as { id: string; name: string };
      const session = await requireSessionManager().getSessionAsync(id);
      if (!session) return reply.code(404).send({ error: 'Session not found' });
      if (session.harnessKind !== 'agy') return reply.code(400).send({ error: 'Session is not bound to an AGY adapter' });
      try {
        const provider = resolveAgyRuntimeProvider(pluginManager, {
          sessionId: session.id,
          workspaceId: session.workspaceId,
          driverProviderInstanceId: registry.get(session.harnessId)?.providerInstanceId,
          store: kernelDb,
          allowSingleCandidate: true,
        });
        if (!provider.service.readArtifact) return reply.code(404).send({ error: 'Artifact not found' });
        const res = await provider.service.readArtifact({ sessionId: session.id, name });
        if (!res.ok) return mapAgyPeerError(reply, res.error);
        return res.value;
      } catch (err) {
        return sendPluginError(reply, err, 409);
      }
    });

    app.get('/api/v1/sessions/:id/agy/ecosystem', async (request, reply) => {
      const { id } = request.params as { id: string };
      const session = await requireSessionManager().getSessionAsync(id);
      if (!session) return reply.code(404).send({ error: 'Session not found' });
      if (session.harnessKind !== 'agy') return reply.code(400).send({ error: 'Session is not bound to an AGY adapter' });
      try {
        const provider = resolveAgyRuntimeProvider(pluginManager, {
          sessionId: session.id,
          workspaceId: session.workspaceId,
          driverProviderInstanceId: registry.get(session.harnessId)?.providerInstanceId,
          store: kernelDb,
          allowSingleCandidate: true,
        });
        if (!provider.service.getEcosystem) return reply.code(404).send({ error: 'AGY ecosystem snapshot unavailable' });
        const res = await provider.service.getEcosystem({ sessionId: session.id });
        if (!res.ok) return mapAgyPeerError(reply, res.error);
        return res.value;
      } catch (err) {
        return sendPluginError(reply, err, 409);
      }
    });

    // ── Legacy Developer Tools Compat Routes (forwarded to bound developer.tools.v1) ──

    const resolveDeveloperToolsInstance = (): string | null => {
      const sel = pluginManager.resolveServiceSelection('developer.tools.v1', { allowSingleCandidate: true });
      return sel.status === 'ready' && sel.instanceId ? sel.instanceId : null;
    };

    app.post('/api/v1/plugins/generate', async (request, reply) => {
      const devId = resolveDeveloperToolsInstance();
      if (!devId) {
        return reply.code(409).send({ error: '开发工具插件未启用', code: 'E_PLUGIN_DISABLED' });
      }
      try {
        const startRes = await pluginManager.dispatchPluginRoute(devId, {
          method: 'POST',
          path: '/tasks',
          query: {},
          headers: {},
          body: { kind: 'author', input: request.body },
        });
        if ((startRes?.status ?? 200) >= 400) {
          return reply.code(startRes?.status ?? 400).send(startRes?.body ?? { error: '生成草稿失败' });
        }
        const taskId = (startRes?.body as { task?: { taskId?: string } } | undefined)?.task?.taskId;
        if (!taskId) {
          return reply.code(400).send({ error: '开发工具未返回任务 ID' });
        }
        const deadline = Date.now() + 60_000;
        while (Date.now() < deadline) {
          const poll = await pluginManager.dispatchPluginRoute(devId, {
            method: 'GET',
            path: `/tasks/${encodeURIComponent(taskId)}`,
            query: {},
            headers: {},
          });
          const task = (poll?.body as { task?: { status?: string; result?: Record<string, unknown>; error?: string } } | undefined)?.task;
          if (!task) break;
          if (task.status === 'completed') {
            return reply.code(200).send(task.result ?? {});
          }
          if (task.status === 'failed' || task.status === 'cancelled') {
            const msg = task.error ?? '生成草稿失败';
            const conflict = msg.includes('已安装修订已变化') || msg.includes('已变更');
            return reply.code(conflict ? 409 : 400).send({ error: msg, code: conflict ? 'E_CONFLICT' : 'E_INVALID_INPUT' });
          }
          await new Promise((r) => setTimeout(r, 15));
        }
        return reply.code(504).send({ error: '生成草稿超时', code: 'E_TIMEOUT' });
      } catch (err) {
        return sendPluginError(reply, err, 400);
      }
    });

    for (const [legacyPath, targetPath] of [
      ['/api/v1/plugins/preview/replay', '/preview/replay'],
      ['/api/v1/plugins/preview/program', '/preview/program'],
      ['/api/v1/plugins/scaffold', '/scaffold'],
    ] as const) {
      app.post(legacyPath, async (request, reply) => {
        const devId = resolveDeveloperToolsInstance();
        if (!devId) {
          return reply.code(409).send({ error: '开发工具插件未启用', code: 'E_PLUGIN_DISABLED' });
        }
        try {
          const res = await pluginManager.dispatchPluginRoute(devId, {
            method: 'POST',
            path: targetPath,
            query: {},
            headers: {},
            body: request.body,
          });
          return reply.code(res?.status ?? 200).send(res?.body ?? { ok: true });
        } catch (err) {
          return sendPluginError(reply, err, 400);
        }
      });
    }
  }

  // ── Legacy WebSocket Frames Adapter (Revocable!) ───────────────────────

  if (ctx.ws) {
    type ConnState = {
      sessionUnsubs: Map<string, () => void>;
      commandUnsubs: Map<string, () => void>;
      terminalUnsubs: Map<string, () => void>;
      attentionUnsub?: () => void;
    };
    const connStates = new Map<string, ConnState>();

    const getConnState = (conn: { id: string; onClose: (fn: () => void) => () => void }): ConnState => {
      let state = connStates.get(conn.id);
      if (!state) {
        state = {
          sessionUnsubs: new Map(),
          commandUnsubs: new Map(),
          terminalUnsubs: new Map(),
        };
        connStates.set(conn.id, state);
        conn.onClose(() => {
          state!.attentionUnsub?.();
          for (const unsub of state!.sessionUnsubs.values()) unsub();
          for (const unsub of state!.commandUnsubs.values()) unsub();
          for (const unsub of state!.terminalUnsubs.values()) unsub();
          connStates.delete(conn.id);
        });
      }
      return state;
    };

    const getActiveTerminalWorkspace = (): TerminalWorkspaceService | undefined =>
      ctx.host?.get<TerminalWorkspaceService>('terminal-workspace');

    const getCommandOutputHub = (): CommandOutputHub | undefined =>
      ctx.host?.get<CommandOutputHub>('session.command-output-hub.internal');

    ctx.ws.registerConnectionHook((conn) => {
      if (!conn.isLocal) return;
      let currentUnsub: (() => void) | undefined;
      const attach = () => {
        currentUnsub?.();
        currentUnsub = undefined;
        const tw = getActiveTerminalWorkspace();
        if (tw) {
          currentUnsub = tw.subscribeStatus(({ terminal, event }) => {
            conn.send({ op: 'terminal_status', terminal, event });
          });
        }
      };
      attach();
      const stateUnsub = pluginManager.host.events.on('plugin.state', attach);
      return () => {
        stateUnsub();
        currentUnsub?.();
      };
    });

    ctx.ws.registerFrameHandler(
      [
        'subscribe',
        'unsubscribe',
        'subscribe_attention',
        'subscribe_command_output',
        'unsubscribe_command_output',
        'subscribe_terminal',
        'unsubscribe_terminal',
        'terminal_input',
        'terminal_resize',
      ],
      async (conn, rawFrame) => {
        const parsed = WsClientFrameSchema.safeParse(rawFrame);
        if (!parsed.success) {
          conn.send({ op: 'error', code: 'INVALID_FRAME', message: parsed.error.issues[0]?.message ?? 'Invalid WS frame' });
          return;
        }
        const frame = parsed.data;
        const state = getConnState(conn);
        if (!conn.isLocal && (frame.op === 'subscribe_attention' || frame.op === 'subscribe_command_output')) {
          conn.send({ op: 'error', code: 'E_PERMISSION_DENIED', message: 'Unscoped desktop feeds are local only' });
          return;
        }

        switch (frame.op) {
          case 'subscribe': {
            const sm = getSessionManager();
            if (!sm) {
              conn.send({ op: 'error', code: 'E_SERVICE_UNAVAILABLE', message: 'Session runtime is unavailable' });
              return;
            }
            const { sessionId } = frame;
            const afterSeq = frame.afterSeq ?? 0;
            const clientStream = (frame as { stream?: SessionDataStreamIdentity }).stream;
            state.sessionUnsubs.get(sessionId)?.();
            let stopped = false;
            let reviewCwd: string | undefined;
            if (!conn.isLocal) {
              // Attach the cancellation marker before awaiting anything; a
              // revoke, close or subscribe replacement must not leave a listener.
              state.sessionUnsubs.set(sessionId, () => { stopped = true; });
              const session = await sm.getSessionAsync(sessionId);
              const workspace = session && await sm.getWorkspaceAsync(session.workspaceId);
              if (stopped) return;
              if (!workspace || !session || workspace.id !== session.workspaceId || session.id !== sessionId) {
                state.sessionUnsubs.delete(sessionId);
                conn.send({ op: 'error', code: 'E_NOT_FOUND', message: 'Session unavailable' });
                return;
              }
              reviewCwd = await approvedCwd(sm, pluginManager, session, workspace).catch(() => undefined);
              if (stopped) return;
            }
            const sendEvent = (event: CanonicalEvent) => {
              if (stopped || event.sessionId !== sessionId || event.seq <= maxSentSeq) return;
              maxSentSeq = event.seq;
              conn.send({ op: 'event', event: conn.isLocal ? event : safeEvent(event, reviewCwd) });
            };

            let replaying = true;
            let maxSentSeq = afterSeq;
            const liveBuffer: CanonicalEvent[] = [];

            const pushEvent = (event: CanonicalEvent) => {
              if (replaying) {
                liveBuffer.push(event);
                return;
              }
              sendEvent(event);
            };

            const unsubBus = eventBus.subscribeSession(sessionId, pushEvent);
            const unsubChannel = pluginManager.host.subscribeServiceChannel(
              PEER_CONTRACTS.sessionData,
              (raw) => {
                const payload = raw.payload as unknown as SessionDataChannelEvent | undefined;
                if (!payload || payload.sessionId !== sessionId || !Array.isArray(payload.events)) return;
                for (const ev of payload.events) {
                  pushEvent({
                    sessionId: ev.sessionId,
                    seq: ev.seq,
                    type: ev.type as CanonicalEvent['type'],
                    turnId: ev.turnId,
                    payload: ev.payload,
                    createdAt: ev.createdAt,
                  });
                }
              },
            );
            const unsubscribe = () => {
              stopped = true;
              unsubBus();
              unsubChannel?.();
            };
            state.sessionUnsubs.set(sessionId, unsubscribe);

            try {
              let page = await sm.getSessionEventsPageAsync(sessionId, afterSeq);
              if (stopped) return;
              const activeStream = page.stream;
              const streamMismatch = Boolean(
                clientStream &&
                  activeStream &&
                  `${clientStream.providerInstanceId}::${clientStream.streamId}` !==
                    `${activeStream.providerInstanceId}::${activeStream.streamId}`,
              );
              const effectiveAfterSeq = streamMismatch ? 0 : afterSeq;
              maxSentSeq = effectiveAfterSeq;

              if (streamMismatch && afterSeq > 0) page = await sm.getSessionEventsPageAsync(sessionId, 0);
              while (!stopped) {
                const before = maxSentSeq;
                for (const ev of page.events) sendEvent(ev);
                if (!page.hasMore) break;
                if (maxSentSeq <= before) throw new Error('Session cursor did not advance');
                page = await sm.getSessionEventsPageAsync(sessionId, maxSentSeq);
                if (page.stream?.streamId !== activeStream?.streamId ||
                    page.stream?.providerInstanceId !== activeStream?.providerInstanceId) {
                  throw new Error('Session stream changed during replay');
                }
              }
              if (stopped) return;
              replaying = false;
              for (const ev of liveBuffer) sendEvent(ev);
              const approvals = sm.listPendingApprovals(sessionId);
              conn.send({
                op: 'pending_approvals',
                approvals: conn.isLocal ? approvals : approvals.map(mobileApproval),
              });
              conn.send({
                op: 'replay_complete',
                sessionId,
                lastSeq: maxSentSeq,
                ...(activeStream ? { stream: activeStream } : {}),
                ...(streamMismatch ? { streamMismatch: true } : {}),
              });
            } catch (err) {
              if (stopped) return;
              unsubscribe();
              state.sessionUnsubs.delete(sessionId);
              conn.send({
                op: 'error',
                code: 'SERVICE_UNAVAILABLE',
                message: conn.isLocal ? (err instanceof Error ? err.message : String(err)) : 'Session unavailable',
              });
            }
            return;
          }
          case 'unsubscribe': {
            const unsub = state.sessionUnsubs.get(frame.sessionId);
            if (unsub) {
              unsub();
              state.sessionUnsubs.delete(frame.sessionId);
            }
            return;
          }
          case 'subscribe_attention': {
            state.attentionUnsub?.();
            state.attentionUnsub = eventBus.subscribeAttention((item) => {
              conn.send({ op: 'attention', item });
            });
            return;
          }
          case 'subscribe_command_output': {
            const hub = getCommandOutputHub();
            if (!hub) return;
            const key = `${frame.sessionId}:${frame.toolCallId}`;
            state.commandUnsubs.get(key)?.();
            const unsub = hub.subscribe(frame.sessionId, frame.toolCallId, (chunk) => {
              conn.send({ op: 'command_output', chunk });
            });
            state.commandUnsubs.set(key, unsub);
            return;
          }
          case 'unsubscribe_command_output': {
            const key = `${frame.sessionId}:${frame.toolCallId}`;
            state.commandUnsubs.get(key)?.();
            state.commandUnsubs.delete(key);
            return;
          }
          case 'subscribe_terminal': {
            if (!conn.isLocal) {
              conn.send({ op: 'error', code: 'TERMINAL_LOCAL_ONLY', message: 'Interactive terminal is local desktop only' });
              return;
            }
            state.terminalUnsubs.get(frame.terminalId)?.();
            let stopped = false;
            let cleanup: (() => void) | undefined;
            const stop = () => {
              stopped = true;
              cleanup?.();
            };
            state.terminalUnsubs.set(frame.terminalId, stop);

            const owner = await resolveTerminalProviderForTerminalIdAsync(pluginManager, frame.terminalId);
            if (stopped) return;
            const localSvc = owner?.legacy;
            if (localSvc && typeof localSvc.subscribeOutput === 'function') {
              const unsub = localSvc.subscribeOutput(frame.terminalId, (chunk) => {
                conn.send({
                  op: 'terminal_output',
                  terminalId: chunk.terminalId,
                  chunk: chunk.chunk,
                  snapshot: chunk.snapshot,
                  truncated: chunk.truncated,
                  ringBufferBytes: chunk.ringBufferBytes,
                  timestamp: chunk.timestamp,
                });
              });
              cleanup = unsub;
              return;
            }
            if (owner?.peer && typeof owner.peer.getOutputSnapshot === 'function') {
              let previousSnapshot: string | undefined;
              let polling = false;
              const emitSnap = async (initial: boolean) => {
                if (stopped || polling) return;
                if (pluginManager.host.getServiceByInstance(owner.instanceId, PEER_CONTRACTS.terminalWorkspace) !== owner.peer) {
                  stop();
                  return;
                }
                polling = true;
                try {
                  const snap = await owner.peer!.getOutputSnapshot({ terminalId: frame.terminalId });
                  if (!snap || !snap.ok) {
                    if (!initial) stop();
                    return;
                  }
                  const text = snap.value.snapshot ?? '';
                  if (initial || text !== previousSnapshot) {
                    const isFullSnapshot = initial || !previousSnapshot || !text.startsWith(previousSnapshot);
                    const delta = isFullSnapshot ? text : text.slice(previousSnapshot!.length);
                    previousSnapshot = text;
                    if (initial || delta) {
                      conn.send({
                        op: 'terminal_output',
                        terminalId: frame.terminalId,
                        chunk: delta,
                        snapshot: isFullSnapshot,
                        truncated: Boolean(snap.value.truncated),
                        ringBufferBytes: Buffer.byteLength(text, 'utf8'),
                        timestamp: Date.now(),
                      });
                    }
                  }
                } catch {
                  // ignore transient poll errors
                } finally {
                  polling = false;
                }
              };
              const timer = setInterval(() => {
                void emitSnap(false);
              }, 150);
              timer.unref?.();
              cleanup = () => clearInterval(timer);
              void emitSnap(true);
              return;
            }
            const tw = getActiveTerminalWorkspace();
            if (!tw || !tw.isPluginActive()) {
              conn.send({ op: 'error', code: 'E_PLUGIN_DISABLED', message: '集成交互终端插件未启用' });
              return;
            }
            conn.send({ op: 'error', code: 'E_TERMINAL_NOT_FOUND', message: `终端不存在: ${frame.terminalId}` });
            return;
          }
          case 'unsubscribe_terminal': {
            state.terminalUnsubs.get(frame.terminalId)?.();
            state.terminalUnsubs.delete(frame.terminalId);
            return;
          }
          case 'terminal_input': {
            if (!conn.isLocal) {
              conn.send({ op: 'error', code: 'TERMINAL_LOCAL_ONLY', message: 'Interactive terminal is local desktop only' });
              return;
            }
            const owner = await resolveTerminalProviderForTerminalIdAsync(pluginManager, frame.terminalId);
            const localSvc = owner?.legacy;
            if (localSvc) {
              try {
                localSvc.writeInput(frame.terminalId, frame.data);
              } catch (err) {
                conn.send({
                  op: 'error',
                  code: getErrorName(err) === 'TerminalWorkspaceError' ? (getErrorCode(err) ?? 'TERMINAL_INPUT_ERROR') : 'TERMINAL_INPUT_ERROR',
                  message: err instanceof Error ? err.message : String(err),
                });
              }
            } else if (owner?.peer) {
              void owner.peer.writeInput({ terminalId: frame.terminalId, data: frame.data }).catch(() => {});
            } else {
              conn.send({ op: 'error', code: 'E_PLUGIN_DISABLED', message: '集成交互终端插件未启用' });
            }
            return;
          }
          case 'terminal_resize': {
            if (!conn.isLocal) return;
            const owner = await resolveTerminalProviderForTerminalIdAsync(pluginManager, frame.terminalId);
            const localSvc = owner?.legacy;
            if (localSvc) {
              try {
                localSvc.resizeTerminal(frame.terminalId, frame.cols, frame.rows);
              } catch {
                // ignore resize errors on exited terminals
              }
            } else if (owner?.peer) {
              void owner.peer.resizeTerminal({ terminalId: frame.terminalId, cols: frame.cols, rows: frame.rows }).catch(() => {});
            }
            return;
          }
        }
      },
    );
  }
}

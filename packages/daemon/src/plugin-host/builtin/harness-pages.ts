import { AddMcpServerRequestSchema, FailoverPolicySchema, ToggleMcpServerRequestSchema } from '@harnessmate/protocol';
import { PEER_CONTRACTS } from '@harnessmate/plugin-api';
import type { HostPluginContext } from '../runtime/lifecycle.js';
import type { PluginManager } from '../../plugins/plugin-manager.js';
import type { UsageService } from '../../core/usage-service.js';
import type { McpService } from '../../core/mcp-service.js';
import type { GatewayStore, UpsertGroupInput, UpsertProviderInput } from '../../core/gateway/store.js';
import { sanitizeProvider } from '../../core/gateway/store.js';
import { PROVIDER_PRESETS } from '../../core/gateway/presets.js';
import type { LocalGatewayServer } from '../../core/gateway/server.js';
import type { HarnessWiringService, WiringTargetId } from '../../core/gateway/harness-wiring.js';
import { parseMcpPairInvitation } from '../../core/mcp-pair-invitation.js';
import type { FailoverContract } from './harness-integration.js';

export interface UsagePageGatewayDeps {
  store: GatewayStore;
  server: LocalGatewayServer;
  wiring: HarnessWiringService;
}

export function registerUsagePage(
  ctx: HostPluginContext,
  usage: UsageService,
  plugins?: () => PluginManager,
  gateway?: UsagePageGatewayDeps,
): void {
  ctx.routes?.register('/', async (request) => {
    if (request.path.startsWith('/gateway')) {
      if (request.principal?.kind !== 'local') {
        return { status: 403, body: { error: '网关与供应商管理仅在本机可用' } };
      }
      if (!gateway) {
        return { status: 503, body: { error: '网关服务未初始化' } };
      }
      try {
        const sub = request.path.slice('/gateway'.length) || '/';
        if (sub === '/overview' && request.method === 'GET') {
          const serverCfg = gateway.store.getServerConfig();
          return {
            headers: { 'Cache-Control': 'no-store' },
            body: {
              status: gateway.server.getStats(),
              config: serverCfg,
              presets: PROVIDER_PRESETS,
              providers: gateway.store.listSanitizedProviders(),
              groups: gateway.store.listGroups(),
              models: gateway.server.listExposedModels(),
              harnesses: gateway.wiring.listTargets(),
              recentCalls: gateway.store.readUsageCalls().slice(-50).reverse(),
            },
          };
        }
        if (sub === '/status' && request.method === 'GET') {
          return { headers: { 'Cache-Control': 'no-store' }, body: { status: gateway.server.getStats(), config: gateway.store.getServerConfig() } };
        }
        if (sub === '/config' && request.method === 'PUT') {
          const body = (request.body ?? {}) as Record<string, unknown>;
          const prev = gateway.store.getServerConfig();
          const next = gateway.store.updateServerConfig({
            ...(typeof body.enabled === 'boolean' ? { enabled: body.enabled } : {}),
            ...(typeof body.host === 'string' ? { host: body.host } : {}),
            ...(typeof body.port === 'number' ? { port: body.port } : {}),
            ...(typeof body.requireKey === 'boolean' ? { requireKey: body.requireKey } : {}),
            ...(typeof body.requestTimeoutMs === 'number' ? { requestTimeoutMs: body.requestTimeoutMs } : {}),
          });
          const needsRestart =
            prev.enabled !== next.enabled ||
            prev.host !== next.host ||
            prev.port !== next.port;
          if (needsRestart) {
            await gateway.server.restart();
          }
          return { body: { config: next, status: gateway.server.getStats() } };
        }
        if (sub === '/start' && request.method === 'POST') {
          gateway.store.updateServerConfig({ enabled: true });
          const status = await gateway.server.start();
          return { body: { status, config: gateway.store.getServerConfig() } };
        }
        if (sub === '/stop' && request.method === 'POST') {
          gateway.store.updateServerConfig({ enabled: false });
          await gateway.server.stop();
          return { body: { status: gateway.server.getStats(), config: gateway.store.getServerConfig() } };
        }
        if (sub === '/rotate-key' && request.method === 'POST') {
          const apiKey = gateway.store.rotateApiKey();
          return { body: { apiKey, config: gateway.store.getServerConfig() } };
        }
        if (sub === '/providers' && request.method === 'GET') {
          return { body: { providers: gateway.store.listSanitizedProviders(), presets: PROVIDER_PRESETS } };
        }
        if (sub === '/providers' && request.method === 'POST') {
          const body = (request.body ?? {}) as UpsertProviderInput;
          if (!body || typeof body.name !== 'string' || !body.name.trim()) {
            return { status: 400, body: { error: '供应商名称不能为空' } };
          }
          const saved = gateway.store.upsertProvider(body);
          return { body: { provider: sanitizeProvider(saved), status: gateway.server.getStats(), models: gateway.server.listExposedModels() } };
        }
        const providerActionMatch = /^\/providers\/([^/]+)(?:\/(test|models))?$/.exec(sub);
        if (providerActionMatch) {
          const providerId = decodeURIComponent(providerActionMatch[1]!);
          const action = providerActionMatch[2];
          if (!action && request.method === 'DELETE') {
            const removed = gateway.store.deleteProvider(providerId);
            if (!removed) return { status: 404, body: { error: '供应商不存在' } };
            return { body: { removed: true, status: gateway.server.getStats(), models: gateway.server.listExposedModels() } };
          }
          if (action === 'test' && request.method === 'POST') {
            const result = await gateway.server.testProvider(providerId);
            const updated = gateway.store.getProvider(providerId);
            return {
              body: {
                result,
                provider: updated ? sanitizeProvider(updated) : null,
                models: gateway.server.listExposedModels(),
              },
            };
          }
          if (action === 'models' && request.method === 'POST') {
            const { models, endpoint } = await gateway.server.fetchProviderModels(providerId);
            const updated = gateway.store.getProvider(providerId);
            return {
              body: {
                models,
                endpoint,
                provider: updated ? sanitizeProvider(updated) : null,
                exposedModels: gateway.server.listExposedModels(),
              },
            };
          }
        }
        if (sub === '/groups' && request.method === 'GET') {
          return { body: { groups: gateway.store.listGroups() } };
        }
        if (sub === '/groups' && request.method === 'POST') {
          const body = (request.body ?? {}) as UpsertGroupInput;
          if (!body || typeof body.name !== 'string' || !body.name.trim()) {
            return { status: 400, body: { error: '路由分组名称不能为空' } };
          }
          const group = gateway.store.upsertGroup(body);
          return { body: { group, status: gateway.server.getStats(), models: gateway.server.listExposedModels() } };
        }
        const groupMatch = /^\/groups\/([^/]+)$/.exec(sub);
        if (groupMatch && request.method === 'DELETE') {
          const groupId = decodeURIComponent(groupMatch[1]!);
          const removed = gateway.store.deleteGroup(groupId);
          if (!removed) return { status: 404, body: { error: '路由分组不存在' } };
          return { body: { removed: true, status: gateway.server.getStats(), models: gateway.server.listExposedModels() } };
        }
        if (sub === '/import-magpie' && request.method === 'POST') {
          const body = (request.body ?? {}) as { path?: string };
          const result = gateway.store.importFromMagpie(body?.path);
          return {
            body: {
              result,
              providers: gateway.store.listSanitizedProviders(),
              groups: gateway.store.listGroups(),
              models: gateway.server.listExposedModels(),
              status: gateway.server.getStats(),
            },
          };
        }
        if (sub === '/harnesses' && request.method === 'GET') {
          return { body: { harnesses: gateway.wiring.listTargets() } };
        }
        if (sub === '/harnesses/wire' && request.method === 'POST') {
          const body = (request.body ?? {}) as { target?: WiringTargetId; mode?: 'primary' | 'dedicated'; model?: string };
          if (!body?.target) return { status: 400, body: { error: '缺少目标 Harness 标识' } };
          const harness = await gateway.wiring.wire({ target: body.target, mode: body.mode, model: body.model });
          return { body: { harness, harnesses: gateway.wiring.listTargets() } };
        }
        if (sub === '/harnesses/unwire' && request.method === 'POST') {
          const body = (request.body ?? {}) as { target?: WiringTargetId };
          if (!body?.target) return { status: 400, body: { error: '缺少目标 Harness 标识' } };
          const harness = await gateway.wiring.unwire(body.target);
          return { body: { harness, harnesses: gateway.wiring.listTargets() } };
        }
        return { status: 404, body: { error: '网关操作不存在' } };
      } catch (err) {
        return { status: 400, body: { error: err instanceof Error ? err.message : String(err) } };
      }
    }
    if (request.path === '/calls' && request.method === 'GET') {
      if (request.principal?.kind !== 'local') return { status: 403, body: { error: '调用明细仅在本机可用' } };
      const sinceRaw = request.query.since != null ? Number(request.query.since) : 0;
      const limitRaw = request.query.limit != null ? Number(request.query.limit) : 50_000;
      const sinceMs = Number.isFinite(sinceRaw) && sinceRaw > 0 ? sinceRaw : 0;
      const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(100_000, Math.floor(limitRaw)) : 50_000;
      const forceRefresh = request.query.force === '1' || request.query.force === 'true';
      return { headers: { 'Cache-Control': 'no-store' }, body: await usage.readModelCalls({ sinceMs, limit, forceRefresh }) };
    }
    if (request.path === '/log' && request.method === 'GET') {
      if (request.principal?.kind !== 'local') return { status: 403, body: { error: '用量日志仅在本机可用' } };
      const source = Number(request.query.source ?? 0);
      const before = request.query.before == null ? undefined : Number(request.query.before);
      if (!Number.isSafeInteger(source) || source < 0 || (before != null && (!Number.isSafeInteger(before) || before < 1))) {
        return { status: 400, body: { error: '无效的用量游标' } };
      }
      return { headers: { 'Cache-Control': 'no-store' }, body: await usage.readLog(source, before) };
    }
    if (request.path === '/local-usage' && request.method === 'GET') {
      return { body: await usage.readLocalUsage() };
    }
    if (request.path === '/accounts' && request.method === 'GET') {
      return { body: { accounts: await usage.collectAccountUsage({ forceRefresh: request.query.refresh === 'true', localOnly: request.query.local === 'true', preview: request.query.wait !== 'true' }) } };
    }
    if (request.path === '/policy' && ['GET', 'PUT'].includes(request.method)) {
      const manager = plugins?.();
      const selection = manager?.resolveServiceSelection(PEER_CONTRACTS.sessionFailover, {
        sessionId: request.query.sessionId, workspaceId: request.query.workspaceId,
      });
      const policy = selection?.status === 'ready'
        ? manager?.host.getServiceByInstance<FailoverContract>(selection.instanceId, PEER_CONTRACTS.sessionFailover)
        : undefined;
      if (!policy) return { status: 409, body: { error: '切换策略插件不可用' } };
      if (request.method === 'GET') return { body: { policy: await policy.getPolicy() } };
      const parsed = FailoverPolicySchema.safeParse(request.body);
      if (!parsed.success) return { status: 400, body: { error: parsed.error.message } };
      return { body: { policy: await policy.setPolicy(parsed.data) } };
    }
    return { status: 404, body: { error: '页面操作不存在' } };
  });
}

export function registerMcpPage(
  ctx: HostPluginContext,
  config: McpService,
  plugins?: () => PluginManager,
): void {
  ctx.routes?.register('/', async (request) => {
    if (request.path === '/servers' && request.method === 'GET') {
      return { body: { servers: await config.listAllServers(), presets: plugins?.().listActiveMcpPresets() ?? [] } };
    }
    if (request.path === '/pair/preview' && request.method === 'POST') {
      const headers = { 'cache-control': 'no-store' };
      const uri = (request.body as { uri?: unknown } | null)?.uri;
      if (typeof uri !== 'string') return { status: 400, headers, body: { error: 'Expected an MCP pairing invitation' } };
      try {
        const { endpoints, certFingerprintSha256 } = parseMcpPairInvitation(uri);
        return { headers, body: { endpoints, certFingerprintSha256 } };
      } catch {
        return { status: 400, headers, body: { error: 'Invalid HarnessMate MCP pairing invitation' } };
      }
    }
    if (request.path === '/servers' && request.method === 'POST') {
      const parsed = AddMcpServerRequestSchema.safeParse(request.body);
      if (!parsed.success || !parsed.data.targetHarnesses.every((id) => config.supports(id))) {
        return { status: 400, body: { error: 'MCP 配置或目标 CLI 无效' } };
      }
      return { body: await config.addServer(parsed.data) };
    }
    if (request.path === '/toggle' && request.method === 'PATCH') {
      const parsed = ToggleMcpServerRequestSchema.safeParse(request.body);
      if (!parsed.success || !config.supports(parsed.data.harnessId)) {
        return { status: 400, body: { error: 'MCP 启停参数无效' } };
      }
      return { body: { result: await config.toggleServer(parsed.data) } };
    }
    if (request.path === '/remove' && request.method === 'POST') {
      const parsed = ToggleMcpServerRequestSchema.omit({ enabled: true }).safeParse(request.body);
      if (!parsed.success || !config.supports(parsed.data.harnessId)) {
        return { status: 400, body: { error: 'MCP 删除参数无效' } };
      }
      return { body: { result: await config.removeServer(parsed.data.harnessId, parsed.data.name) } };
    }
    return { status: 404, body: { error: '页面操作不存在' } };
  });
}

import type { FastifyInstance } from 'fastify';
import {
  AGY_ACCOUNTS_CONTRACT, PEER_CONTRACTS, PluginApiError, isPeerContractName,
  isThirdPartyCustomServiceName, type ResolveServiceSelectionOptions,
} from '@harnessmate/plugin-api';
import type { PluginManager } from '../../plugins/plugin-manager.js';
import {
  isCallablePeerMethod, isHostHarnessOperation, isHostPrivateService, requiresResourcePeerAuthorization,
} from '../../plugin-host/service-access.js';
import { SessionDataClient } from '../../core/session-data-client.js';
import { getRequestPrincipal } from '../auth.js';

const remoteUiMethods = new Set(['getStatus', 'updateConfig', 'createPairing', 'listDevices', 'revokeDevice']);
const agyAccountsUiMethods = new Set([
  'getProviderInfo', 'listInstances', 'upsertInstance', 'deleteInstance',
  'getAuthState', 'startLogin', 'respondLogin', 'cancelLogin', 'logout',
]);

// A bound chat view only needs these operations on its session.
function isChatSessionCall(
  contract: string, method: string, args: unknown[], sessionId: unknown,
): boolean {
  if (typeof sessionId !== 'string' || !sessionId.trim()) return false;
  if (contract === PEER_CONTRACTS.sessionData && method === 'getStreamInfo') {
    return args.length === 0;
  }
  const sessionMethod = (contract === PEER_CONTRACTS.sessionData && (method === 'getSession' || method === 'listEvents'))
    || (contract === PEER_CONTRACTS.sessionRuntime && method === 'sendTurn');
  const input = args[0];
  return sessionMethod && args.length === 1 && !!input && typeof input === 'object'
    && (input as Record<string, unknown>).sessionId === sessionId;
}

// A composer may supply bytes, never a host path, another provider or a
// reader. Recheck the live run and grants after resolving session ownership.
async function canSaveAttachment(
  plugins: PluginManager, instanceId: string, runId: unknown,
  scope: ResolveServiceSelectionOptions, args: unknown[],
) {
  const input = args[0] as Record<string, unknown> | undefined;
  if (args.length !== 1 || !input || !scope.sessionId || !scope.workspaceId || scope.explicitInstanceId
    || input.sessionId !== scope.sessionId || input.workspaceId !== scope.workspaceId
    || Object.keys(input).some(k => !['sessionId', 'workspaceId', 'name', 'mimeType', 'base64'].includes(k))
    || typeof input.name !== 'string' || !input.name.trim() || input.name.length > 200 || /[\\/\x00-\x1f]/.test(input.name)
    || typeof input.mimeType !== 'string' || !/^[\w.+-]+\/[\w.+-]+$/.test(input.mimeType) || input.mimeType.length > 120
    || typeof input.base64 !== 'string' || !input.base64 || input.base64.length % 4 !== 0
    || Buffer.byteLength(input.base64, 'base64') > 16 * 1024 * 1024 || !/^[A-Za-z0-9+/]+={0,2}$/.test(input.base64)) return false;
  const session = await new SessionDataClient(plugins).getSession(scope.sessionId).catch(() => null);
  if (!session || session.workspaceId !== scope.workspaceId || session.status === 'archived' || session.importMode === 'mirror') return false;
  const pkg = plugins.getInstancePackageRoot(instanceId);
  const caller = plugins.listInstalled().find(p => (p.instanceId ?? p.id) === instanceId);
  return !!(caller && pkg && plugins.isInstanceEnabled(instanceId) && runId === (pkg.runId ?? pkg.digest)
    && caller.contributes?.slots?.some(s => s.slot === 'composer.actions' || s.slot === 'workspace.pages')
    && plugins.permissions?.isGranted(caller, 'session:read', session.workspaceId)
    && plugins.permissions.isGranted(caller, 'session:send', session.workspaceId));
}

/** Local page transport. The isolate-friendly bridge does not grant raw desktop resource access. */
export function registerUiServices(app: FastifyInstance, plugins: PluginManager): void {
  app.post('/api/v1/plugin-instances/:instanceId/services/call', async (request, reply) => {
    const { instanceId } = request.params as { instanceId: string };
    const body = request.body as Record<string, unknown> | null;
    const pkg = plugins.getInstancePackageRoot(instanceId);
    if (!body || !pkg || !plugins.isInstanceEnabled(instanceId)
      || body.runId !== (pkg.runId ?? pkg.digest)) {
      return reply.code(409).send({ code: 'E_STALE_RUN', error: '页面实例已停止或已更新' });
    }
    const contract = typeof body.contract === 'string' ? body.contract : '';
    const method = typeof body.method === 'string' ? body.method : '';
    const args = Array.isArray(body.args) ? body.args : [];
    if (!contract || !isCallablePeerMethod(method) || isHostPrivateService(contract) || isHostHarnessOperation(contract, method)) {
      return reply.code(400).send({ code: 'E_INVALID_INPUT', error: '需要公开契约与方法' });
    }
    const scope: ResolveServiceSelectionOptions = {
      callerInstanceId: instanceId,
      explicitInstanceId: typeof body.instanceId === 'string' ? body.instanceId : undefined,
      workspaceId: typeof body.workspaceId === 'string' ? body.workspaceId : undefined,
      sessionId: typeof body.sessionId === 'string' ? body.sessionId : undefined,
      // A page can discover an independent extension without a new host binding.
      // Keep explicit bindings and all platform resource authorization intact.
      allowSingleCandidate: body.allowSingleCandidate === true && !isPeerContractName(contract)
        && isThirdPartyCustomServiceName(contract) && !requiresResourcePeerAuthorization(contract),
      versionRange: typeof body.versionRange === 'string' ? body.versionRange : undefined,
    };
    const denyResource = () => reply.code(403).send({
      code: 'E_PERMISSION_DENIED', error: '该资源操作仅对受信任的本机桌面页面开放',
    });
    if (requiresResourcePeerAuthorization(contract)) {
      if (getRequestPrincipal(request)?.kind !== 'local') return denyResource();
      const trusted = plugins.isTrustedLocalUiCaller(instanceId);
      if (!trusted && contract === PEER_CONTRACTS.sessionAttachments) {
        if (method !== 'save' || !await canSaveAttachment(plugins, instanceId, body.runId, scope, args)) {
          return reply.code(403).send({ code: 'E_PERMISSION_DENIED', error: '请确认当前会话及插件的工作区读取、发送权限' });
        }
        scope.callerInstanceId = undefined;
      } else if (!trusted) {
        if (!isChatSessionCall(contract, method, args, scope.sessionId)) return denyResource();
        // Resolve the workspace from session ownership. Neither the caller nor its
        // supplied workspace/provider can override the active session bindings.
        const sessionScope = { sessionId: scope.sessionId, allowSingleCandidate: false };
        const chat = plugins.resolveServiceSelection(PEER_CONTRACTS.chatView, sessionScope);
        if (chat.status !== 'ready' || chat.instanceId !== instanceId) return denyResource();
        const target = plugins.resolveServiceSelection(contract, sessionScope);
        if (scope.explicitInstanceId && target.instanceId !== scope.explicitInstanceId) return denyResource();
        scope.callerInstanceId = undefined;
        scope.workspaceId = undefined;
        scope.explicitInstanceId = undefined;
      }
    }
    if (contract === PEER_CONTRACTS.remoteAccess) {
      if (body.instanceId !== instanceId || !remoteUiMethods.has(method)) {
        return reply.code(403).send({ code: 'E_PERMISSION_DENIED', error: '仅本机远程访问管理页可调用配对管理方法' });
      }
      reply.header('cache-control', 'no-store');
    }
    if (contract === AGY_ACCOUNTS_CONTRACT) {
      const caller = plugins.listInstalled().find((p) => (p.instanceId ?? p.id) === instanceId);
      const hasSettingsSlot = Boolean(caller?.contributes?.slots?.some((s) => s.slot === 'harness.settings'));
      if (getRequestPrincipal(request)?.kind !== 'local' || !hasSettingsSlot || !agyAccountsUiMethods.has(method)) {
        return reply.code(403).send({ code: 'E_PERMISSION_DENIED', error: '仅本机 AGY 设置视图可管理隔离账号' });
      }
      // Allow resolving the active single AGY accounts provider without requiring hardcoded instance IDs in UI bundles.
      if (!scope.explicitInstanceId) scope.allowSingleCandidate = true;
      reply.header('cache-control', 'no-store');
    }
    try {
      return await plugins.invokeServiceSelection(contract, method, args, scope);
    } catch (error) {
      return reply.code(error instanceof PluginApiError && error.code === 'E_PLUGIN_DISABLED' ? 409 : 400)
        .send({ code: error instanceof PluginApiError ? error.code : 'E_SERVICE_UNAVAILABLE',
          error: error instanceof Error ? error.message : String(error) });
    }
  });
}

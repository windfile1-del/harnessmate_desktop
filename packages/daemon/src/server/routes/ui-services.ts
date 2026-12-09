import type { FastifyInstance } from 'fastify';
import { PEER_CONTRACTS, PluginApiError } from '@harnessmate/plugin-api';
import type { PluginManager } from '../../plugins/plugin-manager.js';
import {
  isCallablePeerMethod, isHostHarnessOperation, isHostPrivateService, requiresResourcePeerAuthorization,
} from '../../plugin-host/service-access.js';
import { getRequestPrincipal } from '../auth.js';

const remoteUiMethods = new Set(['getStatus', 'updateConfig', 'createPairing', 'listDevices', 'revokeDevice']);

// The bundled chat view is an isolated UI, not a generally trusted resource caller.
// Keep its existing local browser workflow narrowly scoped to the current session.
function isDefaultChatSessionCall(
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
    const allowedLocalResourceCall = () => plugins.isTrustedLocalUiCaller(instanceId)
      || (plugins.isBundledDefaultChatUi(instanceId)
        && isDefaultChatSessionCall(contract, method, args, body.sessionId));
    if (requiresResourcePeerAuthorization(contract)
      && (getRequestPrincipal(request)?.kind !== 'local' || !allowedLocalResourceCall())) {
      return reply.code(403).send({ code: 'E_PERMISSION_DENIED', error: '该资源操作仅对受信任的本机桌面页面开放' });
    }
    if (contract === PEER_CONTRACTS.remoteAccess) {
      if (body.instanceId !== instanceId || !remoteUiMethods.has(method)) {
        return reply.code(403).send({ code: 'E_PERMISSION_DENIED', error: '仅本机远程访问管理页可调用配对管理方法' });
      }
      reply.header('cache-control', 'no-store');
    }
    try {
      return await plugins.invokeServiceSelection(contract, method,
        args, {
          callerInstanceId: instanceId,
          explicitInstanceId: typeof body.instanceId === 'string' ? body.instanceId : undefined,
          workspaceId: typeof body.workspaceId === 'string' ? body.workspaceId : undefined,
          sessionId: typeof body.sessionId === 'string' ? body.sessionId : undefined,
          allowSingleCandidate: false,
        });
    } catch (error) {
      return reply.code(error instanceof PluginApiError && error.code === 'E_PLUGIN_DISABLED' ? 409 : 400)
        .send({ code: error instanceof PluginApiError ? error.code : 'E_SERVICE_UNAVAILABLE',
          error: error instanceof Error ? error.message : String(error) });
    }
  });
}

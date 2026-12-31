import { randomBytes } from 'node:crypto';
import { PEER_CONTRACTS, PluginApiError, type PublicModelToolResult } from '@harnessmate/plugin-api';
import { ORCHESTRATOR_PLUGIN_ID } from '../../core/orchestrator-service.js';
import { SessionDataClient } from '../../core/session-data-client.js';
import type { SessionManager } from '../../core/session-manager.js';
import { modelToolsContract } from '../../plugin-host/builtin/harness-integration.js';
import type { HostPluginContext } from '../../plugin-host/runtime/lifecycle.js';
import { createDynamicFastifyAdapter } from '../../server/kernel-http-router.js';
import type { PluginToolLease } from '../plugin-capabilities.js';
import { registerPluginMcp } from '../plugin-mcp.js';
import { createInteractionRouter } from '../interaction/tools.js';
import type { PluginManager } from '../plugin-manager.js';
import { requireKernelRuntime } from './_kernel-runtime.js';

interface RequestBrokerFacade {
  cancelSession(sessionId: string, reason?: string, generation?: string): void;
  register(
    input: Record<string, unknown>,
    delivery: {
      deliver: (input: { decision: string; comment?: string | null }) => Promise<string>;
      release?: () => void;
    },
  ): unknown;
  recordExecution(id: string, outcome: 'succeeded' | 'failed'): void;
}

function listActiveRequestBrokers(plugins: PluginManager): RequestBrokerFacade[] {
  return plugins.host
    .listServiceProviders('runtime.requests.internal')
    .map((p) => plugins.host.getServiceByInstance<RequestBrokerFacade>(p.instanceId, 'runtime.requests.internal'))
    .filter((b): b is RequestBrokerFacade => Boolean(b));
}

function resolveRequestBroker(plugins: PluginManager, sessionId?: string): RequestBrokerFacade {
  const res = plugins.resolveServiceSelection(PEER_CONTRACTS.runtimeRequests, {
    sessionId,
    allowSingleCandidate: true,
  });
  if (res.status !== 'ready' || !res.instanceId) {
    throw new PluginApiError('E_SERVICE_UNAVAILABLE', `请求审批服务不可用 (${res.status})`);
  }
  const broker = plugins.host.getServiceByInstance<RequestBrokerFacade>(res.instanceId, 'runtime.requests.internal');
  if (!broker) {
    throw new PluginApiError('E_SERVICE_UNAVAILABLE', '请求审批服务未就绪');
  }
  return broker;
}

export function apply(ctx: HostPluginContext): void {
  const kernel = requireKernelRuntime(ctx, 'core.session-model-tools');
  if (!kernel.pluginCapabilities || !ctx.instanceId) return;
  const capabilities = kernel.pluginCapabilities;
  const dataClient = new SessionDataClient(kernel.pluginManager);

  const router = capabilities.createToolRouter(ctx.instanceId, {
    listLeaseTools: async (lease: PluginToolLease) => {
      if (!capabilities.isLeaseActive(lease)) return [];
      const session = await dataClient.getSession(lease.sessionId).catch(() => null);
      if (!session || session.harnessId !== lease.harnessId || session.status === 'archived') return [];
      return capabilities.filterAuthorizedLeaseTools(lease, { workspaceId: session.workspaceId });
    },
    invoke: async (lease: PluginToolLease, name: string, args: Record<string, unknown>) => {
      const session = await dataClient.getSession(lease.sessionId).catch(() => null);
      if (session?.status !== 'running' && session?.status !== 'awaiting_approval') {
        throw new Error('插件模型工具只在当前会话轮次中可用');
      }
      if (session.harnessId !== lease.harnessId) {
        throw new Error('插件工具未授权或版本已变更');
      }
      const allowedTools = capabilities.filterAuthorizedLeaseTools(lease, { workspaceId: session.workspaceId });
      const tool = allowedTools.find((entry) => entry.name === name);
      if (!tool) throw new Error('插件工具未授权或版本已变更');
      const manager=ctx.host?.get<SessionManager>('session.manager.internal');
      const boundTurnId=manager?.getModelToolActiveTurnId(session.id);
      if(manager&&!boundTurnId)throw new PluginApiError('E_STALE_RUN','当前模型轮次已结束');
      const current = async () => {
        const live = await dataClient.getSession(session.id).catch(()=>null);
        return (live?.status==='running'||live?.status==='awaiting_approval') &&
          live.harnessId===lease.harnessId && live.workspaceId===session.workspaceId &&
          (!manager || manager.getModelToolActiveTurnId(session.id)===boundTurnId) &&
          capabilities.isLeaseActive(lease) && capabilities.filterAuthorizedLeaseTools(lease,{workspaceId:session.workspaceId})
            .some(entry=>entry.name===tool.name&&entry.permission.digest===tool.permission.digest);
      };

      const broker = resolveRequestBroker(kernel.pluginManager, session.id);
      return await new Promise<PublicModelToolResult>((resolve, reject) => {
        const id = `appr_model_${randomBytes(8).toString('hex')}`;
        broker.register({
          workspaceId: session.workspaceId,
          approval: {
            id,
            sessionId: session.id,
            nativeRequestId: id,
            kind: 'mcp_tool_approval',
            toolName: tool.kind === 'isolated' ? tool.toolName : name,
            toolKind: tool.readOnly ? 'file_read' : 'mcp',
            summary: name,
            input: args,
            riskLevel: tool.readOnly ? 'low' : 'medium',
            supportedDecisions: ['allow_once', 'deny'],
            status: 'pending',
            createdAt: Date.now(),
            resolvedAt: null,
            decision: null,
            resolvedBy: null,
            comment: null,
          },
          origin: {
            providerInstanceId: lease.ownerInstanceId ?? session.harnessId,
            driverGeneration: lease.generation ?? 'local',
            nativeRequestId: id,
            turnId: boundTurnId ?? null,
            connectionId: 'model_tool',
          },
          deadlineAtMs: Date.now() + 120_000,
          idempotencyKey: id,
        }, {
          deliver: async (input) => {
            if (input.decision === 'deny') {
              reject(new PluginApiError('E_PERMISSION_DENIED', input.comment ?? '策略或用户拒绝工具请求'));
              return 'acknowledged';
            }
            if (!await current()) {
              reject(new PluginApiError('E_STALE_RUN', '会话工具授权已变更'));
              return 'unavailable';
            }
            try {
              const result = await capabilities.executeAuthorizedTool(tool, args, {
                sessionId: session.id,
                workspaceId: session.workspaceId,
              });
              // Do not return sensitive images/text to a retired driver, turn,
              // or permission scope after an asynchronous tool invocation.
              if (!await current()) throw new PluginApiError('E_STALE_RUN','工具授权或轮次已变更；结果未返回，动作可能已执行，请重新核实。');
              broker.recordExecution(id, typeof result !== 'string' && result.isError ? 'failed' : 'succeeded');
              resolve(result);
            } catch (error) {
              broker.recordExecution(id, 'failed');
              reject(error);
            }
            return 'acknowledged';
          },
          release: () => reject(new PluginApiError('E_STALE_RUN', '工具请求资源已释放')),
        });
      });
    },
    onLeaseReleased: (lease: PluginToolLease) => {
      if (lease.ownerInstanceId) {
        for (const broker of listActiveRequestBrokers(kernel.pluginManager)) {
          broker.cancelSession(lease.sessionId, 'model_tool_lease_released', lease.generation);
        }
      }
    },
  });

  const interactions = createInteractionRouter(kernel.pluginManager, dataClient);
  ctx.provide(modelToolsContract, Object.assign(router, { interactions }));
  ctx.effect(() => () => router.stop());

  if (ctx.http) {
    // MCP endpoint authenticates via its own per-turn lease bearer token and loopback check
    const dynamicApp = createDynamicFastifyAdapter(ctx.http, 'public');
    registerPluginMcp(dynamicApp, capabilities, {
      interactions,
      dataClient,
      pluginManager: kernel.pluginManager,
      registry: kernel.registry,
      getOrchestrator: () => ctx.host?.get<SessionManager>('session.manager.internal')?.getOrchestratorIfEnabled(),
      isOrchestratorEnabled: () => kernel.pluginManager.isPluginEnabled(ORCHESTRATOR_PLUGIN_ID),
      requestInteractionGrant: async ({ descriptor, sessionId, args }) => {
        const session = await dataClient.getSession(sessionId).catch(() => null);
        if (!session || session.status === 'archived' || session.permissionMode === 'plan' || session.importMode === 'mirror') {
          return false;
        }
        const broker = resolveRequestBroker(kernel.pluginManager, session.id);
        const label = descriptor.kind === 'windows' ? '电脑操作（选择并绑定单个 Windows 窗口）' : '侧栏浏览器（自动打开并操作网页）';
        const urlHint = descriptor.kind === 'web' && typeof args.url === 'string' ? `，目标：${args.url.slice(0, 160)}` : '';
        return await new Promise<boolean>((resolve) => {
          const id = `appr_inter_${randomBytes(8).toString('hex')}`;
          broker.register({
            workspaceId: session.workspaceId,
            approval: {
              id,
              sessionId: session.id,
              nativeRequestId: id,
              kind: 'mcp_tool_approval',
              toolName: descriptor.name,
              toolKind: 'mcp',
              summary: `申请启用${label}${urlHint}（仅需审批一次，最长 15 分钟内常规步骤免逐次审批；随时按 F8 或停止按钮撤销）`,
              input: args,
              riskLevel: 'medium',
              supportedDecisions: ['allow_once', 'deny'],
              status: 'pending',
              createdAt: Date.now(),
              resolvedAt: null,
              decision: null,
              resolvedBy: null,
              comment: null,
            },
            origin: {
              providerInstanceId: session.harnessId,
              driverGeneration: 'interaction-grant',
              nativeRequestId: id,
              turnId: null,
              connectionId: 'model_tool',
            },
            deadlineAtMs: Date.now() + 120_000,
            idempotencyKey: id,
          }, {
            deliver: async (input) => {
              broker.recordExecution(id, input.decision === 'deny' ? 'failed' : 'succeeded');
              resolve(input.decision !== 'deny');
              return 'acknowledged';
            },
            release: () => resolve(false),
          });
        });
      },
    });
  }
}

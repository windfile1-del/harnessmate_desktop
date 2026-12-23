import type { PluginManager } from '../plugin-manager.js';
import type { SessionDataClient } from '../../core/session-data-client.js';
import type { HudUpdate } from './provider.js';

export interface ActionTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  // Non-secret generation, changed on each arm. Never sent to the model.
  generation: string;
}
export interface ActionToolDescriptor {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  kind: 'web' | 'windows';
}
export interface Observation { text: string; jpeg?: string }
export interface InteractionProvider {
  describe(sessionId: string): ActionTool | undefined;
  describeDescriptor?(): ActionToolDescriptor;
  hasActiveGrant?(sessionId: string): boolean;
  wasRevoked?(sessionId: string): boolean;
  clearRevoked?(sessionId: string): void;
  grantFromApproval?(sessionId: string, rawArgs?: Record<string, unknown>): { grantId: string; generation: string; url?: string };
  waitUntilReady?(sessionId: string, timeoutMs: number, current: () => boolean): Promise<ActionTool | undefined>;
  updateHud?(sessionId: string, hud: HudUpdate): void;
  execute(sessionId: string, generation: string, args: unknown, current: () => boolean): Promise<Observation>;
}
export interface InteractionRouter {
  list(sessionId: string): ActionTool[];
  listAvailable(sessionId: string): Promise<ActionToolDescriptor[]>;
  findProviderByToolName(toolName: string): InteractionProvider | undefined;
  hasActiveGrant(sessionId: string, toolName: string): boolean;
  invoke(sessionId: string, harnessId: string, tool: ActionTool, args: unknown, current: () => boolean): Promise<Observation>;
  invokeWithGrant(
    sessionId: string,
    harnessId: string,
    toolName: string,
    args: Record<string, unknown>,
    current: () => boolean,
    requestGrant?: (info: { descriptor: ActionToolDescriptor; sessionId: string; args: Record<string, unknown> }) => Promise<boolean>,
  ): Promise<Observation>;
}

export function extractInteractionToolName(rawName: string | undefined): 'hm_web_use' | 'hm_computer_use' | null {
  if (!rawName) return null;
  const match = /\b(hm_web_use|hm_computer_use)\b/.exec(rawName);
  return match ? (match[1] as 'hm_web_use' | 'hm_computer_use') : null;
}

export function createInteractionRouter(plugins: PluginManager, data: SessionDataClient): InteractionRouter {
  const contract = 'session.interaction.internal';
  function allServices() {
    const map = new Map<string, { descriptor: ActionToolDescriptor; service: InteractionProvider }>();
    const conflicts = new Set<string>();
    for (const { instanceId } of plugins.host.listServiceProviders(contract)) {
      const service = plugins.host.getServiceByInstance<InteractionProvider>(instanceId, contract);
      const descriptor = service?.describeDescriptor?.();
      if (!service || !descriptor) continue;
      if (map.has(descriptor.name)) conflicts.add(descriptor.name);
      map.set(descriptor.name, { descriptor, service });
    }
    for (const name of conflicts) map.delete(name);
    return map;
  }
  function available(sessionId: string) {
    const providers = new Map<string, { tool: ActionTool; service: InteractionProvider }>();
    const conflicts = new Set<string>();
    for (const { instanceId } of plugins.host.listServiceProviders(contract)) {
      const service = plugins.host.getServiceByInstance<InteractionProvider>(instanceId, contract);
      const tool = service?.describe?.(sessionId);
      if (!tool || !service) continue;
      if (providers.has(tool.name)) conflicts.add(tool.name);
      providers.set(tool.name, { tool, service });
    }
    for (const name of conflicts) providers.delete(name);
    return providers;
  }
  return {
    list: sessionId => Array.from(available(sessionId).values(), item => item.tool),
    async listAvailable(sessionId) {
      const session = await data.getSession(sessionId).catch(() => null);
      if (!session || session.status === 'archived' || session.permissionMode === 'plan' || session.importMode === 'mirror') {
        return [];
      }
      return Array.from(allServices().values(), item => item.descriptor);
    },
    findProviderByToolName(toolName) {
      const normalized = extractInteractionToolName(toolName);
      if (!normalized) return undefined;
      return allServices().get(normalized)?.service;
    },
    hasActiveGrant(sessionId, toolName) {
      const normalized = extractInteractionToolName(toolName);
      if (!normalized) return false;
      const service = allServices().get(normalized)?.service;
      return Boolean(service?.hasActiveGrant?.(sessionId));
    },
    async invoke(sessionId, harnessId, tool, args, current) {
      const session = await data.getSession(sessionId);
      const match = available(sessionId).get(tool.name);
      if (!current() || !session || session.status !== 'running' || session.harnessId !== harnessId
        || session.permissionMode === 'plan' || session.importMode === 'mirror' || match?.tool.generation !== tool.generation) {
        throw new Error('会话、工具或授权已变更，请重新打开侧栏确认');
      }
      const result = await match.service.execute(sessionId, tool.generation, args, current);
      if (!current() || available(sessionId).get(tool.name)?.tool.generation !== tool.generation) throw new Error('操作授权已结束');
      return result;
    },
    async invokeWithGrant(sessionId, harnessId, toolName, args, current, requestGrant) {
      const session = await data.getSession(sessionId);
      if (!current() || !session || (session.status !== 'running' && session.status !== 'awaiting_approval') ||
          session.harnessId !== harnessId || session.permissionMode === 'plan' || session.importMode === 'mirror') {
        throw new Error('会话、工具或授权已变更，请重新打开侧栏确认');
      }
      const entry = allServices().get(toolName);
      if (!entry) throw new Error(`交互工具 ${toolName} 未启用`);
      let liveTool = entry.service.describe(sessionId);
      if (!liveTool) {
        if (entry.service.wasRevoked?.(sessionId) && !entry.service.hasActiveGrant?.(sessionId)) {
          throw new Error('操作授权已结束');
        }
        if (!entry.service.hasActiveGrant?.(sessionId)) {
          if (!requestGrant) throw new Error('需要先授权该交互工具');
          const approved = await requestGrant({ descriptor: entry.descriptor, sessionId, args });
          if (!approved || !current()) throw new Error('用户拒绝或取消了交互工具授权');
          entry.service.grantFromApproval?.(sessionId, args);
        }
        const timeoutMs = entry.descriptor.kind === 'windows' ? 60_000 : 12_000;
        liveTool = await entry.service.waitUntilReady?.(sessionId, timeoutMs, current);
        if (!liveTool) {
          throw new Error(
            entry.descriptor.kind === 'windows'
              ? '未完成目标窗口选择或授权已取消'
              : '侧栏浏览器尚未就绪，请稍后重试',
          );
        }
      }
      const result = await entry.service.execute(sessionId, liveTool.generation, args, current);
      if (!current() || available(sessionId).get(toolName)?.tool.generation !== liveTool.generation) {
        throw new Error('操作授权已结束');
      }
      return result;
    },
  };
}

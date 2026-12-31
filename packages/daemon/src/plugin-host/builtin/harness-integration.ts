import { PEER_CONTRACTS, type ResolveServiceSelectionOptions, type PublicModelToolResult } from '@harnessmate/plugin-api';
import type { HarnessInfo, Session } from '@harnessmate/protocol';
import type { FailoverCoordinator, classifyTerminalFailure } from '../../core/failover-service.js';
import type { McpService } from '../../core/mcp-service.js';
import type { UsageService } from '../../core/usage-service.js';
import type { PluginCapabilities, PluginToolLease, ToolDescriptor } from '../../plugins/plugin-capabilities.js';
import type { PluginManager } from '../../plugins/plugin-manager.js';

export const usageContract = PEER_CONTRACTS.harnessUsage;
export const modelCatalogContract = PEER_CONTRACTS.harnessModelCatalog;
export const failoverContract = PEER_CONTRACTS.sessionFailover;
export const mcpConfigContract = PEER_CONTRACTS.harnessMcpConfig;
export const modelToolsContract = PEER_CONTRACTS.sessionModelTools;
export const modelToolsPluginId = 'core.session-model-tools';

export interface ModelCatalog {
  listModels(input: { harnessInstanceId: string; sessionId?: string; refresh?: boolean }): Promise<
    Pick<HarnessInfo, 'models' | 'defaultModelId' | 'health' | 'healthMessage'> | null
  >;
}

export type UsageContract = Pick<UsageService, 'collectInstanceUsage' | 'invalidateCache' | 'getKnownBillingTier'> & {
  listAccounts: UsageService['collectAccountUsage'];
};

export type FailoverContract = Pick<FailoverCoordinator, 'getPolicy' | 'setPolicy' | 'recordFailure' | 'retryInput'> & {
  classify: typeof classifyTerminalFailure;
  recommend(input: { sessionId: string; failedInstanceId: string; failureClass: string }): ReturnType<FailoverCoordinator['recommendFailover']>;
};

export type McpConfigContract = {
  list: McpService['listAllServers'];
  add: McpService['addServer'];
  toggle: McpService['toggleServer'];
  remove: McpService['removeServer'];
};

export function selectedHarnessService<T>(
  plugins: PluginManager,
  contract: string,
  scope?: ResolveServiceSelectionOptions,
): T | undefined {
  const selection = plugins.resolveServiceSelection(contract, scope);
  if (selection.status !== 'ready') return undefined;
  return plugins.host.getServiceByInstance<T>(selection.instanceId, contract);
}

export function invalidateAccountUsage(plugins: PluginManager, instanceId: string): void {
  for (const provider of plugins.host.listServiceProviders(usageContract)) {
    plugins.host.getServiceByInstance<UsageContract>(provider.instanceId, usageContract)?.invalidateCache?.(instanceId);
  }
}

export interface ModelToolRouter {
  readonly interactions?: import('../../plugins/interaction/tools.js').InteractionRouter;
  readonly instanceId: string;
  readonly generation: string;
  list(session: Session): ToolDescriptor[];
  listLeaseTools?(lease: PluginToolLease): Promise<ToolDescriptor[]> | ToolDescriptor[];
  prepareLease(session: Session, harnessId: string, tools: ToolDescriptor[], isHarnessCurrent: () => boolean): ReturnType<PluginCapabilities['openLease']>;
  invoke(lease: PluginToolLease, name: string, args: Record<string, unknown>): Promise<PublicModelToolResult>;
  release(lease: PluginToolLease): void;
}

import { createHash, randomBytes } from 'node:crypto';
import { PEER_CONTRACTS, PluginApiError, type SessionDataServiceV1 } from '@harnessmate/plugin-api';
import type { InstalledPluginInfo, PluginAction, PluginPermission, PluginProgram, Session, SetPluginPermissionRequest } from '@harnessmate/protocol';
import type { PluginMcpConnection } from '../harnesses/types.js';
import { GLOBAL_WORKSPACE_SCOPE, PluginPermissionService } from '../plugin-host/permissions/permissions.js';
import type { ModelToolRouter } from '../plugin-host/builtin/harness-integration.js';
import type { PluginManager } from './plugin-manager.js';
import { pluginTextLimit, runPluginProgram } from './plugin-program.js';

export type ToolDescriptor =
  | {
      kind: 'program';
      name: string;
      description: string;
      readOnly: boolean;
      inputSchema: Record<string, unknown>;
      permission: PluginPermission;
      program: PluginProgram;
    }
  | {
      kind: 'isolated';
      name: string;
      description: string;
      readOnly: boolean;
      inputSchema: Record<string, unknown>;
      pluginId: string;
      instanceId: string;
      packageDigest: string;
      runId: string;
      toolName: string;
      permission: PluginPermission;
    };

export interface PluginToolLease {
  interactions?: import('./interaction/tools.js').ActionTool[];
  interactionCurrent?: () => boolean;
  readonly sessionId: string;
  readonly workspaceId: string;
  readonly harnessId: string;
  readonly connection: PluginMcpConnection;
  readonly tools: ToolDescriptor[];
  readonly ownerInstanceId?: string;
  readonly generation?: string;
  readonly isHarnessCurrent?: () => boolean;
  discovered?: boolean;
  release(): void;
}

export interface ModelToolRouterOrchestrator {
  listLeaseTools?(lease: PluginToolLease): Promise<ToolDescriptor[]> | ToolDescriptor[];
  invoke(lease: PluginToolLease, name: string, args: Record<string, unknown>): Promise<string>;
  onLeaseReleased?(lease: PluginToolLease): void;
}

function makeMcpToolName(pluginId: string, toolId: string): string {
  const prefix = createHash('sha256').update(pluginId).digest('hex').slice(0, 12);
  // Keep the identifier within 64 characters after Claude adds the MCP server prefix.
  const suffix = toolId.length <= 16 ? toolId
    : `${toolId.slice(0, 7)}_${createHash('sha256').update(toolId).digest('hex').slice(0, 8)}`;
  return `hm_${prefix}_${suffix}`;
}

export class PluginCapabilities {
  private readonly leases = new Map<string, PluginToolLease>();
  private readonly routerGenerations = new Map<string, string>();
  readonly permissions: PluginPermissionService;

  constructor(
    private readonly plugins: PluginManager,
    private readonly getMcpUrl: () => string,
    permissions?: PluginPermissionService,
  ) {
    const resolved = permissions ?? plugins.permissions;
    if (!resolved) {
      throw new PluginApiError('E_SERVICE_UNAVAILABLE', 'PluginPermissionService unavailable');
    }
    this.permissions = resolved;
  }

  /**
   * Generic kernel tool-router registration & lease lifecycle binding.
   * Session/driver/approval orchestration is supplied by the owning plugin (e.g. `core.session-model-tools`).
   */
  createToolRouter(instanceId: string, orchestrator?: ModelToolRouterOrchestrator): ModelToolRouter & { stop(): void } {
    const generation = randomBytes(16).toString('hex');
    this.routerGenerations.set(instanceId, generation);
    return {
      instanceId,
      generation,
      list: this.getTools.bind(this),
      listLeaseTools: (lease: PluginToolLease) =>
        orchestrator?.listLeaseTools
          ? orchestrator.listLeaseTools(lease)
          : this.filterAuthorizedLeaseTools(lease, { workspaceId: lease.workspaceId }),
      prepareLease: (session: Session, harnessId: string, tools: ToolDescriptor[], isHarnessCurrent: () => boolean) =>
        this.openLease(session, harnessId, tools, {
          instanceId,
          generation,
          isHarnessCurrent,
          onRelease: orchestrator?.onLeaseReleased,
        }),
      invoke: (lease: PluginToolLease, name: string, args: Record<string, unknown>) => {
        if (orchestrator) {
          return orchestrator.invoke(lease, name, args);
        }
        return this.invokeDirectAuthorizedTool(lease, name, args);
      },
      release: (lease: PluginToolLease) => lease.release(),
      stop: () => {
        if (this.routerGenerations.get(instanceId) === generation) this.routerGenerations.delete(instanceId);
        for (const lease of [...this.leases.values()]) {
          if (lease.ownerInstanceId === instanceId && lease.generation === generation) lease.release();
        }
      },
    };
  }

  private packageContributions(activeOnly: boolean) {
    const packages = new Map<string, InstalledPluginInfo>();
    for (const plugin of this.plugins.listInstalled()) {
      if (activeOnly && !this.plugins.isInstanceEnabled(plugin.instanceId ?? plugin.id)) continue;
      if (!packages.has(plugin.id)) packages.set(plugin.id, plugin);
    }
    return [...packages.values()];
  }

  listPermissions(workspaceId: string, pluginId?: string): PluginPermission[] {
    return this.packageContributions(false)
      .filter((plugin) => !pluginId || plugin.id === pluginId)
      .flatMap((plugin) => this.permissions.resolveForPlugin(plugin, workspaceId));
  }

  async setPermission(pluginId: string, request: SetPluginPermissionRequest): Promise<PluginPermission[]> {
    const plugin = this.plugins.listInstalled().find(({ id }) => id === pluginId);
    if (!plugin) throw new Error('插件不存在');
    let workspaceVerified = request.workspaceId === GLOBAL_WORKSPACE_SCOPE;
    if (!workspaceVerified) {
      for (const prov of this.plugins.host.listServiceProviders(PEER_CONTRACTS.sessionData)) {
        const svc = this.plugins.host.getServiceByInstance<SessionDataServiceV1>(prov.instanceId, PEER_CONTRACTS.sessionData);
        if (!svc?.getWorkspace) continue;
        try {
          const res = await svc.getWorkspace({ workspaceId: request.workspaceId });
          if (res.ok && res.value.workspace) {
            workspaceVerified = true;
            break;
          }
        } catch {
          // ignore provider lookup failure
        }
      }
    }
    const updated = this.permissions.setPermission(plugin, request, { workspaceVerified });
    if (request.capability.startsWith('service:provide:')) {
      await this.plugins.reconcilePermissionsChange(pluginId);
    }
    return updated;
  }

  listActions(session: Pick<Session, 'workspaceId'>) {
    return this.packageContributions(true).filter((plugin) => plugin.packageDigest)
      .flatMap((plugin) => (plugin.contributes.actions ?? []).map((action) => ({
        plugin,
        action,
        granted: this.permissions.isGranted(plugin, `action:${action.command}`, session.workspaceId),
      })));
  }

  executeProgramAction(plugin: InstalledPluginInfo, action: Extract<PluginAction, { kind: 'program' }>, text: string): string {
    const program = plugin.contributes.programs?.find(({ id }) => id === action.program);
    if (!program) throw new Error('插件处理程序不存在');
    return runPluginProgram(program, text);
  }

  getTools(session: Pick<Session, 'workspaceId'>): ToolDescriptor[] {
    const descriptors: ToolDescriptor[] = [];
    const approved = this.listPermissions(session.workspaceId);

    for (const plugin of this.packageContributions(true)) {
      for (const program of plugin.contributes.programs ?? []) {
        const permission = approved.find(
          (item) => item.granted && item.pluginId === plugin.id && item.capability === `tool:${program.id}`,
        );
        if (!permission) continue;
        descriptors.push({
          kind: 'program',
          name: makeMcpToolName(plugin.id, program.id),
          description: program.description,
          readOnly: true,
          inputSchema: {
            type: 'object',
            properties: { text: { type: 'string', maxLength: pluginTextLimit } },
            required: ['text'],
            additionalProperties: false,
          },
          permission,
          program,
        });
      }
    }

    // Built-in packages have no persisted grants. Expose explicitly declared
    // model tools through the same versioned lease and session approval broker.
    for (const plugin of this.packageContributions(true)) {
      if (plugin.builtin && plugin.packageDigest && plugin.permissions?.includes('tools:model')) {
        approved.push({pluginId:plugin.id,pluginName:plugin.name,digest:plugin.packageDigest,
          capability:'tools:model',granted:true,scope:'workspace',risk:'medium',description:'会话工具'});
      }
    }
    for (const isolatedTool of this.plugins.isolated?.listTools(session.workspaceId) ?? []) {
      const permission = approved.find(
        (item) => item.granted && item.pluginId === isolatedTool.pluginId && item.capability === 'tools:model',
      );
      if (!permission) continue;
      descriptors.push({
        kind: 'isolated',
        name: isolatedTool.name==='plugin_project' && this.plugins.resolveServiceSelection('developer.tools.v1',
          {workspaceId:session.workspaceId,allowSingleCandidate:true}).instanceId===isolatedTool.instanceId
          ? 'hm_plugin_project' : makeMcpToolName(isolatedTool.instanceId, isolatedTool.name),
        description: isolatedTool.description,
        readOnly: Boolean(isolatedTool.readOnly),
        inputSchema: isolatedTool.inputSchema,
        pluginId: isolatedTool.pluginId,
        instanceId: isolatedTool.instanceId,
        packageDigest: isolatedTool.packageDigest,
        runId: isolatedTool.runId,
        toolName: isolatedTool.name,
        permission,
      });
    }

    return descriptors.sort((a, b) => a.name.localeCompare(b.name));
  }

  openLease(
    session: Pick<Session, 'id' | 'workspaceId'>,
    harnessId: string,
    tools: ToolDescriptor[],
    owner?: {
      instanceId: string;
      generation: string;
      isHarnessCurrent: () => boolean;
      onRelease?: (lease: PluginToolLease) => void;
    },
  ): PluginToolLease {
    if (owner && this.routerGenerations.get(owner.instanceId) !== owner.generation) {
      throw new PluginApiError('E_STALE_RUN', '会话工具实例已停止');
    }
    const token = randomBytes(32).toString('base64url');
    const lease: PluginToolLease = {
      sessionId: session.id,
      workspaceId: session.workspaceId,
      harnessId,
      tools,
      connection: { url: this.getMcpUrl(), token },
      ownerInstanceId: owner?.instanceId,
      generation: owner?.generation,
      isHarnessCurrent: owner?.isHarnessCurrent,
      release: () => {
        if (!this.leases.delete(token)) return;
        owner?.onRelease?.(lease);
      },
    };
    this.leases.set(token, lease);
    return lease;
  }

  getLease(authorization: string | undefined): PluginToolLease | undefined {
    const lease = authorization?.startsWith('Bearer ') ? this.leases.get(authorization.slice(7)) : undefined;
    return lease && this.isLeaseActive(lease) ? lease : undefined;
  }

  isLeaseActive(lease: PluginToolLease): boolean {
    if (this.leases.get(lease.connection.token) !== lease) return false;
    if (lease.isHarnessCurrent && !lease.isHarnessCurrent()) return false;
    if (!lease.ownerInstanceId) return true;
    if (this.routerGenerations.get(lease.ownerInstanceId) !== lease.generation) return false;
    if (!this.plugins.resolveServiceSelection) return true;
    const selection = this.plugins.resolveServiceSelection(PEER_CONTRACTS.sessionModelTools, { sessionId: lease.sessionId });
    return selection.status === 'ready' && selection.instanceId === lease.ownerInstanceId;
  }

  /**
   * Generic lease tool authorization filter (checks active lease + current permissions/digests/runId).
   */
  filterAuthorizedLeaseTools(
    lease: PluginToolLease,
    scope: Pick<Session, 'workspaceId'>,
    currentTools?: readonly ToolDescriptor[],
  ): ToolDescriptor[] {
    if (!this.isLeaseActive(lease)) return [];
    const current = currentTools ?? this.getTools(scope);
    return lease.tools.filter((tool) => current.some((candidate) => {
      if (candidate.kind !== tool.kind) return false;
      if (candidate.name !== tool.name) return false;
      if (candidate.permission.pluginId !== tool.permission.pluginId ||
          candidate.permission.capability !== tool.permission.capability ||
          candidate.permission.digest !== tool.permission.digest) return false;
      if (candidate.kind === 'isolated' && tool.kind === 'isolated') {
        return candidate.instanceId === tool.instanceId && candidate.runId === tool.runId && candidate.toolName === tool.toolName;
      }
      return true;
    }));
  }

  /**
   * Generic execution primitive for an already-authorized tool descriptor.
   */
  async executeAuthorizedTool(
    tool: ToolDescriptor,
    args: Record<string, unknown>,
    context: { sessionId: string; workspaceId: string },
  ): Promise<string> {
    if (tool.kind === 'program') {
      const text = typeof args.text === 'string' && args.text.length <= pluginTextLimit ? args.text : null;
      if (text === null) throw new Error('Invalid tool arguments');
      return await runPluginProgram(tool.program, text);
    }
    if (!this.plugins.isolated) throw new Error('隔离插件运行时不可用');
    return await this.plugins.isolated.invokeTool(
      tool.pluginId,
      tool.runId,
      tool.toolName,
      args,
      context,
      tool.instanceId,
    );
  }

  async listLeaseTools(lease: PluginToolLease): Promise<ToolDescriptor[]> {
    if (!this.isLeaseActive(lease)) return [];
    const router = this.getLeaseRouter(lease);
    if (router?.listLeaseTools) {
      return await router.listLeaseTools(lease);
    }
    return this.filterAuthorizedLeaseTools(lease, { workspaceId: lease.workspaceId });
  }

  private getLeaseRouter(lease: PluginToolLease): ModelToolRouter | undefined {
    if (!lease.ownerInstanceId) return undefined;
    return this.plugins.host.getServiceByInstance<ModelToolRouter>(lease.ownerInstanceId, PEER_CONTRACTS.sessionModelTools);
  }

  async dispatchLeaseTool(lease: PluginToolLease, name: string, args: Record<string, unknown>): Promise<string> {
    if (!this.isLeaseActive(lease)) throw new PluginApiError('E_STALE_RUN', '会话工具租约已失效');
    if (!lease.ownerInstanceId) return this.invokeDirectAuthorizedTool(lease, name, args);
    const router = this.getLeaseRouter(lease);
    if (!router || router.generation !== lease.generation) {
      throw new PluginApiError('E_STALE_RUN', '会话工具实例已换代');
    }
    return router.invoke(lease, name, args);
  }

  private async invokeDirectAuthorizedTool(
    lease: PluginToolLease,
    name: string,
    args: Record<string, unknown>,
  ): Promise<string> {
    const tool = this.filterAuthorizedLeaseTools(lease, { workspaceId: lease.workspaceId }).find(
      (entry) => entry.name === name,
    );
    if (!tool) throw new Error('插件工具未授权或版本已变更');
    return this.executeAuthorizedTool(tool, args, {
      sessionId: lease.sessionId,
      workspaceId: lease.workspaceId,
    });
  }
}

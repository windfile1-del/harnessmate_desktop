import { activeRequestBrokers, getRequestBroker } from '../plugins/requests-default/index.js';
import crypto from 'node:crypto';
import type {
  ApprovalDecision,
  ApprovalRequest,
  CanonicalEvent,
  Session,
  TerminalContextChip,
} from '@harnessmate/protocol';
import {
  AGY_RUNTIME_CONTRACT,
  HARNESS_DRIVER_CONTRACT,
  PluginApiError,
  type AgyRuntimeBindingDto,
} from '@harnessmate/plugin-api';
import type { KernelResourceOwnerStore } from '../db/kernel-db.js';
import {
  AgyConsumerProvenanceError,
  assertAgyConsumerProvenance,
  isVerifiedAgyDispatchProvenance,
  type AgyDispatchProvenance,
} from '../harnesses/agy/native/wiring/provenance.js';
import type { NativeTurnSettlementSink } from '../harnesses/agy/native/wiring/types.js';
import type { HarnessRegistry } from '../harnesses/registry.js';
import type { AdapterSessionConfig, HarnessAdapter } from '../harnesses/types.js';
import {
  AGY_RUNTIME_INTERNAL_SERVICE,
  type AgyRuntimeInternalHandle,
} from '../plugins/harness-agy-default/index.js';
import {
  recordAgyRuntimeOwner,
  resolveOptionalAgyRuntimeProvider,
} from './agy-peer-router.js';
import {
  failoverContract,
  modelToolsContract,
  selectedHarnessService,
  type FailoverContract,
  type ModelToolRouter,
} from '../plugin-host/builtin/harness-integration.js';
import { sessionPluginEvent } from '../plugin-host/runtime/events.js';
import type { PluginCapabilities, PluginToolLease } from '../plugins/plugin-capabilities.js';
import type { PluginManager } from '../plugins/plugin-manager.js';
import type { ApprovalCenterService } from './approval-center-service.js';
import type { ContextCompiler } from './context-compiler.js';
import type { DaemonEventBus } from './event-bus.js';
import { isReadOnlySubagent, ORCHESTRATOR_PLUGIN_ID, type OrchestratorService } from './orchestrator-service.js';
import { stripAnsiAndClip } from './terminal-workspace-service.js';
import type {
  CollaborationBridgePort,
  NativeRuntimePort,
  RuntimeDriverPort,
  RuntimeRequestPort,
} from './runtime-ports.js';
import type { TaskLedgerService } from './task-ledger-service.js';
import { canUseNativeBinding, recordDriverOwner, recordNativeBindingOwner, resolveDriverForScope } from './driver-peer-router.js';
import {
  resolveOptionalSessionHandoffProvider,
  resolveOptionalSessionOrchestrationProvider,
} from './collaboration-peer-router.js';
import { resolveGitCheckpointProvider, unwrapPeerServiceResult } from './w1-service-helpers.js';

export interface HostRuntimePortDeps {
  store: KernelResourceOwnerStore;
  registry: HarnessRegistry;
  eventBus: DaemonEventBus;
  getPluginManager: () => PluginManager;
  getPluginCapabilities?: () => PluginCapabilities | undefined;
  getOrchestrator?: () => OrchestratorService | undefined;
  onAttachCompressorHooks?: () => void;
}

export function createHostRuntimePorts(deps: HostRuntimePortDeps): {
  driverPort: RuntimeDriverPort;
  nativePort: NativeRuntimePort;
  requestPort: RuntimeRequestPort;
  collabPort: CollaborationBridgePort;
} {
  let pendingSettlementSink: NativeTurnSettlementSink | null = null;

  const resolveActiveAgyInternal = (scope?: {
    sessionId?: string;
    workspaceId?: string;
    driverProviderInstanceId?: string | null;
  }): AgyRuntimeInternalHandle | undefined => {
    const pm = deps.getPluginManager();
    const resolved = resolveOptionalAgyRuntimeProvider(pm, {
      sessionId: scope?.sessionId,
      workspaceId: scope?.workspaceId,
      driverProviderInstanceId: scope?.driverProviderInstanceId,
      store: deps.store,
      allowSingleCandidate: true,
    });
    if (!resolved) return undefined;
    const handle = pm.host.getServiceByInstance<AgyRuntimeInternalHandle>(
      resolved.instanceId,
      AGY_RUNTIME_INTERNAL_SERVICE,
    );
    if (handle && pendingSettlementSink) {
      handle.bindTurnSettlementSink(pendingSettlementSink);
    }
    return handle;
  };

  const driverPort: RuntimeDriverPort = {
    canUseNativeBinding: (sessionId, harnessId, providerId, currentHarnessId) =>
      canUseNativeBinding(deps.store, deps.registry, sessionId, harnessId, providerId, currentHarnessId),
    recordNativeBindingOwner: (sessionId, harnessId, providerId, workspaceId) =>
      recordNativeBindingOwner(deps.store, sessionId, harnessId, providerId, workspaceId),
    recordSessionDriverOwner: (sessionId, providerId, workspaceId) => {
      if (providerId) recordDriverOwner(deps.store, sessionId, providerId, workspaceId);
      else deps.store.deleteResourceOwner('session', sessionId, HARNESS_DRIVER_CONTRACT);
    },
    getAdapter(harnessId, scope) {
      try {
        return resolveDriverForScope(deps.getPluginManager(), deps.registry, {
          harnessId,
          sessionId: scope?.sessionId,
          workspaceId: scope?.workspaceId,
          currentHarnessId: scope?.currentHarnessId,
          driverProviderInstanceId: scope?.driverProviderInstanceId,
          store: deps.store,
        }).adapter;
      } catch (err) {
        if (scope?.driverProviderInstanceId || scope?.currentHarnessId === harnessId ||
            (err instanceof PluginApiError && err.code === 'E_PLUGIN_DISABLED')) throw err;
        // An unregistered optional target is unavailable, not an instruction
        // to retry an explicit provider selection against the global default.
        return undefined;
      }
    },
    assertDispatchTarget(instanceId, fallbackKind, provenance?: AgyDispatchProvenance, scope?) {
      let adapter = deps.registry.get(instanceId);
      let resolvedProviderInstanceId = scope?.driverProviderInstanceId ?? adapter?.providerInstanceId;
      try {
        const resolved = resolveDriverForScope(deps.getPluginManager(), deps.registry, {
          harnessId: instanceId,
          sessionId: scope?.sessionId,
          workspaceId: scope?.workspaceId,
          currentHarnessId: scope?.currentHarnessId,
          driverProviderInstanceId: scope?.driverProviderInstanceId,
          store: deps.store,
        });
        adapter = resolved.adapter;
        resolvedProviderInstanceId = resolved.providerInstanceId ?? resolvedProviderInstanceId;
      } catch (err) {
        if (scope?.driverProviderInstanceId || scope?.currentHarnessId === instanceId ||
            (err instanceof PluginApiError && err.code === 'E_PLUGIN_DISABLED')) throw err;
      }
      const driverId = adapter?.driverId ?? adapter?.kind ?? fallbackKind;
      if (driverId !== 'agy') return;

      // Delegate product provenance policy to the owning AGY plugin instance (no vendor instanceof in kernel).
      const pm = deps.getPluginManager();
      const internal = resolvedProviderInstanceId
        ? pm.host.getServiceByInstance<AgyRuntimeInternalHandle>(
            resolvedProviderInstanceId,
            AGY_RUNTIME_INTERNAL_SERVICE,
          )
        : resolveActiveAgyInternal({ ...scope, driverProviderInstanceId: resolvedProviderInstanceId });
      if (internal) {
        if (internal.provenancePolicy === 'permissive') return;
        const ownedAdapter = internal.getAdapterByHarnessId(instanceId);
        assertAgyConsumerProvenance(
          {
            instanceId,
            driverId,
            profile: ownedAdapter?.getProfile() ?? null,
          },
          provenance,
        );
        return;
      }
      // External AGY driver plugins (e.g. agy-driver-lite) define their own policy; kernel only verifies host provenance if sealed.
      if (resolvedProviderInstanceId && resolvedProviderInstanceId !== 'harness-agy') {
        return;
      }
      // Unowned/mock legacy AGY adapter fallback (e.g. unit tests registering a custom mock AGY adapter directly)
      if (!isVerifiedAgyDispatchProvenance(provenance)) {
        assertAgyConsumerProvenance({ instanceId, driverId, profile: null }, provenance);
      } else {
        assertAgyConsumerProvenance({ instanceId, driverId, profile: null }, provenance);
      }
    },
    async openSession(harnessId, config: AdapterSessionConfig, scope) {
      const resolved = resolveDriverForScope(deps.getPluginManager(), deps.registry, {
        harnessId,
        sessionId: scope?.sessionId,
        workspaceId: scope?.workspaceId,
        currentHarnessId: scope?.currentHarnessId,
        driverProviderInstanceId: scope?.driverProviderInstanceId,
        store: deps.store,
      });
      return resolved.adapter.createSession(config);
    },
  };

  const nativePort: NativeRuntimePort = {
    isEnabled: (scope) => Boolean(resolveActiveAgyInternal(scope)?.nativeRegistry.getFeatureFlags().enabled),
    isNativeLifecycleEnabled: (scope) => {
      const flags = resolveActiveAgyInternal(scope)?.nativeRegistry.getFeatureFlags();
      return Boolean(flags?.enabled && flags.nativeLifecycle);
    },
    hasCancelHook: (scope) => Boolean(resolveActiveAgyInternal(scope)?.nativeRegistry.getLifecyclePort()?.onCancelRequested),
    isNativePermissionsEnabled: (scope) => {
      const flags = resolveActiveAgyInternal(scope)?.nativeRegistry.getFeatureFlags();
      return Boolean(flags?.enabled && flags.nativePermissions);
    },
    isObservatoryTapEnabled: (scope) => Boolean(resolveActiveAgyInternal(scope)?.nativeRegistry.getFeatureFlags().observatoryTap),
    isSchemaCompatible: (scope) => Boolean(resolveActiveAgyInternal(scope)?.nativeRegistry.getSchemaStatus().compatible),
    prepareSessionBinding({ sessionId, workspaceId, instanceId, driverProviderInstanceId, sourceRef }) {
      const internal = resolveActiveAgyInternal({ sessionId, workspaceId, driverProviderInstanceId });
      if (!internal || !internal.isAccepting()) return null;
      const nativeRegistry = internal.nativeRegistry;
      const storedBinding = nativeRegistry.ensureRuntimeBinding({
        sessionId,
        instanceId,
        profileRef: instanceId,
        sourceRef,
        advanceGeneration: true,
        status: 'attached',
      });
      nativeRegistry.persistence.upsertProviderMapping({
        runtimeId: storedBinding.runtimeId,
        driverProviderInstanceId: driverProviderInstanceId ?? internal.instanceId,
        runtimeProviderInstanceId: internal.instanceId,
        runtimeRunId: internal.runId,
        profileInstanceId: instanceId,
        harnessId: instanceId,
      });
      recordAgyRuntimeOwner(deps.store, sessionId, internal.instanceId, workspaceId);
      const binding = {
        runtimeId: storedBinding.runtimeId,
        sessionId: storedBinding.sessionId,
        instanceId: storedBinding.instanceId,
        generation: storedBinding.generation,
      };
      const bindingDto: AgyRuntimeBindingDto = {
        ...binding,
        driverProviderInstanceId: driverProviderInstanceId ?? internal.instanceId,
        runtimeProviderInstanceId: internal.instanceId,
        runtimeRunId: internal.runId,
        bindingRevision: storedBinding.bindingRevision,
      };
      return {
        binding,
        bindingDto,
        bindingRef: `agy-binding:${internal.instanceId}:${internal.runId}:${binding.runtimeId}:${binding.generation}`,
        providerInstanceId: internal.instanceId,
        hooks: nativeRegistry.createAdapterRuntimeHooks(binding),
      };
    },
    createObservatoryHooks(sessionId, harnessId, scope) {
      return resolveActiveAgyInternal({ ...scope, sessionId })?.createObservatoryHooks(sessionId, harnessId);
    },
    notifyReconnect(binding, mode, scope) {
      resolveActiveAgyInternal({ ...scope, sessionId: binding.sessionId })?.nativeRegistry.notifyReconnect(binding, mode);
    },
    notifyCancelRequested(binding, scope) {
      resolveActiveAgyInternal({ ...scope, sessionId: binding.sessionId })?.nativeRegistry.notifyCancelRequested(binding);
    },
    decideTurnSettlement(turnId, binding, scope) {
      const internal = resolveActiveAgyInternal({ ...scope, sessionId: binding?.sessionId });
      return internal?.nativeRegistry.decideTurnSettlement(turnId, binding) ?? null;
    },
    async decideTurnSettlementDto(turnId, binding, scope) {
      const resolved = resolveOptionalAgyRuntimeProvider(deps.getPluginManager(), {
        sessionId: scope?.sessionId ?? binding?.sessionId,
        workspaceId: scope?.workspaceId,
        driverProviderInstanceId: scope?.driverProviderInstanceId ?? binding?.driverProviderInstanceId,
        store: deps.store,
      });
      if (!resolved) return null;
      const res = await resolved.service.decideTurnSettlement({ turnId, binding });
      return res.ok ? res.value : null;
    },
    getActiveBinding(sessionId, scope) {
      return resolveActiveAgyInternal({ ...scope, sessionId })?.nativeRegistry.getActiveBinding(sessionId) ?? null;
    },
    bindTurnSettlementSink(sink) {
      pendingSettlementSink = sink;
      const pm = deps.getPluginManager();
      for (const prov of pm.host.listServiceProviders(AGY_RUNTIME_CONTRACT)) {
        const internal = pm.host.getServiceByInstance<AgyRuntimeInternalHandle>(
          prov.instanceId,
          AGY_RUNTIME_INTERNAL_SERVICE,
        );
        internal?.bindTurnSettlementSink(sink);
      }
    },
  };

  const requestPort: RuntimeRequestPort = {
    createAndEmitApproval(params) { return getRequestBroker(deps.getPluginManager(), params.session.id).createCli(params); },
    withdrawRequest(sessionId, requestId) {
      getRequestBroker(deps.getPluginManager(), sessionId, requestId).terminate(requestId, 'cancelled', 'native_request_resolved', false);
    },
    expireSessionApprovals(sessionId) { for (const broker of activeRequestBrokers(deps.getPluginManager())) broker.cancelSession(sessionId, 'turn_ended'); },
    cancelSessionApprovals(sessionId, reason, _onDenied, generation) { for (const broker of activeRequestBrokers(deps.getPluginManager())) broker.cancelSession(sessionId, reason, generation); },
    countPendingApprovals(sessionId) { return activeRequestBrokers(deps.getPluginManager()).reduce((count, broker) => count + broker.list(sessionId).length, 0); },
    recordMode(receipt) { return getRequestBroker(deps.getPluginManager(), receipt.sessionId).service.recordMode(receipt); },
  };

  const collabPort: CollaborationBridgePort = {
    isReadOnlyDelegation: (sessionId) => isReadOnlySubagent(deps.store, sessionId),
    prepareModelTools(session, harnessId, adapter) {
      const pluginManager = deps.getPluginManager();
      const caps = deps.getPluginCapabilities?.();
      const router = adapter.pluginMcpTransport
        ? selectedHarnessService<ModelToolRouter>(pluginManager, modelToolsContract, { sessionId: session.id })
        : undefined;
      const validRouter = typeof router?.generation === 'string' ? router : undefined;
      const tools = validRouter?.list(session) ?? [];
      const interactions = session.permissionMode === 'plan' || session.importMode === 'mirror'
        ? [] : validRouter?.interactions?.list(session.id) ?? [];
      const pluginToolKey = validRouter
        ? `${validRouter.instanceId}:${validRouter.generation}:${tools.map((t) =>
            t.kind === 'isolated' ? `${t.name}:${t.permission.digest}:${t.runId}` : `${t.name}:${t.permission.digest}`,
          ).join(',')}`
        : '';
      const shouldAttach =
        Boolean(adapter.pluginMcpTransport) &&
        (tools.length > 0 || interactions.length > 0 || pluginManager.isPluginEnabled(ORCHESTRATOR_PLUGIN_ID));
      const lease = shouldAttach
        ? validRouter?.prepareLease(session, harnessId, tools, () => {
            try {
              return driverPort.getAdapter(harnessId, {
                sessionId: session.id, workspaceId: session.workspaceId, currentHarnessId: harnessId,
              }) === adapter;
            } catch {
              return false;
            }
          })
        : undefined;
      if (lease && interactions.length) lease.interactions = interactions;
      return {
        pluginToolKey: pluginToolKey + interactions.map(tool => ':' + tool.generation).join(''),
        lease,
        isLeaseActive: (l: PluginToolLease) => Boolean(caps?.isLeaseActive(l)),
      };
    },
    isOrchestratorEnabled() {
      const peer = resolveOptionalSessionOrchestrationProvider(deps.getPluginManager(), {
        allowSingleCandidate: true,
      });
      return Boolean(peer);
    },
    prepareTurnText({ text, literalText, mode, cliCommand, nativeSkill, terminalContexts }) {
      const hasNative = Boolean(cliCommand || nativeSkill);
      const { text: expandedText, expandedCommand } = hasNative || literalText || mode
        ? { text, expandedCommand: undefined }
        : deps.getPluginManager().expandSlashCommand(text);
      const baseEffectiveText = expandedText;
      const chips = !hasNative && terminalContexts?.length ? terminalContexts : undefined;
      let effectiveText = baseEffectiveText;
      if (chips) {
        const sections = chips.slice(0, 12).map((chip: TerminalContextChip) => {
          const sanitized = stripAnsiAndClip(chip.cleanText, {
            lineStart: 1,
            lineEnd: 500,
            maxBytes: 16_384,
          });
          const exitLabel =
            chip.exitCode !== null && chip.exitCode !== undefined ? ` · exit ${chip.exitCode}` : '';
          const truncLabel = chip.truncated || sanitized.truncated ? ' · truncated' : '';
          return [
            `### ${chip.terminalTitle} (lines ${chip.lineStart}–${chip.lineEnd}${exitLabel}${truncLabel})`,
            `- **CWD**: \`${chip.cwd}\``,
            '```text',
            sanitized.cleanText,
            '```',
          ].join('\n');
        });
        const block = [`## Attached Terminal Context (${sections.length})`, '', ...sections].join('\n');
        effectiveText = `${baseEffectiveText}\n\n${block}`;
      }
      const compactTerminalChips = chips?.map((c) => ({
        id: c.id,
        terminalId: c.terminalId,
        terminalTitle: c.terminalTitle,
        cwd: c.cwd,
        lineStart: c.lineStart,
        lineEnd: c.lineEnd,
        truncated: c.truncated,
        exitCode: c.exitCode ?? null,
      }));
      return { effectiveText, expandedCommand, compactTerminalChips };
    },
    async prepareTurnHandoff({ session, harnessId, harnessKind, binding, upToSeq, excludeTurnId, currentUserText, omitHandoff }) {
      if (omitHandoff) return null;
      const pm = deps.getPluginManager();
      const handoffPeer = resolveOptionalSessionHandoffProvider(pm, {
        sessionId: session.id,
        workspaceId: session.workspaceId,
      });
      if (!handoffPeer) return null;
      const compiler =
        pm.host.getServiceByInstance<ContextCompiler>(handoffPeer.instanceId, 'handoff') ??
        pm.host.get<ContextCompiler>('handoff');
      if (compiler) {
        if (!compiler.options.autoAttach) return null;
        return compiler.compile({
          session,
          targetHarnessId: harnessId,
          targetHarnessKind: harnessKind,
          binding,
          upToSeq,
          currentUserText,
          excludeTurnId,
        });
      }
      const info = unwrapPeerServiceResult(await handoffPeer.service.getProviderInfo());
      if (!info.autoAttach) return null;
      const { packet } = unwrapPeerServiceResult(
        await handoffPeer.service.compile({
          sessionId: session.id,
          targetHarnessId: harnessId,
          targetHarnessKind: harnessKind,
          binding: binding
            ? {
                sessionId: binding.sessionId,
                harnessId: binding.harnessId,
                harnessKind: binding.harnessKind,
                nativeSessionId: binding.nativeSessionId,
                lastModel: binding.lastModel,
                lastActualModel: binding.lastActualModel,
                lastEffort: binding.lastEffort,
                syncedUpToSeq: binding.syncedUpToSeq,
                driverUsed: binding.driverUsed,
                updatedAt: binding.updatedAt,
              }
            : null,
          upToSeq,
          currentUserText,
          excludeTurnId,
        }),
      );
      return {
        ...packet,
        preview: packet.preview as unknown as import('@harnessmate/protocol').ContextPreview,
        snapshot: packet.snapshot as unknown as import('./handoff-snapshot.js').HandoffSnapshot,
        deliveryLifecycle: {
          stagePending: async ({ turnId, driver, fromInstanceId, bindingPrepared }) => {
            const staged = unwrapPeerServiceResult(await handoffPeer.service.stagePending({
              sessionId: session.id,
              targetHarnessId: harnessId,
              turnId,
              driver,
              fromInstanceId,
              coveredUpToSeq: packet.coveredUpToSeq,
              estimatedChars: packet.deltaMarkdown.length,
              redactedCount: packet.redaction?.redactedCount ?? 0,
              isWarmBinding: packet.preview.isWarmBinding,
              forceFreshNativeSession: !bindingPrepared && packet.forceFreshNativeSession,
              forceFreshReason: packet.forceFreshReason,
              snapshot: packet.snapshot,
            }));
            return staged.handoffId;
          },
          confirmDelivery: async (handoffId) => {
            unwrapPeerServiceResult(await handoffPeer.service.confirmDelivery({ handoffId }));
          },
          failDelivery: async (handoffId, resetBinding = false, uncertain = false) => {
            unwrapPeerServiceResult(await handoffPeer.service.failDelivery({
              handoffId,
              sessionId: session.id,
              targetHarnessId: harnessId,
              resetBinding,
              uncertain,
            }));
          },
        },
      };
    },
    async compileContext(params) {
      const pm = deps.getPluginManager();
      const handoffPeer = resolveOptionalSessionHandoffProvider(pm, {
        sessionId: params.session.id,
        workspaceId: params.session.workspaceId,
      });
      if (!handoffPeer) {
        throw new PluginApiError('E_PLUGIN_DISABLED', '交接插件已停用或不可用');
      }
      const compiler =
        pm.host.getServiceByInstance<ContextCompiler>(handoffPeer.instanceId, 'handoff') ??
        pm.host.get<ContextCompiler>('handoff');
      if (!compiler) {
        throw new PluginApiError('E_SERVICE_UNAVAILABLE', 'handoff 服务不可用');
      }
      return compiler.compile(params);
    },
    async capturePreTurnCheckpoint({ sessionId, workspaceId, cwd, turnSeq }) {
      try {
        const provider = resolveGitCheckpointProvider(deps.getPluginManager(), {
          sessionId,
          workspaceId,
        }).provider;
        const pre = await provider.capture({
          sessionId,
          cwd,
          turnSeq,
          phase: 'turn_pre',
        });
        return pre ? { treeSha: pre.treeSha, skippedLargeFiles: pre.skippedLargeFiles } : null;
      } catch {
        return null;
      }
    },
    async capturePostTurnCheckpoint({ session, turnSeq, preTurnTreeSha, maintenance }) {
      if (maintenance || turnSeq === undefined) return null;
      try {
        const provider = resolveGitCheckpointProvider(deps.getPluginManager(), {
          sessionId: session.id,
          workspaceId: session.workspaceId,
        }).provider;
        const record = await provider.capture({
          sessionId: session.id,
          cwd: session.cwd,
          turnSeq,
          phase: 'turn_post',
          skipIfUnchangedFromTreeSha: preTurnTreeSha ?? null,
          compareAgainstTreeSha: preTurnTreeSha ?? null,
        });
        return record ?? null;
      } catch {
        return null;
      }
    },
    syncTaskLedger(session) {
      deps.getPluginManager().host.get<TaskLedgerService>('ledger')?.syncSession(session);
    },
    notifyOrchestratorTurnCompleted(sessionId) {
      const peer = resolveOptionalSessionOrchestrationProvider(deps.getPluginManager(), {
        sessionId,
        allowSingleCandidate: true,
      });
      if (peer?.service.notifyChildTurnCompleted) {
        void peer.service.notifyChildTurnCompleted(sessionId).catch(() => {});
        return;
      }
      const orch = deps.getOrchestrator?.();
      if (orch) {
        void orch.handleChildTurnCompleted(sessionId).catch(() => {});
      }
    },
    notifyOrchestratorParentIdle(sessionId) {
      const peer = resolveOptionalSessionOrchestrationProvider(deps.getPluginManager(), {
        sessionId,
        allowSingleCandidate: true,
      });
      if (peer?.service.notifyParentSessionIdle) {
        peer.service.notifyParentSessionIdle(sessionId);
        return;
      }
      deps.getOrchestrator?.()?.onParentSessionIdle(sessionId);
    },
    notifyOrchestratorTurnFailed(sessionId, message) {
      const peer = resolveOptionalSessionOrchestrationProvider(deps.getPluginManager(), {
        sessionId,
        allowSingleCandidate: true,
      });
      if (peer?.service.notifyChildTurnFailed) {
        void peer.service.notifyChildTurnFailed(sessionId, message ?? 'Subagent turn failed').catch(() => {});
        return;
      }
      const orch = deps.getOrchestrator?.();
      if (orch) {
        void orch.handleChildTurnFailed(sessionId, message ?? 'Subagent turn failed').catch(() => {});
      }
    },
    notifyOrchestratorTurnCancelled(sessionId) {
      const peer = resolveOptionalSessionOrchestrationProvider(deps.getPluginManager(), {
        sessionId,
        allowSingleCandidate: true,
      });
      if (peer?.service.notifyChildTurnCancelled) {
        void peer.service.notifyChildTurnCancelled(sessionId).catch(() => {});
        return;
      }
      const orch = deps.getOrchestrator?.();
      if (orch) {
        void orch.handleChildTurnCancelled(sessionId).catch(() => {});
      }
    },
    notifyOrchestratorChildApproval(sessionId, approvalId, toolName) {
      const peer = resolveOptionalSessionOrchestrationProvider(deps.getPluginManager(), {
        sessionId,
        allowSingleCandidate: true,
      });
      if (peer?.service.notifyChildApproval) {
        peer.service.notifyChildApproval(sessionId, approvalId, toolName);
        return;
      }
      deps.getOrchestrator?.()?.handleChildApprovalRequested(sessionId, approvalId, toolName);
    },
    recordFailoverFailure(sessionId, harnessId, failureClass, resetAt) {
      const failoverSvc = selectedHarnessService<FailoverContract>(
        deps.getPluginManager(),
        failoverContract,
        { sessionId },
      );
      const receipt = failoverSvc?.recordFailure?.(harnessId, failureClass, resetAt);
      if (receipt instanceof Promise) {
        void receipt.catch(() => {});
        return resetAt ?? null;
      }
      return receipt?.resetsAt ?? resetAt ?? null;
    },
    notifyAttention(event) {
      deps.eventBus.publishAttention(event);
    },
    publishCanonicalEvent(ev: CanonicalEvent) {
      deps.eventBus.publishEvent(ev);
    },
    async emitPluginLifecycleEvent(type, session) {
      await deps.getPluginManager().dispatchLifecycleEvent(sessionPluginEvent(type, session), session.workspaceId);
    },
  };

  return { driverPort, nativePort, requestPort, collabPort };
}

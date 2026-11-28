import { PluginApiError } from '@harnessmate/plugin-api';
import { CommandOutputHub } from '../../core/command-output-hub.js';
import { EffectOutboxWorker } from '../../core/effect-outbox.js';
import { createHostRuntimePorts } from '../../core/host-runtime-ports.js';
import { SessionManager } from '../../core/session-manager.js';
import { AgyConsumerProvenanceError, mintAgyDispatchProvenance } from '../../harnesses/agy/native/wiring/provenance.js';
import type { HostPluginContext } from '../../plugin-host/runtime/lifecycle.js';
import {
  createDefaultSessionRuntimePlugin,
  SESSION_RUNTIME_DEFAULT_PLUGIN_ID,
  type SessionRuntimeDefaultController,
} from '../session-runtime-default/index.js';
import { RuntimeOutboxRepository } from '../session-runtime-default/persistence.js';
import { requireKernelRuntime } from './_kernel-runtime.js';

export function apply(ctx: HostPluginContext, config: Readonly<Record<string, unknown>>): void {
  if (!ctx.db) {
    throw new PluginApiError('E_SERVICE_UNAVAILABLE', `${SESSION_RUNTIME_DEFAULT_PLUGIN_ID} requires public ctx.db`);
  }
  const kernel = requireKernelRuntime(ctx, SESSION_RUNTIME_DEFAULT_PLUGIN_ID);
  const store = kernel.getStoreView();
  const outboxRepo = new RuntimeOutboxRepository(ctx.db);
  outboxRepo.ensureMigrated();
  outboxRepo.recoverCrashState();
  const commandOutputHub = new CommandOutputHub();
  const outboxWorker = new EffectOutboxWorker(outboxRepo);
  let sessionManager: SessionManager | undefined;
  let pendingController: SessionRuntimeDefaultController | null = null;

  const ports = createHostRuntimePorts({
    store,
    registry: kernel.registry,
    eventBus: kernel.eventBus,
    getPluginManager: () => kernel.pluginManager,
    getPluginCapabilities: kernel.pluginCapabilities ? () => kernel.pluginCapabilities! : undefined,
    getOrchestrator: () => sessionManager?.getOrchestratorIfEnabled(),
    onAttachCompressorHooks: () => sessionManager?.attachCompressorForRuntime(),
  });

  const plugin = createDefaultSessionRuntimePlugin({
    getPluginManager: () => kernel.pluginManager,
    ...ports,
    commandOutputHub,
    resolveHistorySourceMetadata: (sessionId, nativeSessionId) => {
      if (!nativeSessionId) return null;
      const meta = store.getNativeHistory(sessionId, nativeSessionId);
      return meta ? { source: meta.source, sourcePath: meta.sourcePath ?? undefined } : null;
    },
    onControllerReady: (ctrl) => {
      pendingController = ctrl;
      sessionManager?.attachRuntimeController?.(ctrl);
    },
  });
  plugin.apply(ctx, config);

  sessionManager = new SessionManager(
    store,
    kernel.registry,
    kernel.eventBus,
    kernel.pluginManager,
    kernel.pluginCapabilities,
    commandOutputHub,
  );
  if (pendingController) {
    sessionManager.attachRuntimeController(pendingController);
  }
  sessionManager.bindSettlementSinkToActiveAgy();

  ctx.provide('session.manager.internal', sessionManager, { version: '1.0.0' });
  ctx.provide('session.command-output-hub.internal', commandOutputHub, { version: '1.0.0' });
  ctx.provide('session.outbox.internal', outboxWorker, { version: '1.0.0' });

  const unsubState = kernel.pluginManager.host.events.on('plugin.state', () => {
    sessionManager?.bindSettlementSinkToActiveAgy();
  });

  if (kernel.pluginManager.isolated) {
    kernel.pluginManager.isolated.setNativeCommandRunner(async (sessionId, command, args) => {
      const sm = sessionManager;
      if (!sm) throw new PluginApiError('E_SERVICE_UNAVAILABLE', '会话运行时不可用');
      const session = await sm.getSessionAsync(sessionId);
      if (!session) throw new PluginApiError('E_INVALID_INPUT', '会话不存在');
      try {
        const result = await sm.runHarnessCommand(
          sessionId,
          {
            command: command as Parameters<SessionManager['runHarnessCommand']>[1]['command'],
            args: args ?? '',
            harnessId: session.harnessId,
          },
          mintAgyDispatchProvenance('plugin_automated', 'plugin', 'isolated-plugin-native-command'),
        );
        return { output: result.output, notice: result.turnId ? `已触发轮次 ${result.turnId}` : undefined };
      } catch (err) {
        if (!(err instanceof AgyConsumerProvenanceError)) throw err;
        throw new PluginApiError('E_PERMISSION_DENIED', err.message);
      }
    });
  }

  ctx.effect(() => () => {
    unsubState();
    const sm = sessionManager;
    sessionManager = undefined;
    void sm?.shutdown().catch(() => {});
  });
}

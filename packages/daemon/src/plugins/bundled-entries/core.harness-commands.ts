import { HarnessCommandTools, listHarnessCommands, type NativeCommandsService } from '../../core/harness-commands.js';
import { resolveDriverForScope } from '../../core/driver-peer-router.js';
import type { UsageService } from '../../core/usage-service.js';
import { selectedHarnessService, usageContract } from '../../plugin-host/builtin/harness-integration.js';
import type { HostPluginContext } from '../../plugin-host/runtime/lifecycle.js';
import { requireKernelRuntime } from './_kernel-runtime.js';

export function apply(ctx: HostPluginContext): void {
  const kernel = requireKernelRuntime(ctx, 'core.harness-commands');
  ctx.provide('native-commands', {
    list: listHarnessCommands,
    tools: new HarnessCommandTools(
      (session) =>
        selectedHarnessService<UsageService>(kernel.pluginManager, usageContract, { sessionId: session.id }) ??
        ctx.get<UsageService>('usage'),
      kernel.config.binaryOverrides,
      kernel.registry,
      (session) => resolveDriverForScope(kernel.pluginManager, kernel.registry, {
        harnessId: session.harnessId, currentHarnessId: session.harnessId,
        sessionId: session.id, workspaceId: session.workspaceId, store: kernel.kernelDb,
      }).adapter,
    ),
  } satisfies NativeCommandsService);
}

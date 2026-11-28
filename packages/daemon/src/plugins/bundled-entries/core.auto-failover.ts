import { FailoverCoordinator, classifyTerminalFailure } from '../../core/failover-service.js';
import type { UsageService } from '../../core/usage-service.js';
import { failoverContract, type FailoverContract } from '../../plugin-host/builtin/harness-integration.js';
import type { HostPluginContext } from '../../plugin-host/runtime/lifecycle.js';
import { requireKernelRuntime } from './_kernel-runtime.js';

export function apply(ctx: HostPluginContext): void {
  const kernel = requireKernelRuntime(ctx, 'core.auto-failover');
  const store = kernel.getStoreView();
  const coordinator = new FailoverCoordinator(store, kernel.registry, () => ctx.get<UsageService>('usage'), {
    storageId: ctx.instanceId,
  });
  ctx.provide('failover', coordinator);
  ctx.provide(failoverContract, {
    getPolicy: coordinator.getPolicy.bind(coordinator),
    setPolicy: coordinator.setPolicy.bind(coordinator),
    recommend: ({ sessionId, failedInstanceId, failureClass }: {
      sessionId: string; failedInstanceId: string; failureClass: string;
    }) => coordinator.recommendFailover(sessionId, failedInstanceId, failureClass),
    classify: classifyTerminalFailure,
    recordFailure: coordinator.recordFailure.bind(coordinator),
    retryInput: coordinator.retryInput.bind(coordinator),
  } satisfies FailoverContract);
}

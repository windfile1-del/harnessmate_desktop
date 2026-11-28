import type { SessionTaskState } from '@harnessmate/protocol';
import { LEDGER, SUMMARY } from '../../plugin-host/builtin/session-assistance.js';
import type { HostPluginContext } from '../../plugin-host/runtime/lifecycle.js';
import { requireKernelRuntime } from './_kernel-runtime.js';

export function apply(ctx: HostPluginContext): void {
  const kernel = requireKernelRuntime(ctx, 'hm.plugin.task-summary');
  ctx.provide(SUMMARY, {
    summarize: async (id: string) =>
      (
        await kernel.pluginManager.invokeServiceSelection<SessionTaskState>(LEDGER, 'summarize', [id], {
          sessionId: id,
          allowSingleCandidate: true,
        })
      ).value,
  });
}

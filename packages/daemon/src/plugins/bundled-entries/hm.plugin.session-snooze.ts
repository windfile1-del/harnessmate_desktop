import type { TriageInboxService } from '../../core/triage-inbox-service.js';
import { SNOOZE } from '../../plugin-host/builtin/session-assistance.js';
import type { HostPluginContext } from '../../plugin-host/runtime/lifecycle.js';
import { requireKernelRuntime } from './_kernel-runtime.js';

export function apply(ctx: HostPluginContext): void {
  const kernel = requireKernelRuntime(ctx, 'hm.plugin.session-snooze');
  const instanceId = ctx.instanceId ?? 'hm.plugin.session-snooze';
  const listActiveInboxes = (): TriageInboxService[] => {
    const providers = kernel.pluginManager.host.listServiceProviders('triage-inbox');
    return providers
      .map((p) => kernel.pluginManager.host.getServiceByInstance<TriageInboxService>(p.instanceId, 'triage-inbox'))
      .filter((svc): svc is TriageInboxService => Boolean(svc));
  };

  const check = () => {
    const sel = kernel.pluginManager.resolveServiceSelection(SNOOZE, { allowSingleCandidate: true });
    if (sel.instanceId !== instanceId) return [];
    return listActiveInboxes().flatMap((inbox) => inbox.checkExpiredSnoozes());
  };

  ctx.provide(SNOOZE, {
    check,
    recent: () => listActiveInboxes().flatMap((inbox) => inbox.recentSnoozeReminders()),
  });

  ctx.effect(() => {
    const run = () => {
      try {
        check();
      } catch (error) {
        kernel.report(error);
      }
    };
    const initial = setTimeout(run, 0);
    const timer = setInterval(run, 30_000);
    timer.unref();
    return () => {
      clearTimeout(initial);
      clearInterval(timer);
    };
  });
}

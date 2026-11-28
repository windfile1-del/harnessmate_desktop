import { PEER_CONTRACTS, type WorkspaceRulesServiceV1 } from '@harnessmate/plugin-api';
import { discoverProjectRulesAndSkills } from '../../core/attachment-service.js';
import type { HostPluginContext } from '../../plugin-host/runtime/lifecycle.js';

export function apply(ctx: HostPluginContext): void {
  const rulesPeer: WorkspaceRulesServiceV1 = {
    async discover(req) {
      try {
        const instructions = discoverProjectRulesAndSkills(req.cwd);
        return { ok: true, value: { instructions: instructions as unknown as Array<Record<string, unknown>> } };
      } catch (err) {
        return { ok: false, error: { code: 'conflict', message: err instanceof Error ? err.message : String(err) } };
      }
    },
  };

  ctx.provide('rules', {
    discoverRules: (cwd: string) => discoverProjectRulesAndSkills(cwd),
  });
  ctx.provide(PEER_CONTRACTS.workspaceRules, rulesPeer, {
    version: '1.0.0',
    metadata: { title: '项目规则与 Skills 发现' },
  });
  ctx.routes?.register('/status', () => ({
    status: 200,
    body: { ok: true, instanceId: ctx.instanceId ?? 'core.workspace-rules' },
  }));
  ctx.routes?.register('/rules', async (req) => ({
    status: 200,
    body: await rulesPeer.discover((req.body ?? req.query) as { cwd: string }),
  }));
}

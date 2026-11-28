import type { HostPluginContext } from '../../plugin-host/runtime/lifecycle.js';

export function apply(ctx: HostPluginContext): void {
  ctx.provide('session.studio.v1', { available: () => true });
}

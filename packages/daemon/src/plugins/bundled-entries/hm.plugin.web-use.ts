import { registerPanel } from '../interaction/provider.js';
import type { HostPluginContext } from '../../plugin-host/runtime/lifecycle.js';

export function apply(ctx: HostPluginContext) {
  registerPanel(ctx);
}

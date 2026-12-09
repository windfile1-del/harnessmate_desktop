import { isReservedServiceName, requiresResourcePeerAuthorization } from '@harnessmate/plugin-api';
import type { InstalledPluginInfo } from '@harnessmate/protocol';

export function isTrustedUiBridgeCaller(plugins: readonly InstalledPluginInfo[], instanceId: string): boolean {
  const plugin = plugins.find((info) => (info.instanceId ?? info.id) === instanceId);
  return Boolean(plugin?.enabled && (plugin.devTrustedLocal
    || (plugin.sourceKind === 'bundled' && (plugin.executionMode === 'in-process' || plugin.runtimeMode === 'trusted-local'))));
}

export function canSubscribeSandboxPeer(contract: string, trusted: boolean): boolean {
  return Boolean(contract) && !contract.startsWith('_') && !contract.endsWith('.internal')
    && !isReservedServiceName(contract) && contract !== 'remote'
    && (trusted || !requiresResourcePeerAuthorization(contract));
}

/** A sandbox may use its own registered API, never the desktop's ambient loopback authority. */
export function isOwnSandboxRoute(path: string, instanceId: string): boolean {
  if (!path.startsWith('/api/v1/') || path.includes('\\') || !instanceId) return false;
  try {
    const url = new URL(path, 'https://harnessmate-ui.invalid');
    if (url.origin !== 'https://harnessmate-ui.invalid' || /%2f|%5c/i.test(url.pathname)) return false;
    const root = `/api/v1/plugin-instances/${encodeURIComponent(instanceId)}/routes`;
    return url.pathname === root || url.pathname.startsWith(root + '/');
  } catch {
    return false;
  }
}

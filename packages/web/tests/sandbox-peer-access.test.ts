import type { InstalledPluginInfo } from '@harnessmate/protocol';
import { expect, it } from 'vitest';
import { canSubscribeSandboxPeer, isOwnSandboxRoute, isTrustedUiBridgeCaller } from '../src/slots/sandbox-peer-access';

it('permits normal own-plugin HTTP operations but not desktop or a different plugin routes', () => {
  const own = 'sample.view';
  expect(isOwnSandboxRoute('/api/v1/plugin-instances/sample.view/routes/settings?view=compact', own)).toBe(true);
  expect(isOwnSandboxRoute('/api/v1/plugin-instances/sample.view/routes', own)).toBe(true);
  expect(isOwnSandboxRoute('/api/v1/plugin-instances/another.view/routes/settings', own)).toBe(false);
  expect(isOwnSandboxRoute('/api/v1/remote/status', own)).toBe(false);
});

it('keeps custom streams usable without exposing privileged resources or private service channels', () => {
  expect(canSubscribeSandboxPeer('sample.view.v1', false)).toBe(true);
  expect(canSubscribeSandboxPeer('runtime.requests.v1', false)).toBe(true);
  expect(canSubscribeSandboxPeer('session.data.v1', false)).toBe(false);
  expect(canSubscribeSandboxPeer('remote.access.v1', false)).toBe(false);
  expect(canSubscribeSandboxPeer('session.data.v1', true)).toBe(true);
  expect(canSubscribeSandboxPeer('session.manager.internal', true)).toBe(false);
});

it('recognizes trusted callers by host-owned active metadata, not a display name', () => {
  const plugin = {
    id: 'sample.view',
    instanceId: 'sample.one',
    enabled: true,
    sourceKind: 'bundled',
    executionMode: 'in-process',
  } as InstalledPluginInfo;
  expect(isTrustedUiBridgeCaller([plugin], 'sample.one')).toBe(true);
  expect(isTrustedUiBridgeCaller([plugin], 'sample.other')).toBe(false);
  expect(isTrustedUiBridgeCaller([{ ...plugin, sourceKind: 'installed' }], 'sample.one')).toBe(false);
  expect(isTrustedUiBridgeCaller([{ ...plugin, enabled: false }], 'sample.one')).toBe(false);
});

import { PluginApiError } from '@harnessmate/plugin-api';
import { expect, it, vi } from 'vitest';
import { IsolatedPluginRpcRouter, type PluginRouterDeps } from '../src/plugin-host/isolation/rpc-router.js';
import { isAllowedDesktopTransport, isDesktopOrigin, isLocalBrowserRequest } from '../src/server/auth.js';
import { loadRemoteTlsConfig, parseRemoteTlsEndpoint } from '../src/server/remote-tls.js';
import { RevocableConnectionHooks, WsAuthBudget, WS_AUTH_FRAME_BYTES, WS_MESSAGE_BYTES } from '../src/server/ws-limits.js';

it('keeps the normal control origin but limits the Vite origin to explicit development mode', () => {
  const host = '127.0.0.1:4789';
  const dev = 'http://localhost:5173';
  const normal = { HARNESSMATE_DEV_URL: dev };
  expect(isDesktopOrigin('http://' + host, 4789, normal)).toBe(true);
  expect(isLocalBrowserRequest({ host, origin: 'http://' + host }, normal)).toBe(true);
  expect(isDesktopOrigin(dev, 4789, normal)).toBe(false);
  expect(isLocalBrowserRequest({ host, origin: dev }, normal)).toBe(false);
  const explicit = { ...normal, HARNESSMATE_DEV: '1' };
  expect(isDesktopOrigin(dev, 4789, explicit)).toBe(true);
  expect(isLocalBrowserRequest({ host, origin: dev }, explicit)).toBe(true);
  expect(isDesktopOrigin('http://127.0.0.1:5173', 4789, explicit)).toBe(false);
});

it('keeps the local HTTP control plane and requires HTTPS for a remote address', () => {
  expect(isAllowedDesktopTransport('127.0.0.1', false)).toBe(true);
  expect(isAllowedDesktopTransport('::1', false)).toBe(true);
  expect(isAllowedDesktopTransport('192.0.2.8', false)).toBe(false);
  expect(isAllowedDesktopTransport('192.0.2.8', true)).toBe(true);
  expect(loadRemoteTlsConfig({ HARNESSMATE_LAN_ENABLED: '1' })).toBeUndefined();
  expect(parseRemoteTlsEndpoint('https://desk.example.test:8443')).toEqual({
    origin: 'https://desk.example.test:8443', host: '0.0.0.0', port: 8443,
  });
  expect(() => parseRemoteTlsEndpoint('http://desk.example.test:8443')).toThrow();
  expect(() => parseRemoteTlsEndpoint('https://localhost:8443')).toThrow();
  expect(() => parseRemoteTlsEndpoint('https://desk.example.test:8443/settings')).toThrow();
});

it('bounds simultaneous websocket authentication globally and by source, with idempotent release', () => {
  const budget = new WsAuthBudget(3, 2);
  const first = budget.acquire('192.0.2.1');
  const second = budget.acquire('::ffff:192.0.2.1');
  const third = budget.acquire('192.0.2.2');
  expect([first, second, third]).toEqual([expect.any(Function), expect.any(Function), expect.any(Function)]);
  expect(budget.acquire('192.0.2.3')).toBeUndefined();
  third?.();
  expect(budget.acquire('192.0.2.1')).toBeUndefined();
  expect(budget.acquire('192.0.2.3')).toBeTypeOf('function');
  first?.();
  first?.();
  expect(budget.acquire('192.0.2.1')).toBeTypeOf('function');
  expect(budget.acquire('192.0.2.4')).toBeUndefined();
  expect(WS_AUTH_FRAME_BYTES).toBeLessThan(WS_MESSAGE_BYTES);
  expect(WS_MESSAGE_BYTES).toBeLessThanOrEqual(256 * 1024);
});

it('unhooks both existing and later websocket subscriptions exactly once', () => {
  const makeConnection = () => {
    const closeListeners = new Set<() => void>();
    return {
      onClose(listener: () => void) {
        closeListeners.add(listener);
        return () => { closeListeners.delete(listener); };
      },
      close() { for (const listener of [...closeListeners]) listener(); },
      get size() { return closeListeners.size; },
    };
  };
  const early = makeConnection();
  const closedBeforeUninstall = makeConnection();
  const late = makeConnection();
  const after = makeConnection();
  const cleanup = vi.fn();
  const hooks = new RevocableConnectionHooks<ReturnType<typeof makeConnection>>();
  const unregister = hooks.add(() => cleanup, [early, closedBeforeUninstall]);
  hooks.onConnect(late);
  closedBeforeUninstall.close();
  expect(cleanup).toHaveBeenCalledTimes(1);
  unregister();
  unregister();
  hooks.onConnect(after);
  early.close();
  late.close();
  expect(cleanup).toHaveBeenCalledTimes(3);
  expect([early.size, late.size, after.size]).toEqual([0, 0, 0]);
});

it('checks actual session ownership and grants consistently for both plugin service transports', async () => {
  const session = { id: 'notes', workspaceId: 'planning', harnessId: 'codex' };
  const getSession = vi.fn(async () => ({ ok: true, value: { session } }));
  const listEvents = vi.fn(async () => ({ ok: true, value: { events: [] } }));
  const providers = { getSession, listEvents };
  const grants = new Set<string>();
  const assertGranted = vi.fn((_plugin: unknown, capability: string, workspaceId: string) => {
    if (!grants.has(capability + ':' + workspaceId)) throw new PluginApiError('E_PERMISSION_DENIED', 'Workspace grant required');
  });
  const meta = { pluginId: 'reader', runId: 'reader-generation' };
  const router = new IsolatedPluginRpcRouter({
    getPluginInfo: () => ({ id: 'reader', builtin: false }),
    isCurrentRun: () => true,
    permissions: { assertGranted, isGranted: (_plugin: unknown, cap: string, id: string) => grants.has(cap + ':' + id) },
    host: {
      listServiceProviders: () => [{ instanceId: 'provider' }],
      getServiceByInstance: (id: string) => id === 'provider' ? providers : undefined,
    },
    resolveServiceSelection: () => ({ status: 'ready', instanceId: 'provider' }),
  } as unknown as PluginRouterDeps);
  const args = [{ sessionId: session.id }];
  const call = (method: 'services.call' | 'service.call') => router.handle(method, {
    [method === 'service.call' ? 'service' : 'contract']: 'session.data.v1',
    method: 'listEvents',
    args,
  }, meta);
  await expect(call('services.call')).rejects.toMatchObject({ code: 'E_PERMISSION_DENIED' });
  expect(listEvents).not.toHaveBeenCalled();
  grants.add('session:read:planning');
  await expect(call('services.call')).resolves.toMatchObject({ ok: true });
  await expect(call('service.call')).resolves.toMatchObject({ ok: true });
  expect(assertGranted).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'reader' }), 'session:read', 'planning');
  grants.clear();
  await expect(call('service.call')).rejects.toMatchObject({ code: 'E_PERMISSION_DENIED' });
  expect(listEvents).toHaveBeenCalledTimes(2);
});

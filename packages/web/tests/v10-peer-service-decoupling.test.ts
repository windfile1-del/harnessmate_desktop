import { describe, expect, it, vi } from 'vitest';
import { createDeskApi } from '../src/plugins/v10-html-native/desk-api';

describe('V10 non-resource peer service decoupling', () => {
  it('invokes triage, ledger, usage, and failover policy reads via bridge peer services', async () => {
    const calls: Array<{ contract: string; method: string; args?: unknown[]; options?: Record<string, unknown> }> = [];
    const bridge = {
      call: vi.fn(async () => ({})),
      services: {
        call: vi.fn(async (contract: string, method: string, args?: unknown[], options?: Record<string, unknown>) => {
          calls.push({ contract, method, args, options });
          if (contract === 'session.inbox.v1' && method === 'list') {
            return { value: [{ sessionId: 's1', meta: { pinned: true } }] };
          }
          if (contract === 'session.ledger.v1' && method === 'get') {
            return { value: { sessionId: 's1', version: 2, steps: [] } };
          }
          if (contract === 'harness.usage.v1' && method === 'listAccounts') {
            return { value: [{ harnessId: 'codex', displayName: 'Codex', localSessionCount: 1 }] };
          }
          if (contract === 'session.failover.v1' && method === 'getPolicy') {
            return { value: { mode: 'manual_one_click', priorityChain: [], maxAutoSwitchesPerSession: 0 } };
          }
          return { value: null };
        }),
      },
    };
    const api = createDeskApi(bridge);

    await expect(api.invoke('session.inbox.v1', 'list', [])).resolves.toEqual([{ sessionId: 's1', meta: { pinned: true } }]);
    await expect(api.invoke('session.ledger.v1', 'get', ['s1'], { sessionId: 's1', workspaceId: 'w1' }))
      .resolves.toEqual({ sessionId: 's1', version: 2, steps: [] });
    await expect(api.invoke('harness.usage.v1', 'listAccounts', [{}]))
      .resolves.toEqual([{ harnessId: 'codex', displayName: 'Codex', localSessionCount: 1 }]);
    await expect(api.invoke('session.failover.v1', 'getPolicy', []))
      .resolves.toMatchObject({ mode: 'manual_one_click' });

    expect(calls.map((c) => `${c.contract}:${c.method}`)).toEqual([
      'session.inbox.v1:list',
      'session.ledger.v1:get',
      'harness.usage.v1:listAccounts',
      'session.failover.v1:getPolicy',
    ]);
    expect(bridge.call).not.toHaveBeenCalled();
  });

  it('permits approved non-resource peer calls and refuses host-restricted methods in direct mode', async () => {
    const requests: Array<{ path: string; body?: unknown }> = [];
    const bridge = {
      call: vi.fn(async (_method: string, params?: Record<string, unknown>) => {
        const path = String(params?.path ?? '');
        const body = typeof params?.body === 'string' ? JSON.parse(params.body) : undefined;
        requests.push({ path, body });
        if (path === '/api/v1/plugins/composition') {
          return { bindings: { 'application.view.v1': 'hm.plugin.v10-html-native' } };
        }
        if (path === '/api/v1/plugins') {
          return {
            plugins: [{
              id: 'hm.plugin.v10-html-native',
              instanceId: 'hm.plugin.v10-html-native',
              sourceKind: 'bundled',
              enabled: true,
              runtimeState: 'ACTIVE',
              runId: 'run-v10',
              providedContracts: [{ contract: 'application.view.v1' }],
            }],
          };
        }
        return { value: [{ sessionId: 's1', meta: { pinned: false } }] };
      }),
    };
    const api = createDeskApi(bridge);

    await expect(api.invoke('session.inbox.v1', 'list', [])).resolves.toEqual([{ sessionId: 's1', meta: { pinned: false } }]);
    await expect(api.invoke('session.failover.v1', 'setPolicy', [{}])).rejects.toMatchObject({ status: 403, code: 'E_PERMISSION_DENIED' });
    await expect(api.invoke('session.data.v1', 'listWorkspaces', [])).rejects.toMatchObject({ status: 403, code: 'E_PERMISSION_DENIED' });

    const serviceCall = requests.find((r) => r.path.includes('/services/call'));
    expect(serviceCall?.path).toBe('/api/v1/plugin-instances/hm.plugin.v10-html-native/services/call');
    expect(serviceCall?.body).toMatchObject({ contract: 'session.inbox.v1', method: 'list', runId: 'run-v10' });
  });
});

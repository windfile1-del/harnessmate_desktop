import { it, expect, vi } from 'vitest';
import { createProviderRecovery } from '../src/plugins/session-runtime-default/provider-recovery.js';

it('shares startup, retries only failed providers and ignores unloaded generations', async () => {
  const { recoveryResults, recoverProvider, forget } = createProviderRecovery();
  const ok = { ok: true, value: { recoveredRuns: 1, recoveredItems: 2 } };
  const healthy = { instanceId: 'healthy', service: { recoverCrashState: vi.fn().mockResolvedValue(ok) } };
  const broken = { instanceId: 'broken', service: { recoverCrashState: vi.fn()
    .mockRejectedValueOnce(Error('offline'))
    .mockResolvedValueOnce({ ok: false, error: { message: 'busy' } })
    .mockResolvedValueOnce(ok) } };
  const initial = recoverProvider(healthy);
  expect(recoverProvider(healthy)).toBe(initial);
  expect(await initial).toMatchObject({ status: 'ready', recoveredCount: 3 });
  expect(await recoverProvider(broken)).toMatchObject({ status: 'failed', retryable: true, error: 'offline' });
  expect(await recoverProvider(broken)).toMatchObject({ status: 'failed', attempts: 2, error: 'busy' });
  expect(await recoverProvider(broken)).toMatchObject({ status: 'ready', attempts: 3 });
  await recoverProvider(healthy);
  expect(healthy.service.recoverCrashState).toHaveBeenCalledTimes(1);
  forget('healthy');
  const late = recoverProvider(healthy);
  forget('healthy');
  await late;
  expect(recoveryResults.has('healthy')).toBe(false);
});

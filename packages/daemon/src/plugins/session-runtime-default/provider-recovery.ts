import type { SessionDataServiceV1, SessionRecoveryResult as Recovery } from '@harnessmate/plugin-api';

type Provider = { instanceId: string; service: Pick<SessionDataServiceV1, 'recoverCrashState'> };

export function createProviderRecovery() {
  const recoveryResults = new Map<string, Recovery>();
  const recovering = new Map<string, Promise<Recovery>>();
  // Recover once per provider activation. Both startup callers and the first send share this gate.
  const recoverProvider = (provider: Provider) => {
    const id = provider.instanceId;
    const pending = recovering.get(id);
    if (pending) return pending;
    const previous = recoveryResults.get(id);
    if (previous?.status === 'ready') return Promise.resolve(previous);
    const attempts = (previous?.attempts ?? 0) + 1;
    const work: Promise<Recovery> = Promise.resolve().then(async (): Promise<Recovery> => {
      try {
        const result = await provider.service.recoverCrashState();
        if (!result.ok) throw new Error(result.error.message);
        return { dataInstanceId: id, recoveredCount: result.value.recoveredRuns + result.value.recoveredItems,
          attempts, status: 'ready', retryable: false };
      } catch (error) {
        return { dataInstanceId: id, recoveredCount: 0, status: 'failed', attempts,
          error: error instanceof Error ? error.message : String(error), retryable: true };
      }
    }).then(result => {
      if (recovering.get(id) === work) {
        recoveryResults.set(id, result);
        recovering.delete(id);
      }
      return result;
    });
    recovering.set(id, work);
    return work;
  };
  return {
    recoverProvider,
    recoveryResults,
    forget(id: string) {
      recoveryResults.delete(id);
      recovering.delete(id);
    },
  };
}

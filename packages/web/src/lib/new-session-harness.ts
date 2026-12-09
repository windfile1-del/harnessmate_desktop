import type { HarnessInfo } from '@harnessmate/protocol';

export function resolveNewSessionHarness<T extends Pick<HarnessInfo, 'id' | 'health'>>(
  harnesses: readonly T[],
  chosenId: string | null,
  presetId: string | null,
): T | undefined {
  return harnesses.find((harness) => harness.id === chosenId)
    ?? harnesses.find((harness) => harness.id === presetId)
    ?? harnesses.find((harness) => harness.health === 'ready')
    ?? harnesses[0];
}

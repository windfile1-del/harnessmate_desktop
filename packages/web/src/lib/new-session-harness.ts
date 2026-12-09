import type { HarnessInfo } from '@harnessmate/protocol';
import { canStartHarness } from './harness-availability';

export function resolveNewSessionHarness<T extends Pick<HarnessInfo, 'id' | 'health'>>(
  harnesses: readonly T[],
  chosenId: string | null,
  presetId: string | null,
): T | undefined {
  // Retain an explicit choice if its status changes so we never start a different engine silently.
  // Only automatically select an engine that has passed discovery.
  return harnesses.find((harness) => harness.id === chosenId)
    ?? harnesses.find((harness) => harness.id === presetId)
    ?? harnesses.find(canStartHarness);
}

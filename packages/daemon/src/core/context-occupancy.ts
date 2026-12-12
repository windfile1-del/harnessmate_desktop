import type { TokenUsage } from '@harnessmate/protocol';

export interface NativeContextReport {
  nativeSessionId: string;
  contextTokens: number;
  modelContextWindow: number;
}

// Only call with the current wire session identity and counts from one native report.
export function readNativeContextReport(
  nativeSessionId: string | null,
  contextTokens: unknown,
  modelContextWindow: unknown,
): NativeContextReport | null {
  if (
    !nativeSessionId ||
    typeof contextTokens !== 'number' || !Number.isSafeInteger(contextTokens) || contextTokens < 0 ||
    typeof modelContextWindow !== 'number' || !Number.isSafeInteger(modelContextWindow) || modelContextWindow <= 0
  ) return null;
  return { nativeSessionId, contextTokens, modelContextWindow };
}

export function clearContextSnapshot(harnessId: string, usage: TokenUsage | null) {
  return { type: 'usage.updated' as const, turnId: null, payload: { harnessId, usage, contextSnapshot: null } };
}

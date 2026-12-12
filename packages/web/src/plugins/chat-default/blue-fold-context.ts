import type { CanonicalEvent, Session } from '@harnessmate/protocol';
import type { ContextWindowMeter } from '../../lib/harness-meta';

type CurrentContext = Pick<Session, 'id' | 'harnessId' | 'nativeSessionId' | 'model' | 'actualModel'>;

export type RuntimeContextSnapshot = {
  harnessId: string;
  nativeSessionId: string;
  requestedModel: string | null;
  actualModel: string | null;
  contextTokens: number;
  modelContextWindow: number;
};

/** The event carries one atomic native report; legacy cumulative usage is not a substitute. */
export function readRuntimeContextSnapshot(event: CanonicalEvent): RuntimeContextSnapshot | null {
  const raw = event.payload.contextSnapshot;
  if (event.type !== 'usage.updated' || !raw || typeof raw !== 'object') return null;
  const { harnessId, nativeSessionId, requestedModel, actualModel, contextTokens, modelContextWindow } =
    raw as Record<string, unknown>;
  if (
    typeof harnessId !== 'string' || !harnessId || harnessId !== event.payload.harnessId ||
    typeof nativeSessionId !== 'string' || !nativeSessionId ||
    requestedModel !== null && typeof requestedModel !== 'string' ||
    actualModel !== null && typeof actualModel !== 'string' ||
    typeof contextTokens !== 'number' || !Number.isSafeInteger(contextTokens) || contextTokens < 0 ||
    typeof modelContextWindow !== 'number' || !Number.isSafeInteger(modelContextWindow) || modelContextWindow <= 0
  ) return null;
  return { harnessId, nativeSessionId, requestedModel, actualModel, contextTokens, modelContextWindow };
}

// Scope to the locally loaded live tail. Never walk unbounded history on a streaming frame.
const MAX_SCANNED_EVENTS = 1024;

export function resolveBlueFoldContextMeter(
  session: CurrentContext | null | undefined,
  chunks: readonly (readonly CanonicalEvent[])[] | undefined,
): ContextWindowMeter | null {
  if (!session?.nativeSessionId || !chunks?.length) return null;
  let scanned = 0;
  for (let c = chunks.length - 1; c >= 0; c--) {
    const chunk = chunks[c];
    if (!chunk) continue;
    for (let i = chunk.length - 1; i >= 0; i--) {
      if (scanned++ >= MAX_SCANNED_EVENTS) return null;
      const event = chunk[i];
      if (!event || event.sessionId !== session.id) continue;
      if (event.type === 'session.harness_switched' || event.type === 'checkpoint.reverted') return null;
      if (event.payload.harnessId !== session.harnessId) continue;
      if (event.type === 'session.model_confirmed' && event.payload.actualModel !== (session.actualModel ?? null)) {
        return null;
      }
      if (event.type !== 'usage.updated') continue;
      const snapshot = readRuntimeContextSnapshot(event);
      if (
        !snapshot ||
        snapshot.nativeSessionId !== session.nativeSessionId ||
        snapshot.requestedModel !== session.model ||
        snapshot.actualModel !== (session.actualModel ?? null)
      ) return null;
      const { contextTokens: usedTokens, modelContextWindow: maxTokens } = snapshot;
      const usagePercent = Math.round((usedTokens / maxTokens) * 100);
      return {
        usedTokens, maxTokens, usagePercent,
        cachedTokens: 0, cacheHitRate: null, isEstimated: false,
        level: usagePercent >= 85 ? 'critical' : usagePercent >= 70 ? 'warning' : 'normal',
      };
    }
  }
  return null;
}

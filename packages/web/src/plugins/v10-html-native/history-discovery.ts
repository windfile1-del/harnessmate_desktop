import type { HistoryRef, HistorySourceDiscoverResponse } from '@harnessmate/plugin-api';

/** Two authorized sources may legitimately use the same native session ID. */
export function historyRefKey(ref: HistoryRef): string {
  return JSON.stringify([ref.sourceInstanceId, ref.sourceId, ref.nativeSessionId]);
}

export function combineHistoryPages(
  previous: HistorySourceDiscoverResponse | null,
  page: HistorySourceDiscoverResponse,
  consumedCursor?: string,
): HistorySourceDiscoverResponse {
  const sessions = new Map((previous?.sessions ?? []).map(item => [historyRefKey(item.ref), item] as const));
  for (const item of page.sessions) sessions.set(historyRefKey(item.ref), item);
  return { sessions: [...sessions.values()], nextCursor: page.nextCursor === consumedCursor ? null : page.nextCursor };
}

import { frontendPerfDiagnostics } from '../../lib/perf-diagnostics';

export type ViewStatePatch = Record<string, unknown>;
type ViewWriteKind = 'draft' | 'timeline';

interface PendingWrite {
  patch?: ViewStatePatch;
  inFlight?: ViewStatePatch;
  timer?: ReturnType<typeof setTimeout>;
  failureCount: number;
}

export function createViewStatePersistence(
  write: (sessionId: string, patch: ViewStatePatch) => Promise<number | undefined>,
  onDraftFailure: (error: unknown) => void,
) {
  const sessions = new Map<string, Partial<Record<ViewWriteKind, PendingWrite>>>();
  const acknowledgedRevisions = new Map<string, number>();
  let closed = false;

  const cancelTimer = (entry: PendingWrite) => {
    if (entry.timer === undefined) return;
    clearTimeout(entry.timer);
    entry.timer = undefined;
    frontendPerfDiagnostics.adjustPluginTimer(-1);
  };

  const queueTimer = (sessionId: string, kind: ViewWriteKind, entry: PendingWrite, delayMs: number) => {
    frontendPerfDiagnostics.adjustPluginTimer(1);
    entry.timer = setTimeout(() => flush(sessionId, kind), delayMs);
  };

  function flush(sessionId: string, kind: ViewWriteKind) {
    const fields = sessions.get(sessionId);
    const entry = fields?.[kind];
    if (!fields || !entry) return;
    cancelTimer(entry);
    if (entry.inFlight || !entry.patch) return;
    const patch = entry.patch;
    entry.patch = undefined;
    entry.inFlight = patch;

    void write(sessionId, patch).then(
      (revision) => {
        if (revision !== undefined) {
          acknowledgedRevisions.set(sessionId, Math.max(revision, acknowledgedRevisions.get(sessionId) ?? 0));
        }
        entry.inFlight = undefined;
        entry.failureCount = 0;
        if (entry.patch) {
          if (entry.timer === undefined) flush(sessionId, kind);
          return;
        }
        delete fields[kind];
        if (!fields.draft && !fields.timeline) sessions.delete(sessionId);
      },
      (error) => {
        entry.inFlight = undefined;
        // Retry the failed keys without replacing edits made during the request.
        entry.patch = { ...patch, ...entry.patch };
        const failures = ++entry.failureCount;
        if (!closed && kind === 'draft') {
          if (failures === 1) onDraftFailure(error);
          // A short failure need not cause a WebSocket reconnect. Retry in
          // place, but stop automatic writes if the provider stays unavailable.
          if (failures <= 3 && entry.timer === undefined) {
            queueTimer(sessionId, kind, entry, 1_000 * 2 ** (failures - 1));
          }
        }
      },
    );
  }

  const flushSession = (sessionId: string) => {
    flush(sessionId, 'draft');
    flush(sessionId, 'timeline');
  };

  return {
    queue(sessionId: string, kind: ViewWriteKind, patch: ViewStatePatch, delayMs: number) {
      if (closed) return;
      const fields = sessions.get(sessionId) ?? {};
      sessions.set(sessionId, fields);
      const entry = (fields[kind] ??= { failureCount: 0 });
      entry.patch = { ...entry.patch, ...patch };
      cancelTimer(entry);
      if (delayMs === 0) {
        flush(sessionId, kind);
      } else {
        queueTimer(sessionId, kind, entry, delayMs);
      }
    },
    protectedFields(sessionId: string): ViewStatePatch {
      const fields = sessions.get(sessionId);
      return {
        ...fields?.draft?.inFlight,
        ...fields?.draft?.patch,
        ...fields?.timeline?.inFlight,
        ...fields?.timeline?.patch,
      };
    },
    acknowledgedRevision: (sessionId: string) => acknowledgedRevisions.get(sessionId) ?? -1,
    flushSession,
    retryFailed() {
      for (const [sessionId, fields] of sessions) {
        if (fields.draft?.failureCount) flush(sessionId, 'draft');
        if (fields.timeline?.failureCount) flush(sessionId, 'timeline');
      }
    },
    dispose() {
      closed = true;
      for (const sessionId of sessions.keys()) flushSession(sessionId);
    },
  };
}

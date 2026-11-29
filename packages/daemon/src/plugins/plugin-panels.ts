import type {
  CanonicalEvent,
  CanonicalEventType,
  PluginDataPanel,
  PluginPanelQuery,
  PluginPanelSnapshot,
  PluginProjection,
  PluginTurnRow,
  Session,
} from '@harnessmate/protocol';
import type { SessionDataClient } from '../core/session-data-client.js';
import { readRecordedTurnEvidence } from '../core/task-ledger-service.js';

const TERMINAL_TURN_EVENTS = new Set(['turn.completed', 'turn.failed', 'turn.cancelled']);

async function fetchAllSessionEvents(dataClient: SessionDataClient, sessionId: string): Promise<CanonicalEvent[]> {
  const events: CanonicalEvent[] = [];
  let afterSeq = 0;
  for (let page = 0; page < 50; page += 1) {
    const res = await dataClient.listEvents({ sessionId, afterSeq, limit: 2000 });
    for (const ev of res.events) {
      events.push({
        sessionId: ev.sessionId,
        seq: ev.seq,
        type: ev.type as CanonicalEventType,
        turnId: ev.turnId,
        payload: ev.payload,
        createdAt: ev.createdAt,
      });
    }
    if (!res.hasMore || res.events.length === 0) break;
    const next = res.events[res.events.length - 1]!.seq;
    if (next <= afterSeq) break;
    afterSeq = next;
  }
  return events;
}

export async function readPluginPanel(
  dataClient: SessionDataClient,
  session: Session,
  panel: PluginDataPanel,
  projection: PluginProjection,
  query: PluginPanelQuery,
): Promise<PluginPanelSnapshot> {
  const pageSize = 25;
  const targetSessions: Array<{ id: string; title: string; cwd: string }> =
    projection.scope === 'workspace'
      ? (await dataClient.listSessions({ workspaceId: session.workspaceId, includeArchived: true })).map((s) => ({
          id: s.id,
          title: s.title,
          cwd: s.cwd,
        }))
      : [{ id: session.id, title: session.title, cwd: session.cwd }];

  const directories = new Map<string, string>(targetSessions.map((s) => [s.id, s.cwd]));
  const allowedEvents = new Set<string>(projection.events);
  const eventsBySession = new Map<string, CanonicalEvent[]>();

  const matchingRows: Array<PluginTurnRow & { seq: number }> = [];
  for (const s of targetSessions) {
    const events = await fetchAllSessionEvents(dataClient, s.id);
    eventsBySession.set(s.id, events);
    const latestTerminalByTurn = new Map<string, CanonicalEvent>();
    for (const ev of events) {
      if (!ev.turnId || !TERMINAL_TURN_EVENTS.has(ev.type)) continue;
      if (ev.payload?.maintenance === true || ev.payload?.maintenance === 1) continue;
      const prev = latestTerminalByTurn.get(ev.turnId);
      if (!prev || ev.seq > prev.seq) {
        latestTerminalByTurn.set(ev.turnId, ev);
      }
    }
    for (const ev of latestTerminalByTurn.values()) {
      if (!allowedEvents.has(ev.type)) continue;
      matchingRows.push({
        seq: ev.seq,
        sessionId: s.id,
        sessionTitle: s.title,
        turnId: ev.turnId!,
        harnessId: typeof ev.payload?.harnessId === 'string' ? ev.payload.harnessId : null,
        imported: Boolean(ev.payload?.imported),
        event: ev.type as PluginTurnRow['event'],
        timestamp: ev.createdAt,
      });
    }
  }

  const countMap = new Map<string, Pick<PluginTurnRow, 'event' | 'harnessId'> & { count: number }>();
  for (const row of matchingRows) {
    const key = `${row.event}::${row.harnessId ?? ''}`;
    const existing = countMap.get(key);
    if (existing) existing.count += 1;
    else countMap.set(key, { event: row.event, harnessId: row.harnessId, count: 1 });
  }
  const counts = [...countMap.values()];

  const filtered = matchingRows.filter(
    (row) =>
      (!query.event || row.event === query.event) &&
      (!query.harnessId || row.harnessId === query.harnessId),
  );
  filtered.sort((a, b) => {
    if (b.timestamp !== a.timestamp) return b.timestamp - a.timestamp;
    if (b.sessionId !== a.sessionId) return b.sessionId.localeCompare(a.sessionId);
    return b.seq - a.seq;
  });

  const total = filtered.length;
  const pageRows = query.offset < total ? filtered.slice(query.offset, query.offset + pageSize) : [];
  const showFiles = panel.columns.some(({ field }) => field === 'changed_files');
  const showVerifications = panel.columns.some(({ field }) => field === 'verifications');

  return {
    scope: projection.scope,
    counts,
    total,
    pageSize,
    rows: pageRows.map((row) => {
      if (!showFiles && !showVerifications) return row;
      const toolEvents = (eventsBySession.get(row.sessionId) ?? []).filter(
        (ev) =>
          ev.turnId === row.turnId &&
          ev.seq <= row.seq &&
          (ev.type === 'tool.call.started' || ev.type === 'tool.call.completed'),
      );
      const evidence = readRecordedTurnEvidence(toolEvents, directories.get(row.sessionId) ?? session.cwd);
      return {
        ...row,
        ...(showFiles ? { files: evidence.files } : {}),
        ...(showVerifications ? { verifications: evidence.verifications } : {}),
      };
    }),
  };
}

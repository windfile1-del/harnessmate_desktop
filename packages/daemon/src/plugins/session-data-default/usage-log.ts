import type { UsageHistoryHint, PluginSqlTxV1, SessionUsageLogDto, SessionTokenUsageDto } from '@harnessmate/plugin-api';
import { TokenUsageSchema } from '@harnessmate/protocol';

type Reading = { delta?: SessionTokenUsageDto; usage?: SessionTokenUsageDto };
function parse(raw: string | null): Reading {
  try { return JSON.parse(raw ?? '{}') ?? {}; } catch { return {}; }
}
function valid(value: unknown) {
  const parsed = TokenUsageSchema.safeParse(value);
  return parsed.success && value && typeof value === 'object' && 'inputTokens' in value && 'outputTokens' in value
    ? parsed.data : null;
}


export function hasCounters(u?: SessionTokenUsageDto | null) {
  return Boolean(u && (u.inputTokens || u.outputTokens || u.cachedTokens || u.cacheReadTokens || u.costUsd));
}

export function usageDelta(payload: string, previous?: string) {
  const reading = parse(payload);
  const snapshot = valid(reading.usage);
  const direct = valid(reading.delta);
  if (direct) return { delta: direct, derived: false, snapshot };
  // Switching harnesses emits an explicit null snapshot. This resets the
  // baseline, whereas a malformed previous record cannot be subtracted.
  const priorReading = previous ? parse(previous) : undefined;
  const prior = valid(priorReading?.usage);
  if (!snapshot || (previous && !prior && priorReading?.usage !== null)) return { delta:null, derived:true, snapshot };
  const cached = snapshot.cachedTokens ?? snapshot.cacheReadTokens;
  const delta = valid({
    inputTokens: snapshot.inputTokens - (prior?.inputTokens ?? 0),
    outputTokens: snapshot.outputTokens - (prior?.outputTokens ?? 0),
    cachedTokens: cached == null ? undefined : cached - (prior?.cachedTokens ?? prior?.cacheReadTokens ?? 0),
    costUsd: snapshot.costUsd == null || snapshot.costUsd === prior?.costUsd
      ? undefined : snapshot.costUsd - (prior?.costUsd ?? 0),
  });
  return { delta, derived:true, snapshot };
}

function measure(tx: PluginSqlTxV1, row: SessionUsageLogDto, stored: string | null, hints: UsageHistoryHint[]) {
  const direct = valid(parse(stored));
  if (hasCounters(direct)) {
    row.usage = direct;
    row.usageSource = 'run';
    return;
  }
  const events = tx.query<{seq:number;payload_json:string}>(
    "SELECT seq,payload_json FROM session_events WHERE session_id=? AND turn_id=? AND type IN ('usage.updated','turn.started','message.assistant.delta','tool.call.started') AND type='usage.updated' ORDER BY seq",
    [row.sessionId,row.turnId]);
  if (!events.length) return;
  const contextSizes: number[] = [];
  let derived = false;
  const sum: SessionTokenUsageDto = { inputTokens:0, outputTokens:0 };
  let priced = true;
  for (const event of events) {
    const previous = tx.get<{payload_json:string}>(
      "SELECT payload_json FROM session_events WHERE session_id=? AND type='usage.updated' AND seq<? ORDER BY seq DESC LIMIT 1",
      [row.sessionId,event.seq]);
    const reading = usageDelta(event.payload_json,previous?.payload_json);
    const delta = reading.delta;
    if (!delta && parse(event.payload_json).usage === null) continue;
    if (!delta) return;
    if (reading.snapshot?.contextTokens) contextSizes.push(reading.snapshot.contextTokens);
    derived ||= reading.derived;
    sum.inputTokens += delta.inputTokens;
    sum.outputTokens += delta.outputTokens;
    const cached = delta.cachedTokens ?? delta.cacheReadTokens;
    if (cached != null) sum.cachedTokens = (sum.cachedTokens ?? 0) + cached;
    if (delta.costUsd == null) priced = false;
    else sum.costUsd = (sum.costUsd ?? 0) + delta.costUsd;
  }
  if (!priced) delete sum.costUsd;
  if (!hasCounters(sum) && contextSizes.length) {
    const binding = tx.get<{native_session_id:string}>(
      'SELECT native_session_id FROM session_harness_bindings WHERE session_id=? AND harness_id=?',
      [row.sessionId,row.instanceId]);
    if (binding?.native_session_id) hints.push({nativeSessionId:binding.native_session_id,contextSizes,
      instanceId:row.instanceId,runId:row.runId,startedAt:row.startedAt,endedAt:row.endedAt??null});
    return;
  }
  row.usage = sum;
  row.usageSource = derived ? 'difference' : 'events';
}

export function readUsageLog(tx: PluginSqlTxV1, req:{before?:number;limit:number}) {
  const limit = Number.isSafeInteger(req.limit) ? Math.min(250,Math.max(1,req.limit)) : 100;
  const page = tx.query<Omit<SessionUsageLogDto,'tools'|'usageSource'> & {cursor:number; stored:string|null}>(
    `SELECT r.rowid AS cursor,r.run_id AS runId,r.session_id AS sessionId,r.turn_id AS turnId,
       r.instance_id AS instanceId,r.driver_id AS driverId,r.model,r.status,r.failure_class AS failureClass,
       r.started_at AS startedAt,r.ended_at AS endedAt,r.usage_json AS stored,
       s.workspace_id AS workspaceId,substr(s.title,1,160) AS title,substr(w.name,1,120) AS project,
       (SELECT json_extract(e.payload_json,'$.actualModel') FROM session_events e
        WHERE e.session_id=r.session_id AND e.turn_id=r.turn_id
          AND e.type IN ('usage.updated','turn.started','message.assistant.delta','tool.call.started')
          AND e.type IN ('turn.started','message.assistant.delta') AND json_valid(e.payload_json)
          AND json_type(e.payload_json,'$.actualModel')='text' ORDER BY e.seq DESC LIMIT 1) AS actualModel,
       (SELECT e.created_at FROM session_events e WHERE e.session_id=r.session_id AND e.turn_id=r.turn_id
          AND e.type IN ('usage.updated','turn.started','message.assistant.delta','tool.call.started')
          AND e.type='message.assistant.delta' ORDER BY e.seq LIMIT 1) - r.started_at AS firstOutputMs
     FROM session_runs r JOIN sessions s ON s.id=r.session_id JOIN workspaces w ON w.id=s.workspace_id
     WHERE r.rowid < ? ORDER BY r.rowid DESC LIMIT ?`,
    [req.before ?? Number.MAX_SAFE_INTEGER,limit+1]);
  const hints: UsageHistoryHint[] = [];
  const rows = page.slice(0,limit).map(({cursor,stored,...base}):SessionUsageLogDto => {
    const tools = tx.query<{name:string;n:number}>(
      `SELECT substr(json_extract(payload_json,'$.toolName'),1,96) AS name,count(*) AS n FROM session_events
       WHERE session_id=? AND turn_id=? AND type IN ('tool.call.started','tool.call.completed')
         AND type='tool.call.started' AND json_valid(payload_json) AND json_type(payload_json,'$.toolName')='text'
       GROUP BY name ORDER BY n DESC LIMIT 100`,[base.sessionId,base.turnId]);
    const row:SessionUsageLogDto = {...base,usage:null,usageSource:'unknown',tools:tools.map(t=>[t.name,t.n])};
    measure(tx,row,stored,hints);
    return row;
  });
  return { rows, hints, next:page.length>limit ? page[limit-1]!.cursor : null };
}

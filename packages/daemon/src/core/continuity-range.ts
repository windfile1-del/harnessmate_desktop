import type { CanonicalEvent } from '@harnessmate/protocol';
import type { SessionDataClient } from './session-data-client.js';

const transcript = new Set([
  'message.user', 'message.assistant.delta', 'message.assistant.completed',
  'tool.call.started', 'tool.call.completed', 'turn.started', 'turn.completed',
  'turn.failed', 'turn.cancelled', 'subagent.cohort_completed', 'usage.updated',
]);

/** Both compilers consume the same event interval (after, through]. Never feed
 * historical handoff packets back into the history, or cache a partial page. */
export async function readContinuityRange(
  client: Pick<SessionDataClient,'listEvents'>, sessionId: string, after: number, through?: number,
): Promise<CanonicalEvent[]> {
  const out: CanonicalEvent[] = [];
  let cursor = after;
  while (through === undefined || cursor < through) {
    const page = await client.listEvents({sessionId, afterSeq: cursor, throughSeq: through, limit: 500});
    if (!page.events.length && !page.hasMore) break;
    const start = cursor;
    for (const event of page.events) {
      if (through !== undefined && event.seq > through) return out;
      if (event.sessionId !== sessionId || event.seq <= cursor) throw new Error('交接记录不属于当前会话或顺序异常');
      cursor = event.seq;
      if (!transcript.has(event.type) || event.payload.maintenance === true) continue;
      if (event.type === 'usage.updated' && !event.payload.contextSnapshot) continue;
      // Avoid retaining an entire event per streamed token.
      const prev = out.at(-1);
      if (prev && event.type === 'message.assistant.delta' && prev.type === event.type &&
          prev.turnId === event.turnId && prev.payload.harnessId === event.payload.harnessId) {
        prev.payload.text = String(prev.payload.text ?? '') + String(event.payload.text ?? '');
        prev.seq = event.seq;
      } else {
        out.push({...event, turnId: event.turnId ?? null, type:event.type as CanonicalEvent['type'],
          payload:{...event.payload}});
      }
    }
    if (!page.hasMore) break;
    if (cursor === start) throw new Error('交接事件分页未前进，不能确认历史范围');
  }
  return out;
}

import { describe, expect, it } from 'vitest';
import { buildTimeline } from '../src/plugins/v10-html-native/RoomProjection';
import type { Session, CanonicalEvent } from '@harnessmate/protocol';
import { checkSendReceipt, steeringTarget } from '@harnessmate/protocol';

describe('live turn controls', () => {
  const session = { id: 's', harnessId: 'bound', status: 'running' } as Session;
  const start = { seq: 1, sessionId: 's', turnId: 't', type: 'turn.started',
    payload: { harnessId: 'bound', supportsActiveSteering: true } } as CanonicalEvent;
  it('requires explicit capability in this live turn and blocks approvals and stale targets', () => {
    expect(steeringTarget(session, [[start]])).toBe('t');
    expect(steeringTarget(session, [[{ ...start, payload: {} }]])).toBeUndefined();
    expect(steeringTarget({ ...session, pendingApprovalCount: 1 }, [[start]])).toBeUndefined();
    expect(steeringTarget(session, [[start], [{ ...start, type: 'turn.failed' }]])).toBeUndefined();
    expect(steeringTarget({ ...session, harnessId: 'new' }, [[start]])).toBeUndefined();
  });
  it('keeps every user instruction visible with its own timeline identity', () => {
    const ev = (seq: number, text: string, steered: boolean): CanonicalEvent => ({
      ...start, type: 'message.user', seq, payload: { text, steered },
    });
    const events = [ev(1,'first',false),{...start, seq:2},ev(3,'append',true),ev(4,'another',true)];
    const rows = buildTimeline(events, 's').filter(item => item.kind === 'user');
    expect(rows.map(row => row.text)).toEqual(['first','append','another']);
    expect(new Set(rows.map(row => row.id)).size).toBe(3);
    expect(steeringTarget(session, [events])).toBe('t');
  });
  it('never treats pending, unknown or failed responses as delivery', () => {
    for (const status of ['failed','cancelled','unknown'] as const) {
      expect(() => checkSendReceipt({ status })).toThrow();
    }
    expect(() => checkSendReceipt({ steerStatus: 'pending' })).toThrow();
    expect(() => checkSendReceipt({ steerStatus: 'accepted' })).not.toThrow();
  });
});

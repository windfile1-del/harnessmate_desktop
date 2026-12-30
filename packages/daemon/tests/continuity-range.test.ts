import { expect, it } from 'vitest';
import { readContinuityRange } from '../src/core/continuity-range.js';

it('reads past 40,000 events, skips nested handoffs, and excludes data after the input boundary',async()=>{
  const client:Parameters<typeof readContinuityRange>[0]={
    async listEvents({afterSeq=0,limit=500}) {
      const events=Array.from({length:limit},(_,i)=>{
        const seq=afterSeq+i+1;
        const type=seq===40_004?'turn.cancelled':seq>=40_001?'message.assistant.delta':'handoff.snapshot';
        return {seq,sessionId:'s',turnId:'t',type,payload:{text:String(seq)},createdAt:seq};
      });
      return {events,hasMore:true} as never;
    },
  };
  const data=await readContinuityRange(client,'s',0,40_004);
  expect(data.map(e=>e.seq)).toEqual([40_003,40_004]);
  expect(data[0]?.payload.text).toBe('400014000240003');
  expect(data[1]?.type).toBe('turn.cancelled');
});

it('rejects a stalled page and records from a different session',async()=>{
  for(const events of [[],[{sessionId:'foreign',seq:1,type:'message.user',payload:{}}]]) {
    const client={listEvents:async()=>({events,hasMore:true} as never)};
    await expect(readContinuityRange(client,'s',0,10)).rejects.toThrow();
  }
});

import { renderToStaticMarkup } from 'react-dom/server';
import type { Session, CanonicalEvent } from '@harnessmate/protocol';
import { expect, it } from 'vitest';
import { HandoffHistory, receiptState } from '../src/plugins/v10-html-native/HandoffPanel';
import { formatAttentionNotice } from '../src/plugins/v10-html-native/attention-notifier';
import type { DeskApp } from '../src/plugins/v10-html-native/desk-types';

const snapshot:CanonicalEvent = {
  sessionId:'main',turnId:'t',seq:11,createdAt:1,type:'handoff.snapshot',
  payload:{snapshotId:'attempt',targetHarnessId:'agy',driver:'prompt_envelope',content:'<script>history</script>',
    coverage:{native:'resume',retainedTurns:2,earlierTurns:12,shortenedTurns:1,omittedItems:13,interruptedTurns:1,cohortResults:2}},
};
const receipt:CanonicalEvent = {...snapshot,seq:12,type:'handoff.snapshot_delivered'};
const completed:CanonicalEvent = {...snapshot,seq:13,type:'turn.completed'};
it('matches delivery to the exact attempt and rejects stale or interrupted receipts',()=>{
  expect(receiptState(snapshot,[{...receipt,sessionId:'other'},completed])).toBe('发送未确认');
  expect(receiptState(snapshot,[{...receipt,payload:{...receipt.payload,driver:'codex_inject_items'}},completed])).toBe('发送未确认');
  expect(receiptState(snapshot,[receipt])).toBe('已发送 · 轮次完成未确认');
  expect(receiptState(snapshot,[receipt,completed])).toBe('已发送 · 轮次完成');
  expect(receiptState(snapshot,[receipt,{...completed,type:'turn.cancelled'}])).toBe('本轮中断或失败');
});
it('shows coverage and escaped text only for the active room',()=>{
  const app={events:[snapshot,receipt,completed,{...snapshot,sessionId:'other',payload:{content:'foreign'}}]} as unknown as DeskApp;
  const html=renderToStaticMarkup(<HandoffHistory app={app} session={{id:'main',harnessId:'agy'} as Session}/>);
  expect(html).toContain('复用原生会话');
  expect(html).toContain('中断或失败 1 轮');
  expect(html).toContain('子任务结果 2 批');
  expect(html).toContain('&lt;script&gt;');
  expect(html).not.toContain('foreign');
});
it('routes a cohort notification to the parent even if no automatic turn is permitted',()=>{
  const n=formatAttentionNotice({kind:'cohort_finished',timestamp:123,sessionId:'parent',sessionTitle:'任务',harnessId:'agy',summary:'批次 7 已结束'});
  expect(n?.sessionId).toBe('parent');
  expect(n?.body).toContain('批次 7');
});

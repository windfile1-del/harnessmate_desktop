import { expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { CanonicalEvent } from '@harnessmate/protocol';
import { buildTimeline } from '../src/plugins/v10-html-native/RoomProjection';
import { CodePanel } from '../src/plugins/v10-html-native/Answer';
import { addedDraftContent } from '../src/plugins/v10-html-native/ExtensionTray';
import { reviewedPackage } from '../src/plugins/v10-html-native/DraftReview';

const ev = (seq:number,type:CanonicalEvent['type'],payload:Record<string,unknown>):CanonicalEvent =>
  ({seq,type,payload,createdAt:seq*10,sessionId:'s',turnId:'t'});

it('keeps intermediate messages between tool groups and reconciles final text without duplicate replies',()=>{
  const final=ev(9,'message.assistant.completed',{messageId:'final',text:'答案'});
  const rows=buildTimeline([
    ev(1,'message.assistant.delta',{text:'进'}),
    ev(2,'message.assistant.completed',{messageId:'progress',text:'进度'}),
    ev(3,'tool.call.started',{toolCallId:'a',input:{command:'pnpm test'}}),
    ev(4,'message.assistant.completed',{messageId:'next',text:'第二步'}),
    ev(5,'tool.call.completed',{toolCallId:'a',status:'error',output:'missing test'}),
    ev(6,'tool.call.started',{toolCallId:'b'}),
    ev(7,'message.assistant.delta',{messageId:'final',text:'答'}),
    final,final,ev(10,'turn.completed',{}),
  ],'s');
  expect(rows).toMatchObject([
    {kind:'assistant',text:'进度',interim:true},
    {kind:'run',state:'ready',steps:[{state:'blocking',command:'pnpm test',output:'missing test',duration:20}]},
    {kind:'assistant',text:'第二步',interim:true},
    {kind:'run',state:'ready',steps:[{state:'blocking',outcome:'unfinished'}]},
    {kind:'assistant',text:'答案',streaming:false},
  ]);
});

it('separates command inputs, patches and output and respects clipping',()=>{
  const start=ev(1,'tool.call.started',{toolCallId:'a',toolKind:'file_edit',input:{changes:[{path:'a.ts',diff:'+x'}]}});
  const stream=ev(2,'tool.call.delta',{toolCallId:'a',diffDelta:'+x',outputDelta:'first'});
  expect(buildTimeline([start,stream],'s')).toMatchObject([{steps:[{path:'a.ts',diff:'+x',output:'first'}]}]);
  expect(buildTimeline([start,stream,ev(3,'tool.call.completed',{
    toolCallId:'a',status:'success',output:'o'.repeat(17000),diff:'-x\n+y',
  })],'s')).toMatchObject([{steps:[{input:expect.stringContaining('a.ts'),diff:'-x\n+y',output:'o'.repeat(16000),clipped:true}]}]);
});

it('renders inert numbered code with bounded initial output and distinguishes patch metadata',()=>{
  const html=renderToStaticMarkup(<CodePanel language="diff" value={'@@ hunk\n-removed\n+<script>\n'+'a\n'.repeat(30)}/>);
  expect(html).toContain('source-line hunk');
  expect(html).toContain('source-line minus');
  expect(html).toContain('source-line plus');
  expect(html).not.toContain('<script>');
  expect(html).toContain('data-line="14"');
  expect(html).not.toContain('data-line="15"');
});

it('imports only additions from a peer and ignores old content, duplicates and clears',()=>{
  const one={id:'one',kind:'file_ref',name:'one.md',relativePath:'one.md'};
  const two={...one,id:'two'};
  const before={text:'peer',attachments:[one]};
  expect(addedDraftContent(before,{text:'peer\n\n摘录',attachments:[one,two,two]})).toEqual({text:'摘录',attachments:[two]});
  expect(addedDraftContent(before,{})).toEqual({text:'',attachments:[]});
  expect(addedDraftContent(before,{text:'replacement'}).text).toBe('');
});

it('prepares only verified drafts for explicit trust and pins their digest',()=>{
  const files={'harnessmate-plugin.json':JSON.stringify({id:'example',name:'插件'})};
  const draft={digest:'a'.repeat(64),verified:true,files};
  expect(reviewedPackage(draft)?.request).toMatchObject({expectedDigest:draft.digest,files});
  expect(reviewedPackage({...draft,draftId:'prior'})?.request).not.toHaveProperty('files');
  expect(reviewedPackage({...draft,verified:false})).toBeUndefined();
  expect(reviewedPackage({...draft,digest:'invalid'})).toBeUndefined();
  expect(reviewedPackage({...draft,files:{}})).toBeUndefined();
});

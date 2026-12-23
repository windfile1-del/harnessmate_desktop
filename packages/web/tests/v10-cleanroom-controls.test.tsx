import type { CanonicalEvent, HarnessInfo, Session } from '@harnessmate/protocol';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { ComposerControls, ContextControl, getActualEfforts, realContextParts } from '../src/plugins/v10-html-native/Controls';
import type { DeskApp } from '../src/plugins/v10-html-native/desk-types';

const session={id:'s',harnessId:'codex-local',harnessKind:'codex',nativeSessionId:'native-A',model:'with-low',actualModel:'native-model',reasoningEffort:'low',status:'idle'} as Session;
const harness={id:'codex-local',displayName:'Codex',kind:'codex',defaultModelId:'with-low',models:[
  {id:'with-low',displayName:'本机模型 A',supportedEfforts:['low']},
  {id:'default-ranges',displayName:'本机模型 B'},
],capabilities:{reasoningEfforts:['low','high']}} as unknown as HarnessInfo;
const event=(sessionId:string,type:CanonicalEvent['type'])=>({sessionId,type,seq:1,turnId:null,createdAt:1,payload:{}} satisfies CanonicalEvent);
const app={session,harnesses:[harness],connected:true,events:[event('s','message.user'),event('s','message.assistant.delta'),event('s','message.assistant.completed'),
  event('s','session.harness_switched'),event('other','message.user')], draft:'字🙂', draftAttachments:[],eventsMore:true,dialog:null,
  verifiedContext:null,openDialog:vi.fn()} as unknown as DeskApp;

describe('V10 approved HTML cleanroom controls',()=>{
  it('uses the prototype classes and ids without opening a dialog or mutating the real session during render',()=>{
    const html=renderToStaticMarkup(<ComposerControls app={app}/>);
    for(const id of ['live-engine','live-model','p8-recipes-open'])expect(html).toContain(`id="${id}"`);
    expect(html).not.toContain('id="live-reason"');
    expect(html).toContain('hm-live-effort-chip');
    expect(html).toContain('低');
    expect(html).toContain('p10-model-chevron');
    expect(html).toContain('本机模型 A');
    expect(app.openDialog).not.toHaveBeenCalled();
  });
  it('only includes supported engine/model effort choices',()=>{
    expect(getActualEfforts(harness,'with-low')).toEqual(['low']);
    expect(getActualEfforts(harness,'default-ranges')).toEqual(['low','high']);
    expect(getActualEfforts(undefined,null)).toEqual([]);
  });
  it('counts local records without counting stream deltas, another session or UTF-16 code units',()=>{
    const parts=realContextParts(app);
    expect(parts.map(row=>row.value)).toEqual([2,1,0,1]);
    expect(parts[3]?.desc).toContain('2 个字符');
    expect(renderToStaticMarkup(<ContextControl app={app}/>)).toContain('本页 4 项记录，不代表 Token 用量');
  });
  it('shows the real ratio only when all native identity metadata matches',()=>{
    const verifiedContext={harnessId:'codex-local',nativeSessionId:'native-A',requestedModel:'with-low',actualModel:'native-model',contextTokens:5000,modelContextWindow:20000};
    const yes=renderToStaticMarkup(<ContextControl app={{...app,verifiedContext}}/>);
    expect(yes).toContain('5,000 / 20,000 tokens');
    expect(yes).toContain('25%');
    for (const changed of [{harnessId:'other'},{nativeSessionId:'other'},{requestedModel:'other'},{actualModel:'other'},{modelContextWindow:0}]){
      const no=renderToStaticMarkup(<ContextControl app={{...app,verifiedContext:{...verifiedContext,...changed}}}/>);
      expect(no).toContain('本页 4 项记录，不代表 Token 用量');
      expect(no).not.toContain('25%');
    }
  });
});

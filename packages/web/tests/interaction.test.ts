import { describe, expect, it } from 'vitest';
import type { CanonicalEvent } from '@harnessmate/protocol';
import { browserPoint, browserUrl } from '../src/plugins/interaction/web-use';
import { cursorActivity } from '../src/plugins/v10-html-native/cursor-activity';
import { extractLiveActivity } from '../src/plugins/v10-html-native/RoomProjection';

describe('session sidebar interaction',()=>{
  it('accepts credential-free web addresses and maps scaled guest pixels safely',()=>{
    expect(browserUrl('https://example.test')).toBe('https://example.test/');
    for(const unsafe of ['file:///read','javascript:alert(1)','https://user:password@host/','data:text/html,bad'])expect(()=>browserUrl(unsafe)).toThrow();
    const rect={left:10,top:20,width:200,height:300},frame={width:400,height:600};
    expect(browserPoint(rect,frame,110,170)).toEqual({x:200,y:300});
    expect(browserPoint(rect,frame,210,170)).toBeNull();
    expect(browserPoint(rect,frame,-1,170)).toBeNull();
  });
  it('keeps the running script association when the user steers the same turn',()=>{
    const events=[
      {type:'message.user',payload:{text:'start'}},
      {type:'tool.call.started',payload:{toolKind:'shell',toolCallId:'x',input:{command:'run -LogPath out.log'}}},
      {type:'message.user',payload:{steered:true,text:'status?'}},
      {type:'tool.call.delta',payload:{toolCallId:'x',outputDelta:'tick 5'}}
    ].map((e,i)=>({...e,sessionId:'s',turnId:'t',seq:i+1,createdAt:i+100})) as CanonicalEvent[];
    expect(extractLiveActivity(events,'s').activeTools[0]).toMatchObject({startSeq:2,startedAt:101,outputPreview:'tick 5'});
  });
  it('projects only the selected session and hides tool arguments and sensitive summaries',()=>{
    const events:CanonicalEvent[]=[];
    function append(type:string,payload:Record<string,unknown>,sessionId='active'){
      events.push({seq:events.length+1,turnId:'test',sessionId,createdAt:Date.now(),type,payload} as CanonicalEvent);
      return cursorActivity(events,'active',extractLiveActivity(events,'active'));
    }
    expect(append('thinking.delta',{text:'检查界面'})).toContain('检查界面');
    expect(append('thinking.delta',{text:'别的会话'},'other')).not.toContain('别的会话');
    expect(append('thinking.delta',{text:' token=123'})).toBe('思考中');
    expect(append('tool.call.started',{toolCallId:'a',toolName:'hm_web_use',toolKind:'mcp',summary:'sensitive',input:{text:'password'}})).toBe('调用 · hm_web_use');
    expect(append('turn.completed',{})).not.toContain('hm_web_use');
  });
});

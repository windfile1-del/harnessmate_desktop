import { describe, expect, it } from 'vitest';
import type { CanonicalEvent } from '@harnessmate/protocol';
import { buildTimeline } from '../src/plugins/v10-html-native/RoomProjection';

const ev=(seq:number,type:CanonicalEvent['type'],payload:Record<string,unknown>,turnId='turnA',sessionId='sessA'): CanonicalEvent=>({
  seq,type,payload,sessionId,turnId,createdAt:1700000000000+seq,
});

describe('clean V10 native room projection',()=>{
  it('renders confirmed assistant text once, deduplicates replay, and never takes another session’s events',()=>{
    const first=ev(1,'message.user',{text:'核对断线恢复'});
    const chunk=ev(2,'message.assistant.delta',{text:'已核对'});
    const timeline=buildTimeline([ev(3,'message.assistant.completed',{text:'已核对恢复流程。'}),first,chunk,chunk,ev(4,'message.user',{text:'另一个会话'},'turnX','sessX')],'sessA');
    expect(timeline).toMatchObject([{kind:'user',text:'核对断线恢复'},{kind:'assistant',text:'已核对恢复流程。'}]);
  });
  it('keeps reused tool IDs scoped to their own turns and displays actual request/stop status',()=>{
    const timeline=buildTimeline([
      ev(1,'tool.call.started',{toolCallId:'shared',toolKind:'file_read',summary:'读源文件',input:{path:'src/a.ts'}}),
      ev(2,'tool.call.delta',{toolCallId:'shared',outputDelta:'line'}),
      ev(3,'tool.call.completed',{toolCallId:'shared',output:'final',status:'success'}),
      ev(4,'approval.requested',{approval:{id:'request',toolName:'写入',status:'pending'}}),
      ev(5,'approval.resolved',{approvalId:'request',decision:'deny'}),
      ev(6,'turn.completed',{}),
      ev(7,'tool.call.started',{toolCallId:'shared',toolKind:'file_read',summary:'其它工具',input:{path:'../outside'}},'turnB'),
      ev(8,'turn.cancelled',{},'turnB'),
    ],'sessA');
    expect(timeline).toMatchObject([
      {kind:'run',id:'turnA',state:'ready',steps:[{id:'turnA:shared',path:'src/a.ts',detail:'final',state:'ok'},{requestId:'request',state:'blocking'}]},
      {kind:'run',id:'turnB',state:'cancelled',steps:[{id:'turnB:shared'}]},
    ]);
    const last=timeline[1];
    expect(last?.kind==='run'?last.steps[0]?.path:null).toBeUndefined();
  });
  it('maps a single native Codex change (incl. a deleted file) to its canonical workspace-relative diff path',()=>{
    const run=buildTimeline([
      ev(1,'tool.call.started',{toolCallId:'change',toolKind:'file_edit',toolName:'FileChange',input:{type:'fileChange',changes:[{path:'src\\reconnect.ts',kind:{type:'delete'}}]}}),
      ev(2,'tool.call.completed',{toolCallId:'change',status:'success'}),
      ev(3,'tool.call.started',{toolCallId:'direct',toolKind:'file_edit',input:{relativePath:'src/other.ts'}}),
      ev(4,'approval.requested',{approval:{id:'approval-other',toolName:'审批',status:'pending'}}),
      ev(5,'tool.call.started',{toolCallId:'reader',toolKind:'file_read',input:{filePath:'./src/file.ts'}}),
    ],'sessA')[0];
    expect(run).toMatchObject({kind:'run',steps:[
      {id:'turnA:change',icon:'git',path:'src/reconnect.ts',state:'ok'},
      {id:'turnA:direct',icon:'git',path:'src/other.ts'},
      {requestId:'approval-other',icon:'shield',state:'wait'},
      {id:'turnA:reader',icon:'paper',path:'src/file.ts'},
    ]});
  });
  it.each([
    ['multi', [{path:'src/one.ts'}, {path:'src/two.ts'}]],
    ['absolute Windows', [{path:'C:/outside/file'}]],
    ['absolute POSIX', [{path:'/outside/file'}]],
    ['UNC', [{path:'\\\\other\\share\\file'}]],
    ['traversal', [{path:'src/../other'}]],
    ['unsafe Windows stream', [{path:'folder/file:stream'}]],
    ['unknown shape', [{filePath:'src/surprise.ts'}]],
    ['empty', []],
  ])('uses workspace Git review instead of a guessed diff when nested changes are %s',(_label,changes)=>{
    const run=buildTimeline([
      ev(1,'tool.call.started',{toolCallId:'change',toolKind:'file_edit',toolName:'FileChange',
        input:{type:'fileChange',path:'not-the-reported-file.ts',changes}}),
    ],'sessA')[0];
    expect(run).toMatchObject({kind:'run',steps:[{icon:'git',gitReview:true}]});
    expect(run?.kind==='run'?run.steps[0]?.path:null).toBeUndefined();
  });

  it.each([
    ['workspace-file.txt','/fixtures/work','workspace-file.txt'],
    ['/fixtures/work/source/new note.txt','/fixtures/work','source/new note.txt'],
    ['D:\\Fixture\\Work\\source\\config.ts','d:/fixture/work','source/config.ts'],
    ['\\\\fixture\\share\\work\\source.ts','\\\\Fixture\\Share\\Work','source.ts'],
    ['/fixtures/worker/new.txt','/fixtures/work',undefined],
    ['/fixtures/work/../somewhere','/fixtures/work',undefined],
    ['D:/Fixture/Work/file.txt:stream','D:/Fixture/Work',undefined],
    ['D:/Fixture/Elsewhere/foo.txt','D:/Fixture/Work',undefined],
    ['/other/root/file.txt',undefined,undefined],
  ])('projects native file_read file_path %s only to a safe path inside its session cwd', (file_path,cwd,expected)=>{
    const run=buildTimeline([
      ev(1,'tool.call.started',{toolCallId:'read',toolKind:'file_read',toolName:'Read',input:{file_path}}),
      ev(2,'tool.call.completed',{toolCallId:'read',status:'success',output:'read from fixture'}),
    ],'sessA',cwd)[0];
    expect(run?.kind==='run'?run.steps[0]?.path:null).toBe(expected);
    expect(run).toMatchObject({kind:'run',steps:[{icon:'paper',detail:'read from fixture',state:'ok'}]});
  });

});

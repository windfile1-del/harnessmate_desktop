import type { CanonicalEvent, Session } from '@harnessmate/protocol';
import type { DeskApp } from './desk-types';
import type { Run } from './RoomProjection';

export type Finish = {sessionId:string; seq:number; turnId:string; elapsed?:number};
export type Scene = 'idle'|'working'|'waiting'|'finished'|'offline';

// Only consider the suffix delivered after the first successful history read.
// A subsequent turn invalidates the previous receipt, even in the same batch.
export function newFinish(events:readonly CanonicalEvent[], cursor:number, session:Session):Finish|undefined {
  if(!['idle','running'].includes(session.status)||session.pendingApprovalCount||session.importMode==='mirror')return;
  for(let i=events.length-1;i>=0;i--){
    const end=events[i]!;
    if(end.seq<=cursor)break;
    if(end.sessionId!==session.id)continue;
    if(end.type==='turn.completed'&&end.turnId){
      const start=events.find(e=>e.sessionId===session.id&&e.turnId===end.turnId&&
        (e.type==='turn.started'||e.type==='message.user'));
      return {sessionId:session.id,seq:end.seq,turnId:end.turnId,
        elapsed:start&&end.createdAt>start.createdAt?end.createdAt-start.createdAt:undefined};
    }
    if(end.type==='message.user'||end.type==='turn.started'||end.type==='turn.failed'||end.type==='turn.cancelled')break;
  }
}

export function sceneFor(app:Pick<DeskApp,'sessions'|'session'|'workspace'|'route'|'finish'|'connected'>){
  const sessions=app.route?.page==='work'&&app.session?[app.session]:
    app.sessions.filter(s=>s.workspaceId===app.workspace?.id&&s.status!=='archived');
  const waiting=sessions.filter(s=>s.pendingApprovalCount>0||s.status==='awaiting_approval');
  const working=sessions.filter(s=>s.status==='running');
  const done=sessions.find(s=>app.finish?.sessionId===s.id&&s.status==='idle');
  const state:Scene=!app.connected?'offline':waiting.length?'waiting':working.length?'working':done?'finished':'idle';
  const label=state==='waiting'?waiting.length+' 个会话待审批':state==='working'?working.length+' 个会话运行中':
    state==='finished'?'本轮已完成':state==='offline'?'未连接':'就绪';
  return {state,label,focus:state==='waiting'?waiting[0]:state==='working'?working[0]:state==='finished'?done:undefined};
}

export function canSettle(run:Run,expanded:Record<string,boolean>,marked:readonly string[]){
  return run.state==='ready'&&run.steps.length>0&&run.steps.every(s=>
    s.state==='ok'&&!expanded[s.id]&&!marked.includes(s.id)&&!s.requestId);
}

export function groupSummary(run:Run){
  const edits=run.steps.filter(s=>s.icon==='git'||s.diff).length;
  const commands=run.steps.filter(s=>s.icon==='terminal'&&!s.diff).length;
  const rest=run.steps.length-edits-commands;
  return [edits&&edits+' 次改动',commands&&commands+' 条命令',rest&&rest+' 项操作'].filter(Boolean).join(' · ');
}

// A single sail and its reflection also appear in the project illustration.
export function SailMark({state}:{state:Scene}){
  return <svg aria-hidden="true" className="sail-mark" data-scene={state} viewBox="0 0 36 36" width="32" height="32">
    <path fill="currentColor" d="M17 1Q35 0 35 17Q35 35 18 35Q1 35 1 20Q-1 2 17 1"/>
    <g className="mark-ship">
      <path fill="#fff7db" d="M17 6Q10 17 8 21H17Z"/>
      <path fill="#f69a61" d="M19 10Q21 17 27 21H19Z"/>
      <path fill="#fff7db" d="M6 23H29L25 26H10Z"/>
    </g>
    <path d="M8 29q4-1.7 10 0t10 0" stroke="#a3edda" strokeWidth="1.6" fill="none" strokeLinecap="round"/>
    {state==='waiting'&&<g fill="#ffcd60"><circle cx="26" cy="10" r="6"/><path d="M26 7v3m0 2v.2" stroke="#482704" strokeWidth="2" strokeLinecap="round"/></g>}
    {state==='finished'&&<path className="mark-check" d="m10 14 6 6 10-11" fill="none" stroke="#fff9db" strokeLinecap="round" strokeLinejoin="round" strokeWidth="3"/>}
  </svg>;
}

export function FinishStamp({finish,steps}:{finish:Finish;steps:number}){
  const seconds=Math.round((finish.elapsed??0)/1000);
  const time=seconds>=60?Math.floor(seconds/60)+' 分 '+seconds%60+' 秒':seconds+' 秒';
  return <span role="status" className="finish-stamp">
    <svg width="26" height="26" viewBox="0 0 32 32" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round">
      <circle className="finish-ring" cx="16" cy="16" r="11.5" pathLength="100"/>
      <path className="finish-check" d="m10.5 16 4 4 7-8" pathLength="100"/>
      <path className="finish-sparks" stroke="#de9952" d="M16 2v2m10 2-2 2m5 8h2M6 6l2 2M1 16h2"/>
    </svg>
    本轮完成{steps>0?' · '+steps+' 项操作':''}{seconds?' · '+time:''}
  </span>;
}

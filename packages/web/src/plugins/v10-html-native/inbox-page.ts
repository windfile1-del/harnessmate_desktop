import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  UpdateSessionTriageRequestSchema, type InstalledPluginInfo, type Session, type SessionTriageState,
} from '@harnessmate/protocol';
import type { DeskApi, DeskApp } from './desk-types';

const contract='session.inbox.v1';
const priority=['needs_attention','unread','running','pinned','normal','snoozed','settled'];

function groupOf(session:Session,state:SessionTriageState) {
  const runtime=state.sessionSeq>=session.lastSeq?state:session;
  if(runtime.pendingApprovalCount>0||runtime.status==='awaiting_approval'||runtime.status==='error')return 'needs_attention';
  if(state.meta.forceUnread||state.latestTurnSeq>state.meta.lastViewedTurnSeq)return 'unread';
  if(runtime.status==='running'||state.hasRunningSubagents)return 'running';
  if(state.meta.snoozedUntilMs!=null)return 'snoozed';
  if(state.meta.settled)return 'settled';
  return state.meta.pinned?'pinned':'normal';
}

export function inboxOwner(plugins:readonly InstalledPluginInfo[],page:{slot:string;id:string;instanceId:string}) {
  if(page.slot!=='workspace.pages'||page.id!=='session-inbox')return;
  return plugins.find(p=>(p.instanceId??p.id)===page.instanceId&&p.enabled&&!p.loadError&&(!p.runtimeState||p.runtimeState==='ACTIVE')
    &&(p.providedContracts?.some(c=>c.contract===contract)||p.provides?.includes(contract)));
}

// The scoped list is filtered by the owning provider on the daemon. A missing
// row is not a license to send every session to every installed inbox.
export function inboxEntries(sessions:readonly Session[],rows:readonly SessionTriageState[]) {
  const states=new Map(rows.map(row=>[row.sessionId,row]));
  return sessions.flatMap(session=>{
    const state=states.get(session.id);
    if(!state||session.status==='archived'||state.status==='archived')return [];
    const group=groupOf(session,state);
    return [{session:{id:session.id,title:session.title},state,group,
      updatedAt:state.meta.forceUnread?Math.max(session.updatedAt,state.meta.updatedAt):session.updatedAt}];
  }).sort((a,b)=>priority.indexOf(a.group)-priority.indexOf(b.group)||b.updatedAt-a.updatedAt)
    .map(({session,state,group})=>({session,state,group}));
}

export async function inboxAction(api:DeskApi,instanceId:string,entries:ReturnType<typeof inboxEntries>,
  action:string,params:Record<string,unknown>,signal:AbortSignal,workspaceId?:string) {
  signal.throwIfAborted();
  const entry=entries.find(row=>row.session.id===params.sessionId);
  if(!entry)throw Error('会话不属于当前收件箱。');
  if(action!=='update'&&action!=='viewed')throw Error('此收件箱不支持该操作。');
  const {state,session:{id}}=entry;
  const payload=action==='update'?UpdateSessionTriageRequestSchema.parse(params.patch):
    {throughTurnSeq:state.latestTurnSeq,observedUpdatedAt:state.meta.updatedAt};
  const query=new URLSearchParams({contract,sessionId:id,allowSingleCandidate:'1'});
  if(workspaceId)query.set('workspaceId',workspaceId);
  const owner=await api.get<{instanceId:string|null;status:string}>('/api/v1/plugins/services/resolve?'+query,signal);
  signal.throwIfAborted();
  if(owner.status!=='ready'||owner.instanceId!==instanceId)throw Error('收件箱绑定已变化，请刷新后重试。');
  const updated=await api.invoke<SessionTriageState>(contract,action==='update'?'update':'markViewed',
    [id,payload],{instanceId,sessionId:id,workspaceId,signal});
  if(updated?.sessionId!==id)throw Error('当前收件箱未能更新这条会话。');
  return updated;
}

interface InboxList { key:string; rows:SessionTriageState[]; snoozeAvailable:boolean; error?:string; }
export function useInboxPage(app:DeskApp,page:{slot:string;id:string;instanceId:string}) {
  const owner=inboxOwner(app.plugins,page);
  const instanceId=page.instanceId;
  const key=app.connected&&owner?instanceId+':'+(owner.runId??owner.packageDigest??owner.version):'';
  const [result,setResult]=useState<InboxList>();
  const [revision,reload]=useState(0);
  const api=app.api;
  useEffect(()=>{
    if(!key)return;
    const ctl=new AbortController();
    let timer:number|undefined;
    async function read() {
      try{
        const [rows,snooze]=await Promise.all([
          api.invoke<SessionTriageState[]>(contract,'list',[],{instanceId,signal:ctl.signal}),
          api.get<{status:string}>('/api/v1/plugins/services/resolve?contract=session.snooze.v1&allowSingleCandidate=1',ctl.signal)
            .catch(()=>null),
        ]);
        if(!Array.isArray(rows))throw Error('收件箱返回的数据格式无效。');
        if(!ctl.signal.aborted)setResult({key,rows,snoozeAvailable:snooze?.status==='ready'});
      }catch(e){
        if(!ctl.signal.aborted)setResult({key,rows:[],snoozeAvailable:false,error:e instanceof Error?e.message:String(e)});
      }finally{
        if(!ctl.signal.aborted)timer=window.setTimeout(()=>void read(),5000);
      }
    }
    void read();
    return ()=>{ctl.abort();window.clearTimeout(timer);};
  },[api,key,instanceId,revision]);
  const current=key&&result?.key===key?result:undefined;
  const entries=useMemo(()=>inboxEntries(app.sessions,current?.rows??[]),[app.sessions,current]);
  const updatePin=app.onTriageChanged;
  const sessions=app.sessions;
  const onAction=useCallback(async(action:string,params:Record<string,unknown>,signal:AbortSignal)=>{
    const workspaceId=sessions.find(s=>s.id===params.sessionId)?.workspaceId;
    const updated=await inboxAction(api,instanceId,entries,action,params,signal,workspaceId);
    if(!signal.aborted){
      updatePin?.(updated);
      reload(n=>n+1);
    }
    return {ok:true};
  },[api,instanceId,entries,updatePin,sessions]);
  return useMemo(()=>owner?{
    entries,snoozeAvailable:!!current?.snoozeAvailable,
    error:app.connected?current?.error:'本地服务未连接。',
    loading:app.connected&&!current,hostSurfaceAction:onAction,
  }:undefined,[!!owner,entries,current,app.connected,onAction]);
}

import { checkSendReceipt, FinalSendError, steeringTarget } from '@harnessmate/protocol';
import { newFinish,type Finish } from './WorkSignal';
import { currentCommand, type PluginCommandSource, type Workflow } from './commands';
import { copyPanelSummary } from './data-panels';
import { subscribeSessionStream } from './live-stream';
import type { HarnessCommandResult, PluginPanelSnapshot } from '@harnessmate/protocol';
import { AttachmentSchema } from '@harnessmate/protocol';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Attachment, CanonicalEvent, HarnessInfo, InstalledPluginInfo, Session, SessionTriageState, Workspace, WorkspaceFileEntry } from '@harnessmate/protocol';
import type { DeskApi, DeskApp, DeskDialog, DeskRoute, PageId, PendingSend, VerifiedContext } from './desk-types';

interface Model {
  workspaces:Workspace[];sessions:Session[];harnesses:HarnessInfo[];plugins:readonly InstalledPluginInfo[];slashCommands:readonly Workflow[];
}
import type { TerminalContextChip } from '@harnessmate/protocol';
interface Draft {chips?:TerminalContextChip[];text:string;attachments:Attachment[];}
type Feedback={message:string; tone:'info'|'ok'|'error';at:number};
const empty:Model={workspaces:[],sessions:[],harnesses:[],plugins:[],slashCommands:[]};
const emptyDraft:Draft={text:'',attachments:[]};
export function legacyDraft(state:unknown):Draft {
  if(!state||typeof state!=='object')return emptyDraft;
  const value=state as {text?:unknown;attachments?:unknown};
  const attachments:Attachment[]=[];
  const seen=new Set<string>();
  for(const candidate of Array.isArray(value.attachments)?value.attachments.slice(0,32):[]){
    const parsed=AttachmentSchema.safeParse(candidate);
    if(parsed.success&&!seen.has(parsed.data.id)){seen.add(parsed.data.id);attachments.push(parsed.data);}
  }
  return {text:typeof value.text==='string'?value.text.slice(0,256_000):'',attachments};
}
function hasNativeDraft(id:string):boolean {
  try{return localStorage.getItem(key(id))!==null||localStorage.getItem(key(id)+':owned')!==null;}
  catch{return true;}
}
const key=(id:string)=>'hm-native-v10:draft:'+id;
function nonemptyDraft(draft:Draft) {
  return Boolean(draft.text.trim()||draft.attachments.length||draft.chips?.length);
}
function storedDraftIds() {
  const ids=new Set<string>();
  try {
    const prefix=key('');
    for(let i=0;i<localStorage.length;i++){
      const name=localStorage.key(i);
      if(!name?.startsWith(prefix)||name.endsWith(':owned'))continue;
      const id=name.slice(prefix.length);
      if(nonemptyDraft(readDraft(id)))ids.add(id);
    }
  }catch{/* storage may be disabled */}
  return ids;
}
const eventCap=1000;

const readPref=(name:string):string|null=>{
  try{return localStorage.getItem('hm-native-v10:'+name);}catch{return null;}
};
const savePref=(name:string,value:string)=>{
  try{localStorage.setItem('hm-native-v10:'+name,value);}catch{/* current window stays valid */}
};
function readDraft(id:string):Draft {
  try {
    const value:unknown=JSON.parse(localStorage.getItem(key(id))??'null');
    if (!value||typeof value!=='object')return emptyDraft;
    const d=value as Partial<Draft>;
    return {text:typeof d.text==='string'?d.text.slice(0,256_000):'', attachments:Array.isArray(d.attachments)?d.attachments.slice(0,32):[]};
  } catch{return emptyDraft;}
}
function describe(error:unknown){return error instanceof Error ? error.message : String(error);}
const canceled=(error:unknown)=>error instanceof DOMException&&error.name==='AbortError';
const denied=(error:unknown)=>Boolean(error&&typeof error==='object'&&'code'in error&&error.code==='E_PERMISSION_DENIED');
const aborted=()=>new DOMException('操作已取消','AbortError');
function reduceEvents(existing:readonly CanonicalEvent[],received:readonly CanonicalEvent[],id:string) {
  const index=new Map(existing.map((item)=>[item.seq,item]));
  for (const item of received) if(item.sessionId===id&&Number.isSafeInteger(item.seq)&&item.seq>0) index.set(item.seq,item);
  return Array.from(index.values()).sort((a,b)=>a.seq-b.seq);
}
export function exactContext(events:readonly CanonicalEvent[],s:Session|null):VerifiedContext|null {
  if (!s?.nativeSessionId) return null;
  for(let i=events.length-1;i>=0;i--){
    const event=events[i];
    if (!event||event.sessionId!==s.id) continue;
    if (event.type==='session.harness_switched'||event.type==='checkpoint.reverted') return null;
    if(event.type==='session.model_confirmed'){
      if(typeof event.payload.actualModel==='string'&&event.payload.actualModel!==(s.actualModel??null))return null;
    }
    if(event.type!=='usage.updated')continue;
    if(event.payload.harnessId!==s.harnessId)continue;
    const record=event.payload.contextSnapshot;
    if(!record||typeof record!=='object')return null;
    const snap=record as Partial<VerifiedContext>;
    if(typeof snap.contextTokens!=='number'||!Number.isSafeInteger(snap.contextTokens)||snap.contextTokens<0
      ||typeof snap.modelContextWindow!=='number'||!Number.isSafeInteger(snap.modelContextWindow)||snap.modelContextWindow<1
      ||snap.harnessId!==s.harnessId||snap.nativeSessionId!==s.nativeSessionId||snap.requestedModel!==(s.model??null)
      ||snap.actualModel!==(s.actualModel??null))return null;
    return snap as VerifiedContext;
  }
  return null;
}

async function fileAsBase64(file:File):Promise<string>{
  const bytes=new Uint8Array(await file.arrayBuffer());
  const chunks:string[]=[];
  for(let j=0;j<bytes.length;j+=8192) chunks.push(String.fromCharCode(...bytes.subarray(j,j+8192)));
  return btoa(chunks.join(''));
}

export function useDeskApp(api:DeskApi) {
  const bootId=useRef(readPref('session'));
  const [route,setRoute]=useState<DeskRoute>({page:'home'});
  const [selected,setSelected]=useState<string|null>(null);
  const [workspaceId,setWorkspace]=useState<string|null>(readPref('workspace'));
  const [header,setHeader]=useState<Model>(empty);
  const [connected,setConnected]=useState(false);
  const [loadError,setLoadError]=useState('');
  const [syncError,setSyncError]=useState('');
  const [finish,showFinish]=useState<Finish>();
  useEffect(()=>{
    if(!finish)return;
    const timer=window.setTimeout(()=>showFinish(undefined),8500);
    return ()=>window.clearTimeout(timer);
  },[finish]);
  const [events,setEvents]=useState<CanonicalEvent[]>([]);
  const [eventsLoading,setEventsLoading]=useState(false);
  const [hasMore,setHasMore]=useState(false);
  const [pendingSend,setPendingSend]=useState<PendingSend|undefined>();
  const [draftIds,setDraftIds]=useState(storedDraftIds);
  const [drafts,assignDrafts]=useState<Record<string,Draft>>({});
  const draftsRef=useRef<Record<string,Draft>>({});
  const authoredDrafts=useRef(new Set<string>());
  const lastPoll=useRef<(()=>Promise<void>)|undefined>(undefined);
  const sendQueue=useRef(new Map<string,{key:string; fingerprint:string; busy:boolean; target?:string}>());
  const selectedRef=useRef<string|null>(null);
  const [focusTurn,setFocusTurn]=useState<string>();
  const [dialog,setDialog]=useState<DeskDialog|null>(null);
  const [tone,assignTone]=useState<'dark'|'light'>(()=>{
    const saved=readPref('tone');
    if(saved==='dark'||saved==='light')return saved;
    try{const host=localStorage.getItem('hm_desktop_theme');if(host==='dark'||host==='light')return host;}catch{/* ignore */}
    return 'light';
  });
  const [motion,assignMotion]=useState(readPref('motion')!=='off');
  const [pinned,assignPinned]=useState(new Set<string>());
  const [feedback,setFeedback]=useState<Feedback>();
  const [confirmation,setConfirmation]=useState<{title:string;description:string}>();
  const decide=useRef<((ok:boolean)=>void)|null>(null);
  const active=useRef(true);
  const refreshVersion=useRef(0);
  const fetching=useRef(false);
  const optionalFlight=useRef<AbortController|undefined>(undefined);
  const eventHistory=useRef<{id:string;all:CanonicalEvent[];shown:number;cursor:number}|undefined>(undefined);
  const session=header.sessions.find((s)=>s.id===selected)??null;
  // A room keeps the workspace of the conversation. The overview, by
  // contrast, follows the user's explicit project choice even if the previous
  // conversation is still available through Back.
  const shownWorkspaceId=route.page==='work'?(session?.workspaceId??workspaceId):(workspaceId??session?.workspaceId);
  const workspace=header.workspaces.find((w)=>w.id===shownWorkspaceId)??header.workspaces[0]??null;

  const notify=useCallback((message:string,tone:Feedback['tone']='info')=>setFeedback({message,tone,at:Date.now()}),[]);
  useEffect(()=>{
    if(!feedback)return;
    const timer=window.setTimeout(()=>setFeedback(undefined),4000);
    return()=>window.clearTimeout(timer);
  },[feedback]);
  useEffect(()=>{
    active.current=true;
    return ()=>{
      active.current=false;
      optionalFlight.current?.abort();optionalFlight.current=undefined;
      decide.current?.(false);sendQueue.current.clear();
    };
  },[]);

  const refreshCatalog=useCallback(()=>{
    if(optionalFlight.current)return;
    const ctrl=new AbortController();optionalFlight.current=ctrl;
    const timer=window.setTimeout(()=>ctrl.abort(),20_000);
    const live=()=>active.current&&optionalFlight.current===ctrl&&!ctrl.signal.aborted;
    // These probes can take much longer on Windows (driver version/model cache).
    // Each can publish independently, and neither determines chat availability.
    void Promise.allSettled([
      api.get<{harnesses:HarnessInfo[]}>('/api/v1/harnesses',ctrl.signal).then(value=>{
        if(live()&&Array.isArray(value.harnesses))setHeader(old=>({...old,harnesses:value.harnesses}));
      }),
      api.get<PluginCommandSource>('/api/v1/plugins',ctrl.signal).then(value=>{
        if(live()&&Array.isArray(value.plugins))setHeader(old=>({...old,plugins:value.plugins,slashCommands:value.slashCommands??[]}));
      }),
    ]).finally(()=>{
      window.clearTimeout(timer);
      if(optionalFlight.current===ctrl)optionalFlight.current=undefined;
    });
  },[api]);

  const refresh=useCallback(async()=>{
    const revision=++refreshVersion.current;
    const signal=AbortSignal.timeout(12_000);
    const core=Promise.allSettled([
      api.get<{workspaces:Workspace[]}>('/api/v1/workspaces',signal),
      api.get<{sessions:Session[]}>('/api/v1/sessions?includeArchived=1',signal),
    ] as const);
    refreshCatalog();
    const [ws,ss]=await core;
    if(!active.current || revision!==refreshVersion.current)return;
    const wsReady=ws.status==='fulfilled'&&Array.isArray(ws.value.workspaces);
    const ssReady=ss.status==='fulfilled'&&Array.isArray(ss.value.sessions);
    const ready=wsReady&&ssReady;
    setConnected(ready);
    setLoadError(ready?'':!wsReady?'项目服务：'+(ws.status==='rejected'?describe(ws.reason):'返回格式不正确')
      :'会话服务：'+(ss.status==='rejected'?describe(ss.reason):'返回格式不正确'));
    setHeader((prev)=>({
      ...prev,workspaces:wsReady?ws.value.workspaces:prev.workspaces,
      sessions:ssReady?ss.value.sessions:prev.sessions,
    }));
    if(ready&&bootId.current&&ss.status==='fulfilled'){
      const id=bootId.current;
      bootId.current=null;
      if(ss.value.sessions.some((s)=>s.id===id)){
        selectedRef.current=id;setSelected(id);
        // Keep the conversation available via Back without replacing an
        // explicitly chosen overview (or a page selected while booting).
        if(readPref('startup-surface')!=='overview'){
          setRoute((current)=>current.page==='home'?{page:'work',id}:current);
        }
      }
    }
  },[api,refreshCatalog]);

  const refreshRef=useRef(refresh);refreshRef.current=refresh;
  useEffect(()=>{
    void refreshRef.current();
    const timer=window.setInterval(()=>{
      if(document.hidden||fetching.current)return;
      fetching.current=true;
      void refreshRef.current().finally(()=>{fetching.current=false;});
    },4200);
    return()=>window.clearInterval(timer);
  },[]);
  const triageReady=header.plugins.some((p)=>p.enabled&&(!p.runtimeState||p.runtimeState==='ACTIVE')
    && p.provides?.includes('session.inbox.v1'));
  useEffect(()=>{
    if(!connected||!triageReady)return;
    const ctrl=new AbortController();
    void api.invoke<SessionTriageState[]>('session.inbox.v1','list',[],{signal:ctrl.signal}).then((rows)=>{
      if(!ctrl.signal.aborted&&Array.isArray(rows))assignPinned(new Set(rows.filter((row)=>row.meta.pinned).map((row)=>row.sessionId)));
    }).catch(()=>{});
    return()=>{ctrl.abort();};
  },[api,triageReady,connected]);

  const openSession=useCallback((id:string,turnId?:string)=>{
    if(!id)return;
    bootId.current=null;
    selectedRef.current=id;
    setSelected(id);setRoute({page:'work',id});setFocusTurn(turnId);setDialog(null);
    savePref('session',id);savePref('startup-surface','room');
    const target=header.sessions.find(s=>s.id===id);
    if(target){setWorkspace(target.workspaceId);savePref('workspace',target.workspaceId);}
  },[header.sessions]);
  const go=useCallback((page:PageId,id?:string,tab?:string)=>{
    if(page==='work'&&id){openSession(id);return;}
    if(page==='home')savePref('startup-surface','overview');
    setRoute({page,id,tab});setDialog(null);
  },[openSession]);
  const chooseWorkspace=useCallback((id:string)=>{setWorkspace(id);savePref('workspace',id);},[]);
  const updateDraft=useCallback((id:string,transform:(previous:Draft)=>Draft)=>{
    authoredDrafts.current.add(id);
    const result=transform(draftsRef.current[id]??readDraft(id));
    draftsRef.current={...draftsRef.current,[id]:result};
    assignDrafts(draftsRef.current);
    const filled=nonemptyDraft(result);
    setDraftIds(ids=>{
      if(ids.has(id)===filled)return ids;
      const next=new Set(ids);
      if(filled)next.add(id);else next.delete(id);
      return next;
    });
    try{localStorage.setItem(key(id)+':owned','1');localStorage.setItem(key(id),JSON.stringify({text:result.text,attachments:result.attachments}));}catch{/* current renderer retains the draft */}
  },[]);
  useEffect(()=>{
    if(!selected||draftsRef.current[selected])return;
    const chosen=readDraft(selected);
    draftsRef.current={...draftsRef.current,[selected]:chosen};assignDrafts(draftsRef.current);
  },[selected]);
  useEffect(()=>{
    if(!connected||!session||session.id!==selected||session.status==='archived'||session.importMode==='mirror')return;
    const id=session.id;
    const mayImport=()=>selectedRef.current===id&&!authoredDrafts.current.has(id)&&!hasNativeDraft(id);
    if(!mayImport())return;
    const ctl=new AbortController();
    void api.invoke<{state?:unknown}>('chat.view.v1','readViewState',[{sessionId:id}],{
      sessionId:id,workspaceId:session.workspaceId,signal:ctl.signal,
    }).then(({state})=>{
      if(!ctl.signal.aborted&&mayImport())updateDraft(id,()=>legacyDraft(state));
    }).catch(()=>{/* An unavailable provider must not block the active draft. */});
    return ()=>ctl.abort();
  },[api,connected,selected,session?.id,session?.workspaceId,session?.status,session?.importMode,updateDraft]);

  useEffect(()=>{
    setEvents([]);setHasMore(false);setSyncError('');showFinish(undefined);
    if(!selected){eventHistory.current=undefined;return;}
    const ctrl=new AbortController();
    const id=selected;
    const record={id,all:[] as CanonicalEvent[],shown:eventCap,cursor:0};
    eventHistory.current=record;
    setEventsLoading(true);
    let inflight=false; let paused=false; let hydrated=false; let wsLive=false;
    let pendingReceipt:Finish|undefined;
    let headSyncTimer:number|null=null;
    const own=()=>!ctrl.signal.aborted&&selectedRef.current===id;

    const applyIncomingEvents=(incoming:readonly CanonicalEvent[], sessionSnapshot?:Session)=>{
      if(!own()||incoming.length===0)return;
      const boundary=record.cursor;
      record.all=reduceEvents(record.all,incoming,id);
      record.cursor=record.all.at(-1)?.seq??boundary;
      if(incoming.some(e=>e.type==='message.user')){
        setPendingSend((cur)=>cur&&cur.sessionId===id?undefined:cur);
      }
      if(hydrated){
        if(sessionSnapshot){
          const receipt=newFinish(record.all,boundary,sessionSnapshot);
          if(receipt)pendingReceipt=receipt;
        }
        if(incoming.some(e=>e.seq>boundary&&e.sessionId===id&&(e.type==='message.user'||e.type.startsWith('turn.')))){
          if(!incoming.some(e=>e.type==='turn.completed')){
            pendingReceipt=undefined;showFinish(undefined);
          }
        }
      }
      setEvents(record.all.slice(-record.shown));
      setHasMore(record.all.length>record.shown);
    };

    const poll=async()=>{
      if(!own()||inflight||paused||document.hidden)return;
      inflight=true;
      try {
        const boundary=record.cursor;
        const [head,delta]=await Promise.all([
          api.get<{session:Session}>(`/api/v1/sessions/${encodeURIComponent(id)}`,ctrl.signal),
          api.get<{events:CanonicalEvent[];lastSeq:number}>(`/api/v1/sessions/${encodeURIComponent(id)}/events?afterSeq=${boundary}`,ctrl.signal),
        ]);
        if(!own())return;
        setSyncError('');
        setConnected(true);
        setHeader((h)=>{
          const index=h.sessions.findIndex((s)=>s.id===id);
          const previous=h.sessions[index];
          if (previous&&previous.updatedAt===head.session.updatedAt&&previous.status===head.session.status&&
              previous.model===head.session.model&&previous.actualModel===head.session.actualModel&&previous.harnessId===head.session.harnessId&&
              previous.nativeSessionId===head.session.nativeSessionId&&previous.pendingApprovalCount===head.session.pendingApprovalCount&&
              previous.reasoningEffort===head.session.reasoningEffort&&previous.title===head.session.title) return h;
          return {...h,sessions:index>=0?h.sessions.map((s)=>s.id===id?head.session:s):[head.session,...h.sessions]};
        });
        const reset=Number.isSafeInteger(delta.lastSeq)&&delta.lastSeq<boundary;
        if(reset){record.all=[];record.cursor=0;setEvents([]);showFinish(undefined);pendingReceipt=undefined;hydrated=false;return;}
        if(head.session.status!=='idle')showFinish(undefined);
        if(delta.events.length>0){
          applyIncomingEvents(delta.events,head.session);
        }
        if(pendingReceipt&&head.session.status==='idle'&&!head.session.pendingApprovalCount){
          showFinish(pendingReceipt);pendingReceipt=undefined;
        }else if(head.session.status!=='running')pendingReceipt=undefined;
        hydrated=true;
      }catch(error){
        if(own()&&!canceled(error)){
          paused=denied(error);
          setSyncError(paused?'聊天同步被拒绝':`聊天同步暂不可用：${describe(error)}`);
        }
      }finally{
        inflight=false;
        if(own())setEventsLoading(false);
      }
    };

    const scheduleHeadSync=()=>{
      if(!own()||headSyncTimer!==null)return;
      headSyncTimer=window.setTimeout(()=>{
        headSyncTimer=null;
        void poll();
      },60);
    };

    const stream=subscribeSessionStream(id,{
      getAfterSeq:()=>record.cursor,
      onConnectionChange:(live)=>{wsLive=live;},
      onEvents:(batch)=>{
        if(!own()||batch.length===0)return;
        setSyncError('');
        setConnected(true);
        applyIncomingEvents(batch);
        let derivedStatus:Session['status']|undefined;
        let needsHeadSync=false;
        for(const ev of batch){
          if(ev.type==='session.status'&&typeof ev.payload.status==='string'){
            derivedStatus=ev.payload.status as Session['status'];
            needsHeadSync=true;
          }else if(ev.type==='approval.requested'){
            derivedStatus='awaiting_approval';
            needsHeadSync=true;
          }else if(ev.type==='approval.resolved'){
            derivedStatus='running';
            needsHeadSync=true;
          }else if(ev.type==='turn.completed'||ev.type==='turn.cancelled'){
            derivedStatus='idle';
            needsHeadSync=true;
          }else if(ev.type==='turn.failed'){
            derivedStatus='error';
            needsHeadSync=true;
          }else if(ev.type==='message.user'||ev.type==='session.model_confirmed'||ev.type==='session.harness_switched'){
            needsHeadSync=true;
          }
        }
        if(derivedStatus){
          const nextStatus=derivedStatus;
          setHeader((h)=>({
            ...h,
            sessions:h.sessions.map((s)=>s.id===id&&s.status!==nextStatus?{...s,status:nextStatus}:s),
          }));
        }
        if(needsHeadSync)scheduleHeadSync();
      },
    });

    lastPoll.current=async()=>{paused=false;await poll();};
    void poll();
    let ticks=0;
    const tick=window.setInterval(()=>{
      ticks+=1;
      // When live WebSocket streaming is connected, use HTTP poll only as a 4s reconciliation heartbeat.
      if(wsLive && ticks%5!==0)return;
      void poll();
    },800);
    return()=>{
      stream.close();
      if(headSyncTimer!==null)window.clearTimeout(headSyncTimer);
      ctrl.abort(aborted());
      window.clearInterval(tick);
      if(eventHistory.current===record)lastPoll.current=undefined;
    };
  },[api,selected]);

  const loadMoreEvents=async()=>{
    const h=eventHistory.current;
    if(!h||h.id!==selectedRef.current)return;
    h.shown+=eventCap;
    setEvents(h.all.slice(-h.shown));setHasMore(h.all.length>h.shown);
  };
  const sendDraft=async()=>{
    if(!session||session.id!==selectedRef.current||!connected||session.importMode==='mirror'||
      session.status==='archived'||session.status==='awaiting_approval')return;
    const expectedTurnId=steeringTarget(session,[events]);
    const id=session.id;
    const draft=draftsRef.current[id]??readDraft(id);
    const chips=draft.chips??[];
    const text=draft.text.trim()||(chips.length?'请分析所附终端输出。':'');
    if(!text&&!draft.attachments.length)return;
    if(session.status==='running'&&(!expectedTurnId||chips.length||draft.attachments.length||text.startsWith('/')))return;
    const fingerprint=JSON.stringify([session.harnessId,text,draft.attachments.map((a)=>a.id),chips.map(c=>c.id)]);
    const prior=sendQueue.current.get(id);
    if(prior?.busy)return;
    const requestId=prior?.fingerprint===fingerprint ? prior.key : crypto.randomUUID();
    const target=prior?.fingerprint===fingerprint ? prior.target : expectedTurnId;
    sendQueue.current.set(id,{key:requestId,fingerprint,busy:true,target});
    let optimisticCleared=false;
    const restoreDraftOnFailure=()=>{
      if(!optimisticCleared)return;
      optimisticCleared=false;
      setPendingSend((cur)=>cur?.requestId===requestId?undefined:cur);
      updateDraft(id,(current)=>({
        text:current.text.trim()?current.text:draft.text,
        chips:current.chips?.length?current.chips:chips.length?chips:undefined,
        attachments:current.attachments.length?current.attachments:draft.attachments,
      }));
    };
    try {
      if(/^\/[\w.-]+(?:\s|$)/.test(text)){
        if(draft.attachments.length||chips.length)throw Error('执行命令前请移除附件。');
        const command=await currentCommand(api,text,id,session.harnessId);
        const checkDraft=()=>{
          if(!active.current||selectedRef.current!==id)throw Error('会话已切换，未执行命令。');
          if(draftsRef.current[id]&&draftsRef.current[id]!==draft)throw Error('草稿已更新，未执行命令。');
        };
        checkDraft();
        if(!command)throw Error('未识别此命令。');
        if(command.kind!=='workflow'){
          let output:string;
          if(command.kind==='summary'){
            const data=await api.get<PluginPanelSnapshot>(command.path);
            checkDraft();
            await copyPanelSummary(command.panel,data);
            output='已复制轮次摘要。';
          }else{
            const reply=await api.request<HarnessCommandResult>(command.path,{method:'POST',body:command.body});
            if(reply.receipt?.status==='rejected'||reply.receipt?.status==='unsupported')
              throw Error(reply.receipt.reason||reply.output||'引擎未接受命令。');
            output=reply.output|| (reply.turnId?'命令已进入会话队列。':'命令已执行。');
          }
          sendQueue.current.delete(id);
          updateDraft(id,current=>current.text===draft.text?{...current,text:''}:current);
          await lastPoll.current?.();
          return output;
        }
      }
      // Clear composer immediately and show an optimistic pending turn while the
      // daemon prepares checkpoints / starts the CLI engine. Roll back on failure.
      const sentText=text||'请结合附带的图片或文件进行分析。';
      optimisticCleared=true;
      setPendingSend({
        sessionId:id,
        requestId,
        text:sentText,
        attachments:draft.attachments,
        createdAt:Date.now(),
        steered:session.status==='running',
      });
      updateDraft(id,(current)=>({
        text:current.text===draft.text?'':current.text,
        chips:current.chips?.filter(c=>!chips.some(sent=>sent.id===c.id)),
        attachments:current.attachments.filter((a)=>!draft.attachments.some((old)=>old.id===a.id)),
      }));
      const receipt=await api.request<import('@harnessmate/plugin-api').SendTurnRuntimeReceipt>(`/api/v1/sessions/${encodeURIComponent(id)}/turns`,{method:'POST',body:{
        text:sentText,expectedTurnId:target,attachments:draft.attachments, ...(chips.length?{terminalContexts:chips}:{}),requestId,
      }});
      checkSendReceipt(receipt);
      sendQueue.current.delete(id);
      await lastPoll.current?.();
      setPendingSend((cur)=>cur?.requestId===requestId?undefined:cur);
    }catch(error){
      restoreDraftOnFailure();
      if(error instanceof FinalSendError){
        sendQueue.current.delete(id);
        notify(error.message,'error');
        return;
      }
      sendQueue.current.set(id,{key:requestId,fingerprint,busy:false,target});
      notify(`未确认发送：${describe(error)}`,'error');
    }
  };
  const attachFiles=async(list:readonly File[])=>{
    if(!session||session.id!==selectedRef.current||session.importMode==='mirror'||session.status==='archived')return;
    const id=session.id;
    for(const file of list.slice(0,10)){
      if(file.size>16*1024*1024){notify(`${file.name} 超过 16 MiB`,'error');continue;}
      if(!file.type.startsWith('image/')){notify('本地上传只接受图片，其他文件请从工作区选择引用。','error');continue;}
      try {
        const dataBase64=await fileAsBase64(file);
        const {attachment}=await api.request<{attachment:Attachment}>(`/api/v1/sessions/${encodeURIComponent(id)}/attachments`,{
          method:'POST',body:{name:file.name,kind:'image',mimeType:file.type,dataBase64},
        });
        updateDraft(id,(d)=>({...d,attachments:[...d.attachments,attachment]}));
      }catch(error){notify(`添加附件失败：${describe(error)}`,'error');}
    }
  };
  const onTriageChanged=useCallback((row:SessionTriageState)=>{
    assignPinned(p=>{
      const next=new Set(p);
      if(row.meta.pinned)next.add(row.sessionId);else next.delete(row.sessionId);
      return next;
    });
  },[]);
  const togglePin=async(id:string)=>{
    const target=header.sessions.find((s)=>s.id===id);
    if(!triageReady){
      const disabledInbox=header.plugins.find((p)=>p.provides?.includes('session.inbox.v1')&&p.enabled===false);
      if(disabledInbox&&connected){
        const ok=await confirm('启用会话通知与置顶插件',`置顶会话依赖「${disabledInbox.name}」插件。是否立即启用并置顶当前会话？`);
        if(!ok)return;
        try{
          await api.request('/api/v1/plugins/'+encodeURIComponent(disabledInbox.instanceId??disabledInbox.id),{method:'PATCH',body:{enabled:true}});
          await refresh();
          await api.invoke<SessionTriageState>('session.inbox.v1','update',[id,{pinned:true}],{sessionId:id,workspaceId:target?.workspaceId});
          assignPinned((p)=>{const clone=new Set(p);clone.add(id);return clone;});
          notify('已启用插件并置顶当前会话','ok');
          return;
        }catch(error){notify(`置顶未更新：${describe(error)}`,'error');return;}
      }
      notify('当前组合未提供置顶服务');return;
    }
    const next=!pinned.has(id);
    try{
      await api.invoke<SessionTriageState>('session.inbox.v1','update',[id,{pinned:next}],{sessionId:id,workspaceId:target?.workspaceId});
      assignPinned((p)=>{const clone=new Set(p);if(next)clone.add(id);else clone.delete(id);return clone;});
    }catch(error){notify(`置顶未更新：${describe(error)}`,'error');}
  };

  const confirm=(title:string,description:string)=>{
    decide.current?.(false);
    setConfirmation({title,description});
    return new Promise<boolean>((resolve)=>{decide.current=resolve;});
  };
  const resolveConfirm=(choice:boolean)=>{
    const current=decide.current;decide.current=null;setConfirmation(undefined);current?.(choice);
  };

  const settledDraft=selected?drafts[selected]??emptyDraft:emptyDraft;
  const verifiedContext=useMemo(()=>exactContext(events,session),[events,session]);
  const apiRefresh=async()=>{await refresh();await lastPoll.current?.();};
  const app:DeskApp={
    api,route,dialog,session,workspace,workspaces:header.workspaces,sessions:header.sessions,onTriageChanged,
    harnesses:header.harnesses,plugins:header.plugins,slashCommands:header.slashCommands,finish:finish?.sessionId===selected?finish:undefined,events,eventsLoading,eventsMore:hasMore,pendingSend:pendingSend?.sessionId===selected?pendingSend:undefined,connected,tone,
    reducedMotion:!motion,pinned,terminalContexts:settledDraft.chips,
    attachTerminal:chip=>{if(selected)updateDraft(selected,d=>{
      if((d.chips?.length??0)>=12)throw Error('每次最多引用 12 段终端输出。');
      return {...d,chips:[...(d.chips??[]),chip]};
    });},
    detachTerminal:id=>{if(selected)updateDraft(selected,d=>({...d,chips:d.chips?.filter(c=>c.id!==id)}));},
    draft:settledDraft.text,draftAttachments:settledDraft.attachments,verifiedContext,
    go,chooseWorkspace,openSession,refresh:apiRefresh,loadMoreEvents,notify,confirm,
    setTone:(next)=>{assignTone(next);savePref('tone',next);},
    setReducedMotion:(value)=>{assignMotion(!value);savePref('motion',value?'off':'on');},
    openDialog:(kind,payload)=>setDialog({kind,payload}),closeDialog:()=>setDialog(null),
    importContribution:(sessionId,delta)=>{
      if(sessionId!==selectedRef.current||sessionId!==session?.id||session.status==='archived'||session.importMode==='mirror')return;
      updateDraft(sessionId,current=>{
        const attachments=[...current.attachments,...delta.attachments.filter(item=>!current.attachments.some(a=>a.id===item.id))];
        const text=delta.text?[current.text,delta.text].filter(Boolean).join('\n\n'):current.text;
        if(text.length>256000||attachments.length>32)throw Error('当前草稿已满，请先整理内容再插入。');
        return {...current,text,attachments};
      });
    },
    setDraft:(text)=>{if(selected)updateDraft(selected,(d)=>({...d,text:text.slice(0,256_000)}));},
    appendDraft:(text)=>{if(selected)updateDraft(selected,(d)=>({...d,text:(d.text?d.text+'\n'+text:text).slice(0,256_000)}));},
    attachFiles,attachReference:async(path)=>{
      if(!session||session.id!==selectedRef.current||session.importMode==='mirror'||session.status==='archived')throw Error('当前会话不允许添加文件引用。');
      const id=session.id;
      // The upload endpoint is for file bytes. Workspace references use the canonical
      // session file listing and travel with the next turn without duplicating file content.
      const {files}=await api.get<{files:WorkspaceFileEntry[]}>(`/api/v1/sessions/${encodeURIComponent(id)}/files?q=${encodeURIComponent(path)}`);
      if(selectedRef.current!==id)throw Error('会话已切换，未附加文件。');
      const entry=files.find((record)=>record.relativePath===path);
      if(!entry)throw Error('当前工作区中未找到此文件，未附加文件。');
      updateDraft(id,(draft)=>draft.attachments.some((attachment)=>attachment.kind==='file_ref'&&attachment.relativePath===entry.relativePath)
        ?draft
        :{...draft,attachments:[...draft.attachments,{id:crypto.randomUUID(),kind:'file_ref',name:entry.name,path:entry.fullPath,relativePath:entry.relativePath,sizeBytes:entry.sizeBytes}]});
    },detachFile:(id)=>{if(selected)updateDraft(selected,(d)=>({...d,attachments:d.attachments.filter((a)=>a.id!==id)}));},
    sendDraft,interrupt:async()=>{
      if(!session||session.id!==selectedRef.current)return;
      const targetId=session.id;
      setPendingSend((cur)=>cur?.sessionId===targetId?undefined:cur);
      sendQueue.current.delete(targetId);
      notify('正在停止本轮…','info');
      try {
        await api.request(`/api/v1/sessions/${encodeURIComponent(targetId)}/interrupt`,{method:'POST',body:{}});
        await apiRefresh();
        notify('已停止本轮','ok');
      }catch(error){notify(`停止失败：${describe(error)}`,'error');}
    },togglePin,
  };
  return {app,draftIds,feedback,confirmation,resolveConfirm,focusTurn,clearFocusedTurn:()=>setFocusTurn(undefined),syncError,loadError,
    retryConnection:apiRefresh};
}

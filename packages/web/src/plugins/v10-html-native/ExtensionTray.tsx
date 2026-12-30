import {useEffect,useMemo,useRef,useState} from 'react';
import type { TrustedModulePageBridge as Bridge } from '../../slots/TrustedPluginModuleHost';
import type { PublicSlotItemSummary as Item } from '../../slots/surface-mounter';
import type {DeskApp} from './desk-types';
import {legacyDraft} from './use-desk-app';
import {MountedPage} from './WorkspacePages';
import {Icon} from './blue-ui';
import {listDataPanels} from './data-panels';
import {DataPanel} from './DataPanel';

const inline={slotPresentation:'inline'};
export function addedDraftContent(before:unknown,after:unknown){
  const old=legacyDraft(before),current=legacyDraft(after);
  // A peer's draft may still contain an earlier conversation. Only import
  // the new suffix and attachments. Never copy a remote clear or removal.
  const text=current.text.startsWith(old.text)?current.text.slice(old.text.length).replace(/^\n{1,2}/,''):'';
  return {text,attachments:current.attachments.filter(item=>!old.attachments.some(a=>a.id===item.id))};
}

function ExtensionBody({app,bridge,item,sidebar}:{app:DeskApp;bridge:Bridge;item:Item;sidebar:boolean}){
  const sid=app.session?.id,wid=app.session?.workspaceId;
  const current=useRef(app);current.current=app;
  const [error,fail]=useState('');
  const [ready,setReady]=useState(sidebar);
  useEffect(()=>{
    if(sidebar||!sid||!wid)return;
    let disposed=false,busy=false,previous:unknown,initialized=false;
    let release:(()=>void)|undefined;
    let revision=-1;
    const ctl=new AbortController();
    function observe(state:unknown,sourceId?:unknown){
      if(!state||typeof state!=='object')return;
      const next=(state as {revision?:number}).revision;
      if(typeof next==='number'&&next<=revision)return;
      const delta=initialized&&(!sourceId||sourceId===item.instanceId)?addedDraftContent(previous,state):null;
      previous=state;
      if(typeof next==='number')revision=next;
      if(delta&&(delta.text||delta.attachments.length)){
        current.current.importContribution?.(sid!,delta);
        current.current.notify('已加入当前草稿','ok');
      }
    }
    const readState=(signal?:AbortSignal)=>app.api.invoke<{state?:unknown}>('chat.view.v1','readViewState',
      [{sessionId:sid}],{workspaceId:wid,sessionId:sid,signal});
    async function read(){
      if(disposed||busy)return;
      busy=true;
      try{
        const {state}=await readState(ctl.signal);
        if(disposed)return;
        observe(state);
        initialized=true;fail('');setReady(true);
      }catch(e){if(!disposed)fail('草稿同步不可用 · '+String(e));}
      finally{busy=false;}
    }
    // Resolve the same session-scoped provider as the read. A layout's
    // own bridge may not have a session, so do not use its implicit scope.
    async function listen(){
      const params=new URLSearchParams({contract:'chat.view.v1',sessionId:sid!,workspaceId:wid!,allowSingleCandidate:'0'});
      const peer=await app.api.get<{status:string;instanceId?:string}>('/api/v1/plugins/services/resolve?'+params,ctl.signal);
      if(disposed||peer.status!=='ready'||!peer.instanceId)return;
      const stop=await bridge.services.subscribe({
        contract:'chat.view.v1',instanceId:peer.instanceId,filter:{sessionId:sid},signal:ctl.signal
      },batch=>{
        if(disposed||!initialized)return;
        for(const {payload} of batch.events){
          if(payload.sessionId!==sid)continue;
          try{observe(payload.state,payload.sourceId);}catch(e){fail(String(e));}
        }
      });
      if(disposed)stop();else release=stop;
    }
    void listen().catch(()=>{/* On older transports the scoped read below still works. */});
    void read();
    const timer=window.setInterval(()=>void read(),1500);
    return ()=>{
      disposed=true;clearInterval(timer);ctl.abort();release?.();
      if(initialized)void readState().then(({state})=>observe(state)).catch(()=>{});
    };
  },[app.api,bridge,item.instanceId,sid,wid,sidebar]);
  const slotContext=useMemo(()=>sidebar?inline:{
    slotPresentation:'inline',
    isRunning:app.session?.status==='running'||app.session?.status==='awaiting_approval',
    hasDraft:Boolean(app.draft.trim()||app.draftAttachments.length||app.terminalContexts?.length),
    hasNativeContext:Boolean(app.session?.nativeSessionId),
    nativeCommandsEnabled:app.plugins.some(p=>p.id==='core.harness-commands'&&p.enabled&&(!p.runtimeState||p.runtimeState==='ACTIVE')),
  },[sidebar,app.session?.status,app.session?.nativeSessionId,app.draft,app.draftAttachments.length,app.terminalContexts?.length,app.plugins]);
  return <>{error&&<p role="alert">{error}</p>}{ready?<MountedPage app={app} bridge={bridge} page={item} context={slotContext}/>:<small>正在连接会话…</small>}</>;
}

export function ExtensionTray({app,bridge,items,sidebar=false,status=false}:{app:DeskApp;bridge:Bridge;items:Item[];sidebar?:boolean;status?:boolean}){
  const [selected,select]=useState('');
  const panels=status?[]:listDataPanels(app.plugins).filter(p=>p.panel.placements?.includes(sidebar?'sidebar_tool':'composer_action'));
  const all=[...items,...panels];
  const keyOf=(item:typeof all[number])=>('panel' in item?'panel':item.slot)+':'+item.registrationKey;
  const active=all.find(i=>keyOf(i)===selected);
  const dialog=useRef<HTMLDialogElement>(null);
  const button=useRef<HTMLButtonElement>(null);
  useEffect(()=>{
    const d=dialog.current;
    if(!active||!d)return;
    d.showModal();
    return ()=>d.close();
  },[!!active]);
  useEffect(()=>{select('');},[app.route.page,app.session?.id]);
  if(!all.length)return null;
  function close(){select('');button.current?.focus();}
  return <>
    <div className="plugin-direct-links" data-placement={sidebar?'sidebar':status?'appbar':'composer'}>
      {all.map(item=><button key={keyOf(item)} type="button" className={sidebar?'navitem extension-launch':'btn subtle extension-launch'}
        title={item.pluginName+' · '+item.title} aria-label={item.title} aria-haspopup="dialog"
        onClick={event=>{button.current=event.currentTarget;select(keyOf(item));}}>
        <Icon name="plugin" size={15}/><span>{item.title}</span></button>)}
    </div>
    {active&&<dialog ref={dialog} className="extension-tray" aria-label={active.title} onCancel={e=>{e.preventDefault();close();}}>
      <header><strong>{active.title}</strong><span>{active.pluginName}</span>
        <button type="button" className="iconbtn" aria-label="关闭扩展" onClick={close}><Icon name="close"/></button></header>
      {'panel' in active?<DataPanel app={app} entry={active} onOpen={close}/>:
        <ExtensionBody key={keyOf(active)} app={app} bridge={bridge} item={active} sidebar={sidebar||status}/>}
    </dialog>}
  </>;
}

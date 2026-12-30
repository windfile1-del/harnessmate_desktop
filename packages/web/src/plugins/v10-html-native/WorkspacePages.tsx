import { useEffect, useId, useMemo, useRef, useState } from 'react';
import type { TrustedModulePageBridge as Bridge } from '../../slots/TrustedPluginModuleHost';
import type { MountedSurfaceHandle, PublicSlotItemSummary as Page } from '../../slots/surface-mounter';
import type { DeskApp } from './desk-types';
import type { InspectTab } from './RoomInspector';
import { Icon } from './blue-ui';
import { useInboxPage } from './inbox-page';
import { listDataPanels } from './data-panels';
import { DataPanel } from './DataPanel';

const slot='workspace.pages';
const composerSlots=['composer.actions','composer.traits'] as const;
const PANEL_TAB_ALIASES: Readonly<Record<string, InspectTab>> = {
  git: 'git',
  diff: 'git',
  checkpoints: 'git',
  files: 'files',
  terminal: 'terminal',
  'terminal-workspace': 'terminal',
  tasks: 'tasks',
  ledger: 'tasks',
  usage: 'usage',
  overview: 'overview',
  split: 'split',
  'relay-marks': 'relay-marks',
  'side-chat': 'side-chat',
  rules: 'rules',
  compression: 'compression',
};

export function useWorkspacePages(
  bridge:Bridge|undefined,
  app:DeskApp,
  onOpenInspect?: (tab: InspectTab) => void,
){
  const [revision,refresh]=useState(0);
  const [context,setContext]=useState<Record<string,unknown>>({});
  const hasSession=!!app.session;
  const harnessKind=app.session?.harnessKind;
  const pages=useMemo(()=>bridge?.surfaces?.listSlots(slot,{hasSession,harnessKind})??[],[bridge,hasSession,harnessKind,revision]);
  const actions=useMemo(()=>composerSlots.flatMap(key=>bridge?.surfaces?.listSlots(key,{hasSession,harnessKind})??[])
    .sort((a,b)=>(a.order??500)-(b.order??500)),[bridge,hasSession,harnessKind,revision]);
  const tools=useMemo(()=>bridge?.surfaces?.listSlots('sidebar.tools',{hasSession,harnessKind})??[],[bridge,hasSession,harnessKind,revision]);
  const status=useMemo(()=>bridge?.surfaces?.listSlots('statusbar.items',{hasSession,harnessKind})??[],[bridge,hasSession,harnessKind,revision]);
  const inspectorTabs=useMemo(()=>bridge?.surfaces?.listSlots('inspector.tabs',{hasSession,harnessKind})??[],[bridge,hasSession,harnessKind,revision]);
  const chatBlocks=useMemo(()=>bridge?.surfaces?.listSlots('chat.block',{hasSession,harnessKind})??[],[bridge,hasSession,harnessKind,revision]);
  const current=useRef(app);current.current=app;
  const inspectRef=useRef(onOpenInspect);inspectRef.current=onOpenInspect;
  useEffect(()=>bridge?.surfaces?.onSlotsChanged(()=>refresh(n=>n+1)),[bridge]);
  useEffect(()=>{
    if(!bridge?.navigation||!bridge.surfaces)return;
    return bridge.navigation.registerHandler(async req=>{
      const {requestId,target}=req;
      const desk=current.current;
      const ctx=req.context??{};
      if(ctx.signal instanceof AbortSignal&&ctx.signal.aborted)return {requestId,status:'failed',code:'E_ABORTED'};
      if(target.kind==='session'&&typeof ctx.sessionId==='string'){
        if(!desk.sessions.some(s=>s.id===ctx.sessionId)){
          await desk.refresh();
          if(!current.current.sessions.some(s=>s.id===ctx.sessionId))return {requestId,status:'unavailable',code:'E_NOT_FOUND'};
        }
        const previous=desk.route;
        desk.openSession(ctx.sessionId,typeof ctx.turnId==='string'?ctx.turnId:undefined);
        if((req.placement==='keep-page'||ctx.closeWorkspace===false)&&previous.page==='plugin-pages')
          desk.go(previous.page,previous.id,previous.tab);
      }else if(target.kind==='page'||(!target.kind&&target.pageId)){
        const pageId=target.pageId??target.slotId;
        if(pageId===''||target.pageId===null&&!target.slotId&&!target.contract){
          setContext({});
          if(desk.session)desk.openSession(desk.session.id);else desk.go('home');
          return {requestId,status:'accepted',placement:'primary'};
        }
        let instance=target.instanceId;
        if(!instance&&target.contract){
          const k=bridge.kernel.getSnapshot(),contract=target.contract;
          const sid=typeof ctx.sessionId==='string'?ctx.sessionId:desk.session?.id;
          const wid=typeof ctx.workspaceId==='string'?ctx.workspaceId:desk.workspace?.id;
          instance=(sid&&k.sessionBindingsBySession[sid]?.[contract])||
            (wid&&k.workspaceBindingsByWorkspace[wid]?.[contract])||k.compositionBindings[contract];
          if(!instance)return {requestId,status:'unavailable',code:'E_SERVICE_UNAVAILABLE'};
        }
        const choices=bridge.surfaces.listSlots(slot,{hasSession:!!desk.session,harnessKind:desk.session?.harnessKind})
          .filter(p=>(!instance||p.instanceId===instance)&&(!pageId||p.id===pageId));
        const page=choices[0];
        if(!page||(!instance&&choices.length!==1))return {requestId,status:'unavailable',code:'E_NOT_FOUND'};
        setContext(ctx);desk.go('plugin-pages',page.instanceId,page.id);
      }else if(target.kind==='panel'){
        const rawKey=typeof ctx.panelKey==='string'&&ctx.panelKey?ctx.panelKey:target.slotId;
        const tabKey=typeof ctx.tab==='string'&&ctx.tab?ctx.tab:target.pageId;
        if(rawKey){
          const targetSessionId=typeof ctx.sessionId==='string'?ctx.sessionId:desk.session?.id;
          const targetSession=targetSessionId?desk.sessions.find(s=>s.id===targetSessionId):desk.session;
          const matchedInspector=bridge.surfaces.listSlots('inspector.tabs',{hasSession:!!targetSession,harnessKind:targetSession?.harnessKind})
            .find(p=>p.registrationKey===rawKey||`${p.instanceId}:${p.id}`===rawKey||p.id===rawKey||(p.key&&p.key===rawKey));
          if(matchedInspector&&targetSession){
            desk.openSession(targetSession.id);
            inspectRef.current?.(`slot:${matchedInspector.registrationKey}`);
            return {requestId,status:'accepted',placement:'drawer'};
          }
          const panels=listDataPanels(desk.plugins);
          const dataPanel=panels.find(p=>p.tab===rawKey||p.tab===`panel:${rawKey}`||`${p.instanceId}:${p.panel.id}`===rawKey||p.panel.id===rawKey);
          if(dataPanel){
            setContext(ctx);desk.go('plugin-pages',dataPanel.instanceId,dataPanel.tab);
            return {requestId,status:'accepted',placement:'primary'};
          }
          const [rawInstance,rawSlotId]=rawKey.includes(':')?rawKey.split(':',2):[target.instanceId,rawKey];
          const matchedPage=bridge.surfaces.listSlots(slot,{hasSession:!!desk.session})
            .find(p=>(!rawInstance||p.instanceId===rawInstance)&&(!rawSlotId||p.id===rawSlotId));
          if(matchedPage){
            setContext(ctx);desk.go('plugin-pages',matchedPage.instanceId,matchedPage.id);
            return {requestId,status:'accepted',placement:'primary'};
          }
        }
        const mappedTab=tabKey?PANEL_TAB_ALIASES[tabKey]:undefined;
        if(mappedTab){
          const targetSessionId=typeof ctx.sessionId==='string'?ctx.sessionId:desk.session?.id;
          if(!targetSessionId)return {requestId,status:'unavailable',code:'E_NO_SESSION'};
          desk.openSession(targetSessionId);
          inspectRef.current?.(mappedTab);
          return {requestId,status:'accepted',placement:'drawer'};
        }
        return {requestId,status:'unavailable',code:'E_NOT_FOUND'};
      }else return {requestId,status:'unavailable',code:'E_NOT_SUPPORTED'};
      return {requestId,status:'accepted',placement:'primary'};
    });
  },[bridge]);
  return {context,pages,actions,tools,status,inspectorTabs,chatBlocks};
}

export function PageShortcuts({pages,bridge,app,placement}:{
  pages:Page[];bridge:Bridge;app:DeskApp;placement:'sidebar'|'appbar'|'composer';
}){
  const links=pages.filter(page=>page.key===placement);
  if(!links.length)return null;
  return <div className="plugin-direct-links" data-placement={placement}>
    {links.map(page=><button type="button" key={page.registrationKey} className={placement==='sidebar'?'navitem':'btn subtle'}
      title={page.pluginName+' · '+page.title} aria-label={page.title}
      aria-current={app.route.page==='plugin-pages'&&app.route.id===page.instanceId&&app.route.tab===page.id?'page':undefined}
      onClick={async()=>{
        try{
          const result=await bridge.navigation.navigate({target:{kind:'page',instanceId:page.instanceId,pageId:page.id},
            placement:'primary',context:{sessionId:app.session?.id,workspaceId:app.workspace?.id}});
          if(result.status!=='accepted')throw Error(result.message||'页面不可用');
        }catch(error){app.notify(String(error),'error');}
      }}><Icon name="plugin" size={14}/><span>{page.title}</span></button>)}
  </div>;
}

export function MountedPage({bridge,page,app,context,minHeight}:{
  bridge:Bridge;page:Page;app:DeskApp;context:Record<string,unknown>;minHeight?:number;
}){
  const slotUid=useId().replace(/[^a-zA-Z0-9_-]/g,'');
  const projection=`workpage-${page.slot}-${slotUid}`;
  const ref=useRef<HTMLDivElement>(null);
  const handle=useRef<MountedSurfaceHandle|null>(null);
  const [error,fail]=useState('');
  const inbox=useInboxPage(app,page);
  const isLedgerSurface=page.instanceId==='core.task-ledger'||page.id==='task-ledger'||page.id==='ledger';
  const ledgerAction=useMemo(()=>{
    if(!isLedgerSurface)return undefined;
    return async (action:string,params:Record<string,unknown>,signal:AbortSignal)=>{
      const sid=app.session?.id;
      if(!sid)throw new Error('请先打开一个会话');
      const scope={sessionId:sid,workspaceId:app.session?.workspaceId,signal};
      if(action==='get'){
        const taskState=await app.api.invoke('session.ledger.v1','get',[sid],scope);
        return {taskState};
      }
      if(action==='save'){
        const taskState=await app.api.invoke('session.ledger.v1','update',[sid,params.patch??{}],scope);
        return {taskState};
      }
      if(action==='summarize'){
        const taskState=await app.api.invoke('session.ledger.v1','summarize',[sid],scope);
        return {taskState};
      }
      throw new Error(`不支持的任务账本操作：${action}`);
    };
  },[isLedgerSurface,app.api,app.session?.id,app.session?.workspaceId]);
  const props=useMemo(()=>({
    ...context,hostPageTitle:page.slot==='workspace.pages'?page.title:undefined,reducedMotion:app.reducedMotion,initialQuery:context.query??'',initialTab:context.tab??'native',
    apiBase:window.harnessMateBridge?.daemonUrl||location.origin,selectedSessionId:app.session?.id,workspaceId:app.workspace?.id,
    workspaces:app.workspaces.map(({id,name,rootPath})=>({id,name,rootPath})),
    harnesses:app.harnesses.map(({id,kind,displayName,health,providerInstanceId,providerRunId})=>({id,kind,displayName,health,providerInstanceId,providerRunId})),
    sessions:inbox?[]:app.sessions.slice(0,200).map(({id,workspaceId,title,harnessId,harnessKind,nativeSessionId,status,permissionMode,updatedAt})=>
      ({id,workspaceId,title,harnessId,harnessKind,nativeSessionId,status,permissionMode,updatedAt})),
    entries:inbox?.entries,snoozeAvailable:inbox?.snoozeAvailable,hostSurfaceAction:inbox?.hostSurfaceAction??ledgerAction,
    plugins:app.plugins.map(({id,instanceId,name,version,enabled,runtimeState,provides,providedContracts})=>
      ({id,instanceId:instanceId??id,name,version,enabled,runtimeState,provides,providedContracts}))
  }),[context,page.slot,page.title,inbox,ledgerAction,app.reducedMotion,app.session?.id,app.workspace?.id,app.workspaces,app.sessions,app.harnesses,app.plugins]);
  useEffect(()=>{
    const node=ref.current;
    if(!node||inbox?.loading||inbox?.error)return;
    fail('');
    // Project the child through a native slot so its own document styles remain available.
    const root=node.getRootNode();
    const fillFrame=page.slot==='inspector.tabs'||page.slot==='workspace.pages';
    const container=document.createElement('div');
    container.style.cssText='display:flex;flex-direction:column;width:100%;height:100%;flex:1 1 0%;min-height:0;max-height:100%;overflow:hidden';
    container.slot=projection;
    (root instanceof ShadowRoot?root.host:node).append(container);
    let observer:MutationObserver|null=null;
    if(fillFrame&&typeof MutationObserver!=='undefined'){
      const stretch=()=>{
        for(const frame of container.querySelectorAll<HTMLIFrameElement>('iframe')){
          if(frame.style.height!=='100%')frame.style.height='100%';
          if(frame.style.minHeight!=='100%')frame.style.minHeight='100%';
          if(frame.style.width!=='100%')frame.style.width='100%';
          if(frame.style.flex!=='1 1 0%')frame.style.flex='1 1 0%';
          if(frame.style.border!=='0px')frame.style.border='0';
          if(frame.style.borderRadius!=='0px')frame.style.borderRadius='0';
        }
      };
      observer=new MutationObserver(stretch);
      observer.observe(container,{childList:true,subtree:true,attributes:true,attributeFilter:['style']});
      queueMicrotask(stretch);
    }
    try{
      handle.current=bridge.surfaces.mountSlotItem(container,{slot:page.slot,instanceId:page.instanceId,slotId:page.id,session:app.session,props});
    }catch(e){fail(String(e));}
    const mounted=handle.current;
    return ()=>{observer?.disconnect();handle.current=null;container.remove();queueMicrotask(()=>mounted?.dispose());};
  },[bridge,page.registrationKey,inbox?.loading,inbox?.error]);
  useEffect(()=>{handle.current?.update({session:app.session,props});},[app.session,props]);
  return <div ref={ref} className="workpage" style={minHeight?{minHeight:minHeight+'px'}:undefined}>{inbox?.loading?<p role="status">正在读取会话待办…</p>:
    inbox?.error||error?<p role="alert">{inbox?.error||error}</p>:<slot name={projection}/>}</div>;
}

export function WorkspacePages({app,bridge,pages,context}:{
  app:DeskApp;bridge?:Bridge;pages:Page[];context:Record<string,unknown>;
}){
  const [query,search]=useState('');
  const entries=[...pages,...listDataPanels(app.plugins)];
  const visible=entries.filter(p=>[p.title,p.pluginName,p.instanceId].join(' ').toLowerCase().includes(query.trim().toLowerCase()));
  const active=entries.find(p=>('panel' in p?p.tab:p.id)===app.route.tab&&p.instanceId===app.route.id);
  async function open(page:Page){
    try{
      const result=await bridge?.navigation.navigate({target:{kind:'page',instanceId:page.instanceId,pageId:page.id},
        placement:'primary',context:{sessionId:app.session?.id,workspaceId:app.workspace?.id}});
      if(result?.status!=='accepted')throw Error(result?.message||'页面不可用');
    }catch(e){app.notify(String(e),'error');}
  }
  return <main id="main" className="main plugin-pages" tabIndex={-1}>
    <header className="flex">
      {active&&<button className="btn" onClick={()=>app.go('plugin-pages')}><Icon name="back"/>全部工作页</button>}
      <h2>{active?.title??'插件工作页'}</h2>
      {!active&&entries.length>0&&<input type="search" aria-label="筛选工作页" placeholder="搜索插件或页面" value={query} onChange={e=>search(e.target.value)}/>}
      <button className="text-btn" onClick={()=>app.go('connect',undefined,'plugins')}>管理插件</button>
    </header>
    {active&&'panel' in active?<div className="workpage"><DataPanel app={app} entry={active}/></div>:
      active&&bridge?<MountedPage key={active.registrationKey} app={app} page={active} bridge={bridge} context={context}/>:
      <section className="page-index">
        {app.route.id&&<p role="status">原页面已不可用，请选择其他工作页。</p>}
        {!entries.length&&<p>{bridge?'当前没有可用的插件工作页。':'请从桌面应用打开插件工作页。'}</p>}
        {!!entries.length&&!visible.length&&<p>未找到匹配的工作页</p>}
        {visible.map(p=><button key={p.registrationKey} className="desk-row" onClick={()=>'panel' in p?app.go('plugin-pages',p.instanceId,p.tab):void open(p)}>
          <span className="desk-engine"><Icon name="plugin"/></span><span className="desk-label" title={p.instanceId}><strong>{p.title}</strong>{p.title!==p.pluginName&&<small>{p.pluginName}</small>}</span><Icon name="chevron"/>
        </button>)}
      </section>}
  </main>;
}

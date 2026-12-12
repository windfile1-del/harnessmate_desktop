import { useEffect, useMemo, useRef, useState } from 'react';
import type { TrustedModulePageBridge as Bridge } from '../../slots/TrustedPluginModuleHost';
import type { MountedSurfaceHandle, PublicSlotItemSummary as Page } from '../../slots/surface-mounter';
import type { DeskApp } from './desk-types';
import { Icon } from './blue-ui';

const slot='workspace.pages';
export function useWorkspacePages(bridge:Bridge|undefined,app:DeskApp){
  const [revision,refresh]=useState(0);
  const [context,setContext]=useState<Record<string,unknown>>({});
  const hasSession=!!app.session;
  const harnessKind=app.session?.harnessKind;
  const pages=useMemo(()=>bridge?.surfaces?.listSlots(slot,{hasSession})??[],[bridge,hasSession,revision]);
  const actions=useMemo(()=>bridge?.surfaces?.listSlots('composer.actions',{hasSession,harnessKind})??[],[bridge,hasSession,harnessKind,revision]);
  const tools=useMemo(()=>bridge?.surfaces?.listSlots('sidebar.tools',{hasSession})??[],[bridge,hasSession,revision]);
  const current=useRef(app);current.current=app;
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
        const choices=bridge.surfaces.listSlots(slot,{hasSession:!!desk.session})
          .filter(p=>(!instance||p.instanceId===instance)&&(!pageId||p.id===pageId));
        const page=choices[0];
        if(!page||(!instance&&choices.length!==1))return {requestId,status:'unavailable',code:'E_NOT_FOUND'};
        setContext(ctx);desk.go('plugin-pages',page.instanceId,page.id);
      }else return {requestId,status:'unavailable',code:'E_NOT_SUPPORTED'};
      return {requestId,status:'accepted',placement:'primary'};
    });
  },[bridge]);
  return {context,pages,actions,tools};
}

export function MountedPage({bridge,page,app,context}:{
  bridge:Bridge;page:Page;app:DeskApp;context:Record<string,unknown>;
}){
  const projection='workpage-'+page.slot;
  const ref=useRef<HTMLDivElement>(null);
  const handle=useRef<MountedSurfaceHandle|null>(null);
  const [error,fail]=useState('');
  const props=useMemo(()=>({
    ...context,reducedMotion:app.reducedMotion,initialQuery:context.query??'',initialTab:context.tab??'native',
    apiBase:window.harnessMateBridge?.daemonUrl||location.origin,selectedSessionId:app.session?.id,workspaceId:app.workspace?.id,
    workspaces:app.workspaces.map(({id,name,rootPath})=>({id,name,rootPath})),
    harnesses:app.harnesses.map(({id,kind,displayName,health,providerInstanceId,providerRunId})=>({id,kind,displayName,health,providerInstanceId,providerRunId})),
    sessions:app.sessions.slice(0,200).map(({id,workspaceId,title,harnessId,harnessKind,nativeSessionId,status,permissionMode,updatedAt})=>
      ({id,workspaceId,title,harnessId,harnessKind,nativeSessionId,status,permissionMode,updatedAt})),
    plugins:app.plugins.map(({id,instanceId,name,version,enabled,runtimeState,provides,providedContracts})=>
      ({id,instanceId:instanceId??id,name,version,enabled,runtimeState,provides,providedContracts}))
  }),[context,app.reducedMotion,app.session?.id,app.workspace?.id,app.workspaces,app.sessions,app.harnesses,app.plugins]);
  useEffect(()=>{
    const node=ref.current;
    if(!node)return;
    // Project the child through a native slot so its own document styles remain available.
    const root=node.getRootNode();
    const container=document.createElement('div');
    container.style.cssText='display:flex;flex-direction:column;width:100%;height:100%;min-height:0;overflow:auto';
    container.slot=projection;
    (root instanceof ShadowRoot?root.host:node).append(container);
    try{
      handle.current=bridge.surfaces.mountSlotItem(container,{slot:page.slot,instanceId:page.instanceId,slotId:page.id,session:app.session,props});
    }catch(e){fail(String(e));}
    const mounted=handle.current;
    return ()=>{handle.current=null;container.remove();queueMicrotask(()=>mounted?.dispose());};
  },[bridge,page.registrationKey]);
  useEffect(()=>{handle.current?.update({session:app.session,props});},[app.session,props]);
  return <div ref={ref} className="workpage">{error?<p role="alert">{error}</p>:<slot name={projection}/>}</div>;
}

export function WorkspacePages({app,bridge,pages,context}:{
  app:DeskApp;bridge?:Bridge;pages:Page[];context:Record<string,unknown>;
}){
  const [query,search]=useState('');
  const visible=pages.filter(p=>[p.title,p.pluginName,p.instanceId].join(' ').toLowerCase().includes(query.trim().toLowerCase()));
  const active=pages.find(p=>p.id===app.route.tab&&p.instanceId===app.route.id);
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
      {!active&&pages.length>0&&<input type="search" aria-label="筛选工作页" placeholder="搜索插件或页面" value={query} onChange={e=>search(e.target.value)}/>}
      <button className="text-btn" onClick={()=>app.go('connect',undefined,'plugins')}>管理插件</button>
    </header>
    {active&&bridge?<MountedPage key={active.registrationKey} app={app} page={active} bridge={bridge} context={context}/>:
      <section className="page-index">
        {app.route.id&&<p role="status">原页面已不可用，请选择其他工作页。</p>}
        {!pages.length&&<p>{bridge?'当前没有可用的插件工作页。':'请从桌面应用打开插件工作页。'}</p>}
        {!!pages.length&&!visible.length&&<p>未找到匹配的工作页</p>}
        {visible.map(p=><button key={p.registrationKey} className="desk-row" onClick={()=>void open(p)}>
          <span className="desk-engine"><Icon name="plugin"/></span><span className="desk-label" title={p.instanceId}><strong>{p.title}</strong>{p.title!==p.pluginName&&<small>{p.pluginName}</small>}</span><Icon name="chevron"/>
        </button>)}
      </section>}
  </main>;
}

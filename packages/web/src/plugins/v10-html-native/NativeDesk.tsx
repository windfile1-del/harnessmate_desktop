import { lazy, Suspense, useEffect, useRef, useState, type CSSProperties, type FormEvent, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react';
import type { Session, Workspace, WorkspaceFileEntry } from '@harnessmate/protocol';
import { SessionBarHandle } from './SessionBarHandle';
import { Icon } from './blue-ui';
import { useDeskApp } from './use-desk-app';
import type { DeskApi, DeskApp, PageId } from './desk-types';
import type { TrustedModulePageBridge } from '../../slots/TrustedPluginModuleHost';
import { EngineLogo } from './brand-icons';
import { ExtensionTray } from './ExtensionTray';
import { MountedPage, PageShortcuts, useWorkspacePages, WorkspacePages } from './WorkspacePages';
import type { InspectTab } from './RoomInspector';
import { layoutSnapshot, useExternalChat } from './chat-peer';
import { Dashboard } from './Dashboard';
import { QuickFind } from './QuickFind';
import { SailMark,sceneFor } from './WorkSignal';
import { loadSessionTags } from './session-tags';
import { EditDirectoriesPanel } from './EditDirectories';
import { buildSessionTree, loadCollapsedParents, saveCollapsedParents, type SessionTreeNode } from './session-tree';
import tideCss from './tide.css?inline';
import constellationCss from './constellation.css?inline';
import readingCss from './reading.css?inline';
import studioCss from './studio.css?inline';
import deskCss from './desk.css?inline';
import approvedCss from './approved-v10.css?inline';
import { readV10Preferences, V10_PREFERENCES_CHANGE } from './tools-preferences';
import { useAttentionNotifier } from './attention-notifier';
import { usePluginInboxReadyCount } from './PluginCustomization';

const chatContext={slotPresentation:'inline'};
const ComposerDialogs=lazy(()=>import('./Controls').then((m)=>({default:m.ComposerDialogs})));
const ParallelPages=lazy(()=>import('./ParallelPages').then((m)=>({default:m.ParallelPages})));
const Room=lazy(()=>import('./Room').then((m)=>({default:m.Room})));
const ToolsPages=lazy(()=>import('./ToolsPages').then((m)=>({default:m.ToolsPages})));
const WorkPage=lazy(()=>import('./WorkPages').then((m)=>({default:m.WorkPage})));
const COMPOSER_DIALOGS=new Set(['model','effort','engine','context','recipes','new','new_session','new-session']);

const WORK=new Set<PageId>(['history','search','archive-detail','import','approval','approval-detail','rule','ledger','inbox']);
const TOOLS=new Set<PageId>(['tools','tool-detail','connect','engine-detail','plugin-detail','mcp-detail','device-detail','settings','project-detail']);
const PARALLEL=new Set<PageId>(['parallel','batch-new','batch-view','batch-detail','work-fork','work-export']);
const NAV=[
  ['home','项目总览','stack'],['search','全局会话搜索','search'],['history','会话档案','history'],['approval','审批中心','shield'],
  ['ledger','任务账本','paper'],['inbox','通知与分诊','clock'],['parallel','并行工作台','git'],['tools','工作工具','plugin'],
  ['connect','连接与扩展','nodes'],['settings','偏好与运行时','settings'],['plugin-pages','插件工作页','plugin'],
] as const;
const activeSessions=(sessions:readonly Session[])=>sessions.filter((s)=>s.status!=='archived');
const countPending=(sessions:readonly Session[])=>sessions.reduce((n,s)=>n+(s.pendingApprovalCount||Number(s.status==='awaiting_approval')),0);

export function NativeDesk({api,bridge}:{api:DeskApi;bridge?:TrustedModulePageBridge}) {
  const shell=useDeskApp(api);
  const [pref,setPref]=useState(readV10Preferences);
  const app:DeskApp={...shell.app,reducedMotion:shell.app.reducedMotion||!pref.motion,openManagement:bridge?.navigation?async (tab,details)=>{
    try{
      const result=await bridge.navigation.navigate({target:{kind:'page',contract:'management.view.v1'},placement:'primary',
        context:{...details,managementTab:tab==='engines'?'harnesses':tab,workspaceId:shell.app.workspace?.id}});
      if(result.status!=='accepted')throw Error(result.message||'未找到已绑定的管理工作页，请检查插件状态。');
    }catch(e){shell.app.notify(String(e),'error');}
  }:undefined};
  const [requestedInspect,setRequestedInspect]=useState<{tab:InspectTab;agySurface?:string;agySubagentId?:string;codexTab?:string;codexThreadId?:string;seq:number}>();
  const [railCodexData,setRailCodexData]=useState<{sessionId:string;subagents:Array<{id:string;threadId?:string;role:string;status:string}>}|null>(null);
  useEffect(()=>{
    const sid=app.session?.id;
    if(!sid||app.session?.harnessKind!=='codex'||!app.connected){setRailCodexData(null);return;}
    const h=app.harnesses.find((item)=>item.id===app.session?.harnessId)??app.harnesses.find((item)=>item.kind==='codex');
    const inst=h?.providerInstanceId||'harness-codex';
    let cancelled=false;
    const load=()=>{
      void app.api.get<{value?:{subagents?:Array<{id:string;threadId?:string;role:string;status:string}>}}>(`/api/v1/plugin-instances/${encodeURIComponent(inst)}/routes/desktop?action=snapshot&sessionId=${encodeURIComponent(sid)}`)
        .then((res)=>{if(!cancelled)setRailCodexData({sessionId:sid,subagents:Array.isArray(res?.value?.subagents)?res.value.subagents:[]});})
        .catch(()=>{/* optional */});
    };
    load();
    if(app.session.status!=='running')return()=>{cancelled=true;};
    const t=window.setInterval(load,6000);
    return()=>{cancelled=true;window.clearInterval(t);};
  },[app.api,app.connected,app.harnesses,app.session?.id,app.session?.harnessId,app.session?.harnessKind,app.session?.status,app.session?.lastSeq]);
  const [railAgyData,setRailAgyData]=useState<{sessionId:string;subagents:Array<{id:string;conversationId?:string;role?:string;swarmRosterName?:string;status:string;isSwarmMember?:boolean}>;swarm?:{title:string;members:Array<{name:string;role:string;phase:string}>}|null}|null>(null);
  useEffect(()=>{
    const sid=app.session?.id;
    if(!sid||app.session?.harnessKind!=='agy'||!app.connected){setRailAgyData(null);return;}
    let cancelled=false;
    const load=()=>{
      void app.api.get<{subagents?:Array<{id:string;conversationId?:string;role?:string;swarmRosterName?:string;status:string;isSwarmMember?:boolean}>;swarm?:{title:string;members:Array<{name:string;role:string;phase:string}>}|null}>(`/api/v1/sessions/${encodeURIComponent(sid)}/agy/subagents`)
        .then((res)=>{if(!cancelled)setRailAgyData({sessionId:sid,subagents:Array.isArray(res?.subagents)?res.subagents:[],swarm:res?.swarm??null});})
        .catch(()=>{/* optional */});
    };
    load();
    if(app.session.status!=='running')return()=>{cancelled=true;};
    const t=window.setInterval(load,6000);
    return()=>{cancelled=true;window.clearInterval(t);};
  },[app.api,app.connected,app.session?.id,app.session?.harnessKind,app.session?.status,app.session?.lastSeq]);
  const syncedToneRef=useRef(app.tone);
  // Bidirectional theme sync with the kernel so child pages, management settings, and iframes never drift.
  useEffect(()=>{
    if(!bridge?.kernel)return;
    syncedToneRef.current=app.tone;
    if(bridge.kernel.getSnapshot().theme!==app.tone)bridge.kernel.setTheme(app.tone);
  },[bridge,app.tone]);
  useEffect(()=>{
    if(!bridge?.kernel)return;
    return bridge.kernel.subscribe(()=>{
      const next=bridge.kernel.getSnapshot().theme;
      if(next!==syncedToneRef.current){
        syncedToneRef.current=next;
        appRef.current.setTone(next);
      }
    });
  },[bridge]);
  const pages=useWorkspacePages(bridge,app,(tab)=>setRequestedInspect((prev)=>({tab,seq:(prev?.seq??0)+1})));
  const chatPage=useExternalChat(bridge,app,pages.pages);
  useEffect(()=>bridge?.application?.registerToastHandler(({kind,title,body})=>{
    app.notify([title,body].filter(Boolean).join('：'),kind==='error'?'error':kind==='success'?'ok':'info');
  }),[bridge,app.notify]);
  useEffect(()=>{
    bridge?.application?.publishState(layoutSnapshot(app,shell.focusTurn));
  },[bridge,app.session,app.workspace?.id,app.workspaces,app.harnesses,app.slashCommands,shell.focusTurn]);
  const appRef=useRef(app);appRef.current=app;
  useAttentionNotifier(app.connected);
  useEffect(()=>{
    const subscribe=typeof window==='undefined'?undefined:window.harnessMateBridge?.onNotificationClick;
    if(!subscribe)return;
    return subscribe(({sessionId,approvalId})=>{
      if(approvalId)appRef.current.go('approval',sessionId);
      else appRef.current.openSession(sessionId);
    });
  },[]);
  const [rail,setRail]=useState(false);
  const [railHidden,setRailHidden]=useState(false);
  const [railWidth,setRailWidth]=useState<number>(()=>{
    try{const v=Number(localStorage.getItem('hm.v10.railW'));return Number.isFinite(v)&&v>=190&&v<=420?v:236;}catch{return 236;}
  });
  const [draggingRail,setDraggingRail]=useState(false);
  const startRailResize=(e:ReactPointerEvent<HTMLDivElement>)=>{
    if(compact||railHidden)return;
    e.preventDefault();
    const startX=e.clientX, startW=railWidth;
    setDraggingRail(true);
    const el=e.currentTarget;
    el.setPointerCapture?.(e.pointerId);
    const onMove=(ev:globalThis.PointerEvent)=>{
      const next=Math.max(190,Math.min(420,Math.round(startW+(ev.clientX-startX))));
      setRailWidth(next);
    };
    const onUp=(ev:globalThis.PointerEvent)=>{
      setDraggingRail(false);
      el.releasePointerCapture?.(ev.pointerId);
      window.removeEventListener('pointermove',onMove);
      window.removeEventListener('pointerup',onUp);
      window.removeEventListener('pointercancel',onUp);
      const finalW=Math.max(190,Math.min(420,Math.round(startW+(ev.clientX-startX))));
      try{localStorage.setItem('hm.v10.railW',String(finalW));}catch{/* optional */}
    };
    window.addEventListener('pointermove',onMove);
    window.addEventListener('pointerup',onUp);
    window.addEventListener('pointercancel',onUp);
  };
  const [folded,setFolded]=useState(new Set<string>());
  const [collapsedParents,setCollapsedParents]=useState<Set<string>>(loadCollapsedParents);
  const [contextMenu,setContextMenu]=useState<{session:Session;x:number;y:number}|null>(null);
  const [dirDialogSession,setDirDialogSession]=useState<Session|null>(null);
  const contextMenuRef=useRef<HTMLDivElement>(null);
  const toggleParentFold=(id:string)=>{
    setCollapsedParents((prev)=>{
      const next=new Set(prev);
      if(!next.delete(id))next.add(id);
      saveCollapsedParents(next);
      return next;
    });
  };
  useEffect(()=>{
    if(!contextMenu)return;
    const onPointerDown=(e:PointerEvent)=>{
      const el=contextMenuRef.current;
      if(el&&e.composedPath().includes(el))return;
      setContextMenu(null);
    };
    const onKeyDown=(e:KeyboardEvent)=>{
      if(e.key==='Escape'){e.preventDefault();e.stopPropagation();setContextMenu(null);}
    };
    const onClose=()=>setContextMenu(null);
    window.addEventListener('pointerdown',onPointerDown,true);
    window.addEventListener('keydown',onKeyDown,true);
    window.addEventListener('resize',onClose);
    window.addEventListener('scroll',onClose,true);
    return()=>{
      window.removeEventListener('pointerdown',onPointerDown,true);
      window.removeEventListener('keydown',onKeyDown,true);
      window.removeEventListener('resize',onClose);
      window.removeEventListener('scroll',onClose,true);
    };
  },[contextMenu]);
  const openSessionContextMenu=(e:React.MouseEvent<HTMLElement>,s:Session)=>{
    e.preventDefault();
    e.stopPropagation();
    const x=Math.max(8,Math.min(e.clientX,window.innerWidth-228));
    const y=Math.max(8,Math.min(e.clientY,window.innerHeight-216));
    setContextMenu({session:s,x,y});
  };
  const [railQuery,setRailQuery]=useState('');
  const [sessionTags,setSessionTags]=useState(()=>loadSessionTags());
  useEffect(()=>{
    const sync=()=>setSessionTags(loadSessionTags());
    window.addEventListener('hm-v10-tags-changed',sync);
    return()=>window.removeEventListener('hm-v10-tags-changed',sync);
  },[]);
  const [compact,setCompact]=useState(()=>window.innerWidth<=790);
  const [previous,setPrevious]=useState<string>();
  const lastSession=useRef<string|undefined>(undefined);
  const host=useRef<HTMLDivElement>(null);
  const scene=sceneFor(app);
  const change=()=>setPref(readV10Preferences());
  useEffect(()=>{
    const resize=()=>{setCompact(window.innerWidth<=790);if(window.innerWidth>790)setRail(false);};
    window.addEventListener('resize',resize);
    window.addEventListener(V10_PREFERENCES_CHANGE,change);
    return()=>{window.removeEventListener('resize',resize);window.removeEventListener(V10_PREFERENCES_CHANGE,change);};
  },[]);
  useEffect(()=>{
    const id=app.session?.id;
    if(id&&lastSession.current!==id){setPrevious(lastSession.current);lastSession.current=id;}
  },[app.session?.id]);
  useEffect(()=>{
    if(!shell.focusTurn)return;
    const id=shell.focusTurn;
    const tick=window.requestAnimationFrame(()=>{
      const target=host.current?.querySelector<HTMLElement>(`[data-turn-id="${CSS.escape(id)}"],#${CSS.escape('turn-'+id)}`);
      if(target){target.scrollIntoView({block:'start'});target.focus({preventScroll:true});shell.clearFocusedTurn();}
    });
    return()=>window.cancelAnimationFrame(tick);
  },[shell.focusTurn,app.events]);
  const toggleRailRef=useRef<()=>void>(() => {});
  const openNewRef=useRef<(id?:string)=>void>(() => {});
  useEffect(()=>{
    const isEditable=(target:EventTarget|null)=>{
      if(!(target instanceof HTMLElement))return false;
      const tag=target.tagName;
      return tag==='INPUT'||tag==='TEXTAREA'||tag==='SELECT'||target.isContentEditable;
    };
    const listener=(event:KeyboardEvent)=>{
      if(event.defaultPrevented||event.isComposing||event.keyCode===229)return;
      const hasDialog=Boolean(appRef.current.dialog||host.current?.querySelector('dialog[open]'));
      const key=event.key.toLowerCase();
      if((event.ctrlKey||event.metaKey)&&!event.altKey&&!event.shiftKey&&key==='k'){
        if(hasDialog)return;
        event.preventDefault();appRef.current.openDialog('palette');
      }else if((event.ctrlKey||event.metaKey)&&!event.altKey&&!event.shiftKey&&key==='b'){
        if(hasDialog||isEditable(event.target))return;
        event.preventDefault();toggleRailRef.current();
      }else if((event.ctrlKey||event.metaKey)&&!event.altKey&&!event.shiftKey&&event.key==='.'){
        if(hasDialog)return;
        event.preventDefault();window.dispatchEvent(new CustomEvent('hm-v10-toggle-inspector'));
      }else if((event.ctrlKey||event.metaKey)&&!event.altKey&&!event.shiftKey&&event.key==='/'){
        if(hasDialog)return;
        event.preventDefault();window.dispatchEvent(new CustomEvent('hm-v10-open-templates'));
      }else if(event.altKey&&!event.ctrlKey&&!event.metaKey&&!event.shiftKey&&key==='n'){
        if(hasDialog||isEditable(event.target))return;
        event.preventDefault();openNewRef.current();
      }else if(event.key==='Escape'&&rail&&!appRef.current.dialog){
        setRail(false);
        host.current?.querySelector<HTMLElement>('[data-act="shell-sidebar"]')?.focus();
      }
    };
    window.addEventListener('keydown',listener);
    return()=>window.removeEventListener('keydown',listener);
  },[rail]);
  const toggleRail=()=>compact?setRail((x)=>!x):setRailHidden((x)=>!x);
  toggleRailRef.current=toggleRail;
  const visibleRail=compact?rail:!railHidden;
  const go=(page:PageId,id?:string,tab?:string)=>{app.go(page,id,tab);setRail(false);};
  const open=(s:Session)=>{app.chooseWorkspace(s.workspaceId);app.openSession(s.id);setRail(false);};
  const openNew=(id?:string)=>{
    if(!app.workspaces.length){app.openDialog('workspace-add');return;}
    if(id)app.chooseWorkspace(id);app.openDialog('new',{workspaceId:id??app.workspace?.id});setRail(false);
  };
  openNewRef.current=openNew;
  useEffect(()=>{if(app.dialog)setRail(false);},[app.dialog]);
  const pending=countPending(app.sessions);
  const inboxReady=usePluginInboxReadyCount(app.connected);
  const connectionLabel=app.connected?'本地在线':shell.loadError?'本地离线':'连接中';
  const nav=(entry:(typeof NAV)[number])=>{
    const [page,label,icon]=entry;
    const current=page==='connect'
      ? app.route.page==='connect'&&app.route.tab!=='plugins'
      : app.route.page===page;
    return <button key={page} type="button" className={'navitem'+(current?' current':'')} aria-current={current?'page':undefined}
      data-act="nav" data-id={page} onClick={()=>go(page)}><Icon name={icon} size={15}/>{label}
      {page==='approval'&&pending>0&&<span className="navnum" aria-label={`${pending} 条待审批`}>{pending}</span>}</button>;
  };
  const shortcutNav=(key:string,label:string,icon:string,active:boolean,onClick:()=>void,badge=0)=>(
    <button key={key} type="button" className={'navitem'+(active?' current':'')} aria-current={active?'page':undefined}
      data-act="nav" data-id={key} onClick={onClick}><Icon name={icon} size={15}/>{label}
      {badge>0&&<span className="navnum" aria-label={`${badge} 个待更新插件包`}>{badge}</span>}</button>
  );
  const onBack=()=>{
    if(app.route.page!=='work'&&app.session){app.openSession(app.session.id);return;}
    if(previous)app.openSession(previous);
  };
  return <div ref={host} className="v10-root" data-hm-renderer="blue-v10-html-native" data-v10-ui-sha="75dc956c3a65fc329114888fc162af68085b46c1a5f12e0f96e638b3b12c1750"
    data-theme={app.tone} data-motion={app.reducedMotion||!pref.motion?'off':'on'} data-density={pref.compact?'compact':'normal'}>
    <style>{approvedCss}</style><style>{deskCss}</style><style>{studioCss}</style><style>{readingCss}</style><style>{tideCss}</style><style>{constellationCss}</style>
    <a className="skip" href="#main" onClick={(e)=>{e.preventDefault();host.current?.querySelector<HTMLElement>('#main')?.focus();}}>跳到主内容</a>
    <div id="app">
      {app.route.page==='work'&&app.session&&!chatPage&&<SessionBarHandle key={app.session.id} attention={!!pending||!app.connected}/>}
      <header id="global-tools" className="appbar" data-v10-surface="header">
        <div className="app-left">
          <button type="button" className="iconbtn shell-sidebar" data-act="shell-sidebar" title={visibleRail?'收起项目栏':'打开项目栏'}
            aria-label={visibleRail?'收起项目栏':'打开项目栏'} aria-controls="workspace-rail" aria-expanded={visibleRail} onClick={toggleRail}><Icon name="rail" size={15}/></button>
          <button type="button" className="iconbtn" data-act="previous" aria-label="返回上一会话"
            disabled={!previous&&(!app.session||app.route.page==='work')} onClick={onBack}><Icon name="back"/></button>
          <button type="button" className="brand" data-act="nav" data-id="home" aria-label="HarnessMate 项目总览" title={'项目总览 · '+scene.label} onClick={()=>go('home')}>
            <span className="brandmark" title={scene.label}><SailMark state={scene.state}/></span><strong>HarnessMate</strong></button>
        </div>
        <button type="button" className="desk-find" aria-label="打开快速查找" onClick={()=>app.openDialog('palette')}>
          <Icon name="search" size={15}/>搜索项目、会话或命令 <kbd>Ctrl K</kbd>
        </button>
        <div className="apptools">
          {bridge&&<PageShortcuts app={app} bridge={bridge} pages={pages.pages} placement="appbar"/>}
          {bridge&&<ExtensionTray app={app} bridge={bridge} items={pages.status} status/>}
          <div id="work-activity">{pending>0&&<button className="text-btn" type="button" onClick={()=>go('approval')} title="审批中心">
            <Icon name="shield" size={12}/>{pending} 项待处理</button>}</div>
          
          <button type="button" className={'btn linkstate'+(shell.loadError&&!app.connected?' offline':'')} data-act="connection"
            aria-label={`连接状态：${connectionLabel}`} onClick={()=>app.openDialog('connection')}>
            <i className="dot"/>{connectionLabel}</button>
          <button type="button" className="iconbtn" data-act="theme" aria-label={app.tone==='dark'?'切换浅色':'切换深色'}
            onClick={()=>app.setTone(app.tone==='dark'?'light':'dark')}><Icon name={app.tone==='dark'?'sun':'moon'}/></button>
        </div>
      </header>
      <div className={`layout${railHidden?' rail-hidden':''}${rail?' drawer-open':''}`} style={{'--rail-w':`${railWidth}px`} as CSSProperties}>
        <aside id="workspace-rail" className={`rail${rail?' open':''}${railHidden?' is-hidden':''}`} aria-label="项目与会话">
          <div className="rail-inner">
            
            <nav className="rail-actions" aria-label="主导航">
              <button type="button" className="navitem add-button" data-act="new" onClick={()=>openNew()}><Icon name="plus"/>新建会话</button>
              <button type="button" className="navitem" data-act="palette" onClick={()=>app.openDialog('palette')}><Icon name="search" size={14}/>快速查找 <kbd className="command-key">Ctrl K</kbd></button>
              {NAV.slice(0,4).map(nav)}
            </nav>
            <div className="rail-section"><h2>项目</h2><div className="flex">
              <button type="button" className="iconbtn" data-act="workspace-add" aria-label="添加项目" onClick={()=>app.openDialog('workspace-add')}><Icon name="plus"/></button>
              <button type="button" className="iconbtn close-rail" aria-label="关闭项目抽屉" onClick={()=>setRail(false)}><Icon name="close"/></button>
            </div></div>
            {app.sessions.length>0&&<div className="hm-rail-filter">
              <Icon name="search" size={12}/>
              <input type="search" aria-label="筛选侧栏会话" placeholder="筛选会话、引擎或标签…" value={railQuery} onChange={(e)=>setRailQuery(e.target.value)}/>
              {railQuery&&<button type="button" className="iconbtn" aria-label="清空侧栏筛选" onClick={()=>setRailQuery('')}><Icon name="close" size={11}/></button>}
            </div>}
            <div className="rail-list">
              {(()=>{
                const q=railQuery.trim().toLowerCase();
                let renderedGroups=0;
                const nodes=app.workspaces.map((w:Workspace)=>{
                  const allWsSessions=activeSessions(app.sessions).filter((s)=>s.workspaceId===w.id).sort((a,b)=>Number(app.pinned.has(b.id))-Number(app.pinned.has(a.id))||b.updatedAt-a.updatedAt);
                  const sessions=q?allWsSessions.filter((s)=>{
                    const tags=sessionTags[s.id]??[];
                    const engName=app.harnesses.find((h)=>h.id===s.harnessId)?.displayName??s.harnessId;
                    return [s.title,engName,s.harnessId,w.name,...tags].join(' ').toLowerCase().includes(q);
                  }):allWsSessions;
                  if(q&&!sessions.length&&!w.name.toLowerCase().includes(q))return null;
                  renderedGroups++;
                  const show=q?true:!folded.has(w.id);
                  return <section key={w.id} className="project-group"><div className="group-head">
                    <button type="button" className={`group-toggle${show?' open':''}`} data-act="project-fold" data-id={w.id}
                      aria-label={`${show?'收起':'展开'} ${w.name}`} aria-controls={`project-${w.id}`} aria-expanded={show}
                      onClick={()=>setFolded((previous)=>{const next=new Set(previous);if(!next.delete(w.id))next.add(w.id);return next;})}>
                      <span className="caret"><Icon name="chevron" size={10}/></span><Icon name="folder" size={14}/><span>{w.name}</span>
                    </button>
                    <button type="button" className="iconbtn" data-act="new-from" data-id={w.id} aria-label={`在 ${w.name} 新建会话`}
                      onClick={()=>openNew(w.id)}><Icon name="plus" size={14}/></button>
                  </div>{show&&<div id={`project-${w.id}`} className="project-list">
                    {sessions.length?(()=>{
                      const treeNodes=buildSessionTree(sessions,{flatten:Boolean(q)});
                      const hasBranches=treeNodes.some((n)=>n.children.length>0);
                      const renderNode=(node:SessionTreeNode):ReactNode=>{
                        const s=node.session;
                        const on=app.route.page==='work'&&app.session?.id===s.id;
                        const hasDraft=shell.draftIds.has(s.id);
                        const tags=sessionTags[s.id]??[];
                        const state=s.pendingApprovalCount||s.status==='awaiting_approval'?'待审批':s.status==='running'?'运行中':hasDraft?'草稿':s.importMode==='mirror'?'镜像':'';
                        const hasKids=node.children.length>0;
                        const expanded=hasKids&&!collapsedParents.has(s.id);
                        const engName=app.harnesses.find((h)=>h.id===s.harnessId)?.displayName??s.harnessId;
                        const childLabel=node.depth>0?'子代理，':'';
                        const showToggleSlot=hasKids||(hasBranches&&node.depth===0);
                        return <div key={s.id} className={`session-tree-node${node.depth>0?' is-child':''}${hasKids?' has-children':''}`}>
                          <div className="session-tree-row" style={{'--tree-depth':Math.min(node.depth,4)} as CSSProperties}>
                            {showToggleSlot&&(hasKids?<button type="button" className={`tree-toggle${expanded?' open':''}`} data-act="tree-toggle" data-id={s.id}
                              aria-expanded={expanded} aria-label={`${expanded?'收起':'展开'} ${s.title} 的 ${node.totalDescendants} 个子代理会话`}
                              title={`${expanded?'收起':'展开'} ${node.totalDescendants} 个子代理会话`}
                              onClick={(e)=>{e.stopPropagation();toggleParentFold(s.id);}}>
                              <Icon name="chevron" size={9}/>
                            </button>:<span className="tree-toggle-slot" aria-hidden="true"/>)}
                            <button type="button" data-act="session" data-id={s.id} className={`session-item${on?' current':''}`}
                              aria-current={on?'true':undefined}
                              aria-label={[childLabel+s.title,state,hasDraft&&state!=='草稿'?'有草稿':'',tags.length?'标签 '+tags.join(' '):'',hasKids?`${node.totalDescendants} 个子代理`:''].filter(Boolean).join('，')}
                              onClick={()=>open(s)}
                              onContextMenu={(e)=>openSessionContextMenu(e,s)}
                              title={`${node.depth>0?'[子代理] ':''}${s.title} · ${engName}${tags.length?' · #'+tags.join(' #'):''}${hasKids?` · ${node.totalDescendants} 个子代理`:''}（右键打开菜单）`}>
                              <EngineLogo kind={s.harnessKind} id={s.harnessId} size={13}/>
                              <span className="sess-title">{s.title}{tags.length>0&&<span className="hm-rail-tag">#{tags[0]}</span>}</span>
                              <span className={`sess-state${hasDraft?' draft':''}`}>
                                {hasKids&&<span className={`sess-branch-count${node.hasApprovalDescendant?' is-waiting':node.hasRunningDescendant?' is-running':''}`} title={`包含 ${node.totalDescendants} 个子代理会话`}>{node.totalDescendants}</span>}
                                {app.pinned.has(s.id)&&<Icon name="pin" size={11}/>} <span data-status={s.status}>{state}</span>
                              </span>
                            </button>
                          </div>
                          {expanded&&<div className="session-tree-children" role="group" aria-label={`${s.title} 的子代理会话`}>
                            {node.children.map(renderNode)}
                          </div>}
                          {on&&s.harnessKind==='agy'&&railAgyData?.sessionId===s.id&&(railAgyData.subagents.length>0||railAgyData.swarm)&&<div className="rail-agy-subagents" role="group" aria-label="AGY 原生子代理与蜂群成员">
                            {railAgyData.swarm&&<button type="button" className="rail-agy-item is-swarm" onClick={()=>{
                              const agySlot=pages.inspectorTabs.find((it)=>it.key==='agy-native-runtime');
                              setRequestedInspect({tab:agySlot?`slot:${agySlot.registrationKey}`:'agy-subagents',agySurface:'swarm',seq:Date.now()});
                              setRail(false);
                            }}><Icon name="nodes" size={11}/><span className="fit">Swarm 蜂群 · {railAgyData.swarm.title}</span><small>{Math.max(0,railAgyData.swarm.members.length-1)}</small></button>}
                            {railAgyData.subagents.map((sub)=><button key={sub.id} type="button" className="rail-agy-item" title={`点击在侧边栏查看 ${sub.role||sub.swarmRosterName||sub.id} 的对话`} onClick={()=>{
                              setRequestedInspect({tab:'agy-subagents',agySubagentId:sub.conversationId||sub.id,seq:Date.now()});
                              setRail(false);
                            }}><Icon name="spark" size={11}/><span className="fit">{sub.swarmRosterName?'@'+sub.swarmRosterName:(sub.role||sub.id.slice(0,10))}</span><small>{sub.isSwarmMember?'蜂群':sub.status.replace(/^SUBAGENT_STATE_/,'').toLowerCase()}</small></button>)}
                          </div>}
                          {on&&s.harnessKind==='codex'&&railCodexData?.sessionId===s.id&&railCodexData.subagents.length>0&&<div className="rail-codex-subagents" role="group" aria-label="Codex 原生子代理">
                            {railCodexData.subagents.map((sub)=><button key={sub.threadId||sub.id} type="button" className="rail-agy-item" title={`点击在侧边栏查看 Codex 子代理 ${sub.role} 的对话`} onClick={()=>{
                              setRequestedInspect({tab:'codex-subagents',codexThreadId:sub.threadId||sub.id,seq:Date.now()});
                              setRail(false);
                            }}><Icon name="nodes" size={11}/><span className="fit">{sub.role}</span><small>{sub.status==='running'?'运行中':sub.status==='failed'?'失败':'完成'}</small></button>)}
                          </div>}
                        </div>;
                      };
                      return treeNodes.map(renderNode);
                    })():<p className="no-data">{q?'无匹配会话':'暂无会话'}</p>}
                  </div>}</section>;
                });
                return <>{nodes}{q&&renderedGroups===0&&<p className="no-data">未找到匹配「{railQuery}」的会话</p>}</>;
              })()}
              {!app.workspaces.length&&<p className="no-data">暂无项目</p>}
            </div>
            {bridge&&<PageShortcuts app={app} bridge={bridge} pages={pages.pages} placement="sidebar"/>}
            {bridge&&<ExtensionTray app={app} bridge={bridge} items={pages.tools} sidebar/>}
            <nav className="rail-utility" aria-label="辅助视图">
              {NAV.slice(4,7).map(nav)}
              {shortcutNav('usage','账号与用量','wave',app.route.page==='tool-detail'&&app.route.id==='usage',()=>go('tool-detail','usage'))}
              {nav(NAV[7])}
              {shortcutNav('plugins','插件管理','plugin',app.route.page==='connect'&&app.route.tab==='plugins',()=>go('connect',undefined,'plugins'),inboxReady)}
              {nav(NAV[10])}
            </nav>
            <footer className="rail-foot">
              {nav(NAV[8])}
              <button type="button" className="iconbtn" data-act="nav" data-id="settings" aria-label="偏好与运行时" onClick={()=>go('settings')}><Icon name="settings" size={15}/></button>
              <button type="button" className="iconbtn" data-act="about" aria-label="工作台说明" onClick={()=>app.openDialog('about')}><Icon name="alert" size={15}/></button>
            </footer>
          </div>
          <div
            role="separator"
            aria-orientation="vertical"
            aria-label="调整左侧项目栏宽度"
            title="拖拽调整宽度（双击还原）"
            className={`rail-resizer${draggingRail?' is-dragging':''}`}
            onPointerDown={startRailResize}
            onDoubleClick={()=>{setRailWidth(236);try{localStorage.removeItem('hm.v10.railW');}catch{/* optional */}}}
          />
        </aside>
        {rail&&<button type="button" className="scrim" data-act="close-side" aria-label="关闭侧栏浮层" tabIndex={-1} onClick={()=>setRail(false)}/>}
        <Suspense fallback={<main id="main" className="main-scroll" aria-busy="true"><p className="notice">正在加载视图…</p></main>}>
          {app.route.page==='work'&&bridge&&chatPage?
            <main id="main" className="main plugin-pages" tabIndex={-1}>
              <header className="flex"><h2>{chatPage.title}</h2><button type="button" className="text-btn" onClick={()=>void app.openManagement?.('instances')}>实例与绑定</button></header>
              <MountedPage key={chatPage.registrationKey} app={app} bridge={bridge} page={chatPage} context={chatContext}/>
            </main>:
            app.route.page==='work'?<Room app={{...app,composerActions:bridge&&<>
              <PageShortcuts app={app} bridge={bridge} pages={pages.pages} placement="composer"/>
              <ExtensionTray key={app.session?.id} app={app} bridge={bridge} items={pages.actions}/>
            </>}} bridge={bridge} inspectorSlots={pages.inspectorTabs} chatBlockSlots={pages.chatBlocks} focusTurn={shell.focusTurn} onFocused={shell.clearFocusedTurn} requestedInspect={requestedInspect} onInspectHandled={()=>setRequestedInspect(undefined)}/>:
            app.route.page==='plugin-pages'?<WorkspacePages app={app} bridge={bridge} {...pages}/>:WORK.has(app.route.page)?<WorkPage app={app}/>:
            TOOLS.has(app.route.page)?<ToolsPages app={app} bridge={bridge}/>:
            PARALLEL.has(app.route.page)?<ParallelPages app={app}/>:
            <Dashboard app={app} draftIds={shell.draftIds} open={open} onNew={openNew}/>}
        </Suspense>
        {shell.syncError&&<aside className="v10-sync-alert" role="status"><Icon name="alert" size={14}/>
          <span>{shell.syncError}</span><button type="button" className="text-btn" onClick={()=>void shell.retryConnection()}>重试同步</button></aside>}
      </div>
    </div>
    <ShellDialogs app={app} onRetry={()=>void shell.retryConnection()} issue={shell.loadError}/>
    {app.dialog&&COMPOSER_DIALOGS.has(app.dialog.kind)&&<Suspense fallback={null}><ComposerDialogs app={app}/></Suspense>}
    {contextMenu&&(()=>{
      const target=contextMenu.session;
      const busy=target.status==='running'||target.status==='awaiting_approval';
      const isArchived=target.status==='archived';
      const isMirror=target.importMode==='mirror';
      const isChild=Boolean(target.parentSessionId&&!target.forkMode);
      return <div ref={contextMenuRef} className="hm-ctx-menu" role="menu" aria-label={`${target.title} 的操作菜单`}
        style={{left:`${contextMenu.x}px`,top:`${contextMenu.y}px`}}>
        <div className="hm-ctx-head"><strong>{target.title}</strong>{isChild&&<span className="hm-ctx-tag">子代理</span>}</div>
        <button type="button" role="menuitem" className="hm-ctx-item" disabled={isMirror||isArchived}
          title={isMirror?'镜像会话不支持修改工作目录':isArchived?'请先恢复归档会话':undefined}
          onClick={()=>{setContextMenu(null);setDirDialogSession(target);}}>
          <Icon name="folder" size={13}/><span>添加可执行目录…</span>
        </button>
        <button type="button" role="menuitem" className="hm-ctx-item" disabled={busy||!app.connected}
          title={busy?'运行中或待审批的会话请先停止':undefined}
          onClick={()=>{setContextMenu(null);void app.archiveSession?.(target.id,!isArchived);}}>
          <Icon name="history" size={13}/><span>{isArchived?'恢复到项目栏':'归档会话'}</span>
        </button>
        <button type="button" role="menuitem" className="hm-ctx-item"
          onClick={()=>{setContextMenu(null);go('archive-detail',target.id);}}>
          <Icon name="paper" size={13}/><span>查看会话档案</span>
        </button>
        <div className="hm-ctx-sep" role="separator"/>
        <button type="button" role="menuitem" className="hm-ctx-item is-danger" disabled={busy||!app.connected}
          title={busy?'请先停止正在运行或等待审批的会话':undefined}
          onClick={()=>{setContextMenu(null);void app.deleteSession?.(target.id);}}>
          <Icon name="close" size={13}/><span>彻底删除会话</span>
        </button>
      </div>;
    })()}
    {dirDialogSession&&<ManagedDialog kind="session-dirs" title="附加可执行工作目录" description={`会话：${dirDialogSession.title}`}
      onClose={()=>setDirDialogSession(null)}>
      <EditDirectoriesPanel app={app} id={dirDialogSession.id} cwd={dirDialogSession.cwd} autoLoad/>
      <div className="modal-actions"><button type="button" className="btn primary" data-initial onClick={()=>setDirDialogSession(null)}>完成</button></div>
    </ManagedDialog>}
    {shell.confirmation&&<ManagedDialog kind="confirm" title={shell.confirmation.title} description={shell.confirmation.description}
      onClose={()=>shell.resolveConfirm(false)}>
      <div className="modal-actions"><button type="button" className="btn subtle" data-initial onClick={()=>shell.resolveConfirm(false)}>取消</button>
      <button type="button" className="btn primary" onClick={()=>shell.resolveConfirm(true)}>确认</button></div>
    </ManagedDialog>}
    <div id="toast" role="status" aria-live="polite" className={shell.feedback?'show':''}>{shell.feedback?.message}</div>
  </div>;
}

function ManagedDialog({kind,title,description,children,onClose}:{kind:string;title:string;description?:string;children:ReactNode;onClose:()=>void}) {
  const ref=useRef<HTMLDialogElement>(null);
  const closeRef=useRef(onClose);closeRef.current=onClose;
  useEffect(()=>{
    const dialog=ref.current;if(!dialog)return;
    const root=dialog.getRootNode();
    const trigger=root instanceof ShadowRoot?root.activeElement:document.activeElement;
    dialog.showModal();
    dialog.querySelector<HTMLElement>('[data-initial]')?.focus();
    return()=>{
      if(dialog.open)dialog.close();
      if(trigger instanceof HTMLElement&&trigger.isConnected)trigger.focus({preventScroll:true});
    };
  },[]);
  return <dialog ref={ref} aria-label={title} data-v10-dialog={kind} className="m-menu"
    onCancel={(event)=>{event.preventDefault();closeRef.current();}}
    onKeyDown={(event)=>{if(event.key==='Escape'&&!event.nativeEvent.isComposing){event.stopPropagation();event.preventDefault();closeRef.current();}}}
    onClick={(event)=>{
      if(event.target!==event.currentTarget)return;const bounds=event.currentTarget.getBoundingClientRect();
      if(event.clientX<bounds.left||event.clientX>bounds.right||event.clientY<bounds.top||event.clientY>bounds.bottom)closeRef.current();
    }}><div className="modal-head"><div><h2>{title}</h2>{description&&<p>{description}</p>}</div>
      <button type="button" className="iconbtn" aria-label="关闭弹窗" onClick={()=>closeRef.current()}><Icon name="close"/></button>
    </div><div className="modal-body">{children}</div></dialog>;
}

function ShellDialogs({app,onRetry,issue}:{app:DeskApp;onRetry:()=>void;issue:string}) {
  const kind=app.dialog?.kind;
  const [value,setValue]=useState('');
  const [name,setName]=useState('');
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState('');
  const [files,setFiles]=useState<WorkspaceFileEntry[]>([]);
  const [filesLoading,setFilesLoading]=useState(false);
  useEffect(()=>{setValue('');setName('');setError('');},[kind]);
  useEffect(()=>{
    if(kind!=='attach'||!app.session)return;
    const abort=new AbortController();
    setFilesLoading(true);
    void app.api.get<{files:WorkspaceFileEntry[]}>(`/api/v1/sessions/${encodeURIComponent(app.session.id)}/files?q=${encodeURIComponent(value)}`,abort.signal)
      .then((r)=>{if(!abort.signal.aborted){setFiles(r.files);setError('');}})
      .catch((e:unknown)=>{if(!abort.signal.aborted){setFiles([]);setError(e instanceof Error?e.message:String(e));}})
      .finally(()=>{if(!abort.signal.aborted)setFilesLoading(false);});
    return()=>abort.abort();
  },[app.api,kind,app.session?.id,value]);
  if(!kind)return null;
  if(kind==='workspace-add'){
    const pick=async()=>{
      const picker=(window as unknown as {harnessMateBridge?:{pickDirectory?:()=>Promise<string|null>}}).harnessMateBridge?.pickDirectory;
      if(!picker)return;const path=await picker();if(path)setValue(path);
    };
    const submit=async(e:FormEvent)=>{
      e.preventDefault();
      if(!value.trim()||busy)return;
      setBusy(true);setError('');
      try{
        const {workspace}=await app.api.request<{workspace:Workspace}>('/api/v1/workspaces',{method:'POST',
          body:{rootPath:value.trim(),...(name.trim()&&{name:name.trim()})}});
        app.chooseWorkspace(workspace.id);await app.refresh();app.go('home');
      }catch(e){setError(e instanceof Error?e.message:String(e));}
      finally{setBusy(false);}
    };
    return <ManagedDialog kind={kind} title="添加项目" onClose={app.closeDialog} description="选择一个本地工作区文件夹。">
      <form className="modal-form" data-form="workspace" onSubmit={(e)=>void submit(e)}>
        <label className="field">项目名称<input aria-label="项目名称" value={name} onChange={(e)=>setName(e.target.value)}/></label>
        <label className="field">项目目录<input data-initial aria-label="项目目录" value={value} onChange={(e)=>setValue(e.target.value)} required/></label>
      {(window as unknown as {harnessMateBridge?:{pickDirectory?:unknown}}).harnessMateBridge?.pickDirectory
        ?<button type="button" className="btn" onClick={()=>void pick()}>选择文件夹</button>:null}
      {error&&<p className="notice" role="alert">{error}</p>}<div className="modal-actions">
        <button type="button" className="btn subtle" onClick={app.closeDialog}>取消</button><button type="submit" className="btn primary" disabled={busy||!value.trim()}>添加项目</button>
      </div></form>
    </ManagedDialog>;
  }
  if(kind==='palette')return <ManagedDialog kind={kind} title="快速查找" onClose={app.closeDialog}>
    <QuickFind app={app} navigation={NAV}/>
  </ManagedDialog>;
  const buildId=typeof window==='undefined'?undefined:(window as unknown as {harnessMateBridge?:{buildId?:string}}).harnessMateBridge?.buildId;
  if(kind==='about'||kind==='connection')return <ManagedDialog kind={kind} title={kind==='about'?'工作台说明':'本地连接'}
    onClose={app.closeDialog} description={kind==='about'?'HarnessMate Desktop · 多引擎协同工作台':'浏览器与本地守护进程的实际状态。'}>
      {buildId&&<p className="notice">桌面构建 <code>{buildId}</code></p>}
      <p className="notice">{kind==='about'?'基于微内核与对等插件架构运行，统一管理多 CLI 引擎、会话审批、代码检查点与扩展工作页。'
        : app.connected?'本地守护进程已连接。':issue||'正在连接本地守护进程。草稿仍可编辑。'}</p>
      <div className="modal-actions">
        {kind==='connection'&&<button className="btn subtle" type="button" onClick={()=>{app.closeDialog();app.go('tool-detail','diagnostics');}}><Icon name="shield" size={13}/> 系统健康体检</button>}
        {kind==='connection'&&<button className="btn" type="button" onClick={onRetry}>重试连接</button>}
        <button type="button" className="btn primary" data-initial onClick={app.closeDialog}>关闭</button></div>
    </ManagedDialog>;
  if(kind==='attach'){
    const choose=(path:string)=>{void app.attachReference(path).then(()=>app.closeDialog()).catch(()=>{});};
    return <ManagedDialog kind={kind} title="添加上下文" description="选择本会话工作区内的文件，或附上本地图片。" onClose={app.closeDialog}>
      <div className="filters"><label className="search"><Icon name="search" size={14}/><input type="search" data-initial
        aria-label="搜索工作区文件" value={value} onChange={(e)=>setValue(e.target.value)}/></label>
      <label className="btn">上传图片<input className="v10-visually-hidden" type="file" accept="image/*" multiple onChange={(e)=>{
        void app.attachFiles(Array.from(e.target.files??[])).then(()=>app.closeDialog());
      }}/></label></div>
      {error&&<p role="alert">{error}</p>}
      {filesLoading&&<p role="status">正在读取工作区…</p>}
      <div className="stack">{files.slice(0,40).map((f)=>{
        const file=f as unknown as {relativePath?:string;path?:string;kind?:string;isDirectory?:boolean};
        const path=file.relativePath??file.path;if(!path||file.isDirectory||file.kind==='dir'||file.kind==='directory')return null;
        return <button type="button" className="code-link" key={path} onClick={()=>choose(path)}><Icon name="paper" size={13}/>{path}</button>;
      })}</div>
    </ManagedDialog>;
  }
  return null;
}

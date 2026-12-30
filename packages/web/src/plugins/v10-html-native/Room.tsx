import { useEffect,useLayoutEffect,useMemo,useRef,useState,type ReactNode } from 'react';
import type { HarnessCommandInfo, SessionTaskState, TurnBlockRecord, WorkspaceFileEntry } from '@harnessmate/protocol';
import { steeringTarget } from '@harnessmate/protocol';
import { Icon, Artwork } from './blue-ui';
import { commandOptions, withPluginCommands, type CommandCatalog } from './commands';
import { FinishStamp,canSettle,groupSummary } from './WorkSignal';
import { RecordIndex, StepReader, stepLabel } from './Activity';
import { cleanOutput } from './TerminalPanel';
import { Answer, CopyButton } from './Answer';
import { EngineLogo } from './brand-icons';
import { FileLinkContext } from './file-links';
import {
  V10HiddenCohortsFooter,
  V10RichTurnBlockItem,
  cohortVisibilityKey,
  getCohortBlockId,
  isRichTurnBlock,
  loadHiddenCohorts,
  saveHiddenCohorts,
} from './ChatBlocks';
import { V10_IN_APP_ATTENTION_EVENT, type FormattedAttentionNotice } from './attention-notifier';
import { ComposerControls, ContextControl, PermissionPicker } from './Controls';
import { TurnOptionsControl } from './TurnOptionsControl';
import { resolveTurnOptionsForSend } from './turn-options';
import { ComposerSceneOverlay } from './ComposerSceneOverlay';
import type { TrustedModulePageBridge } from '../../slots/TrustedPluginModuleHost';
import type { PublicSlotItemSummary } from '../../slots/surface-mounter';
import type { DeskApp } from './desk-types';
import { buildTimeline,extractLiveActivity,interleaveTimelineWithRichBlocks,type Run,type Message,type Step } from './RoomProjection';
import { cursorActivity } from './cursor-activity';
import { RoomInspector,attachPath,codexDesktopRouteUrl,humanError,sessionUrl,useInspection,usePeerLedger,type InspectTab,type InspectView } from './RoomInspector';
import { FileView, fileViewUrl, type SessionFileViewResponse } from './FileView';
import { COMPOSER_SCENE_OPTIONS, readV10Preferences, saveV10Preferences, V10_PREFERENCES_CHANGE } from './tools-preferences';
import { formatCliModelFallbackLabel, getCliEngineVisual } from './engine-profiles';
import { EngineModeBar, MainEngineWorkbench, resolveEngineWorkbenchSpec, type StageMode } from './EngineWorkbench';
import { PromptLibrary } from './PromptLibrary';
import { PRESET_SESSION_TAGS, loadPromptHistory, loadSessionTags, recordPromptHistory, toggleSessionTag } from './session-tags';
import roomCss from './room.css?inline';

const clk=(t:number)=>new Date(t).toLocaleTimeString('zh-CN',{hour:'2-digit',minute:'2-digit'});
const formatDuration=(sec:number)=>{
 const s=Math.max(0,Math.floor(sec));
 const h=Math.floor(s/3600), m=Math.floor((s%3600)/60), r=s%60;
 return h>0?`${h}:${String(m).padStart(2,'0')}:${String(r).padStart(2,'0')}`:`${m}:${String(r).padStart(2,'0')}`;
};
const runStatus={ready:'工作已完成',running:'正在执行',waiting:'等待审批',failed:'执行失败',cancelled:'已停止'};
const stepStatus={ok:'已完成',running:'执行中',wait:'需要你决定',blocking:'未完成'};
const draftsFor=(app:DeskApp,text:string)=>app.appendDraft(text);
function Action({label,icon,act,run,klass='',pressed,expanded,disabled,children}:{label:string;icon?:string;act:string;run:()=>void;klass?:string;pressed?:boolean;expanded?:boolean;disabled?:boolean;children?:ReactNode}) {
 return <button type="button" className={klass||'iconbtn'} title={label} aria-label={label} aria-pressed={pressed} aria-expanded={expanded} disabled={disabled} data-act={act} onClick={run}>{icon&&<Icon name={icon} size={14}/>} {children}</button>;
}
function formatEventText(raw: string): string {
 const trimmed = raw.trim();
 if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
  try {
   const parsed = JSON.parse(trimmed) as { error?: string | { message?: unknown; code?: unknown; type?: unknown }; message?: unknown; code?: unknown; status?: unknown };
   const msg = typeof parsed.error === 'string'
    ? parsed.error
    : typeof parsed.error?.message === 'string'
     ? parsed.error.message
     : typeof parsed.message === 'string'
      ? parsed.message
      : '';
   if (msg) {
    const code = typeof parsed.error === 'object' && typeof parsed.error?.code === 'string'
     ? parsed.error.code
     : typeof parsed.code === 'string'
      ? parsed.code
      : typeof parsed.status === 'number'
       ? `HTTP ${parsed.status}`
       : '';
    return code ? `${msg} (${code})` : msg;
   }
  } catch {
   // Fall back to raw text when not valid JSON
  }
 }
 return raw;
}
function Turn({turn,engine,engineKind,engineId,resolveEngine,onReview,onTasks}:{turn:Message;engine:string;engineKind?:string;engineId?:string;resolveEngine:(id:string)=>string;onReview:()=>void;onTasks:()=>void}) {
 const [collapsed,fold]=useState(false);
 if(turn.kind==='event'){
  const handoffMatch=/^接力 · ([^\s→]+) → ([^\s]+)$/.exec(turn.text.trim());
  const displayEvent=handoffMatch?`接力 · ${resolveEngine(handoffMatch[1]!)} → ${resolveEngine(handoffMatch[2]!)}`:formatEventText(turn.text);
  return <div className="eventline"><Icon name="switch" size={14}/><span>{displayEvent}</span></div>;
 }
 const user=turn.kind==='user';
 return <article className={'turn-row'+(user?' turn-user':'')} data-interim={!!turn.interim} data-streaming={!!turn.streaming} data-reply={turn.key} data-turn-id={turn.id} tabIndex={-1}>
  {user?<span className="turn-avatar user">你</span>:<EngineLogo kind={engineKind} id={engineId} size={16}/>}
  <div className="turn-block">
   <header className="turn-byline">{!turn.interim&&<strong>{user?'你':engine}</strong>}{turn.interim&&<button type="button" title={engine} className="interim-label" aria-expanded={!collapsed} onClick={()=>fold(!collapsed)}>进度更新 <Icon name={collapsed?'chevron':'down'} size={12}/></button>}{turn.streaming&&<span className="typing-light">输出中</span>}<time className="meta" dateTime={new Date(turn.at).toISOString()}>{clk(turn.at)}</time></header>
   {user?<p className="turn-text prompt-card">{turn.text}</p> :collapsed?<p className="interim-excerpt">{turn.text.slice(0,100)}</p>:<Answer text={turn.text}/>}
   {Boolean(turn.files?.length)&&<div className="turn-files">{turn.files?.map((name,i)=><span className="code-link" key={i}><Icon name="paper" size={12}/>{name}</span>)}</div>}
   {!user&&!turn.interim&&!turn.streaming&&<div className="answer-actions">
    <CopyButton text={turn.text} label="复制回复"/>
    <button type="button" className="answer-link" data-act="jump-inspect" data-id="git" onClick={onReview}><Icon name="git" size={13}/>审查改动</button>
    <button type="button" className="answer-link" data-act="jump-inspect" data-id="tasks" onClick={onTasks}><Icon name="paper" size={13}/>看任务账本</button>
   </div>}
  </div>
 </article>;
}
const openerKey=(s:string)=>'v10-room-marks:'+s;
const MAX_TURN_ITEMS_CACHE=20;
const turnItemsCache=new Map<string,{lastSeq:number;items:TurnBlockRecord[]}>();
function cacheTurnItems(sessionId:string,lastSeq:number,items:TurnBlockRecord[]){
 turnItemsCache.delete(sessionId);
 turnItemsCache.set(sessionId,{lastSeq,items});
 while(turnItemsCache.size>MAX_TURN_ITEMS_CACHE){
  const oldest=turnItemsCache.keys().next().value;
  if(oldest===undefined)break;
  turnItemsCache.delete(oldest);
 }
}
export function Room(props:{app:DeskApp;bridge?:TrustedModulePageBridge;inspectorSlots?:readonly PublicSlotItemSummary[];chatBlockSlots?:readonly PublicSlotItemSummary[];focusTurn?:string;onFocused?:()=>void;requestedInspect?:{tab:InspectTab;agySurface?:string;agySubagentId?:string;codexTab?:string;codexThreadId?:string;seq:number};onInspectHandled?:()=>void}) {return <ActiveRoom key={props.app.session?.id??'none'} {...props}/>;}
function ActiveRoom({app,bridge,inspectorSlots,chatBlockSlots,focusTurn,onFocused,requestedInspect,onInspectHandled}:{app:DeskApp;bridge?:TrustedModulePageBridge;inspectorSlots?:readonly PublicSlotItemSummary[];chatBlockSlots?:readonly PublicSlotItemSummary[];focusTurn?:string;onFocused?:()=>void;requestedInspect?:{tab:InspectTab;agySurface?:string;agySubagentId?:string;codexTab?:string;codexThreadId?:string;seq:number};onInspectHandled?:()=>void}) {
 const {session:s,workspace:w}=app, id=s?.id??'';
 const [prefs,setPrefs]=useState(readV10Preferences);
 useEffect(()=>{const load=()=>setPrefs(readV10Preferences());window.addEventListener(V10_PREFERENCES_CHANGE,load);return()=>window.removeEventListener(V10_PREFERENCES_CHANGE,load);},[]);
 const [view,setView]=useState<InspectView>(),[stageMode,setStageMode]=useState<StageMode>('chat'),[stageSubTab,setStageSubTab]=useState<string>('overview'),[ledgerRevision,setLedgerRevision]=useState(0),[focused,setFocused]=useState(false),[follow,setFollow]=useState(true),[nudge,setNudge]=useState(false);
 const [folded,setFolded]=useState<Record<string,boolean>>({}),[expanded,setExpanded]=useState<Record<string,boolean>>({});
 const [marked,setMarked]=useState<readonly string[]>(()=>{try{const v:unknown=JSON.parse(localStorage.getItem(openerKey(id))??'[]');return Array.isArray(v)?v.filter((x):x is string=>typeof x==='string'):[];}catch{return[];}});
 const [selected,setSelected]=useState<string>(),[busy,setBusy]=useState(false),[cancelBusy,setCancelBusy]=useState(false);
 const [menu,setMenu]=useState<'actions'|'rename'>(),[title,setTitle]=useState('');
 const [attach,setAttach]=useState(false),[attachQ,setAttachQ]=useState(''),[attachLocalPath,setAttachLocalPath]=useState(''),[slash,setSlash]=useState(false),[slashIndex,setSlashIndex]=useState(0),[savedTask,setSavedTask]=useState<string[]>([]);
 const [templatesOpen,setTemplatesOpen]=useState(false);
 const [sessionTags,setSessionTags]=useState(()=>loadSessionTags());
 const [customTag,setCustomTag]=useState('');
 const [attachPreview,setAttachPreview]=useState<string>(),[attachChosen,setAttachChosen]=useState<string[]>([]);
 const [undo,setUndo]=useState<{original:string;result:string}>();
 const [pendingFocus,setPendingFocus]=useState<string>();
 const [sendBurstKey,setSendBurstKey]=useState(0);
 const room=useRef<HTMLElement>(null),thread=useRef<HTMLElement>(null),compose=useRef<HTMLTextAreaElement>(null);
 const files=useRef<HTMLInputElement>(null), dialog=useRef<HTMLDialogElement>(null), attachButton=useRef<HTMLButtonElement>(null);
 const tplDialog=useRef<HTMLDialogElement>(null);
 const menuNode=useRef<HTMLDialogElement>(null), menuOpener=useRef<HTMLElement>(null);
 const historyIdx=useRef(-1), historyDraftBackup=useRef('');
 const lastInspectorTab=useRef<InspectView>({tab:'overview'});
 const opener=useRef<HTMLElement>(null), scrollWas=useRef<{h:number;top:number}|undefined>(undefined), initial=useRef(true);
 const forkSummary=app.events.find(e=>e.sessionId===id&&e.type==='session.forked'&&e.payload.seedKind==='user_summary'&&typeof e.payload.summary==='string')?.payload.summary;
 const [turnItems,setTurnItems]=useState<TurnBlockRecord[]>(()=>(id?turnItemsCache.get(id)?.items:undefined)??[]);
 const [turnItemsRev,setTurnItemsRev]=useState(0);
 const [hiddenCohorts,setHiddenCohorts]=useState<Set<string>>(()=>loadHiddenCohorts());
 const [cohortBanner,setCohortBanner]=useState<FormattedAttentionNotice|null>(null);
 useEffect(()=>{
  if(!id||typeof window==='undefined')return;
  const onBanner=(ev:Event)=>{
   const detail=(ev as CustomEvent<{notice?:FormattedAttentionNotice}>).detail;
   const notice=detail?.notice;
   if(!notice||notice.sessionId!==id)return;
   if(notice.eventKind==='cohort_finished'||notice.eventKind==='wakeup_skipped'){
    setCohortBanner(notice);
    setTurnItemsRev((r)=>r+1);
   }
  };
  window.addEventListener(V10_IN_APP_ATTENTION_EVENT,onBanner);
  return()=>window.removeEventListener(V10_IN_APP_ATTENTION_EVENT,onBanner);
 },[id]);
 useEffect(()=>{
  if(!id||!app.connected)return;
  const cached=turnItemsCache.get(id);
  const currentSeq=s?.lastSeq??0;
  if(cached&&cached.lastSeq===currentSeq&&s?.status==='idle'&&turnItemsRev===0)return;
  const ctl=new AbortController();
  void app.api.get<{items?:TurnBlockRecord[]}>(sessionUrl(id)+'/items?limit=200',ctl.signal)
   .then(res=>{
    if(!ctl.signal.aborted&&Array.isArray(res?.items)){
     cacheTurnItems(id,currentSeq,res.items);
     setTurnItems(res.items);
    }
   })
   .catch(()=>{/* optional rich turn blocks */});
  return()=>ctl.abort();
 },[app.api,app.connected,id,s?.lastSeq,s?.status,turnItemsRev]);
 const rows=useMemo(()=>buildTimeline(app.events,id,s?.cwd),[app.events,id,s?.cwd]);
 const richTurnBlocks=useMemo(()=>{
  const allRich=turnItems.filter(item=>isRichTurnBlock(item,chatBlockSlots));
  let hiddenCount=0;
  const visible:TurnBlockRecord[]=[];
  for(const item of allRich){
   if(item.blockType==='ext:orchestrator.cohort'){
    const key=cohortVisibilityKey(item.sessionId||id,getCohortBlockId(item));
    if(hiddenCohorts.has(key)){hiddenCount+=1;continue;}
   }
   visible.push(item);
  }
  return {allRich,visible,hiddenCount};
 },[turnItems,chatBlockSlots,hiddenCohorts,id]);
 const timelineEntries=useMemo(
  ()=>interleaveTimelineWithRichBlocks(rows,richTurnBlocks.visible),
  [rows,richTurnBlocks.visible],
 );
 const hideCohortCard=(item:TurnBlockRecord)=>{
  const key=cohortVisibilityKey(item.sessionId||id,getCohortBlockId(item));
  setHiddenCohorts(prev=>{
   const next=new Set(prev);
   next.add(key);
   saveHiddenCohorts(next);
   return next;
  });
 };
 const restoreHiddenCohorts=()=>{
  const currentKeys=new Set(
   richTurnBlocks.allRich
    .filter(item=>item.blockType==='ext:orchestrator.cohort')
    .map(item=>cohortVisibilityKey(item.sessionId||id,getCohortBlockId(item))),
  );
  setHiddenCohorts(prev=>{
   const next=new Set(prev);
   for(const k of currentKeys)next.delete(k);
   saveHiddenCohorts(next);
   return next;
  });
 };
 const runs=useMemo(()=>rows.filter((x):x is Run&{kind:'run'}=>x.kind==='run'),[rows]);
 const liveActivity=useMemo(()=>extractLiveActivity(app.events,id),[app.events,id]);
 const [showLiveThought,setShowLiveThought]=useState(false); const [taskTrayOpen,setTaskTrayOpen]=useState(false); const [expandedLiveToolIds,setExpandedLiveToolIds]=useState<Record<string,boolean>>({});
 const [elapsedSec,setElapsedSec]=useState(0);
 const [stalledSec,setStalledSec]=useState(0);
 const [nowMs,setNowMs]=useState(()=>Date.now());
 const isSending=Boolean(app.pendingSend&&app.pendingSend.sessionId===id);
 const isSessionRunning=Boolean(s&&(s.status==='running'||s.status==='awaiting_approval'));
 const liveStartAt=isSending?app.pendingSend?.createdAt:(isSessionRunning?liveActivity.startedAt:undefined);
 const liveLastEventAt=isSending?app.pendingSend?.createdAt:(isSessionRunning?(liveActivity.lastEventAt??liveActivity.startedAt):undefined);
 useEffect(()=>{
   if(!liveStartAt){setElapsedSec(0);setStalledSec(0);return;}
   const update=()=>{
     const now=Date.now();
     setNowMs(now);
     setElapsedSec(Math.max(0,Math.floor((now-liveStartAt)/1000)));
     setStalledSec(liveLastEventAt?Math.max(0,Math.floor((now-liveLastEventAt)/1000)):0);
   };
   update();
   const timer=window.setInterval(update,1000);
   return()=>window.clearInterval(timer);
 },[liveStartAt,liveLastEventAt]);
 const initialReceipt=useRef(app.finish);
 const finish=app.finish!==initialReceipt.current&&app.connected&&s?.status==='idle'&&app.finish?.sessionId===id?app.finish:undefined;
 const [settled,setSettled]=useState<Set<string>>(()=>new Set());
 // Never fold history on load or move the reader while they inspect a step.
 useEffect(()=>{
   if(!finish||!follow)return;
   const eligible=runs.filter(r=>r.turnId===finish.turnId&&canSettle(r,expanded,marked));
   if(!eligible.length)return;
   const timer=window.setTimeout(()=>{
     const active=room.current?.getRootNode();
     const focus=active instanceof ShadowRoot?active.activeElement:document.activeElement;
     const ids=eligible.filter(r=>{
       const el=room.current?.querySelector<HTMLElement>('[data-run="'+CSS.escape(r.id)+'"]');
       return el&&!el.contains(focus)&&!el.matches(':hover');
     }).map(r=>r.id);
     if(ids.length)setSettled(old=>new Set([...old,...ids]));
   },2200);
   return ()=>window.clearTimeout(timer);
 },[finish,runs,follow,expanded,marked]);
 const last=runs.at(-1), latestSteps=last?.steps??[];
 const noted=runs.flatMap(x=>x.steps).filter(x=>marked.includes(x.id));
 const end=()=>{if(thread.current)thread.current.scrollTop=thread.current.scrollHeight;setNudge(false);};
 useLayoutEffect(()=>{
   const el=thread.current;
   if(!follow||!el||typeof ResizeObserver==='undefined')return;
   let rafId:number|null=null;
   const scrollSoon=()=>{
     if(rafId!==null)return;
     rafId=window.requestAnimationFrame(()=>{
       rafId=null;
       if(thread.current)thread.current.scrollTop=thread.current.scrollHeight;
     });
   };
   const observer=new ResizeObserver(scrollSoon);
   observer.observe(el);
   if(el.firstElementChild)observer.observe(el.firstElementChild);
   return()=>{observer.disconnect();if(rafId!==null)window.cancelAnimationFrame(rafId);};
 },[follow,id]);
 useLayoutEffect(()=>{if(scrollWas.current&&thread.current){thread.current.scrollTop=scrollWas.current.top+thread.current.scrollHeight-scrollWas.current.h;scrollWas.current=undefined;}
    else if(follow&&thread.current)end();else if(!initial.current)setNudge(true);
    initial.current=false;},[app.events,app.eventsLoading,turnItems.length,app.pendingSend,follow]);
 useEffect(()=>{if(attach&&!dialog.current?.open)dialog.current?.showModal();else if(!attach&&dialog.current?.open)dialog.current.close();},[attach]);
 useEffect(()=>{if(templatesOpen&&!tplDialog.current?.open)tplDialog.current?.showModal();else if(!templatesOpen&&tplDialog.current?.open)tplDialog.current.close();},[templatesOpen]);
 useEffect(()=>{
  const sync=()=>setSessionTags(loadSessionTags());
  window.addEventListener('hm-v10-tags-changed',sync);
  return()=>window.removeEventListener('hm-v10-tags-changed',sync);
 },[]);
 useEffect(()=>{
  const onToggleInspect=()=>{if(!s)return;setView((prev)=>prev?undefined:lastInspectorTab.current);};
  const onOpenTemplates=()=>{if(!s||s.importMode==='mirror'||s.status==='archived')return;setTemplatesOpen(true);};
  window.addEventListener('hm-v10-toggle-inspector',onToggleInspect);
  window.addEventListener('hm-v10-open-templates',onOpenTemplates);
  return()=>{
   window.removeEventListener('hm-v10-toggle-inspector',onToggleInspect);
   window.removeEventListener('hm-v10-open-templates',onOpenTemplates);
  };
 },[s]);
 useEffect(()=>{if(!pendingFocus)return;const frame=requestAnimationFrame(()=>{room.current?.querySelector<HTMLElement>('[data-step-id="'+CSS.escape(pendingFocus)+'"]')?.scrollIntoView({block:'nearest',behavior:app.reducedMotion?'auto':'smooth'});setPendingFocus(undefined);});return()=>cancelAnimationFrame(frame);},[pendingFocus,app.reducedMotion]);
 useEffect(()=>{if(menu&&!menuNode.current?.open)menuNode.current?.showModal();else if(!menu&&menuNode.current?.open)menuNode.current.close();if(menu==='rename')menuNode.current?.querySelector<HTMLInputElement>('input')?.focus();},[menu]);
 const requestedTurn=focusTurn;
 useEffect(()=>{if(!requestedTurn)return;const frame=requestAnimationFrame(()=>{const node=room.current?.querySelector<HTMLElement>('[data-turn-id="'+CSS.escape(requestedTurn)+'"]');if(node){setFollow(false);node.scrollIntoView({block:'nearest'});node.focus({preventScroll:true});onFocused?.();}});return()=>cancelAnimationFrame(frame);},[requestedTurn,app.events,onFocused]);
 useEffect(()=>{
  if(!requestedInspect||!s)return;
  if(requestedInspect.agySurface){
   setStageMode('workbench');
   setStageSubTab(requestedInspect.agySurface);
   onInspectHandled?.();
   return;
  }
  if(requestedInspect.codexTab){
   setStageMode('workbench');
   setStageSubTab(requestedInspect.codexTab);
   onInspectHandled?.();
   return;
  }
  const next:InspectView={tab:requestedInspect.tab,agySurface:requestedInspect.agySurface,agySubagentId:requestedInspect.agySubagentId,codexTab:requestedInspect.codexTab,codexThreadId:requestedInspect.codexThreadId};
  lastInspectorTab.current=next;
  setView(next);
  onInspectHandled?.();
 },[requestedInspect,s,onInspectHandled]);
 // Auto-detect backend CLI engine switching and morph the main-stage workbench immediately
 const activeHarnessForSpec=s?app.harnesses.find(h=>h.id===s.harnessId):undefined;
 const engineSpec=useMemo(()=>resolveEngineWorkbenchSpec(s,activeHarnessForSpec),[s?.harnessKind,s?.harnessId,activeHarnessForSpec]);
 useEffect(()=>{
  if(!s)return;
  if(s.harnessKind!=='agy'&&view?.tab==='agy-subagents'){
   setView({tab:'overview'});
  }
  if(s.harnessKind!=='codex'&&view?.tab==='codex-subagents'){
   setView({tab:'overview'});
  }
  // Reset main-stage sub-tab to the newly selected engine's default tab (while preserving chat vs workbench mode!)
  setStageSubTab((prev)=>engineSpec.stageTabs.some((t)=>t.id===prev)?prev:(engineSpec.stageTabs[0]?.id??'overview'));
 },[s?.harnessKind,s?.harnessId,engineSpec,view?.tab]);
 const isAgySession=s?.harnessKind==='agy';
 const isCodexSession=s?.harnessKind==='codex';
 const agySummary=useInspection<{subagents?:Array<{id:string}>;swarm?:{title?:string;members?:Array<{role:string}>}|null}>(
  app,
  isAgySession&&id?sessionUrl(id)+'/agy/subagents':undefined,
  s?.lastSeq??0,
 );
 const codexSummary=useInspection<{value?:{subagents?:Array<{id:string}>;activity?:Array<{kind:string}>}}>(
  app,
  isCodexSession&&id?codexDesktopRouteUrl(app,id,'&action=snapshot'):undefined,
  s?.lastSeq??0,
 );
 const prefillAgySlash=(cmd:string)=>{
  if(readOnly)return;
  setStageMode('chat');
  app.setDraft(cmd+' ');
  focusDraft();
 };
 const [autoLaunch,setAutoLaunch]=useState<{kind:'web'|'windows';grantId:string;url?:string}>();
 const initialApprovalSeqRef=useRef<number|null>(null);
 const checkedApprovalSeqRef=useRef(0);
 useEffect(()=>{
  if(!id||!app.connected||app.eventsLoading)return;
  if(initialApprovalSeqRef.current===null){
   initialApprovalSeqRef.current=app.events.reduce((m,e)=>e.sessionId===id&&e.seq>m?e.seq:m,0);
   checkedApprovalSeqRef.current=initialApprovalSeqRef.current;
   return;
  }
  const webSlot=inspectorSlots?.find(item=>item.key==='interaction.web');
  if(!webSlot)return;
  const approved=app.events.filter(e=>e.sessionId===id&&e.seq>checkedApprovalSeqRef.current&&e.type==='approval.resolved'&&e.payload.status==='approved');
  if(!approved.length)return;
  checkedApprovalSeqRef.current=Math.max(...approved.map(e=>e.seq));
  const tryOpen=(retriesLeft:number)=>{
   void app.api.invoke<{grantId:string;url?:string}|null>('interaction.web.v1','pendingLaunch',[id],{sessionId:id,instanceId:webSlot.instanceId}).then(res=>{
    if(res?.grantId){
     setAutoLaunch({kind:'web',grantId:res.grantId,url:res.url});
     const next:InspectView={tab:`slot:${webSlot.registrationKey}`};
     lastInspectorTab.current=next;
     setView(next);
    }else if(retriesLeft>0){
     window.setTimeout(()=>tryOpen(retriesLeft-1),300);
    }
   }).catch(()=>{});
  };
  tryOpen(1);
 },[app.events,app.eventsLoading,app.connected,app.api,id,inspectorSlots]);
 const shownApprovals=useRef(new Set<string>());
 const awaiting=runs.flatMap(run=>run.steps).find(step=>step.state==='wait'&&step.requestId)?.requestId;
 useEffect(()=>{
   if(!awaiting||!s||app.eventsLoading||!app.connected||shownApprovals.current.has(awaiting)
     ||(s.status!=='awaiting_approval'&&!s.pendingApprovalCount))return;
   // Do not flash cards for requests settled immediately by the policy.
   const timer=setTimeout(()=>{
     shownApprovals.current.add(awaiting);
     setView({tab:'review',requestId:awaiting});
   },250);
   return ()=>clearTimeout(timer);
 },[awaiting,s?.status,s?.pendingApprovalCount,app.connected,app.eventsLoading]);
 const attachFiles=useInspection<{files:WorkspaceFileEntry[]}>(app,attach&&id?sessionUrl(id)+'/files?q='+encodeURIComponent(attachQ):undefined);
 const listed=attachFiles.data?.files??[];
 const previewPath=attachPreview??listed[0]?.relativePath;
 const preview=useInspection<SessionFileViewResponse>(app,attach&&id&&previewPath?fileViewUrl(id,previewPath):undefined);
 const attached=(path:string)=>app.draftAttachments.some(x=>x.relativePath===path);
 const [output,setOutput]=useState('');
 const catalog=useInspection<CommandCatalog>(app,slash&&id?sessionUrl(id)+'/commands':undefined);
 const ledger=usePeerLedger(app,id,s?.workspaceId,Boolean(id&&app.connected),savedTask.length+ledgerRevision);
 const cmdPrefix=app.draft.startsWith('/')?app.draft.slice(1).trim().toLowerCase():'';
 const suggestedCommands=commandOptions(withPluginCommands(catalog.data,app)).filter(c=>c.command.replace(/^\//,'').toLowerCase().startsWith(cmdPrefix)).slice(0,12);
 const activateCommand=(c:HarnessCommandInfo)=>{if(c.supported===false){app.notify(c.reason||'此命令当前不可用','error');return;}if(app.draft&&!app.draft.startsWith('/')){app.notify('请先保留或清空当前草稿，再选择命令。','info');return;}app.setDraft('/'+c.command.replace(/^\//,'')+' ');setSlash(false);compose.current?.focus();};
 if(!s)return <main id="main" className="main" tabIndex={-1}><section className="screen"><div className="empty start"><h2>{w?.name??'从项目开始'}</h2><p>从一条开发会话开始。以后切换引擎，历史仍在这里。</p><button className="btn primary" type="button" onClick={()=>app.openDialog('new')}><Icon name="plus" size={14}/>新建会话</button></div></section></main>;
 const current=s, mirror=s.importMode==='mirror', archived=s.status==='archived', readOnly=mirror||archived;
 const name=(key?:string)=>{
  const targetId=key??s.harnessId;
  return app.harnesses.find(h=>h.id===targetId||h.kind===targetId)?.displayName??getCliEngineVisual(targetId).displayNameFallback??targetId;
 };
 const modelDisplay=s.actualModel?formatCliModelFallbackLabel(s.actualModel):'';
 const running=s.status==='running'||s.status==='awaiting_approval', waiting=s.status==='awaiting_approval'||s.pendingApprovalCount>0;
 const primaryLiveTool=liveActivity.activeTools.at(-1);
 const livePhaseLabel=isSending?'连接引擎并准备本轮'
   :waiting?'等待审批'
   :liveActivity.phase==='tool'?(primaryLiveTool?`正在${primaryLiveTool.kindLabel}${liveActivity.activeTools.length>1?` (${liveActivity.activeTools.length} 项)`:''}`:'正在执行工具')
   :liveActivity.phase==='thinking'?'思考中'
   :liveActivity.phase==='responding'?'输出中'
   :'思考与准备中';
 const showOptimisticUser=isSending&&app.pendingSend&&!rows.some(
   r=>r.kind==='user'&&r.text===app.pendingSend!.text&&Math.abs(r.at-app.pendingSend!.createdAt)<15_000,
 );
 const target=steeringTarget(s,[app.events]);
 const canSteer=!!target&&!app.draft.trimStart().startsWith('/')&&!app.draftAttachments.length&&!app.terminalContexts?.length;
 const closed=()=>{setView(undefined);setAutoLaunch(undefined);requestAnimationFrame(()=>opener.current?.focus({preventScroll:true}));};
 const choose=(next:InspectView)=>{if(next.tab!=='file-detail'&&next.tab!=='checkpoint'&&next.tab!=='review')lastInspectorTab.current=next;if(!view){const root=room.current?.getRootNode();opener.current=root instanceof ShadowRoot&&root.activeElement instanceof HTMLElement?root.activeElement:null;}setView(next);};
 const file=(path:string,diff?:boolean,staged?:boolean,line?:number,endLine?:number)=>choose({tab:'file-detail',path,diff,staged,line,endLine});
 const revealFile=async(rawPath:string)=>{
  const desktopBridge=typeof window!=='undefined'?window.harnessMateBridge:undefined;
  if(!desktopBridge?.revealInFolder){app.notify('在文件管理器中定位仅限桌面端使用','error');return;}
  let target=rawPath;
  if(id){
   try{
    const resolved=await app.api.request<{exists:boolean;path:string}>(sessionUrl(id)+'/resolve-local-path?path='+encodeURIComponent(rawPath));
    if(resolved?.path)target=resolved.path;
   }catch{/* Fall back to Electron-side validation for absolute paths. */}
  }
  const res=await desktopBridge.revealInFolder(target);
  if(!res.ok)app.notify(res.error??'无法在文件管理器中定位','error');
 };
 const fileLinkImplRef=useRef({
  openPreview:(targetPath:string,line?:number,endLine?:number)=>{file(targetPath,false,false,line,endLine);},
  revealInFolder:(targetPath:string)=>{void revealFile(targetPath);},
 });
 fileLinkImplRef.current={
  openPreview:(targetPath:string,line?:number,endLine?:number)=>{file(targetPath,false,false,line,endLine);},
  revealInFolder:(targetPath:string)=>{void revealFile(targetPath);},
 };
 const fileLinkHandlers=useMemo(()=>({
  openPreview:(targetPath:string,line?:number,endLine?:number)=>fileLinkImplRef.current.openPreview(targetPath,line,endLine),
  revealInFolder:(targetPath:string)=>fileLinkImplRef.current.revealInFolder(targetPath),
 }),[]);
 const focusDraft=()=>{if(focused)setFocused(false);requestAnimationFrame(()=>compose.current?.focus());};
 const review=()=> choose({tab:'git'}), tasks=()=>choose({tab:'tasks'});
 const mark=(step:Step)=>setMarked(old=>{
   const next=old.includes(step.id)?old.filter(i=>i!==step.id):[...old,step.id];
   try{localStorage.setItem(openerKey(id),JSON.stringify(next));}catch{/* optional */} return next;
 });
 const jump=(key:string)=>{
  setFollow(false);setSelected(key);setExpanded(o=>({...o,[key]:true}));const r=runs.find(x=>x.steps.some(k=>k.id===key));
  if(r)setFolded(o=>({...o,[r.id]:false}));
  setPendingFocus(key);
 };
 const endLatest=()=>{setFollow(true);end();};
 const activeHarness=app.harnesses.find(h=>h.id===s.harnessId);
 const turnOptionResolution=resolveTurnOptionsForSend(activeHarness,app.turnOptionDrafts??app.turnOptions);
 const turnOptionError=turnOptionResolution.ok?undefined:turnOptionResolution.error;
 const turnOptionBlocked=Boolean(turnOptionError&&!app.draft.trimStart().startsWith('/'));
 const send=async()=>{
  if(busy||(running&&!canSteer)||!app.connected||readOnly||(!app.draft.trim()&&!app.draftAttachments.length&&!app.terminalContexts?.length))return;
  if(turnOptionBlocked&&turnOptionError){app.notify(turnOptionError,'error');return;}
  const promptSnapshot=app.draft;
  setBusy(true);setSlash(false);try{
   if(promptSnapshot.trim()){recordPromptHistory(w?.id??'default',promptSnapshot);historyIdx.current=-1;historyDraftBackup.current='';}
   const result=await app.sendDraft();setOutput(result||'');setSendBurstKey(k=>k+1);endLatest();
  }catch(err){app.notify(humanError(err),'error');}finally{setBusy(false);}
 };
 const copyTranscript=async()=>{
  const lines:string[]=[`# ${s.title}`,`- 引擎：${name()}${s.actualModel?` (${s.actualModel})`:''}`,`- 项目：${w?.name??'未指定'}`,''];
  for(const row of rows){
   if(row.kind==='user'){lines.push(`## 你 (${clk(row.at)})`,'',row.text,'');}
   else if(row.kind==='assistant'&&!row.interim){lines.push(`## ${name(row.engine)} (${clk(row.at)})`,'',row.text,'');}
   else if(row.kind==='run'){lines.push(`> 执行步骤（${row.steps.length} 项）：${row.steps.map(st=>st.title).join(' · ')}`,'');}
  }
  try{
   await navigator.clipboard.writeText(lines.join('\n'));
   app.notify('已复制完整 Markdown 对话记录','ok');
  }catch{
   app.notify('复制失败，请检查剪贴板权限','error');
  }
 };
 const currentTags=sessionTags[id]??[];
 const allTagChoices=[...new Set([...PRESET_SESSION_TAGS,...currentTags])];
 const stop=async()=>{
  if(cancelBusy||(!running&&!isSending)||!app.connected)return; setCancelBusy(true);try{await app.interrupt();}catch(err){app.notify(humanError(err),'error');}finally{setCancelBusy(false);}
 };
 const reviewRequest=(a?:string)=>{
   const req=a??runs.flatMap(r=>r.steps).reverse().find(x=>x.state==="wait"&&x.requestId)?.requestId;
   if(req)choose({tab:'review',requestId:req});else app.go('approval');
 };
 const copyDraft=(step:Step)=>{
   const text='工具记录 · '+step.title;
   const original=app.draft;
   draftsFor(app,text);setUndo({original,result:original?(original+'\n'+text).slice(0,256_000):text});focusDraft();
 };
 const saveStep=async(step:Step)=>{
  if(busy||readOnly||running||!app.connected||savedTask.includes(step.id))return;setBusy(true);
  try{
   const scope={sessionId:id,workspaceId:s.workspaceId};
   const taskState=await app.api.invoke<SessionTaskState>('session.ledger.v1','get',[id],scope);
   const unique='v10-step-'+step.id;
   if(!taskState.steps.some(x=>x.id===unique))await app.api.invoke<SessionTaskState>('session.ledger.v1','update',[id,{
    steps:[...taskState.steps,{id:unique,title:step.title.slice(0,120),status:'pending',updatedAt:Date.now()}],
   }],scope);
   setSavedTask(o=>[...o,step.id]);app.notify('已记入任务账本','ok');
  }catch(error){app.notify(humanError(error),'error');}finally{setBusy(false);}
 };
 const actualTask=ledger.data, num=actualTask?.steps.length??0, done=actualTask?.steps.filter(x=>x.status==='done').length??0;
 const phase=!app.connected?'offline':waiting?'waiting':(running||isSending)?'running':s.status==='error'?'interrupted':'ready';
 const closeMenu=()=>{setMenu(undefined);requestAnimationFrame(()=>menuOpener.current?.focus());};
 const showMenu=()=>{const root=room.current?.getRootNode();menuOpener.current=root instanceof ShadowRoot&&root.activeElement instanceof HTMLElement?root.activeElement:null;setMenu('actions');};
 const archive=async()=>{
   if(running||waiting||!app.connected||busy)return;
   setBusy(true);try{
     if(app.archiveSession){
       const done=await app.archiveSession(id,!archived);
       if(done)closeMenu();
       return;
     }
     if(!archived&&!await app.confirm('归档会话','保留这条会话和工作记录，只从项目栏移除。'))return;
     await app.api.request(sessionUrl(id),{method:'PATCH',body:{archived:!archived}});await app.refresh();
     closeMenu();app.notify(archived?'已恢复到项目栏':'已归档会话','ok');
   }catch(error){app.notify(humanError(error),'error');}finally{setBusy(false);}
 };
 const remove=async()=>{
   if(running||waiting||!app.connected||busy||!app.deleteSession)return;
   setBusy(true);try{await app.deleteSession(id);}finally{setBusy(false);}
 };
 const rename=async()=>{
   const name=title.trim();if(!name||busy||!app.connected)return;
   setBusy(true);try{await app.api.request(sessionUrl(id),{method:'PATCH',body:{title:name}});await app.refresh();closeMenu();}
   catch(error){app.notify(humanError(error),'error');}finally{setBusy(false);}
 };
 const closeAttach=()=>{setAttach(false);requestAnimationFrame(()=>attachButton.current?.focus());};
 const withAttachments=async(paths:string[],thenClose=false)=>{
  if(busy||!paths.length)return;
  setBusy(true);
  try{
    for(const path of paths){
      if(!attached(path))await attachPath(app,s.id,path);
      setAttachChosen(prev=>prev.filter(x=>x!==path));
    }
    if(thenClose){closeAttach();focusDraft();}
  }catch(err){app.notify(humanError(err),'error');}finally{setBusy(false);}
 };
 const textSuggestions=[['先梳理目标','请先梳理当前任务的目标、约束与验收标准。'],['建立执行计划','请根据当前项目制定执行计划，并说明每一步的验证方式。'],['核对已有改动','请审查已有改动，优先列出阻塞问题和回归风险。']] as const;
 const previewRun=(run:Run) => {
  const collapsed=folded[run.id]??(settled.has(run.id)&&canSettle(run,expanded,marked));
  const live=app.connected&&running&&run.state==='running'&&!waiting&&(run===last||run.steps.some(step=>step.state==='running'));
  return <section data-run={run.id} data-live={live} data-folded={collapsed} data-phase={run.state} className="work-run" key={'run'+run.id} aria-label="工具调用记录"><div className="run-head"><button type="button" className="seq" aria-expanded={!collapsed}
    onClick={()=>setFolded(o=>({...o,[run.id]:!collapsed}))}>
    <Icon name={collapsed&&run.state==='ready'?'check':'nodes'} size={13}/>{collapsed?groupSummary(run):run.steps.length+' 项操作'} <span className="meta">{clk(run.at)}</span></button><span className="inline-tools"><span hidden={run.state==='ready'&&run.steps.every(s=>s.state==='ok')} className={'run-state'+(run.state==='waiting'?' blocked':run.state==='failed'?' interrupted':'')}>{run.state==='ready'&&run.steps.some(s=>s.state==='blocking')?'有未完成项':runStatus[run.state]}</span><button type="button" className="log-link" data-act="relay-marks" onClick={()=>choose({tab:'relay-marks'})}><Icon name="pin" size={12}/>标记</button><button type="button" className="log-link" data-act="tool-fold" aria-expanded={!collapsed} aria-label={collapsed?'展开本轮工具记录':'收起本轮工具记录'}
    onClick={()=>setFolded(o=>({...o,[run.id]:!collapsed}))}><Icon name={collapsed?'chevron':'down'} size={12}/>{collapsed?'展开':'收起'}</button></span></div>
  <div className="step-curtain" inert={collapsed} aria-hidden={collapsed}><div><ol className="run-steps" style={{listStyle:'none',marginBlock:0}}>{run.steps.map(x=>{
  const label=stepLabel(x);
  const quick=x.requestId?'审阅':x.path?(x.icon==='git'?'差异':'文件'):x.gitReview?'Git 审查':x.icon==='terminal'?'终端':null;
  const direct=()=>{if(x.requestId)reviewRequest(x.requestId);else if(x.path)file(x.path,x.icon==='git');else if(x.gitReview)choose({tab:'git'});else choose({tab:'terminal'});};
  return <li key={x.id} className={`tool-record${marked.includes(x.id)?' is-flagged':''}${selected===x.id?' m-eye':''}`} data-step-id={x.id} data-status={x.state}><button type="button" className="tool-row" data-act="tool-expand" aria-expanded={Boolean(expanded[x.id])} onClick={()=>{setFollow(false);setExpanded(o=>({...o,[x.id]:!o[x.id]}));}}><Icon name={x.icon} size={13}/><span className="tool-name" title={x.title}><b>{label.title}</b>{label.hint&&<code>{label.hint}</code>}{marked.includes(x.id)&&<Icon name="pin" size={11}/>}</span><span aria-label={x.state==='ok'?'已完成':undefined} className={`tool-stat ${x.state==='wait'?'warn':x.state==='blocking'?'bad':''}`}>{x.duration!=null&&<small>{x.duration<1000?x.duration+' ms':(x.duration/1000).toFixed(1)+' s'}</small>}{x.state==='ok'&&x.duration!=null?<Icon name="check" size={13}/>:x.outcome==='cancelled'?'已取消':x.outcome==='denied'||x.outcome==='declined'?'已拒绝':x.outcome==='expired'?'已过期':x.outcome==='unfinished'?'无结束回执':x.state==='blocking'&&x.outcome?'失败':stepStatus[x.state]}</span><Icon name="chevron" size={10}/></button>{!quick&&x.state==='ok'&&<button type="button" className="p6-step-short" data-act="relay-task" aria-label={savedTask.includes(x.id)?'此步骤已在任务账本':'直接将此步骤加入任务'} title="直接记为待办" disabled={busy||readOnly||running||savedTask.includes(x.id)} onClick={()=>void saveStep(x)}><Icon name={savedTask.includes(x.id)?'check':'plus'} size={14}/>{savedTask.includes(x.id)?'已记':'记待办'}</button>}{quick&&<button type="button" className={'p6-step-short'+(x.state==='wait'?' p6-step-wait':'')} data-act="p6-step" aria-label={quick==='文件'?'直达源文件':`直达${quick}`} title={quick==='文件'?'直达源文件':undefined} onClick={direct}><Icon name={x.icon} size={14}/><span>{quick}</span></button>}{expanded[x.id]&&<div className="tool-detail"><StepReader step={x}/><div className="side-footer">{quick&&<button type="button" className="btn subtle" onClick={direct}>打开{quick}</button>}<button type="button" className="btn subtle" aria-pressed={marked.includes(x.id)} onClick={()=>mark(x)}><Icon name="pin" size={13}/>{marked.includes(x.id)?'取消标记':'标记步骤'}</button><button type="button" className="btn subtle" disabled={readOnly} onClick={()=>copyDraft(x)}>带到草稿</button></div></div>}</li>;
 })}</ol></div></div>{(run.state==='waiting'||(running&&!waiting&&run===last&&run.state==='running'))&&<div className="tool-footer">{run.state==='waiting'&&<button type="button" className="log-link warn" onClick={()=>reviewRequest()}><Icon name="shield" size={12}/>审阅待批操作</button>}<button type="button" className="log-link" disabled={cancelBusy} onClick={()=>void stop()}>停止本轮</button></div>}</section>;
 };
 const handleIncomingFiles=(incoming:readonly File[],mode:'drop'|'paste')=>{
  if(running||!incoming.length)return;
  const bridgeGetPath=typeof window==='undefined'?undefined:(window as unknown as {harnessMateBridge?:{getPathForFile?:(file:File)=>string|null}}).harnessMateBridge?.getPathForFile;
  const refPaths:string[]=[];
  const uploadFiles:File[]=[];
  for(const file of incoming){
   const localPath=bridgeGetPath?.(file)??null;
   const isImage=file.type.startsWith('image/');
   // Pass real local disk files by path reference (zero-copy) instead of uploading bytes.
   // Clipboard screenshots have no local disk path and still upload inline as images.
   if(localPath && app.attachLocalPaths && (mode==='drop' || !isImage)){
    refPaths.push(localPath);
   }else{
    uploadFiles.push(file);
   }
  }
  if(refPaths.length&&app.attachLocalPaths){
   void app.attachLocalPaths(refPaths).then((n)=>{if(n>0)app.notify(`已引用 ${n} 个本地文件（未复制文件内容）`,'ok');},err=>app.notify(humanError(err),'error'));
  }
  if(uploadFiles.length){
   void app.attachFiles(uploadFiles).catch(err=>app.notify(humanError(err),'error'));
  }
 };
 return <FileLinkContext.Provider value={fileLinkHandlers}><style>{roomCss}</style><main ref={room} id="main" tabIndex={-1} className={'main'+(focused?' v10-room-focus':'')} data-v10-inspect={String(Boolean(view))} data-engine-kind={engineSpec.kind} data-stage-mode={stageMode} style={{'--hm-eng-accent':engineSpec.accent,'--hm-eng-soft':engineSpec.accentSoft} as React.CSSProperties} data-arrived={!!finish} data-busy={phase==='running'} data-testid="v10-native-room">
  <div className="session-toolbar" id="session-tools"><header className="room-head relay-mast prism-mast" data-work-state={phase}><Artwork kind="desk"/><div className="room-pre"><div className="trail"><Icon name="folder" size={13}/><span>{w?.name??'工作区'}</span>{prefs.showBranch&&s.worktreeBranch&&<><Icon name="chevron" size={10}/><code>{s.worktreeBranch}</code></>}{currentTags.map(tag=><span key={tag} className="hm-inline-tag">#{tag}</span>)}</div><span className="meta" title={s.id}>{s.id.slice(0,12).toUpperCase()}</span></div><div className="room-titleline"><h1 title={s.title}>{s.title}</h1><div className="room-actions"><Action label="审查变更" act="toggle-review" icon="git" klass="btn" expanded={view?.tab==='git'} run={()=>view?.tab==='git'?closed():review()}><span className="inspect-text">审查</span></Action><Action label={view?'关闭工具面板':'打开工具面板'} act="toggle-inspector" icon="columns" expanded={Boolean(view)} run={()=>view?closed():choose(lastInspectorTab.current)}/><Action label={app.pinned.has(id)?'取消置顶':'置顶会话'} act="pin-session" klass="iconbtn less-mobile" icon="pin" pressed={app.pinned.has(id)} run={()=>void app.togglePin(id)}/><Action label="打开分屏对照" act="split-open" klass="iconbtn less-mobile" icon="stack" run={()=>choose({tab:'split'})}/><Action label={focused?'退出专注阅读':'专注阅读'} act="relay-focus" klass="iconbtn less-mobile" icon="focus" pressed={focused} run={()=>setFocused(o=>!o)}/><Action label="会话操作" act="session-menu" icon="more" run={showMenu}/></div></div>
   <div className="stage-signal relay-signal" data-state={phase} id="stage-signal"><div className="signal-copy">{finish&&!waiting?<FinishStamp key={finish.seq} finish={finish} steps={runs.reduce((n,r)=>n+(r.turnId===finish.turnId?r.steps.length:0),0)}/>:<><span className="dot"/><span>{!app.connected?'已断开 · 草稿保留':waiting?`${name()} · 等待审批`:(running||isSending)?`${name()} · ${livePhaseLabel}${elapsedSec>0?` (${elapsedSec}s)`:''}`:s.status==='error'?`${name()} · 上轮执行失败${modelDisplay?' · '+modelDisplay:''}`:`已就绪${modelDisplay?' · '+modelDisplay:''}`}</span></>}</div><div className="relay-ops">{Boolean(latestSteps.length)&&<nav className="relay-ruler" aria-label="本轮工具刻度">{latestSteps.slice(-6).map((step,i)=><button type="button" key={step.id} className={'relay-tick'+(marked.includes(step.id)?' is-marked':'')} data-act="relay-jump" aria-label={`定位第 ${Math.max(0,latestSteps.length-6)+i+1} 步：${step.title}`} title={step.title} aria-current={(selected??latestSteps.at(-1)?.id)===step.id?'step':undefined} onClick={()=>jump(step.id)}><span>{String(Math.max(0,latestSteps.length-6)+i+1).padStart(2,'0')}</span></button>)}</nav>}<button type="button" className="followctl" data-act="relay-follow" aria-label="跟随新步骤" aria-pressed={follow} onClick={()=>follow?setFollow(false):endLatest()}><Icon name="focus" size={13}/><span>跟随</span></button></div></div>
   {!app.connected&&<div className="connection-alert" role="status"><Icon name="alert" size={14}/><span>本地连接已断开。可继续记草稿。</span><button type="button" className="btn subtle" onClick={()=>void app.refresh()}>重试连接</button></div>}
  </header><div id="p6-dock" className="p6-dock" role="group" aria-label="会话快捷动作"><PermissionPicker app={app} busy={busy} onBusy={setBusy}/><div className="p6-fast-primary" data-wait={waiting}>{readOnly?<button type="button" className="btn p6-fast-main" onClick={endLatest}><Icon name="down" size={13}/>查看最新记录</button>:<button type="button" className="btn p6-fast-main" onClick={waiting?()=>reviewRequest():running?endLatest:focusDraft}><Icon name={waiting?'shield':running?'down':'paper'} size={13}/>{waiting?'审阅待批操作':running?'看本轮进度':'继续这轮工作'}</button>}</div><div className="p6-fast-rest">{inspectorSlots?.filter(item=>item.key?.startsWith('interaction.')).map(item=><button key={item.registrationKey} type="button" className="btn p6-fast" aria-pressed={view?.tab==='slot:'+item.registrationKey} onClick={()=>choose({tab:`slot:${item.registrationKey}`})}><Icon name={item.key==='interaction.web'?'nodes':'columns'} size={13}/>{item.title}</button>)}<button type="button" className="btn p6-fast desk-side-chat" onClick={()=>choose({tab:'side-chat'})}><Icon name="wave" size={13}/>侧聊</button><button type="button" className="btn p6-fast desk-terminal" onClick={()=>choose({tab:'terminal'})}><Icon name="terminal" size={13}/>终端</button><button type="button" className="btn p6-fast" aria-label="直达本会话文件" onClick={()=>choose({tab:'files'})}><Icon name="folder" size={13}/>文件</button><button type="button" className="btn p6-fast" aria-label="直达本会话任务" onClick={tasks}><Icon name="paper" size={13}/>任务{num?` ${done}/${num}`:''}</button></div></div><EngineModeBar spec={engineSpec} harness={activeHarness} session={current} stageMode={stageMode} stageSubTab={stageSubTab} readOnly={readOnly} subagentCount={isAgySession?agySummary.data?.subagents?.length:isCodexSession?codexSummary.data?.value?.subagents?.length:undefined} swarmMemberCount={isAgySession&&agySummary.data?.swarm?.members?.length?Math.max(0,agySummary.data.swarm.members.length-1):undefined} onSelectChat={()=>setStageMode('chat')} onSelectStageTab={(tabId)=>{setStageSubTab(tabId);setStageMode('workbench');}} onQuickSlash={prefillAgySlash} onSwitchEngine={()=>app.openDialog('engine')}/>{cohortBanner&&<div className="v10-cohort-banner" role="status" aria-live="polite" data-testid="v10-cohort-banner"><div className="v10-cohort-banner-main"><Icon name={cohortBanner.eventKind==='wakeup_skipped'?'shield':'git'} size={14}/><span><strong>{cohortBanner.title}</strong> · {cohortBanner.body}</span></div><div className="v10-cohort-banner-actions"><button type="button" className="text-btn" onClick={()=>{endLatest();setCohortBanner(null);}}>查看最新</button><button type="button" className="iconbtn" aria-label="关闭通知" onClick={()=>setCohortBanner(null)}><Icon name="close" size={12}/></button></div></div>}{isSessionRunning&&!isSending&&liveActivity.activeTools.length>0&&(()=>{const activeCount=liveActivity.activeTools.length;const lead=primaryLiveTool??liveActivity.activeTools[activeCount-1]!;const leadText=(lead.command||lead.path||lead.title).replace(/\s+/g,' ').trim();const leadIdle=Math.max(0,Math.floor((nowMs-lead.lastUpdatedAt)/1000));const isStreaming=leadIdle<10;return <section className="v10-task-tray" data-testid="v10-running-tasks-tray" aria-label="会话内运行中任务"><div className="v10-task-tray-bar"><span className="v10-live-pulse" aria-hidden="true"/><strong>运行中任务 ({activeCount})</strong><code className="v10-task-tray-cmd" title={leadText}>{leadText}</code><span className={'v10-task-tray-state'+(isStreaming?' is-active':'')}>{isStreaming?'输出活跃':`静默 ${formatDuration(leadIdle)}`}</span><time className="meta">{formatDuration(Math.max(0,Math.floor((nowMs-lead.startedAt)/1000)))}</time><button type="button" className="text-btn" aria-expanded={taskTrayOpen} onClick={()=>setTaskTrayOpen(o=>!o)}>{taskTrayOpen?'收起':'查看进度'}</button><button type="button" className="text-btn" onClick={()=>choose({tab:'task-log',log:lead})}>查看日志</button><button type="button" className="text-btn" disabled={cancelBusy} onClick={()=>void stop()}>{cancelBusy?'停止中…':'停止'}</button></div>{taskTrayOpen&&<div className="v10-task-tray-list">{liveActivity.activeTools.map(tool=>{const toolSec=Math.max(0,Math.floor((nowMs-tool.startedAt)/1000));const idleSec=Math.max(0,Math.floor((nowMs-tool.lastUpdatedAt)/1000));const cmdText=(tool.command||tool.path||tool.title).replace(/\s+/g,' ').trim();const isExp=Boolean(expandedLiveToolIds[tool.toolCallId]);const tailLines=tool.outputPreview?cleanOutput(tool.outputPreview).replace(/\r/g,'').trim().split('\n').slice(isExp?-40:-8).join('\n'):'';return <div key={tool.toolCallId} className="v10-task-tray-item"><div className="v10-live-tool-head"><Icon name={tool.icon} size={13}/><b>{tool.kindLabel}</b><span className="v10-live-tool-badge">{tool.statusLabel||(idleSec<10?'输出流活跃':'执行中')}</span><time className="meta">已运行 {formatDuration(toolSec)}{idleSec>=10?` · 静默 ${formatDuration(idleSec)}`:''}</time>{!tool.synthetic&&<button type="button" className="text-btn" onClick={()=>jump(tool.stepId)}>查看步骤</button>}<button type="button" className="text-btn" onClick={()=>choose({tab:'task-log',log:tool})}>查看日志</button>{tool.outputPreview&&<button type="button" className="text-btn" onClick={()=>setExpandedLiveToolIds(prev=>({...prev,[tool.toolCallId]:!isExp}))}>{isExp?'收起日志':'展开日志'}</button>}</div><code className="v10-live-tool-cmd" title={tool.command||tool.path||tool.title}>{cmdText}</code>{tailLines&&<pre className={'v10-live-tool-output'+(isExp?' is-expanded':'')}>{tailLines}</pre>}</div>;})}</div>}</section>;})()}</div>
  {stageMode==='workbench'?<MainEngineWorkbench app={{...app,session:current}} bridge={bridge} session={current} harness={activeHarness} spec={engineSpec} stageSubTab={stageSubTab} inspectorSlots={inspectorSlots} rows={rows} runs={runs} liveActivity={liveActivity} ledger={actualTask} readOnly={readOnly} onBackToChat={()=>setStageMode('chat')} onFillPrompt={(text)=>{if(readOnly)return;app.setDraft(text);focusDraft();}} onOpenFile={file} onJumpStep={jump} onOpenInspector={choose}/>:<div className="thread-stack"><RecordIndex key={id} rows={rows} jump={jump} locate={key=>{
    setFollow(false);
    const item=key.startsWith('user:')
     ? thread.current?.querySelector<HTMLElement>('[data-turn-id="'+CSS.escape(key.slice(5))+'"]')
     : thread.current?.querySelector<HTMLElement>('[data-reply="'+CSS.escape(key)+'"]');
    item?.querySelector<HTMLButtonElement>('.interim-label[aria-expanded=false]')?.click();
    item?.focus({preventScroll:true});item?.scrollIntoView({behavior:app.reducedMotion?'auto':'smooth',block:'center'});
  }}/><section ref={thread} className="thread" tabIndex={0} aria-label="会话时间线" onScroll={e=>{const el=e.currentTarget;if(el.scrollHeight-el.scrollTop-el.clientHeight<51){setNudge(false);}else if(follow)setFollow(false);}}><div className="thread-inner">{typeof forkSummary==='string'&&<article className="turn-block" data-testid="v10-fork-summary"><header className="turn-byline"><strong>分叉摘要</strong><span className="meta">由你填写 · 未发送</span></header><p className="turn-text">{forkSummary}</p>{!readOnly&&<button type="button" className="answer-link" disabled={app.draft.includes(forkSummary)} onClick={()=>{const original=app.draft;app.appendDraft(forkSummary);setUndo({original,result:original?(original+'\n'+forkSummary).slice(0,256_000):forkSummary});focusDraft();}}>带到草稿</button>}</article>}{app.eventsMore&&<button type="button" className="btn subtle" disabled={app.eventsLoading} onClick={()=>{if(thread.current){scrollWas.current={h:thread.current.scrollHeight,top:thread.current.scrollTop};setFollow(false);}void app.loadMoreEvents();}}>加载更早的记录</button>}{(rows.length||showOptimisticUser||richTurnBlocks.visible.length||richTurnBlocks.hiddenCount>0)?<><div className="transcript-cap">会话记录 <span>WORK LOG</span></div>{timelineEntries.map((entry)=>{if(entry.kind==='rich'){return <div key={'rich:'+entry.item.itemId} className="v10-inline-rich-slot"><V10RichTurnBlockItem item={entry.item} app={app} bridge={bridge} chatBlockSlots={chatBlockSlots} onHideCohort={hideCohortCard}/></div>;}const row=entry.row;if(row.kind==='run')return previewRun(row);const targetId=row.engine||s.harnessId;const matchH=app.harnesses.find(h=>h.id===targetId||h.kind===targetId);return <Turn key={row.key??row.kind+row.id+entry.index} turn={row} engine={name(row.engine)} engineKind={matchH?.kind??s.harnessKind} engineId={matchH?.id??targetId} resolveEngine={name} onReview={review} onTasks={tasks}/>;})}<V10HiddenCohortsFooter hiddenCount={richTurnBlocks.hiddenCount} onRestore={restoreHiddenCohorts}/>{showOptimisticUser&&app.pendingSend&&<Turn key={'pending:'+app.pendingSend.requestId} turn={{kind:'user',id:'pending:'+app.pendingSend.requestId,at:app.pendingSend.createdAt,text:app.pendingSend.text,files:app.pendingSend.attachments.map(a=>a.name).filter(Boolean)}} engine={name()} resolveEngine={name} onReview={review} onTasks={tasks}/>}{(isSending||running||waiting)&&<div className="v10-live-status" role="status" aria-live="polite" data-phase={isSending?'sending':waiting?'waiting':liveActivity.phase}><div className="v10-live-status-head"><span className="v10-live-pulse" aria-hidden="true"/><strong>{name()}</strong><span>{livePhaseLabel}</span>{elapsedSec>0&&<time className="meta">总耗时 {formatDuration(elapsedSec)}</time>}{!isSending&&liveActivity.thinkingText&&<button type="button" className="text-btn" aria-expanded={showLiveThought} onClick={()=>setShowLiveThought(v=>!v)}>{showLiveThought?'收起思考':'查看思考'}</button>}{!waiting&&<button type="button" className="text-btn" disabled={cancelBusy} onClick={()=>void stop()}>{cancelBusy?'正在停止…':'停止'}</button>}</div>{waiting&&liveActivity.pendingApprovalSummary&&<div className="v10-live-approval"><Icon name="shield" size={13}/><code title={liveActivity.pendingApprovalSummary}>{liveActivity.pendingApprovalSummary.replace(/\s+/g,' ').trim()}</code><button type="button" className="text-btn" onClick={()=>reviewRequest()}>立即审阅</button></div>}{!isSending&&liveActivity.activeTools.length>0&&<div className="v10-live-tools" aria-label="当前执行中的工具">{liveActivity.activeTools.map(tool=>{const toolSec=Math.max(0,Math.floor((nowMs-tool.startedAt)/1000));const idleSec=Math.max(0,Math.floor((nowMs-tool.lastUpdatedAt)/1000));const cmdText=(tool.command||tool.path||tool.title).replace(/\s+/g,' ').trim();const isExp=Boolean(expandedLiveToolIds[tool.toolCallId]);const tailLines=tool.outputPreview?cleanOutput(tool.outputPreview).replace(/\r/g,'').trim().split('\n').slice(isExp?-40:-6).join('\n'):'';return <div key={tool.toolCallId} className="v10-live-tool-item"><div className="v10-live-tool-head"><Icon name={tool.icon} size={13}/><b>{tool.kindLabel}</b><span className="v10-live-tool-badge">{tool.statusLabel||(idleSec<10?'输出活跃':'运行中')}</span><time className="meta">已运行 {formatDuration(toolSec)}</time>{tool.outputPreview&&<button type="button" className="text-btn" onClick={()=>setExpandedLiveToolIds(prev=>({...prev,[tool.toolCallId]:!isExp}))}>{isExp?'收起输出':'展开输出'}</button>}{!tool.synthetic&&<button type="button" className="text-btn" onClick={()=>jump(tool.stepId)}>查看详情</button>}<button type="button" className="text-btn" onClick={()=>choose({tab:'task-log',log:tool})}>查看日志</button></div><code className="v10-live-tool-cmd" title={tool.command||tool.path||tool.title}>{cmdText}</code>{tailLines&&<pre className={'v10-live-tool-output'+(isExp?' is-expanded':'')}>{tailLines}</pre>}</div>;})}</div>}{!isSending&&liveActivity.thinkingText&&showLiveThought&&<pre className="v10-live-thought">{liveActivity.thinkingText}</pre>}{!isSending&&liveActivity.thinkingText&&!showLiveThought&&liveActivity.phase==='thinking'&&<p className="v10-live-thought-preview">{liveActivity.thinkingText.replace(/\*\*/g,'').replace(/\s+/g,' ').slice(-180)}</p>}{!isSending&&!waiting&&((primaryLiveTool&&stalledSec>=30)||(!primaryLiveTool&&stalledSec>=35))&&<p className="v10-live-stall-hint"><span>{primaryLiveTool?`当前${primaryLiveTool.kindLabel}已静默等待 ${formatDuration(stalledSec)}（长脚本运行期间有输出会自动续期，不会在 15 分钟强断）`:`已静默 ${formatDuration(stalledSec)}（模型深度推理中或子进程等待中）`}</span><button type="button" className="text-btn" disabled={cancelBusy} onClick={()=>void stop()}>{cancelBusy?'正在停止…':'强制停止本轮'}</button></p>}</div>}</>:app.eventsLoading?<div className="v10-history-loading" role="status" aria-live="polite" data-testid="v10-history-loading"><span className="v10-live-pulse" aria-hidden="true"/><span>正在加载最新会话记录…</span></div>:<div className="empty start"><h2>接下来要做什么？</h2><p>告诉 {name()} 一个具体目标，或从下面开始。</p><div className="prompt-starts">{textSuggestions.map(([label,value])=><button key={label} type="button" className="btn suggestion" disabled={readOnly} onClick={()=>{app.appendDraft(value);focusDraft();}}>{label}</button>)}</div></div>}</div></section>{nudge&&<button type="button" className="relay-nudge" id="relay-latest" onClick={endLatest}><Icon name="down" size={13}/>回到最新</button>}</div>}
  {output&&<aside className="command-result" aria-label="命令结果">
    <header><strong>命令结果</strong><CopyButton text={output} label="复制"/><Action act="close-output" icon="close" label="关闭命令结果" run={()=>setOutput('')}/></header>
    <pre>{output}</pre>
  </aside>}
  {!focused&&<section className="composer-zone" aria-label="编写消息"><div className="composer-inner">{readOnly?<div className="readonly"><Icon name={archived?'history':'shield'} size={14}/><span className="fit">{archived?'已归档会话。恢复后可继续发送。':'镜像会话仅供查看。'}</span><button type="button" className="btn primary" onClick={()=>archived?void archive():app.go('work-fork',id)}>{archived?'恢复到项目栏':'分叉为新会话'}</button></div>:<><form className="composer" data-form="send" onSubmit={e=>{e.preventDefault();void send();}} onDragOver={e=>e.preventDefault()} onDrop={e=>{e.preventDefault();if(!running&&e.dataTransfer.files.length)handleIncomingFiles([...e.dataTransfer.files],'drop');}}>
   <textarea ref={compose} id="compose" name="message" aria-label="消息输入" aria-autocomplete="list" aria-controls={slash?'slash-list':undefined} placeholder={`让 ${name()} 继续，用 / 找命令，或 Ctrl+/ 插入模板`} value={app.draft} onChange={e=>{const v=e.target.value;app.setDraft(v);setSlash(/^\/[\w.-]*$/.test(v));setSlashIndex(0);historyIdx.current=-1;if(undo&&v!==undo.result)setUndo(undefined);}} onPaste={e=>{const f=[...e.clipboardData.files];if(f.length&&!running){e.preventDefault();handleIncomingFiles(f,'paste');}}} onKeyDown={e=>{
    if(e.nativeEvent.isComposing||e.keyCode===229)return;
    if(e.altKey&&!e.ctrlKey&&!e.metaKey&&!e.shiftKey&&(e.key==='ArrowUp'||e.key==='ArrowDown')){
     const hist=loadPromptHistory(w?.id??'default');
     if(hist.length){
      e.preventDefault();
      if(e.key==='ArrowUp'){
       if(historyIdx.current===-1)historyDraftBackup.current=app.draft;
       historyIdx.current=Math.min(hist.length-1,historyIdx.current+1);
       app.setDraft(hist[historyIdx.current]!);
      }else if(historyIdx.current>=0){
       historyIdx.current-=1;
       app.setDraft(historyIdx.current<0?historyDraftBackup.current:hist[historyIdx.current]!);
      }
      return;
     }
    }
    if(slash&&e.key==='Escape'){e.preventDefault();e.stopPropagation();setSlash(false);return;}
    if(slash&&suggestedCommands.length&&(e.key==='ArrowDown'||e.key==='ArrowUp')){e.preventDefault();setSlashIndex(i=>(i+(e.key==='ArrowDown'?1:suggestedCommands.length-1))%suggestedCommands.length);return;}
    if(e.key==='Enter'&&!e.shiftKey){
     const suggested=slash?suggestedCommands[slashIndex]:undefined;
     if(suggested){e.preventDefault();activateCommand(suggested);return;}
     if(prefs.enterSend||e.ctrlKey||e.metaKey){e.preventDefault();void send();}
    }
   }}/>
   {slash&&<div className="slash-menu" id="slash-list" aria-label="斜杠命令">{catalog.error?<p className="aside-note">{catalog.error}</p>:suggestedCommands.length?suggestedCommands.map((c,index)=><button key={c.command} type="button" className="btn subtle" title={c.reason??c.description} disabled={c.supported===false} aria-current={index===slashIndex?'true':undefined} onClick={()=>activateCommand(c)}>/{c.command}<small>{c.reason||c.description}</small></button>):<p className="aside-note">{catalog.data?'当前引擎未提供命令。':'正在读取命令…'}</p>}</div>}
   <div className="compose-files">{app.terminalContexts?.map(c=><button type="button" className="btn subtle" key={c.id} title={c.cleanText} aria-label={'移除终端输出 '+c.terminalTitle} onClick={()=>app.detachTerminal?.(c.id)}><Icon name="terminal" size={12}/>{c.terminalTitle} · {c.lineStart}–{c.lineEnd}<Icon name="close" size={10}/></button>)}{app.draftAttachments.map(a=><button type="button" className="btn subtle" key={a.id} title={a.kind==='file_ref'?(a.relativePath||a.path||a.name):a.name} aria-label={`移除 ${a.name}`} onClick={()=>app.detachFile(a.id)}><Icon name={a.kind==='file_ref'&&a.mimeType==='inode/directory'?'folder':'paper'} size={11}/>{a.name}{a.kind==='file_ref'&&!a.relativePath&&a.path?' · 引用':''}<Icon name="close" size={10}/></button>)}</div>
   <div className="compose-bar">{!readOnly&&app.composerActions}<button ref={attachButton} type="button" className="btn subtle attach-btn" data-act="attach" aria-label="添加上下文" disabled={running||!app.connected} onClick={()=>{setAttachQ('');setAttachPreview(undefined);setAttachChosen([]);setAttach(true);}}><Icon name="plus" size={14}/><span>添加上下文</span></button><button type="button" className="btn subtle" data-act="slash-open" aria-label="斜杠命令" onClick={()=>{setSlash(x=>!x);focusDraft();}}>/</button><button type="button" className="btn subtle" data-act="templates-open" aria-label="插入提示词模板" title="插入提示词模板 (Ctrl + /)" onClick={()=>setTemplatesOpen(true)}><Icon name="paper" size={13}/><span>模板</span></button><ComposerControls app={app}/><TurnOptionsControl app={app} disabled={running||isSending||readOnly||!app.connected}/><span className="compose-spacer"/><span id="draft-label" className="draft-indicator" role="status">{app.draft||app.draftAttachments.length?'草稿已保留':''}</span><ContextControl app={app}/>{canSteer&&<button type="submit" className="btn primary" aria-label="追加到本轮" disabled={busy||!app.connected||!app.draft.trim()}>追加</button>}{(running||isSending)?<button type="button" className="btn caution send-circle" aria-label="停止本轮" title={cancelBusy?'正在停止本轮…':'停止本轮'} disabled={cancelBusy} onClick={()=>void stop()}><Icon name="stop" size={17}/></button>:<button id="send-button" type="submit" className="btn primary send-circle" aria-label="发送" title={turnOptionBlocked&&turnOptionError?turnOptionError:prefs.enterSend?'发送 (Enter)':'发送 (Ctrl + Enter)'} disabled={busy||!app.connected||turnOptionBlocked||(!app.draft.trim()&&!app.draftAttachments.length&&!app.terminalContexts?.length)}><Icon name="send" size={17}/></button>}</div>
   <input ref={files} type="file" accept="image/*" multiple hidden onChange={e=>{const chosen=[...(e.target.files??[])];e.target.value='';if(chosen.length){void app.attachFiles(chosen).then(()=>{closeAttach();focusDraft();},err=>app.notify(humanError(err),'error'));}}}/>
   <ComposerSceneOverlay scene={prefs.composerScene} theme={app.tone} agentState={waiting?'awaiting':running?'running':'idle'} hasDraft={Boolean(app.draft.trim()||app.draftAttachments.length||app.terminalContexts?.length)} blocked={Boolean(app.dialog||slash||attach||templatesOpen)} reducedMotion={app.reducedMotion} sendBurstKey={sendBurstKey}/>
  </form><div className="cMeta"><span id="composer-feedback" className="cmd">{waiting?'待审批 · 草稿可编辑':canSteer?'运行中 · 可追加文字':running?'运行中 · 草稿可编辑':'输入 / 调用命令'}</span>{undo&&app.draft===undo.result&&<button type="button" className="text-btn" onClick={()=>{app.setDraft(undo.original);setUndo(undefined);focusDraft();}}>撤回带入</button>}<button type="button" className="text-btn hm-scene-cycle" title="切换输入框灵动场景（悬停拨开，不遮挡打字）" onClick={()=>{const idx=COMPOSER_SCENE_OPTIONS.findIndex(o=>o.id===prefs.composerScene);const next=COMPOSER_SCENE_OPTIONS[(idx+1)%COMPOSER_SCENE_OPTIONS.length]!;if(saveV10Preferences({...prefs,composerScene:next.id}))setPrefs(p=>({...p,composerScene:next.id}));}}>场景：{COMPOSER_SCENE_OPTIONS.find(o=>o.id===prefs.composerScene)?.label??'关闭'}</button><span className="shortcut-hint">{prefs.enterSend?'Enter 发送 · Shift + Enter 换行':'Ctrl + Enter 发送'}</span></div></>}</div></section>}
  <dialog ref={menuNode} id="v10-session-actions" aria-labelledby="v10-session-actions-title" onCancel={e=>{e.preventDefault();closeMenu();}}><header className="modal-head"><div><h2 id="v10-session-actions-title">{menu==='rename'?'重命名会话':'会话操作'}</h2><p>{menu==='rename'?'不改变这份会话的引擎或历史。':s.title}</p></div><button type="button" className="iconbtn" aria-label="关闭" onClick={closeMenu}><Icon name="close" size={14}/></button></header><div className="modal-body">{menu==='rename'?<form className="modal-form" data-form="rename" onSubmit={e=>{e.preventDefault();void rename();}}><label className="field">会话名称<input name="title" value={title} maxLength={160} required onChange={e=>setTitle(e.target.value)}/></label><div className="modal-actions"><button type="button" className="btn subtle" onClick={closeMenu}>取消</button><button type="submit" className="btn primary" disabled={!title.trim()||busy}>保存名称</button></div></form>:<div className="p6-session-menu"><section className="p6-menu-cluster"><h3>继续工作</h3><div><Action label="侧聊" act="side-chat" icon="wave" klass="btn" run={()=>{closeMenu();choose({tab:'side-chat'});}}>侧聊</Action><Action label="分叉会话" act="work-fork" icon="git" klass="btn" run={()=>{closeMenu();app.go('work-fork',id);}}>分叉会话</Action><Action label="脱敏导出" act="work-export" icon="download" klass="btn" run={()=>{closeMenu();app.go('work-export',id);}}>脱敏导出</Action><Action label={focused?'退出专注阅读':'专注阅读'} act="relay-focus" icon="focus" klass="btn" run={()=>{closeMenu();setFocused(o=>!o);}}>{focused?'退出专注阅读':'专注阅读'}</Action></div></section><section className="p6-menu-cluster"><h3>整理记录</h3><div><Action label={app.pinned.has(id)?'取消置顶':'置顶会话'} act="pin-session" icon="pin" klass="btn" run={()=>{closeMenu();void app.togglePin(id);}}>{app.pinned.has(id)?'取消置顶':'置顶会话'}</Action><Action label="重命名会话" act="rename" icon="paper" klass="btn" run={()=>{setTitle(s.title);setMenu('rename');}}>重命名会话</Action><Action label="复制完整对话 (Markdown)" act="copy-transcript" icon="copy" klass="btn" run={()=>{closeMenu();void copyTranscript();}}>复制对话 MD</Action><Action label={archived?'恢复到项目栏':'归档会话'} act="archive-toggle" icon="history" klass="btn" disabled={running||waiting||!app.connected||busy} run={()=>{setMenu(undefined);menuNode.current?.close();void archive();}}>{archived?'恢复到项目栏':'归档会话'}</Action><Action label="彻底删除会话" act="delete-session" icon="close" klass="btn danger" disabled={running||waiting||!app.connected||busy||!app.deleteSession} run={()=>{setMenu(undefined);menuNode.current?.close();void remove();}}>彻底删除会话</Action><Action label="查看会话档案" act="archive-detail" icon="paper" klass="btn" run={()=>{closeMenu();app.go('archive-detail',id);}}>查看会话档案</Action></div></section><section className="p6-menu-cluster"><h3>会话标签</h3><div className="hm-tag-editor">{allTagChoices.map(tag=>{const activeTag=currentTags.includes(tag);return <button key={tag} type="button" className={`hm-tag-chip${activeTag?' is-active':''}`} aria-pressed={activeTag} onClick={()=>setSessionTags(toggleSessionTag(id,tag))}>#{tag}</button>;})}</div><form className="hm-tag-add-form" onSubmit={e=>{e.preventDefault();if(!customTag.trim())return;setSessionTags(toggleSessionTag(id,customTag));setCustomTag('');}}><input type="text" aria-label="自定义会话标签" placeholder="添加自定义标签…" maxLength={20} value={customTag} onChange={e=>setCustomTag(e.target.value)}/><button type="submit" className="btn subtle" disabled={!customTag.trim()}>添加</button></form></section></div>}</div></dialog>
  <dialog ref={tplDialog} id="v10-room-templates" aria-labelledby="v10-tpl-title" onCancel={e=>{e.preventDefault();setTemplatesOpen(false);}}>
   <header className="modal-head"><div><h2 id="v10-tpl-title">提示词模板库</h2><p>选择模板并填写变量插槽，自动带入当前草稿。</p></div><button type="button" className="iconbtn" aria-label="关闭模板选择" onClick={()=>setTemplatesOpen(false)}><Icon name="close" size={14}/></button></header>
   <div className="modal-body"><PromptLibrary app={app} mode="picker" onInsert={(rendered,tplTitle)=>{
    const original=app.draft;
    draftsFor(app,rendered);
    setUndo({original,result:original?(original+'\n'+rendered).slice(0,256_000):rendered});
    setTemplatesOpen(false);
    app.notify('已填入模板：'+tplTitle,'ok');
    focusDraft();
   }}/></div>
  </dialog>
  <dialog ref={dialog} id="v10-room-attach" aria-labelledby="v10-attach-title" onCancel={e=>{e.preventDefault();closeAttach();}}>
   <header className="modal-head"><div><h2 id="v10-attach-title">添加上下文</h2><p>当前会话 · 选文件名预览，勾选可批量加入。</p></div><button type="button" className="iconbtn" aria-label="关闭" onClick={closeAttach}><Icon name="close" size={14}/></button></header>
   <div className="modal-body"><div className="p6-attachment">
    <div className="p6-attach-top"><span className="p6-annotation"><Icon name="folder" size={14}/> {w?.name??'当前工作区'}</span><div className="flex">{typeof window!=='undefined'&&(window as unknown as {harnessMateBridge?:{pickFiles?:()=>Promise<string[]>}}).harnessMateBridge?.pickFiles&&<button type="button" className="btn primary" disabled={busy||!app.attachLocalPaths} onClick={()=>{const pick=(window as unknown as {harnessMateBridge?:{pickFiles?:()=>Promise<string[]>}}).harnessMateBridge?.pickFiles;if(!pick||!app.attachLocalPaths)return;void pick().then(async(picked)=>{if(!picked.length)return;const count=await app.attachLocalPaths!(picked);if(count>0){app.notify(`已引用 ${count} 个本地文件（未复制文件内容）`,'ok');closeAttach();focusDraft();}}).catch(err=>app.notify(humanError(err),'error'));}}>选择本地文件（不复制）</button>}<button type="button" className="btn subtle" onClick={()=>files.current?.click()} disabled={busy}>选取本机图片</button></div></div>
    {app.attachLocalPaths&&<div className="inline-form hm-local-ref-form"><input type="text" aria-label="输入本地文件或目录绝对路径" placeholder="输入本地文件或目录绝对路径（仅引用路径，不复制）" value={attachLocalPath} onChange={e=>setAttachLocalPath(e.target.value)} onKeyDown={e=>{if(e.key==='Enter'){e.preventDefault();const p=attachLocalPath.trim();if(!p||busy)return;void app.attachLocalPaths!([p]).then((n)=>{if(n>0){setAttachLocalPath('');app.notify('已添加本地路径引用（未复制文件内容）','ok');closeAttach();focusDraft();}});}}}/><button type="button" className="btn" disabled={busy||!attachLocalPath.trim()} onClick={()=>{const p=attachLocalPath.trim();if(!p)return;void app.attachLocalPaths!([p]).then((n)=>{if(n>0){setAttachLocalPath('');app.notify('已添加本地路径引用（未复制文件内容）','ok');closeAttach();focusDraft();}});}}>引用路径</button></div>}
    <label className="search p6-attach-search"><Icon name="search" size={15}/><input autoFocus type="search" id="p6-attach-filter" aria-label="搜索可加入的文件" placeholder="按文件名或路径查找" value={attachQ} onChange={e=>{setAttachQ(e.target.value);setAttachPreview(undefined);}}/></label>
    <div className="p6-attach-grid"><div id="p6-attach-list">{listed.map(({relativePath:p})=>{const basename=p.split(/[\\/]/).at(-1)??p,added=attached(p),active=previewPath===p;return <div className={'p6-attach-row'+(active?' selected':'')} key={p}><label className="p6-check-file" title={added?'已在上下文':'选中这个文件'}><input type="checkbox" aria-label={'选中 '+p} checked={added||attachChosen.includes(p)} disabled={busy||added} onChange={e=>{const checked=e.currentTarget.checked;setAttachChosen(prev=>checked?[...prev,p].slice(0,10):prev.filter(x=>x!==p));}}/></label><button type="button" className="p6-file-peek" onClick={()=>setAttachPreview(p)} aria-pressed={active} aria-label={'预览 '+p}><span><Icon name={basename.endsWith('.md')?'paper':'terminal'} size={14}/></span><span><strong>{basename}</strong><small>{p.slice(0,p.length-basename.length)||'项目根目录'}</small></span></button><button type="button" className="iconbtn p6-one-attach" disabled={added||busy} aria-label={'加入 '+p} onClick={()=>void withAttachments([p])}><Icon name={added?'check':'plus'} size={16}/></button></div>;})}{!listed.length&&<p className="aside-note" role="status">{attachFiles.error||(!attachFiles.data?'正在列出文件…':'没有找到文件')}</p>}</div>
     <div id="p6-attach-preview"><div className="p6-attach-preview-file">{previewPath?<><div className="p6-code-head"><Icon name="paper" size={14}/><strong>{previewPath.split(/[\\/]/).at(-1)}</strong><span className={'badge'+(attached(previewPath)?' good':'')}>{attached(previewPath)?'已加入':preview.data?.file.truncated?'截断预览':'工作区预览'}</span></div>{preview.data?<FileView key={preview.url} result={preview.data} attachment/>:<p className="aside-note" role="status">{preview.error??'正在获取预览…'}</p>}</>:<p className="aside-note">点文件名预览，或勾选一次加入多项。</p>}</div></div>
    </div><div id="p6-attach-foot" className="p6-attach-foot"><span className="p6-attach-count">{attachChosen.length?'已选 '+attachChosen.length+' 项':'未选择文件'}</span><div className="flex"><button className="btn subtle" type="button" onClick={closeAttach}>取消</button><button className="btn primary" type="button" disabled={!attachChosen.length||busy} onClick={()=>void withAttachments(attachChosen,true)}><Icon name="plus" size={14}/> {attachChosen.length?'加入所选 '+attachChosen.length+' 项':'加入所选'}</button></div></div>
   </div></div></dialog>
 </main>{view&&<><button type="button" className="scrim" tabIndex={-1} aria-label="关闭侧栏浮层" onClick={closed}/><RoomInspector app={{...app,session:current}} bridge={bridge} inspectorSlots={inspectorSlots} activity={isSessionRunning?cursorActivity(app.events,id,liveActivity):''} autoLaunch={autoLaunch} view={view} choose={choose} close={closed} marks={noted} jump={jump} openFile={file} onTasksChanged={()=>setLedgerRevision(revision=>revision+1)}/></>}</FileLinkContext.Provider>;
}

import type { HarnessInfo, HarnessModelInfo, PermissionMode, ReasoningEffort, Session } from '@harnessmate/protocol';
import { HandoffHistory, HandoffPreview } from './HandoffPanel';
import { AtelierSelect } from './AtelierSelect';
import { ReasoningEffortSchema } from '@harnessmate/protocol';
import { formatCliModelFallbackLabel } from './engine-profiles';
import { EngineLogo, ModelLogo } from './brand-icons';
import { Empty, Icon } from './blue-ui';
import { useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode } from 'react';
import type { DeskApp } from './desk-types';
import { readV10Preferences } from "./tools-preferences";
import { canEditTurnOptions, getServiceTierDescriptor } from './turn-options';

type Kind = 'model' | 'effort' | 'engine' | 'context' | 'recipes' | 'new';
const widths: Record<Kind, number> = { model: 264, effort: 264, engine: 340, context: 446, recipes: 462, new: 555 };
const pctFormat = new Intl.NumberFormat('zh-CN');
const href = (s: Session) => `/api/v1/sessions/${encodeURIComponent(s.id)}`;

const depth: Partial<Record<ReasoningEffort, readonly [string, string, string, number]>> = {
  none: ['无','无额外推理','按引擎的无额外推理模式执行。',0],
  disabled: ['关闭','无额外推理','关闭额外推理选项。',0],
  low: ['低','快查 / 小改','定位一个问题、解释一处代码，或完成范围明确的小调整。',1],
  medium: ['中','日常开发','适合大多数实现与复核任务，在推理与响应之间取平衡。',2],
  high: ['高','多文件分析','需要跨模块理解、比较修法，或认真验证多个边界的工作。',3],
  xhigh: ['极高','深度推敲','用于复杂排障和设计推演。',4],
  max: ['最高','深度推敲','用于复杂排障和设计推演。实际耗时仍取决于引擎与请求。',4],
  ultra: ['超高','深度推敲','启用引擎明确提供的超高档。',4],
};
function depthInfo(v: ReasoningEffort | null | undefined) {
  return v && depth[v] || ['默认','由 CLI 决定','采用当前引擎默认档。',0] as const;
}
const LEGACY_EFFORT_SUFFIX_RE = /^(.+)-(none|disabled|low|medium|high|xhigh|max|ultra)$/i;
function splitLegacyEffortModel(modelId: string | null | undefined): { baseId: string; effort: ReasoningEffort } | null {
  if (!modelId) return null;
  const m = LEGACY_EFFORT_SUFFIX_RE.exec(modelId.trim());
  if (!m) return null;
  const parsed = ReasoningEffortSchema.safeParse(m[2]!.toLowerCase());
  return parsed.success && m[1]?.trim() ? { baseId: m[1].trim(), effort: parsed.data } : null;
}
function resolveModelEntry(models: readonly HarnessModelInfo[] | undefined, modelId: string | null | undefined): HarnessModelInfo | undefined {
  if (!models?.length || !modelId) return undefined;
  const exact = models.find(m => m.id === modelId);
  if (exact) return exact;
  const split = splitLegacyEffortModel(modelId);
  return split ? models.find(m => m.id === split.baseId) : undefined;
}
function effectiveSessionEffort(h: HarnessInfo | undefined, s: Session): ReasoningEffort | null {
  if (s.reasoningEffort) return s.reasoningEffort;
  const exact = h?.models.find(m => m.id === s.model);
  if (!exact) {
    const split = splitLegacyEffortModel(s.model);
    if (split && resolveModelEntry(h?.models, s.model)) return split.effort;
  }
  return resolveModelEntry(h?.models, s.model ?? h?.defaultModelId)?.defaultEffort ?? null;
}
export function getActualEfforts(h: HarnessInfo | undefined, model: string | null | undefined) {
  if (!h) return [];
  const entry = resolveModelEntry(h.models, model ?? h.defaultModelId);
  if (entry?.supportedEfforts?.length) return [...new Set(entry.supportedEfforts)];
  for (const d of h.optionDescriptors ?? h.capabilitiesV2?.optionDescriptors ?? []) {
    if (d.kind === 'select' && ['reasoningEffort','reasoning_effort','thought_level','effort'].includes(d.key)) {
      return [...new Set(d.options.flatMap(({ value }) => {
        const normalized = value.trim().toLowerCase() === 'off' ? 'none' : value;
        const parsed = ReasoningEffortSchema.safeParse(normalized);
        return parsed.success ? [parsed.data] : [];
      }))];
    }
  }
  return [...new Set(h.capabilities?.reasoningEfforts ?? [])];
}
function hasAmbiguousModelNames(models: readonly HarnessModelInfo[]) {
  const seen = new Set<string>();
  for (const m of models) {
    const label = (m.displayName || m.id).trim().toLowerCase();
    if (seen.has(label)) return true;
    seen.add(label);
  }
  return false;
}
const isReady = (h: HarnessInfo | undefined) => h?.health === 'ready';
const health = (h: HarnessInfo) => ({ ready: '就绪', unavailable: '未就绪', unauthenticated: '需要登录', degraded: '探测异常' })[h.health];
function EngineIcon({h, size=15}: {h?: Pick<HarnessInfo,'kind'> & { id?: string }; size?: number}) {
  return <EngineLogo kind={h?.kind} id={h?.id} size={size} />;
}
type EffortTier = 'default' | 'none' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';
function effortTier(v: ReasoningEffort | null | undefined): EffortTier {
  if (!v) return 'default';
  if (v === 'none' || v === 'disabled') return 'none';
  if (v === 'low') return 'low';
  if (v === 'medium') return 'medium';
  if (v === 'high') return 'high';
  if (v === 'xhigh') return 'xhigh';
  return 'max';
}
const SLIDER_PARTICLES: ReadonlyArray<{
  y: number;
  size: number;
  dur: number;
  delay: number;
  drift: number;
  layer: 1 | 2 | 3;
  streak?: boolean;
}> = [
  // Layer 1 (sparse calm core — active from low+)
  { y: 34, size: 3.0, dur: 1.00, delay: -0.20, drift: -5, layer: 1 },
  { y: 66, size: 2.5, dur: 1.18, delay: -1.10, drift: 4, layer: 1 },
  { y: 22, size: 3.4, dur: 0.92, delay: -2.05, drift: 6, layer: 1 },
  { y: 52, size: 2.2, dur: 1.28, delay: -0.65, drift: -3, layer: 1 },
  { y: 78, size: 2.8, dur: 1.06, delay: -1.60, drift: -5, layer: 1 },
  // Layer 2 (steady current — active from medium+)
  { y: 42, size: 2.4, dur: 0.86, delay: -0.42, drift: 5, layer: 2, streak: true },
  { y: 20, size: 2.2, dur: 1.12, delay: -1.35, drift: 4, layer: 2 },
  { y: 60, size: 3.2, dur: 0.94, delay: -2.40, drift: -6, layer: 2, streak: true },
  { y: 76, size: 2.0, dur: 1.22, delay: -0.88, drift: -3, layer: 2 },
  { y: 48, size: 2.8, dur: 0.80, delay: -1.92, drift: 4, layer: 2 },
  // Layer 3 (dense starfield & plasma streaks — active from high/xhigh/max)
  { y: 28, size: 2.6, dur: 0.74, delay: -0.15, drift: 6, layer: 3, streak: true },
  { y: 68, size: 3.0, dur: 0.90, delay: -1.02, drift: -5, layer: 3 },
  { y: 16, size: 2.0, dur: 1.08, delay: -1.78, drift: 5, layer: 3 },
  { y: 56, size: 2.4, dur: 0.70, delay: -2.28, drift: -4, layer: 3, streak: true },
  { y: 84, size: 2.6, dur: 0.96, delay: -0.52, drift: -6, layer: 3 },
  { y: 38, size: 3.6, dur: 0.78, delay: -1.48, drift: 3, layer: 3 },
  { y: 62, size: 2.0, dur: 0.66, delay: -0.32, drift: 5, layer: 3, streak: true },
  { y: 26, size: 2.8, dur: 0.84, delay: -2.12, drift: -4, layer: 3 },
];

function EffortBolt({ size = 16 }: { size?: number }) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} className="hm-effort-bolt" aria-hidden="true" focusable="false">
      <path d="M13.5 2.2 5.2 13.4h5.6l-1.3 8.4L18.8 10.6h-5.6l1.3-8.4z" fill="currentColor" />
    </svg>
  );
}
function Meter({v, cls=''}:{v?: ReasoningEffort | null; cls?:string}) {
  return <span className={`p7-effort-meter ${cls}`} aria-hidden="true">
    {[1,2,3,4].map(n=><i key={n} className={n <= depthInfo(v)[3] ? 'lit' : undefined}/>)}
  </span>;
}
function RecipeStamp({size=16}:{size?:number}) {
  return <svg viewBox="0 0 24 24" width={size} height={size} aria-hidden="true"><path d="M4 7h16M4 12h16M4 17h16M9 5v4m6 1v4m-5 1v4"/></svg>;
}
function currentModel(h:HarnessInfo|undefined, model:string|null|undefined) {
  const target = model ?? h?.defaultModelId;
  return resolveModelEntry(h?.models, target)?.displayName ?? formatCliModelFallbackLabel(target);
}
function formatCtxShort(tokens?: number) {
  if (!tokens || !Number.isFinite(tokens) || tokens <= 0) return '';
  if (tokens >= 1_000_000) {
    const m = tokens / 1_000_000;
    return Math.abs(m - Math.round(m)) < 0.06 ? `${Math.round(m)}M` : `${m.toFixed(1)}M`;
  }
  return tokens >= 1000 ? `${Math.round(tokens / 1000)}K` : String(tokens);
}
function modelVisual(m:HarnessModelInfo) {
  const ctx = formatCtxShort(m.contextWindow);
  const tag = m.group ?? (m.isDefault ? '默认' : '可用');
  const glyph = /reason|thinking|pro|astra|opus|v4/i.test(m.id) ? 'nodes' : /mini|flash|luna|haiku|turbo/i.test(m.id) ? 'spark' : 'stack';
  const ctxNote = m.contextWindow ? `上下文窗口 ${pctFormat.format(m.contextWindow)} tokens。` : '';
  return {tag, ctx, glyph, explanation:`${m.description ?? '使用当前引擎提供的此模型，仅影响后续消息。'}${ctxNote ? ' ' + ctxNote : ''}`};
}
function HeadHelp({children,keys=true}:{children:ReactNode;keys?:boolean}) {
  return <footer className="p7-picker-foot"><span><Icon name="shield" size={13}/>{children}</span>
    {keys && <span className="p7-keys"><kbd>↑</kbd><kbd>↓</kbd><kbd>Enter</kbd></span>}</footer>;
}

function KeyboardList<T>({items, value, label, className, onChange, render, setPurpose, optionLabel}:{
  items: readonly T[]; value: number; label: string; className: string; onChange:(item:T)=>void;
  render:(item:T,index:number,selected:boolean)=>ReactNode; setPurpose?:(item:T|undefined)=>void; optionLabel?:(item:T)=>string;
}) {
  const id=useId();
  const root=useRef<HTMLDivElement>(null);
  const [hot,setHot]=useState<number|undefined>();
  const selected=Math.max(0,Math.min(items.length-1,hot ?? value));
  const point=(i:number, scroll=false)=>{
    setHot(i);
    setPurpose?.(items[i]);
    if(scroll) root.current?.querySelectorAll('[role=option]')[i]?.scrollIntoView({block:'nearest'});
  };
  const key=(e:KeyboardEvent<HTMLDivElement>)=>{
    if (!items.length || e.nativeEvent.isComposing) return;
    let next:number|undefined;
    if(e.key==='ArrowDown')next=(selected+1)%items.length;
    if(e.key==='ArrowUp')next=(selected+items.length-1)%items.length;
    if(e.key==='Home')next=0;
    if(e.key==='End')next=items.length-1;
    if(next!==undefined){e.preventDefault();point(next,true);}
    else if(e.key==='Enter'||e.key===' '){e.preventDefault();const item=items[selected];if(item!==undefined)onChange(item);}
  };
  return <div ref={root} data-initial role="listbox" aria-label={label} tabIndex={0}
    className={`p7-optionlist ${className}`} aria-activedescendant={items.length ? `${id}-${selected}` : undefined}
    onKeyDown={key} onPointerLeave={()=>{setHot(undefined);setPurpose?.(items[value]);}}>
    {items.map((item,i)=><button key={i} id={`${id}-${i}`} type="button" className={`p7-select-option ${className==='p7-model-list'?'model-option':'effort-option'}${selected===i?' is-hot':''}`}
      tabIndex={-1} role="option" aria-label={optionLabel?.(item)} aria-selected={i===value} onPointerMove={()=>point(i)} onClick={()=>onChange(item)}>{render(item,i,i===value)}</button>)}
  </div>;
}

function PositionDialog({kind,title,description,anchor,onClose,children}:{
  kind:Kind; title:string; description?:string; anchor?:HTMLElement|null; onClose:()=>void; children:ReactNode;
}) {
  const id=useId();
  const node=useRef<HTMLDialogElement>(null);
  const closed=useRef(false);
  const close=()=>{if(closed.current)return;closed.current=true;node.current?.close();onClose();};
  useLayoutEffect(()=>{
    const dialog=node.current;
    if(!dialog) return;
    closed.current=false;
    const pos=()=>{
      if(kind==='new')return;
      const rect=anchor?.getBoundingClientRect();
      const w=Math.min(window.innerWidth-16,widths[kind]);
      const narrow=window.innerWidth<=590;
      const up=narrow || !rect || rect.top >= window.innerHeight-rect.bottom;
      const offset=narrow ? 8 : Math.max(8,Math.min(Math.round(up ? window.innerHeight-(rect?.top ?? window.innerHeight)+8 : (rect?.bottom ?? 0)+8),Math.max(8,window.innerHeight-190)));
      const x=narrow ? kind==='model'?Math.round((window.innerWidth-w)/2):8 :
        Math.max(8,Math.min(Math.round(rect?.left ?? (window.innerWidth-w)/2),window.innerWidth-w-8));
      dialog.style.setProperty('--p7-w',`${w}px`);
      dialog.style.setProperty('--p7-left',`${x}px`);
      dialog.style.setProperty('--p7-offset',`${offset}px`);
      dialog.dataset.p7Pos=up?'up':'down';
    };
    pos();
    dialog.showModal();
    const frame=requestAnimationFrame(()=>dialog.querySelector<HTMLElement>('[data-initial]')?.focus({preventScroll:true}));
    window.addEventListener('resize',pos,{passive:true});
    return ()=>{cancelAnimationFrame(frame);window.removeEventListener('resize',pos);if(dialog.open){closed.current=true;dialog.close();}};
  },[kind,anchor]);
  return <dialog ref={node} id="modal" className={`m-menu${kind==='model'||kind==='effort'||kind==='engine'?' hm-unified-pop':''}`} aria-labelledby={`${id}-title`} aria-describedby={description?`${id}-desc`:undefined}
    data-picker={kind} onCancel={e=>{e.preventDefault();close();}} onClick={e=>{
      if(e.target!==e.currentTarget)return;
      const r=e.currentTarget.getBoundingClientRect();
      if(e.clientX<r.left||e.clientX>r.right||e.clientY<r.top||e.clientY>r.bottom)close();
    }}>
    {kind==='model'||kind==='effort'||kind==='engine'
      ? <h2 id={`${id}-title`} className="hm-sr-only">{title}</h2>
      : <header className="modal-head"><div><h2 id={`${id}-title`}>{title}</h2>{description&&<p id={`${id}-desc`}>{description}</p>}</div>
          <button type="button" className="iconbtn" aria-label="关闭" onClick={close}><Icon name="close" size={15}/></button></header>}
    <div className="modal-body">{children}</div>
  </dialog>;
}

function isMutable(app: DeskApp, s:Session|null) {
  return !!s && app.connected && s.importMode!=='mirror' && (s.status==='idle'||s.status==='error');
}
function triggerProps(app:DeskApp, kind:Kind, disabled=false) {
  return { type:'button' as const, disabled, 'aria-haspopup':'dialog' as const,
    'aria-controls':'modal', 'aria-expanded':app.dialog?.kind===kind,
    onClick:(ev:React.MouseEvent<HTMLButtonElement>)=>app.openDialog(kind,{anchor:ev.currentTarget}) };
}

export function realContextParts(app:Pick<DeskApp,'events'|'draft'|'draftAttachments'|'eventsMore'|'session'>) {
  const events=app.events.filter(e=>e.sessionId===app.session?.id);
  const msg=events.filter(e=> e.type==='message.user'||e.type==='message.assistant.completed').length;
  const hand=events.filter(e=>e.type==='session.harness_switched'||e.type==='handoff.snapshot'||e.type==='session.forked').length;
  const files=app.draftAttachments;
  const chars=Array.from(app.draft).length;
  return [
    {id:'messages',label:'历史消息',value:msg,desc:app.eventsMore?'当前已加载的消息':'已加载的用户消息与完整回复'},
    {id:'handoff',label:'会话事件',value:hand,desc:'已加载的接力、分支和引擎切换记录'},
    {id:'files',label:'待发送附件',value:files.length,desc:files.length?`${files.length} 个待发送文件`:'暂无附加文件'},
    {id:'draft',label:'未发送草稿',value:chars?1:0,desc:chars?`${chars} 个字符`:'尚未起草'},
  ];
}
type Part=ReturnType<typeof realContextParts>[number];
function matchedContext(app: DeskApp) {
  const c=app.verifiedContext, s=app.session;
  if(!c||!s||c.harnessId!==s.harnessId||c.nativeSessionId!==s.nativeSessionId||c.requestedModel!==s.model||(c.actualModel??null)!==(s.actualModel??null)
    || !Number.isSafeInteger(c.contextTokens) || !Number.isSafeInteger(c.modelContextWindow) || c.contextTokens<0 || c.modelContextWindow<=0) return null;
  return c;
}
function Ring({parts, snapshot,large=false}:{parts:readonly Part[];snapshot:ReturnType<typeof matchedContext>;large?:boolean}) {
  const c=2*Math.PI*17, nonzero=parts.filter(p=>p.value>0),total=nonzero.reduce((sum,p)=>sum+p.value,0);
  let start=0;
  const percent=snapshot?Math.round(snapshot.contextTokens/snapshot.modelContextWindow*100):null;
  return <span className={`p9-ring${large?' p9-ring-lg':''}`} aria-hidden="true"><svg viewBox="0 0 44 44" focusable="false">
    <circle className="p9-track" cx="22" cy="22" r="17"/>
    <g transform="rotate(-90 22 22)">{percent!==null
      ? <circle className="p9-arc messages" cx="22" cy="22" r="17" strokeDasharray={`${c*Math.min(100,percent)/100} ${c}`}/>
      : nonzero.map(row=>{
        const full=c*row.value/total,len=Math.max(0,full-(nonzero.length>1?2.2:0)),offset=start;start+=full;
        return <circle key={row.id} className={`p9-arc ${row.id}`} cx="22" cy="22" r="17" strokeDasharray={`${len} ${c-len}`} strokeDashoffset={-offset}/>;
      })}</g>
  </svg><span>{percent!==null?`${percent}%`:!large&&total>99?'99+':total}</span></span>;
}
export function ComposerControls({app}:{app:DeskApp}) {
  const s=app.session;
  if(!s)return null;
  const h=app.harnesses.find(item=>item.id===s.harnessId);
  const activeEffort=effectiveSessionEffort(h,s), effort=depthInfo(activeEffort)[0];
  const hasEfforts=getActualEfforts(h,s.model).length>0;
  const model=currentModel(h,s.model), engine=h?.displayName??s.harnessId, locked=!isMutable(app,s);
  const activeModelEntry=resolveModelEntry(h?.models,s.model??h?.defaultModelId);
  const combinedLabel=hasEfforts?`${model} · ${effort}`:model;
  const expanded=app.dialog?.kind==='model'||app.dialog?.kind==='effort';
  return <>
    <div className="enginebar p7-enginebar" aria-label="发送参数">
      <button {...triggerProps(app,'engine',locked)} id="live-engine" className="switch-mini p7-live-engine" aria-label={`切换引擎：${engine}`} title="切换引擎，不丢会话">
        <EngineIcon h={h} size={14}/><span className="switch-text">{engine}</span><span className="p9-short-engine" aria-hidden="true">{h?.presentation?.shortLabel??(h?.kind==='agy'?'AGY':engine)}</span><Icon name="down" size={11}/>
      </button>
      <button {...triggerProps(app,'model',locked||!h)} id="live-model" className="p7-live-choice hm-live-combo"
        data-value={model} data-effort={effort} data-tier={effortTier(activeEffort)} aria-expanded={expanded}
        aria-label={hasEfforts?`当前模型与思考强度：${combinedLabel}`:`当前模型：${model}`}
        aria-description={combinedLabel} title={hasEfforts?`模型：${model} · 思考强度：${effort}`:`当前模型：${model}`}>
        <ModelLogo model={activeModelEntry??model} fallbackKind={h?.kind} fallbackId={h?.id} size={14}/>
        <span className="p9-full-model">{model}</span>
        {hasEfforts&&<>
          <span className="hm-live-sep" aria-hidden="true"/>
          <span className="hm-live-effort-chip" data-tier={effortTier(activeEffort)}>
            <Meter v={activeEffort}/><span>{effort}</span>
          </span>
        </>}
        <svg className="p10-model-chevron" aria-hidden="true" viewBox="0 0 12 12"><path d="m2.5 4.5 3.5 3 3.5-3"/></svg>
      </button>
    </div>
    <button {...triggerProps(app,'recipes',locked)} id="p8-recipes-open" className="iconbtn p8-recipes-open" title="常用配置：一起选引擎、模型和思考强度"
      aria-label="常用配置"><RecipeStamp/><span>常用配置</span></button>

  </>;
}

export function ContextControl({app}:{app:DeskApp}) {
  if(!app.session)return null;
  const parts=realContextParts(app), snapshot=matchedContext(app), total=parts.reduce((sum,row)=>sum+row.value,0);
  const h=app.harnesses.find(item=>item.id===app.session?.harnessId);
  const activeModel=h?.models.find(m=>m.id===(app.session?.model??h.defaultModelId));
  const defaultWin=activeModel?.contextWindow;
  const contextLabel=snapshot
    ? `${pctFormat.format(snapshot.contextTokens)} / ${pctFormat.format(snapshot.modelContextWindow)} tokens`
    : defaultWin
      ? `本页 ${total} 项记录 · 模型默认上下文 ${pctFormat.format(defaultWin)} tokens`
      : `本页 ${total} 项记录，不代表 Token 用量`;
  return <button {...triggerProps(app,'context')} id="p9-context-open" className="p9-context-button iconbtn" data-count={total}
      aria-label="查看当前上下文" aria-description={contextLabel} title={`当前上下文 · ${contextLabel}`}><Ring parts={parts} snapshot={snapshot}/></button>;
}

function UnifiedModelEffortDialog({app,s,h,initialShowModels}:{app:DeskApp;s:Session;h:HarnessInfo;initialShowModels:boolean}) {
  const [catalog,setCatalog]=useState<{models:HarnessModelInfo[];defaultModelId?:string|null}>();
  const inFlight=useRef(false);
  const [busy,setBusy]=useState(false);
  const [refreshing,setRefreshing]=useState(false);
  const [query,setQuery]=useState('');
  const [search,setSearch]=useState(false);
  const [showModels,setShowModels]=useState(initialShowModels);
  const [dragIndex,setDragIndex]=useState<number|null>(null);
  const draggingRef=useRef(false);

  useEffect(()=>{
    const ctrl=new AbortController();
    void app.api.get<{models:HarnessModelInfo[]; defaultModelId?:string|null; harnessInstanceId:string}>(`${href(s)}/model-candidates`,ctrl.signal)
      .then(data=>{if(!ctrl.signal.aborted&&data.harnessInstanceId===s.harnessId)setCatalog(data);})
      .catch(()=>{});
    return ()=>ctrl.abort();
  },[s.id,s.harnessId,app.api]);

  const refreshModels=async ()=>{
    if(refreshing||!app.connected)return;
    setRefreshing(true);
    try{
      const data=await app.api.get<{models:HarnessModelInfo[]; defaultModelId?:string|null; harnessInstanceId:string}>(`${href(s)}/model-candidates?refresh=1`);
      if(data.harnessInstanceId===s.harnessId)setCatalog(data);
    }catch(error){app.notify(error instanceof Error?error.message:'刷新模型失败。','error');}
    finally{setRefreshing(false);}
  };

  const models=catalog?.models??h.models, def=catalog?catalog.defaultModelId:h.defaultModelId;
  const resolvedEntry=resolveModelEntry(models,s.model??def);
  const resolvedId=resolvedEntry?.id??s.model??def;
  const activeModelName=resolvedEntry?.displayName??formatCliModelFallbackLabel(s.model??def);
  const showGroup=hasAmbiguousModelNames(models);
  const filtered=models.filter(m=>!query.trim()||`${m.displayName}\n${m.id}\n${m.group??''}`.toLowerCase().includes(query.trim().toLowerCase()));
  const selectedModelIdx=filtered.findIndex(m=>m.id===resolvedId);

  const efforts=getActualEfforts({...h,models},resolvedId);
  const activeEffort=effectiveSessionEffort({...h,models},s);
  const committedIdx=activeEffort?Math.max(0,efforts.indexOf(activeEffort)):0;
  const shownIdx=dragIndex!==null?Math.max(0,Math.min(efforts.length-1,dragIndex)):committedIdx;
  const shownEffort=efforts[shownIdx]??activeEffort;
  const [effortLabel,effortHint]=depthInfo(shownEffort);
  const tier=effortTier(shownEffort);
  const fillRatio=efforts.length<=1?(efforts.length===1?1:0):shownIdx/(efforts.length-1);
  const atMax=efforts.length>0&&shownIdx===efforts.length-1;
  const serviceTierDesc=getServiceTierDescriptor(h);
  const supportsFast=Boolean(serviceTierDesc?.options.some(o=>o.value==='fast'));
  const rawServiceTier=app.turnOptionDrafts?.serviceTier??serviceTierDesc?.defaultValue??'default';
  const isFast=supportsFast&&String(rawServiceTier)==='fast';
  const canToggleFast=supportsFast&&canEditTurnOptions(s,app.connected);
  const fastHint=!supportsFast
    ? `${effortHint} · 当前引擎（${h.displayName}）暂不支持 Fast 加速档`
    : isFast
      ? 'Fast 极速模式已开启（点击切回标准速度档）'
      : '点击开启 Fast 极速模式（加快响应，可能增加用量）';
  const toggleFast=()=>{
    if(!supportsFast){
      app.notify(`当前引擎（${h.displayName}）暂不支持 Fast 加速档；仅支持该参数的引擎（如 Codex）可真实切换。`,'info');
      return;
    }
    if(!canToggleFast){
      app.notify('当前会话状态暂不可切换速度档，请待空闲后重试。','info');
      return;
    }
    const nextTier=isFast?'default':'fast';
    app.setTurnOption?.('serviceTier',nextTier);
    app.notify(
      nextTier==='fast'
        ? '已开启 Fast 极速模式（下一轮生效，将加快响应并可能增加用量）。'
        : '已切回 Standard 标准速度档（下一轮生效）。',
      'ok',
    );
  };
  const normalizeModelPatch=resolvedEntry&&s.model&&resolvedEntry.id!==s.model?{model:resolvedEntry.id}:{};

  const applyModel=async (m:HarnessModelInfo|null)=>{
    if(inFlight.current||!isMutable(app,app.session)||app.session?.harnessId!==h.id||app.session.id!==s.id)return;
    inFlight.current=true;setBusy(true);
    const allowed=getActualEfforts({...h,models},m?.id??def);
    try{
      await app.api.request(href(s),{method:'PATCH',body:{model:m?.id??null,...(s.reasoningEffort&&allowed.length&&!allowed.includes(s.reasoningEffort)?{reasoningEffort:m?.defaultEffort??null}:{})}});
      app.closeDialog();await app.refresh();app.notify('后续消息将使用所选模型。','ok');
    }catch(error){app.notify(error instanceof Error?error.message:'模型切换失败。','error');}
    finally{inFlight.current=false;setBusy(false);}
  };

  const applyEffort=async (v:ReasoningEffort)=>{
    if(inFlight.current||!isMutable(app,app.session)||app.session?.id!==s.id||app.session.harnessId!==h.id)return;
    if(v===activeEffort&&!Object.keys(normalizeModelPatch).length)return;
    inFlight.current=true;setBusy(true);
    try{
      await app.api.request(href(s),{method:'PATCH',body:{...normalizeModelPatch,reasoningEffort:v}});
      await app.refresh();
      app.notify(`后续消息设为「${depthInfo(v)[0]}」思考强度。`,'ok');
    }catch(error){app.notify(error instanceof Error?error.message:'思考档切换失败。','error');}
    finally{inFlight.current=false;setBusy(false);setDragIndex(null);}
  };

  const toggleInfinity=()=>{
    if(!efforts.length||busy)return;
    if(atMax){
      const fallback=resolvedEntry?.defaultEffort&&efforts.includes(resolvedEntry.defaultEffort)&&resolvedEntry.defaultEffort!==efforts[efforts.length-1]
        ? resolvedEntry.defaultEffort
        : efforts[0]!;
      void applyEffort(fallback);
    }else{
      void applyEffort(efforts[efforts.length-1]!);
    }
  };

  const listOpen=showModels||efforts.length===0;

  return <div className="hm-me-shell" data-tier={tier} data-fast={isFast?'true':'false'}>
    <section className="hm-me-card" aria-label="思考强度与当前模型">
      <div className="hm-me-top">
        <button
          type="button"
          className={`hm-me-bolt-wrap${isFast?' is-fast':''}`}
          data-tier={tier}
          data-fast={isFast?'true':'false'}
          data-fast-supported={supportsFast?'true':'false'}
          aria-pressed={isFast}
          aria-disabled={!canToggleFast}
          aria-label={isFast?'关闭 Fast 极速模式':'开启 Fast 极速模式'}
          title={fastHint}
          onClick={toggleFast}
        >
          <EffortBolt size={14}/>
        </button>
        <strong className="hm-me-level" data-tier={tier} aria-live="polite">{effortLabel}</strong>
        <button type="button" className="hm-me-close" aria-label="关闭" onClick={app.closeDialog}><Icon name="close" size={12}/></button>
      </div>

      <button type="button" className="hm-me-model-trigger" aria-expanded={listOpen} onClick={()=>setShowModels(v=>!v)}>
        <ModelLogo model={resolvedEntry??resolvedId} fallbackKind={h.kind} fallbackId={h.id} size={14}/>
        <span className="hm-me-model-name">{activeModelName}</span>
        <span className={`hm-me-caret${listOpen?' is-open':''}`} aria-hidden="true"><Icon name="chevron" size={11}/></span>
      </button>

      {efforts.length>0?(
        <div className="hm-me-slider-row">
          <div
            className="hm-effort-slider"
            data-tier={tier}
            data-fast={isFast?'true':'false'}
            data-dragging={dragIndex!==null?'true':'false'}
            style={{'--fill-ratio':String(fillRatio)} as CSSProperties}
          >
            <div className="hm-slider-track" aria-hidden="true">
              {efforts.map((ev,i)=>{
                const pct=efforts.length<=1?1:i/(efforts.length-1);
                return <span key={ev} className={`hm-slider-dot${i<=shownIdx?' is-passed':''}`} style={{left:`calc(13px + (100% - 26px) * ${pct})`}}/>;
              })}
              <div className="hm-slider-fill" data-tier={tier} data-fast={isFast?'true':'false'}>
                <span className="hm-slider-ribbon r1"/>
                <span className="hm-slider-ribbon r2"/>
                <span className="hm-slider-stars">
                  {SLIDER_PARTICLES.map((p,i)=>(
                    <i
                      key={i}
                      className={`p-l${p.layer}${p.streak?' p-streak':''}`}
                      style={{
                        '--py':`${p.y}%`,
                        '--ps':`${p.size}px`,
                        '--pd':String(p.dur),
                        '--pdelay':`${p.delay}s`,
                        '--pdrift':`${p.drift}px`,
                      } as CSSProperties}
                    />
                  ))}
                </span>
                <span className="hm-slider-sheen"/>
                <span className="hm-slider-core-glow"/>
              </div>
              <span className="hm-slider-thumb" data-tier={tier}/>
            </div>
            <input
              type="range"
              data-initial={!initialShowModels?true:undefined}
              className="hm-slider-input"
              aria-label="思考强度滑块"
              aria-valuetext={`${effortLabel} · ${effortHint}`}
              min={0}
              max={Math.max(0,efforts.length-1)}
              step={1}
              value={shownIdx}
              disabled={busy||efforts.length<=1}
              onPointerDown={()=>{draggingRef.current=true;}}
              onChange={e=>{
                const nextIdx=Number(e.currentTarget.value);
                setDragIndex(nextIdx);
                if(!draggingRef.current){
                  const next=efforts[nextIdx];
                  if(next)void applyEffort(next);
                }
              }}
              onPointerUp={e=>{
                draggingRef.current=false;
                const next=efforts[Number(e.currentTarget.value)];
                if(next)void applyEffort(next);
                else setDragIndex(null);
              }}
              onPointerCancel={()=>{draggingRef.current=false;setDragIndex(null);}}
              onKeyUp={e=>{
                if(['ArrowLeft','ArrowRight','Home','End'].includes(e.key)){
                  const next=efforts[Number(e.currentTarget.value)];
                  if(next)void applyEffort(next);
                }
              }}
            />
          </div>
          <button
            type="button"
            className={`hm-me-max-btn${atMax?' is-active':''}`}
            data-tier={tier}
            disabled={busy||efforts.length<=1}
            title={atMax?`当前已是最高档（${effortLabel}），点击回到默认/低档`:`切至最高档（${depthInfo(efforts[efforts.length-1])[0]}）`}
            aria-label={atMax?'回到默认思考强度':'切至最高思考强度'}
            aria-pressed={atMax}
            onClick={toggleInfinity}
          >∞</button>
        </div>
      ):(
        <p className="hm-me-no-effort">当前模型使用引擎默认思考强度</p>
      )}
    </section>

    {listOpen&&(
      <section className="hm-me-dropdown" aria-label="选择模型">
        <div className="hm-me-dd-head">
          <span>选择模型</span>
          <span className="hm-me-dd-tools">
            <button className="hm-me-tool-btn" type="button" disabled={refreshing||!app.connected} aria-label="刷新模型" title="重新探测可用模型" onClick={()=>void refreshModels()}><Icon name="refresh" size={12}/></button>
            <button className="hm-me-tool-btn" type="button" aria-expanded={search} aria-label="搜索模型" title="搜索模型" onClick={()=>{setSearch(v=>!v);setQuery('');}}><Icon name="search" size={12}/></button>
          </span>
        </div>
        {search&&<label className="search hm-me-search"><Icon name="search" size={12}/><input autoFocus type="search" aria-label="搜索模型" placeholder="按名称、ID 或分组筛选…" value={query} onChange={e=>setQuery(e.target.value)}/></label>}
        {filtered.length?(
          <KeyboardList
            items={filtered}
            value={selectedModelIdx}
            label={`${h.displayName} 可用模型`}
            className="p7-model-list hm-me-model-list"
            optionLabel={m=>showGroup&&m.group?`${m.displayName} (${m.group})`:m.displayName}
            onChange={m=>void applyModel(m)}
            render={(m,_,on)=>{
              const {ctx}=modelVisual(m);
              return <span className="hm-me-option-row">
                <ModelLogo model={m} fallbackKind={h.kind} fallbackId={h.id} size={15}/>
                <span className="hm-me-option-text">
                  <strong>{m.displayName}</strong>
                  {(showGroup&&m.group||ctx)&&<small>{[showGroup?m.group:'',ctx].filter(Boolean).join(' · ')}</small>}
                </span>
                {on&&<span className="hm-me-check" aria-hidden="true"><Icon name="check" size={13}/></span>}
              </span>;
            }}
          />
        ):<p className="hm-me-empty">{query?'没有匹配的模型。':'当前引擎未返回模型列表。'}</p>}
        <div className="hm-me-dd-foot">
          <span className="hm-me-engine-tag"><EngineLogo kind={h.kind} id={h.id} size={12}/><span>{h.displayName} · {models.length}</span></span>
          <button type="button" className="text-btn hm-me-reset" disabled={busy||!s.model} onClick={()=>void applyModel(null)}>恢复默认</button>
        </div>
      </section>
    )}
  </div>;
}

interface Recipe { id:string; name:string; harnessId:string; model:string|null; effort:ReasoningEffort|null }
const recipesKey='hm.v10.html-native.recipes';
function readRecipes():Recipe[] {
  try {
    const values=JSON.parse(localStorage.getItem(recipesKey)??'[]') as unknown;
    return Array.isArray(values)?values.filter((r):r is Recipe=>r&&typeof r.id==='string'&&typeof r.name==='string'&&r.name.length<=26
      &&typeof r.harnessId==='string'&&(r.model===null||typeof r.model==='string')&&(r.effort===null||ReasoningEffortSchema.safeParse(r.effort).success)).slice(0,12):[];
  }catch{return [];}
}
function recipeFits(item:Recipe,h?:HarnessInfo) {
  return !!h && (item.model===null||h.models.some(m=>m.id===item.model))
    && (item.effort===null||getActualEfforts(h,item.model).includes(item.effort));
}
interface Choice { harnessId:string; model:string|null; effort:ReasoningEffort|null }
function defaultChoice(h?:HarnessInfo,preset?:Recipe):Choice {
  if(!h)return {harnessId:'',model:null,effort:null};
  if(preset&&recipeFits(preset,h))return {harnessId:h.id,model:preset.model,effort:preset.effort};
  const model=h.models.find(m=>m.id===h.defaultModelId);
  const effort=model?.defaultEffort;
  return {harnessId:h.id,model:model?.id??null,effort:effort&&getActualEfforts(h,model?.id).includes(effort)?effort:null};
}
function EnginePicks({title,list,value,onChange,busy}:{title:string;list:readonly HarnessInfo[];value:string;onChange:(h:HarnessInfo)=>void;busy:boolean}) {
  const id=useId();
  const ordered=[...list].sort((a,b)=>Number(isReady(b))-Number(isReady(a)));
  return <fieldset className="p7-control p7-engine-control" disabled={busy}><legend>{title}</legend>
    <div className="p7-engine-cards">{ordered.map(h=><label className="p7-engine-card" key={h.id} title={h.healthMessage??health(h)} data-engine={h.kind}>
      <input type="radio" name={`${id}-engine`} value={h.id} aria-label={h.displayName} checked={h.id===value} disabled={!isReady(h)} onChange={()=>onChange(h)}/>
      <span className="p7-card-main"><EngineIcon h={h}/><span><strong>{h.displayName}</strong><small>{health(h)}</small></span><span className="p7-engine-seal" aria-hidden="true"><Icon name="check" size={13}/></span></span>
    </label>)}</div>{!ordered.length&&<p>暂无其他引擎。</p>}</fieldset>;
}
function SettingsPicks({h,pick,onChange,busy}:{h?:HarnessInfo;pick:Choice;onChange:(p:Choice)=>void;busy:boolean}) {
  const id=useId(), models=h?.models??[], efforts=getActualEfforts(h,pick.model), showGroup=hasAmbiguousModelNames(models);
  return <div className="p7-switch-settings">
    <fieldset className="p7-control p7-model-radio-group" aria-label="模型" disabled={busy||!h}><legend>模型</legend>
      <div className="p7-radio-lines">
        {models.map(m=>{
          const {ctx}=modelVisual(m);
          return <label className="p7-model-radio" key={m.id} data-model={m.id}><input type="radio" name={`${id}-model`} value={m.id} aria-label={showGroup&&m.group?`${m.displayName} (${m.group})`:m.displayName}
            checked={m.id===pick.model} onChange={()=>onChange({...pick,model:m.id,effort:m.defaultEffort??null})}/>
            <span className="p7-radio-main"><ModelLogo model={m} fallbackKind={h?.kind} fallbackId={h?.id} size={15}/><span><strong>{m.displayName}</strong>{(showGroup&&m.group||ctx)&&<span className="p7-model-meta-row">{showGroup&&m.group&&<small className="p7-model-group">{m.group}</small>}{ctx&&<small className="p7-model-ctx">{ctx}</small>}</span>}</span>{m.id===h?.defaultModelId&&<small className="p7-model-default">默认</small>}<span className="p7-radio-tick" aria-hidden="true"><Icon name="check" size={13}/></span></span>
          </label>;
        })}
        {!models.length||!h?.defaultModelId||!models.some(m=>m.id===h.defaultModelId)?<label className="p7-model-radio">
          <input type="radio" name={`${id}-model`} checked={pick.model===null} aria-label="CLI 默认模型" onChange={()=>onChange({...pick,model:null,effort:null})}/>
          <span className="p7-radio-main"><Icon name="stack" size={14}/><span><strong>CLI 默认模型</strong></span><span className="p7-radio-tick" aria-hidden="true"><Icon name="check" size={13}/></span></span></label>:null}
      </div>
    </fieldset>
    <fieldset className="p7-control p7-reason-control" aria-label="思考强度" disabled={busy||!h}><legend>思考强度</legend>
      <div className="p7-mini-efforts">{efforts.map(v=><label key={v}><input type="radio" name={`${id}-reason`} value={v}
        aria-label={depthInfo(v)[0]} checked={v===pick.effort} onChange={()=>onChange({...pick,effort:v})}/>
        <span><Meter v={v}/><strong>{depthInfo(v)[0]}</strong></span></label>)}</div>
      <p className="p7-reason-hint">{depthInfo(pick.effort)[1]}</p>
    </fieldset>
  </div>;
}
function EngineDialog({app,s,preset}:{app:DeskApp;s:Session;preset?:Recipe}) {
  const list=app.harnesses.filter(h=>h.id!==s.harnessId), origin=app.harnesses.find(h=>h.id===s.harnessId);
  const ordered=[...list].sort((a,b)=>Number(isReady(b))-Number(isReady(a)));
  const initialTarget=ordered.find(h=>h.id===preset?.harnessId&&isReady(h))??ordered.find(isReady);
  const [targetId,setTargetId]=useState<string>(initialTarget?.id??'');
  const [search,setSearch]=useState(false);
  const [query,setQuery]=useState('');
  const [sync,setSync]=useState<'auto'|'delta_only'|'full_ledger'>('auto');
  const [busy,setBusy]=useState(false);
  const applying=useRef(false);
  const modesId=useId();
  const target=ordered.find(h=>h.id===targetId);
  const filtered=ordered.filter(h=>!query.trim()||`${h.displayName}\n${h.id}\n${h.kind}`.toLowerCase().includes(query.trim().toLowerCase()));
  const usePreset=Boolean(preset&&target&&preset.harnessId===target.id&&recipeFits(preset,target));

  return <form className="hm-me-shell hm-eng-shell" onSubmit={async e=>{
    e.preventDefault();
    if(applying.current||!target||!isReady(target)||!isMutable(app,app.session)||s.id!==app.session?.id||s.harnessId!==app.session.harnessId)return;
    applying.current=true;setBusy(true);
    const targetModel=usePreset?preset!.model:(target.defaultModelId??null);
    const rawEffort=usePreset?preset!.effort:null;
    const reasoningEffort=rawEffort&&getActualEfforts(target,targetModel).includes(rawEffort)?rawEffort:null;
    try{
      await app.api.request(`${href(s)}/switch-harness`,{method:'POST',body:{targetHarnessId:target.id,...(usePreset?{targetModel,reasoningEffort}:{}),syncMode:sync}});
      app.closeDialog();await app.refresh();app.notify('已切换引擎，发送下一条消息时交接。','ok');
    }catch(error){app.notify(error instanceof Error?error.message:'切换引擎失败。','error');}
    finally{applying.current=false;setBusy(false);}
  }}>
    <section className="hm-me-card hm-eng-head-card" aria-label="切换引擎">
      <div className="hm-eng-head-bar">
        <strong>切换引擎</strong>
        <button type="button" className="hm-me-close" aria-label="关闭" onClick={app.closeDialog}><Icon name="close" size={12}/></button>
      </div>
      <div className="hm-eng-transfer">
        <span className="hm-eng-end">
          <EngineIcon h={origin} size={14}/>
          <span title={origin?.displayName??s.harnessId}>{origin?.displayName??s.harnessId}</span>
        </span>
        <span className="hm-eng-arrow" aria-hidden="true"><Icon name="switch" size={12}/></span>
        <span className="hm-eng-end is-target">
          <EngineIcon h={target} size={14}/>
          <strong title={target?.displayName??'待选择'}>{target?.displayName??'待选择'}</strong>
        </span>
      </div>
      <p className="hm-eng-subhint">
        {preset
          ? <>套用配置：<strong>{preset.name}</strong> · 确认后生效</>
          : '保留会话与草稿 · 切换后自动使用目标引擎默认模型'}
      </p>
    </section>

    <section className="hm-me-dropdown hm-eng-dropdown" aria-label="目标引擎列表">
      <div className="hm-me-dd-head">
        <span>选择引擎 · {ordered.length}</span>
        <span className="hm-me-dd-tools">
          <button className="hm-me-tool-btn" type="button" aria-expanded={search} aria-label="搜索引擎" title="搜索引擎" onClick={()=>{setSearch(v=>!v);setQuery('');}}><Icon name="search" size={12}/></button>
        </span>
      </div>
      {search&&<label className="search hm-me-search"><Icon name="search" size={12}/><input autoFocus type="search" aria-label="搜索引擎" placeholder="按名称或 ID 筛选…" value={query} onChange={e=>setQuery(e.target.value)}/></label>}
      {filtered.length?(
        <div className="hm-me-model-list hm-eng-list" role="radiogroup" aria-label="目标引擎" data-initial>
          {filtered.map(h=>{
            const ok=isReady(h);
            const selected=h.id===targetId;
            return <button
              key={h.id}
              type="button"
              role="radio"
              aria-checked={selected}
              disabled={busy||!ok}
              title={h.healthMessage??health(h)}
              data-engine={h.kind}
              className={`hm-eng-option${selected?' is-selected':''}${!ok?' is-disabled':''}`}
              onClick={()=>setTargetId(h.id)}
            >
              <EngineIcon h={h} size={15}/>
              <span className="hm-me-option-text">
                <strong>{h.displayName}</strong>
                <small className={ok?'hm-eng-ok':'hm-eng-off'}>{ok?'就绪':health(h)}</small>
              </span>
              {selected&&<span className="hm-me-check" aria-hidden="true"><Icon name="check" size={13}/></span>}
            </button>;
          })}
        </div>
      ):<p className="hm-me-empty">{query?'没有匹配的引擎。':'暂无其他引擎。'}</p>}

      <div className="hm-eng-sync">
        <div className="hm-eng-sync-seg" role="radiogroup" aria-label="上下文交接方式">
          {([
            ['auto','智能交接'],
            ['delta_only','仅增量同步'],
          ] as const).map(([value,label])=><label key={value} className={`hm-eng-sync-pill${sync===value?' is-active':''}`}>
            <input type="radio" name={modesId} checked={sync===value} disabled={busy} onChange={()=>setSync(value)}/>
            <span>{label}</span>
          </label>)}
        </div>
        <details className="hm-eng-adv">
          <summary>高级交接</summary>
          <label className="hm-eng-adv-opt">
            <input type="radio" name={modesId} checked={sync==='full_ledger'} disabled={busy} onChange={()=>setSync('full_ledger')}/>
            <span>下次重发账本和最近对话</span>
          </label>
        </details>
        <small>{sync==='auto'?'优先恢复原会话，缺少绑定时重建上下文。':sync==='delta_only'?'按上次同步位置补齐，缺少绑定时从头整理。':'成功后恢复智能交接。长历史仍受窗口限制。'}</small>
        <HandoffPreview app={app} session={s} target={targetId} mode={sync}/>
      </div>

      <div className="hm-eng-actions">
        <button type="button" className="btn subtle" onClick={app.closeDialog}>取消</button>
        <button type="submit" className="btn primary" disabled={busy||!target||!isReady(target)||!isMutable(app,s)}>{busy?'正在切换…':'确认切换'}</button>
      </div>
    </section>
  </form>;
}
const permissionLabels:Record<PermissionMode,string>={
  manual:'手动审批',plan:'规划模式',accept_edits:'接受编辑（命令需审批）',auto:'自动审批（含普通命令）',
};

export function PermissionPicker({app,busy,onBusy}:{app:DeskApp;busy:boolean;onBusy:(value:boolean)=>void}) {
  const s=app.session;
  const h=app.harnesses.find(entry=>entry.id===s?.harnessId);
  if(!s)return null;
  const modes=h?.capabilities.permissionModes??[];
  async function change(mode:PermissionMode) {
    if(!s||!isMutable(app,s)||busy||!modes.includes(mode)||mode===s.permissionMode)return;
    if(!await app.confirm('修改会话权限',s.title+' 将切换到「'+permissionLabels[mode]+'」。'+
      (mode==='auto'?'普通命令和编辑可自动执行，高风险操作仍需审阅。':mode==='accept_edits'?'允许普通文件编辑，Shell 命令仍需审批。':'后续操作按新策略执行。')))return;
    onBusy(true);
    try {
      const result=await app.api.request<{session:Session}>(href(s),{method:'PATCH',body:{permissionMode:mode}});
      if(result.session.permissionMode!==mode)throw Error('服务未确认权限变更，请刷新。');
      await app.refresh();app.notify('权限已更新','ok');
    }catch(e){app.notify(e instanceof Error?e.message:'权限更新失败','error');}
    finally{onBusy(false);}
  }
  return <AtelierSelect className="desk-permission" aria-label="会话权限模式" title="会话权限模式" value={s.permissionMode}
    disabled={!modes.length||busy||!isMutable(app,s)}
    onChange={e=>{const mode=modes.find(m=>m===e.target.value);if(mode)void change(mode);}}>
    {[...new Set([s.permissionMode,...modes])].map(m=><option key={m} value={m}>{permissionLabels[m]??m}</option>)}
  </AtelierSelect>;
}

function NewDialog({app,payload}:{app:DeskApp;payload?:Record<string,unknown>}) {
  const preference=readV10Preferences().defaultEngine;
  const preset=typeof payload?.harnessId==='string'?payload.harnessId:typeof payload?.engine==='string'?payload.engine:null;
  const [selection,setSelection]=useState<Choice>();
  const pick=selection??defaultChoice(app.harnesses.find(h=>h.id===(preset??preference)&&isReady(h))
    ??app.harnesses.find(h=>h.id===preference&&isReady(h))??app.harnesses.find(isReady));
  const selectedWs=typeof payload?.workspaceId==='string'?payload.workspaceId:typeof payload?.space==='string'?payload.space:null;
  const knownWs=app.workspaces.find(w=>w.id===selectedWs)??app.workspace??app.workspaces[0];
  const [workspaceId,setWorkspace]=useState(knownWs?.id??'');
  const [title,setTitle]=useState('');
  const [busy,setBusy]=useState(false);
  const applying=useRef(false);
  const h=app.harnesses.find(e=>e.id===pick.harnessId);
  const [mode,setMode]=useState<PermissionMode>();
  const modes=h?.capabilities.permissionModes??[];
  const validMode=!mode||modes.includes(mode);
  const [isolate,setIsolate]=useState(false);
  const [branch,setBranch]=useState('');
  const git=app.workspaces.find(w=>w.id===workspaceId)?.isGitRepo;
  return <form className="modal-form" onSubmit={async e=>{
    e.preventDefault();
    if(applying.current||!validMode||!app.connected||!app.workspaces.some(w=>w.id===workspaceId)||!h||!isReady(h)||!title.trim())return;
    applying.current=true;setBusy(true);
    try {
      const {session}=await app.api.request<{session:Session}>('/api/v1/sessions',{method:'POST',body:{
        workspaceId,harnessId:h.id,title:title.trim(),model:pick.model,
        ...(mode?{permissionMode:mode}:{}),
        ...(git&&isolate?{createWorktree:true,worktreeBranch:branch.trim()||undefined}:{}),
        reasoningEffort:pick.effort&&getActualEfforts(h,pick.model).includes(pick.effort)?pick.effort:null,
      }});
      app.closeDialog();await app.refresh();app.openSession(session.id);app.notify('已创建会话。','ok');
    }catch(error){app.notify(error instanceof Error?error.message:'创建会话失败。','error');}
    finally{applying.current=false;setBusy(false);}
  }}>
    <label className="field p7-new-name">会话名称<input required name="title" maxLength={80} placeholder="例如：整理回归测试" data-initial
      value={title} onChange={e=>setTitle(e.target.value)}/></label>
    {app.workspaces.length>0?<label className="field">工作区<AtelierSelect value={workspaceId} onChange={e=>{setWorkspace(e.target.value);setIsolate(false);setBranch('');}} disabled={busy}>
      {app.workspaces.map(w=><option key={w.id} value={w.id}>{w.name}</option>)}</AtelierSelect></label>:<p>请先添加工作区。</p>}
    <EnginePicks title="选择引擎" list={app.harnesses} value={pick.harnessId} onChange={e=>{setSelection(defaultChoice(e));setMode(undefined);}} busy={busy}/>
    {!app.harnesses.some(isReady)&&<div className="desk-clear" role="status">
      <span>暂无就绪引擎</span><button type="button" className="text-btn" onClick={()=>void app.refresh()}>刷新</button>
      <button type="button" className="text-btn" onClick={()=>app.go('connect')}>管理引擎</button>
    </div>}
    <SettingsPicks h={h} pick={pick} onChange={setSelection} busy={busy}/>
    {modes.length>0&&<label className="field">权限策略
      <AtelierSelect disabled={busy} value={mode??''} onChange={e=>setMode(modes.find(m=>m===e.target.value))}>
        <option value="">使用服务默认策略</option>
        {modes.map(m=><option key={m} value={m}>{permissionLabels[m]}</option>)}
      </AtelierSelect>
      {mode==='auto'&&<small>自动审批可能允许引擎直接执行操作，请确认项目可信。</small>}
    </label>}
    {!validMode&&<p role="alert">引擎权限选项已更改，请重新选择。</p>}
    {git&&<label className="desk-check"><input type="checkbox" disabled={busy} checked={isolate}
      onChange={e=>setIsolate(e.target.checked)}/>创建独立 Git 工作树</label>}
    {git&&isolate&&<label className="field">新分支名<input value={branch} disabled={busy}
      placeholder="留空自动生成分支名" onChange={e=>setBranch(e.target.value)}/></label>}
    <div className="modal-actions"><button type="button" className="btn subtle" onClick={app.closeDialog}>取消</button>
      <button type="submit" className="btn primary" disabled={busy||!validMode||!app.connected||!workspaceId||!isReady(h)||!title.trim()}>{busy?'正在创建…':'创建会话'}</button></div>
  </form>;
}

function RecipesDialog({app,s,h,anchor}:{app:DeskApp;s:Session;h?:HarnessInfo;anchor?:HTMLElement|null}) {
  const [items,setItems]=useState(readRecipes);
  const [name,setName]=useState('');
  const [editing,setEditing]=useState<string|null>(null);
  const [removed,setRemoved]=useState<Recipe>();
  const [busy,setBusy]=useState(false);
  const title=currentModel(h,s.model);
  const same=(r:Recipe)=>r.harnessId===s.harnessId&&r.model===s.model&&r.effort===s.reasoningEffort;
  const persist=(next:Recipe[])=>{
    try{localStorage.setItem(recipesKey,JSON.stringify(next));setItems(next);return true;}
    catch{app.notify('无法保存本地常用配置。','error');return false;}
  };
  return <>
    <div className="p8-current-recipe" tabIndex={-1} data-initial><span className="p8-current-mark"><RecipeStamp size={20}/></span><div>
      <span className="p8-recipe-annotation">LIVE / 当前配置</span><strong>{title}</strong><span className="p8-recipe-meta"><span>{h?.displayName??s.harnessId}</span><i aria-hidden="true">·</i><span className="p8-recipe-depth"><Meter v={s.reasoningEffort}/>{depthInfo(s.reasoningEffort)[0]}</span></span>
    </div></div>
    <div className="p8-recipe-heading"><strong>已保存</strong><span>{items.length} 套</span></div>
    <div className="p8-recipe-list">
      {!items.length&&<Empty icon="stack" title="还没有常用配置" description="存下当前参数，以后可以一起切换。"/>}
      {items.map(r=>{
        const target=app.harnesses.find(e=>e.id===r.harnessId), active=same(r), cross=r.harnessId!==s.harnessId;
        const available=recipeFits(r,target)&&(!cross||isReady(target));
        return <article className="p8-recipe" key={r.id} data-recipe={r.id}><span className="p8-bookplate"><RecipeStamp size={14}/></span>
          <div className="p8-recipe-copy"><strong>{r.name}</strong><span className="p8-recipe-meta"><span>{target?.displayName??r.harnessId}</span><i aria-hidden="true">·</i>
            <span>{currentModel(target,r.model)}</span><i aria-hidden="true">·</i><span className="p8-recipe-depth"><Meter v={r.effort}/>{depthInfo(r.effort)[0]}</span></span></div>
          <div className="p8-recipe-actions">
            <button type="button" className="iconbtn" aria-label={`重命名 ${r.name}`} onClick={()=>{setEditing(r.id);setName(r.name);}}><Icon name="edit" size={15}/></button>
            <button type="button" className="iconbtn" aria-label={`删除 ${r.name}`} onClick={()=>{if(persist(items.filter(x=>x.id!==r.id))){setRemoved(r);if(editing===r.id){setEditing(null);setName('');}}}}><Icon name="trash" size={15}/></button>
            <button type="button" className={`btn ${active?'p8-using':cross?'':'primary'}`} disabled={active||busy||!available||!isMutable(app,s)}
              aria-label={`${active?'正在使用':'应用'} ${r.name}`} onClick={async()=>{
                if(active||busy||!available||!isMutable(app,app.session)||app.session?.id!==s.id||app.session.harnessId!==s.harnessId)return;
                if(cross){app.openDialog('engine',{anchor,preset:r});return;}
                setBusy(true);
                try{await app.api.request(href(s),{method:'PATCH',body:{model:r.model,reasoningEffort:r.effort}});app.closeDialog();await app.refresh();app.notify('配置已应用。','ok');}
                catch(error){app.notify(error instanceof Error?error.message:'无法应用配置。','error');}
                finally{setBusy(false);}
              }}>{active?'当前':!available?'不可用':cross?'确认切换':'应用'}</button>
          </div></article>;
      })}
    </div>
    {removed&&<div className="p8-recipe-recover" role="status"><span>已移除「{removed.name}」</span><button type="button" className="btn subtle"
      disabled={items.length>=12} onClick={()=>{if(persist([removed,...items]))setRemoved(undefined);}}><Icon name="back" size={13}/>撤销删除</button></div>}
    <form className="p8-save-recipe" onSubmit={e=>{
      e.preventDefault();
      if(editing){
        if(!name.trim())return;
        if(persist(items.map(r=>r.id===editing?{...r,name:name.trim().slice(0,26)}:r))){setEditing(null);setName('');app.notify('配置名称已保存。','ok');}
        return;
      }
      const duplicate=items.find(same);
      if(duplicate){app.notify(`已存为「${duplicate.name}」，没有重复添加。`);return;}
      if(items.length>=12){app.notify('最多保存 12 套配置。');return;}
      if(!h||!isMutable(app,s))return;
      const record:Recipe={id:crypto.randomUUID(),name:(name.trim()||`${title} / ${depthInfo(s.reasoningEffort)[0]}`).slice(0,26),
        harnessId:s.harnessId,model:s.model,effort:s.reasoningEffort};
      if(persist([record,...items])){setName('');app.notify('已存下这套配置。','ok');}
    }}>
      <label className="p8-name-field"><span>{editing?'配置新名称':<>配置名称 <small className="p8-optional">可留空</small></>}</span>
        <input name="name" aria-label={editing?'配置新名称':'配置名称'} maxLength={26} value={name} onChange={e=>setName(e.target.value)}
          placeholder={`${title} / ${depthInfo(s.reasoningEffort)[0]}`} required={!!editing}/></label>
      <div className="p8-save-actions">
        {editing&&<button type="button" className="btn subtle" onClick={()=>{setEditing(null);setName('');}}>取消编辑</button>}
        <button type="submit" className="btn primary" disabled={busy||(!editing&&(!h||!isMutable(app,s)))}>{editing?'保存名称':<><RecipeStamp size={14}/>保存配方</>}</button>
      </div>
    </form>
    <HeadHelp keys={false}>同引擎直接应用；换引擎仍需确认。</HeadHelp>
  </>;
}

function ContextDialog({app,s,h}:{app:DeskApp;s:Session;h?:HarnessInfo}) {
  const parts=realContextParts(app), snapshot=matchedContext(app), input=useRef<HTMLInputElement>(null);
  return <>
    <div className="p9-context-summary" data-initial tabIndex={-1}><Ring parts={parts} snapshot={snapshot} large/><div>
      <span className="p7-picker-meta">CONTEXT / {snapshot?'当前原生会话':'本页记录'}</span><strong>{s.title}</strong><p>{app.workspace?.name??'工作区'} · {h?.displayName??s.harnessId}</p>
      {snapshot&&<p>{pctFormat.format(snapshot.contextTokens)} / {pctFormat.format(snapshot.modelContextWindow)} tokens</p>}
    </div></div>
    <dl className="p9-context-parts" aria-label="本地会话组成">{parts.map(p=><div key={p.id} data-p9-part={p.id}>
      <dt><span className={`p9-dot ${p.id}`} aria-hidden="true"/>{p.label}</dt><dd>{p.desc}</dd><dd className="p9-part-number" aria-label={`${p.value} 项`}>{p.value}</dd></div>)}</dl>
    <HandoffHistory app={app} session={s}/>
    <div className="p9-context-foot"><p><Icon name="shield" size={13}/><span>{snapshot?'圆环显示引擎的真实上下文占用。下方计数不代表 Token 或账号配额。':'只统计当前已加载的记录；引擎未提供可核验的 Token 占用与窗口。'}</span></p>
      {isMutable(app,s)&&<><button type="button" className="btn subtle p9-context-attach" onClick={()=>input.current?.click()}><Icon name="plus" size={14}/>添加图片</button>
        <input ref={input} type="file" accept="image/*" multiple hidden onChange={e=>{
          const files=Array.from(e.currentTarget.files??[]);e.currentTarget.value='';
          if(files.length)void app.attachFiles(files).then(app.closeDialog).catch(error=>app.notify(error instanceof Error?error.message:'添加图片失败。','error'));
        }}/></>}
    </div>
  </>;
}

export function ComposerDialogs({app}:{app:DeskApp}) {
  const d=app.dialog;
  const activeDialog=useRef(d);
  useLayoutEffect(()=>{activeDialog.current=d;},[d]);
  if(!d)return null;
  const kind=d.kind==='new_session'||d.kind==='new-session'?'new':d.kind;
  if(!Object.prototype.hasOwnProperty.call(widths,kind))return null;
  const s=app.session, h=app.harnesses.find(x=>x.id===s?.harnessId);
  const anchor=typeof HTMLElement!=='undefined'&&d.payload?.anchor instanceof HTMLElement?d.payload.anchor:undefined;
  const close=()=>{
    // A real backend write may finish after Escape and after another dialog opens.
    // Only this exact opening owns closing and restoring focus; its data refresh may still finish.
    if(activeDialog.current!==d)return;
    activeDialog.current=null;
    app.closeDialog();
    requestAnimationFrame(()=>{if(activeDialog.current===null&&anchor?.isConnected)anchor.focus({preventScroll:true});});
  };
  const props={app:{...app,closeDialog:close}};
  const copy:Record<Kind,[title:string,description?:string]>={
    model:['选择会话模型'],effort:['思考强度','按任务需要设定后续回复的推理档。'],
    engine:['切换引擎','保留这条会话、消息和草稿；确认前不切换。'],
    recipes:['常用配置','把常用的引擎、模型和思考档存作一套。'],
    context:['当前上下文',matchedContext(app)?'圆环显示已核验的上下文占用。':'圆环按本页记录分类，数字是已加载项目数。'],
    new:['新建会话',app.workspace?.name],
  };
  const body=kind==='new'?<NewDialog {...props} payload={d.payload}/>:
    !s?<p>请先打开会话。</p>:
    kind==='model'&&h?<UnifiedModelEffortDialog {...props} s={s} h={h} initialShowModels={true}/>:
    kind==='effort'&&h?<UnifiedModelEffortDialog {...props} s={s} h={h} initialShowModels={false}/>:
    kind==='engine'?<EngineDialog {...props} s={s} preset={d.payload?.preset as Recipe | undefined}/>:
    kind==='recipes'?<RecipesDialog {...props} s={s} h={h} anchor={anchor}/>:
    kind==='context'?<ContextDialog {...props} s={s} h={h}/>:<p>当前引擎未提供设置。</p>;
  const [title,description]=copy[kind as Kind];
  return <PositionDialog key={`${kind}/${s?.id??''}`} kind={kind as Kind} title={title}
    description={description} anchor={anchor} onClose={close}>{body}</PositionDialog>;
}

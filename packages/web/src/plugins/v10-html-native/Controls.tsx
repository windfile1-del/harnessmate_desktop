import type { HarnessInfo, HarnessModelInfo, PermissionMode, ReasoningEffort, Session } from '@harnessmate/protocol';
import { AtelierSelect } from './AtelierSelect';
import { ReasoningEffortSchema } from '@harnessmate/protocol';
import { formatCliModelFallbackLabel, getCliEngineVisual } from './engine-profiles';
import { Empty, Icon } from './blue-ui';
import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import type { DeskApp } from './desk-types';
import { readV10Preferences } from "./tools-preferences";

type Kind = 'model' | 'effort' | 'engine' | 'context' | 'recipes' | 'new';
const widths: Record<Kind, number> = { model: 310, effort: 388, engine: 498, context: 374, recipes: 462, new: 555 };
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
  const { icon, toneClass } = getCliEngineVisual(h?.kind, h?.id);
  return <span aria-hidden="true" className={`eng-icon ${toneClass}`} data-engine={h?.kind}><Icon name={icon} size={size}/></span>;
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
      const offset=narrow ? 8 : Math.max(8,Math.min(Math.round(up ? window.innerHeight-(rect?.top ?? window.innerHeight)+8 : (rect?.bottom ?? 0)+8),Math.max(8,window.innerHeight-245)));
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
  return <dialog ref={node} id="modal" className="m-menu" aria-labelledby={`${id}-title`} aria-describedby={description?`${id}-desc`:undefined}
    data-picker={kind} onCancel={e=>{e.preventDefault();close();}} onClick={e=>{
      if(e.target!==e.currentTarget)return;
      const r=e.currentTarget.getBoundingClientRect();
      if(e.clientX<r.left||e.clientX>r.right||e.clientY<r.top||e.clientY>r.bottom)close();
    }}>
    <header className="modal-head"><div><h2 id={`${id}-title`}>{title}</h2>{description&&<p id={`${id}-desc`}>{description}</p>}</div>
      <button type="button" className="iconbtn" aria-label="关闭" onClick={close}><Icon name="close" size={15}/></button></header>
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
  const model=currentModel(h,s.model), engine=h?.displayName??s.harnessId, locked=!isMutable(app,s);
  return <>
    <div className="enginebar p7-enginebar" aria-label="发送参数">
      <button {...triggerProps(app,'engine',locked)} id="live-engine" className="switch-mini p7-live-engine" aria-label={`切换引擎：${engine}`} title="切换引擎，不丢会话">
        <EngineIcon h={h}/><span className="switch-text">{engine}</span><span className="p9-short-engine" aria-hidden="true">{h?.presentation?.shortLabel??(h?.kind==='agy'?'AGY':engine)}</span><Icon name="down" size={11}/>
      </button>
      <button {...triggerProps(app,'model',locked||!h)} id="live-model" className="p7-live-choice" data-value={model} aria-label="当前模型" aria-description={model} title={`当前模型：${model}`}>
        <span className="p9-full-model">{model}</span><svg className="p10-model-chevron" aria-hidden="true" viewBox="0 0 12 12"><path d="m2.5 4.5 3.5 3 3.5-3"/></svg>
      </button>
      <button {...triggerProps(app,'effort',locked||!getActualEfforts(h,s.model).length)} id="live-reason" className="p7-live-choice p7-live-effort"
        data-value={effort} aria-label="当前推理档" aria-description={`思考强度：${effort}`} title={`思考强度：${effort}`}>
        <Meter v={activeEffort}/><span>{effort}</span><Icon name="down" size={11}/>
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

function ModelDialog({app,s,h}:{app:DeskApp;s:Session;h:HarnessInfo}) {
  const [catalog,setCatalog]=useState<{models:HarnessModelInfo[];defaultModelId?:string|null}>();
  const inFlight=useRef(false);
  const [purpose,setPurpose]=useState<HarnessModelInfo>();
  const [busy,setBusy]=useState(false);
  const [refreshing,setRefreshing]=useState(false);
  const [query,setQuery]=useState('');
  const [search,setSearch]=useState(false);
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
  const resolvedId=resolveModelEntry(models,s.model??def)?.id??s.model??def;
  const showGroup=hasAmbiguousModelNames(models);
  const filtered=models.filter(m=>!query.trim()||`${m.displayName}\n${m.id}\n${m.group??''}`.toLowerCase().includes(query.trim().toLowerCase()));
  const selected=filtered.findIndex(m=>m.id===resolvedId);
  const shown=purpose??filtered[selected]??filtered[0];
  const apply=async (m:HarnessModelInfo|null)=>{
    if(inFlight.current||!isMutable(app,app.session)||app.session?.harnessId!==h.id||app.session.id!==s.id)return;
    inFlight.current=true;setBusy(true);
    const allowed=getActualEfforts({...h,models},m?.id??def);
    try{
      await app.api.request(href(s),{method:'PATCH',body:{model:m?.id??null,...(s.reasoningEffort&&allowed.length&&!allowed.includes(s.reasoningEffort)?{reasoningEffort:m?.defaultEffort??null}:{})}});
      app.closeDialog();await app.refresh();app.notify('后续消息将使用所选模型。','ok');
    }catch(error){app.notify(error instanceof Error?error.message:'模型切换失败。','error');}
    finally{inFlight.current=false;setBusy(false);}
  };
  return <>
    <div className="p7-model-context p10-model-index"><div className="p7-model-current"><EngineIcon h={h}/><div><strong>{h.displayName}</strong><span className="p10-model-total">{models.length} 个</span></div></div>
      <span className="p7-assurance" style={{display:'flex',alignItems:'center',gap:4}}>仅后续消息
        <button className="text-btn" type="button" style={{minHeight:18,padding:1}} disabled={refreshing||!app.connected} aria-label="刷新模型" title="重新探测可用模型" onClick={()=>void refreshModels()}><Icon name="refresh" size={11}/></button>
        <button className="text-btn" type="button" style={{minHeight:18,padding:1}} aria-expanded={search} aria-label="搜索模型" onClick={()=>{setSearch(!search);setQuery('');setPurpose(undefined);}}><Icon name="search" size={11}/></button></span></div>
    {search&&<label className="search"><Icon name="search" size={12}/><input autoFocus type="search" aria-label="搜索模型" value={query} onChange={e=>{setQuery(e.target.value);setPurpose(undefined);}}/></label>}
    {filtered.length ? <KeyboardList items={filtered} value={selected} label={`${h.displayName} 可用模型`} className="p7-model-list"
      setPurpose={setPurpose} optionLabel={m=>showGroup&&m.group?`${m.displayName} (${m.group})`:m.displayName} onChange={m=>void apply(m)} render={(m,_,on)=>{
        const {glyph,tag,ctx}=modelVisual(m);
        const defTag=m.id===def?(showGroup&&m.group?`${m.group} · 默认`:'默认'):tag;
        const curTag=showGroup&&m.group?`${m.group} · 当前`:'当前';
        return <span className="p10-model-strip"><span className="p7-model-glyph"><Icon name={glyph} size={13}/></span><span className="p7-option-copy"><strong>{m.displayName}</strong>{ctx&&<small className="p7-model-ctx">{ctx}</small>}</span>
          <span className="p7-option-state">{on?<span className="p7-current-dot"><Icon name="check" size={10}/>{curTag}</span>:<span className="p7-alt-tag">{defTag}</span>}</span></span>;
      }}/> : <p>{query?'没有匹配的模型。':'当前引擎未返回模型列表。'}</p>}
    <div className="p10-model-purpose"><Icon name="circle" size={11}/><span>{shown?modelVisual(shown).explanation:'保留当前引擎设置。'}</span></div>
    <div className="p7-model-bottom"><button type="button" className="btn subtle p7-reset-model" disabled={busy||!s.model} onClick={()=>void apply(null)}><Icon name="back" size={12}/>恢复该引擎默认</button><span className="p10-model-hints"><kbd title="方向键移动，回车确认">↑ ↓ ↵</kbd></span></div>
  </>;
}

function EffortDialog({app,s,h}:{app:DeskApp;s:Session;h:HarnessInfo}) {
  const efforts=getActualEfforts(h,s.model), selected=effectiveSessionEffort(h,s);
  const inFlight=useRef(false);
  const info=depthInfo(selected), index=Math.max(0,info[3]-1);
  const resolvedBase=resolveModelEntry(h.models,s.model);
  const normalizeModelPatch=resolvedBase&&s.model&&resolvedBase.id!==s.model?{model:resolvedBase.id}:{};
  const select=async (v:ReasoningEffort)=>{
    if(inFlight.current||!isMutable(app,app.session)||app.session?.id!==s.id||app.session.harnessId!==h.id)return;
    inFlight.current=true;
    try{
      await app.api.request(href(s),{method:'PATCH',body:{...normalizeModelPatch,reasoningEffort:v}}); app.closeDialog();await app.refresh();
      app.notify(`后续消息设为「${depthInfo(v)[0]}」思考强度。`,'ok');
    }catch(error){app.notify(error instanceof Error?error.message:'思考档切换失败。','error');}
    finally{inFlight.current=false;}
  };
  return <>
    <div className="p7-effort-gauge"><div><span className="p7-picker-meta">DEPTH / {String(info[3]).padStart(2,'0')}</span><strong>{info[0]} · {info[1]}</strong></div>
      <svg viewBox="0 0 140 42" aria-hidden="true"><path d="M0 37h140M0 25h140M0 13h140" opacity=".25" strokeDasharray="2 4"/><path d="M1 37c22-2 36-7 48-14 13-8 35-12 90-18" className="gauge-slope"/><circle cx={[14,47,82,133][index]} cy={[35,24,13,6][index]} r="3.8" className="gauge-dot"/></svg>
    </div>
    <KeyboardList items={efforts} value={selected?efforts.indexOf(selected):-1} label="推理档位" className="p7-effort-list" optionLabel={v=>depthInfo(v)[0]} onChange={v=>void select(v)}
      render={(v,i,on)=>{
        const [name,hint,description]=depthInfo(v);
        return <><span className="p7-tier-mark">{String(i+1).padStart(2,'0')}</span><span className="p7-option-copy"><strong>{name} <small>{hint}</small></strong><span>{description}</span></span><Meter v={v} cls="p7-tier-meter"/><span className="p7-tier-check">{on&&<Icon name="check" size={15}/>}</span></>;
      }}/>
    <HeadHelp>当前会话设置，不表示实际费用或耗时。</HeadHelp>
  </>;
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
          const {glyph,ctx}=modelVisual(m);
          return <label className="p7-model-radio" key={m.id} data-model={m.id}><input type="radio" name={`${id}-model`} value={m.id} aria-label={showGroup&&m.group?`${m.displayName} (${m.group})`:m.displayName}
            checked={m.id===pick.model} onChange={()=>onChange({...pick,model:m.id,effort:m.defaultEffort??null})}/>
            <span className="p7-radio-main"><Icon name={glyph} size={14}/><span><strong>{m.displayName}</strong>{(showGroup&&m.group||ctx)&&<span className="p7-model-meta-row">{showGroup&&m.group&&<small className="p7-model-group">{m.group}</small>}{ctx&&<small className="p7-model-ctx">{ctx}</small>}</span>}</span>{m.id===h?.defaultModelId&&<small className="p7-model-default">默认</small>}<span className="p7-radio-tick" aria-hidden="true"><Icon name="check" size={13}/></span></span>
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
  const [pick,setPick]=useState(()=>defaultChoice(list.find(h=>h.id===preset?.harnessId&&isReady(h))??list.find(isReady),preset));
  const target=list.find(h=>h.id===pick.harnessId);
  const [sync,setSync]=useState<'auto'|'delta_only'|'full_ledger'>('auto');
  const [busy,setBusy]=useState(false);
  const applying=useRef(false);
  const modesId=useId();
  return <>
    {preset&&<div className="p8-recipe-ready"><Icon name="check" size={14}/><span>准备套用配置：<strong>{preset.name}</strong> · 确认后生效</span></div>}
    <div className="p7-engine-transfer">
      <div><EngineIcon h={origin}/><span><small>当前引擎</small><strong>{origin?.displayName??s.harnessId}</strong></span></div>
      <span className="p7-transfer-track" aria-hidden="true"><Icon name="switch" size={14}/></span>
      <div><EngineIcon h={target}/><span><small>下一个引擎</small><strong>{target?.displayName??'待选择'}</strong></span></div>
    </div>
    <form className="modal-form" onSubmit={async e=>{
      e.preventDefault();
      if(applying.current||!target||!isReady(target)||!isMutable(app,app.session)||s.id!==app.session?.id||s.harnessId!==app.session.harnessId)return;
      applying.current=true;setBusy(true);
      try{
        await app.api.request(`${href(s)}/switch-harness`,{method:'POST',body:{targetHarnessId:target.id,targetModel:pick.model,
          reasoningEffort:pick.effort&&getActualEfforts(target,pick.model).includes(pick.effort)?pick.effort:null,syncMode:sync}});
        app.closeDialog();await app.refresh();app.notify('已在当前会话切换引擎。','ok');
      }catch(error){app.notify(error instanceof Error?error.message:'切换引擎失败。','error');}
      finally{applying.current=false;setBusy(false);}
    }}>
      <EnginePicks title="目标引擎" list={list} value={pick.harnessId} busy={busy} onChange={h=>setPick(defaultChoice(h))}/>
      <SettingsPicks h={target} pick={pick} busy={busy} onChange={setPick}/>
      <fieldset className="p7-control p7-handoff" disabled={busy}><legend>怎样接着做？</legend>
        <div className="p7-handoff-options">{([
          ['auto','智能交接','按原生引擎支持的方式同步上下文。'],
          ['delta_only','仅增量同步','保留会话，只同步还没交接的轮次。'],
        ] as const).map(([value,title,description])=><label key={value} className="choice">
          <input type="radio" name={modesId} checked={sync===value} onChange={()=>setSync(value)}/><span><strong>{title}</strong><small>{description}</small></span>
        </label>)}</div>
        <details><summary className="text-btn">高级交接</summary><label className="choice"><input type="radio" name={modesId} checked={sync==='full_ledger'}
          onChange={()=>setSync('full_ledger')}/><span><strong>全量账本 + 最近窗口</strong><small>重新同步完整任务账本及最近上下文窗口。</small></span></label></details>
      </fieldset>
      <div className="modal-actions"><button type="button" className="btn subtle" onClick={app.closeDialog}>取消</button>
        <button type="submit" className="btn primary" disabled={busy||!target||!isReady(target)||!isMutable(app,s)}>{busy?'正在切换…':'确认切换'}</button></div>
    </form>
  </>;
}
const permissionLabels:Record<PermissionMode,string>={
  manual:'手动审批',plan:'规划模式',accept_edits:'接受编辑',auto:'自动审批',
};

export function PermissionPicker({app,busy,onBusy}:{app:DeskApp;busy:boolean;onBusy:(value:boolean)=>void}) {
  const s=app.session;
  const h=app.harnesses.find(entry=>entry.id===s?.harnessId);
  if(!s)return null;
  const modes=h?.capabilities.permissionModes??[];
  async function change(mode:PermissionMode) {
    if(!s||!isMutable(app,s)||busy||!modes.includes(mode)||mode===s.permissionMode)return;
    if(!await app.confirm('修改会话权限',s.title+' 将切换到「'+permissionLabels[mode]+'」。'+
      (mode==='auto'?'引擎可能直接执行操作，请确认项目可信。':'后续操作按新策略执行。')))return;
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
    {[...new Set([s.permissionMode,...modes])].map(m=><option key={m} value={m}>{permissionLabels[m]}</option>)}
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
  const anchor=d.payload?.anchor instanceof HTMLElement?d.payload.anchor:undefined;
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
    kind==='model'&&h?<ModelDialog {...props} s={s} h={h}/>:
    kind==='effort'&&h?<EffortDialog {...props} s={s} h={h}/>:
    kind==='engine'?<EngineDialog {...props} s={s} preset={d.payload?.preset as Recipe | undefined}/>:
    kind==='recipes'?<RecipesDialog {...props} s={s} h={h} anchor={anchor}/>:
    kind==='context'?<ContextDialog {...props} s={s} h={h}/>:<p>当前引擎未提供设置。</p>;
  const [title,description]=copy[kind as Kind];
  return <PositionDialog key={`${kind}/${s?.id??''}`} kind={kind as Kind} title={title}
    description={description} anchor={anchor} onClose={close}>{body}</PositionDialog>;
}

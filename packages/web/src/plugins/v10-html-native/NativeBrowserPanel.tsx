import type { DesktopViewFrame, DesktopViewInput, DesktopViewStatus } from '@harnessmate/plugin-api';
import type { InstalledPluginInfo } from '@harnessmate/protocol';
import { useEffect, useId, useRef, useState, type FormEvent, type KeyboardEvent, type MouseEvent, type PointerEvent } from 'react';
import { Icon, Surface } from './blue-ui';
import type { DeskApi, DeskApp } from './desk-types';

const PLUGIN_ID = 'hm.plugin.v10-html-native';
const APPLICATION_VIEW = 'application.view.v1';
const CAPABILITY = 'browser:preview';
const FRAME_PREFIX = 'data:image/jpeg;base64,';
const MAX_FRAME_CHARS = 8 * 1024 * 1024;
const MAX_URL_CHARS = 8192;
const MANUAL_CHECK_KEY = 'hm-native-v10:preview-manual-check';

type PreviewEvent = { frame: DesktopViewFrame } | { status: DesktopViewStatus };

export interface NativePreviewBridge {
  call(viewId:string, method:string, payload?:unknown):Promise<void>;
  subscribe(viewId:string, listener:(event:PreviewEvent)=>void):()=>void;
}

interface PreviewOwner { pluginId:string; instanceId:string; runId:string }
interface PreviewSize { width:number; height:number }
const RESIZE_DEBOUNCE_MS = 120;
interface PreviewBounds { left:number; top:number; width:number; height:number }
interface PreviewVisit { at:number; state:DesktopViewStatus['state']; label:string }
interface ManualPreviewCheck { at:number; origin:string }

function preloadBridge():NativePreviewBridge|undefined {
  if(typeof window==='undefined')return undefined;
  const exposed=(window as Window&{harnessMateBridge?:{desktopView?:NativePreviewBridge}}).harnessMateBridge?.desktopView;
  if(typeof exposed?.call==='function'&&typeof exposed.subscribe==='function')return exposed;
}

export function parsePreviewUrl(input:string):string {
  const value=input.trim();
  if(!value||value.length>MAX_URL_CHARS)throw new Error('请输入有效的 HTTP(S) 网址。');
  let url:URL;
  try {url=new URL(value);} catch {throw new Error('请输入有效的 HTTP(S) 网址。');}
  if(!['http:','https:'].includes(url.protocol)||url.username||url.password||url.href.length>MAX_URL_CHARS) {
    throw new Error('仅支持不包含用户名或密码的 HTTP(S) 网址。');
  }
  return url.href;
}

export function selectNativePreviewOwner(binding:unknown, plugins:readonly InstalledPluginInfo[]):PreviewOwner|null {
  if(typeof binding!=='string'||!/^[a-z0-9._-]{2,96}$/.test(binding))return null;
  const source=plugins.find((p)=>(p.instanceId??p.id)===binding&&p.id===PLUGIN_ID
    &&p.sourceKind==='bundled'&&p.enabled&&p.runtimeState==='ACTIVE'
    &&p.providedContracts?.some((c)=>c.contract===APPLICATION_VIEW)&&p.permissions?.includes(CAPABILITY));
  if(!source?.runId||source.runId.length>128)return null;
  return {pluginId:PLUGIN_ID,instanceId:binding,runId:source.runId};
}

export async function resolveNativePreviewOwner(api:DeskApi, signal:AbortSignal):Promise<PreviewOwner> {
  const [composition, catalog]=await Promise.all([
    api.get<{ bindings?:Record<string,string> }>('/api/v1/plugins/composition',signal),
    api.get<{ plugins:InstalledPluginInfo[] }>('/api/v1/plugins',signal),
  ]);
  signal.throwIfAborted();
  const owner=selectNativePreviewOwner(composition.bindings?.[APPLICATION_VIEW],catalog.plugins);
  if(!owner)throw new Error('请在此桌面配置中启用并绑定 V10 原样工作台；当前没有已声明浏览器预览能力的活动 V10 实例。');
  return owner;
}

export function acceptPreviewFrame(frame:DesktopViewFrame):boolean {
  if(!frame||!Number.isInteger(frame.width)||frame.width<240||frame.width>1600
    ||!Number.isInteger(frame.height)||frame.height<180||frame.height>1200
    ||typeof frame.dataUrl!=='string'||!frame.dataUrl.startsWith(FRAME_PREFIX)
    ||frame.dataUrl.length>MAX_FRAME_CHARS)return false;
  const jpeg=frame.dataUrl.slice(FRAME_PREFIX.length);
  return jpeg.startsWith('/9j/')&&/^[A-Za-z0-9+/]+={0,2}$/.test(jpeg);
}

export function scalePreviewPoint(bounds:PreviewBounds,size:PreviewSize,x:number,y:number):{x:number;y:number}|null {
  if(![x,y,bounds.left,bounds.top,bounds.width,bounds.height,size.width,size.height].every(Number.isFinite)
    ||bounds.width<=0||bounds.height<=0||size.width<=0||size.height<=0)return null;
  const dx=x-bounds.left,dy=y-bounds.top;
  if(dx<0||dy<0||dx>=bounds.width||dy>=bounds.height)return null;
  return {x:Math.min(size.width-1,Math.floor(dx*size.width/bounds.width)),y:Math.min(size.height-1,Math.floor(dy*size.height/bounds.height))};
}

const KEY_MAP = new Map<string, Extract<DesktopViewInput,{type:'key'}>['key']>([
  ['Enter','Enter'],['Escape','Escape'],['Backspace','Backspace'],['Delete','Delete'],
  ['ArrowLeft','Left'],['ArrowRight','Right'],['ArrowUp','Up'],['ArrowDown','Down'],
  ['Home','Home'],['End','End'],['PageUp','PageUp'],['PageDown','PageDown'],
]);

export function previewKeyboardInput(event:{
  key:string; ctrlKey?:boolean; altKey?:boolean; metaKey?:boolean; isComposing?:boolean; keyCode?:number;
}):DesktopViewInput|null {
  // Keep normal tabbing and application shortcuts available, never trap focus in a bitmap.
  if(event.ctrlKey||event.altKey||event.metaKey||event.isComposing||event.keyCode===229)return null;
  const key=KEY_MAP.get(event.key);
  if(key)return {type:'key',key};
  return Array.from(event.key).length===1?{type:'text',text:event.key}:null;
}

export function previewSizeForWidth(width:number):PreviewSize|null {
  if(!Number.isFinite(width)||width<=0)return null;
  const bounded=Math.max(240,Math.min(1600,Math.round(width)));
  return {width:bounded,height:Math.max(180,Math.min(1200,Math.round(bounded*9/16)))};
}

interface PreviewHandle {
  id:string; owner:PreviewOwner; bridge:NativePreviewBridge; unsubscribe:()=>void; size:PreviewSize|null;
}

export function releaseNativePreview(view:Pick<PreviewHandle,'id'|'bridge'|'unsubscribe'>):void {
  view.unsubscribe();
  // Destroy an active or still-opening guest, even while HTTP navigation is pending.
  void view.bridge.call(view.id,'destroy').catch(()=>{});
}

function visitLabel(value?:string):string {
  if(!value)return '';
  // Diagnostics show the origin only; never retain query, fragments or site credentials.
  try {
    const url=new URL(value);
    return ['http:','https:'].includes(url.protocol)?url.origin:'';
  }catch{return '';}
}

export function parseManualPreviewCheck(value:string|null):ManualPreviewCheck|null {
  if(!value||value.length>512)return null;
  try{
    const data:unknown=JSON.parse(value);
    if(!data||typeof data!=='object')return null;
    const {at,origin}=data as Partial<ManualPreviewCheck>;
    if(typeof at!=='number'||!Number.isSafeInteger(at)||at<=0||at>8_640_000_000_000_000
      ||typeof origin!=='string'||!origin||visitLabel(origin)!==origin)return null;
    return {at,origin};
  }catch{return null;}
}

const STATUS_LABEL: Record<DesktopViewStatus['state'],string>={
  loading:'正在加载',ready:'已加载',error:'未能加载',closed:'已关闭',
};

export function NativeBrowserPanel({app}:{app:Pick<DeskApp,'api'|'connected'>}) {
  const [url,setUrl]=useState('');
  const [tab,setTab]=useState<'preview'|'log'>('preview');
  const tabId=useId();
  const previewTab=useRef<HTMLButtonElement>(null);
  const [status,setStatus]=useState<DesktopViewStatus>();
  const [frame,setFrame]=useState<DesktopViewFrame>();
  const [viewId,setViewId]=useState<string>();
  const [opening,setOpening]=useState(false);
  const [inputText,setInputText]=useState('');
  const [inputError,setInputError]=useState('');
  const [visits,setVisits]=useState<PreviewVisit[]>([]);
  const [manual,setManual]=useState<ManualPreviewCheck|null>(()=>{
    try{return parseManualPreviewCheck(localStorage.getItem(MANUAL_CHECK_KEY));}catch{return null;}
  });
  const [manualSaved,setManualSaved]=useState(true);
  const view=useRef<PreviewHandle|null>(null);
  const attempt=useRef<AbortController|null>(null);
  const image=useRef<HTMLImageElement>(null);
  const viewport=useRef<HTMLDivElement>(null);
  const move=useRef(0);
  const bridge=preloadBridge();

  const stop=()=>{
    attempt.current?.abort();attempt.current=null;
    const old=view.current;view.current=null;
    if(old)releaseNativePreview(old);
  };
  useEffect(()=>()=>stop(),[]);
  useEffect(()=>{
    if(app.connected)return;
    stop();setFrame(undefined);setViewId(undefined);setOpening(false);setInputText('');
    setStatus((prior)=>prior?{state:'closed',message:'桌面服务已断开，已关闭当前预览。'}:undefined);
  },[app.connected]);

  const close=()=>{
    stop();setFrame(undefined);setViewId(undefined);setOpening(false);setInputText('');setInputError('');
    setStatus({state:'closed'});
  };

  const open=async(e:FormEvent<HTMLFormElement>)=>{
    e.preventDefault();if(!bridge||!app.connected||attempt.current)return;
    let target:string;
    try{target=parsePreviewUrl(url);}catch(error){
      setStatus({state:'error',message:error instanceof Error?error.message:'网址无效。'});return;
    }
    const controller=new AbortController();
    attempt.current=controller;
    setOpening(true);setInputError('');setInputText('');
    setStatus({state:'loading'});
    try {
      const owner=await resolveNativePreviewOwner(app.api,controller.signal);
      controller.signal.throwIfAborted();
      let active=view.current;
      if(active&&(active.owner.instanceId!==owner.instanceId||active.owner.runId!==owner.runId||active.bridge!==bridge)){
        view.current=null;releaseNativePreview(active);setFrame(undefined);setViewId(undefined);active=null;
      }
      const method=active?'navigate':'create';
      if(!active){
        const id=crypto.randomUUID();
        const guest:PreviewHandle={id,owner,bridge,unsubscribe:()=>{},size:null};
        view.current=guest;
        guest.unsubscribe=bridge.subscribe(id,(event)=>{
          if(view.current!==guest)return;
          if('frame' in event){if(acceptPreviewFrame(event.frame))setFrame(event.frame);return;}
          const next=event.status;
          if(!next||!Object.hasOwn(STATUS_LABEL,next.state))return;
          const label=visitLabel(next.url);
          setStatus({state:next.state, url:label||undefined, message:next.message?.slice(0,240)});
          setVisits((list)=>[{at:Date.now(),state:next.state,label},...list].slice(0,24));
          if(next.state==='closed'){
            view.current=null;guest.unsubscribe();setFrame(undefined);setViewId(undefined);setInputText('');
          }
        });
        setViewId(id);
        active=guest;
      }
      setFrame(undefined);
      const size=previewSizeForWidth(viewport.current?.clientWidth??0)??{width:920,height:518};
      active.size=size;
      await bridge.call(active.id,method,{...owner,url:target,...size});
    }catch(error){
      if(!controller.signal.aborted){
        const failed=view.current;view.current=null;
        if(failed)releaseNativePreview(failed);
        setFrame(undefined);setViewId(undefined);
        setStatus({state:'error',message:error instanceof Error?error.message.slice(0,240):'桌面预览未能打开。'});
      }
    }finally{
      if(attempt.current===controller){attempt.current=null;setOpening(false);}
    }
  };

  const command=(method:'reload'|'back'|'forward'|'focus'|'input',data?:DesktopViewInput)=>{
    const current=view.current;
    if(!current||!app.connected||attempt.current)return;
    void current.bridge.call(current.id,method,data).catch((error:unknown)=>{
      if(view.current===current)setInputError(error instanceof Error?error.message.slice(0,240):'桌面预览操作未成功。');
    });
  };
  const inputReady=Boolean(frame&&status?.state==='ready'&&viewId);
  const manualReady=Boolean(app.connected&&!opening&&inputReady&&status?.url);
  const markChecked=()=>{
    const origin=visitLabel(status?.url);
    if(!manualReady||!view.current||!origin)return;
    const receipt={at:Date.now(),origin};
    setManual(receipt);
    try{
      localStorage.setItem(MANUAL_CHECK_KEY,JSON.stringify(receipt));
      setManualSaved(true);
    }catch{setManualSaved(false);}
  };
  const manualText=manual?new Date(manual.at).toLocaleString()+' · '+manual.origin:'';
  useEffect(()=>{
    const host=viewport.current;const guest=view.current;
    if(!host||!guest||!app.connected||!inputReady||tab!=='preview'||typeof ResizeObserver==='undefined')return;
    let observedWidth:number|undefined;
    let pending:number|undefined;
    const observer=new ResizeObserver((entries)=>{
      const size=previewSizeForWidth(entries[0]?.contentRect.width??0);
      if(!size||size.width===observedWidth)return; // Ignore frame height feedback.
      observedWidth=size.width;
      if(pending!==undefined)window.clearTimeout(pending);
      pending=window.setTimeout(()=>{
        pending=undefined;
        if(view.current!==guest||attempt.current)return;
        const previous=guest.size;
        if(previous?.width===size.width&&previous.height===size.height)return;
        guest.size=size;
        void guest.bridge.call(guest.id,'resize',size).catch((error:unknown)=>{
          if(view.current!==guest||guest.size!==size)return;
          guest.size=previous;
          setInputError(error instanceof Error?error.message.slice(0,240):'无法调整预览宽度。');
        });
      },RESIZE_DEBOUNCE_MS);
    });
    observer.observe(host);
    return ()=>{observer.disconnect();if(pending!==undefined)window.clearTimeout(pending);};
  },[viewId,inputReady,tab,app.connected]);
  const framePoint=(clientX:number,clientY:number)=>{
    const size=view.current?.size;
    // During a resize the old bitmap can remain visible, but it no longer
    // identifies coordinates on the reflowing guest page.
    if(!frame||!image.current||!inputReady||!size)return null;
    // Native Windows bounds can round at a fractional scale factor.
    if(Math.abs(frame.width-size.width)>2||Math.abs(frame.height-size.height)>2)return null;
    return scalePreviewPoint(image.current.getBoundingClientRect(),frame,clientX,clientY);
  };
  const point=(event:MouseEvent<HTMLImageElement>|PointerEvent<HTMLImageElement>,type:'click'|'move')=>{
    if(type==='move'){
      const time=performance.now();if(time-move.current<55)return;move.current=time;
    }
    const xy=framePoint(event.clientX,event.clientY);if(!xy)return;
    if(type==='click'){viewport.current?.focus({preventScroll:true});command('focus');}
    command('input',{type,...xy});
  };
  const onGuestKeys=(event:KeyboardEvent<HTMLDivElement>)=>{
    if(!inputReady||event.target!==event.currentTarget)return;
    const key=previewKeyboardInput({...event,isComposing:event.nativeEvent.isComposing});
    if(!key)return;
    event.preventDefault();event.stopPropagation();command('input',key);
  };
  useEffect(()=>{
    const element=image.current;
    if(!element||!inputReady||tab!=='preview')return;
    const wheel=(e:WheelEvent)=>{
      const xy=framePoint(e.clientX,e.clientY);if(!xy)return;
      e.preventDefault();
      const scale=e.deltaMode===1?16:e.deltaMode===2?frame?.height??0:1;
      command('input',{type:'wheel',...xy,deltaX:e.deltaX*scale,deltaY:e.deltaY*scale});
    };
    element.addEventListener('wheel',wheel,{passive:false});
    return()=>element.removeEventListener('wheel',wheel);
  },[frame?.width,frame?.height,inputReady,tab,app.connected]);
  const sendText=(e:FormEvent<HTMLFormElement>)=>{
    e.preventDefault();
    if(!inputText||!inputReady)return;
    command('input',{type:'text',text:inputText.slice(0,1000)});
    setInputText('');viewport.current?.focus({preventScroll:true});
  };

  return <div data-testid="v10-native-browser" className="p6-native-browser">
    <style>{'.p6-native-browser .native-preview-form,.p6-native-browser .native-preview-actions{display:flex;gap:6px;align-items:end;flex-wrap:wrap}.p6-native-browser .native-preview-form .field{flex:1 1 235px;margin:0}.p6-native-browser .native-preview-status{padding:5px 0;overflow-wrap:anywhere}.p6-native-browser .native-preview-image{display:block;width:100%;height:auto;max-height:none;object-fit:fill;cursor:crosshair;user-select:none}.p6-native-browser .native-preview-empty{min-height:170px}.p6-native-browser .native-preview-panel{min-height:0;min-width:0;overflow:hidden}.p6-native-browser .native-preview-canvas:focus-visible{outline:2px solid var(--accent);outline-offset:2px}'}</style>
    <div className="tabs" role="tablist" aria-label="桌面浏览器">
      {([['preview','页面预览'],['log','检查记录']] as const).map(([key,label])=><button type="button" key={key}
        ref={key==='preview'?previewTab:undefined} id={tabId+'-tab-'+key} role="tab" className={'tab '+(tab===key?'current':'')} aria-selected={tab===key}
        aria-controls={tabId+'-panel-'+key} data-preview-tab={key} tabIndex={tab===key?0:-1}
        onClick={()=>setTab(key)} onKeyDown={event=>{
          const next=event.key==='Home'?'preview':event.key==='End'?'log'
            :event.key==='ArrowRight'||event.key==='ArrowLeft'?(key==='preview'?'log':'preview'):null;
          if(!next)return;
          event.preventDefault();
          const list=event.currentTarget.parentElement;
          setTab(next);
          requestAnimationFrame(()=>list?.querySelector<HTMLButtonElement>('[data-preview-tab="'+next+'"]')?.focus({preventScroll:true}));
        }}>{label}</button>)}
    </div>
    <div className="detail-cols p6-observe-grid" id={tabId+'-panel-'+tab} role="tabpanel"
      aria-labelledby={tabId+'-tab-'+tab}><Surface title={tab==='preview'?'页面预览':'检查记录'}>
      {tab==='preview'?<>
        <form className="detail-form native-preview-form" onSubmit={(e)=>void open(e)}>
          <label className="field">预览网址<input type="url" placeholder="https://…" aria-label="预览网址"
            value={url} onChange={(e)=>setUrl(e.target.value)} maxLength={MAX_URL_CHARS} autoComplete="off" spellCheck={false} required/></label>
          <button type="submit" className="btn primary" disabled={!bridge||!app.connected||opening}>{opening?'正在打开…':'打开预览'}</button>
        </form>
        {!bridge&&<p className="p6-inline-note"><Icon name="shield" size={14}/>需要 HarnessMate 原生桌面窗口；普通网页不能开启本地预览。</p>}
        <div className="side-footer native-preview-actions" aria-label="浏览器控制">
          <button type="button" className="btn" disabled={!viewId||opening} onClick={()=>command('back')}>后退</button>
          <button type="button" className="btn" disabled={!viewId||opening} onClick={()=>command('forward')}>前进</button>
          <button type="button" className="btn" disabled={!viewId||opening} onClick={()=>command('reload')}>刷新预览</button>
          <button type="button" className="btn subtle" disabled={!viewId&&!opening} onClick={close}>关闭预览</button>
          <button type="button" className="btn primary" data-act="artifact-check" disabled={!manualReady} onClick={markChecked}>
            <Icon name="check" size={14}/>记作人工已检查
          </button>
        </div>
        {manual&&<p className="p6-inline-note" role="status">
          <Icon name="check" size={14}/> {manualSaved?'已记录：':'已记录（仅本窗口，无法本地保存）：'}{manualText}
        </p>}
        <p data-testid="v10-native-browser-status" className="native-preview-status" role="status">
          {status?STATUS_LABEL[status.state]:'尚未打开网页'}{status?.url?' · '+status.url:''}{status?.message?' · '+status.message:''}</p>
        {inputError&&<p role="status" className="p6-inline-note">{inputError}</p>}
        <div className="p6-preview-screen native-preview-panel">
          <header><span className="p6-lamps" aria-hidden="true"><i/><i/><i/></span><code>{status?.url||'桌面原生预览'}</code></header>
          <div ref={viewport} className="native-preview-canvas" role="group" aria-label="可交互的网页预览" tabIndex={inputReady?0:undefined} onKeyDown={onGuestKeys}>
            {frame?<img data-testid="v10-native-browser-frame" ref={image} className="native-preview-image" src={frame.dataUrl}
              width={frame.width} height={frame.height} alt="当前网页预览" draggable={false}
              onClick={(e)=>point(e,'click')} onPointerMove={(e)=>point(e,'move')}/>:
              <div className="p6-view-window native-preview-empty"><div className="p6-preview-glyph"><Icon name="stack" size={25}/></div>
                <div><span className="p6-annotation">DESKTOP VIEW / 原生浏览器</span><h2>{status?.state==='loading'?'正在读取真实画面':'等待打开网页'}</h2><p>输入网址后，点击「打开预览」。</p></div>
              </div>}
          </div>
        </div>
        {inputReady&&<form className="detail-form native-preview-form" onSubmit={sendText}><label className="field">向选中的网页文本框输入
          <input value={inputText} onChange={(e)=>setInputText(e.target.value)} maxLength={1000} autoComplete="off"/></label>
          <button type="submit" className="btn" disabled={!inputText}>输入到网页</button>
        </form>}
      </>:<>
        {manual?<div className="p6-verdict yes" data-testid="v10-native-manual-check">
          <Icon name="check" size={18}/><div><strong>人工已检查</strong><p>{manualText}{manualSaved?'':' · 仅本窗口'}</p></div>
        </div>:<div className="p6-empty"><span className="p6-empty-icon"><Icon name="clock" size={22}/></span>
          <div><h3>还没有人工检查</h3><p>展示实际网页后，可以手动记入检查结果。</p></div>
          <button type="button" className="btn" onClick={()=>{setTab('preview');requestAnimationFrame(()=>previewTab.current?.focus({preventScroll:true}));}}>
            <Icon name="back" size={14}/>回到页面预览
          </button>
        </div>}
        {visits.length>0&&<section aria-label="本次窗口的自动加载状态"><div className="list-card">
          {visits.map((visit,index)=><div key={visit.at+':'+index} className="list-line">
            <div className="fit"><h3>{STATUS_LABEL[visit.state]}</h3><p>{visit.label||'原生预览'} · {new Date(visit.at).toLocaleTimeString()}</p></div>
          </div>)}
        </div></section>}
      </>}
    </Surface><Surface title="预览边界"><dl className="p6-facts">
      <div><dt>窗口</dt><dd>Windows 桌面的隔离访客视图</dd></div><div><dt>连接</dt><dd>仅在明确打开或操作网页后发生</dd></div>
      <div><dt>权限</dt><dd>始终由桌面运行时校验，不使用旧插件权限</dd></div><div><dt>站点登录</dt><dd>不共享主窗口资料；请勿输入敏感凭据</dd></div>
    </dl></Surface></div>
  </div>;
}

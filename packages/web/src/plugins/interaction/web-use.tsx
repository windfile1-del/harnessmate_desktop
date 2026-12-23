import { useEffect, useRef, useState } from 'react';
import { ArrowLeft, ArrowRight, CornerDownLeft, Globe2, RotateCw } from 'lucide-react';
import type { DesktopViewFrame, DesktopViewStatus } from '@harnessmate/plugin-api';
import { Cursor, makePanel, message, type PanelProps } from './panel';

interface Native {
  call(id:string,method:string,payload?:unknown):Promise<unknown>;
  subscribe(id:string,fn:(payload:{frame:DesktopViewFrame}|{status:DesktopViewStatus})=>void):()=>void;
}
const keys:Record<string,string>={Enter:'Enter',Backspace:'Backspace',Delete:'Delete',ArrowLeft:'Left',ArrowRight:'Right',ArrowUp:'Up',ArrowDown:'Down',Home:'Home',End:'End',PageUp:'PageUp',PageDown:'PageDown'};
export function browserUrl(text:string){
  const url=new URL(text.trim());
  if(!/^https?:$/.test(url.protocol)||url.username||url.password||url.href.length>4096)throw new Error('仅支持无凭据的 HTTP(S) 地址');
  return url.href;
}
export function browserPoint(rect:Pick<DOMRect,'left'|'top'|'width'|'height'>,frame:{width:number;height:number},x:number,y:number){
  const px=Math.floor((x-rect.left)*frame.width/rect.width);
  const py=Math.floor((y-rect.top)*frame.height/rect.height);
  return px>=0&&py>=0&&px<frame.width&&py<frame.height?{x:px,y:py}:null;
}
function Browser({bridge,armed,caption,autoUrl,execute,stop}:PanelProps){
  const native=window.harnessMateBridge?.desktopView as Native|undefined;
  const [id]=useState(()=>crypto.randomUUID());
  const [address,setAddress]=useState('');
  const [status,setStatus]=useState('');
  const [frame,setFrame]=useState<DesktopViewFrame>();
  const [pointer,setPointer]=useState({x:25,y:25});
  const viewport=useRef<HTMLDivElement>(null);
  const ready=useRef(false);
  const size=useRef({width:640,height:620});
  const stopRef=useRef(stop);
  stopRef.current=stop;
  useEffect(()=>{
    if(!native)return;
    const off=native.subscribe(id,event=>{
      if('frame' in event){
        const f=event.frame;
        if(f.dataUrl.startsWith('data:image/jpeg;base64,')&&f.width>0&&f.height>0)setFrame(f);
      }else{
        const s=event.status;
        ready.current=s.state==='ready';
        if(s.url && ready.current)setAddress(s.url);
        if(s.state==='closed'){stopRef.current();setFrame(undefined);}
        setStatus(s.message??(s.state==='loading'?'正在加载…':''));
      }
    });
    return ()=>{off();void native.call(id,'destroy').catch(()=>{});};
  },[id,native]);
  async function send(method:string,payload?:unknown){
    if(!native)throw new Error('需要桌面浏览器');
    return native.call(id,method,payload);
  }
  const manual=(method:string,data?:unknown)=>{void send(method,data).catch(e=>setStatus(message(e)));};
  const navigate=async(text:string)=>{
    const url=browserUrl(text);
    const width=Math.max(360,Math.min(1400,Math.round(viewport.current?.clientWidth||620)));
    size.current={width,height:Math.max(360,Math.min(1100,Math.round(window.innerHeight*.61)))};
    ready.current=false;setStatus('正在加载…');setAddress(url);
    await send('navigate',{url,...size.current,instanceId:bridge.instanceId,runId:bridge.runId,pluginId:bridge.pluginId});
  };
  const navigatedRef=useRef<Set<string>>(new Set());
  useEffect(()=>{
    if(!armed||!autoUrl||!native||navigatedRef.current.has(autoUrl))return;
    navigatedRef.current.add(autoUrl);
    void navigate(autoUrl).catch(e=>setStatus(message(e)));
  },[armed,autoUrl,native]);
  execute.current=async(a,active,checkStep)=>{
    const pause=async(ms:number)=>{
      await new Promise(resolve=>setTimeout(resolve,ms));
      if(!active())throw Error('已停止');
    };
    const steps=a.steps??(a.action==='snapshot'?[]:[a]);
    const waitReady=async()=>{
      for(let i=0;!ready.current&&i<40;i++)await pause(110);
      if(!active()||!ready.current)throw Error('页面尚未就绪，请检查网址或稍后使用 snapshot');
    };
    for(const [index,step] of steps.entries()){
      try {
        if(!active()||(index>0&&!await checkStep())||!active())throw Error('已停止');
        const {action,x,y,deltaY,text,key}=step;
        if(action==='navigate')await navigate(step.url!);
        else if(['back','forward','reload'].includes(action))await send(action);
        else {
          await waitReady();
          if(x!==undefined&&y!==undefined){
            if(x>=size.current.width||y>=size.current.height)throw Error('坐标越界，请重新读取界面');
            setPointer({x:x*100/size.current.width,y:y*100/size.current.height});
          }
          await send('input',{type:action,x,y,deltaY,text,key});
        }
        if(index+1<steps.length)await pause(action==='click'||action==='key'?90:30);
      } catch(e){throw Error('第 '+(index+1)+' 步失败，已停止。'+message(e));}
    }
    if(a.delayMs||steps.length)await pause(a.delayMs??140);
    await waitReady();
    const snapshot=async()=>await send('snapshot',{image:a.image!==false&&(a.action==='snapshot'||!!a.afterSnapshot||!!a.region),region:a.region}) as Record<string,unknown>;
    let result=await snapshot();
    let stable=false;
    if(a.waitStable)for(let i=0;i<4&&!stable;i++){
      await pause(180);
      const next=await snapshot();
      stable=JSON.stringify(next)===JSON.stringify(result);
      result=next;
    }
    const {jpeg,...page}=result;
    if(a.waitStable)page.stable=stable;
    // Keep JSON well formed even for control names containing many escaped characters.
    while(JSON.stringify(page).length>24000 && Array.isArray(page.controls) && page.controls.length)page.controls.pop();
    if(JSON.stringify(page).length>24000)page.text=String(page.text??'').slice(0,2000);
    return {text:JSON.stringify(page),...(typeof jpeg==='string'&&{jpeg})};
  };
  return <>
    <form onSubmit={e=>{e.preventDefault();void navigate(address).catch(e=>setStatus(message(e)));}}>
      <button type="button" title="后退" disabled={!frame} onClick={()=>manual('back')}><ArrowLeft/></button>
      <button type="button" title="前进" disabled={!frame} onClick={()=>manual('forward')}><ArrowRight/></button>
      <button type="button" title="刷新" disabled={!frame} onClick={()=>manual('reload')}><RotateCw/></button>
      <input aria-label="浏览器地址" placeholder="https://" type="url" value={address} onChange={e=>setAddress(e.target.value)} required/>
      <button title="前往" disabled={!native}><CornerDownLeft/></button>
    </form>
    {status&&<p role="status">{status}</p>}
    <div className="viewport" ref={viewport} tabIndex={0} role="group" aria-label="浏览器视图"
      onClick={e=>{if(!frame)return;e.currentTarget.focus();const p=browserPoint(e.currentTarget.getBoundingClientRect(),frame,e.clientX,e.clientY);if(p)manual('input',{type:'click',...p});}}
      onPointerMove={e=>{if(!frame)return;const p=browserPoint(e.currentTarget.getBoundingClientRect(),frame,e.clientX,e.clientY);if(p)manual('input',{type:'move',...p});}}
      onWheel={e=>{if(!frame)return;const p=browserPoint(e.currentTarget.getBoundingClientRect(),frame,e.clientX,e.clientY);if(p)manual('input',{type:'wheel',...p,deltaX:e.deltaX,deltaY:e.deltaY});}}
      onPaste={e=>{if(frame){e.preventDefault();manual('input',{type:'text',text:e.clipboardData.getData('text/plain').slice(0,1000)});}}}
      onKeyDown={e=>{
        if(!frame||e.ctrlKey||e.altKey||e.metaKey||e.nativeEvent.isComposing)return;
        if(keys[e.key]){e.preventDefault();manual('input',{type:'key',key:keys[e.key]});}
        else if(e.key.length===1){e.preventDefault();manual('input',{type:'text',text:e.key});}
      }}>
      {frame?<img src={frame.dataUrl} alt="当前网页" draggable={false} style={{aspectRatio:frame.width+'/'+frame.height}}/>:
        <div className="empty"><Globe2 size={36}/><strong>在这里打开网页</strong><span>输入网址，或授权后让模型导航</span></div>}
      {armed&&<Cursor {...pointer} caption={caption}/>}
    </div>
    {frame&&<form onSubmit={e=>{e.preventDefault();const f=e.currentTarget;const text=new FormData(f).get('text');if(text){manual('input',{type:'text',text});f.reset();}}}>
      <input name="text" aria-label="输入到网页" placeholder="发送中文到网页焦点位置" maxLength={1000} autoComplete="off"/><button>输入</button>
    </form>}
  </>;
}
export const mount=makePanel('web',Browser);

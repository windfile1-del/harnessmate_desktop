import { useEffect, useRef, useState, type ComponentType } from 'react';
import { createRoot } from 'react-dom/client';
import { CircleStop, MousePointer2, ShieldCheck } from 'lucide-react';
import type { TrustedModulePageBridge as Bridge } from '../../slots/TrustedPluginModuleHost';
import css from './panel.css?inline';

export interface Action { action:string; steps?:Action[]; image?:boolean; delayMs?:number; afterSnapshot?:boolean; waitStable?:boolean; region?:{x:number;y:number;w:number;h:number}; x?:number; y?:number; url?:string; text?:string; key?:string; deltaY?:number }
interface Poll { title?:string; id?:string; action?:Action; last?:string; ready?:boolean }
export interface PanelProps {
  bridge:Bridge; armed:boolean; caption:string; autoUrl?:string;
  execute:{current:((a:Action,active:()=>boolean,checkStep:()=>Promise<boolean>)=>Promise<{text:string;jpeg?:string}>)|null};
  stop:()=>void;
}
const labels:Record<string,string>={move:'定位',click:'单击',wheel:'滚动',text:'输入文字',key:'按键',snapshot:'读取界面',navigate:'打开网页',back:'后退',forward:'前进',reload:'刷新'};
export const message=(error:unknown)=>error instanceof Error?error.message:String(error);

export function Cursor({x,y,caption}:{x:number;y:number;caption:string}){
  return <div className="pointer" style={{left:x+'%',top:y+'%'}} data-left={x>52} data-above={y>65}>
    <MousePointer2 fill="currentColor" size={24}/><span>{caption}</span>
  </div>;
}

export function makePanel(kind:'windows'|'web',Content:ComponentType<PanelProps>){
  const windows=kind==='windows';
  const contract='interaction.'+kind+'.v1';
  return function mount({container,bridge}:{container:HTMLElement;bridge:Bridge}){
    const root=createRoot(container.attachShadow({mode:'open'}));
    const sessionId=bridge.session?.id;
    const call=async <T,>(method:string,...args:unknown[])=>{
      const response=await bridge.services.call<{value:T}>(contract,method,args,{sessionId,instanceId:bridge.instanceId});
      return response.value;
    };
    let disposed=false;
    let ticket='';
    let revision=0;
    // The bridge is aborted before module disposal. Send the final revoke
    // via the same local service route even on tab close or reload.
    const revoke=(token:string)=>{
      if(!token)return;
      const base=window.harnessMateBridge?.daemonUrl;
      if(!base)return;
      void fetch(new URL('/api/v1/plugin-instances/'+encodeURIComponent(bridge.instanceId)+'/services/call',base),{
        method:'POST',redirect:'error',keepalive:true,headers:{'content-type':'application/json'},
        body:JSON.stringify({runId:bridge.runId,contract,method:'disconnect',args:[token],sessionId,instanceId:bridge.instanceId}),
      }).catch(()=>{});
    };
    function Panel(){
      const [state,setState]=useState<'off'|'connecting'|'on'>('off');
      const [error,setError]=useState('');
      const [theme,setTheme]=useState(bridge.theme);
      const [props,setProps]=useState(bridge.props);
      const [title,setTitle]=useState('');
      const [last,setLast]=useState('');
      const execute=useRef<PanelProps['execute']['current']>(null);
      const available=!!(window.harnessMateBridge?.desktopView&&sessionId&&props.canControl!==false&&
        (!windows || /Windows/i.test(navigator.userAgent)));
      const activity=typeof props.activity==='string'?props.activity:'';
      const caption=[labels[last],activity].filter(Boolean).join(' · ')||'等待指令';
      const currentCaption=useRef(caption);
      currentCaption.current=caption;
      const stop=()=>{
        revision++;
        const previous=ticket;
        ticket='';setState('off');setLast('');
        if(previous)void call('disconnect',previous).catch(()=>revoke(previous));
      };
      useEffect(()=>{
        const off=bridge.onContext((session,next)=>{
          if(session?.id!==sessionId||next.canControl===false)stop();
          setProps(next);
        });
        const tone=bridge.onTheme(t=>setTheme(t));
        window.addEventListener('pagehide',stop);
        return ()=>{off();tone();window.removeEventListener('pagehide',stop);};
      },[]);
      const autoConnectedRef=useRef<Set<string>>(new Set());
      const connect=async(adoptGrantId?:string,replace=false)=>{
        if(!available||(!replace&&state!=='off'))return;
        const attempt=++revision;
        setError('');setState('connecting');
        try{
          if(replace&&ticket){const prev=ticket;ticket='';await call('disconnect',prev);}
          if(disposed||attempt!==revision)return;
          const {token}=await call<{token:string}>('connect',sessionId,...(adoptGrantId?[adoptGrantId]:[]));
          if(disposed||attempt!==revision){revoke(token);return;}
          ticket=token;
          const active=()=>!disposed&&ticket===token&&container.isConnected;
          const poll=async()=>{
            if(!active())return;
            try{
              const next=await call<Poll>('poll',token,currentCaption.current);
              if(!active())return;
              if(next.ready){setState('on');setTitle(next.title??'');}
              const action=next.action;
              if(action&&next.id){
                setLast(action.action);
                let result:{text:string;error?:string};
                try{
                  if(!execute.current)throw new Error('视图不可用');
                  result=await execute.current(action,active,()=>call<boolean>('checkStep',token,next.id));
                }catch(e){result={text:'',error:message(e).slice(0,512)};setError(result.error!);}
                if(active())await call('report',token,next.id,result);
              }else if(next.last)setLast(next.last);
              if(active())window.setTimeout(poll,windows?380:230);
            }catch(e){
              if(active()){stop();setError(message(e));}
            }
          };
          void poll();
        }catch(e){if(attempt===revision){setState('off');setError(message(e));}}
      };
      const autoGrant=typeof props.autoConnectGrant==='string'?props.autoConnectGrant:'';
      const autoUrl=typeof props.autoUrl==='string'?props.autoUrl:undefined;
      useEffect(()=>{
        if(!autoGrant||!available||state!=='off'||autoConnectedRef.current.has(autoGrant))return;
        autoConnectedRef.current.add(autoGrant);
        void connect(autoGrant);
      },[autoGrant,available,state]);
      useEffect(()=>{
        if(!windows||!available||autoGrant||state!=='off')return;
        let cancelled=false;
        void call<{grantId?:string}|null>('windowStatus',sessionId).then(status=>{
          if(!cancelled&&status?.grantId&&!ticket)void connect(status.grantId);
        }).catch(()=>{});
        return ()=>{cancelled=true;};
      },[available,state,autoGrant]);
      const armed=state==='on';
      return <div className="panel" data-theme={theme}><style>{css}</style>
        <header>
          <span className="mode" data-armed={armed}><ShieldCheck size={15}/>{armed?'本会话已授权':state==='connecting'?'等待连接':windows?'Windows · 单窗口':'仅手动浏览'}</span>
          {state==='off'?<button className="primary" disabled={!available} onClick={()=>void connect()}>{windows?'选择窗口':'允许模型操作'}</button>:
            <button className="stop" onClick={stop}><CircleStop size={14}/>停止操作</button>}
        </header>
        {windows&&armed&&<div><p>在线 · {title||'已绑定窗口'}</p>
          <button onClick={()=>void call('showOverlay',ticket).catch(e=>setError(message(e)))}>重显悬浮层</button>
          <button onClick={()=>void connect(undefined,true)}>换绑窗口</button></div>}
        <Content bridge={bridge} armed={armed} caption={caption} autoUrl={autoUrl} execute={execute} stop={stop}/>
        {!available?<p>请在 Windows 桌面端打开可操作的会话并退出只读模式。</p>:
          <p>{armed?'请在对话中发送任务。关闭侧栏即停止，授权最长 15 分钟。':windows?'选择窗口并确认后，模型可读取该窗口截图和控件、读取选区、点击、输入和复制粘贴。随时按 F8 停止。':'授权后，当前模型可读取网页内容和截图、操作页面。请勿打开含有敏感信息的页面。'}</p>}
        {error&&<p role="alert">{error}</p>}
      </div>;
    }
    root.render(<Panel/>);
    return ()=>{disposed=true;revoke(ticket);ticket='';root.unmount();};
  };
}

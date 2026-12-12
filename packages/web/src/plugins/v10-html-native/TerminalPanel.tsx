import { useEffect, useRef, useState } from 'react';
import type { ManagedTerminalTab, Session, TerminalContextChip, WsServerFrame } from '@harnessmate/protocol';
import { publicDaemonOrigin } from './desk-api';
import type { DeskApp } from './desk-types';
import { Icon } from './blue-ui';

type Listing={enabled:boolean;ptyAvailable:boolean;terminals:ManagedTerminalTab[]};
export function cleanOutput(text:string){
  return text.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\|$)|\x1b\[[0-?]*[ -/]*[@-~]/g,'')
    .replace(/\r\n/g,'\n').replace(/[^\n]*\r/g,'').replace(/[\x00-\x08\x0b-\x1f\x7f]/g,'');
}

export function TerminalPanel({app,session}:{app:DeskApp;session:Session}){
  const [listing,setListing]=useState<Listing>();
  const [selected,select]=useState('');
  const [inputs,setInputs]=useState<Record<string,string>>({});
  const [log,setLog]=useState({id:'',text:'',truncated:false});
  const output=useRef<HTMLPreElement>(null);
  const follow=useRef(true);
  const [state,setState]=useState('');
  const [error,setError]=useState('');
  const [busy,setBusy]=useState(false);
  const [revision,refresh]=useState(0);
  const path='/api/v1/workspaces/'+encodeURIComponent(session.workspaceId)+'/terminals';
  const tabs=listing?.terminals??[];
  const active=tabs.find(t=>t.terminalId===selected)??tabs[0];
  const id=active?.terminalId??'';
  const root='/api/v1/terminals/'+encodeURIComponent(id);
  const readOnly=session.status==='archived'||session.importMode==='mirror';
  const locked=busy||readOnly||!app.connected||!listing?.enabled;
  const input=inputs[id]??'';
  const running=active?.status==='running';
  const live=state==='实时'&&log.id===id;
  useEffect(()=>{
    const ctl=new AbortController();
    setError('');
    void app.api.get<Listing>(path+'?cwd='+encodeURIComponent(session.cwd),ctl.signal)
      .then(value=>{if(!ctl.signal.aborted)setListing(value);},
        e=>{if(!ctl.signal.aborted)setError(String(e));});
    return ()=>ctl.abort();
  },[path,session.cwd,app.api,revision]);
  useEffect(()=>{
    if(!id)return;
    follow.current=true;
    let disposed=false, timer:number|undefined, socket:WebSocket|undefined, observer:ResizeObserver|undefined;
    function subscribe(){
      setState('连接中');
      let ws:WebSocket;
      try{ws=new WebSocket(publicDaemonOrigin().replace(/^http/,'ws')+'/api/v1/ws');}
      catch(e){setError(String(e));return;}
      socket=ws;
      ws.onopen=()=>{if(!disposed)ws.send(JSON.stringify({op:'authenticate'}));};
      ws.onmessage=e=>{
        if(disposed)return;
        let frame:WsServerFrame;
        try{frame=JSON.parse(e.data);}catch{return;}
        if(frame.op==='hello'){
          ws.send(JSON.stringify({op:'subscribe_terminal',terminalId:id}));
          if(output.current&&typeof ResizeObserver!=='undefined'){
            observer=new ResizeObserver(([entry])=>{
              if(!entry||ws.readyState!==WebSocket.OPEN)return;
              const {width,height}=entry.contentRect;
              ws.send(JSON.stringify({op:'terminal_resize',terminalId:id,
                cols:Math.min(500,Math.max(10,Math.floor(width/7.5))),rows:Math.min(200,Math.max(4,Math.floor(height/20)))}));
            });
            observer.observe(output.current);
          }
        }else if(frame.op==='terminal_output'&&frame.terminalId===id){
          setState('实时');
          setLog(prev=>{
            const reset=frame.snapshot||prev.id!==id;
            const text=(reset?'':prev.text)+frame.chunk;
            return {id,text:text.slice(-128000),truncated:!!frame.truncated||(!reset&&prev.truncated)||text.length>128000};
          });
        }else if(frame.op==='terminal_status'&&frame.terminal.terminalId===id){
          setListing(prev=>prev&&({...prev,terminals:frame.event==='closed'?prev.terminals.filter(t=>t.terminalId!==id):
            prev.terminals.map(t=>t.terminalId===id?frame.terminal:t)}));
        }else if(frame.op==='error'){setError(frame.message);setState('订阅失败');}
      };
      ws.onclose=()=>{observer?.disconnect();if(!disposed){setState('正在重连');timer=window.setTimeout(subscribe,2500);}};
    }
    subscribe();
    return ()=>{disposed=true;clearTimeout(timer);observer?.disconnect();socket?.close();};
  },[id,revision]);
  useEffect(()=>{if(follow.current&&output.current)output.current.scrollTop=output.current.scrollHeight;},[log]);
  async function run(action:()=>Promise<void>){
    if(locked)return;
    setBusy(true);setError('');
    try{await action();}catch(e){setError(String(e));}finally{setBusy(false);}
  }
  async function manage(action:'open'|'interrupt'|'restart'|'close'){
    if(action==='restart'||action==='close'){
      if(!await app.confirm(action==='restart'?'重启终端':'关闭终端',(active?.title??'')+' · 将结束该终端中的进程。'))return;
    }
    if(action==='close'){
      const result=await app.api.request<{closed:boolean}>(root,{method:'DELETE'});
      if(!result.closed)throw Error('终端未关闭，请刷新核对。');
      setInputs(prev=>{const next={...prev};delete next[id];return next;});
      setListing(prev=>prev&&({...prev,terminals:prev.terminals.filter(t=>t.terminalId!==id)}));
    }else{
      const opening=action==='open';
      const {terminal}=await app.api.request<{terminal:ManagedTerminalTab}>(opening?path:root+'/'+action,{
        method:'POST',body:opening?{cwd:session.cwd,sessionId:session.id}:{}
      });
      setListing(prev=>prev&&({...prev,terminals:[...prev.terminals.filter(t=>t.terminalId!==terminal.terminalId),terminal]}));
      select(terminal.terminalId);
    }
    refresh(n=>n+1);
  }
  async function send(){
    if(!running||!live||!input.trim()||!await app.confirm('发送到 '+active.title,input))return;
    const result=await app.api.request<{ok:boolean}>(root+'/input',{method:'POST',body:{data:input+'\n'}});
    if(!result.ok)throw Error('未确认输入，请检查终端。');
    setInputs(prev=>({...prev,[id]:''}));
  }
  async function attach(){
    const scope=output.current?.getRootNode() as (Node & {getSelection?():Selection|null})|undefined;
    const selection=scope?.getSelection?.()??window.getSelection();
    const selectedText=selection?.anchorNode&&selection.focusNode&&output.current?.contains(selection.anchorNode)&&
      output.current.contains(selection.focusNode)?selection.toString():'';
    const {chip}=await app.api.request<{chip:TerminalContextChip}>(root+'/context-chip',{method:'POST',
      body:{sessionId:session.id,...(selectedText?{selectedText}:{recentLines:80})}});
    if(chip.terminalId!==id||!chip.cleanText.trim())throw Error('当前没有可引用的输出。');
    if(!await app.confirm('引用到本次草稿',chip.cleanText))return;
    app.attachTerminal?.(chip);app.notify('已加入草稿，发送前请检查敏感内容。','ok');
  }
  return <section className="terminal-panel">
    <div className="flex"><button className="btn" disabled={locked} onClick={()=>void run(()=>manage('open'))}><Icon name="plus"/>新建终端</button>
      <button className="text-btn" disabled={busy} onClick={()=>refresh(n=>n+1)}>刷新</button>
      {listing?.enabled&&<small className="badge" title={listing.ptyAvailable
        ?'原生 PTY 已启用，支持交互式终端与尺寸自适应。'
        :'当前使用 Pipe 逐行模式，不支持 vim/htop 等全屏 TUI；可安装 node-pty 或设置 HARNESSMATE_NODE_PTY_PATH 启用原生 PTY。'}>
        {listing.ptyAvailable?'PTY 交互模式':'Pipe 逐行模式'}</small>}</div>
    {error&&<p role="alert">{error}</p>}
    {listing&&!listing.enabled?<p>工作区终端尚未启用。</p>:!active?<p>{listing?'新建终端后，可在多个标签间切换。':'正在加载…'}</p>:
    <><nav aria-label="终端标签">{tabs.map((t,i)=><button key={t.terminalId} aria-pressed={id===t.terminalId} disabled={busy}
      title={t.cwd} onClick={()=>select(t.terminalId)}>{i+1} · {t.title}</button>)}</nav>
    <small>{running?state:'已退出 · '+active.exitCode} · {active.backend==='pty'?'PTY':'Pipe'} · {active.cwd}</small>
    <pre aria-label="终端输出" ref={output} onScroll={({currentTarget:n})=>{follow.current=n.scrollHeight-n.scrollTop-n.clientHeight<32;}}>
      {log.id===id&&(log.truncated?'… 较早输出已截断\n':'')}{log.id===id&&cleanOutput(log.text)}</pre>
    <form className="inline-form" onSubmit={e=>{e.preventDefault();void run(send);}}>
      <input aria-label="终端输入" autoComplete="off" placeholder="输入命令后按 Enter" value={input} disabled={locked||!running||!live}
        onChange={e=>setInputs({...inputs,[id]:e.target.value})}/>
      <button className="btn primary" disabled={locked||!running||!live||!input.trim()}>运行</button>
    </form>
    <div className="flex">{(['interrupt','restart','close'] as const).map((op,i)=>
      <button key={op} className="btn" disabled={locked||(!running&&i===0)} onClick={()=>void run(()=>manage(op))}>{['中断','重启','关闭终端'][i]}</button>)}</div>
    <div className="flex">
      <button className="text-btn" onMouseDown={e=>e.preventDefault()} disabled={locked||!live||!app.attachTerminal} onClick={()=>void run(attach)}>引用选区或最近 80 行</button>
      <button className="text-btn" type="button" disabled={log.id!==id||!log.text} onClick={()=>setLog({id,text:'',truncated:false})}>清空显示</button>
    </div>
    </>}
  </section>;
}

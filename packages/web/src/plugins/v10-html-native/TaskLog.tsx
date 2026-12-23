import {useEffect,useRef,useState} from 'react';
import type { DeskApp } from './desk-types';
import type { LiveToolActivity } from './RoomProjection';
import { cleanOutput } from './TerminalPanel';

type Chunk = {source:'workspace'|'agy';name:string;modified:number;cursor:string;text:string;reset:boolean;encoding:string};
export function TaskLog({app,id,tool,openFile}:{app:DeskApp;id:string;tool:LiveToolActivity;openFile:(path:string)=>void}) {
  const [file,setFile]=useState<Chunk>();
  const [error,setError]=useState('');
  const [query,setQuery]=useState('');
  const [follow,setFollow]=useState(true);
  const [now,setNow]=useState(Date.now);
  const [copied,setCopied]=useState('');
  const offset=useRef('');
  const box=useRef<HTMLPreElement>(null);
  const events=app.events.filter(e=>e.sessionId===id && e.seq>=(tool.startSeq??0) && e.payload.toolCallId===tool.toolCallId);
  const end=events.find(e=>e.type==='tool.call.completed');
  const done=!!end || !['running','awaiting_approval'].includes(app.session?.status??'');
  const stream=String(end?.payload.output || events.map(e=>e.payload.outputDelta??'').join('') || tool.outputPreview || '');
  const content=cleanOutput(file?.text??stream);
  const visible=query?content.split('\n').filter(line=>line.toLowerCase().includes(query.toLowerCase())).join('\n'):content;
  useEffect(()=>{
    const ctl=new AbortController();
    let timer:ReturnType<typeof setTimeout>;

    async function poll(){
      try {
        if(tool.startSeq){
          const url='/api/v1/sessions/'+encodeURIComponent(id)+'/task-log?seq='+tool.startSeq+'&cursor='+encodeURIComponent(offset.current);
          const next=await app.api.request<Chunk|{source:'stream'}>(url,{signal:ctl.signal});
          if(ctl.signal.aborted)return;
          if(next.source!=='stream'){
            offset.current=next.cursor;
            setFile(prev=>({...next,text:((next.reset?'':prev?.text??'')+next.text).slice(-256000)}));
          } else {offset.current='';setFile(undefined);}
          setError('');
        }
      } catch {if(!ctl.signal.aborted)setError('本次读取失败，保留上次可用的日志。');}
      if(ctl.signal.aborted)return;
      setNow(Date.now());
      if(!done)timer=setTimeout(poll,1500);
    }
    void poll();
    return ()=>{ctl.abort();clearTimeout(timer);};
  },[app.api,id,tool.startSeq,done]);
  useEffect(()=>{if(follow && box.current)box.current.scrollTop=box.current.scrollHeight;},[visible,follow]);
  const modified=file?.modified??events.at(-1)?.createdAt??tool.lastUpdatedAt;
  return <article className="p6-task-log">
    <h3>任务日志 · {done?'已结束':'运行中'}</h3>
    <code>{tool.command||tool.title}</code>
    <p>{file?(file.source==='agy'?'AGY 任务 · ':'工作区 · ')+file.name+' · '+file.encoding:'工具输出'} </p>
    <p className="aside-note">已运行 {Math.max(0,Math.floor(((end?.createdAt??now)-tool.startedAt)/1000))} 秒 · 更新于 {new Date(modified).toLocaleTimeString()}</p>
    <div><input aria-label="筛选日志行" placeholder="筛选日志行" value={query} onChange={e=>setQuery(e.target.value)}/>
      <button className="btn" onClick={()=>setFollow(v=>!v)}>{follow?'暂停跟随':'跟随最新'}</button>
      <button className="btn" disabled={!visible} onClick={()=>void navigator.clipboard.writeText(visible).then(()=>setCopied('已复制'),()=>setCopied('复制失败'))}>复制</button>
      {file?.source==='workspace'&&<button className="btn" onClick={()=>openFile(file.name)}>打开原文件</button>}
      <span role="status">{copied}</span></div>
    {error&&<p>{error}</p>}
    <pre ref={box} tabIndex={0} onWheel={e=>{if(e.deltaY<0)setFollow(false);}}>{visible||(query?'未找到匹配行':file?'等待写入…':'暂未找到对应日志。等待工具输出，或在脚本中指定工作区内的 -LogPath。')}</pre>
  </article>;
}

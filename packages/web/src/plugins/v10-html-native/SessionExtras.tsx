import { AtelierSelect } from './AtelierSelect';
import { TreeActions } from './GitActions';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { ForkSessionResult, GitWorktreeEntry, HarnessAccountUsage, SessionCompressionStatus, SideChatMessage } from '@harnessmate/protocol';
import type { DeskApp } from './desk-types';
import { Answer, CopyButton } from './Answer';
import { Icon, Surface } from './blue-ui';
import { disabledProvider, ServiceNotice } from './OptionalService';

interface Props { app:DeskApp; path:string }
const problem=(error:unknown)=>error instanceof Error?error.message:String(error);

// Cancel reads when the user leaves the panel. A write may already have reached
// the service, so never replay it or navigate a different session on completion.
function usePanel<T>({app,path}:Props) {
  const [data,setData]=useState<T>();
  const [error,setError]=useState('');
  const [busy,setBusy]=useState(false);
  const [revision,setRevision]=useState(0);
  const active=useRef(false);
  const pending=useRef(false);
  useEffect(()=>{
    active.current=true;
    const ctl=new AbortController();
    setError('');setBusy(true);
    void app.api.get<T>(path,ctl.signal).then(value=>{
      if(!ctl.signal.aborted)setData(value);
    },e=>{if(!ctl.signal.aborted)setError(problem(e));})
      .finally(()=>{if(!ctl.signal.aborted)setBusy(false);});
    return ()=>{active.current=false;ctl.abort();};
  },[app.api,path,revision]);
  async function run<R,>(action:()=>Promise<R>,complete:(value:R)=>void) {
    if(busy||pending.current||!app.connected)return;
    pending.current=true;setBusy(true);setError('');
    try {
      const result=await action();
      if(active.current)complete(result);
    } catch(e){if(active.current)setError(problem(e));}
    finally{pending.current=false;if(active.current)setBusy(false);}
  }
  const controls=<div className="extra-status">
    {error&&<p role="alert">{error}</p>}
    <button className="text-btn" disabled={busy} onClick={()=>setRevision(n=>n+1)}>{busy?'处理中…':'刷新'}</button>
  </div>;
  return {data,setData,controls,busy,run,reload:()=>setRevision(n=>n+1)};
}

function Panel({title,children}:{title:string;children:ReactNode}) {
  return <section className="panel-card extra-panel"><h3>{title}</h3>{children}</section>;
}

export function SideChat({app,path}:Props) {
  const {data,setData,controls,busy,run}=usePanel<{messages:SideChatMessage[]}>({app,path});
  const [text,setText]=useState('');
  const [engine,setEngine]=useState('');
  const [pendingPrompt,setPendingPrompt]=useState<string|null>(null);
  const list=useRef<HTMLDivElement>(null);
  const entries=data?.messages??[];
  const locked=busy||!data||!app.connected||app.session?.status==='archived'||app.session?.importMode==='mirror';
  useEffect(()=>{if(list.current)list.current.scrollTop=list.current.scrollHeight;},[entries.length,pendingPrompt]);
  const submitSideChat=()=>{
    const promptText=text.trim();
    if(locked||!promptText)return;
    setText('');
    setPendingPrompt(promptText);
    void run(async ()=>{
      try{
        return await app.api.request<{messages:SideChatMessage[]}>(path,{method:'POST',body:{
          text:promptText,...(engine?{harnessId:engine}:{})
        }});
      }catch(err){
        setText((cur)=>cur.trim()?cur:promptText);
        throw err;
      }finally{
        setPendingPrompt(null);
      }
    },value=>{setData(value);});
  };
  async function promote() {
    if(locked||!entries.length||!await app.confirm('转为独立会话','用这段侧聊创建分叉会话，并切换到新会话。'))return;
    await run(()=>app.api.request<ForkSessionResult>(path+'/promote',{method:'POST',body:{}}),result=>{
      void app.refresh();app.openSession(result.session.id);
    });
  }
  async function clear() {
    if(locked||!entries.length||!await app.confirm('清空侧聊','此操作会删除本会话的侧聊记录，无法撤销。'))return;
    await run(()=>app.api.request<{ok:boolean}>(path,{method:'DELETE'}),result=>{
      if(!result.ok)throw Error('未确认清空结果，请刷新。');
      setData({messages:[]});
    });
  }
  return <Panel title="侧聊">
    <p>结合主会话近期上下文单独讨论，不污染主时间线；每次提问都会实际调用所选模型（只读模式）。</p>
    {controls}
    <div className="side-messages" ref={list}>
      {entries.map(m=><article key={m.id}>
        <strong>{m.role==='user'?'你':m.harnessId||'助手'}</strong>
        {m.role==='user'?<p className="turn-text">{m.text}</p>:<Answer text={m.text}/>}
        <CopyButton text={m.text} label="复制"/>
        <button type="button" className="text-btn" disabled={locked} onClick={()=>app.appendDraft(m.text)}>带到主草稿</button>
      </article>)}
      {pendingPrompt&&<>
        <article>
          <strong>你</strong>
          <p className="turn-text">{pendingPrompt}</p>
        </article>
        <div className="v10-live-status" role="status" aria-live="polite" data-phase="thinking">
          <div className="v10-live-status-head">
            <span className="v10-live-pulse" aria-hidden="true"/>
            <strong>{app.harnesses.find(h=>h.id===(engine||app.session?.harnessId))?.displayName||engine||app.session?.harnessId||'引擎'}</strong>
            <span>侧聊模型思考中…</span>
          </div>
        </div>
      </>}
    </div>
    <form onSubmit={e=>{e.preventDefault();submitSideChat();}}>
      <AtelierSelect aria-label="侧聊引擎" value={engine} onChange={e=>setEngine(e.target.value)} disabled={locked}>
        <option value="">当前引擎</option>
        {app.harnesses.filter(h=>h.health==='ready').map(h=><option value={h.id} key={h.id}>{h.displayName}</option>)}
      </AtelierSelect>
      <textarea aria-label="侧聊问题" rows={3} value={text} maxLength={16000} disabled={locked}
        onChange={e=>setText(e.target.value)}
        onKeyDown={e=>{if(!e.nativeEvent.isComposing&&e.keyCode!==229&&e.key==='Enter'&&!e.shiftKey){e.preventDefault();submitSideChat();}}}
        placeholder="提问，不写入主时间线（Enter 发送，Shift + Enter 换行）"/>
      <div className="flex">
        <button className="btn primary" disabled={locked||!text.trim()}>{pendingPrompt?'思考中…':'发送侧聊'}</button>
        <button type="button" className="btn" disabled={locked||!entries.length} onClick={()=>void promote()}>转为独立会话</button>
        <button type="button" className="text-btn" disabled={locked||!entries.length} onClick={()=>void clear()}>清空</button>
      </div>
    </form>
  </Panel>;
}

interface Instruction {name:string;relativePath:string;kind:'rules'|'skill';sizeBytes:number}
export function InstructionList({app,path,open}:{open:(path:string)=>void}&Props) {
  const {data,controls}=usePanel<{instructions:Instruction[]}>({app,path});
  return <Panel title="项目规则与技能">
    {controls}
    {data&&!data.instructions.length&&<p>项目中未发现规则或技能。</p>}
    {data?.instructions.map(item=><button key={item.relativePath} className="file-row" onClick={()=>open(item.relativePath)}>
      <Icon name={item.kind==='skill'?'spark':'paper'}/><span>{item.relativePath}</span>
      <small>{item.kind==='skill'?'技能':'规则'}</small>
    </button>)}
  </Panel>;
}

export function Compression(props:Props) {
  return disabledProvider(props.app,'session.compression.v1')
    ?<ServiceNotice app={props.app} service="session.compression.v1" label="上下文压缩"/>
    :<CompressionForm {...props}/>;
}

function CompressionForm({app,path}:Props) {
  const {data,setData,controls,busy,run}=usePanel<SessionCompressionStatus>({app,path});
  const [summary,setSummary]=useState('');
  const [budget,setBudget]=useState('12000');
  const locked=busy||!data||app.session?.status!=='idle'||app.session?.importMode==='mirror';
  async function compress(){
    if(locked||!await app.confirm('生成压缩摘要','将按当前配置处理会话记录，可能调用摘要模型并消耗额度。'))return;
    await run(()=>app.api.request<{status:SessionCompressionStatus;result:{combinedMarkdown:string;fallbackReason?:string}}>(
      path+'/compress',{method:'POST',body:{budgetChars:Number(budget)}}
    ),value=>{
      setData(value.status);setSummary(value.result.combinedMarkdown);
      if(value.result.fallbackReason)app.notify(value.result.fallbackReason,'info');
    });
  }
  return <Panel title="上下文压缩">
    {controls}
    {data&&<p>已缓存 {data.chunks.length} 段 · 原文 {data.totalOriginalChars.toLocaleString()} 字符 · 摘要 {data.totalCompressedChars.toLocaleString()} 字符</p>}
    <form onSubmit={e=>{e.preventDefault();void compress();}}>
      <label>目标字符数<input required type="number" min="400" max="200000" value={budget} onChange={e=>setBudget(e.target.value)}/></label>
      <button className="btn primary" disabled={locked}>生成摘要</button>
    </form>
    {summary&&<><Answer text={summary}/><CopyButton label="复制摘要" text={summary}/></>}
    {data?.symbolOutlineMarkdown&&<details><summary>符号索引</summary><Answer text={data.symbolOutlineMarkdown}/></details>}
  </Panel>;
}

export function Worktrees({app,path}:Props) {
  const {data,setData,controls,busy,run,reload}=usePanel<{worktrees:GitWorktreeEntry[];blockingTerminalsByPath?:Record<string,unknown[]>}>({app,path});
  const [branch,setBranch]=useState('');
  const [base,setBase]=useState('');
  const create=async()=>{
    if(!branch.trim()||busy||!await app.confirm('创建工作树','将在项目中创建分支 '+branch.trim()+' 和独立工作目录。'))return;
    await run(()=>app.api.request<{worktrees:GitWorktreeEntry[]}>(path,{method:'POST',body:{
      branchName:branch.trim(),baseBranch:base.trim()||undefined
    }}),value=>{setData(value);setBranch('');setBase('');reload();});
  };
  return <Surface title="Git 工作树" icon="git">
    {controls}
    {data?.worktrees.map(w=><div className="route-row" key={w.path}><div className="fit">
      <strong>{w.branch??w.headSha?.slice(0,9)??'未绑定分支'} {w.isMain?'· 主工作树':''}</strong>
      <p>{w.path}</p><small>{w.dirtyCount} 处改动 · {w.linkedSessionIds.length} 条关联会话 {w.locked?'· 已锁定':''}</small>
      <div className="tree-links">{app.sessions.filter(s=>w.linkedSessionIds.includes(s.id)).map(s=>
        <button className="text-btn" key={s.id} onClick={()=>app.openSession(s.id)}><Icon name="terminal" size={14}/>{s.title}</button>)}</div>
    {!w.isMain&&<TreeActions key={[w.branch,w.headSha,data.worktrees.find(t=>t.isMain)?.headSha].join(':')} app={app} tree={w} base={data.worktrees.find(t=>t.isMain)} busy={busy} path={path} blockers={data.blockingTerminalsByPath?.[w.path]?.length??0} execute={fn=>void run(fn,reload)}/>}
    </div><CopyButton text={w.path} label="复制路径"/></div>)}
    <form className="filters" onSubmit={e=>{e.preventDefault();void create();}}>
      <input placeholder="新分支名" aria-label="新分支名" required maxLength={120} value={branch} disabled={busy} onChange={e=>setBranch(e.target.value)}/>
      <input placeholder="基准分支（可选）" aria-label="基准分支" maxLength={120} value={base} disabled={busy} onChange={e=>setBase(e.target.value)}/>
      <button className="btn primary" disabled={busy||!data||!branch.trim()}>创建工作树</button>
    </form>
  </Surface>;
}

export function LocalUsage({app}:{app:DeskApp}) {
  const [accounts,setAccounts]=useState<HarnessAccountUsage[]>();
  const [error,setError]=useState('');
  const [busy,setBusy]=useState(false);
  const [revision,setRevision]=useState(0);
  useEffect(()=>{
    const ctl=new AbortController();
    setError('');setBusy(true);
    void app.api.invoke<HarnessAccountUsage[]>('harness.usage.v1','listAccounts',[{}],{signal:ctl.signal}).then(value=>{
      if(!ctl.signal.aborted)setAccounts(Array.isArray(value)?value:[]);
    },e=>{if(!ctl.signal.aborted)setError(problem(e));})
      .finally(()=>{if(!ctl.signal.aborted)setBusy(false);});
    return ()=>ctl.abort();
  },[app.api,revision]);
  return <Surface title="本地用量" icon="wave">
    <div className="extra-status">
      {error&&<p role="alert">{error}</p>}
      <button className="text-btn" disabled={busy} onClick={()=>setRevision(n=>n+1)}>{busy?'处理中…':'刷新'}</button>
    </div>
    <p>仅展示已记录的本地用量。账号额度请在对应引擎的官方客户端查看。</p>
    {accounts&&!accounts.length&&<p>尚无用量记录。</p>}
    {accounts?.map((a,i)=><div className="route-row" key={a.instanceId??a.harnessId+i}>
      <div className="fit"><strong>{a.displayName}</strong>
      <p>{a.localSessionCount} 条会话 · 输入 {a.localInputTokens.toLocaleString()} · 输出 {a.localOutputTokens.toLocaleString()} · 缓存 {a.localCachedTokens.toLocaleString()} Token</p>
      {a.error&&<small>{a.error}</small>}</div>
    </div>)}
  </Surface>;
}

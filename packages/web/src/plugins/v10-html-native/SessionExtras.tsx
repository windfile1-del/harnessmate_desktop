import { AtelierSelect } from './AtelierSelect';
import { TreeActions } from './GitActions';
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { ForkSessionResult, GitWorktreeEntry, HarnessAccountUsage, ReasoningEffort, SessionCompressionStatus, SideChatMessage } from '@harnessmate/protocol';
import type { DeskApp } from './desk-types';
import { Answer, CopyButton } from './Answer';
import { Icon, Surface } from './blue-ui';
import { disabledProvider, ServiceNotice } from './OptionalService';
import {
  applySideChatEngineChange,
  applySideChatModelChange,
  buildSideChatRequestPayload,
  DEFAULT_SIDE_CHAT_SELECTION,
  EFFORT_LABELS,
  formatSideChatModeLabel,
  resolveModelDisplayName,
  resolveSideChatSelection,
  SIDE_CHAT_QUICK_PROMPTS,
  type SideChatSelectionState,
} from './side-chat-state';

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
    <button type="button" className="btn subtle" disabled={busy} onClick={()=>setRevision(n=>n+1)}>{busy?'处理中…':'刷新'}</button>
  </div>;
  return {data,setData,controls,busy,run,reload:()=>setRevision(n=>n+1)};
}

function Panel({title,children}:{title:string;children:ReactNode}) {
  return <section className="panel-card extra-panel"><h3>{title}</h3>{children}</section>;
}

export function SideChat({app,path}:Props) {
  const {data,setData,controls,busy,run}=usePanel<{messages:SideChatMessage[]}>({app,path});
  const [text,setText]=useState('');
  const [selection,setSelection]=useState<SideChatSelectionState>(DEFAULT_SIDE_CHAT_SELECTION);
  const [pendingPrompt,setPendingPrompt]=useState<string|null>(null);
  const list=useRef<HTMLDivElement>(null);
  const entries=data?.messages??[];
  const locked=busy||!data||!app.connected||app.session?.status==='archived'||app.session?.importMode==='mirror';
  const sessionId=app.session?.id??'';

  useEffect(()=>{
    setSelection(DEFAULT_SIDE_CHAT_SELECTION);
  },[sessionId]);

  const resolved=useMemo(
    ()=>resolveSideChatSelection(selection,app.session,app.harnesses),
    [selection,app.session,app.harnesses],
  );
  const readyHarnesses=useMemo(
    ()=>app.harnesses.filter(h=>h.health==='ready'),
    [app.harnesses],
  );
  const latestContextLabel=useMemo(()=>{
    for(let i=entries.length-1;i>=0;i--){
      const label=entries[i]?.contextMeta?.summaryLabel;
      if(label)return label;
    }
    if(app.session&&app.session.lastSeq>0){
      return `只读同步主会话最新上下文（seq #${app.session.lastSeq}）`;
    }
    return '只读读取主会话上下文，不污染主时间线';
  },[entries,app.session]);

  useEffect(()=>{if(list.current)list.current.scrollTop=list.current.scrollHeight;},[entries.length,pendingPrompt]);

  const submitSideChat=(overridePrompt?:string)=>{
    const promptText=(overridePrompt??text).trim();
    if(locked||!promptText)return;
    if(overridePrompt===undefined)setText('');
    setPendingPrompt(promptText);
    const body=buildSideChatRequestPayload(promptText,selection,app.session,app.harnesses);
    void run(async ()=>{
      try{
        return await app.api.request<{messages:SideChatMessage[]}>(path,{method:'POST',body});
      }catch(err){
        if(overridePrompt===undefined)setText((cur)=>cur.trim()?cur:promptText);
        throw err;
      }finally{
        setPendingPrompt(null);
      }
    },value=>{setData(value);});
  };

  async function promote() {
    if(locked||!entries.length||!await app.confirm('转为分叉会话','用这段侧聊创建独立分叉会话，并切换到新会话。'))return;
    await run(()=>app.api.request<ForkSessionResult>(path+'/promote',{method:'POST',body:{
      ...(resolved.effectiveHarnessId?{targetHarnessId:resolved.effectiveHarnessId}:{}),
    }}),result=>{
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

  const modeLabel=formatSideChatModeLabel(resolved.expectedMode);
  const resetToMain=()=>setSelection(DEFAULT_SIDE_CHAT_SELECTION);

  return <Panel title="侧聊">
    <div className="side-chat-head" aria-label="侧聊运行状态">
      <div className="side-chat-pills">
        <span className="side-pill" data-tone={resolved.expectedMode==='native'?'native':'readonly'}>{modeLabel}</span>
        <span className="side-pill" data-tone="target" title={`${resolved.engineDisplayName} · ${resolved.modelDisplayName}`}>
          {resolved.engineDisplayName} · {resolved.modelDisplayName}
          {resolved.effectiveEffort?` · ${resolved.effectiveEffort}`:''}
        </span>
        {resolved.isFollowingMain
          ?<span className="side-pill" data-tone="follow">跟随主会话</span>
          :<button type="button" className="side-pill side-pill-btn" disabled={locked} onClick={resetToMain} title="恢复继承主会话的引擎、模型与思考强度">跟随主会话</button>}
      </div>
      <p className="side-chat-context">{latestContextLabel}</p>
    </div>
    {controls}
    <div className="side-messages" ref={list}>
      {entries.length===0&&!pendingPrompt&&<div className="side-empty">
        <p>结合主会话最新上下文单独讨论，绝不写入主时间线；默认继承主会话引擎与模型，也可切换其他引擎横向对比。</p>
        <div className="side-quick-prompts" role="group" aria-label="快捷提问">
          {SIDE_CHAT_QUICK_PROMPTS.map(item=><button key={item.label} type="button" className="side-quick-chip" disabled={locked} onClick={()=>submitSideChat(item.prompt)}>{item.label}</button>)}
        </div>
      </div>}
      {entries.map((m,idx)=>{
        const isFailureStub=m.role==='assistant'&&m.text.startsWith('（侧聊未能从模型获取回答');
        const actorName=m.role==='user'?'你':(app.harnesses.find(h=>h.id===m.harnessId||h.kind===m.harnessId)?.displayName??m.harnessId??'助手');
        const msgModelLabel=resolveModelDisplayName(app.harnesses,m.harnessId,m.model);
        const prevUserPrompt=isFailureStub&&idx>0&&entries[idx-1]?.role==='user'?entries[idx-1]?.text:undefined;
        return <article key={m.id} data-role={m.role} data-error={isFailureStub||undefined}>
          <div className="side-msg-head">
            <strong>{actorName}</strong>
            <div className="side-msg-badges">
              {msgModelLabel&&<span className="side-meta-tag">{msgModelLabel}</span>}
              {m.reasoningEffort&&<span className="side-meta-tag">{m.reasoningEffort}</span>}
              {m.role==='assistant'&&<span className="side-meta-tag" data-tone={m.mode==='native'?'native':'readonly'}>{formatSideChatModeLabel(m.mode)}</span>}
            </div>
          </div>
          {m.role==='user'?<p className="turn-text">{m.text}</p>:<Answer text={m.text}/>}
          {m.role==='assistant'&&m.contextMeta?.summaryLabel&&<p className="side-msg-context">{m.contextMeta.summaryLabel}</p>}
          <div className="side-msg-actions">
            {!isFailureStub&&<>
              <CopyButton text={m.text} label="复制"/>
              <button type="button" className="text-btn" disabled={locked} onClick={()=>app.appendDraft(m.text)}>带到主草稿</button>
            </>}
            {isFailureStub&&prevUserPrompt&&<button type="button" className="text-btn" disabled={locked} onClick={()=>submitSideChat(prevUserPrompt)}>重试</button>}
          </div>
        </article>;
      })}
      {pendingPrompt&&<>
        <article data-role="user">
          <div className="side-msg-head"><strong>你</strong></div>
          <p className="turn-text">{pendingPrompt}</p>
        </article>
        <div className="v10-live-status" role="status" aria-live="polite" data-phase="thinking">
          <div className="v10-live-status-head">
            <span className="v10-live-pulse" aria-hidden="true"/>
            <strong>{resolved.engineDisplayName}</strong>
            <span>{resolved.modelDisplayName} · {modeLabel}思考中…</span>
          </div>
        </div>
      </>}
    </div>
    <form className="side-chat" onSubmit={e=>{e.preventDefault();submitSideChat();}}>
      <div className="side-chat-pickers">
        <AtelierSelect
          aria-label="侧聊引擎"
          value={selection.engine}
          onChange={e=>setSelection(prev=>applySideChatEngineChange(prev,e.target.value,app.session))}
          disabled={locked}
        >
          <option value="">跟随主会话（{resolved.mainEngineDisplayName}）</option>
          {readyHarnesses.map(h=><option value={h.id} key={h.id}>{h.displayName}</option>)}
        </AtelierSelect>
        <AtelierSelect
          aria-label="侧聊模型"
          value={selection.model}
          onChange={e=>setSelection(prev=>applySideChatModelChange(prev,e.target.value,app.session,app.harnesses))}
          disabled={locked}
        >
          <option value="">
            {resolved.isFollowingMainEngine
              ?`跟随主会话（${app.session?.model?resolveModelDisplayName(app.harnesses,app.session.harnessId,app.session.model):'引擎默认'}）`
              :`引擎默认${resolved.targetHarness?.defaultModelId?`（${resolveModelDisplayName(app.harnesses,resolved.targetHarness.id,resolved.targetHarness.defaultModelId)}）`:''}`}
          </option>
          {resolved.models.map(m=><option value={m.id} key={m.id}>{m.displayName||m.id}</option>)}
        </AtelierSelect>
        {resolved.supportedEfforts.length>0&&<AtelierSelect
          aria-label="侧聊思考强度"
          value={selection.reasoningEffort}
          onChange={e=>setSelection(prev=>({...prev,reasoningEffort:(e.target.value||'') as ''|ReasoningEffort}))}
          disabled={locked}
        >
          <option value="">
            {resolved.isFollowingMainEngine&&!selection.model&&app.session?.reasoningEffort
              ?`跟随主会话（${app.session.reasoningEffort}）`
              :'默认思考强度'}
          </option>
          {resolved.supportedEfforts.map(eff=><option value={eff} key={eff}>{EFFORT_LABELS[eff]??eff}</option>)}
        </AtelierSelect>}
      </div>
      <textarea aria-label="侧聊问题" rows={3} value={text} maxLength={16000} disabled={locked}
        onChange={e=>setText(e.target.value)}
        onKeyDown={e=>{if(!e.nativeEvent.isComposing&&e.keyCode!==229&&e.key==='Enter'&&!e.shiftKey){e.preventDefault();submitSideChat();}}}
        placeholder="提问，不写入主时间线（Enter 发送，Shift + Enter 换行）"/>
      <div className="flex side-chat-actions">
        <button className="btn primary" disabled={locked||!text.trim()}>{pendingPrompt?'思考中…':'发送侧聊'}</button>
        <button type="button" className="btn" disabled={locked||!entries.length} onClick={()=>void promote()}>转为分叉</button>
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

function formatCompactTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(Math.round(n));
}

export function downloadBlob(filename: string, content: string, mime: string) {
  try {
    const blob = new Blob([content], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
    return true;
  } catch {
    return false;
  }
}

export function LocalUsage({app}:{app:DeskApp}) {
  const [accounts,setAccounts]=useState<HarnessAccountUsage[]>();
  const [error,setError]=useState('');
  const [busy,setBusy]=useState(false);
  const [revision,setRevision]=useState(0);
  useEffect(()=>{
    const ctl=new AbortController();
    setError('');setBusy(true);
    void app.api.invoke<HarnessAccountUsage[]>('harness.usage.v1','listAccounts',[{localOnly:true}],{signal:ctl.signal}).then(value=>{
      if(!ctl.signal.aborted)setAccounts(Array.isArray(value)?value:[]);
    },e=>{if(!ctl.signal.aborted)setError(problem(e));})
      .finally(()=>{if(!ctl.signal.aborted)setBusy(false);});
    return ()=>ctl.abort();
  },[app.api,revision]);

  const list = accounts ?? [];
  const totalSessions = list.reduce((sum, a) => sum + (a.localSessionCount || 0), 0);
  const totalInput = list.reduce((sum, a) => sum + (a.localInputTokens || 0), 0);
  const totalOutput = list.reduce((sum, a) => sum + (a.localOutputTokens || 0), 0);
  const totalCached = list.reduce((sum, a) => sum + (a.localCachedTokens || 0), 0);
  const totalEffectivePromptInput = list.reduce((sum, a) => {
    const inp = a.localInputTokens || 0;
    const cached = a.localCachedTokens || 0;
    // Anthropic reports uncached input separately from cache-read tokens (cached > inp),
    // whereas OpenAI/Codex reports total input tokens including cached tokens.
    return sum + ((a.driverId ?? a.harnessKind) === 'claude' ? inp + cached : Math.max(inp, cached));
  }, 0);
  const totalTokens = totalInput + totalOutput;
  const cacheHitRate = totalEffectivePromptInput > 0 ? Math.min(100, Math.round((totalCached / totalEffectivePromptInput) * 100)) : 0;
  const activeEngines = list.filter((a) => a.localSessionCount > 0 || a.localInputTokens + a.localOutputTokens > 0).length;

  const ranked = [...list]
    .map((a) => ({ account: a, tokens: (a.localInputTokens || 0) + (a.localOutputTokens || 0) }))
    .sort((a, b) => b.tokens - a.tokens || b.account.localSessionCount - a.account.localSessionCount);
  const maxEngineTokens = Math.max(1, ...ranked.map((r) => r.tokens));

  const dailyMap = new Map<string, number>();
  for (const a of list) {
    for (const b of a.dailyBuckets ?? []) {
      dailyMap.set(b.date, (dailyMap.get(b.date) ?? 0) + (b.tokens || 0));
    }
  }
  const dailySeries = [...dailyMap.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .slice(-14);
  const maxDaily = Math.max(1, ...dailySeries.map(([, v]) => v));

  const exportCsv = () => {
    const header = ['engine', 'harnessId', 'sessions', 'inputTokens', 'outputTokens', 'cachedTokens', 'cacheHitPct'];
    const rows = list.map((a) => {
      const inp = a.localInputTokens || 0;
      const cached = a.localCachedTokens || 0;
      const effectiveInp = cached > inp ? inp + cached : inp;
      const hit = effectiveInp > 0 ? Math.min(100, Math.round((cached / effectiveInp) * 100)) : 0;
      const esc = (v: string) => `"${v.replace(/"/g, '""')}"`;
      return [esc(a.displayName), esc(a.harnessId), a.localSessionCount, a.localInputTokens, a.localOutputTokens, a.localCachedTokens, `${hit}%`].join(',');
    });
    const ok = downloadBlob(`harnessmate-local-usage-${new Date().toISOString().slice(0, 10)}.csv`, [header.join(','), ...rows].join('\n'), 'text/csv;charset=utf-8');
    app.notify(ok ? '已导出 CSV 用量报表' : '导出失败', ok ? 'ok' : 'error');
  };

  const exportJson = () => {
    const payload = {
      exportedAt: new Date().toISOString(),
      summary: { totalSessions, totalInput, totalOutput, totalCached, totalTokens, cacheHitRatePct: cacheHitRate, activeEngines },
      engines: list.map((a) => ({
        displayName: a.displayName,
        harnessId: a.harnessId,
        sessions: a.localSessionCount,
        inputTokens: a.localInputTokens,
        outputTokens: a.localOutputTokens,
        cachedTokens: a.localCachedTokens,
      })),
    };
    const ok = downloadBlob(`harnessmate-local-usage-${new Date().toISOString().slice(0, 10)}.json`, JSON.stringify(payload, null, 2), 'application/json;charset=utf-8');
    app.notify(ok ? '已导出 JSON 用量报表' : '导出失败', ok ? 'ok' : 'error');
  };

  return <div className="hm-usage-view">
    <div className="hm-kpi-strip" aria-label="本地用量总览">
      <div className="hm-kpi-card">
        <span className="hm-kpi-label">累计会话</span>
        <strong className="hm-kpi-val">{totalSessions.toLocaleString()}</strong>
        <small>{activeEngines} 个活跃引擎</small>
      </div>
      <div className="hm-kpi-card">
        <span className="hm-kpi-label">累计 Token</span>
        <strong className="hm-kpi-val">{formatCompactTokens(totalTokens)}</strong>
        <small>输入 {formatCompactTokens(totalInput)} · 输出 {formatCompactTokens(totalOutput)}</small>
      </div>
      <div className="hm-kpi-card">
        <span className="hm-kpi-label">缓存命中率</span>
        <strong className="hm-kpi-val">{cacheHitRate}%</strong>
        <small>缓存读取 {formatCompactTokens(totalCached)}</small>
      </div>
      <div className="hm-kpi-card">
        <span className="hm-kpi-label">统计来源</span>
        <strong className="hm-kpi-val">纯本地</strong>
        <small>不主动探测远端额度</small>
      </div>
    </div>

    <Surface title="本地用量明细与分布" icon="wave">
      <div className="extra-status">
        {error&&<p role="alert">{error}</p>}
        <div className="flex" style={{gap:8,flexWrap:'wrap'}}>
          <button type="button" className="btn subtle" disabled={!list.length} onClick={exportCsv}><Icon name="download" size={13}/> 导出 CSV</button>
          <button type="button" className="btn subtle" disabled={!list.length} onClick={exportJson}><Icon name="download" size={13}/> 导出 JSON</button>
          <button type="button" className="btn subtle" disabled={busy} onClick={()=>setRevision(n=>n+1)}>{busy?'处理中…':'刷新'}</button>
        </div>
      </div>
      <p className="meta">仅汇总本机数据库已记录的会话与 Token 用量。账号配额与账单请在对应引擎的官方客户端查看。</p>
      {accounts&&!accounts.length&&<p>尚无用量记录。</p>}
      {ranked.length>0&&<div className="hm-usage-bars" aria-label="引擎 Token 占比">
        {ranked.map(({account: a, tokens}, i)=>{
          const pct = totalTokens > 0 ? Math.round((tokens / totalTokens) * 100) : 0;
          const barW = tokens > 0 ? Math.max(4, Math.round((tokens / maxEngineTokens) * 100)) : 0;
          return <div className="hm-usage-bar-row" key={a.instanceId??a.harnessId+i}>
            <div className="hm-usage-bar-head">
              <strong>{a.displayName}</strong>
              <span className="meta">{a.localSessionCount} 条会话 · {tokens.toLocaleString()} Token ({pct}%)</span>
            </div>
            <div className="hm-usage-bar-track" aria-hidden="true">
              <div className="hm-usage-bar-fill" style={{width:`${barW}%`}}/>
            </div>
            <small className="meta">输入 {a.localInputTokens.toLocaleString()} · 输出 {a.localOutputTokens.toLocaleString()} · 缓存 {a.localCachedTokens.toLocaleString()}</small>
            {a.error&&<small className="meta">{a.error}</small>}
          </div>;
        })}
      </div>}
      {dailySeries.length>0&&<div className="hm-usage-daily" aria-label="近 14 天用量趋势">
        <h4>近 {dailySeries.length} 天用量趋势</h4>
        <div className="hm-sparkline">
          {dailySeries.map(([date, tokens])=><div key={date} className="hm-spark-col" title={`${date}: ${tokens.toLocaleString()} Token`}>
            <div className="hm-spark-bar" style={{height:`${Math.max(8, Math.round((tokens / maxDaily) * 100))}%`}}/>
            <span>{date.slice(5)}</span>
          </div>)}
        </div>
      </div>}
    </Surface>
  </div>;
}

import { useEffect, useState } from 'react';
import type { CanonicalEvent, ContextPreview, ContextSyncMode, Session } from '@harnessmate/protocol';
import type { DeskApp } from './desk-types';

type Coverage = NonNullable<ContextPreview['coverage']>;
function CoverageLine({info}: {info?: Coverage}) {
  if (!info) return null;
  const native = info.native === 'resume' ? '复用原生会话' : info.native === 'reset' ? '重建原生会话' : '新建原生会话';
  return <div className="hm-transfer-stats">
    <strong>{native}</strong>
    {info.reason && <span>{info.reason === 'context_budget_overflow' ? '窗口余量不足' : '上次交付未确认'}</span>}
    <span>保留 {info.retainedTurns} 轮{info.shortenedTurns > 0 && '（其中 ' + info.shortenedTurns + ' 轮有删节）'}</span>
    <span>窗口外 {info.earlierTurns} 轮</span><span>省略 {info.omittedItems} 项</span>
    {info.interruptedTurns > 0 && <strong>中断或失败 {info.interruptedTurns} 轮</strong>}
    {info.cohortResults > 0 && <strong>子任务结果 {info.cohortResults} 批</strong>}
  </div>;
}

export function HandoffPreview({app,session,target,mode}: {
  app:DeskApp; session:Session; target:string; mode:ContextSyncMode;
}) {
  const [open,setOpen] = useState(false);
  const [revision,refresh] = useState(0);
  const [result,setResult] = useState<{key:string; preview?:ContextPreview; error?:string}>();
  const api = app.api;
  const key = JSON.stringify([session.id,session.lastSeq,target,mode,revision]);
  useEffect(()=>{
    if (!open || !target) return;
    const controller = new AbortController();
    const url = '/api/v1/sessions/' + encodeURIComponent(session.id) + '/context-preview?' +
      new URLSearchParams({targetHarnessId:target,syncMode:mode});
    const timer = setTimeout(()=>{
      void api.get<{preview:ContextPreview}>(url,controller.signal).then(({preview})=>{
        if (controller.signal.aborted) return;
        if (preview.sessionId !== session.id || preview.targetHarnessId !== target) throw new Error('交接目标已变化');
        setResult({key,preview});
      }).catch(()=>{
        if (!controller.signal.aborted) setResult({key,error:'暂时无法预览，请检查交接插件或重试。'});
      });
    },180);
    return ()=>{clearTimeout(timer);controller.abort();};
  },[api,key,open,session.id,target,mode]);
  const current = result?.key === key ? result : undefined;
  const preview = current?.preview;
  return <div className="hm-transfer">
    <button className="btn subtle" type="button" disabled={!target} aria-expanded={open}
      onClick={()=>setOpen(!open)}>{open?'收起预览':'预览下次交接'}</button>
    {open && <div>
      {current?.error ? <p role="alert">{current.error}<button type="button" onClick={()=>refresh(v=>v+1)}>重试</button></p> :
        !preview ? <p role="status">正在整理会话记录…</p> : <>
        <CoverageLine info={preview.coverage}/>
        <p>截至事件 #{preview.currentLastSeq} · 预计 {preview.estimatedTokens} / {preview.budgetTokens} tokens</p>
        <pre tabIndex={0}>{preview.compiledMarkdown}</pre>
        <small>预览按当前记录生成。发送时重新计算，最终以交接记录为准。</small>
      </>}
    </div>}
  </div>;
}

export function receiptState(snapshot:CanonicalEvent, events:readonly CanonicalEvent[]) {
  const same = events.filter(e=>e.sessionId===snapshot.sessionId && e.turnId===snapshot.turnId);
  if (same.some(e=>e.type==='turn.failed'||e.type==='turn.cancelled')) return '本轮中断或失败';
  const delivered = same.some(e=>e.type==='handoff.snapshot_delivered' &&
    Boolean(snapshot.payload.snapshotId) && e.payload.snapshotId===snapshot.payload.snapshotId &&
    e.payload.driver===snapshot.payload.driver && e.payload.targetHarnessId===snapshot.payload.targetHarnessId);
  if (!delivered) return '发送未确认';
  return same.some(e=>e.type==='turn.completed') ? '已发送 · 轮次完成' : '已发送 · 轮次完成未确认';
}

export function HandoffHistory({app,session}: {app:DeskApp;session:Session}) {
  const events = app.events.filter(e=>e.sessionId===session.id);
  const snapshots = events.filter(e=>e.type==='handoff.snapshot').reverse();
  const [limit,setLimit] = useState(5);
  return <section className="hm-transfer" aria-label="交接记录">
    <strong>交接记录</strong>
    <p>显示已加载的发送内容。回执可确认传输，无法证明模型理解或持续保留了全部历史。</p>
    {!snapshots.length && <p>本页暂无交接记录。</p>}
    {snapshots.slice(0,limit).map(event=>{
      const p = event.payload;
      const content = typeof p.content==='string' ? p.content : JSON.stringify(p.content ?? p.sections,null,2);
      return <details key={event.seq}>
        <summary>#{event.seq} → {String(p.targetHarnessId ?? '未知引擎')} · {receiptState(event,events)}</summary>
        <p>{String(p.driver ?? '')} · 截至 #{String(p.coveredUpToSeq ?? '未知')}</p>
        <CoverageLine info={p.coverage as Coverage | undefined}/>
        <pre tabIndex={0}>{content || '没有保存正文'}</pre>
      </details>;
    })}
    {limit<snapshots.length ? <button type="button" className="btn subtle" onClick={()=>setLimit(v=>v+5)}>更多记录</button> :
      app.eventsMore && <button type="button" className="btn subtle" disabled={app.eventsLoading} onClick={()=>void app.loadMoreEvents()}>加载更早历史</button>}
    <HandoffPreview app={app} session={session} target={session.harnessId} mode={session.contextSyncMode ?? 'auto'}/>
  </section>;
}

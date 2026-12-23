import { useEffect, useState } from 'react';
import type { HarnessAccountUsage } from '@harnessmate/protocol';
import type { DeskApi, DeskApp } from './desk-types';
import { downloadBlob, LocalUsage } from './SessionExtras';
import { UsageAccounts } from './UsageAccounts';
import { DailyHeatmap, UsageCharts } from './UsageCharts';
import { bounds, cached, compact, day, duration, exportLog, group, model, money, seconds, shift, speed, statusNames, summarize, tokens, type Row } from './usage-metrics';
import usageCss from './usage-center.css?inline';

type Page={rows:Row[];available:boolean;next:{source:number;before?:number}|null};
export async function readLog(api:DeskApi,signal:AbortSignal,limit:number){
  const selection=await api.get<{status:string;instanceId:string}>('/api/v1/plugins/services/resolve?contract=harness.usage.v1',signal);
  if(selection.status!=='ready'||!selection.instanceId)throw Error('请先启用并绑定用量插件');
  const url='/api/v1/plugin-instances/'+encodeURIComponent(selection.instanceId)+'/routes/log';
  const rows:Row[]=[];
  let cursor:Page['next']=null,partial=false;
  const seen=new Set<string>();
  do{
    const path=url+(cursor?'?source='+cursor.source+(cursor.before?'&before='+cursor.before:''):'');
    if(seen.has(path))throw Error('日志分页游标异常');
    seen.add(path);
    const page:Page=await api.get<Page>(path,signal);
    signal.throwIfAborted();
    if(!page.available)partial=true;
    rows.push(...page.rows);
    cursor=page.next;
  }while(cursor&&rows.length<limit);
  return {rows:rows.sort((a,b)=>b.startedAt-a.startedAt),more:Boolean(cursor),partial};
}

const size=30;
function LogTable({app,rows,sessions}:{app:DeskApp;rows:Row[];sessions:boolean}){
  const [page,setPage]=useState(0);
  const groups=sessions?group(rows,r=>r.sessionId).sort((a,b)=>b[1].reduce((n,r)=>n+tokens(r),0)-a[1].reduce((n,r)=>n+tokens(r),0)):null;
  const count=groups?.length??rows.length;
  const pages=Math.ceil(count/size),index=Math.min(page,pages-1),offset=index*size;
  const headings=sessions?['会话','项目','最近运行','运行','Token','缓存读取','费用','累计耗时']:['运行时间','会话','引擎 / 实例','请求模型','实际模型','输入','输出','缓存读取','费用','首段','耗时','Token/s','状态'];
  return <section className="uc-box">
    <div className="uc-row"><strong>{sessions?'会话排行':'运行日志'} · {count}</strong><span className="uc-push"/>
      <button disabled={!index} onClick={()=>setPage(index-1)}>上一页</button>{index+1} / {pages}
      <button disabled={index+1>=pages} onClick={()=>setPage(index+1)}>下一页</button>
    </div>
    <div className="uc-scroll"><table>
      <thead><tr>{headings.map(t=><th key={t}>{t}</th>)}</tr></thead>
      <tbody>{groups?groups.slice(offset,offset+size).map(([id,list])=>{
        const s=summarize(list),r=list[0]!;
        return <tr key={id}><td><button onClick={()=>app.openSession(id)}>{r.title||id}</button></td><td>{r.project}</td><td>{new Date(r.startedAt).toLocaleString()}</td>
          <td>{list.length}</td><td>{s.reported?compact(s.input+s.output):'—'}</td><td>{s.cache==null?'—':compact(s.cache)}</td>
          <td>{money(s.cost)}{s.cost!=null&&s.unpriced?'+':''}</td><td>{seconds(s.ms)}</td></tr>;
      }):rows.slice(offset,offset+size).map(r=><tr key={r.runId}>
        <td>{new Date(r.startedAt).toLocaleString()}<small>{r.usageSource==='local-history'?'本机生成记录':r.usageSource==='difference'?'历史差分':r.usageSource==='unknown'?'用量未知':''}</small></td>
        <td><button onClick={()=>app.openSession(r.sessionId,r.turnId)} title={r.title}>{r.title||r.sessionId}</button><small>{r.project}</small></td>
        <td>{r.driverId}<small>{r.instanceId}</small></td><td>{r.model??'—'}</td><td>{r.actualModel??'—'}</td>
        <td>{r.usage?.inputTokens.toLocaleString()??'—'}</td><td>{r.usage?.outputTokens.toLocaleString()??'—'}</td><td>{cached(r)?.toLocaleString()??'—'}</td>
        <td>{money(r.usage?.costUsd)}</td><td>{seconds(r.firstOutputMs)}</td><td>{seconds(duration(r))}</td>
        <td>{speed(r)?.toFixed(1)??'—'}</td><td className={r.status==='failed'||r.status==='interrupted'?'uc-warn':''}>{statusNames[r.status]}<small>{r.failureClass}</small></td>
      </tr>)}</tbody>
    </table></div>
  </section>;
}

const tabs=['概览','账号管理','运行日志','会话分析','本地汇总'];
const ranges=['今天','24 小时','7 天','30 天','90 天','全部','自定义'];
export function UsageCenter({app}:{app:DeskApp}){
  const [tab,setTab]=useState('概览');
  const [accounts,setAccounts]=useState<HarnessAccountUsage[]>([]);
  const [log,setLog]=useState<Awaited<ReturnType<typeof readLog>>>({rows:[],partial:false,more:false});
  const [accountError,setAccountError]=useState(''),[logError,setLogError]=useState('');
  const [refresh,setRefresh]=useState({force:false});
  const [interval,setIntervalSeconds]=useState(0);
  const [limit,setLimit]=useState(5000);
  const [busy,setBusy]=useState(false);
  const [range,setRange]=useState('7 天');
  const [from,setFrom]=useState(day(shift(new Date(),-6))),[to,setTo]=useState(day(new Date()));
  const [query,setQuery]=useState('');
  const [filters,setFilters]=useState<Record<string,string>>({});
  const reload=()=>setRefresh({force:true});
  useEffect(()=>{
    const ctl=new AbortController(),signal=ctl.signal;
    setBusy(true);
    const accountTask=app.api.invoke<HarnessAccountUsage[]>('harness.usage.v1','listAccounts',[{forceRefresh:refresh.force}],{signal})
      .then(a=>{if(!signal.aborted){setAccounts(a);setAccountError('');}})
      .catch(()=>{if(!signal.aborted)setAccountError('无法更新额度，请检查用量插件。已有记录可能过期。');});
    const logTask=readLog(app.api,signal,limit).then(value=>{
      if(!signal.aborted){setLog(value);setLogError('');}
    }).catch(()=>{if(!signal.aborted)setLogError('本机运行日志加载失败，请检查插件和连接。已有记录可能过期。');});
    void Promise.all([accountTask,logTask]).finally(()=>{if(!signal.aborted)setBusy(false);});
    return ()=>ctl.abort();
  },[refresh,app.api,limit]);
  useEffect(()=>{
    if(!interval||busy||!app.connected)return;
    const timer=setInterval(()=>{if(!document.hidden)setRefresh({force:false});},interval*1000);
    return ()=>clearInterval(timer);
  },[interval,busy,app.connected]);

  const {start,end}=bounds(range,from,to,new Date());
  const fields:Record<string,(r:Row)=>string>={'引擎':r=>r.driverId,'账号实例':r=>r.instanceId,'模型':model,'项目':r=>r.project,'状态':r=>statusNames[r.status]};
  const rows=log.rows.filter(r=>r.startedAt>=start&&r.startedAt<end&&Object.entries(fields).every(([key,f])=>!filters[key]||filters[key]===f(r))
    &&[r.title,r.sessionId,r.driverId,r.instanceId,r.model,r.actualModel,r.project,r.failureClass].join(' ').toLowerCase().includes(query.trim().toLowerCase()));
  const s=summarize(rows),sessions=tab==='会话分析',manage=tab==='账号管理';
  function save(csv:boolean){
    if(!downloadBlob('harnessmate-runs-'+day(new Date())+(csv?'.csv':'.json'),exportLog(rows,csv),csv?'text/csv;charset=utf-8':'application/json'))app.notify('导出失败','error');
  }
  return <div className="uc"><style>{usageCss}</style>
    <nav className="uc-row" aria-label="账号与用量">{tabs.map(t=><button key={t} onClick={()=>setTab(t)} aria-pressed={t===tab}>{t}</button>)}
      {tab!=='本地汇总'&&<>
        <select aria-label="自动刷新" className="uc-push" value={interval} onChange={e=>setIntervalSeconds(Number(e.target.value))}>
          <option value={0}>手动刷新</option>{[60,300,900].map(n=><option key={n} value={n}>{n/60} 分钟</option>)}
        </select><button onClick={reload} disabled={busy||!app.connected}>{busy?'更新中…':'刷新'}</button>
      </>}
    </nav>
    {tab==='本地汇总'?<LocalUsage app={app}/>:<>
      {(manage||tab==='概览')&&<>
        {accountError&&<p role="alert">{accountError}</p>}
        <UsageAccounts app={app} accounts={accounts} manage={manage} reload={reload}/>
      </>}
      {!manage&&<>
        <div className="uc-row">
          {ranges.map(t=><button key={t} aria-pressed={range===t} onClick={()=>setRange(t)}>{t}</button>)}
          {range==='自定义'&&<><input type="date" aria-label="开始日期" value={from} onChange={e=>setFrom(e.target.value)}/> 至 <input type="date" aria-label="结束日期" value={to} onChange={e=>setTo(e.target.value)}/></>}
          <button className="uc-push" disabled={!rows.length} onClick={()=>save(true)}>导出 CSV</button>
          <button disabled={!rows.length} onClick={()=>save(false)}>导出 JSON</button>
        </div>
        <div className="uc-row">
          {Object.entries(fields).map(([key,f])=><select key={key} aria-label={key} value={filters[key]??''} onChange={e=>setFilters({...filters,[key]:e.target.value})}>
            <option value="">全部{key}</option>{[...new Set(log.rows.map(f))].map(v=><option key={v}>{v}</option>)}
          </select>)}
          <input placeholder="搜索会话、模型、实例" value={query} onChange={e=>setQuery(e.target.value)}/>
          <button onClick={()=>{setQuery('');setFilters({});}}>清除筛选</button>
        </div>
        <small>按本机运行统计，一轮可含多次模型调用。AGY 本地生成记录含缓存读取。账号按引擎实例归属。首段取首次文本事件，速度按整轮耗时计算。费用仅计引擎报告值。</small>
        {logError&&<p role="alert">{logError}</p>}
        {log.partial&&<p role="alert">部分会话数据源未提供运行日志，仅汇总可用记录。</p>}
        {log.more&&<div className="uc-row">当前仅统计已加载的 {log.rows.length} 条记录。<button disabled={busy} onClick={()=>setLimit(limit+5000)}>再加载 5,000 条</button></div>}
        <div className="uc-kpis">
          <div>Token<strong>{s.reported?compact(s.input+s.output):'—'}</strong><small>输入 {s.reported?compact(s.input):'—'} · 输出 {s.reported?compact(s.output):'—'}</small></div>
          <div>{sessions?'会话':'运行'}<strong>{sessions?new Set(rows.map(r=>r.sessionId)).size:rows.length}</strong><small>{s.failed} 次失败或中断 · {rows.length-s.reported} 次用量未知</small></div>
          <div>费用<strong>{money(s.cost)}{s.cost!=null&&s.unpriced?'+':''}</strong><small>{s.unpriced} 次未计价</small></div>
          <div>缓存命中率<strong>{s.hit}</strong><small>读取 {s.cache==null?'—':compact(s.cache)}</small></div>
          <div>输出 Token/s<strong>{s.speed}</strong><small>平均首段 {seconds(s.first)}</small></div>
        </div>
        {!rows.length?<section className="uc-box">{end<=start?'请检查日期范围':busy?'正在读取运行日志…':'没有匹配的运行记录。历史会话汇总可在「本地汇总」查看。'}</section>:<>
          {tab==='运行日志'&&<DailyHeatmap rows={rows} end={end}/>}
          {tab!=='运行日志'&&<UsageCharts rows={rows} sessions={sessions} start={start} end={end}/>}
          {tab!=='概览'&&<LogTable key={JSON.stringify([range,from,to,query,filters,sessions])} rows={rows} sessions={sessions} app={app}/>}
        </>}
      </>}
    </>}
  </div>;
}

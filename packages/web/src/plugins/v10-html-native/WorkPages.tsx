import { Answer } from './Answer';
import { AtelierSelect } from './AtelierSelect';
import { disabledProvider, ServiceNotice } from './OptionalService';
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { SecretRequestSpecSchema, UserQuestionSpecSchema, type CanonicalEvent, type CustomRiskRule, type Session, type SessionTaskState, type SessionTriageState, type UpdateSessionTriageRequest } from '@harnessmate/protocol';
import type { HistoryImportPreviewResponse, HistoryImportExecuteResponse, HistorySourceDiscoverResponse, HistorySummary, RuntimeRequestDto, SessionSearchQueryResponse } from '@harnessmate/plugin-api';
import { Page, Surface, Ribbon, Icon } from './blue-ui';
import { getCliEngineVisual } from './engine-profiles';
import type { DeskApp } from './desk-types';
import { combineHistoryPages, historyRefKey } from './history-discovery';
import { readArchiveReturnState, writeArchiveReturnState, readApprovalDetailTab, scopedApprovalDetailTab, type ArchiveFilter } from './work-route-state';

type Props = { app: DeskApp };
const requests = 'runtime.requests.v1';
const historySource = 'history.source.v1';
const historyImport = 'history.import.v1';
const errorText = (e: unknown) => e instanceof Error ? e.message : String(e);
const dateText = (ms: number) => Number.isFinite(ms) ? new Date(ms).toLocaleString() : '未提供';
const sessionUrl = (id: string, path = '') => '/api/v1/sessions/' + encodeURIComponent(id) + path;
const workspaceName = (app: DeskApp, id: string) => app.workspaces.find((w) => w.id === id)?.name ?? '未知项目';
const engineName = (app: DeskApp, s: Session) => app.harnesses.find((h) => h.id === s.harnessId)?.displayName ?? s.harnessKind;

function useLoad<T>(key: string, load: (signal: AbortSignal) => Promise<T>, refreshMs?: number) {
  const [revision, setRevision] = useState(0);
  const [snapshot, setSnapshot] = useState<{key: string; data?: T; error?: string}>({ key: '' });
  useEffect(() => {
    const controller = new AbortController();
    let inFlight = false;
    let failures = 0;
    let timer: number|undefined;
    const schedule = () => {
      if (refreshMs !== undefined && !controller.signal.aborted) {
        timer = window.setTimeout(() => void run(), Math.min(30_000, refreshMs * 2 ** failures));
      }
    };
    const run = async () => {
      if (inFlight || controller.signal.aborted) return;
      if (timer !== undefined) window.clearTimeout(timer);
      if (refreshMs !== undefined && document.hidden) { schedule(); return; }
      inFlight = true;
      try {
        const data = await load(controller.signal);
        failures = 0;
        if (!controller.signal.aborted) setSnapshot({ key, data });
      } catch (error) {
        failures = Math.min(failures + 1, 5);
        if (!controller.signal.aborted) setSnapshot(previous => ({
          ...(refreshMs !== undefined && previous.key === key ? previous : { key }),
          error: errorText(error),
        }));
      } finally {
        inFlight = false;
        schedule();
      }
    };
    const onVisible = () => { if (!document.hidden) void run(); };
    setSnapshot(previous => (refreshMs !== undefined && previous.key === key) ? previous : { key });
    void run();
    if (refreshMs !== undefined) document.addEventListener('visibilitychange', onVisible);
    return () => {
      controller.abort();
      if (timer !== undefined) window.clearTimeout(timer);
      if (refreshMs !== undefined) document.removeEventListener('visibilitychange', onVisible);
    };
  }, [key, revision, refreshMs]); // keyed by data scope and explicit refresh, not host object identity
  return { ...(snapshot.key === key ? snapshot : { key }), refresh: () => setRevision(v => v + 1) };
}

function Empty({ title, detail }: { title: string; detail?: string }) {
  return <div className="empty"><h3>{title}</h3>{detail && <p>{detail}</p>}</div>;
}

function B({ children, run, primary = false, disabled = false }: {children: ReactNode; run: () => void; primary?: boolean; disabled?: boolean}) {
  return <button className={primary ? 'btn primary' : 'btn'} type="button" onClick={run} disabled={disabled}>{children}</button>;
}

function Tabs({ entries, selected, change }: {entries: Array<[string,string]>; selected: string; change: (value:string) => void}) {
  return <div className="tabs" role="group">{entries.map(([id,label]) => <button key={id} className={'tab'+(id === selected ? ' current' : '')}
    type="button" aria-pressed={selected === id} onClick={() => change(id)}>{label}</button>)}</div>;
}

function Row({title, detail, action, children}: {title:string;detail?:string;action?:ReactNode;children?:ReactNode}) {
  return <div className="route-row"><div className="fit"><strong>{title}</strong>{detail && <p>{detail}</p>}{children}</div>{action}</div>;
}

function Archive({app}: Props) {
  const search = app.route.page === 'search';
  const page=search?'search':'history';
  const restore=readArchiveReturnState(app.route.tab);
  const saved=restore?.page===page?restore:null;
  const [filter, setFilter] = useState<ArchiveFilter>(saved?.filter??'active');
  const [query,setQuery] = useState(saved?.query??'');
  const [workspace,setWorkspace] = useState(saved?.workspace??'');
  const [driver,setDriver] = useState(saved?.driver??'');
  const inspect=(id:string)=>app.go('archive-detail',id,writeArchiveReturnState({page,filter,query,driver,workspace}));
  const [pageOffset,setPageOffset]=useState(0);
  const [searching,setSearching] = useState(false);
  const [result,setResult] = useState<SessionSearchQueryResponse | null>(null);
  const [failure,setFailure] = useState('');
  const [preview,setPreview] = useState<string | null>(null);
  const title = search ? '全局会话搜索' : '会话档案';
  const term = query.trim().toLocaleLowerCase();
  const rows = app.sessions.filter(s => (search || (filter === 'imports' ? s.importMode === 'attach' || s.importMode === 'mirror' : (s.status === 'archived') === (filter === 'archived')))
    && (!workspace || s.workspaceId === workspace) && (!driver || s.harnessKind === driver)
    && (!term || (s.title + ' ' + workspaceName(app, s.workspaceId)).toLocaleLowerCase().includes(term)));
  const clearResult = () => { setResult(null); setFailure(''); setPreview(null); };
  const perform = async (event?: FormEvent, offset = 0) => {
    event?.preventDefault();
    if (!search || !term || searching) return;
    setSearching(true); setFailure(''); setPreview(null);
    try { setResult(await app.api.invoke<SessionSearchQueryResponse>('session.search.v1', 'query', [{
      q: query.trim(), workspaceId: workspace || undefined, driverId: driver || undefined, limit:20, offset,
    }], {workspaceId: workspace || undefined})); setPageOffset(offset); }
    catch (e) {setResult(null); setFailure(errorText(e));}
    finally {setSearching(false);}
  };
  return <Page page={app.route.page} title={title} description={search ? '输入时筛选标题和项目，按 Enter 搜索消息正文。' : '查找、导入或恢复历史会话。'}
    actions={<B run={() => app.go(search ? 'history' : 'import')}>{search ? '前往会话档案' : '导入会话'}</B>}>
    {!search && <Tabs entries={ [['active','当前会话'],['archived','已归档'],['imports','导入记录']] } selected={filter} change={value=>{if(value==='active'||value==='archived'||value==='imports')setFilter(value);}}/>}
    <form className="filters" onSubmit={perform}>
      <label className="search"><Icon name="search" size={15}/><input aria-label="搜索历史会话" type="search" value={query} disabled={searching} onChange={e => {setQuery(e.target.value); clearResult();}} placeholder={search?'搜索标题、消息正文或项目':'筛选标题或项目'}/></label>
      <AtelierSelect aria-label="筛选引擎" value={driver} disabled={searching} onChange={e => {setDriver(e.target.value); clearResult();}}>
        <option value="">所有引擎</option>{[...new Set(app.harnesses.map(h=>h.kind).concat(app.sessions.map(s=>s.harnessKind)))].map(kind=><option key={kind} value={kind}>{app.harnesses.find(h=>h.kind===kind)?.displayName ?? getCliEngineVisual(kind).displayNameFallback}</option>)}
      </AtelierSelect>
      <AtelierSelect aria-label="筛选项目" value={workspace} disabled={searching} onChange={e=>{setWorkspace(e.target.value); clearResult();}}>
        <option value="">全部项目</option>{app.workspaces.map(w=><option key={w.id} value={w.id}>{w.name}</option>)}</AtelierSelect>
        {search&&<button className="btn" type="submit" disabled={!term || searching}>{searching ? '搜索中' : '搜索'}</button>}
    </form>
    {failure && <p role="alert">{failure}</p>}
    <div className="list-card">
      {result ? (result.hits.length ? result.hits.map(h => {
        const key=h.sessionId+':'+h.itemId;
        const hitEngine=app.harnesses.find(x=>x.id===h.driverId||x.kind===h.driverId)?.displayName ?? getCliEngineVisual(h.driverId).displayNameFallback;
        return <Row key={key} title={h.sessionTitle} detail={workspaceName(app,h.workspaceId)+' · '+hitEngine}
          action={<div className="flex"><B run={()=>setPreview(preview===key?null:key)}>预览</B><B primary run={()=>app.openSession(h.sessionId,h.turnId)}>打开</B></div>}>
          <p>{h.snippetText}</p>{preview===key && <div className="subsurface"><small>轮次 #{h.turnSeq} · {dateText(h.createdAt)}</small><p>{h.snippetText}</p></div>}
        </Row>;
      }) : <Empty title="没有匹配的会话"/>) : rows.map(s => search ? (
        <Row key={s.id} title={s.title} detail={workspaceName(app,s.workspaceId)+' · '+engineName(app,s)} action={<div className="flex">
          <B run={()=>inspect(s.id)}>预览</B><B primary run={()=>app.openSession(s.id)}>打开</B></div>}/>
      ) : <div className="hm-hist-item" key={s.id}>
        <button type="button" className="hist-row" onClick={()=>inspect(s.id)}>
          <span className="eng-icon"><Icon name="terminal" size={14}/></span><span><strong>{s.title}</strong><small>{workspaceName(app,s.workspaceId)} · {engineName(app,s)}</small></span>
          <small>{dateText(s.updatedAt)}</small><small>{s.importMode==='mirror'?'镜像':s.importMode==='attach'?'接管':s.status==='archived'?'归档':'会话'}</small><Icon name="chevron" size={12}/>
        </button>
        <div className="hm-hist-actions">
          <B disabled={s.status==='running'||s.status==='awaiting_approval'||!app.connected} run={()=>{void (app.archiveSession?app.archiveSession(s.id,s.status!=='archived'):app.api.request(sessionUrl(s.id),{method:'PATCH',body:{archived:s.status!=='archived'}}).then(()=>app.refresh()));}}>{s.status==='archived'?'恢复':'归档'}</B>
          <button type="button" className="btn danger" disabled={s.status==='running'||s.status==='awaiting_approval'||!app.connected||!app.deleteSession} onClick={()=>{void app.deleteSession?.(s.id);}}>删除</button>
        </div>
      </div>)}
      {!result && !rows.length && <Empty title="没有匹配的会话" detail="可更换关键词，或切换项目和引擎筛选。"/>}
    </div>
    {result&&(pageOffset>0||result.nextOffset!=null)&&<nav className="desk-pages" aria-label="搜索结果分页">
      <B disabled={searching||!pageOffset} run={()=>void perform(undefined,Math.max(0,pageOffset-20))}>上一页</B>
      <span>第 {Math.floor(pageOffset/20)+1} 页</span>
      <B disabled={searching||result.nextOffset==null} run={()=>void perform(undefined,result.nextOffset??0)}>下一页</B>
    </nav>}
  </Page>;
}

function RecordPage({app}: Props) {
  const id = app.route.id ?? '';
  const from=readArchiveReturnState(app.route.tab);
  const s = app.sessions.find(row=>row.id===id);
  const load = useLoad(id, signal=>app.api.get<{events: CanonicalEvent[];hasMore?:boolean}>(sessionUrl(id,'/events'),signal));
  const [busy,setBusy]=useState(false);
  const archive = async () => {
    if(!s || busy)return;
    setBusy(true);
    try {
      if(app.archiveSession){await app.archiveSession(s.id,s.status!=='archived');return;}
      if(!await app.confirm(s.status==='archived'?'恢复会话':'归档会话','历史记录不会被删除。'))return;
      await app.api.request(sessionUrl(s.id),{method:'PATCH',body:{archived:s.status!=='archived'}}); await app.refresh();
    }
    catch(e){app.notify(errorText(e),'error');} finally{setBusy(false);}
  };
  const remove = async () => {
    if(!s || busy || !app.deleteSession)return;
    setBusy(true);
    try{await app.deleteSession(s.id);}finally{setBusy(false);}
  };
  const selected = (load.data?.events ?? []).filter(e => e.type === 'message.user' || e.type === 'message.assistant.completed').slice(-20);
  return <Page page="archive-detail" title={s?.title ?? '会话档案'} description={s ? '会话档案 · '+workspaceName(app,s.workspaceId) : '找不到当前会话。'}
    returnTo={<B run={()=>app.go(from?.page??(app.route.tab==='search'?'search':'history'),undefined,from ? app.route.tab : undefined)}>返回会话档案</B>}
    actions={s && <div className="flex"><B disabled={busy||s.status==='running'||s.status==='awaiting_approval'} run={()=>void archive()}>{s.status==='archived'?'恢复到项目栏':'归档会话'}</B><button type="button" className="btn danger" disabled={busy||s.status==='running'||s.status==='awaiting_approval'||!app.deleteSession} onClick={()=>void remove()}>彻底删除</button><B primary run={()=>app.openSession(s.id)}>打开原会话</B></div>}>
    <Surface title="会话原始记录">{load.data?.hasMore&&<p>此处展示当前已加载的最近 {selected.length} 条对话；打开原会话可浏览完整记录。</p>}{load.error ? <p role="alert">{load.error}</p> : load.data ? (selected.length ? selected.map(e=><article className="route-row" key={e.seq} style={{alignItems:'flex-start'}}><div style={{minWidth:0,flex:1}}><strong>{e.type==='message.user'?'你':'引擎'}</strong>{e.type==='message.user'?<p style={{whiteSpace:'pre-wrap',marginTop:4}}>{String((e.payload as Record<string,unknown>).text??'')}</p>:<div style={{marginTop:4}}><Answer text={String((e.payload as Record<string,unknown>).text??'')}/></div>}</div></article>) : <Empty title="这一页没有可展示的对话消息"/>) : <p role="status">读取会话记录…</p>}</Surface>
  </Page>;
}

type SourceProvider = {instanceId:string; name?:string; displayName?:string};
function ImportPage({app}:Props){
  const providers=useLoad('import/providers', signal=>app.api.get<{providers:SourceProvider[]}>('/api/v1/plugins/services?contract='+historySource,signal));
  const [source,setSource]=useState(''); const [mode,setMode]=useState<'mirror'|'attach'>('mirror');
  const [target,setTarget]=useState(app.workspace?.id??''); const [selected,setSelected]=useState<HistorySummary | null>(null);
  const [preview,setPreview]=useState<HistoryImportPreviewResponse | null>(null); const [busy,setBusy]=useState(false); const [failure,setFailure]=useState('');
  const [discovery,setDiscovery]=useState<HistorySourceDiscoverResponse | null>(null);
  const items=discovery?.sessions;
  const resetDiscovery=()=>{setDiscovery(null);setSelected(null);setPreview(null);setFailure('');};
  const run=async<T,>(task:()=>Promise<T>, apply:(value:T)=>void)=>{setBusy(true);setFailure('');try{apply(await task());}catch(e){setFailure(errorText(e));}finally{setBusy(false);}};
  const discover=(cursor?:string)=>{
    if(!source||busy)return;
    if(!cursor)resetDiscovery();
    void run(()=>app.api.invoke<HistorySourceDiscoverResponse>(historySource,'discover',[{limit:50,...(cursor?{cursor}:{})}],{instanceId:source,workspaceId:target||undefined}),
      page=>setDiscovery(previous=>combineHistoryPages(cursor?previous:null,page,cursor)));
  };
  const input=selected ? {kind:'native' as const,ref:selected.ref,mode}:null;
  return <Page page="import" title="导入会话" description="从已授权的本机引擎发现真实历史，先预览，再选择导入模式。" returnTo={<B run={()=>app.go('history')}>返回会话档案</B>}>
    <Ribbon title="导入前，先看到将要带走什么" description="镜像保留只读记录。明确选择接管时，才会创建可接续的会话。"/>
    <div className="detail-cols">
      <Surface title="选择历史来源">
        {providers.error && <p role="alert">{providers.error}</p>}
        <label className="field"><span>历史来源</span><AtelierSelect value={source} disabled={busy} onChange={e=>{setSource(e.target.value);resetDiscovery();}}><option value="">请选择来源</option>{providers.data?.providers.map(p=><option key={p.instanceId} value={p.instanceId}>{p.displayName??p.name??p.instanceId}</option>)}</AtelierSelect></label>
        <B disabled={!source||busy} run={()=>discover()}>发现历史</B>
        {items?.length===0 && <Empty title="此来源暂未返回历史"/>}
        {items?.map(item=><Row key={historyRefKey(item.ref)} title={item.title} detail={dateText(item.updatedAt)} action={<B disabled={busy} primary={selected!=null&&historyRefKey(selected.ref)===historyRefKey(item.ref)} run={()=>{setSelected(item);setPreview(null);}}>选择</B>}/>)}
        {discovery?.nextCursor && <div className="form-foot"><B disabled={busy} run={()=>discover(discovery.nextCursor??undefined)}>加载更多历史</B></div>}
      </Surface>
      <Surface title="导入选项">
        <label className="field"><span>目标项目</span><AtelierSelect value={target} disabled={busy} onChange={e=>{setTarget(e.target.value);resetDiscovery();}}><option value="">选择项目</option>{app.workspaces.map(w=><option key={w.id} value={w.id}>{w.name}</option>)}</AtelierSelect></label>
        {(['mirror','attach'] as const).map(m=><label key={m} className="choice-row"><input type="radio" name="import-mode" checked={mode===m} disabled={busy} onChange={()=>{setMode(m);setPreview(null);}}/>{m==='mirror'?'镜像：保留只读记录':'接管：继续原生上下文'}</label>)}
        <div className="form-foot"><B disabled={!input||!target||busy} run={()=>{if(input)void run(()=>app.api.invoke<HistoryImportPreviewResponse>(historyImport,'preview',[{input,workspaceId:target}],{workspaceId:target}),setPreview);}}>预览导入</B></div>
        {preview && <><p>{preview.readStatus==='partial'?'来源只提供了部分内容':'来源已完成本次预览'}</p>{preview.warnings.map((w,i)=><p key={i}>{w}</p>)}{preview.items.slice(0,5).map(item=><Row key={item.itemId} title={item.role==='user'?'你':'引擎'} detail={item.text}/>)}
          <B primary disabled={!preview.importable||busy||!input} run={()=>void (async()=>{if(!input||!await app.confirm('确认导入',mode==='mirror'?'创建只读镜像，不修改原始记录。':'接管来源会话后，可以向原生会话继续发送。'))return;
            await run(()=>app.api.invoke<HistoryImportExecuteResponse>(historyImport,'import',[{input,workspaceId:target,requestId:crypto.randomUUID()}],{workspaceId:target}),r=>{void app.refresh();app.openSession(r.sessionId);});})()}>确认导入</B></>}
        {failure && <p role="alert">{failure}</p>}
      </Surface>
    </div>
  </Page>;
}

const requestName = (r:RuntimeRequestDto) => String(r.approval.toolName??r.presentation?.toolName??'会话请求');
const requestStatus = (r:RuntimeRequestDto) => r.status==='pending'?'待处理':r.status==='approved'?'已允许':r.status==='denied'?'已拒绝':r.status==='expired'?'已过期':r.status==='cancelled'?'已取消':r.status;
function Approval({app}:Props){
  const view=app.route.page;
  const detail=readApprovalDetailTab(app.route.tab);
  const scopedSession=(view==='approval'?app.route.id:view==='approval-detail'?detail.sessionId:undefined)||undefined;
  const scopeWorkspace=app.sessions.find(s=>s.id===scopedSession)?.workspaceId;
  const tab=view==='approval-detail'?detail.tab:app.route.tab??'queue';
  const showRules=view==='rule'||tab==='rules';
  const showRequests=view==='approval-detail'||view==='approval'&&!showRules;
  const includeHistory=tab==='past'||view==='approval-detail';
  const data=useLoad(showRequests?'approvals:'+String(scopedSession??'')+':'+includeHistory:'no-requests',signal=>showRequests
    ? app.api.invoke<{requests:RuntimeRequestDto[]}>(requests,'snapshot',
        [{includeHistory,...(scopedSession&&{sessionId:scopedSession})}],{sessionId:scopedSession,workspaceId:scopeWorkspace,signal})
    : Promise.resolve({requests:[]}),showRequests?3000:undefined);
  const rules=useLoad(showRules?'rules':'no-rules',signal=>showRules
    ? app.api.invoke<{rules:CustomRiskRule[]}>(requests,'listRules',[],{signal}) : Promise.resolve({rules:[]}));
  const nowMs = Date.now();
  const rows=(data.data?.requests??[]).filter(r=>(!scopedSession||r.sessionId===scopedSession));
  const isActionablePending=(r:RuntimeRequestDto)=>r.status==='pending'&&!r.closed&&r.deadlineAtMs>nowMs;
  const shown=rows.filter(r=>tab==='queue'?isActionablePending(r):!isActionablePending(r));
  if(view==='rule')return <RuleForm app={app} rule={rules.data?.rules.find(r=>r.id===app.route.id)} onSaved={rules.refresh}/>;
  if(view==='approval-detail'){
    const r=rows.find(row=>row.requestId===app.route.id);
    return <Page page="approval-detail" title="审批详情" description="先核对引擎、目标和操作，再决定是否执行。" returnTo={<B run={()=>detail.fromInbox?app.go('inbox'):app.go('approval',scopedSession,tab)}>{detail.fromInbox?'返回通知与分诊':'返回审批中心'}</B>}>
      {r&&data.error&&<p role="alert">审批详情可能已过期，正在重试 · {data.error}</p>}
      {r ? <ReviewCard key={r.requestId+':'+r.version} app={app} value={r} refresh={data.refresh}/> : <p role={data.error?'alert':'status'}>{data.error??(data.data?'没有找到这条请求。':'读取请求…')}</p>}
    </Page>;
  }
  return <Page page="approval" title="审批中心" description={scopedSession?'只显示来自该会话的请求。':'集中整理待处理请求、历史决定和常用规则。'} actions={<div className="flex"><B run={()=>{data.refresh();rules.refresh();}}>刷新</B>{tab==='rules'&&<B primary run={()=>app.go('rule')}>新增规则</B>}</div>}>
    <Ribbon title="先看清请求，再作决定" description="确认请求的实际内容、来源会话与提交后的真实回执。"/>
    <Tabs entries={ [['queue','待处理 '+(data.data?rows.filter(isActionablePending).length:'')],['past','审批历史'],['rules','批准规则']] } selected={tab} change={v=>app.go('approval',v==='rules'?undefined:scopedSession,v)}/>
    {tab==='rules'?<Surface title="规则清单">
      {rules.error&&<p role="alert">{rules.error}</p>}
      {rules.data?.rules.map(rule=><Row key={rule.id} title={rule.name} detail={(({critical:'严重',high:'高',medium:'中',info:'提示',low:'低'} as Record<string,string>)[rule.severity]??rule.severity)+' · '+rule.reason} action={<div className="flex"><B run={()=>app.go('rule',rule.id,'read')}>详情</B>{!rule.builtin&&<B run={()=>app.go('rule',rule.id)}>编辑</B>}
        {!rule.builtin&&<B run={()=>void (async()=>{if(!await app.confirm('删除审批规则',rule.name))return;try{await app.api.invoke(requests,'deleteRule',[{id:rule.id}]);rules.refresh();}catch(e){app.notify(errorText(e),'error');}})()}>删除</B>}</div>}/>)}
      {rules.data?.rules.length===0&&<Empty title="暂无自定义规则"/>}
    </Surface>:<Surface title={tab==='queue'?'待你决定':'审阅记录'}>
      {data.error&&<p role="alert">审批列表未更新，正在重试 · {data.error}</p>}
      {shown.map(r=><Row key={r.requestId} title={requestName(r)} detail={(app.sessions.find(s=>s.id===r.sessionId)?.title??r.sessionId)+' · '+String(r.approval.summary??'')} action={<div className="flex"><span className={'badge '+(r.status==='pending'?'warn':'')}>{requestStatus(r)}</span><B run={()=>app.go('approval-detail',r.requestId,scopedSession?scopedApprovalDetailTab(scopedSession,tab==='past'?'past':'queue'):tab)}>{tab==='queue'?'审阅':'详情'}</B></div>}/>)}
      {!data.error&&data.data&&!shown.length&&<Empty title={tab==='queue'?'当前无待处理请求':'暂无审批历史'}/>}
    </Surface>}
  </Page>;
}

export function ReviewCard({app,value:r,refresh}:Props&{value:RuntimeRequestDto;refresh:()=>void}){
  const [armed,setArmed]=useState(false);const [busy,setBusy]=useState(false); const [failure,setFailure]=useState('');
  const s=app.sessions.find(x=>x.id===r.sessionId);
  const [selected,setSelected]=useState<string[]>([]);
  const [answer,setAnswer]=useState('');
  const secretField=useRef<HTMLInputElement>(null);
  const question=UserQuestionSpecSchema.safeParse(r.approval.questionSpec);
  const secret=SecretRequestSpecSchema.safeParse(r.approval.secretSpec);
  const userQuestion=!r.presentation&&r.approval.kind==='user_question'&&question.success ? question.data : null;
  const secretRequest=!r.presentation&&r.approval.kind==='secret_request'&&secret.success ? secret.data : null;
  const critical=r.approval.riskLevel==='critical'||r.presentation?.riskLevel==='critical';
  const pending=r.status==='pending'&&!r.closed&&r.deadlineAtMs>Date.now();
  const command=!r.presentation&&(r.approval.kind===undefined||['command_approval','file_change_approval','mcp_tool_approval'].includes(String(r.approval.kind)));
  const allowed=Array.isArray(r.approval.supportedDecisions)?r.approval.supportedDecisions:['deny','allow_once'];
  const knownOptions=Array.isArray(r.presentation?.options) ? r.presentation.options.flatMap((option) => {
    if (!option || typeof option !== 'object' || typeof option.optionId !== 'string' || typeof option.kind !== 'string') return [];
    const name = typeof option.name === 'string' ? option.name : typeof option.label === 'string' ? option.label : option.optionId;
    return [{optionId:option.optionId,name,kind:option.kind,scopeWidening:option.scopeWidening===true,scope:option.scope}];
  }) : [];
  const optionIds=Array.isArray(r.presentation?.allowedOptionIds)?r.presentation.allowedOptionIds:[];
  const nativeOptions=r.presentation?.canAnswer===true ? knownOptions.filter(o=>optionIds.includes(o.optionId)&&!o.scopeWidening
    && (['reject_once','decline'].includes(o.kind)||o.kind==='allow_once'&&(o.scope===undefined||o.scope==='once')||r.presentation?.kind==='question'&&o.kind==='custom')):[];
  const nativeForm=r.presentation?.canAnswer===true ? parseNativeForm(r.presentation.formSpec) : null;
  const canCancel=r.presentation?.canCancel===true;
  const submit=async(input:{decision?:'deny'|'allow_once';native?:Record<string,unknown>;questionAnswer?:{selectedOptionIds?:string[];freeText?:string};secretValue?:string})=>{
    if(!pending||busy)return;
    setFailure('');setBusy(true);
    try {const out=await app.api.invoke<{conflict:boolean;accepted:boolean}>(requests,'resolve',[{requestId:r.requestId,expectedVersion:r.version,actor:'desktop',...input}],{sessionId:r.sessionId,workspaceId:r.workspaceId});
      if(out.conflict||!out.accepted)setFailure('请求状态已经改变；没有重放决定。'); refresh(); void app.refresh();}
    catch(e){setFailure(input.secretValue ? '未能交付凭据，请检查当前引擎连接。' : errorText(e));}finally{input.secretValue=undefined;setBusy(false);}
  };
  const localizeOptionLabel=(rawName:string,kind:string)=>{
    const key=rawName.trim().toLowerCase();
    if(key==='allow'||key==='allow once'||key==='approve')return '仅本次允许';
    if(key==='allow always'||key==='always allow')return '始终允许';
    if(key==='deny'||key==='reject'||key==='decline')return '拒绝';
    if(key==='cancel')return '取消';
    if(!rawName.trim())return kind==='allow_once'?'仅本次允许':(['reject_once','decline'].includes(kind)?'拒绝':rawName);
    return rawName;
  };
  const deliveryLabel=(d?:string)=>({acknowledged:'已确认送达',pending:'待送达',delivered:'已送达',failed:'送达失败',expired:'已过期',cancelled:'已取消'} as Record<string,string>)[d??'']??(d||'未知');
  const scopeLabel=(sc?:string)=>({once:'仅本次',session:'当前会话',always:'始终允许',workspace:'当前项目'} as Record<string,string>)[sc??'']??sc;
  const titleText=requestName(r);
  const rawSummary=String(r.approval.summary??'').trim();
  const distinctSummary=rawSummary&&rawSummary!==titleText?rawSummary:'';
  const inputRec=r.approval.input&&typeof r.approval.input==='object'?(r.approval.input as Record<string,unknown>):null;
  const inputCmd=inputRec?(['CommandLine','commandLine','command_line','command','cmd','script','shellCommand'].map(k=>typeof inputRec[k]==='string'?String(inputRec[k]).trim():'').find(Boolean)??''):'';
  const inputPath=inputRec?(['file_path','filePath','path','TargetFile','AbsolutePath'].map(k=>typeof inputRec[k]==='string'?String(inputRec[k]).trim():'').find(Boolean)??''):'';
  const diffPreview=typeof r.approval.diffPreview==='string'&&r.approval.diffPreview.trim()?r.approval.diffPreview.trim():'';
  const riskMeta:Record<string,[string,string]>={low:['低风险',''],medium:['中风险','warn'],high:['高风险','bad'],critical:['严重风险','bad']};
  const [riskText,riskTone]=riskMeta[String(r.approval.riskLevel??'')]??['',''];
  const rawAnnotations=r.approval.annotations;
  const annotationNotes=Array.isArray(rawAnnotations)?rawAnnotations.map((a)=>a&&typeof a==='object'?String((a as {reason?:unknown;label?:unknown}).reason??(a as {label?:unknown}).label??'').trim():'').filter(Boolean):[];
  return <article className="p6-request">
    <header className="p6-request-top"><span className="p6-request-icon"><Icon name="shield" size={18}/></span><div className="fit"><div className="p6-annotation">操作单 · {r.requestId}</div><h2>{titleText}</h2></div>{riskText&&<span className={'badge '+riskTone}>{riskText}</span>}<span className={'badge '+(pending?'warn':'good')}>{requestStatus(r)}</span></header>
    <div className="p6-request-body">{distinctSummary&&<p className="p6-full-summary">{distinctSummary}</p>}{inputCmd&&inputCmd!==distinctSummary&&inputCmd!==titleText&&<pre className="console" aria-label="请求执行的命令">{inputCmd}</pre>}{!inputCmd&&inputPath&&<div className="p6-file-path"><Icon name="folder" size={13}/><code>{inputPath}</code></div>}{diffPreview&&<div className="p6-code-frame"><div className="p6-code-head"><Icon name="git" size={13}/><span>变更预览</span></div><div className="p6-code-grid">{diffPreview.split('\n').slice(0,120).map((line,idx)=><div className={'p6-code-line'+(line.startsWith('+')&&!line.startsWith('+++')?' add':line.startsWith('-')&&!line.startsWith('---')?' del':'')} key={idx}><span>{idx+1}</span><code>{line||' '}</code></div>)}</div></div>}{annotationNotes.length>0&&<p className="p6-inline-note">{annotationNotes.join(' · ')}</p>}<div className="p6-facts"><div><span>操作与引擎</span><strong>{s?engineName(app,s):r.origin.providerInstanceId}</strong></div><div><span>来源会话</span><strong>{s?.title??r.sessionId}</strong></div></div></div>
    {!pending&&<div className="p6-verdict" role="status"><span>送达状态：{deliveryLabel(r.delivery)}</span><span aria-hidden="true">·</span><span>{r.decisionReceipt?.scope?'授权范围：'+scopeLabel(r.decisionReceipt.scope):'未提供授权范围'}</span></div>}
    {(pending&&critical)&&<label className="p6-review-actions"><input type="checkbox" checked={armed} onChange={e=>setArmed(e.target.checked)}/>我已审阅上述高风险操作</label>}
    {pending&&userQuestion&&<form className="detail-form p6-request-body" onSubmit={e=>{
      e.preventDefault();
      if(!selected.length&&!answer.trim()||critical&&!armed)return;
      void submit({questionAnswer:{...(selected.length?{selectedOptionIds:selected}:{}),...(answer.trim()?{freeText:answer.trim()}:{} )}});
    }}>
      <strong>{userQuestion.question}</strong>
      {userQuestion.selectionMode!=='free_text'&&userQuestion.options?.map(o=><label key={o.id} className="choice-row">
        <input type={userQuestion.selectionMode==='multiple'?'checkbox':'radio'} name="request-option" checked={selected.includes(o.id)} onChange={e=>setSelected(userQuestion.selectionMode==='multiple'?(e.target.checked?[...selected,o.id]:selected.filter(id=>id!==o.id)):[o.id])}/>{o.label}
      </label>)}
      {(userQuestion.selectionMode==='free_text'||userQuestion.allowFreeText)&&<textarea value={answer} onChange={e=>setAnswer(e.target.value)} maxLength={4000} aria-label="补充回答" placeholder={userQuestion.placeholder}/>}
      <div className="flex"><B disabled={busy} run={()=>void submit({decision:'deny'})}>拒绝</B><button type="submit" className="btn primary" disabled={busy||critical&&!armed||!selected.length&&!answer.trim()}>提交回答</button></div>
    </form>}
    {pending&&secretRequest&&<form className="detail-form p6-request-body" onSubmit={e=>{
      e.preventDefault();
      const input=secretField.current; if(!input?.value||critical&&!armed)return;
      const value=input.value; input.value=''; void submit({secretValue:value});
    }}><label className="field"><span>{secretRequest.fieldLabel??secretRequest.prompt}</span>
        <input ref={secretField} type="password" autoComplete="off" required aria-label="仅本次提供凭据"/>
      </label><p>只交给本次请求，不写入聊天记录。</p>
      <div className="flex"><B disabled={busy} run={()=>void submit({decision:'deny'})}>拒绝</B><button className="btn primary" type="submit" disabled={busy||critical&&!armed}>提交凭据</button></div>
    </form>}
    {pending&&nativeForm&&<NativeFields key={r.requestId+':native-form'} spec={nativeForm} disabled={busy||critical&&!armed}
      submit={formPayload=>void submit({native:{generation:r.origin.driverGeneration,outcome:'form_submitted',formPayload}})}/>}
    {pending&&!userQuestion&&!secretRequest&&<div className="p6-review-actions"><div><strong>是否允许这一次？</strong><p>单次允许不会建立长期规则。</p></div><div className="flex">
      {command&&allowed.includes('deny')&&<B disabled={busy} run={()=>void submit({decision:'deny'})}>拒绝</B>}
      {command&&allowed.includes('allow_once')&&<B primary disabled={busy||critical&&!armed} run={()=>void submit({decision:'allow_once'})}>仅本次允许</B>}
      {nativeOptions.map(o=><B key={o.optionId} primary={o.kind==='allow_once'} disabled={busy||!['reject_once','decline'].includes(o.kind)&&critical&&!armed} run={()=>void submit({native:{generation:r.origin.driverGeneration,outcome:'selected',optionId:o.optionId}})}>{localizeOptionLabel(o.name,o.kind)}</B>)}
      {canCancel&&<B disabled={busy} run={()=>void submit({native:{generation:r.origin.driverGeneration,outcome:'cancelled'}})}>取消请求</B>}
      {(!command&&!nativeOptions.length&&!nativeForm&&!canCancel||command&&!allowed.some(x=>x==='deny'||x==='allow_once'))&&<p>此请求没有可用的单次决定。不会推断或扩大权限。</p>}
    </div></div>}
    {failure&&<p role="alert">{failure}</p>}
    {s&&<div className="p6-request-links"><B run={()=>app.openSession(s.id,r.origin.turnId??undefined)}>返回来源会话</B></div>}
  </article>;
}

function ruleFields(rule:CustomRiskRule) {
  const {name,pattern,reason,target,severity,enabled}=rule;
  return { name,pattern,reason,target,severity,enabled };
}
const riskRuleLevels=[['info','提示'],['medium','中'],['high','高'],['critical','严重']] as const;

function RuleForm({app,rule,onSaved}:Props&{rule?:CustomRiskRule;onSaved:()=>void}){
  const id=app.route.id;
  const route=id ? '/api/v1/approval-center/rules/'+encodeURIComponent(id) : '';
  const latest=useLoad('risk-rule:'+String(id??''),signal=>id
    ? app.api.get<{rule:CustomRiskRule;providerId:string}>(route,signal) : Promise.resolve(null));
  const [busy,setBusy]=useState(false);const [failure,setFailure]=useState('');
  const [conflict,setConflict]=useState(false);
  const verified=latest.data;
  const current=verified?.rule??rule;
  const editing=Boolean(id&&verified&&current&&!current.builtin&&app.route.tab!=='read');
  const locked=Boolean(editing&&current?.enabled);
  const originalSeverity=current?riskRuleLevels.findIndex(([severity])=>severity===current.severity):0;
  const save = async(event:FormEvent<HTMLFormElement>)=>{
    event.preventDefault();if(busy||id&&!editing)return;
    const form=new FormData(event.currentTarget);
    const body={name:String(form.get('name')??'').trim(),pattern:locked&&current?current.pattern:String(form.get('pattern')??''),
      reason:String(form.get('reason')??'').trim(),target:locked&&current?current.target:form.get('target'),severity:form.get('severity'),
      enabled:editing?locked||form.get('enabled')==='on':true};
    if(!body.name||!body.pattern||!body.reason)return;
    setBusy(true);setFailure('');setConflict(false);
    try{
      if(!await app.confirm('保存风险规则',editing?'原地更新规则，不会更改规则 ID 或自动允许操作。':'这会改变哪些操作被标注为风险，不会授予额外权限。'))return;
      if(editing&&verified)await app.api.request(route,{method:'PATCH',body:{
        expectedProviderId:verified.providerId,expected:ruleFields(verified.rule),replacement:body,
      }});
      else await app.api.invoke(requests,'addRule',[body]);
      onSaved();app.go('approval',undefined,'rules');
    }catch(e){
      setFailure(errorText(e));
      const status=e&&typeof e==='object'&&'status' in e?e.status:undefined;
      const code=e&&typeof e==='object'&&'code' in e?e.code:undefined;
      setConflict(status===409||code==='E_RISK_RULE_CONFLICT');
    }finally{setBusy(false);}
  };
  return <Page page="rule" title={id?editing?'编辑审批规则':'审批规则详情':'新增审批规则'} description="规则用于说明风险；不会代替设备的真实权限判断。"
    returnTo={<B disabled={busy} run={()=>app.go('approval',undefined,'rules')}>返回批准规则</B>}>
    <div className="detail-cols"><Surface title={id&&!editing?'查看规则':'规则编辑'}>
      {latest.error&&<p role="alert">{latest.error}</p>}
      {id&&!editing ? current ? <><Row title={current.name} detail={current.reason}/><Row title="匹配规则" detail={current.pattern}/><Row title="风险范围" detail={current.target+' · '+current.severity}/>
        {current.builtin&&<p>内置安全规则不可修改。</p>}</> : <Empty title="规则未找到或尚未加载"/> :
      <form key={verified?JSON.stringify(verified):'new-rule'} className="detail-form" onSubmit={save}>
        <label className="field"><span>规则名称</span><input name="name" maxLength={120} defaultValue={current?.name} disabled={busy} required/></label>
        <label className="field"><span>匹配模式</span><input name="pattern" maxLength={300} placeholder="例如：rm\\s+-rf|\\.env|DROP\\s+TABLE（支持正则）" defaultValue={current?.pattern} readOnly={locked} disabled={busy} required/></label>
        <label className="field"><span>目标</span><AtelierSelect name="target" defaultValue={current?.target??'any'} disabled={busy||locked}><option value="any">全部</option><option value="command">命令</option><option value="file_path">文件路径</option><option value="mcp">MCP</option></AtelierSelect></label>
        <label className="field"><span>风险等级</span><AtelierSelect name="severity" defaultValue={current?.severity??'medium'} disabled={busy}>
          {riskRuleLevels.map(([id,label],index)=><option key={id} value={id} disabled={editing&&index<originalSeverity}>{label}</option>)}
        </AtelierSelect></label>
        <label className="field"><span>说明</span><textarea name="reason" maxLength={300} defaultValue={current?.reason} disabled={busy} required/></label>
        {editing&&!locked&&<label className="choice-row"><input type="checkbox" name="enabled" disabled={busy}/>启用此规则</label>}
        {locked&&<p>已启用规则的匹配条件和目标保持不变，风险等级不可下调。</p>}
        <div className="form-foot"><B disabled={busy} run={()=>app.go('approval',undefined,'rules')}>取消编辑</B><button className="btn primary" type="submit" disabled={busy}>保存规则</button></div>
        {failure&&<p role="alert">{failure}</p>}
        {conflict&&<B disabled={busy} run={()=>{setFailure('');setConflict(false);latest.refresh();}}>读取最新规则</B>}
      </form>}
    </Surface><Surface title="影响范围">原地保存同一条规则，不会更改已发出的审批，也不会自动允许操作。</Surface></div>
  </Page>;
}

function Ledger({app}:Props){
  const [workspace,setWorkspace]=useState('');const [busy,setBusy]=useState<string|null>(null);
  const sessions=app.sessions.filter(s=>s.status!=='archived'&&(!workspace||s.workspaceId===workspace));
  // Session activity reorders the host's list. Do not cancel a whole
  // ledger refresh for a display-order change with the same membership.
  const key=JSON.stringify([workspace,sessions.map(s=>s.id).sort()]);
  const load=useLoad(key,async signal => {
    const output:{ledgers:SessionTaskState[];errors:string[]}={ledgers:[],errors:[]};
    for(let i=0;i<sessions.length&&!signal.aborted;i+=4){
      const batch=sessions.slice(i,i+4);
      const results=await Promise.allSettled(batch.map(s=>app.api.invoke<SessionTaskState>('session.ledger.v1','get',[s.id],{sessionId:s.id,workspaceId:s.workspaceId,signal})));
      results.forEach((r,j)=>{if(r.status==='fulfilled'&&r.value?.steps.length)output.ledgers.push(r.value);
        if(r.status==='rejected')output.errors.push((batch[j]?.title??'会话')+'：'+errorText(r.reason));});
    }
    return output;
  }, 6000);
  const toggle=async(ledger:SessionTaskState, id:string, done:boolean)=>{
    setBusy(ledger.sessionId);
    const scope={sessionId:ledger.sessionId,workspaceId:app.sessions.find(s=>s.id===ledger.sessionId)?.workspaceId};
    try {
      const taskState=await app.api.invoke<SessionTaskState>('session.ledger.v1','get',[ledger.sessionId],scope);
      if(taskState.version!==ledger.version)throw new Error('任务账本已更新，请重新检查再操作。');
      if(!taskState.steps.some(step=>step.id===id))throw new Error('找不到此项任务。');
      await app.api.invoke<SessionTaskState>('session.ledger.v1','update',[ledger.sessionId,{steps:taskState.steps.map(step=>step.id===id?{...step,status:done?'done':'pending',updatedAt:Date.now()}:step)}],scope);
    }catch(e){app.notify(errorText(e),'error');}finally{setBusy(null);load.refresh();}
  };
  return <Page page="ledger" title="任务账本" description="把跨会话的待办放在一起看，操作结果也会反映到会话侧窗。">
    <Ribbon title="分清正在做、做完和等确认" description="范围可以切换到单个项目。"/>
    <div className="filters"><label className="field"><span>项目范围</span><AtelierSelect value={workspace} onChange={e=>setWorkspace(e.target.value)}><option value="">全部项目</option>{app.workspaces.map(w=><option key={w.id} value={w.id}>{w.name}</option>)}</AtelierSelect></label>
      <B run={load.refresh}>刷新</B></div>
    {load.error&&<p role="alert">{load.error}</p>}
    {!load.error&&!load.data&&<p role="status">加载实际任务账本…</p>}
    {load.data?.errors.length ? <details><summary>有 {load.data.errors.length} 个会话的任务账本不可用</summary>{load.data.errors.map(e=><p key={e}>{e}</p>)}</details>:null}
    {load.data?.ledgers.map(ledger=>{
      const session=sessions.find(s=>s.id===ledger.sessionId);
      return <Surface key={ledger.sessionId} title={session?.title??ledger.sessionId} over={session?workspaceName(app,session.workspaceId):undefined}>
        <p>{ledger.steps.filter(step=>step.status==='done').length}/{ledger.steps.length} 已完成</p>
        {ledger.steps.map(step=><label className="task-item" key={step.id}><input type="checkbox" checked={step.status==='done'} disabled={Boolean(busy)||session?.importMode==='mirror'||session?.status==='running'}
          onChange={e=>void toggle(ledger,step.id,e.target.checked)}/><span>{step.title}</span><small>{step.status==='blocked'?'等确认':step.status==='in_progress'?'正在做':''}</small></label>)}
        <B run={()=>app.openSession(ledger.sessionId)}>打开来源会话</B>
      </Surface>;
    })}
    {load.data&&load.data.ledgers.length===0&&<Empty title="暂无项目待办"/>}
  </Page>;
}

const unread=(s:SessionTriageState)=>s.meta.forceUnread||s.latestTurnSeq>s.meta.lastViewedTurnSeq;
const INBOX_PRIORITY=['needs_attention','unread','running','pinned','normal','snoozed','settled'] as const;
export type InboxGroup = (typeof INBOX_PRIORITY)[number];
export function classifyInboxItem(item:SessionTriageState,session?:Session):InboxGroup {
  const pendingApprovalCount=session&&session.lastSeq>item.sessionSeq?session.pendingApprovalCount:item.pendingApprovalCount;
  const status=session&&session.lastSeq>item.sessionSeq?session.status:item.status;
  if(pendingApprovalCount>0||status==='awaiting_approval'||status==='error')return 'needs_attention';
  if(unread(item))return 'unread';
  if(status==='running'||item.hasRunningSubagents)return 'running';
  if(item.meta.snoozedUntilMs!=null)return 'snoozed';
  if(item.meta.settled)return 'settled';
  return item.meta.pinned?'pinned':'normal';
}
function nextMorningMs(now = new Date()): number {
  return new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 9).getTime();
}
function Inbox({app}:Props){
  const load=useLoad('triage',async signal=>{
    const [sessions,snooze]=await Promise.all([
      app.api.invoke<SessionTriageState[]>('session.inbox.v1','list',[],{signal}),
      app.api.get<{status:string}>('/api/v1/plugins/services/resolve?contract=session.snooze.v1&allowSingleCandidate=1',signal).catch(()=>null),
    ]);
    return {sessions,snoozeAvailable:snooze?.status==='ready'};
  },4000);
  const [tab,setTab]=useState('all');const [busy,setBusy]=useState(false);
  const [snoozeOpenFor,setSnoozeOpenFor]=useState<string|null>(null);
  const [customSnooze,setCustomSnooze]=useState('');
  const openRequest=useRef<AbortController|null>(null);
  useEffect(()=>()=>openRequest.current?.abort(),[]);
  useEffect(()=>{
    const ctrl=new AbortController();
    void app.api.request('/api/v1/triage/check-snoozes',{method:'POST',signal:ctrl.signal}).catch(()=>{/* optional */});
    return()=>ctrl.abort();
  },[app.api]);
  const openEntry=async(item:SessionTriageState)=>{
    if(openRequest.current||busy)return;
    if(!item.pendingApprovalCount){app.openSession(item.sessionId);return;}
    const ctrl=new AbortController();openRequest.current=ctrl;setBusy(true);
    const scope=app.sessions.find(s=>s.id===item.sessionId);
    try {
      const result=await app.api.invoke<{requests:RuntimeRequestDto[]}>(requests,'snapshot',
        [{sessionId:item.sessionId,includeHistory:false}],
        {sessionId:item.sessionId,workspaceId:scope?.workspaceId,signal:ctrl.signal});
      if(ctrl.signal.aborted)return;
      const actionable=result.requests.filter(r=>r.sessionId===item.sessionId&&r.status==='pending'&&!r.closed&&r.deadlineAtMs>Date.now());
      if(actionable.length===1&&actionable[0]){
        app.go('approval-detail',actionable[0].requestId,'inbox:'+item.sessionId);
      }else if(actionable.length>1){
        app.go('approval',item.sessionId,'queue');
      }else{
        app.notify('这条通知没有仍可审阅的请求，已打开来源会话。','info');
        app.openSession(item.sessionId);
      }
    }catch(e){
      if(!ctrl.signal.aborted){
        app.notify('审批详情暂不可用：'+errorText(e),'error');
        app.openSession(item.sessionId);
      }
    }finally{
      if(!ctrl.signal.aborted)setBusy(false);
      if(openRequest.current===ctrl)openRequest.current=null;
    }
  };
  const snoozeAvailable=Boolean(load.data?.snoozeAvailable);
  const entries=(load.data?.sessions??[])
    .map(item=>{
      const session=app.sessions.find(s=>s.id===item.sessionId);
      const group=classifyInboxItem(item,session);
      const sortTs=group==='unread'&&item.meta.forceUnread
        ?Math.max(session?.updatedAt??0,item.meta.updatedAt)
        :(session?.updatedAt??item.meta.updatedAt);
      return {item,session,group,sortTs};
    })
    .sort((a,b)=>INBOX_PRIORITY.indexOf(a.group)-INBOX_PRIORITY.indexOf(b.group)||b.sortTs-a.sortTs);
  const pendingCount=entries.filter(e=>e.group==='needs_attention'||e.group==='unread').length;
  const unreadCount=entries.filter(e=>unread(e.item)).length;
  const deferredCount=entries.filter(e=>e.group==='snoozed'||e.group==='settled').length;
  const visible=entries.filter(({item,group})=>{
    if(tab==='pending')return group==='needs_attention'||group==='unread';
    if(tab==='unread')return unread(item);
    if(tab==='deferred')return group==='snoozed'||group==='settled';
    return true;
  });
  const mark=async (s:SessionTriageState)=>{
    const scope=app.sessions.find(item=>item.id===s.sessionId);
    const updated=await app.api.invoke<SessionTriageState>('session.inbox.v1','markViewed',[s.sessionId,{throughTurnSeq:s.latestTurnSeq,observedUpdatedAt:s.meta.updatedAt}],{
      sessionId:s.sessionId,workspaceId:scope?.workspaceId,
    });
    if(updated?.sessionId)app.onTriageChanged?.(updated);
  };
  const patchTriage=async (s:SessionTriageState,patch:UpdateSessionTriageRequest)=>{
    const scope=app.sessions.find(item=>item.id===s.sessionId);
    const updated=await app.api.invoke<SessionTriageState>('session.inbox.v1','update',[s.sessionId,patch],{
      sessionId:s.sessionId,workspaceId:scope?.workspaceId,
    });
    if(updated?.sessionId)app.onTriageChanged?.(updated);
  };
  const run=async(operation:()=>Promise<unknown>)=>{
    if(busy)return;setBusy(true);
    try{await operation();}catch(e){app.notify(errorText(e),'error');}finally{setBusy(false);load.refresh();}
  };
  const customSnoozeMs=Date.parse(customSnooze);
  return <Page page="inbox" title="通知与分诊" description="这里汇集需要处理的审批、未读、延后提醒与已结单会话，不遮住输入区。"
    actions={<B disabled={busy||!unreadCount} run={()=>void run(async()=>{
      for(const {item} of entries.filter(e=>unread(e.item)))await mark(item);
    })}>全部标为已读</B>}>

    <Tabs entries={[
      ['all','全部 '+(load.data?entries.length:'')],
      ['pending','待处理 '+(load.data?pendingCount:'')],
      ['unread','未读 '+(load.data?unreadCount:'')],
      ['deferred','已延后/已处理 '+(load.data?deferredCount:'')],
    ]} selected={tab} change={setTab}/>
    {load.error&&<div role="alert" className="desk-clear">{load.error}
      <B run={load.refresh}>重试</B><B run={()=>app.go('connect',undefined,'plugins')}>检查插件</B></div>}
    {load.data&&<Surface title="通知清单">
      {visible.map(({item,session,group})=>{
        const meta=item.meta;
        const isSnoozed=meta.snoozedUntilMs!=null;
        const statusParts=[
          group==='needs_attention'?'需处理':group==='running'?'运行中':'',
          unread(item)?'未读':'',
          meta.pinned?'已置顶':'',
          isSnoozed?`延后至 ${dateText(meta.snoozedUntilMs!)}`:'',
          meta.settled?'已处理':'',
          item.pendingApprovalCount?`${item.pendingApprovalCount} 项待审批`:'会话更新',
        ].filter(Boolean);
        return <div key={item.sessionId} className="v10-inbox-entry">
          <Row title={session?.title??item.sessionId}
            detail={statusParts.join(' · ')}
            action={<div className="flex">
              <B disabled={busy} run={()=>void run(()=>patchTriage(item,{pinned:!meta.pinned}))}>{meta.pinned?'取消置顶':'置顶'}</B>
              {unread(item)
                ?<B disabled={busy} run={()=>void run(()=>mark(item))}>标为已读</B>
                :<B disabled={busy} run={()=>void run(()=>patchTriage(item,{forceUnread:true}))}>标为未读</B>}
              {snoozeAvailable&&<B disabled={busy} run={()=>{
                setSnoozeOpenFor(cur=>cur===item.sessionId?null:item.sessionId);
                setCustomSnooze('');
              }}>{isSnoozed?'修改延后':'延后提醒'}</B>}
              <B disabled={busy} run={()=>void run(()=>patchTriage(item,{settled:!meta.settled}))}>{meta.settled?'重新待办':'结单'}</B>
              <B primary disabled={busy} run={()=>void openEntry(item)}>{item.pendingApprovalCount?'审阅待处理请求':'打开'}</B>
            </div>}/>
          {snoozeAvailable&&snoozeOpenFor===item.sessionId&&<div className="desk-clear" role="group" aria-label="设置延后提醒">
            <span>延后提醒：</span>
            <B disabled={busy} run={()=>void run(async()=>{await patchTriage(item,{snoozedUntilMs:Date.now()+30*60_000});setSnoozeOpenFor(null);app.notify('已延后 30 分钟','ok');})}>30 分钟后</B>
            <B disabled={busy} run={()=>void run(async()=>{await patchTriage(item,{snoozedUntilMs:Date.now()+2*60*60_000});setSnoozeOpenFor(null);app.notify('已延后 2 小时','ok');})}>2 小时后</B>
            <B disabled={busy} run={()=>void run(async()=>{await patchTriage(item,{snoozedUntilMs:nextMorningMs()});setSnoozeOpenFor(null);app.notify('已延后至明天上午 9:00','ok');})}>明天上午 9:00</B>
            <input type="datetime-local" aria-label="自定义提醒时间" value={customSnooze} onChange={e=>setCustomSnooze(e.target.value)}/>
            <B disabled={busy||!(customSnoozeMs>Date.now())} run={()=>void run(async()=>{await patchTriage(item,{snoozedUntilMs:customSnoozeMs});setSnoozeOpenFor(null);app.notify('已设置自定义延后提醒','ok');})}>设置自定义时间</B>
            {isSnoozed&&<B disabled={busy} run={()=>void run(async()=>{await patchTriage(item,{snoozedUntilMs:null});setSnoozeOpenFor(null);app.notify('已取消延后','ok');})}>取消延后</B>}
            <B disabled={busy} run={()=>setSnoozeOpenFor(null)}>关闭</B>
          </div>}
        </div>;
      })}
      {load.data&&visible.length===0&&<Empty title="没有匹配的通知"/>}
    </Surface>}
  </Page>;
}

export function WorkPage({app}:Props){
  switch(app.route.page){
    case 'history':case 'search':return <Archive key={app.route.page} app={app}/>;
    case 'archive-detail':return <RecordPage key={app.route.id} app={app}/>;
    case 'import':return <ImportPage app={app}/>;
    case 'approval':case 'approval-detail':case 'rule':return <Approval app={app}/>;
    case 'ledger':return <Ledger app={app}/>;
    case 'inbox':return disabledProvider(app,'session.inbox.v1')
      ?<Page page="inbox" title="通知与分诊" description="这里汇集需要处理的审批、任务和接力，不遮住输入区。"><ServiceNotice app={app} service="session.inbox.v1" label="会话通知"/></Page>
      :<Inbox app={app}/>;
    default:return null;
  }
}

export function RoomReviewCard({app, requestId}:Props&{requestId:string}) {
  const sessionId=app.session?.id;
  const read=useLoad((sessionId??'')+':'+requestId,signal=>sessionId ?
    app.api.invoke<{requests:RuntimeRequestDto[]}>(requests,'snapshot',[{sessionId,includeHistory:true}],{sessionId,workspaceId:app.session?.workspaceId,signal}) :
    Promise.resolve({requests:[]}),sessionId?3000:undefined);
  const request=read.data?.requests.find(r=>r.requestId===requestId&&r.sessionId===sessionId);
  if(!request)return <p role={read.error?'alert':'status'}>{read.error??(read.data?'此会话中没有这条可见请求。':'读取请求…')}</p>;
  return <>{read.error&&<p role="alert">审批状态可能已过期，正在重试 · {read.error}</p>}<ReviewCard key={request.requestId+':'+request.version} app={app} value={request} refresh={read.refresh}/>
    <div className="p6-drawer-actions"><B run={()=>app.go('approval-detail',request.requestId,request.status==='pending'?'queue':'past')}>查看完整审批详情</B></div></>;
}

type NativeField = {name:string; type:'string'|'number'|'integer'|'boolean'|'string_array'; required:boolean;
  title?:string; description?:string; enum?:string[]; minLength?:number; maxLength?:number; minimum?:number; maximum?:number; format?:string};
type NativeFormSpec={message:string;fields:NativeField[]};
function parseNativeForm(value:unknown):NativeFormSpec|null {
  if(!value||typeof value!=='object')return null;
  const form=value as Record<string,unknown>;
  if(form.supported!==true||form.mode!=='form'||typeof form.message!=='string'||!Array.isArray(form.fields)||form.fields.length>64)return null;
  const fields:NativeField[]=[]; const names=new Set<string>();
  for(const raw of form.fields){
    if(!raw||typeof raw!=='object')return null;
    const field=raw as Record<string,unknown>;
    if(typeof field.name!=='string'||!field.name||field.name.length>128||names.has(field.name)||
      typeof field.required!=='boolean'||!['string','number','integer','boolean','string_array'].includes(String(field.type)))return null;
    names.add(field.name);
    fields.push({name:field.name,type:field.type as NativeField['type'],required:field.required||
      (Array.isArray(form.requiredFields)&&form.requiredFields.includes(field.name)),
      title:typeof field.title==='string'?field.title:undefined,description:typeof field.description==='string'?field.description:undefined,
      format:typeof field.format==='string'?field.format:undefined,
      enum:Array.isArray(field.enum)&&field.enum.every(v=>typeof v==='string')?field.enum as string[]:undefined,
      minLength:typeof field.minLength==='number'?field.minLength:undefined,maxLength:typeof field.maxLength==='number'?field.maxLength:undefined,
      minimum:typeof field.minimum==='number'?field.minimum:undefined,maximum:typeof field.maximum==='number'?field.maximum:undefined});
  }
  if(Array.isArray(form.requiredFields)&&form.requiredFields.some(name=>typeof name!=='string'||!names.has(name)))return null;
  return {message:form.message,fields};
}

function NativeFields({spec,disabled,submit}:{spec:NativeFormSpec;disabled:boolean;submit:(fields:Record<string,string|number|boolean|string[]>)=>void}){
  const [error,setError]=useState('');
  const finish=(event:FormEvent<HTMLFormElement>)=>{
    event.preventDefault(); if(disabled)return;
    const form=new FormData(event.currentTarget); const values:Array<[string,string|number|boolean|string[]]>=[];
    for(const field of spec.fields){
      const value=form.get(field.name);const text=typeof value==='string'?value:'';
      if(!text){if(field.required){setError((field.title??field.name)+' 是必填项');return;}continue;}
      let parsed:string|number|boolean|string[]=text;
      if(field.type==='boolean')parsed=text==='true';
      if(field.type==='number'||field.type==='integer'){
        const n=Number(text);
        if(!Number.isFinite(n)||(field.type==='integer'&&!Number.isInteger(n))||
          (field.minimum!==undefined&&n<field.minimum)||(field.maximum!==undefined&&n>field.maximum)){setError((field.title??field.name)+' 的数值无效');return;}
        parsed=n;
      }
      if(field.type==='string_array'){
        const strings=field.enum?form.getAll(field.name).filter((v):v is string=>typeof v==='string'):
          text.split('\n').map(v=>v.trim()).filter(Boolean);
        if((field.required&&!strings.length)||strings.length>64||strings.some(v=>v.length>256||(field.enum&&!field.enum.includes(v)))){
          setError((field.title??field.name)+' 的选项无效');return;}
        parsed=strings;
      }
      if(typeof parsed==='string'&&(parsed.length>Math.min(field.maxLength??10000,10000)||parsed.length<(field.minLength??0)||(field.enum&&!field.enum.includes(parsed)))){
        setError((field.title??field.name)+' 的内容不满足驱动要求');return;}
      values.push([field.name,parsed]);
    }
    setError('');submit(Object.fromEntries(values));
  };
  return <form className="detail-form p6-request-body" onSubmit={finish}><p>{spec.message}</p>
    {spec.fields.map(field=><label className="field" key={field.name}><span>{field.title??field.name}</span>
      {field.description&&<small>{field.description}</small>}
      {field.type==='boolean'?<AtelierSelect name={field.name} required={field.required}><option value="">请选择</option><option value="true">是</option><option value="false">否</option></AtelierSelect>
        :field.enum ? <select name={field.name} multiple={field.type==='string_array'} required={field.required}>
          {field.type!=='string_array'&&<option value="">请选择</option>}{field.enum.map(value=><option key={value}>{value}</option>)}</select>
        :field.type==='string_array' ? <textarea name={field.name} required={field.required} placeholder="每行一项"/>
        :field.type==='number'||field.type==='integer' ? <input name={field.name} type="number" required={field.required} min={field.minimum} max={field.maximum} step={field.type==='integer'?1:'any'}/>
        :<input name={field.name} required={field.required} minLength={field.minLength} maxLength={Math.min(field.maxLength??10000,10000)} type={field.format==='email'?'email':field.format==='uri'?'url':field.format==='date'?'date':'text'}/>}
    </label>)}
    {error&&<p role="alert">{error}</p>}
    <div className="form-foot"><button type="submit" className="btn primary" disabled={disabled}>提交表单</button></div>
  </form>;
}

import { AtelierSelect } from './AtelierSelect';
import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from 'react';
import type { ForkSessionResult, GitDryRunMergeResult, GitFileDiffResult, HarnessInfo, OrchestratorBoardResponse, PortableSessionBundleV2, Session, SubagentMergeBackResult, SubagentRunRecord } from '@harnessmate/protocol';
import { getCliEngineVisual } from './engine-profiles';
import { disabledProvider, ServiceNotice } from './OptionalService';
import { Empty, Icon, Page, Ribbon, Surface } from './blue-ui';
import type { DeskApp } from './desk-types';

const endpoint = (id: string) => '/api/v1/sessions/' + encodeURIComponent(id);
const subEndpoint = (id: string) => '/api/v1/subagents/' + encodeURIComponent(id);
const problem = (e: unknown) => e instanceof Error ? e.message : '请求未能完成。';
const status: Record<SubagentRunRecord['status'],string> = {
  queued:'尚未启动',running:'执行中',awaiting_approval:'等待审批',completed:'待审查',failed:'失败',stopped:'已停止',
};
const label = (h: HarnessInfo | undefined) => h?.displayName ?? '引擎未提供';
const ready = (h: HarnessInfo) => h.health==='ready';
const idOf = (h: HarnessInfo) => h.instanceId ?? h.id;
type LocalBatch = {id:string;parent:string;title:string;lanes:{engine:string;prompt:string}[]};
type DryRun = {dryRun:GitDryRunMergeResult};
type DiffLine = {n:string;text:string;kind?:string};

function Row({title,detail,action}:{title:ReactNode;detail?:ReactNode;action?:ReactNode}) {
  return <div className="route-row"><div className="fit"><strong>{title}</strong>{detail&&<p>{detail}</p>}</div>{action}</div>;
}
function Button({children,icon,primary,onClick,disabled,label:ariaLabel}:{children:ReactNode;icon?:string;primary?:boolean;onClick?:()=>void;disabled?:boolean;label?:string}) {
  return <button type="button" className={'btn'+(primary?' primary':'')} onClick={onClick} disabled={disabled} aria-label={ariaLabel}>{icon&&<Icon name={icon} size={14}/>} {children}</button>;
}
function EngineRows({engines,caption,value,onChange}:{engines:readonly HarnessInfo[];caption:string;value:string;onChange:(id:string)=>void}) {
  const name=useId();
  return <fieldset className="p7-control p7-engine-control"><legend>{caption}</legend><div className="p7-engine-cards">
    {engines.map(h=>{
      const visual = getCliEngineVisual(h.kind, h.id);
      return <label className="p7-engine-card" data-engine={h.kind} key={h.id}><input type="radio" name={name} aria-label={label(h)} checked={value===idOf(h)} disabled={!ready(h)} onChange={()=>onChange(idOf(h))}/><span className="p7-card-main"><span className={`eng-icon ${visual.toneClass}`}><Icon name={visual.icon} size={14}/></span><span><strong>{label(h)}</strong><small>{ready(h)?'本机已就绪':'不可用'}</small></span><span className="p7-engine-seal" aria-hidden="true"><Icon name="check" size={13}/></span></span></label>;
    })}
  </div>{!engines.length&&<p className="no-data">没有配置本机引擎。</p>}</fieldset>;
}

function Diff({diff}:{diff:string}) {
  const rows:DiffLine[] = [];
  let from=0,to=0;
  for (const text of diff.split(/\r?\n/).slice(0,1200)) {
    const section=/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)?/.exec(text);
    if (section) {from=Number(section[1]);to=Number(section[2]);rows.push({n:'',text});continue;}
    if (/^\+[^+]/.test(text)) rows.push({n:String(to++),text,kind:'added'});
    else if (/^-[^-]/.test(text)) rows.push({n:String(from++),text,kind:'removed'});
    else if (text.startsWith(' ')){from++;rows.push({n:String(to++),text});}
    else rows.push({n:'',text});
  }
  return <>{rows.map(({text,n,kind},i)=><div key={i} className={'change-row '+(kind??'')}><span>{n}</span><code>{text}</code></div>)}{diff.split('\n').length>1200&&<p className="no-data">仅展示前 1200 行。请在完整原文件中查阅其余差异。</p>}</>;
}

export function ParallelPages({app}:{app:DeskApp}) {
  if((app.route.page==='parallel'||app.route.page==='batch-new')&&disabledProvider(app,'session.orchestration.v1')){
    return <Page page="parallel" title="并行工作台" description="通过独立工作树并行处理任务，分别审查变更。">
      <ServiceNotice app={app} service="session.orchestration.v1" label="并行编排"/>
    </Page>;
  }
  return <ParallelWorkspace app={app}/>;
}

function ParallelWorkspace({app}:{app:DeskApp}) {
  const {route,api}=app;
  const [board,setBoard]=useState<OrchestratorBoardResponse|null>(null);
  const [boardError,setBoardError]=useState('');
  const [revision,setRevision]=useState(0);
  const [batch,setBatch]=useState<LocalBatch|null>(null);
  const [titles,setTitles]=useState({title:'',taskA:'',taskB:''});
  const [pickA,setPickA]=useState('');
  const [pickB,setPickB]=useState('');
  const running=useRef(false);
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState('');
  const parentId=route.page==='batch-view'||route.page==='batch-detail' ? route.tab?.split('|')[0]??app.session?.id : app.session?.id;
  const parent=app.sessions.find(s=>s.id===parentId)??(app.session?.id===parentId?app.session:null);
  const active=route.page==='parallel'||route.page==='batch-view'||route.page==='batch-detail'||route.page==='batch-new';
  useEffect(()=>{
    if(!active||!parentId)return;
    const c=new AbortController();
    let stopped=false;
    const read=()=>api.get<OrchestratorBoardResponse>(endpoint(parentId)+'/subagents',c.signal).then(value=>{
      if(!stopped){setBoard(value);setBoardError('');}
    },e=>{if(!stopped)setBoardError(problem(e));});
    setBoard(null);
    void read();
    const timer=window.setInterval(()=>{void read();},5000);
    return ()=>{stopped=true;c.abort();window.clearInterval(timer);};
  },[active,parentId,api,revision]);
  const parentBoard=board?.parentSessionId===parentId?board:null;
  const selected=parentBoard?.cohorts.find(c=>c.cohortId===route.id);
  const planned=batch?.id===route.id&&batch?.parent===parentId?batch:null;
  const branchId=route.tab?.split('|')[1];
  const branch=selected?.subagents.find(s=>s.subagentId===branchId);
  const opens=(page:'batch-view'|'batch-detail',id:string,branchKey?:string)=>app.go(page,id,[parentId,branchKey].filter(Boolean).join('|'));
  const restart=()=>setRevision(r=>r+1);
  const handle=async (fn:()=>Promise<void>)=>{
    if(running.current)return;
    running.current=true;setBusy(true);setError('');
    try{await fn();}catch(e){setError(problem(e));}finally{running.current=false;setBusy(false);}
  };
  const primaryEngine=app.harnesses.find(h=>ready(h)&&idOf(h)===app.session?.harnessId)??app.harnesses.find(ready);
  const a=pickA|| (primaryEngine?idOf(primaryEngine):'');
  const b=pickB|| (primaryEngine?idOf(primaryEngine):'');
  async function runBatch() {
    if(!planned||!parentId||!parentBoard?.enabled)return;
    const launch=planned.lanes.filter((_lane,index)=>!selected?.subagents.some(child=>child.roleTitle===laneTitle(planned,index)));
    if(!launch.length)return;
    if(parentBoard.maxConcurrent-parentBoard.activeCount<launch.length)throw Error('当前并发档位不足。请等待运行中的分支结束。');
    if(!await app.confirm('启动真实并行任务？','将启动真实引擎、消耗额度，并在独立工作树中运行。不同分支分别派发；若有一支失败，已经派发的分支不会回滚。分支结束后只记录结果，不会自动启动主会话。审查后可手动继续。'))return;
    try{
      for(const [i,lane] of planned.lanes.entries()){
        if(!launch.includes(lane))continue;
        const {subagent}=await api.request<{subagent:SubagentRunRecord}>(endpoint(parentId)+'/subagents/manual-review',{method:'POST',body:{targetInstanceId:lane.engine,roleTitle:laneTitle(planned,i),prompt:lane.prompt,isolation:'worktree_write',cohortId:planned.id,requestedApprovalPolicy:'manual'}});
        if(subagent?.parentContinuation!=='manual')throw Error('后端没有确认手动继续模式，已停止派发。请检查已创建分支。');
      }
      app.notify('并行分支已派发','ok');
    } finally {setBoard(null);restart();}
  }
  function plan(e:FormEvent<HTMLFormElement>){
    e.preventDefault();
    if(!parentId||!parentBoard?.enabled||!a||!b||!titles.title.trim()||!titles.taskA.trim()||!titles.taskB.trim())return;
    if(!app.harnesses.some(h=>ready(h)&&idOf(h)===a)||!app.harnesses.some(h=>ready(h)&&idOf(h)===b))return;
    const draft={id:crypto.randomUUID(),parent:parentId,title:titles.title.trim(),lanes:[{engine:a,prompt:titles.taskA.trim()},{engine:b,prompt:titles.taskB.trim()}]};
    setBatch(draft);setError('');opens('batch-view',draft.id);
  }
  if(route.page==='work-fork'||route.page==='work-export'){
    const session=app.sessions.find(s=>s.id===route.id)??(!route.id?app.session:null);
    if(!session)return <Page page={route.page} title="会话不可用"><Empty title="找不到该会话"/></Page>;
    return route.page==='work-fork'?<ForkPage key={session.id} app={app} session={session}/>:<ExportPage key={session.id} app={app} session={session}/>;
  }
  if(route.page==='parallel')return <Page page="parallel" title="并行工作台" description="给相互独立的任务各开一份工作树；逐路审查，再合回主会话。" actions={<Button icon="plus" primary onClick={()=>app.go('batch-new')}>新建并行任务</Button>}>
    <Ribbon title="先分开跑，再集中审查" description="逐路核对真实变更。启动和合回都必须由你确认。"/>
    <Surface title="并行批次">
      {!parent&&<div className="desk-clear" role="status">请先选择作为合回目标的主会话。
        <button type="button" className="btn" onClick={()=>app.openDialog('palette')}>选择会话</button></div>}
      {parent&&boardError&&<p role="alert">无法读取并行批次：{boardError}</p>}
      {parent&&!parentBoard&&!boardError&&<p role="status">正在读取并行批次…</p>}
      {parentBoard&&!parentBoard.enabled&&<p>当前会话未启用并行编排服务。</p>}
      {!!parentBoard?.enabled&&!parentBoard.cohorts.length&&!planned&&<p>还没有并行任务。可先拟好两路独立任务，再确认启动。</p>}
      {batch && batch.parent===parentId&&!parentBoard?.cohorts.some(c=>c.cohortId===batch.id)&&<Row title={batch.title} detail="尚未启动" action={<Button onClick={()=>opens('batch-view',batch.id)}>打开批次</Button>}/>}
      {parentBoard?.cohorts.map(c=><Row key={c.cohortId} title={batch?.id===c.cohortId?batch.title:c.subagents[0]?.roleTitle?.replace(/ · A$/,'')??c.cohortId} detail={c.runningCount?'执行中':c.subagents.every(s=>s.mergedAt)?'已合回':c.status==='completed'?'等待审查':'查看状态'} action={<Button onClick={()=>opens('batch-view',c.cohortId)}>打开批次</Button>}/>)}
    </Surface>
  </Page>;
  if(route.page==='batch-new')return <Page page="batch-new" title="新建并行任务" description="预先安排两条隔离任务。本页不会启动任何进程。" returnTo={{label:'返回并行工作台',onClick:()=>app.go('parallel')}}>
    <div className="detail-cols"><Surface title="任务分工"><form className="detail-form" data-form="batch-new" onSubmit={plan}>
      <label className="field">批次名称<input name="title" placeholder="例如：重连修复与验证" required maxLength={150} value={titles.title} onChange={e=>setTitles({...titles,title:e.target.value})}/></label>
      <div className="p7-batch-inputs"><section><label className="field">任务 A<input name="taskA" placeholder="描述分支 A 的实现或排查目标…" required maxLength={4000} value={titles.taskA} onChange={e=>setTitles({...titles,taskA:e.target.value})}/></label>
        <EngineRows caption="引擎 A" engines={app.harnesses} value={a} onChange={setPickA}/></section>
        <section><label className="field">任务 B<input name="taskB" placeholder="描述分支 B 的实现或验证目标…" required maxLength={4000} value={titles.taskB} onChange={e=>setTitles({...titles,taskB:e.target.value})}/></label>
        <EngineRows caption="引擎 B" engines={app.harnesses} value={b} onChange={setPickB}/></section></div>
      <div className="form-foot"><button type="submit" className="btn primary" disabled={!parentBoard?.enabled||!a||!b}>准备两条工作树</button></div>
      {!parentBoard?.enabled&&<p role="status">{boardError||(!parent?'请先打开主会话。':'并行编排尚未就绪。')}</p>}
    </form></Surface><Surface title="合回目标"><Row title="主会话" detail={parent?.title??app.workspace?.name??'未选择'}/><Row title="隔离方式" detail="分别使用真实独立工作树，未审查不得合回"/><Row title="操作边界" detail="确认启动后才创建工作树并运行引擎"/></Surface></div>
  </Page>;
  if(route.page==='batch-detail'&&branch&&parent&&selected)return <BranchPage key={branch.subagentId} app={app} branch={branch} finished={selected.subagents.every(s=>s.status==='completed')} back={()=>opens('batch-view',selected.cohortId)} refreshed={restart}/>;
  if(!selected&&!planned)return <Page page="batch-view" title="并行批次" returnTo={{label:'返回并行工作台',onClick:()=>app.go('parallel')}}><Empty title={boardError||(!parentBoard?'正在读取运行状态…':'找不到该批次')}/></Page>;

  const nodes=planned ? planned.lanes.map((lane,i)=>({name:lane.prompt,engine:lane.engine,run:selected?.subagents.find(run=>run.roleTitle===laneTitle(planned,i))})) :
    selected!.subagents.map(run=>({name:run.roleTitle,engine:run.targetInstanceId,run}));
  const count=nodes.filter(l=>l.run?.status==='completed').length;
  const merged=nodes.filter(l=>l.run?.mergedAt).length;
  const complete=Boolean(nodes.length)&&merged===nodes.length;
  const current=count===nodes.length?(complete?2:1):0;
  return <Page page="batch-view" title={planned?.title??selected?.subagents[0]?.roleTitle?.replace(/ · A$/,'')??'并行批次'} description={'并行批次 · 合回目标：'+(parent?.title??'未绑定会话')} returnTo={{label:'返回并行工作台',onClick:()=>app.go('parallel')}}>
    <section className="dispatch-board" data-phase={complete?'merged':current===1?'review':selected?'running':'queued'}>
      <div className="dispatch-top"><div className="fit"><div className="eyebrow">PARALLEL TRACKS / ISOLATED</div><p>两条分支分别运行，用真实差异逐次审查。</p></div><ol className="dispatch-docket" aria-label="当前并行步骤">{['并行运行','逐路审查','合回结果'].map((name,i)=><li key={name} aria-current={i===current?'step':undefined}><span>0{i+1}</span>{name}</li>)}</ol></div>
      <div className="branch-lanes">{nodes.map(({name,engine,run},i)=>{
        const stage=run?.mergedAt?3:run?.status==='completed'?2:run?.status==='running'||run?.status==='awaiting_approval'?1:0;
        return <article key={run?.subagentId??i} className={'branch-lane lane-'+i}><header className="lane-head"><span className="lane-letter">{String.fromCharCode(65+i)}</span><div className="fit"><div className="eyebrow">WORKTREE {String(i+1).padStart(2,'0')}</div><h2>{name}</h2></div><span className="eng-icon"><Icon name="terminal"/></span></header>
          <div className="lane-meta"><strong>{label(app.harnesses.find(h=>idOf(h)===engine||h.id===engine))}</strong><code>{run?.branchName??'未创建'}</code><span className="badge">{run?.mergedAt?'已合回':run?status[run.status]:'待启动'}</span></div>
          <ol className="lane-steps" aria-label="分支状态">{['待启动','正在运行','差异就绪','已合回'].map((x,j)=><li key={x} className={j<=stage?'reached':undefined} aria-current={j===stage?'step':undefined}><span/>{x}</li>)}</ol>
          <div className="lane-foot"><span className="meta">{run?.error??(run?.status==='completed'?'可查看实际差异':run?status[run.status]:'待启动')}</span><Button disabled={!run} onClick={()=>{if(run&&route.id)opens('batch-detail',route.id,run.subagentId);}}>审查此分支</Button></div>
        </article>;
      })}</div>
      <div className="merge-map" aria-hidden="true"><svg viewBox="0 0 800 50" preserveAspectRatio="none"><path className="merge-a" d="M195 0v9q0 18 32 18h149q24 0 24 13v10"/><path className="merge-b" d="M605 0v9q0 18-32 18H424q-24 0-24 13v10"/><circle cx="400" cy="40" r="3.8"/></svg></div>
      <div className="merge-gate"><div className="merge-gate-mark"><Icon name="git" size={20}/></div><div className="fit"><div className="eyebrow">MERGE GATE / 合回闸口</div><h2>{complete?'已合回主会话':count===nodes.length?'可以逐路审查':'等待分支完成'}</h2><p>后端逐条检查冲突并合回；不存在一次性合并整批操作。</p></div><div className="merge-numbers"><strong>{merged} / {nodes.length}</strong><span>已合回 · {count} 路就绪</span></div>
        {planned&&nodes.some(l=>!l.run)?<Button icon="play" primary onClick={()=>void handle(runBatch)} disabled={busy||!parentBoard?.enabled}>{selected?'启动剩余分支':'启动两路任务'}</Button>:complete&&parent?<Button primary onClick={()=>app.openSession(parent.id)}>查看合回后的主会话</Button>:parent&&nodes.length>0&&nodes.every(l=>l.run?.parentContinuation==='manual'&&['completed','failed','stopped'].includes(l.run.status))?<Button onClick={()=>app.openSession(parent.id)}>返回主会话继续</Button>:null}
      </div>{error&&<p role="alert">{error}</p>}
    </section>
  </Page>;
}
function laneTitle(batch:LocalBatch,index:number):string {
  return batch.title+' · '+String.fromCharCode(65+index);
}

function BranchPage({app,branch,finished,back,refreshed}:{app:DeskApp;branch:SubagentRunRecord;finished:boolean;back:()=>void;refreshed:()=>void}) {
  const files=branch.diffStat?.changedFiles??[];
  const [path,selectPath]=useState(files[0]??'');
  const [diff,setDiff]=useState<GitFileDiffResult|null>(null);
  const [dry,setDry]=useState<GitDryRunMergeResult|null>(null);
  const [checked,setChecked]=useState(false);
  const [busy,setBusy]=useState(false);
  const op=useRef(false);
  const [error,setError]=useState('');
  const [diffError,setDiffError]=useState('');
  useEffect(()=>{
    if(!path||!files.includes(path))return;
    const c=new AbortController();
    setDiff(null); setDiffError('');
    void app.api.get<GitFileDiffResult>(endpoint(branch.childSessionId)+'/git/file-diff?path='+encodeURIComponent(path)+'&staged=0',c.signal)
      .then(data=>{if(!c.signal.aborted)setDiff(data);},e=>{if(!c.signal.aborted)setDiffError(problem(e));});
    return ()=>c.abort();
  },[path,branch.childSessionId,app.api]);
  const run=async(fn:()=>Promise<void>)=>{
    if(op.current)return;
    op.current=true;setBusy(true);setError('');
    try{await fn();}catch(e){setError(problem(e));}finally{op.current=false;setBusy(false);}
  };
  const dryRun=async()=>{
    const result=await app.api.request<DryRun>(subEndpoint(branch.subagentId)+'/dry-run-merge',{method:'POST',body:{}});
    setDry(result.dryRun);
  };
  const merge=async()=>{
    if(!dry?.supported||dry.hasConflicts||!checked||!finished||branch.mergedAt)return;
    if(!await app.confirm('合并这一条真实分支？',dry.headBranch+' → '+dry.baseBranch+'。会写入目标 Git 分支。请确认已查看实际差异。'))return;
    const outcome=await app.api.request<SubagentMergeBackResult>(subEndpoint(branch.subagentId)+'/merge-back',{
      method:'POST',body:{confirmMerge:true,cleanupWorktree:false,deleteBranch:false,baseBranch:dry.baseBranch},
    });
    if(!outcome.merged)throw Error(outcome.message||'后端没有合回该分支。');
    app.notify('该分支已合回','ok');refreshed();back();
  };
  return <Page page="batch-detail" title={branch.roleTitle} description="检查真实工作树差异，再回到并行批次。" returnTo={{label:'返回批次',onClick:back}}>
    <section className="branch-review">
      <div className="branch-provenance"><div className="flex"><span className="eng-icon"><Icon name="terminal"/></span><div><strong>{label(app.harnesses.find(h=>idOf(h)===branch.targetInstanceId))}</strong><p>{branch.branchName??'尚无工作树分支'}</p></div></div>
        <p>{branch.summary??branch.error??status[branch.status]}</p><span className="mono">{branch.diffStat?branch.diffStat.filesChanged+' FILE · '+(branch.diffStat.insertions+branch.diffStat.deletions)+' LINES':'尚无文件统计'}</span></div>
      <div className="change-console"><header><span><Icon name="paper" size={14}/>{files.length?<AtelierSelect aria-label="差异文件" value={path} onChange={e=>selectPath(e.target.value)}>{files.map(file=><option key={file} value={file}>{file}</option>)}</AtelierSelect>:'暂无后端提供的差异文件'}</span>
        {branch.diffStat&&<><span className="chip-add">+{branch.diffStat.insertions}</span><span className="chip-del">−{branch.diffStat.deletions}</span></>}</header>
        {diffError?<p role="alert">{diffError}</p>:diff?.binary?<p>二进制变更不能在这里预览。</p>:diff?.diff?<><Diff diff={diff.diff}/>{diff.truncated&&<p>后端预览已截断。</p>}</>:<p>{path?'没有可显示的当前工作树差异（已提交变更可能不在此预览中）。':'没有差异可预览。'}</p>}
      </div>
      <div className="merge-gate review-gate"><div className="merge-gate-mark"><Icon name="shield" size={19}/></div><div className="fit"><div className="eyebrow">REVIEW / 审查决定</div><h2>{branch.mergedAt?'此分支已合回':'只确认这一条分支'}</h2>
        <p>审查不会自行合并；后端合并前还会重新检查冲突和分支状态。</p>
        {!branch.mergedAt&&<label className="task-item"><input type="checkbox" checked={checked} onChange={e=>setChecked(e.target.checked)}/><span>已核对这一条分支的完整变更</span></label>}
        {dry&&<p role="status">{dry.supported?(dry.hasConflicts?'存在冲突：'+dry.conflictFiles.join('、'):'后端未发现合并冲突'):(dry.message??'后端不支持预检')}</p>}
      </div>{!branch.mergedAt&&<><Button icon="check" disabled={busy||branch.status!=='completed'} onClick={()=>void run(dryRun)}>预检合并冲突</Button>
        <Button icon="git" primary disabled={busy||!checked||!dry?.supported||dry.hasConflicts||!finished} onClick={()=>void run(merge)}>合回这一条分支</Button></>}</div>
      {error&&<p role="alert">{error}</p>}
      <Button onClick={()=>app.openSession(branch.childSessionId)}>打开分支会话</Button>
    </section>
  </Page>;
}

function ForkPage({app,session}:{app:DeskApp;session:Session}) {
  const [title,setTitle]=useState(session.title.slice(0,155)+'（分叉）');
  const [target,setTarget]=useState(session.harnessId);
  const [scope,setScope]=useState<'full'|'summary'>('full');
  const [summary,setSummary]=useState('');
  const [busy,setBusy]=useState(false);
  const running=useRef(false);
  const [error,setError]=useState('');
  const valid=app.harnesses.some(h=>idOf(h)===target&&ready(h));
  const submit=async(e:FormEvent<HTMLFormElement>)=>{
    e.preventDefault();
    if(running.current||!valid||!title.trim()||(scope==='summary'&&(!summary.trim()||session.worktreeBranch)))return;
    running.current=true;setBusy(true);setError('');
    try{
      const payload={title:title.trim(),targetHarnessId:target};
      const created=scope==='summary'
        ? await app.api.request<ForkSessionResult>(endpoint(session.id)+'/fork/summary',{method:'POST',body:{...payload,summary:summary.trim()}})
        : await app.api.request<ForkSessionResult>(endpoint(session.id)+'/fork',{method:'POST',body:{...payload,createWorktree:false}});
      app.openSession(created.session.id);
      void app.refresh().catch(()=>{});
    }catch(err){setError(problem(err));}finally{running.current=false;setBusy(false);}
  };
  return <Page page="work-fork" title="分叉会话" description="从当前记录开一条新路。原会话与历史不会被覆盖。" returnTo={{label:'返回原会话',onClick:()=>app.openSession(session.id)}}>
    <div className="detail-cols"><Surface title="分叉设置"><form className="detail-form" data-form="work-fork" onSubmit={e=>void submit(e)}><label className="field">新会话名称<input name="title" required maxLength={160} value={title} onChange={e=>setTitle(e.target.value)}/></label>
      <EngineRows engines={app.harnesses} caption="分叉引擎" value={target} onChange={setTarget}/>
      <label className="choice"><input type="radio" name="fork-scope" checked={scope==='full'} disabled={busy} onChange={()=>setScope('full')}/><span><strong>保留消息</strong><small>通过现有分叉服务创建独立会话。</small></span></label>
      <label className="choice"><input type="radio" name="fork-scope" checked={scope==='summary'} disabled={busy||Boolean(session.worktreeBranch)} onChange={()=>setScope('summary')}/><span><strong>从摘要开始</strong><small>{session.worktreeBranch?'独立工作树会话暂不支持摘要分叉。':'只保留你写的目标和结论。不复制原消息，也不会自动发送。'}</small></span></label>
      {scope==='summary'&&<label className="field">分叉摘要<textarea name="summary" rows={5} required maxLength={12000} value={summary} disabled={busy} placeholder="写下后续要用的目标、已确认结论或下一步。不要填入凭据。" onChange={e=>setSummary(e.target.value)}/></label>}
      {error&&<p role="alert">{error}</p>}<div className="form-foot"><button type="submit" className="btn primary" disabled={!app.connected||busy||!valid||!title.trim()||(scope==='summary'&&!summary.trim())}>建立独立会话</button></div>
    </form></Surface><Surface title="会话来源"><Row title="来源" detail={session.title}/><Row title="引擎" detail={label(app.harnesses.find(h=>h.id===session.harnessId||idOf(h)===session.harnessId))}/><Row title="项目" detail={app.workspaces.find(w=>w.id===session.workspaceId)?.name}/><Row title="原记录" detail="保留，不会更改"/></Surface></div>
  </Page>;
}

export function redactedPreview(bundle:PortableSessionBundleV2,tools:boolean,markdown=false):string {
  if(!bundle.redacted)throw Error('后端未确认脱敏；本界面不会下载原始记录。');
  const content=bundle.events.flatMap(ev=>{
    const p=ev.payload;
    if((ev.type==='message.user'||ev.type==='message.assistant.completed')&&typeof p.text==='string')return [{type:ev.type==='message.user'?'用户':'回复',text:p.text}];
    if(tools&&ev.type==='tool.call.started'&&typeof p.summary==='string')return [{type:'工具记录',text:p.summary}];
    return [];
  });
  if(markdown)return ['# '+bundle.session.title,...content.map(item=>'## '+item.type+'\n\n'+item.text)].join('\n\n');
  return JSON.stringify({
    format:'HarnessMate V10 redacted conversation',
    title:bundle.session.title,
    notes:'使用后端脱敏结果；分享前仍须人工核对。此文件不含结构化工作区路径、草稿或附件。',
    content,
  },null,2);
}

function ExportPage({app,session}:{app:DeskApp;session:Session}) {
  const [tools,setTools]=useState(false);
  const [markdown,setMarkdown]=useState(false);
  const [packet,setPacket]=useState<PortableSessionBundleV2|null>(null);
  const [error,setError]=useState('');
  useEffect(()=>{
    const stop=new AbortController();
    void app.api.get<{bundle:PortableSessionBundleV2}>(endpoint(session.id)+'/export?format=json_bundle&redact=1',stop.signal).then(res=>{
      if(stop.signal.aborted)return;
      if(res.bundle?.redacted)setPacket(res.bundle);
      else setError('后端未确认脱敏；已禁用下载。');
    },e=>{if(!stop.signal.aborted)setError(problem(e));});
    return ()=>stop.abort();
  },[app.api,session.id]);
  const preview=packet?redactedPreview(packet,tools,markdown):'';
  function download(){
    if(!preview)return;
    const href=URL.createObjectURL(new Blob([preview],{type:markdown?'text/markdown;charset=utf-8':'application/json'}));
    const link=document.createElement('a');
    link.download=markdown?'HarnessMate-redacted.md':'HarnessMate-redacted.json';link.href=href;link.click();
    window.setTimeout(()=>URL.revokeObjectURL(href),1000);
  }
  return <Page page="work-export" title="脱敏导出" description="先检查确切将写入文件的内容，再下载文件。原记录不会改动。" returnTo={{label:'返回原会话',onClick:()=>app.openSession(session.id)}}>
    <div className="detail-cols"><Surface title="导出范围"><Row title="会话" detail={session.title}/><Row title="草稿与附件" detail="不导出草稿、附件、结构化工作区路径"/>
      <label className="field">导出格式<AtelierSelect value={markdown?'md':'json'} onChange={e=>setMarkdown(e.target.value==='md')}>
        <option value="json">JSON</option><option value="md">Markdown</option>
      </AtelierSelect></label>
      <label className="task-item"><input type="checkbox" checked={tools} onChange={e=>setTools(e.target.checked)}/><span>包括脱敏工具摘要</span></label>
      <p className="risk-ribbon">后端按已知模式遮盖常见凭据、邮箱和本机路径，不能保证识别所有敏感内容，下载前请检查右侧。</p>
      <Button icon="download" primary disabled={!preview} onClick={download}>下载预览 {markdown?'Markdown':'JSON'}</Button>
    </Surface><Surface title="将导出的完整内容">{error?<p role="alert">{error}</p>:<pre className="export-preview" id="export-preview">{preview||'正在载入脱敏预览…'}</pre>}</Surface></div>
  </Page>;
}

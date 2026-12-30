import { getActualEfforts } from './Controls';
import type { ReasoningEffort } from '@harnessmate/protocol';
import { AtelierSelect } from './AtelierSelect';
import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from 'react';
import type { ForkSessionResult, GitDryRunMergeResult, GitFileDiffResult, HarnessInfo, OrchestratorBoardResponse, PortableSessionBundleV2, Session, SubagentIsolation, SubagentMergeBackResult, SubagentRunRecord } from '@harnessmate/protocol';
import type { RuntimeRequestDto } from '@harnessmate/plugin-api';
import { EngineLogo } from './brand-icons';
import { disabledProvider, ServiceNotice } from './OptionalService';
import { Empty, Icon, Page, Ribbon, Surface } from './blue-ui';
import type { DeskApp } from './desk-types';

const endpoint = (id: string) => '/api/v1/sessions/' + encodeURIComponent(id);
const subEndpoint = (id: string) => '/api/v1/subagents/' + encodeURIComponent(id);
const problem = (e: unknown) => e instanceof Error ? e.message : '请求未能完成。';
const status: Record<SubagentRunRecord['status'],string> = {
  queued:'尚未启动',running:'执行中',awaiting_approval:'等待审批',completed:'待审查',failed:'失败',stopped:'已停止',
};
const permissionLabel: Record<string, string> = {
  plan: '只读规划', manual: '受控审批', accept_edits: '自动编辑', auto: '全自动',
};
const isolationLabel = (mode?: SubagentIsolation) => mode === 'shared_write' ? '共享工作区写入' : mode === 'read_only' ? '只读调研' : 'Worktree 写入';
const isActiveStatus = (s?: SubagentRunRecord['status']) => s === 'queued' || s === 'running' || s === 'awaiting_approval';
const label = (h: HarnessInfo | undefined) => h?.displayName ?? '引擎未提供';
const ready = (h: HarnessInfo) => h.health==='ready';
const idOf = (h: HarnessInfo) => h.instanceId ?? h.id;
type LocalBatch = {id:string;parent:string;title:string;lanes:{engine:string;model?:string;reasoningEffort?:ReasoningEffort|null;prompt:string}[]};
type DryRun = {dryRun:GitDryRunMergeResult};
type DiffLine = {n:string;text:string;kind?:string};
const CUSTOM_MODEL_VALUE = '__custom__';

type EffortChoice = ReasoningEffort | '' | 'default';
function effortPayload(h: HarnessInfo | undefined, model: string, value: EffortChoice) {
  if (!value) return {};
  if (value === 'default') return { reasoningEffort: null };
  if (!getActualEfforts(h, model || null).includes(value)) throw new Error('思考强度已变更，请重新选择。');
  return { reasoningEffort: value };
}

function EffortPicker({h,model,value,change,label}: {
  h?: HarnessInfo; model:string; value:EffortChoice; change:(value:EffortChoice)=>void; label:string;
}) {
  const options = getActualEfforts(h, model || null);
  return <label className="field">{label}
    <AtelierSelect aria-label={label} value={value} onChange={e=>change(e.target.value as EffortChoice)}>
      <option value="">自动（同引擎兼容时继承）</option>
      <option value="default">引擎默认</option>
      {options.map(option=><option key={option} value={option}>{option}</option>)}
    </AtelierSelect>
    {!options.length && <small>目标引擎未报告可选强度</small>}
  </label>;
}

function ModelPickerField({
  label: fieldLabel,
  harness,
  value,
  onChange,
  disabled,
  name,
}: {
  label: string;
  harness?: HarnessInfo;
  value: string;
  onChange: (model: string) => void;
  disabled?: boolean;
  name?: string;
}) {
  const models = harness?.models ?? [];
  const inCatalog = !value || models.some((m) => m.id === value);
  const [customMode, setCustomMode] = useState(false);
  const showCustom = customMode || (!inCatalog && Boolean(value));
  const selectValue = showCustom ? CUSTOM_MODEL_VALUE : value;
  const defaultHint = harness?.defaultModelId ? `引擎默认 (${harness.defaultModelId})` : '引擎默认模型';

  return (
    <div className="field" style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
      <span>{fieldLabel}</span>
      <AtelierSelect
        name={name}
        aria-label={fieldLabel}
        value={selectValue}
        disabled={disabled}
        onChange={(e) => {
          const next = e.target.value;
          if (next === CUSTOM_MODEL_VALUE) {
            setCustomMode(true);
            return;
          }
          setCustomMode(false);
          onChange(next);
        }}
      >
        <option value="">{defaultHint}</option>
        {models.map((m) => {
          const groupTag = m.group ? ` · ${m.group}` : '';
          const titleText = m.displayName && m.displayName !== m.id
            ? `${m.displayName} (${m.id})${groupTag}`
            : `${m.id}${groupTag}`;
          return (
            <option key={m.id} value={m.id}>
              {titleText}
            </option>
          );
        })}
        <option value={CUSTOM_MODEL_VALUE}>手动输入其他模型 ID…</option>
      </AtelierSelect>
      {showCustom && (
        <input
          type="text"
          maxLength={120}
          disabled={disabled}
          aria-label={`${fieldLabel}（自定义 ID）`}
          placeholder="输入精确模型 ID，留空则使用引擎默认"
          value={value}
          onChange={(e) => onChange(e.target.value)}
        />
      )}
    </div>
  );
}

async function openChildApproval(app: DeskApp, childSessionId: string) {
  const child = app.sessions.find((s) => s.id === childSessionId);
  try {
    const res = await app.api.invoke<{ requests: RuntimeRequestDto[] }>(
      'runtime.requests.v1',
      'snapshot',
      [{ sessionId: childSessionId, includeHistory: false }],
      { sessionId: childSessionId, workspaceId: child?.workspaceId ?? app.workspace?.id },
    );
    const pending = res.requests.filter(
      (r) => r.sessionId === childSessionId && r.status === 'pending' && !r.closed && r.deadlineAtMs > Date.now(),
    );
    if (pending.length === 1 && pending[0]) {
      app.go('approval-detail', pending[0].requestId, 'parallel:' + childSessionId);
      return;
    }
    if (pending.length > 1) {
      app.go('approval', childSessionId, 'queue');
      return;
    }
  } catch {
    // Fall back to approval queue or child session
  }
  app.go('approval', childSessionId, 'queue');
}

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
      return <label className="p7-engine-card" data-engine={h.kind} key={h.id}><input type="radio" name={name} aria-label={`${label(h)} (${idOf(h)})`} checked={value===idOf(h)} disabled={!ready(h)} onChange={()=>onChange(idOf(h))}/><span className="p7-card-main"><EngineLogo kind={h.kind} id={h.id} size={16}/><span><strong>{label(h)}</strong><small><code>{idOf(h)}</code> · {ready(h)?'本机已就绪':'不可用'}</small></span><span className="p7-engine-seal" aria-hidden="true"><Icon name="check" size={13}/></span></span></label>;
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
  const [effortA,setEffortA]=useState<EffortChoice>('');
  const [effortB,setEffortB]=useState<EffortChoice>('');
  const [singleEffort,setSingleEffort]=useState<EffortChoice>('');
  const [modelA,setModelA]=useState('');
  const [modelB,setModelB]=useState('');
  const [showSingleForm,setShowSingleForm]=useState(false);
  const [singleTarget,setSingleTarget]=useState('');
  const [singleIsolation,setSingleIsolation]=useState<SubagentIsolation>('worktree_write');
  const [singleRole,setSingleRole]=useState('');
  const [singleModel,setSingleModel]=useState('');
  const [singlePrompt,setSinglePrompt]=useState('');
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
  const singleEngine=singleTarget||(primaryEngine?idOf(primaryEngine):'');
  const harnessA=app.harnesses.find(h=>idOf(h)===a||h.id===a);
  const harnessB=app.harnesses.find(h=>idOf(h)===b||h.id===b);
  const singleHarness=app.harnesses.find(h=>idOf(h)===singleEngine||h.id===singleEngine);
  const quotaReached=Boolean(parentBoard&&parentBoard.activeCount>=parentBoard.maxConcurrent);
  const depthReached=Boolean(parentBoard&&parentBoard.currentDepth>=parentBoard.maxDepth);

  async function runSingle(e:FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if(!parentId||!parentBoard?.enabled||!singleEngine||!singleRole.trim()||!singlePrompt.trim())return;
    if(quotaReached||depthReached)return;
    const modeDesc=singleIsolation==='read_only'
      ?'将在只读隔离模式下运行（不创建独立工作树，不可写入文件）。'
      :singleIsolation==='shared_write'?'将直接修改主工作区，没有隔离分支。'
      :'将在独立 Git 工作树中运行，改动需经审查后才能合回。';
    if(!await app.confirm('派发单路子任务？',`目标实例：${singleEngine}，模型 ${singleModel||"默认"}，思考强度 ${singleEffort||"自动"}。${modeDesc}将启动真实引擎并消耗额度。`))return;
    await handle(async()=>{
      const {subagent}=await api.request<{subagent:SubagentRunRecord}>(endpoint(parentId)+'/subagents',{
        method:'POST',
        body:{
          targetInstanceId:singleEngine,
          roleTitle:singleRole.trim(),
          prompt:singlePrompt.trim(),
          isolation:singleIsolation,
          ...effortPayload(singleHarness,singleModel,singleEffort),
          ...(singleModel.trim()?{model:singleModel.trim()}:{}),
        },
      });
      setSingleRole('');
      setSingleModel('');setSingleEffort('');
      setSinglePrompt('');
      setShowSingleForm(false);
      app.notify(`子任务已派发（${subagent.targetInstanceId}）`,'ok');
      setBoard(null);
      restart();
      opens('batch-view',subagent.cohortId);
    });
  }

  async function stopRun(run:SubagentRunRecord) {
    if(!await app.confirm('停止运行中的子任务？',`将中断「${run.roleTitle}」（${run.targetInstanceId}），已创建的工作树和分支会保留以便核查。`))return;
    await handle(async()=>{
      await api.request(subEndpoint(run.subagentId)+'/stop',{method:'POST',body:{reason:'用户在并行工作台手动停止'}});
      app.notify('已停止子任务','ok');
      restart();
    });
  }
  async function deleteRun(run:SubagentRunRecord) {
    const canDelete=!isActiveStatus(run.status)&&(!run.worktreePath||run.worktreeCleaned||Boolean(run.mergedAt));
    if(!canDelete)return;
    if(!await app.confirm('删除子任务历史记录？',`将移除「${run.roleTitle}」（${run.subagentId}）的历史记录，不影响已合并的代码或仍保留的子会话。`))return;
    await handle(async()=>{
      await api.request(subEndpoint(run.subagentId),{method:'DELETE'});
      app.notify('已删除子任务记录','ok');
      restart();
    });
  }
  async function runBatch() {
    if(!planned||!parentId||!parentBoard?.enabled)return;
    const launch=planned.lanes.filter((_lane,index)=>!selected?.subagents.some(child=>child.roleTitle===laneTitle(planned,index)));
    if(!launch.length)return;
    if(parentBoard.maxConcurrent-parentBoard.activeCount<launch.length)throw Error('当前并发档位不足。请等待运行中的分支结束。');
    const targets=launch.map(l=>[l.engine,l.model||'默认模型',l.reasoningEffort===null?'默认强度':l.reasoningEffort||'自动强度'].join(' / ')).join('、');
    if(!await app.confirm('启动真实并行任务？',targets+'。各分支在独立工作树中运行并消耗额度。派发失败时保留已启动的分支。结果需手动审查，不自动启动主会话。'))return;
    try{
      for(const [i,lane] of planned.lanes.entries()){
        if(!launch.includes(lane))continue;
        const {subagent}=await api.request<{subagent:SubagentRunRecord}>(endpoint(parentId)+'/subagents/manual-review',{method:'POST',body:{targetInstanceId:lane.engine,roleTitle:laneTitle(planned,i),prompt:lane.prompt,isolation:'worktree_write',cohortId:planned.id,requestedApprovalPolicy:'manual',...(lane.reasoningEffort!==undefined?{reasoningEffort:lane.reasoningEffort}:{}),...(lane.model?.trim()?{model:lane.model.trim()}:{})}});
        if(subagent?.parentContinuation!=='manual')throw Error('后端没有确认手动继续模式，已停止派发。请检查已创建分支。');
      }
      app.notify('并行分支已派发','ok');
    } finally {setBoard(null);restart();}
  }
  function plan(e:FormEvent<HTMLFormElement>){
    e.preventDefault();
    if(!parentId||!parentBoard?.enabled||!a||!b||!titles.title.trim()||!titles.taskA.trim()||!titles.taskB.trim())return;
    if(!app.harnesses.some(h=>ready(h)&&idOf(h)===a)||!app.harnesses.some(h=>ready(h)&&idOf(h)===b))return;
    try {
      const draft={id:crypto.randomUUID(),parent:parentId,title:titles.title.trim(),lanes:[
        {engine:a,...effortPayload(harnessA,modelA,effortA),...(modelA.trim()?{model:modelA.trim()}:{}),prompt:titles.taskA.trim()},
        {engine:b,...effortPayload(harnessB,modelB,effortB),...(modelB.trim()?{model:modelB.trim()}:{}),prompt:titles.taskB.trim()},
      ]};
      setBatch(draft);setError('');opens('batch-view',draft.id);
    } catch (err) { setError(problem(err)); }
  }
  if(route.page==='work-fork'||route.page==='work-export'){
    const session=app.sessions.find(s=>s.id===route.id)??(!route.id?app.session:null);
    if(!session)return <Page page={route.page} title="会话不可用"><Empty title="找不到该会话"/></Page>;
    return route.page==='work-fork'?<ForkPage key={session.id} app={app} session={session}/>:<ExportPage key={session.id} app={app} session={session}/>;
  }
  if(route.page==='parallel')return <Page page="parallel" title="并行工作台" description="给相互独立的任务各开一份工作树或只读子代理；逐路审查，再合回主会话。" actions={<div className="flex">
    {parentBoard?.enabled&&<Button icon="play" disabled={busy||quotaReached||depthReached} onClick={()=>setShowSingleForm(v=>!v)}>{showSingleForm?'收起单路派发':'单路快速派发'}</Button>}
    <Button icon="plus" primary onClick={()=>app.go('batch-new')}>新建并行任务</Button>
  </div>}>
    <Ribbon title="先分开跑，再集中审查" description="支持单路只读/写入派发与两路工作树批次；启动、停止和合回均由你确认。"/>
    {parentBoard?.enabled&&<Surface title="并行编排配额">
      <Row title="运行配额与边界" detail={`${parentBoard.activeCount} / ${parentBoard.maxConcurrent} 运行中 · 嵌套深度 ${parentBoard.currentDepth}/${parentBoard.maxDepth} · 权限封顶 ${permissionLabel[parent?.permissionMode??'manual']??parent?.permissionMode??'受控审批'}`} action={<Button onClick={restart}>刷新状态</Button>}/>
    </Surface>}
    {showSingleForm&&parentBoard?.enabled&&<Surface title="单路快速派发">
      <form className="detail-form" data-form="single-delegate" onSubmit={e=>void runSingle(e)}>
        <div className="detail-cols">
          <label className="field">目标引擎实例（含实例 ID）
            <AtelierSelect aria-label="目标引擎实例" value={singleEngine} onChange={e=>{setSingleTarget(e.target.value);setSingleModel('');setSingleEffort('');}}>
              {app.harnesses.map(h=><option key={h.id} value={idOf(h)} disabled={!ready(h)}>{label(h)} ({idOf(h)}){ready(h)?'':' · 不可用'}</option>)}
            </AtelierSelect>
          </label>
          <label className="field">隔离模式
            <AtelierSelect aria-label="隔离模式" value={singleIsolation} onChange={e=>setSingleIsolation(e.target.value as SubagentIsolation)}>
              <option value="worktree_write">Worktree 隔离写入（需 Git 仓库）</option>
                <option value="shared_write">共享工作区直接写入（不隔离）</option>
              <option value="read_only">只读调研 / 审查（需引擎支持严格只读）</option>
            </AtelierSelect>
          </label>
        </div>
        <div className="detail-cols">
          <label className="field">子任务角色标题<input name="roleTitle" required maxLength={160} placeholder="例如：代码安全审查 / 后端 API 实现" value={singleRole} onChange={e=>setSingleRole(e.target.value)}/></label>
          <ModelPickerField name="model" label="指定模型（可选）" harness={singleHarness} value={singleModel} onChange={m=>{setSingleModel(m);setSingleEffort('');}} disabled={busy}/>
          <EffortPicker h={singleHarness} model={singleModel} value={singleEffort} change={setSingleEffort} label="思考强度"/>
        </div>
        <label className="field">任务说明<textarea name="prompt" rows={3} required maxLength={40000} placeholder="描述要委派给该子代理的具体目标与输出要求…" value={singlePrompt} onChange={e=>setSinglePrompt(e.target.value)}/></label>
        {error&&<p role="alert">{error}</p>}
        <div className="form-foot">
          <Button onClick={()=>setShowSingleForm(false)}>取消</Button>
          <button type="submit" className="btn primary" disabled={busy||!singleEngine||!singleRole.trim()||!singlePrompt.trim()||quotaReached||depthReached}>派发子任务</button>
        </div>
      </form>
    </Surface>}
    <Surface title="并行批次">
      {!parent&&<div className="desk-clear" role="status">请先选择作为合回目标的主会话。
        <button type="button" className="btn" onClick={()=>app.openDialog('palette')}>选择会话</button></div>}
      {parent&&boardError&&<p role="alert">无法读取并行批次：{boardError}</p>}
      {parent&&!parentBoard&&!boardError&&<p role="status">正在读取并行批次…</p>}
      {parentBoard&&!parentBoard.enabled&&<p>当前会话未启用并行编排服务。</p>}
      {!!parentBoard?.enabled&&!parentBoard.cohorts.length&&!planned&&<p>还没有并行任务。可使用上方「单路快速派发」或「新建并行任务」创建。</p>}
      {batch && batch.parent===parentId&&!parentBoard?.cohorts.some(c=>c.cohortId===batch.id)&&<Row title={batch.title} detail="尚未启动" action={<Button onClick={()=>opens('batch-view',batch.id)}>打开批次</Button>}/>}
      {parentBoard?.cohorts.map(c=>{
        const summaryTitle=batch?.id===c.cohortId?batch.title:c.subagents[0]?.roleTitle?.replace(/ · [AB]$/,'')??c.cohortId;
        const targets=[...new Set(c.subagents.map(s=>s.targetInstanceId))].join(' / ');
        const hasWait=c.subagents.some(s=>s.status==='awaiting_approval');
        const allReadOnly=c.subagents.length>0&&c.subagents.every(s=>s.isolation==='read_only');
        const containsWorktree=c.subagents.some(s=>s.isolation==='worktree_write');
        const delivery=c.runningCount?'':c.wakeupDelivered?' · 主会话已发起续接':c.wakeupQueued?' · 等待主会话空闲':
          c.wakeupSkippedReason==='consumer_agy_policy'?' · AGY 需手动继续':c.wakeupSkippedReason==='dispatch_failed'?' · 唤醒失败，需手动继续':
          c.subagents.some(s=>s.parentContinuation==='manual')?' · 手动审查':' · 主会话续接未确认';
        const stateText=hasWait?'等待审批':c.runningCount?`执行中 (${c.runningCount})`:c.failedCount||c.stoppedCount?`失败 ${c.failedCount} · 停止 ${c.stoppedCount}`:allReadOnly?'只读已完成':!containsWorktree?(c.status==='completed'?'共享写入已完成':'查看状态'):c.subagents.filter(s=>s.isolation==='worktree_write').every(s=>s.mergedAt)?'已合回':c.status==='completed'?'等待审查':'查看状态';
        return <Row key={c.cohortId} title={summaryTitle} detail={`${stateText} · ${c.subagents.length} 路 · 实例 ${targets}${delivery}`} action={<Button onClick={()=>opens('batch-view',c.cohortId)}>打开批次</Button>}/>;
      })}
    </Surface>
  </Page>;
  if(route.page==='batch-new')return <Page page="batch-new" title="新建并行任务" description="预先安排两条隔离任务。本页不会启动任何进程。" returnTo={{label:'返回并行工作台',onClick:()=>app.go('parallel')}}>
    <div className="detail-cols"><Surface title="任务分工"><form className="detail-form" data-form="batch-new" onSubmit={plan}>
      <label className="field">批次名称<input name="title" placeholder="例如：重连修复与验证" required maxLength={150} value={titles.title} onChange={e=>setTitles({...titles,title:e.target.value})}/></label>
      <div className="p7-batch-inputs"><section><label className="field">任务 A<input name="taskA" placeholder="描述分支 A 的实现或排查目标…" required maxLength={4000} value={titles.taskA} onChange={e=>setTitles({...titles,taskA:e.target.value})}/></label>
        <EngineRows caption="引擎 A" engines={app.harnesses} value={a} onChange={next=>{setPickA(next);setModelA('');setEffortA('');}}/>
        <ModelPickerField name="modelA" label="模型 A（可选）" harness={harnessA} value={modelA} onChange={m=>{setModelA(m);setEffortA('');}} disabled={busy}/><EffortPicker h={harnessA} model={modelA} value={effortA} change={setEffortA} label="思考强度 A"/></section>
        <section><label className="field">任务 B<input name="taskB" placeholder="描述分支 B 的实现或验证目标…" required maxLength={4000} value={titles.taskB} onChange={e=>setTitles({...titles,taskB:e.target.value})}/></label>
        <EngineRows caption="引擎 B" engines={app.harnesses} value={b} onChange={next=>{setPickB(next);setModelB('');setEffortB('');}}/>
        <ModelPickerField name="modelB" label="模型 B（可选）" harness={harnessB} value={modelB} onChange={m=>{setModelB(m);setEffortB('');}} disabled={busy}/><EffortPicker h={harnessB} model={modelB} value={effortB} change={setEffortB} label="思考强度 B"/></section></div>
      <div className="form-foot"><button type="submit" className="btn primary" disabled={!parentBoard?.enabled||!a||!b}>准备两条工作树</button></div>
      {error&&<p role="alert">{error}</p>}
      {!parentBoard?.enabled&&<p role="status">{boardError||(!parent?'请先打开主会话。':'并行编排尚未就绪。')}</p>}
    </form></Surface><Surface title="合回目标"><Row title="主会话" detail={parent?.title??app.workspace?.name??'未选择'}/><Row title="隔离方式" detail="分别使用真实独立工作树，未审查不得合回"/><Row title="操作边界" detail="确认启动后才创建工作树并运行引擎"/></Surface></div>
  </Page>;
  if(route.page==='batch-detail'&&branch&&parent&&selected)return <BranchPage key={branch.subagentId} app={app} branch={branch} finished={branch.status==='completed'} back={()=>opens('batch-view',selected.cohortId)} refreshed={restart}/>;
  if(!selected&&!planned)return <Page page="batch-view" title="并行批次" returnTo={{label:'返回并行工作台',onClick:()=>app.go('parallel')}}><Empty title={boardError||(!parentBoard?'正在读取运行状态…':'找不到该批次')}/></Page>;

  const nodes=planned ? planned.lanes.map((lane,i)=>({name:lane.prompt,engine:lane.engine,run:selected?.subagents.find(run=>run.roleTitle===laneTitle(planned,i))})) :
    selected!.subagents.map(run=>({name:run.roleTitle,engine:run.targetInstanceId,run}));
  const count=nodes.filter(l=>l.run?.status==='completed').length;
  const writeNodes=nodes.filter(l=>l.run?.isolation==='worktree_write'||!l.run);
  const allReadOnly=nodes.length>0&&nodes.every(l=>l.run?.isolation==='read_only');
  const allNoMerge=!writeNodes.length&&nodes.length>0;
  const sharedResult=allNoMerge&&!allReadOnly;
  const merged=writeNodes.filter(l=>l.run?.mergedAt).length;
  const complete=Boolean(writeNodes.length)&&merged===writeNodes.length;
  const current=count===nodes.length?(complete||allNoMerge?2:1):0;
  return <Page page="batch-view" title={planned?.title??selected?.subagents[0]?.roleTitle?.replace(/ · [AB]$/,'')??'并行批次'} description={(allNoMerge?'并行批次 · 协调会话：':'并行批次 · 合回目标：')+(parent?.title??'未绑定会话')} returnTo={{label:'返回并行工作台',onClick:()=>app.go('parallel')}}>
    <section className="dispatch-board" data-phase={complete?'merged':current===1?'review':selected?'running':'queued'}>
      <div className="dispatch-top"><div className="fit"><div className="eyebrow">{sharedResult?'SHARED WORKSPACE / 原工作区':'PARALLEL TRACKS'}</div><p>{sharedResult?'共享写入直接修改协调者工作区，无分支需要合回。':allReadOnly?'只读子代理仅产出分析结论，不改动工作区。':'各路分支分别运行，用真实差异逐次审查。'}</p></div><ol className="dispatch-docket" aria-label="当前并行步骤">{['并行运行','逐路审查',allNoMerge?'查看结果':'合回结果'].map((name,i)=><li key={name} aria-current={i===current?'step':undefined}><span>0{i+1}</span>{name}</li>)}</ol></div>
      <div className="branch-lanes">{nodes.map(({name,engine,run},i)=>{
        const stage=run?.mergedAt?3:run?.status==='completed'?2:run?.status==='running'||run?.status==='awaiting_approval'?1:0;
        const childSess=run?app.sessions.find(s=>s.id===run.childSessionId):undefined;
        const needsApproval=Boolean(run&&(run.status==='awaiting_approval'||(childSess?.pendingApprovalCount??0)>0));
        const runningLane=Boolean(run&&isActiveStatus(run.status));
        return <article key={run?.subagentId??i} className={'branch-lane lane-'+(i%2)}><header className="lane-head"><span className="lane-letter">{String.fromCharCode(65+i)}</span><div className="fit"><div className="eyebrow">{run?.isolation==='shared_write'?'SHARED WORKSPACE':run?.isolation==='read_only'?'READ-ONLY':'WORKTREE'} {String(i+1).padStart(2,'0')}</div><h2>{name}</h2></div><span className="eng-icon"><Icon name="terminal"/></span></header>
          <div className="lane-meta"><strong>{label(app.harnesses.find(h=>idOf(h)===engine||h.id===engine))}</strong><code>{engine}</code>{run&&<span className="badge">{isolationLabel(run.isolation)}</span>}{run?.effectiveApprovalPolicy&&<span className="badge">{permissionLabel[run.effectiveApprovalPolicy]??run.effectiveApprovalPolicy}</span>}<code>{run?.isolation==='shared_write'?'原工作区（无独立分支）':run?.isolation==='read_only'?'无工作树':(run?.branchName??'未创建')}</code><span className="badge">{run?.mergedAt?'已合回':run?status[run.status]:'待启动'}</span></div>
          <ol className="lane-steps" aria-label="分支状态">{(run?.isolation==='shared_write'?['待启动','修改原工作区','可审查工作区变更']:run?.isolation==='read_only'?['待启动','正在运行','结果就绪']:['待启动','正在运行','差异就绪','已合回']).map((x,j)=><li key={x} className={j<=stage?'reached':undefined} aria-current={j===stage?'step':undefined}><span/>{x}</li>)}</ol>
          <div className="lane-foot"><span className="meta">{run?.error??(run?.summary?run.summary.slice(0,90):run?.status==='completed'?(run.isolation==='read_only'?'只读结论已就绪':'可查看实际差异'):run?status[run.status]:'待启动')}</span><div className="flex">
            {needsApproval&&run&&<Button icon="shield" primary disabled={busy} onClick={()=>void openChildApproval(app,run.childSessionId)}>前往审批</Button>}
            {runningLane&&run&&<Button icon="stop" disabled={busy} onClick={()=>void stopRun(run)}>停止</Button>}
            {run&&!runningLane&&(!run.worktreePath||run.worktreeCleaned||Boolean(run.mergedAt))&&<Button disabled={busy} onClick={()=>void deleteRun(run)}>删除记录</Button>}
            {run&&<Button onClick={()=>app.openSession(run.childSessionId)}>打开子会话</Button>}
            <Button disabled={!run} onClick={()=>{if(run&&route.id)opens('batch-detail',route.id,run.subagentId);}}>{run?.isolation==='shared_write'?'查看共享写入':run?.isolation==='read_only'?'查看详情':'审查此分支'}</Button>
          </div></div>
        </article>;
      })}</div>
      {!allNoMerge&&<div className="merge-map" aria-hidden="true"><svg viewBox="0 0 800 50" preserveAspectRatio="none"><path className="merge-a" d="M195 0v9q0 18 32 18h149q24 0 24 13v10"/><path className="merge-b" d="M605 0v9q0 18-32 18H424q-24 0-24 13v10"/><circle cx="400" cy="40" r="3.8"/></svg></div>}
      <div className="merge-gate"><div className="merge-gate-mark"><Icon name="git" size={20}/></div><div className="fit"><div className="eyebrow">{sharedResult?'SHARED WORKSPACE / 原工作区':allReadOnly?'READ-ONLY COHORT / 只读汇总':'MERGE GATE / 合回闸口'}</div><h2>{sharedResult?'在原工作区审查改动':allReadOnly?(count===nodes.length?'只读调研已完成':'只读子代理运行中'):complete?'已合回主会话':count===nodes.length?'可以逐路审查':'等待分支完成'}</h2><p>{sharedResult?'请直接检查原工作区变化，不执行分支合并。':allReadOnly?'只读子代理未修改任何代码，可直接打开子会话查看结论。':'后端逐条检查冲突并合回；不存在一次性合并整批操作。'}</p></div><div className="merge-numbers"><strong>{allNoMerge?`${count} / ${nodes.length}`:`${merged} / ${writeNodes.length}`}</strong><span>{allNoMerge?'已完成':`已合回 · ${count} 路就绪`}</span></div>
        {planned&&nodes.some(l=>!l.run)?<Button icon="play" primary onClick={()=>void handle(runBatch)} disabled={busy||!parentBoard?.enabled}>{selected?'启动剩余分支':'启动两路任务'}</Button>:(complete||allNoMerge)&&parent?<Button primary onClick={()=>app.openSession(parent.id)}>{allNoMerge?'返回主会话':'查看合回后的主会话'}</Button>:parent&&nodes.length>0&&nodes.every(l=>l.run?.parentContinuation==='manual'&&['completed','failed','stopped'].includes(l.run.status))?<Button onClick={()=>app.openSession(parent.id)}>返回主会话继续</Button>:null}
      </div>{error&&<p role="alert">{error}</p>}
    </section>
  </Page>;
}
function laneTitle(batch:LocalBatch,index:number):string {
  return batch.title+' · '+String.fromCharCode(65+index);
}

export function BranchPage({app,branch,finished,back,refreshed}:{app:DeskApp;branch:SubagentRunRecord;finished:boolean;back:()=>void;refreshed:()=>void}) {
  const files=branch.diffStat?.changedFiles??[];
  const [path,selectPath]=useState(files[0]??'');
  const [diff,setDiff]=useState<GitFileDiffResult|null>(null);
  const [dry,setDry]=useState<GitDryRunMergeResult|null>(null);
  const [checked,setChecked]=useState(false);
  const [cleanupAfterMerge,setCleanupAfterMerge]=useState(false);
  const [deleteBranchAfterMerge,setDeleteBranchAfterMerge]=useState(false);
  const [busy,setBusy]=useState(false);
  const op=useRef(false);
  const [error,setError]=useState('');
  const [diffError,setDiffError]=useState('');
  const sharedBranch=branch.isolation==='shared_write';
  const readOnlyBranch=branch.isolation==='read_only';
  const childSess=app.sessions.find(s=>s.id===branch.childSessionId);
  const needsApproval=branch.status==='awaiting_approval'||(childSess?.pendingApprovalCount??0)>0;
  const activeBranch=isActiveStatus(branch.status);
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
    const extraNote=(cleanupAfterMerge?'合并后将清理隔离工作树。':'')+(deleteBranchAfterMerge?'合并后将删除临时分支。':'');
    if(!await app.confirm('合并这一条真实分支？',dry.headBranch+' → '+dry.baseBranch+'。会写入目标 Git 分支。'+extraNote+'请确认已查看实际差异。'))return;
    const outcome=await app.api.request<SubagentMergeBackResult>(subEndpoint(branch.subagentId)+'/merge-back',{
      method:'POST',body:{confirmMerge:true,cleanupWorktree:cleanupAfterMerge,deleteBranch:deleteBranchAfterMerge,baseBranch:dry.baseBranch},
    });
    if(!outcome.merged)throw Error(outcome.message||'后端没有合回该分支。');
    app.notify('该分支已合回','ok');refreshed();back();
  };
  const stopBranch=async()=>{
    if(!await app.confirm('停止该子任务？',`将中断「${branch.roleTitle}」（${branch.targetInstanceId}），已创建的工作树会保留。`))return;
    await app.api.request(subEndpoint(branch.subagentId)+'/stop',{method:'POST',body:{reason:'用户在分支审查页手动停止'}});
    app.notify('已停止子任务','ok');refreshed();
  };
  const cleanupWorktree=async()=>{
    if(!await app.confirm('清理已合回的工作树？',`将移除 ${branch.worktreePath}（保留 Git 分支记录，不强制删除未提交内容）。`))return;
    await app.api.request(subEndpoint(branch.subagentId)+'/worktree',{method:'DELETE',body:{force:false,deleteBranch:false}});
    app.notify('已清理子任务 Worktree','ok');refreshed();
  };
  const canDeleteBranch=!activeBranch&&(!branch.worktreePath||branch.worktreeCleaned||Boolean(branch.mergedAt));
  const deleteBranchRecord=async()=>{
    if(!canDeleteBranch)return;
    if(!await app.confirm('删除子任务历史记录？',`将移除「${branch.roleTitle}」（${branch.subagentId}）的历史记录。`))return;
    await app.api.request(subEndpoint(branch.subagentId),{method:'DELETE'});
    app.notify('已删除子任务记录','ok');refreshed();back();
  };
  return <Page page="batch-detail" title={branch.roleTitle} description={sharedBranch?'查看已直接写入协调者工作区的改动，无需合回。':readOnlyBranch?'查看只读子代理结论与运行状态。':'检查真实工作树差异，再回到并行批次。'} returnTo={{label:'返回批次',onClick:back}}>
    <section className="branch-review">
      <div className="branch-provenance"><div className="flex"><span className="eng-icon"><Icon name="terminal"/></span><div><strong>{label(app.harnesses.find(h=>idOf(h)===branch.targetInstanceId))} <code>({branch.targetInstanceId})</code></strong><p>{branch.subagentId} · {isolationLabel(branch.isolation)} · {permissionLabel[branch.effectiveApprovalPolicy]??branch.effectiveApprovalPolicy} · {sharedBranch?'原工作区（无独立分支）':readOnlyBranch?'只读无工作树':(branch.branchName??'尚无工作树分支')}</p></div></div>
        <p>{branch.summary??branch.error??status[branch.status]}</p><span className="mono">{sharedBranch?'SHARED WORKSPACE':readOnlyBranch?'READ-ONLY':branch.diffStat?branch.diffStat.filesChanged+' FILE · '+(branch.diffStat.insertions+branch.diffStat.deletions)+' LINES':'尚无文件统计'}</span></div>
      {!readOnlyBranch&&<div className="change-console"><header><span><Icon name="paper" size={14}/>{files.length?<AtelierSelect aria-label="差异文件" value={path} onChange={e=>selectPath(e.target.value)}>{files.map(file=><option key={file} value={file}>{file}</option>)}</AtelierSelect>:'暂无后端提供的差异文件'}</span>
        {branch.diffStat&&<><span className="chip-add">+{branch.diffStat.insertions}</span><span className="chip-del">−{branch.diffStat.deletions}</span></>}</header>
        {diffError?<p role="alert">{diffError}</p>:diff?.binary?<p>二进制变更不能在这里预览。</p>:diff?.diff?<><Diff diff={diff.diff}/>{diff.truncated&&<p>后端预览已截断。</p>}</>:<p>{path?'没有可显示的当前工作树差异（已提交变更可能不在此预览中）。':'没有差异可预览。'}</p>}
      </div>}
      {sharedBranch
        ?<div className="merge-gate review-gate"><div className="fit"><div className="eyebrow">SHARED WORKSPACE / 原工作区</div><h2>无需分支合回</h2><p>改动已直接写入同一工作区，请检查当前工作区差异。</p><Button onClick={()=>app.openSession(branch.childSessionId)}>打开子会话</Button></div></div>
        :readOnlyBranch
        ?<div className="merge-gate review-gate"><div className="merge-gate-mark"><Icon name="shield" size={19}/></div><div className="fit"><div className="eyebrow">READ-ONLY / 只读调研</div><h2>只读子代理结果</h2><p>该任务在只读隔离模式下执行，未创建工作树或代码改动，无需合回。</p></div></div>
        :<div className="merge-gate review-gate"><div className="merge-gate-mark"><Icon name="shield" size={19}/></div><div className="fit"><div className="eyebrow">REVIEW / 审查决定</div><h2>{branch.mergedAt?'此分支已合回':'只确认这一条分支'}</h2>
          <p>审查不会自行合并；后端合并前还会重新检查冲突和分支状态。</p>
          {!branch.mergedAt&&<>
            <label className="task-item"><input type="checkbox" checked={checked} onChange={e=>setChecked(e.target.checked)}/><span>已核对这一条分支的完整变更</span></label>
            <label className="task-item"><input type="checkbox" checked={cleanupAfterMerge} onChange={e=>setCleanupAfterMerge(e.target.checked)}/><span>合并后自动清理隔离 Worktree</span></label>
            <label className="task-item"><input type="checkbox" checked={deleteBranchAfterMerge} onChange={e=>setDeleteBranchAfterMerge(e.target.checked)}/><span>合并后删除临时分支（{branch.branchName??'子分支'}）</span></label>
          </>}
          {dry&&<p role="status">{dry.supported?(dry.hasConflicts?'存在冲突：'+dry.conflictFiles.join('、'):'后端未发现合并冲突'):(dry.message??'后端不支持预检')}</p>}
        </div>{!branch.mergedAt?<><Button icon="check" disabled={busy||branch.status!=='completed'} onClick={()=>void run(dryRun)}>预检合并冲突</Button>
          <Button icon="git" primary disabled={busy||!checked||!dry?.supported||dry.hasConflicts||!finished} onClick={()=>void run(merge)}>合回这一条分支</Button></>
          :branch.worktreePath&&!branch.worktreeCleaned&&<Button disabled={busy} onClick={()=>void run(cleanupWorktree)}>清理 Worktree</Button>}</div>}
      {error&&<p role="alert">{error}</p>}
      <div className="flex">
        {needsApproval&&<Button icon="shield" primary disabled={busy} onClick={()=>void openChildApproval(app,branch.childSessionId)}>前往审批</Button>}
        {activeBranch&&<Button icon="stop" disabled={busy} onClick={()=>void run(stopBranch)}>停止子任务</Button>}
        {canDeleteBranch&&<Button disabled={busy} onClick={()=>void run(deleteBranchRecord)}>删除记录</Button>}
        <Button onClick={()=>app.openSession(branch.childSessionId)}>打开分支会话</Button>
      </div>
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

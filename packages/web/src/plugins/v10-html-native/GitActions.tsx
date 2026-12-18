import { AtelierSelect } from './AtelierSelect';
import { useEffect, useState, type FormEvent } from 'react';
import type { CheckpointRevertMode, CheckpointRevertResult, GitDryRunMergeResult, GitStatusSummary, GitWorktreeEntry, SessionCheckpointRecord } from '@harnessmate/protocol';
import type { DeskApp } from './desk-types';
import { Icon } from './blue-ui';

export function mergePair(base:GitWorktreeEntry|undefined,head:GitWorktreeEntry) {
  if(!base?.isMain||base.locked||base.isBare||base.prunable||!base.branch||!base.headSha||head.isMain||!head.branch||!head.headSha||
    base.dirtyCount||head.dirtyCount||head.locked||head.prunable||head.isBare||base.branch===head.branch)return;
  return {baseBranch:base.branch,headBranch:head.branch,baseSha:base.headSha,headSha:head.headSha};
}
export function TreeActions({app,path,base,tree,busy,execute,blockers}:{
  app:DeskApp;path:string;base?:GitWorktreeEntry;tree:GitWorktreeEntry;busy:boolean;
  execute:(fn:()=>Promise<void>)=>void;blockers:number;
}){
  const [report,setReport]=useState<GitDryRunMergeResult>();
  const pair=mergePair(base,tree);
  const active=tree.linkedSessionIds.some(id=>app.sessions.find(s=>s.id===id)?.status!=='archived');
  const protectedTree=tree.isMain||tree.locked||tree.isBare||tree.prunable||!!tree.dirtyCount;
  const paused=busy||!app.connected;
  const canMerge=pair&&report?.supported&&report.treeSha&&!report.hasConflicts&&
    report.baseBranch===pair.baseBranch&&report.headBranch===pair.headBranch;
  async function preview(){
    if(!pair)return;
    setReport(undefined);
    setReport(await app.api.request<GitDryRunMergeResult>(path+'/dry-run-merge',{
      method:'POST',body:{baseBranch:pair.baseBranch,headBranch:pair.headBranch}
    }));
  }
  async function merge(){
    if(!canMerge||!pair||!report||!await app.confirm('合并到主工作树',
      pair.headBranch+' ('+pair.headSha.slice(0,8)+') → '+pair.baseBranch+' ('+pair.baseSha.slice(0,8)+')。将写入主工作树，保留来源分支和工作树。'))return;
    setReport(undefined);
    const result=await app.api.request<{commitSha:string|null}>(path+'/merge',{method:'POST',body:{...pair,treeSha:report.treeSha}});
    if(!result.commitSha)throw Error('未确认合并结果，请刷新查看。');
    app.notify(result.commitSha===pair.baseSha?'目标已包含该分支':'合并完成 · '+result.commitSha.slice(0,10),'ok');
  }
  async function remove(){
    if(protectedTree||active||blockers||!await app.confirm('删除工作树',
      '移除目录 '+tree.path+'。保留分支，忽略文件也可能被删除。请先备份需要的文件。'))return;
    const res=await app.api.request<{result:{ok:boolean;message:string}}>(path,{method:'DELETE',body:{worktreePath:tree.path,force:false}});
    if(!res.result.ok)throw Error(res.result.message);
    app.notify('已删除工作树','ok');
  }
  return <div className="tree-actions">
    <div className="flex">
      <button className="btn" disabled={paused||!pair} onClick={()=>execute(preview)}><Icon name="git"/>预检合并</button>
      {canMerge&&<button className="btn primary" disabled={paused} onClick={()=>execute(merge)}>合并到 {pair.baseBranch}</button>}
      <button className="btn caution" disabled={paused||protectedTree||active||!!blockers} onClick={()=>execute(remove)}>删除工作树</button>
    </div>
    {!pair&&<small>合并需要两个已检出分支，且工作树干净、未锁定。</small>}
    {!!blockers&&<small>有 {blockers} 个终端正在使用此目录，请先关闭。</small>}
    {active&&<small>仍有关联会话，归档后才可删除。</small>}
    {report&&<p role="status">{report.hasConflicts?'有冲突 · '+report.conflictFiles.join('、'):
      canMerge?pair.headBranch+' → '+pair.baseBranch+' · 未发现冲突':report.message||'预检未通过'}</p>}
  </div>;
}

interface Changes {fromCheckpointId:string;toTreeSha:string;diff:string; filesChanged:number; insertions:number; deletions:number}
const modes:Record<CheckpointRevertMode,string>={
  files_only:'仅恢复工作区文件',native_and_files:'同时回滚原生会话与文件',fork_new_branch:'恢复文件并重置原生会话绑定',
};
export function CheckpointReview({app,checkpoint,root,locked,back,changed}:{
  app:DeskApp;checkpoint:SessionCheckpointRecord;root:string;locked:boolean;back:()=>void;changed:()=>void;
}){
  const [mode,setMode]=useState<CheckpointRevertMode>('files_only');
  const [preview,setPreview]=useState<Changes>();
  const [native,setNative]=useState(false);
  const [error,setError]=useState('');
  const [busy,setBusy]=useState(false);
  const [result,setResult]=useState<CheckpointRevertResult>();
  const [revision,refresh]=useState(0);
  const url=root+'/checkpoints';
  const target=checkpoint.checkpointId;
  useEffect(()=>{
    const c=new AbortController();
    setPreview(undefined);setError('');setNative(false);setMode('files_only');
    void Promise.all([
      app.api.get<{supportsNativeRollback:boolean;checkpoints:SessionCheckpointRecord[]}>(url,c.signal),
      app.api.get<Changes>(url+'/diff?fromCheckpointId='+encodeURIComponent(target),c.signal),
    ]).then(([info,diff])=>{
      if(c.signal.aborted)return;
      if(!info.checkpoints.some(x=>x.checkpointId===target&&x.sessionId===checkpoint.sessionId)){
        setError('检查点已不可用，请返回列表。');return;
      }
      if(diff.fromCheckpointId!==target||!diff.toTreeSha){setError('未能验证差异来源，请重新检查。');return;}
      setNative(info.supportsNativeRollback);setPreview(diff);
    },e=>{if(!c.signal.aborted)setError(String(e));});
    return()=>c.abort();
  },[url,target,revision,app.api,checkpoint.sessionId]);
  async function revert(undo:boolean){
    const checkpointId=undo?result?.preRevertCheckpointId:target;
    const selected=undo?'files_only':mode;
    if(locked||busy||!checkpointId||!preview||app.session?.id!==checkpoint.sessionId)return;
    if(!await app.confirm(undo?'撤销文件回滚':'确认回滚检查点',
      app.session.title+' · '+modes[selected]+'。将覆盖当前文件，并可能移除新增文件。回滚前保存保护快照。'+
      (undo?'仅恢复文件，无法撤销原生对话历史变更。':'')))return;
    setBusy(true);setError('');
    try{
      const current=await app.api.get<Changes>(url+'/diff?fromCheckpointId='+encodeURIComponent(target));
      if(current.fromCheckpointId!==target||current.toTreeSha!==preview.toTreeSha){
        throw Error('工作区在预览后发生了变化。请重新检查差异再回滚。');
      }
      const response=await app.api.request<{result:CheckpointRevertResult}>(url+'/revert',{
        method:'POST',body:{checkpointId,mode:selected}
      });
      if(response.result.revertedToCheckpointId!==checkpointId)throw Error('返回的检查点不匹配，请刷新核对。');
      setResult(undo?undefined:response.result);changed();refresh(n=>n+1);
      app.notify(undo?'已恢复回滚前的文件':'回滚完成','ok');
      await app.refresh();
    }catch(e){setError(String(e));}finally{setBusy(false);}
  }
  return <section className="panel-card restore-panel">
    <button className="text-btn" onClick={back}><Icon name="back"/>返回审查</button>
    <h3>检查点 · 第 {checkpoint.turnSeq} 轮</h3>
    <small>{new Date(checkpoint.createdAt).toLocaleString()} · {target.slice(-12)}</small>
    {error&&<p role="alert">{error}</p>}
    {preview?<><strong>快照到当前工作区 · {preview.filesChanged} 个文件</strong>
      <span>+{preview.insertions}　−{preview.deletions}</span>
      <pre>{preview.diff||'文件内容一致'}</pre></>:!error&&<p>正在检查差异…</p>}
    {!!checkpoint.skippedLargeFiles.length&&<p>未包含的大文件 · {checkpoint.skippedLargeFiles.join('、')}</p>}
    {result?<div role="status"><p>已还原 {result.filesRestored} 个文件，移除 {result.untrackedRemoved} 个新增文件。</p>
      <button className="btn" disabled={busy||locked||!preview} onClick={()=>void revert(true)}>撤销文件回滚</button></div>:
      <><label className="field">回滚方式<AtelierSelect value={mode} onChange={e=>setMode(e.target.value as CheckpointRevertMode)}>
        {Object.entries(modes).map(([key,label])=><option key={key} value={key} disabled={key==='native_and_files'&&!native}>{label}</option>)}
      </AtelierSelect></label>
      <button className="btn caution" disabled={busy||locked||!preview} onClick={()=>void revert(false)}>回滚到此检查点</button></>}
    <button className="text-btn" disabled={busy} onClick={()=>refresh(n=>n+1)}>重新检查</button>
  </section>;
}

export function GitWorkspaceActions({app,root,git,locked,onChanged}:{
  app:DeskApp;root:string;git:GitStatusSummary;locked:boolean;onChanged:()=>void;
}) {
  const [message,setMessage]=useState('');
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState('');
  const paused=busy||locked;

  async function runAction(title:string,description:string,path:string,body:Record<string,unknown>,successText:string,after?:()=>void) {
    if(paused)return;
    setError('');
    if(!await app.confirm(title,description))return;
    setBusy(true);
    try{
      await app.api.request(root+path,{method:'POST',body});
      after?.();
      app.notify(successText,'ok');
      onChanged();
    }catch(e){
      const msg=e instanceof Error?e.message:String(e);
      setError(msg);
      app.notify(msg,'error');
    }finally{setBusy(false);}
  }

  const submitCommit=(e:FormEvent)=>{
    e.preventDefault();
    const trimmed=message.trim();
    if(!trimmed||paused||!git.changes.length)return;
    void runAction(
      '提交工作树变更',
      `将在分支 ${git.branch??'当前分支'} 暂存并提交 ${git.changes.length} 处改动：\n${trimmed}`,
      '/git/commit',
      {message:trimmed,stageAll:true},
      '已提交变更',
      ()=>setMessage(''),
    );
  };

  if(!git.isGitRepo){
    return <section className="panel-card">
      <div className="cardtop"><h3>Git 操作</h3><Icon name="git" size={14}/></div>
      {error&&<p className="aside-note" role="alert">{error}</p>}
      <button type="button" className="btn" disabled={paused} onClick={()=>void runAction(
        '初始化 Git 仓库',
        '将在当前工作区执行 git init，不会修改已有文件。',
        '/git/init',
        {},
        '已初始化 Git 仓库',
      )}>初始化 Git 仓库</button>
    </section>;
  }

  return <section className="panel-card">
    <div className="cardtop"><h3>Git 操作</h3><Icon name="git" size={14}/></div>
    {error&&<p className="aside-note" role="alert">{error}</p>}
    <div className="flex">
      <button type="button" className="btn" disabled={paused} onClick={()=>void runAction(
        '拉取远端变更',
        `将对当前分支 ${git.branch??''} 执行 git pull。`,
        '/git/pull',
        {},
        '已拉取远端变更',
      )}>拉取 (Pull)</button>
      <button type="button" className="btn" disabled={paused} onClick={()=>void runAction(
        '推送当前分支',
        `将推送当前分支 ${git.branch??''} 到远端仓库。`,
        '/git/push',
        {setUpstream:true},
        '已推送当前分支',
      )}>推送 (Push)</button>
    </div>
    {git.changes.length>0&&<form className="inline-form" data-form="git-commit" onSubmit={submitCommit}>
      <input aria-label="提交说明" placeholder="输入提交说明 (Commit message)" maxLength={4000}
        value={message} onChange={e=>setMessage(e.target.value)} disabled={paused}/>
      <button type="submit" className="btn primary" disabled={paused||!message.trim()}>提交</button>
    </form>}
  </section>;
}

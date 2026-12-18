import { useEffect, useState } from 'react';
import type { FailoverPolicy, FailoverRecommendation } from '@harnessmate/protocol';
import type { DeskApp } from './desk-types';
import { AtelierSelect } from './AtelierSelect';
import { Surface } from './blue-ui';

const url='/api/v1/usage/failover-policy';
const modes:Record<FailoverPolicy['mode'],string>={
  manual_one_click:'手动确认',auto_same_tier:'同计费档自动切换',auto_any:'允许跨计费档自动切换'
};
export function PolicyEditor({app}:{app:DeskApp}){
  const [policy,set]=useState<FailoverPolicy>();
  const [busy,lock]=useState(false);
  const [error,fail]=useState('');
  const [rev,reload]=useState(0);
  useEffect(()=>{
    const c=new AbortController();
    fail('');set(undefined);
    void app.api.invoke<FailoverPolicy>('session.failover.v1','getPolicy',[],{signal:c.signal}).then(value=>{if(!c.signal.aborted)set(value);},
      e=>{if(!c.signal.aborted)fail(String(e));});
    return ()=>c.abort();
  },[app.api,rev]);
  const chain=policy?.priorityChain??[];
  function reorder(i:number,step:number){
    if(!policy)return;
    const next=chain.slice();
    const [item]=next.splice(i,1);
    if(step&&item)next.splice(i+step,0,item);
    set({...policy,priorityChain:next});
  }
  async function save(){
    if(!policy||busy||!app.connected)return;
    lock(true);fail('');
    try{
      if(policy.mode!=='manual_one_click'&&!await app.confirm('启用自动故障转移',modes[policy.mode]+'，可能产生额外费用。'+
        (policy.autoRetryInterruptedPrompt?'中断的请求会自动重试，请留意重复操作。':'')))return;
      const result=await app.api.request<{policy:FailoverPolicy}>(url,{method:'PUT',body:policy});
      set(result.policy);app.notify('故障转移策略已保存','ok');
    }catch(e){fail(String(e));}finally{lock(false);}
  }
  return <Surface title="故障转移策略" icon="nodes">
    {error&&<p role="alert">{error}</p>}
    {!policy?<button className="text-btn" onClick={()=>reload(n=>n+1)}>{error?'重新加载':'加载中…'}</button>:
    <fieldset className="policy" disabled={busy||!app.connected}>
      <label>切换方式<AtelierSelect value={policy.mode} onChange={e=>set({...policy,mode:e.target.value as FailoverPolicy['mode']})}>
        {Object.entries(modes).map(([k,v])=><option key={k} value={k}>{v}</option>)}</AtelierSelect></label>
      <label>每会话自动切换上限<AtelierSelect value={policy.maxAutoSwitchesPerSession} onChange={e=>set({...policy,maxAutoSwitchesPerSession:Number(e.target.value)})}>
        {Array.from({length:11},(_,i)=><option key={i} value={i}>{i} 次</option>)}</AtelierSelect></label>
      <label><input type="checkbox" checked={policy.autoRetryInterruptedPrompt} onChange={e=>set({...policy,autoRetryInterruptedPrompt:e.target.checked})}/>自动重试中断的请求</label>
      <label><input type="checkbox" checked={policy.notifyOnQuotaReset} onChange={e=>set({...policy,notifyOnQuotaReset:e.target.checked})}/>额度重置时通知</label>
      <label>优先顺序<AtelierSelect aria-label="添加候选引擎" value="" onChange={e=>set({...policy,priorityChain:[...chain,e.target.value]})}>
        <option value="" disabled>添加候选引擎</option>
        {app.harnesses.filter(h=>!chain.includes(h.id)).map(h=><option key={h.id} value={h.id}>{h.displayName}</option>)}
      </AtelierSelect></label>
      {chain.map((id,i)=><div key={id+i} className="flex"><span>{i+1}. {app.harnesses.find(h=>h.id===id)?.displayName??id}</span>
        <button className="btn" disabled={!i} onClick={()=>reorder(i,-1)}>上移</button>
        <button className="btn" disabled={i===chain.length-1} onClick={()=>reorder(i,1)}>下移</button>
        <button className="text-btn" onClick={()=>reorder(i,0)}>移除</button></div>)}
      <button className="btn primary" onClick={()=>void save()}>保存故障转移策略</button>
    </fieldset>}
  </Surface>;
}

export function FailoverPanel({app,root,locked}:{app:DeskApp;root:string;locked:boolean}){
  const [info,set]=useState<FailoverRecommendation>();
  const [retry,toggle]=useState(false);
  const [busy,lock]=useState(false);
  const [error,fail]=useState('');
  async function query(){
    lock(true);fail('');set(undefined);
    try{set((await app.api.get<{recommendation:FailoverRecommendation}>(root+'/failover-recommendation')).recommendation);}
    catch(e){fail(String(e));}finally{lock(false);}
  }
  async function switchTo(target:FailoverRecommendation['candidates'][number]){
    if(busy||locked||!target.available||target.inCooldown)return;
    lock(true);fail('');
    try{
      if(!await app.confirm('切换至 '+target.displayName,'计费档位 '+target.billingTier+'。'+
        (retry?'将重新发送上次失败的请求，可能产生费用或重复操作。':'本次只切换引擎。')))return;
      const result=await app.api.request<{retriedTurnId:string|null}>(root+'/failover',{method:'POST',
        body:{targetHarnessId:target.instanceId,retryLastFailedTurn:retry}});
      set(undefined);toggle(false);
      app.notify(result.retriedTurnId?'已切换并重试':'已切换，未重试','ok');await app.refresh();
    }catch(e){fail(String(e));}finally{lock(false);}
  }
  return <section className="panel-card restore-panel">
    <h3>故障转移</h3>
    <div className="flex"><button className="btn" disabled={busy} onClick={()=>void query()}>查看候选引擎</button>
      <button className="text-btn" onClick={()=>app.go('settings')}>策略设置</button></div>
    {error&&<p role="alert">{error}</p>}
    {info&&<><p>已自动切换 {info.autoSwitchCount} / {info.maxAutoSwitchesPerSession} 次 {info.pingPongBlocked&&' · 已阻止往返切换'}</p>
      {info.downgradedToManualReason&&<p>{info.downgradedToManualReason}</p>}
      {!info.candidates.length&&<p>暂无候选引擎</p>}
      <label><input type="checkbox" checked={retry} disabled={busy||locked} onChange={e=>toggle(e.target.checked)}/>同时重试上次失败的请求</label>
      {info.candidates.map(c=><div key={c.instanceId}><button className="btn" disabled={locked||busy||!c.available||c.inCooldown}
        onClick={()=>void switchTo(c)}>{c.displayName} · {c.billingTier}{info.recommendedInstanceId===c.instanceId?' · 推荐':''}</button>
        <p>{c.reason}{c.inCooldown?' 冷却中':''}{c.resetsAt?' · '+new Date(c.resetsAt).toLocaleString():''}</p></div>)}
    </>}
  </section>;
}

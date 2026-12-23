import { useEffect, useRef, useState } from 'react';
import type { HarnessAccountUsage, HarnessInfo, PluginSettingsDescriptorV1 } from '@harnessmate/protocol';
import type { DeskApp } from './desk-types';
import { readV10Preferences, saveV10Preferences } from './tools-preferences';
import { EngineLogo } from './brand-icons';

type Login = { flowId:string; status:string; userCode?:string; verificationUrl?:string };
type Profile = { instanceId:string; displayName:string; driverId:string; enabled:boolean; managedHome?:boolean };
const failure = (e:unknown) => e instanceof Error ? e.message : '操作失败';
const stamp = (time:number) => new Date(time).toLocaleString('zh-CN',{month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit'});
export function maskName(label:string) {
  const at=label.lastIndexOf('@');
  return at>0 ? label[0]+'•••'+label.slice(at) : '••••';
}

function LoginControls({app,h,reload}:{app:DeskApp;h:HarnessInfo;reload:()=>void}) {
  const [flow,setFlow]=useState<Login>();
  const [busy,setBusy]=useState(false);
  const [message,setMessage]=useState('');
  const active=useRef(true);
  const pending=useRef<string|undefined>(undefined);
  const path='/api/v1/plugin-instances/'+encodeURIComponent(h.providerInstanceId!)+'/routes/account';
  const call=async(action:string, flowId?:string)=>{
    const response=await app.api.request<{ok:boolean;value:Login;error?:{message:string}}>(path,{
      method:'POST',body:{action,flowId,harnessId:h.id,runId:h.providerRunId},
    });
    if(!response.ok)throw Error(response.error?.message??'账号操作失败');
    return response.value;
  };
  useEffect(()=>{
    active.current=true;
    return ()=>{
      active.current=false;
      if(pending.current)void call('cancel',pending.current).catch(()=>{});
    };
  },[]);
  async function act(action:string) {
    if(busy)return;
    if(action==='logout'&&!await app.confirm('退出此 Codex 账号？','会退出该目录下共享登录状态的 CLI。已有历史记录保留。'))return;
    setBusy(true);setMessage('');
    try {
      const result=await call(action,pending.current);
      if(!active.current){
        if(action==='start'&&result.status==='pending')await call('cancel',result.flowId);
        return;
      }
      if(action!=='logout'&&result.status==='pending'){
        pending.current=result.flowId;
        if(action==='start')setFlow(result);
        return;
      }
      pending.current=undefined;setFlow(undefined);
      setMessage(action==='logout'?'已退出':result.status==='succeeded'?'登录成功':result.status==='canceled'?'登录已取消':'登录未完成，请重试');
      reload();
      await app.refresh();
    } catch(e) {setMessage(failure(e));}
    finally {setBusy(false);}
  }
  useEffect(()=>{
    if(!flow||busy||message)return;
    const timer=setTimeout(()=>void act('status'),3000);
    return ()=>clearTimeout(timer);
  },[flow,busy,message]);
  return <>
    {flow ? <div className="uc-login">
      <span>在浏览器打开 {flow.verificationUrl}，输入设备码 <b>{flow.userCode}</b>。请勿分享设备码，离开此页将尝试取消登录。</span>
      <button disabled={busy} onClick={()=>void act('cancel')}>取消登录</button>
      {message&&<button disabled={busy} onClick={()=>void act('status')}>重新检查</button>}
    </div> : <>
      <button disabled={busy||!app.connected} onClick={()=>void act('start')}>设备码登录</button>
      <button disabled={busy||!app.connected} onClick={()=>void act('logout')}>退出登录</button>
    </>}
    {message&&<small role="status">{message}</small>}
  </>;
}

function Profiles({app,provider,reload}:{app:DeskApp;provider:string;reload:()=>void}) {
  const url='/api/v1/plugins/'+encodeURIComponent(provider)+'/settings';
  const [profiles,setProfiles]=useState<Profile[]>([]);
  const [name,setName]=useState('');
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState('');
  const read=async()=>{
    const descriptor=await app.api.get<PluginSettingsDescriptorV1>(url);
    if(descriptor.pluginId!=='core.harness.codex')throw Error('驱动已变更，请刷新');
    const entries=(descriptor.config.instances??[]) as Profile[];
    if(!Array.isArray(entries))throw Error('账号配置格式不正确');
    return {descriptor,entries};
  };
  useEffect(()=>{
    void read().then(({entries})=>setProfiles(entries.filter(p=>p.managedHome&&p.driverId==='codex')),e=>setError(failure(e)));
  },[url]);
  async function save(target?:Profile,remove=false) {
    if(busy||(!target&&!name.trim()))return;
    if(!await app.confirm(remove?'移除账号配置？':'应用 Codex 账号配置？','会重新加载该驱动，可能影响进行中的会话。登录目录和历史记录会保留。'))return;
    setBusy(true);setError('');
    try {
      const {descriptor,entries}=await read();
      const item=entries.find(p=>p.instanceId===target?.instanceId);
      if(target&&(!item?.managedHome||item.enabled!==target.enabled))throw Error('配置已变更，请重新打开此页');
      const instances=target ? entries.flatMap(p=>p!==item?[p]:remove?[]:[{...p,enabled:!p.enabled}])
        : [...entries,{instanceId:'codex-'+crypto.randomUUID(),driverId:'codex',displayName:name.trim(),enabled:true,managedHome:true}];
      await app.api.request(url,{method:'PUT',body:{config:{...descriptor.config,instances},schemaVersion:descriptor.schemaVersion,expectedVersion:descriptor.version}});
      setProfiles(instances.filter(p=>p.driverId==='codex'&&p.managedHome));
      setName('');reload();await app.refresh();
    } catch(e){setError(failure(e));} finally {setBusy(false);}
  }
  return <section className="uc-box">
    <div className="uc-row"><strong>独立 Codex 账号</strong>
      <input aria-label="账号别名" maxLength={60} placeholder="输入账号别名" value={name} onChange={e=>setName(e.target.value)}/>
      <button className="uc-primary" disabled={busy||!app.connected||!name.trim()} onClick={()=>void save()}>＋ 添加账号</button>
    </div>
    <small>每个账号使用独立的 CLI 目录。添加后，在下方对应账号中使用设备码登录。</small>
    {profiles.map(p=><div className="uc-row uc-profile" key={p.instanceId}>
      <b>{p.displayName}</b><small>{p.enabled?'已启用':'已停用'} · {p.instanceId.slice(-8)}</small>
      <button disabled={busy||!app.connected} onClick={()=>void save(p)}>{p.enabled?'停用':'启用'}</button>
      <button disabled={busy||!app.connected} onClick={()=>void save(p,true)}>移除</button>
    </div>)}
    {error&&<p role="alert">{error}</p>}
  </section>;
}

export function UsageAccounts({app,accounts,manage,reload}:{app:DeskApp;accounts:HarnessAccountUsage[];manage:boolean;reload:()=>void}) {
  const [masked,setMasked]=useState(true);
  const [remaining,setRemaining]=useState(true);
  const [table,setTable]=useState(false);
  const [preferred,setPreferred]=useState(()=>readV10Preferences().defaultEngine);
  const [query,setQuery]=useState('');
  const primary=app.harnesses.find(h=>h.providerPluginId==='core.harness.codex'&&['harness-codex','core.harness.codex'].includes(h.providerInstanceId??''));
  const [history,setHistory]=useState<Map<string,HarnessAccountUsage[]>>(new Map());
  useEffect(()=>{
    setHistory(previous=>{
      const next=new Map<string,HarnessAccountUsage[]>();
      for(const a of accounts){
        const id=a.instanceId??a.harnessId;
        const samples=(previous.get(id)??[]).filter(old=>old.accountLabel===a.accountLabel&&old.planType===a.planType);
        if(a.fetchedAt&&a.rateLimits.length&&samples.at(-1)?.fetchedAt!==a.fetchedAt)samples.push(a);
        next.set(id,samples.slice(-60));
      }
      return next;
    });
  },[accounts]);
  const byId=new Map(accounts.map(a=>[a.instanceId??a.harnessId,a]));
  const ids=[...new Set([...app.harnesses.map(h=>h.id),...byId.keys()])];
  return <>
    {manage&&primary?.providerInstanceId&&<Profiles app={app} provider={primary.providerInstanceId} reload={reload}/>}
    <div className="uc-row">
      <strong>{manage?'引擎与账号':'额度监控'} · {ids.length}</strong>
      {manage&&<input placeholder="查找引擎或实例" value={query} onChange={e=>setQuery(e.target.value)}/>}
      <span className="uc-push"/>
      <button aria-pressed={masked} onClick={()=>setMasked(!masked)}>{masked?'显示账号':'隐藏账号'}</button>
      <button onClick={()=>setTable(!table)}>{table?'卡片视图':'列表视图'}</button>
      <button onClick={()=>setRemaining(!remaining)}>{remaining?'切换为已用':'切换为剩余'}</button>
      {manage&&app.openManagement&&<button onClick={()=>void app.openManagement?.('engines')}>管理引擎</button>}
    </div>
    <div className={'uc-cards'+(table?' uc-list':'')}>
      {ids.map(id=>{
        const a=byId.get(id),h=app.harnesses.find(item=>item.id===id);
        const kind=h?.kind??a?.harnessKind;
        const name=h?.displayName??a?.displayName??id;
        if(manage&&![name,kind,id].join(' ').toLowerCase().includes(query.toLowerCase()))return null;
        const ready=h?.health==='ready';
        const windows=a?.rateLimits.filter(w=>Number.isFinite(w.usedPercent))??[];
        return <section key={id} className="uc-box uc-account">
          <div><div className="uc-row"><EngineLogo kind={kind} id={id} size={20}/><strong>{name}</strong>{id===preferred&&<em>首选</em>}</div>
          <small>{a?.accountLabel?(masked?maskName(a.accountLabel):a.accountLabel):a?.loggedIn?'已登录':a?.error?'状态未知':ready?'引擎就绪':h?.health==='unauthenticated'?'待登录':'登录状态未知'} {a?.planType} · {h?.models.length??0} 个模型</small>
          {manage&&<small>{id}</small>}</div>
          <div className="uc-windows">{windows.map((w,i)=>{
            const used=Math.max(0,Math.min(100,w.usedPercent));
            const percent=remaining?100-used:used;
            const samples=(history.get(id)??[]).flatMap(sample=>{
              const reading=sample.rateLimits.find(limit=>limit.label===w.label&&limit.resetsAt===w.resetsAt);
              return reading&&sample.fetchedAt&&sample.accountLabel===a?.accountLabel
                ? [{t:sample.fetchedAt,y:remaining?100-reading.usedPercent:reading.usedPercent}] : [];
            });
            return <div key={i} className={used>=90?'uc-warn':''}>
              <div className="uc-row">{w.label}<b className="uc-push">{remaining?'剩余':'已用'} {+percent.toFixed(1)}%</b></div>
              <div className="uc-track"><i style={{width:percent+'%'}}/></div>
              {samples.length>1&&<svg className="uc-spark" viewBox="0 0 200 32" preserveAspectRatio="none" role="img" aria-label="本页刷新趋势">
                <title>{stamp(samples[0]!.t)} 至 {stamp(samples.at(-1)!.t)} · {samples.length} 次采样</title>
                <polyline fill="none" stroke="currentColor" strokeWidth="2" vectorEffect="non-scaling-stroke"
                  points={samples.map(p=>[(p.t-samples[0]!.t)*200/Math.max(1,samples.at(-1)!.t-samples[0]!.t),31-0.3*p.y].join(',')).join(' ')}/>
              </svg>}
              <small>{w.resetsAt?stamp(w.resetsAt)+' 重置':'重置时间未知'}</small>
            </div>;
          })}
          {!windows.length&&<small>{kind==='agy'?'消耗取自本机生成记录，额度请在官方客户端查看':a?.error?(/not found|未安装/i.test(a.error)?'未检测到 CLI':/超时|timed? ?out/i.test(a.error)?'查询超时，可稍后刷新':'暂时无法读取额度'):'引擎未提供额度'}</small>}
          {a?.resetCreditsAvailable!=null&&<small>可用重置次数 {a.resetCreditsAvailable}</small>}
          {a?.fetchedAt&&windows.length>0&&<small>{stamp(a.fetchedAt)} 更新{a.cached?' · 缓存':''}</small>}</div>
          {manage&&h&&<div className="uc-row">
            <button disabled={!ready&&id!==preferred} onClick={()=>{
              const value=id===preferred?null:id;
              if(saveV10Preferences({...readV10Preferences(),defaultEngine:value}))setPreferred(value);
              else app.notify('无法保存首选账号','error');
            }}>{id===preferred?'取消首选':'设为首选'}</button>
            <button disabled={!ready} onClick={()=>app.openDialog('new',{harnessId:id})}>新会话</button>
            <button onClick={()=>app.go('engine-detail',id)}>引擎设置</button>
            {h.providerPluginId==='core.harness.codex'&&h.providerInstanceId&&h.providerRunId&&
              <LoginControls key={h.providerRunId} app={app} h={h} reload={reload}/>}
          </div>}
        </section>;
      })}
    </div>
    {manage&&<small>首选只影响新会话的默认选择。其他引擎请通过对应 CLI 登录。停用账号不会删除历史用量。</small>}
  </>;
}

import {useState} from 'react';
import type {BuilderV2Result} from '@harnessmate/protocol';
import type {DeskApp} from './desk-types';
import {AtelierSelect} from './AtelierSelect';
import {CodePanel} from './Answer';

export function reviewedPackage(result:Partial<BuilderV2Result>){
  if(!result.verified||result.steps?.some(step=>step.status==='failed')||result.audit?.passed===false||!result.digest||!/^[a-f0-9]{64}$/.test(result.digest))return;
  const source=result.files?.['harnessmate-plugin.json'];
  if(!source)return;
  try{
    const manifest=JSON.parse(source);
    if(typeof manifest?.id!=='string'||!manifest.id||typeof manifest.name!=='string')return;
    const permissions=Array.isArray(manifest.permissions)?manifest.permissions.map(String):[];
    return {id:String(manifest.id),name:String(manifest.name),permissions,
      request:{expectedDigest:result.digest,installMode:'local_install',
        ...(result.draftId?{draftId:result.draftId}:{files:result.files})}};
  }catch{return;}
}

export function DraftReview({app,result,completed,instance,verifyOwner}:{
  app:DeskApp;result:Partial<BuilderV2Result>;completed:boolean;instance:string;verifyOwner:()=>Promise<boolean>
}){
  const [file,choose]=useState('harnessmate-plugin.json');
  const [installed,mark]=useState('');
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState('');
  const files=result.files??{},names=Object.keys(files);
  const selected=names.includes(file)?file:names[0];
  const pack=completed?reviewedPackage(result):undefined;
  const existing=pack&&app.plugins.some(p=>p.id===pack.id);
  async function install(){
    if(!pack||busy||existing||installed||!app.connected)return;
    setBusy(true);setError('');
    try{
      if(!await app.confirm('信任并安装此插件？',pack.name+' · '+pack.id+'\n声明权限：'+(pack.permissions.join('、')||'无')+
        '\n将安装经过审阅的本地代码，插件可能立即运行。不会自动授予工作区权限或替换现有绑定。'))return;
      if(!await verifyOwner())throw Error('开发工具绑定已变化，请重新载入任务。');
      const data=await app.api.request<{installedId:string}>('/api/v1/plugin-instances/'+encodeURIComponent(instance)+'/routes/install',{
        method:'POST',body:{...pack.request,trustCode:true}
      });
      if(data.installedId!==pack.id)throw Error('安装回执与草稿不一致，请检查插件中心。');
      mark(data.installedId);await app.refresh();app.notify('已安装，请核对实例与绑定','ok');
    }catch(e){setError(String(e));}finally{setBusy(false);}
  }
  return <div className="draft-review">
    {result.steps?.map(s=><details key={s.step}><summary>{s.label} · {s.status==='passed'?'通过':s.status==='failed'?'失败':'已跳过'} · {s.durationMs} ms</summary>
      <p>{s.details}</p>{s.errors?.map((text,i)=><p key={i}>{text}</p>)}</details>)}
    {result.audit&&[...(result.audit.blockingIssues??[]),...(result.audit.warnings??[])].map((item,i)=><p role="alert" key={i}>{item.message}</p>)}
    {selected&&<><label className="field">审阅文件 · {names.length}<AtelierSelect value={selected} onChange={e=>choose(e.target.value)}>
      {names.map(n=><option key={n} value={n}>{n}</option>)}</AtelierSelect></label>
      <CodePanel key={selected} value={files[selected]??''} language={selected.split('.').at(-1)??'代码'}/></>}
    {error&&<p role="alert">{error}</p>}
    {pack&&<><p>{pack.name} · {pack.permissions.join('、')||'未声明权限'}</p>
      {installed||existing?<div className="plugin-shortcuts">
        <button className="btn" onClick={()=>app.go('plugin-detail',app.plugins.find(p=>p.id===pack.id)?.instanceId??pack.id)}>查看已安装实例</button>
        {app.openManagement&&<button className="btn primary" onClick={()=>void app.openManagement?.('instances')}>配置绑定</button>}
      </div>:<button className="btn primary" disabled={!app.connected||busy} onClick={()=>void install()}>审阅并安装</button>}</>}
  </div>;
}

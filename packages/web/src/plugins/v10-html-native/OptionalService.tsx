import { useState } from 'react';
import type { DeskApp } from './desk-types';
import { Icon } from './blue-ui';

// Only offer a direct link if the registered provider is unambiguous.
// Navigation never changes a binding, toggles a plugin or grants permission.
export function disabledProvider(app:DeskApp, service:string) {
  const matches=app.plugins?.filter(p=>p.provides?.includes(service))??[];
  return matches.length===1 && matches[0]?.enabled===false ? matches[0] : undefined;
}

export function ServiceNotice({app,service,label}:{app:DeskApp;service:string;label:string}) {
  const provider=disabledProvider(app,service);
  const [enabling,setEnabling]=useState(false);
  const enableNow=async()=>{
    if(!provider||enabling||!app.connected)return;
    const targetId=provider.instanceId??provider.id;
    const ok=await app.confirm('启用插件',`启用「${provider.name}」以恢复${label}功能？不会自动授予额外工作区权限。`);
    if(!ok)return;
    setEnabling(true);
    try{
      await app.api.request('/api/v1/plugins/'+encodeURIComponent(targetId),{method:'PATCH',body:{enabled:true}});
      await app.refresh();
      app.notify(`已启用 ${provider.name}`,'ok');
    }catch(err){
      app.notify(err instanceof Error?err.message:'启用插件失败','error');
    }finally{
      setEnabling(false);
    }
  };
  return <div className="desk-clear" role="status">
    <Icon name="plugin"/>
    <span>{label}{provider?'插件已停用':'服务暂不可用'}</span>
    <div className="flex" style={{gap:6,marginLeft:'auto'}}>
      {provider&&<button type="button" className="btn primary" disabled={enabling||!app.connected} onClick={()=>void enableNow()}>
        {enabling?'正在启用…':'启用插件'}
      </button>}
      <button type="button" className="btn" onClick={()=>provider?
        app.go('plugin-detail',provider.instanceId??provider.id):app.go('connect',undefined,'plugins')}>
        查看插件
      </button>
    </div>
  </div>;
}

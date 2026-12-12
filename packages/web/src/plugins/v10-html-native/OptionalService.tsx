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
  return <div className="desk-clear" role="status">
    <Icon name="plugin"/>
    <span>{label}{provider?'插件已停用':'服务暂不可用'}</span>
    <button type="button" className="btn" onClick={()=>provider?
      app.go('plugin-detail',provider.instanceId??provider.id):app.go('connect',undefined,'plugins')}>
      查看插件
    </button>
  </div>;
}

import { createRoot } from 'react-dom/client';
import type { TrustedModulePageBridge } from '../../slots/TrustedPluginModuleHost';
import { createDeskApi } from './desk-api';
import { NativeDesk } from './NativeDesk';

/** Every UI node for the V10 application is inside this independent host. */
export function mount({container,bridge}:{container:HTMLElement;bridge?:TrustedModulePageBridge}):()=>void {
  container.dataset.harnessmateRenderer='blue-v10-html-native';
  const shadow=container.shadowRoot??container.attachShadow({mode:'open'});
  const frame=document.createElement('div');
  frame.style.width='100%';frame.style.height='100%';frame.style.minHeight='0';frame.style.minWidth='0';
  shadow.append(frame);
  const root=createRoot(frame);
  root.render(<NativeDesk bridge={bridge} api={createDeskApi(bridge)}/>);
  const style=document.createElement('link');
  const controller=new AbortController();
  let dispose:undefined|(()=>void);
  if(bridge?.instanceId){
    style.rel='stylesheet';
    const base=window.harnessMateBridge?.daemonUrl||location.origin;
    const asset=(name:string)=>base+'/api/v1/plugins/'+encodeURIComponent(bridge.instanceId)+'/ui/'+name+'?v='+encodeURIComponent(bridge.runId);
    style.href=asset('custom.css');
    shadow.append(style);
    const url=asset('custom.mjs');
    void import(/* @vite-ignore */ url).then(async module=>{
      if(controller.signal.aborted)return;
      const release=await module.mount?.({bridge,shadow,signal:controller.signal});
      if(typeof release==='function'){
        if(controller.signal.aborted)release();else dispose=release;
      }
    }).catch(error=>{
      if(!controller.signal.aborted)void bridge.toast('自定义脚本加载失败',String(error),'error').catch(()=>{});
    });
  }
  return()=>{
    controller.abort();
    try{dispose?.();}catch(error){console.warn('自定义脚本清理失败',error);}
    root.unmount();style.remove();frame.remove();delete container.dataset.harnessmateRenderer;
  };
}

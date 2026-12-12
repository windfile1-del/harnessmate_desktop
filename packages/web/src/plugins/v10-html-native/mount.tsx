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
  return()=>{root.unmount();frame.remove();delete container.dataset.harnessmateRenderer;};
}

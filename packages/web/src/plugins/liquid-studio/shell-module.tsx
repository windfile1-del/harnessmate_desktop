import { createRoot } from 'react-dom/client';
import type { TrustedModulePageBridge } from '../../slots/TrustedPluginModuleHost';
import { ShellDefaultApp } from '../shell-default/ShellDefaultApp';
import liquidStudioCss from './liquid-studio.css?inline';
import { injectPluginStyle } from './style-injector';

export function mount({
  container,
  bridge,
}: {
  container: HTMLElement;
  bridge: TrustedModulePageBridge;
}): () => void {
  const disposeStyle = injectPluginStyle('hm-liquid-studio-shell', liquidStudioCss);
  const root = createRoot(container);
  root.render(<ShellDefaultApp bridge={bridge} />);
  return () => {
    root.unmount();
    disposeStyle();
  };
}

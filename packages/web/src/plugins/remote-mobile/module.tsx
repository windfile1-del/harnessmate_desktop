import { createRoot } from 'react-dom/client';
import type { TrustedModulePageBridge } from '../../slots/TrustedPluginModuleHost';
import { RemoteMobilePage } from './RemoteMobilePage';

export function mount({
  container,
  bridge,
}: {
  container: HTMLElement;
  bridge: TrustedModulePageBridge;
}) {
  const root = createRoot(container);
  root.render(<RemoteMobilePage bridge={bridge} />);
  return () => {
    root.unmount();
  };
}

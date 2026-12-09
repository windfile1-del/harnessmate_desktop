import { createRoot } from 'react-dom/client';
import { RequestViewSurface } from './main';
import { setRequestViewBridge } from './store';

export function mount({ container, bridge }: { container: HTMLElement; bridge: any }): () => void {
  const ownsQueue = bridge.slotId !== 'requests-rules';
  if (ownsQueue) setRequestViewBridge(bridge);
  const root = createRoot(container);
  root.render(<RequestViewSurface bridge={bridge} />);
  return () => {
    root.unmount();
    if (ownsQueue) setRequestViewBridge(undefined);
  };
}

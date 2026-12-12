import { createRoot } from 'react-dom/client';
import { RequestViewSurface } from './main';
import { getActiveRequestBridge } from './store';
createRoot(document.getElementById('root')!).render(<RequestViewSurface bridge={getActiveRequestBridge()} />);

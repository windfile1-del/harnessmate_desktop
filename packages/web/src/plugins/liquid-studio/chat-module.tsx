import { useEffect } from 'react';
import { createRoot } from 'react-dom/client';
import { SlotRegistryProvider, SlotSessionProvider } from '../../slots/hooks';
import { ChatSlotSync } from '../chat-default/ChatSlotSync';
import { ChatStage } from '../chat-default/ChatStage';
import { startChatView, useAppStore } from '../chat-default/store';
import { clearChatBridge, setChatBridge, type PageBridge } from '../chat-default/transport';
import liquidStudioCss from './liquid-studio.css?inline';
import { injectPluginStyle } from './style-injector';

function LiquidChatModulePage({ bridge }: { bridge: PageBridge }) {
  const session = useAppStore(
    (state) => state.sessions.find((item) => item.id === state.selectedSessionId) ?? null,
  );
  useEffect(() => {
    setChatBridge(bridge);
    return startChatView(bridge);
  }, [bridge]);
  return (
    <SlotRegistryProvider>
      <SlotSessionProvider session={session}>
        <ChatSlotSync navigate={bridge.navigate} />
        <ChatStage />
      </SlotSessionProvider>
    </SlotRegistryProvider>
  );
}

export function mount({
  container,
  bridge,
}: {
  container: HTMLElement;
  bridge: PageBridge;
}): () => void {
  const disposeStyle = injectPluginStyle('hm-liquid-studio-chat', liquidStudioCss);
  setChatBridge(bridge);
  const root = createRoot(container);
  root.render(<LiquidChatModulePage bridge={bridge} />);
  return () => {
    root.unmount();
    clearChatBridge(bridge);
    disposeStyle();
  };
}

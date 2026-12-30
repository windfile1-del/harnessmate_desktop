import { contextBridge, ipcRenderer, webUtils } from 'electron';
import type {
  DesktopMenuContributionDto,
  DesktopViewFrame,
  DesktopViewStatus,
  PluginBrowserFrame,
  PluginBrowserStatus,
} from '@harnessmate/plugin-api';

const daemonPortArg = process.argv.find(arg => arg.startsWith('--harnessmate-daemon-port='))
  ?.slice('--harnessmate-daemon-port='.length);
function usablePort(raw: string | undefined): string | undefined {
  if (!raw || !/^\d{1,5}$/.test(raw)) return undefined;
  const port = Number(raw);
  return port >= 1 && port <= 65535 ? String(port) : undefined;
}
const daemonPort = usablePort(daemonPortArg) ?? usablePort(process.env.HARNESSMATE_PORT) ?? '4789';

// The application may mount editors inside an open shadow root or a nested
// plug-in slot. The document-level event.target is often the shell host.
// Send no content, selection, or key data and leave native click/IME handling alone.
if (process.platform === 'win32' && process.isMainFrame) {
  const editableTarget = (event: Event) => {
    if (!event.isTrusted) return;
    const editable = event.composedPath().some((node) =>
      node instanceof HTMLElement && (node.isContentEditable ||
        node.matches('input:enabled, textarea:enabled')));
    if (editable) ipcRenderer.send('desktop:focusEditable');
  };
  window.addEventListener('pointerdown', (event) => {
    if (event.isPrimary && event.button === 0) editableTarget(event);
  }, { capture: true, passive: true });
  // Keyboard navigation and native labels can focus a text field without
  // the initial pointer event having targeted the input itself.
  window.addEventListener('focusin', editableTarget, { capture: true, passive: true });
}

contextBridge.exposeInMainWorld('harnessMateBridge', {
  buildId: process.env.HARNESSMATE_SOURCE_RUN === '1' ? process.env.HARNESSMATE_BUILD_ID : undefined,
  daemonUrl: `http://127.0.0.1:${daemonPort}`,
  pickDirectory: (): Promise<string | null> => ipcRenderer.invoke('dialog:pickDirectory'),
  customizePlugin: (action: string, id = '', extra?: Record<string, unknown>) =>
    ipcRenderer.invoke('desktop:customizePlugin', action, id, extra),
  onPluginInboxChanged: (
    listener: (payload: { readyCount: number; scannedAt: number; inboxDir?: string }) => void,
  ) => {
    const dispatch = (
      _event: Electron.IpcRendererEvent,
      payload: { readyCount?: unknown; scannedAt?: unknown; inboxDir?: unknown },
    ) => {
      listener({
        readyCount: typeof payload?.readyCount === 'number' ? payload.readyCount : 0,
        scannedAt: typeof payload?.scannedAt === 'number' ? payload.scannedAt : Date.now(),
        ...(typeof payload?.inboxDir === 'string' ? { inboxDir: payload.inboxDir } : {}),
      });
    };
    ipcRenderer.on('desktop:pluginInboxChanged', dispatch);
    return () => {
      ipcRenderer.off('desktop:pluginInboxChanged', dispatch);
    };
  },
  pickFiles: (): Promise<string[]> => ipcRenderer.invoke('dialog:pickFiles'),
  getPathForFile: (file: File): string | null => {
    try {
      const resolved = webUtils.getPathForFile(file);
      return resolved && resolved.trim() ? resolved : null;
    } catch {
      return null;
    }
  },
  pluginLocalFolder: (owner: string, method: string, data?: Record<string, unknown>): Promise<unknown> =>
    ipcRenderer.invoke('plugin-local-folder:call', owner, method, data),
  openExternal: (url: string): Promise<void> => ipcRenderer.invoke('shell:openExternal', url),
  revealInFolder: (targetPath: string): Promise<{ ok: boolean; error?: string }> =>
    ipcRenderer.invoke('shell:showItemInFolder', targetPath),
  openLocalPath: (targetPath: string): Promise<{ ok: boolean; error?: string }> =>
    ipcRenderer.invoke('shell:openPath', targetPath),
  notify: (
    title: string,
    body: string,
    options?: { silent?: boolean; sessionId?: string; approvalId?: string },
  ): void => {
    ipcRenderer.send('desktop:notify', {
      title,
      body,
      silent: options?.silent ?? true,
      ...(options?.sessionId ? { sessionId: options.sessionId } : {}),
      ...(options?.approvalId ? { approvalId: options.approvalId } : {}),
    });
  },
  onNotificationClick: (
    listener: (payload: { sessionId: string; approvalId?: string }) => void,
  ) => {
    const dispatch = (
      _event: Electron.IpcRendererEvent,
      payload: { sessionId?: unknown; approvalId?: unknown },
    ) => {
      if (typeof payload?.sessionId === 'string' && payload.sessionId.length > 0) {
        listener({
          sessionId: payload.sessionId,
          ...(typeof payload.approvalId === 'string' && payload.approvalId.length > 0 ? { approvalId: payload.approvalId } : {}),
        });
      }
    };
    ipcRenderer.on('desktop:notificationClick', dispatch);
    return () => {
      ipcRenderer.off('desktop:notificationClick', dispatch);
    };
  },
  restartApp: (options?: { safeMode?: boolean }): Promise<{ ok?: boolean; reason?: string }> =>
    ipcRenderer.invoke('desktop:restartApp', options ?? {}),
  menu: {
    syncContributions: (items: DesktopMenuContributionDto[]): void => {
      ipcRenderer.send('desktop:setMenuContributions', items);
    },
    onInvoke: (
      listener: (payload: { key: string; ownerInstanceId: string; ownerRunId: string }) => void,
    ) => {
      const dispatch = (
        _event: Electron.IpcRendererEvent,
        payload: { key: string; ownerInstanceId: string; ownerRunId: string },
      ) => {
        listener(payload);
      };
      ipcRenderer.on('desktop:menuInvoke', dispatch);
      return () => {
        ipcRenderer.off('desktop:menuInvoke', dispatch);
      };
    },
  },
  desktopView: {
    call: (viewId: string, method: string, data?: unknown): Promise<unknown> =>
      ipcRenderer.invoke('desktop-view:call', viewId, method, data),
    subscribe: (viewId: string, listener: (payload: { frame: DesktopViewFrame } | { status: DesktopViewStatus }) => void) => {
      const dispatch = (_event: Electron.IpcRendererEvent, payload: { viewId: string } & ({ frame: DesktopViewFrame } | { status: DesktopViewStatus })) => {
        if (payload.viewId === viewId) listener('frame' in payload ? { frame: payload.frame } : { status: payload.status });
      };
      ipcRenderer.on('desktop-view:event', dispatch);
      return () => { ipcRenderer.off('desktop-view:event', dispatch); };
    },
  },
  pluginBrowser: {
    call: (viewId: string, method: string, data?: unknown): Promise<void> =>
      ipcRenderer.invoke('plugin-browser:call', viewId, method, data),
    subscribe: (viewId: string, listener: (payload: { frame: PluginBrowserFrame } | { status: PluginBrowserStatus }) => void) => {
      const dispatch = (_event: Electron.IpcRendererEvent, payload: { viewId: string } & ({ frame: PluginBrowserFrame } | { status: PluginBrowserStatus })) => {
        if (payload.viewId === viewId) listener('frame' in payload ? { frame: payload.frame } : { status: payload.status });
      };
      ipcRenderer.on('plugin-browser:event', dispatch);
      return () => { ipcRenderer.off('plugin-browser:event', dispatch); };
    },
  },
});

import fs from 'node:fs';
import path from 'node:path';
import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  Menu,
  nativeImage,
  Notification,
  shell,
  Tray,
  type IpcMainEvent,
  type IpcMainInvokeEvent,
  type WebContents,
} from 'electron';
import { startManagedDaemon, type ManagedDaemonProcess } from './daemon-process';
import { registerPluginBrowser } from './plugin-browser';
import { restoreInputFocus } from './input-focus';
import { registerPluginLocalFolder } from './plugin-local-folder';
import { registerPluginCustomization, listenForPluginConfirmations } from './plugin-customization';

const DEV_WEB_URL = process.env.HARNESSMATE_DEV_URL || 'http://127.0.0.1:5173';
const IS_DEV = !app.isPackaged && process.env.HARNESSMATE_DEV === '1';
const SOURCE_RUN = !app.isPackaged && process.env.HARNESSMATE_SOURCE_RUN === '1';
const SAFE_MODE = process.argv.includes('--safe-mode');

if (SOURCE_RUN && process.env.HARNESSMATE_SOURCE_PROFILE) {
  app.setPath('userData', process.env.HARNESSMATE_SOURCE_PROFILE);
  app.setPath('sessionData', process.env.HARNESSMATE_SOURCE_PROFILE);
}

// Enforce single instance so re-launching the .exe brings the existing tray/window to focus
if (process.platform === 'win32') {
  app.setAppUserModelId('dev.wind.harnessmate.desktop');
}
// Allow our own synthesized notification audio to play without waiting for a user gesture
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
  process.exit(0);
}

let mainWindow: BrowserWindow | null = null;
let tray: Tray | null = null;
let daemonProcess: ManagedDaemonProcess | null = null;
let daemonAlive = false;
let daemonRecovery: Promise<void> | null = null;
let daemonRestartTimestamps: number[] = [];
let appUrl: string | null = null;
let liveDaemonPort: number | null = null;
let closePluginBrowsers: (owner: WebContents) => void = () => {};
let isQuitting = false;
let quitAfterDaemonStops = false;
let daemonShutdown: Promise<void> | undefined;

const AUTO_RESTART_WINDOW_MS = 60_000;
const AUTO_RESTART_LIMIT = 3;
const AUTO_RESTART_DELAYS_MS = [500, 1500, 3000] as const;
let contributedTrayItems: Array<{
  key: string;
  id: string;
  kind: 'menu' | 'tray';
  label: string;
  accelerator?: string;
  enabled: boolean;
  order: number;
  ownerInstanceId: string;
  ownerRunId: string;
}> = [];

function isAppPage(value: string): boolean {
  if (appUrl === null) return false;
  try {
    const current = new URL(value);
    const start = new URL(appUrl);
    return current.origin === start.origin && current.pathname === start.pathname;
  } catch { return false; }
}

function trustedOwner(event: IpcMainEvent | IpcMainInvokeEvent): boolean {
  return event.sender === mainWindow?.webContents && event.senderFrame === event.sender.mainFrame &&
    isAppPage(event.senderFrame?.url ?? '');
}

registerPluginLocalFolder(trustedOwner);
registerPluginCustomization(trustedOwner, () => ({ child: daemonProcess?.child, win: mainWindow }));

function resolveDaemonEntry(): string {
  if (app.isPackaged) {
    return path.join(process.resourcesPath, 'daemon', 'daemon.cjs');
  }
  return path.resolve(__dirname, '../../daemon/dist/index.js');
}

function resolveWebDistDir(): string {
  if (app.isPackaged) {
    return path.join(process.resourcesPath, 'web-dist');
  }
  return path.resolve(__dirname, '../../web/dist');
}

function resolveBundledPluginsDir(): string {
  if (app.isPackaged) {
    return path.join(process.resourcesPath, 'bundled-plugins');
  }
  if (SOURCE_RUN && !SAFE_MODE && process.env.HARNESSMATE_PLUGIN_DEV_DIR) {
    return path.join(process.env.HARNESSMATE_PLUGIN_DEV_DIR, 'base');
  }
  return path.resolve(__dirname, '../../../plugins/bundled');
}

function resolveAppIconPath(): string | null {
  const candidates = app.isPackaged
    ? [
        path.join(process.resourcesPath, 'build', 'icon.png'),
        path.join(process.resourcesPath, 'icon.png'),
      ]
    : [path.resolve(__dirname, '../build/icon.png')];

  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return null;
}

function startDesktopDaemon(): ManagedDaemonProcess {
  const entry = resolveDaemonEntry();
  if (!fs.existsSync(entry)) throw new Error(`Daemon build output not found at ${entry}.`);

  const webDist = resolveWebDistDir();
  const bundledPluginsDir = resolveBundledPluginsDir();
  return startManagedDaemon(process.execPath, ['--no-warnings', entry, ...(SAFE_MODE ? ['--safe-mode'] : [])], {
    env: {
      ...process.env,
      ELECTRON_RUN_AS_NODE: '1',
      HARNESSMATE_PLUGIN_DEV_DIR: SOURCE_RUN && !SAFE_MODE ? process.env.HARNESSMATE_PLUGIN_DEV_DIR : undefined,
      HARNESSMATE_APP_VERSION: app.getVersion(),
      HARNESSMATE_DEV: IS_DEV ? '1' : '0',
      ...(fs.existsSync(webDist) ? { HARNESSMATE_WEB_DIST: webDist } : {}),
      ...(fs.existsSync(bundledPluginsDir) ? { HARNESSMATE_BUNDLED_PLUGINS_DIR: bundledPluginsDir } : {}),
    },
    onStderr: (text) => process.stderr.write(`[daemon] ${text}`),
  });
}

function showOrCreateWindow(): void {
  if (appUrl === null || isQuitting) return;
  if (mainWindow) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  } else {
    createWindow();
  }
}

function createWindow(): void {
  const readyUrl = appUrl;
  if (readyUrl === null || isQuitting) return;
  const iconPath = resolveAppIconPath();

  mainWindow = new BrowserWindow({
    width: 1360,
    height: 860,
    minWidth: 960,
    minHeight: 620,
    backgroundColor: '#080a10',
    title: 'HarnessMate Desktop',
    ...(iconPath ? { icon: iconPath } : {}),
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      additionalArguments: liveDaemonPort === null ? [] : ['--harnessmate-daemon-port=' + liveDaemonPort],
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });

  const contents = mainWindow.webContents;
  if (process.platform === 'win32') {
    // Only repair this window after Windows has activated it, including a
    // cold start or a tray restore. Never bring a background app forward.
    const win = mainWindow;
    const recover = () => setImmediate(() => restoreInputFocus(win));
    win.on('focus', recover);
    contents.on('did-finish-load', recover);
  }
  contents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url) && new URL(url).origin !== new URL(readyUrl).origin) void shell.openExternal(url);
    return { action: 'deny' };
  });
  contents.on('will-navigate', (event, url) => { if (!isAppPage(url)) event.preventDefault(); });
  contents.on('will-redirect', (event, url) => { if (!isAppPage(url)) event.preventDefault(); });
  contents.on('did-start-navigation', (_event, _url, isInPlace, isMainFrame) => {
    if (isMainFrame && !isInPlace) closePluginBrowsers(contents);
  });
  contents.on('destroyed', () => closePluginBrowsers(contents));
  contents.on('render-process-gone', () => closePluginBrowsers(contents));
  void mainWindow.loadURL(readyUrl);

  mainWindow.on('close', (event) => {
    if (!isQuitting) {
      event.preventDefault();
      mainWindow?.hide();
    }
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

function restartInMode(safeMode: boolean): void {
  if (isQuitting) return;
  isQuitting = true;
  const args = process.argv.slice(1).filter((arg) => arg !== '--safe-mode');
  if (safeMode) args.push('--safe-mode');
  const launcher = app.isPackaged ? process.env.PORTABLE_EXECUTABLE_FILE : undefined;
  app.relaunch(launcher && fs.existsSync(launcher) ? { execPath: launcher, args } : { args });
  app.quit();
}

function rebuildTrayMenu(): void {
  if (!tray) return;
  const pluginEntries = contributedTrayItems
    .filter((item) => item.kind === 'tray' && item.enabled)
    .sort((a, b) => a.order - b.order)
    .slice(0, 16)
    .map((item) => ({
      label: item.label,
      click: () => {
        showOrCreateWindow();
        mainWindow?.webContents.send('desktop:menuInvoke', {
          key: item.key,
          ownerInstanceId: item.ownerInstanceId,
          ownerRunId: item.ownerRunId,
        });
      },
    }));

  tray.setContextMenu(
    Menu.buildFromTemplate([
      {
        label: '打开 HarnessMate 窗口',
        click: () => showOrCreateWindow(),
      },
      ...(pluginEntries.length > 0 ? [{ type: 'separator' as const }, ...pluginEntries] : []),
      { type: 'separator' as const },
      {
        label: daemonAlive ? '重启后台守护' : '重新启动后台守护（当前已断开）',
        click: () => void recoverDaemon('manual'),
      },
      {
        label: SAFE_MODE ? '重新正常启动' : '重新以安全模式启动',
        click: () => restartInMode(!SAFE_MODE),
      },
      {
        label: '退出 HarnessMate（停止后台守护）',
        click: () => {
          isQuitting = true;
          app.quit();
        },
      },
    ]),
  );
}

function createTray(): void {
  const iconPath = resolveAppIconPath();
  let trayImage = iconPath ? nativeImage.createFromPath(iconPath) : nativeImage.createEmpty();
  if (trayImage.isEmpty()) {
    const svgIcon = `data:image/svg+xml;base64,${Buffer.from(
      `<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32" viewBox="0 0 32 32">
        <rect width="32" height="32" rx="8" fill="#121623"/>
        <path d="M16 5L18.5 13.5L27 16L18.5 18.5L16 27L13.5 18.5L5 16L13.5 13.5L16 5Z" fill="#f3c158"/>
      </svg>`,
    ).toString('base64')}`;
    trayImage = nativeImage.createFromDataURL(svgIcon);
  } else {
    trayImage = trayImage.resize({ width: 16, height: 16 });
  }

  tray = new Tray(trayImage);
  tray.setToolTip('HarnessMate Desktop — 多 Harness 守护服务运行中');
  rebuildTrayMenu();

  tray.on('double-click', () => showOrCreateWindow());
  tray.on('click', () => showOrCreateWindow());
}

ipcMain.on('desktop:setMenuContributions', (event, items: unknown) => {
  if (!trustedOwner(event)) return;
  if (!Array.isArray(items)) {
    contributedTrayItems = [];
  } else {
    contributedTrayItems = items
      .filter(
        (item): item is (typeof contributedTrayItems)[number] =>
          Boolean(item) &&
          typeof item === 'object' &&
          typeof (item as { key?: unknown }).key === 'string' &&
          typeof (item as { label?: unknown }).label === 'string' &&
          typeof (item as { ownerInstanceId?: unknown }).ownerInstanceId === 'string' &&
          typeof (item as { ownerRunId?: unknown }).ownerRunId === 'string',
      )
      .slice(0, 32);
  }
  rebuildTrayMenu();
});

ipcMain.handle('desktop:restartApp', async (event, options?: { safeMode?: boolean }) => {
  if (!trustedOwner(event)) return { ok: false, reason: '未授权的重启调用' };
  restartInMode(Boolean(options?.safeMode));
  return { ok: true };
});

ipcMain.on('desktop:focusEditable', (event) => {
  if (trustedOwner(event)) restoreInputFocus(mainWindow);
});

ipcMain.handle('dialog:pickDirectory', async (event) => {
  if (!trustedOwner(event)) return null;
  const win = mainWindow ?? BrowserWindow.getFocusedWindow();
  const res = await dialog.showOpenDialog(win ?? undefined!, {
    properties: ['openDirectory'],
    title: '选择本地项目工作区',
  });
  return res.canceled ? null : res.filePaths[0] ?? null;
});

ipcMain.handle('dialog:pickFiles', async (event) => {
  if (!trustedOwner(event)) return [];
  const win = mainWindow ?? BrowserWindow.getFocusedWindow();
  const res = await dialog.showOpenDialog(win ?? undefined!, {
    properties: ['openFile', 'multiSelections'],
    title: '选择本地文件（仅发送路径引用，不复制文件）',
  });
  return res.canceled ? [] : res.filePaths;
});

const BLOCKED_OPEN_EXTS = new Set([
  '.exe', '.bat', '.cmd', '.ps1', '.psm1', '.vbs', '.vbe', '.js', '.jse',
  '.wsf', '.wsh', '.msi', '.msp', '.scr', '.com', '.hta', '.reg', '.lnk',
  '.dll', '.sys', '.jar', '.cpl', '.msc', '.pif', '.inf', '.scf', '.url',
]);

function normalizeLocalTargetPath(raw: unknown): { ok: true; path: string } | { ok: false; error: string } {
  if (typeof raw !== 'string') return { ok: false, error: '无效的本地路径' };
  let value = raw.trim();
  if (!value || value.length > 4096 || value.includes('\0')) {
    return { ok: false, error: '无效的本地路径' };
  }
  if (/^file:\/\//i.test(value)) {
    try {
      const parsed = new URL(value);
      if (parsed.protocol !== 'file:' || (parsed.host && parsed.host.toLowerCase() !== 'localhost')) {
        return { ok: false, error: '不支持远程网络文件链接' };
      }
      value = decodeURIComponent(parsed.pathname);
      if (process.platform === 'win32' && /^\/[a-z]:[\\/]/i.test(value)) {
        value = value.slice(1);
      }
    } catch {
      return { ok: false, error: '无法解析 file:// 路径' };
    }
  } else {
    value = value.replace(/#L\d+(?:-L?\d+)?$/i, '');
    if (process.platform === 'win32' && /^\/[a-z]:[\\/]/i.test(value)) {
      value = value.slice(1);
    }
  }
  if (!path.isAbsolute(value) || /^[/\\]{2}/.test(value) || /^\\\\[.?]\\/.test(value)) {
    return { ok: false, error: '仅支持本机绝对路径' };
  }
  return { ok: true, path: path.resolve(value) };
}

ipcMain.handle('shell:openExternal', async (event, url: string) => {
  if (trustedOwner(event) && typeof url === 'string' && /^https?:\/\//i.test(url)) {
    await shell.openExternal(url);
  }
});

ipcMain.handle('shell:showItemInFolder', async (event, rawPath: string): Promise<{ ok: boolean; error?: string }> => {
  if (!trustedOwner(event)) return { ok: false, error: '无权调用本地文件管理器' };
  const normalized = normalizeLocalTargetPath(rawPath);
  if (!normalized.ok) return normalized;
  if (!fs.existsSync(normalized.path)) {
    return { ok: false, error: `文件或目录不存在：${normalized.path}` };
  }
  shell.showItemInFolder(normalized.path);
  return { ok: true };
});

ipcMain.handle('shell:openPath', async (event, rawPath: string): Promise<{ ok: boolean; error?: string }> => {
  if (!trustedOwner(event)) return { ok: false, error: '无权调用系统打开程序' };
  const normalized = normalizeLocalTargetPath(rawPath);
  if (!normalized.ok) return normalized;
  let realPath: string;
  let stat: fs.Stats;
  try {
    realPath = fs.realpathSync(normalized.path);
    stat = fs.statSync(realPath);
  } catch {
    return { ok: false, error: `文件或目录不存在：${normalized.path}` };
  }
  if (!stat.isFile() && !stat.isDirectory()) {
    return { ok: false, error: '仅支持打开普通文件或目录' };
  }
  if (stat.isFile()) {
    const extRaw = path.extname(normalized.path).toLowerCase();
    const extReal = path.extname(realPath).toLowerCase();
    if (BLOCKED_OPEN_EXTS.has(extRaw) || BLOCKED_OPEN_EXTS.has(extReal)) {
      return { ok: false, error: '出于安全考虑，请先在文件管理器中定位后手动打开此类型文件' };
    }
  }
  const err = await shell.openPath(realPath);
  return err ? { ok: false, error: err } : { ok: true };
});

const activeNotifications = new Set<Notification>();
ipcMain.on('desktop:notify', (event, payload: { title?: unknown; body?: unknown; silent?: unknown; sessionId?: unknown; approvalId?: unknown }) => {
  if (!trustedOwner(event) || !Notification.isSupported() || !payload || typeof payload.title !== 'string') return;
  const title = payload.title.slice(0, 120);
  const body = typeof payload.body === 'string' ? payload.body.slice(0, 400) : '';
  const iconPath = resolveAppIconPath();
  const note = new Notification({
    title,
    body,
    silent: payload.silent !== false,
    ...(iconPath ? { icon: iconPath } : {}),
  });
  activeNotifications.add(note);
  note.on('close', () => activeNotifications.delete(note));
  note.on('failed', () => activeNotifications.delete(note));
  note.on('click', () => {
    activeNotifications.delete(note);
    showOrCreateWindow();
    if (typeof payload.sessionId === 'string' && payload.sessionId.length > 0 && mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('desktop:notificationClick', {
        sessionId: payload.sessionId,
        ...(typeof payload.approvalId === 'string' && payload.approvalId.length > 0 ? { approvalId: payload.approvalId } : {}),
      });
    }
  });
  note.show();
});

async function attachDaemon(nextDaemon: ManagedDaemonProcess): Promise<number> {
  daemonProcess = nextDaemon;
  listenForPluginConfirmations(nextDaemon.child,()=>daemonProcess===nextDaemon?mainWindow:null);
  const port = await nextDaemon.ready;
  if (isQuitting || daemonProcess !== nextDaemon) return port;
  const localUrl = `http://127.0.0.1:${port}`;
  daemonAlive = true;
  liveDaemonPort = port;
  appUrl = IS_DEV ? DEV_WEB_URL : localUrl;
  closePluginBrowsers = registerPluginBrowser(port, appUrl, trustedOwner);
  tray?.setToolTip('HarnessMate Desktop — 多 Harness 守护服务运行中');
  rebuildTrayMenu();

  void nextDaemon.exited.then(({ code, signal }) => {
    if (isQuitting || daemonProcess !== nextDaemon) return;
    daemonAlive = false;
    console.error(`[daemon] unexpected exit (code=${code ?? 'null'}, signal=${signal ?? 'null'})`);
    tray?.setToolTip('HarnessMate Desktop — 后台守护已断开，正在自动恢复…');
    rebuildTrayMenu();
    void recoverDaemon('auto');
  });

  return port;
}

function recoverDaemon(reason: 'auto' | 'manual' | 'second-instance'): Promise<void> {
  if (isQuitting) return Promise.resolve();
  if (daemonRecovery) return daemonRecovery;

  const task = (async () => {
    if (reason === 'auto') {
      const now = Date.now();
      daemonRestartTimestamps = daemonRestartTimestamps.filter((ts) => now - ts < AUTO_RESTART_WINDOW_MS);
      if (daemonRestartTimestamps.length >= AUTO_RESTART_LIMIT) {
        tray?.setToolTip('HarnessMate Desktop — 后台守护已停止（右键可重试）');
        rebuildTrayMenu();
        const owner = mainWindow && !mainWindow.isDestroyed() ? mainWindow : null;
        const boxOpts = {
          type: 'error' as const,
          title: 'HarnessMate 后台守护已停止',
          message: '后台守护进程多次意外退出，自动重启已暂停。',
          buttons: ['保持窗口', '重试启动后台', '以安全模式重启'],
          cancelId: 0,
        };
        const { response } = owner
          ? await dialog.showMessageBox(owner, boxOpts)
          : await dialog.showMessageBox(boxOpts);
        if (response === 1) {
          daemonRestartTimestamps = [];
          daemonRecovery = null;
          void recoverDaemon('manual');
        } else if (response === 2) {
          restartInMode(true);
        }
        return;
      }
      const attemptIndex = daemonRestartTimestamps.length;
      daemonRestartTimestamps.push(now);
      const delayMs = AUTO_RESTART_DELAYS_MS[Math.min(attemptIndex, AUTO_RESTART_DELAYS_MS.length - 1)] ?? 1500;
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      if (isQuitting) return;
    } else {
      daemonRestartTimestamps = [];
      const current = daemonProcess;
      daemonProcess = null;
      daemonAlive = false;
      if (current) {
        await current.stop().catch((err) => {
          console.error('[daemon] stop before manual restart failed:', err);
        });
      }
      if (isQuitting) return;
    }

    const previousPort = liveDaemonPort;
    if (mainWindow && !mainWindow.isDestroyed()) {
      closePluginBrowsers(mainWindow.webContents);
    }

    try {
      const next = startDesktopDaemon();
      const port = await attachDaemon(next);
      if (isQuitting || appUrl === null) return;
      if (mainWindow && !mainWindow.isDestroyed()) {
        if (previousPort !== null && previousPort !== port) {
          const wasVisible = mainWindow.isVisible();
          const old = mainWindow;
          mainWindow = null;
          old.destroy();
          if (wasVisible) createWindow();
        } else {
          void mainWindow.loadURL(appUrl);
        }
      }
    } catch (err) {
      if (isQuitting) return;
      daemonAlive = false;
      console.error('[daemon] recovery failed:', err);
      tray?.setToolTip('HarnessMate Desktop — 后台守护启动失败（右键可重试）');
      rebuildTrayMenu();
      const owner = mainWindow && !mainWindow.isDestroyed() ? mainWindow : null;
      const boxOpts = {
        type: 'error' as const,
        title: 'HarnessMate 后台守护恢复失败',
        message: err instanceof Error ? err.message : String(err),
        buttons: SAFE_MODE ? ['保持窗口', '重试'] : ['保持窗口', '重试', '以安全模式重启'],
        cancelId: 0,
      };
      const { response } = owner
        ? await dialog.showMessageBox(owner, boxOpts)
        : await dialog.showMessageBox(boxOpts);
      if (response === 1) {
        daemonRecovery = null;
        void recoverDaemon('manual');
      } else if (!SAFE_MODE && response === 2) {
        restartInMode(true);
      }
    }
  })().finally(() => {
    if (daemonRecovery === task) daemonRecovery = null;
  });

  daemonRecovery = task;
  return task;
}

app.on('second-instance', (_event, args) => {
  if (!SAFE_MODE && args.includes('--safe-mode') && !isQuitting) {
    restartInMode(true);
    return;
  }
  if (!daemonAlive && !isQuitting) {
    void recoverDaemon('second-instance');
  }
  showOrCreateWindow();
});

app.whenReady().then(async () => {
  if (isQuitting) return;
  try {
    const initialDaemon = startDesktopDaemon();
    const port = await attachDaemon(initialDaemon);
    if (isQuitting) return;
    const localUrl = `http://127.0.0.1:${port}`;
    const reloadPlugin = SOURCE_RUN && process.env.HARNESSMATE_SOURCE_RELOAD_PLUGIN;
    if (reloadPlugin && !SAFE_MODE) {
      const response = await fetch(`${localUrl}/api/v1/plugins/dev/${encodeURIComponent(reloadPlugin)}/reload`, {
        method: 'POST',
        signal: AbortSignal.timeout(30_000),
      });
      if (!response.ok) throw new Error(`刷新已挂接项目插件 ${reloadPlugin} 失败：${(await response.json()).error ?? response.status}`);
    }
    if (isQuitting) return;
    createTray();
    createWindow();
  } catch (err) {
    if (isQuitting) return;
    const { response } = await dialog.showMessageBox({
      type: 'error',
      title: 'HarnessMate Desktop 启动失败',
      message: err instanceof Error ? err.message : String(err),
      buttons: SAFE_MODE ? ['退出'] : ['退出', '以安全模式重启'],
      cancelId: 0,
    });
    if (!SAFE_MODE && response === 1) { restartInMode(true); return; }
    app.quit();
  }
});

app.on('before-quit', (event) => {
  isQuitting = true;
  if (quitAfterDaemonStops || !daemonProcess) return;
  event.preventDefault();
  daemonShutdown ??= daemonProcess.stop().catch((error) => {
    console.error('HarnessMate daemon stop failed:', error);
  }).finally(() => {
    quitAfterDaemonStops = true;
    app.quit();
  });
});

app.on('activate', () => {
  showOrCreateWindow();
});

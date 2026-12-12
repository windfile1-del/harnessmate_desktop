import { openContractPage } from '../../api/plugin-navigation';
import type {
  ApplicationSwitchResult,
  Disposer,
  Session,
} from '@harnessmate/protocol';
import { AlertTriangle, PanelsTopLeft, X } from 'lucide-react';
import blueFoldShellCss from './blue-fold-shell.css?inline';
import blueDeskShellCss from './blue-desk-shell.css?inline';
import { BlueDeskAppearanceMenu, BlueDeskApprovals, BlueDeskHeader, BlueDeskProjectOverview, BlueDeskRail, deskPending, type DeskSection } from './BlueDeskShell';
import {
  BLUE_DESK_APPEARANCE,
  BLUE_DESK_RAIL_MIN_WIDTH,
  BLUE_FOLD_APPEARANCE,
  BLUE_FOLD_PIN_MIN_WIDTH,
  blueFoldSurfaceProps,
  readShellAppearance,
  writeShellAppearance,
  type ShellAppearance,
} from '../../lib/blue-fold-appearance';
import { Component, Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { daemonApi, getSharedDaemonWs } from '../../api/client';
import {
  APPLICATION_VIEW_CONTRACT,
  pluginProvidesContract,
} from '../../api/peer-contracts';
import { InspectorDrawer } from '../../components/InspectorDrawer';
import { Sidebar } from '../../components/Sidebar';
import { FloatingWidgets, type FloatingWidgetId } from '../../components/spatial/FloatingWidgets';
import { LiquidBackdrop } from '../../components/spatial/LiquidBackdrop';
import { LoomiCompanion } from '../../components/spatial/LoomiCompanion';
import { MiniDockRail } from '../../components/spatial/MiniDockRail';
import { MissionControlView } from '../../components/spatial/MissionControlView';
import { RadialMenu } from '../../components/spatial/RadialMenu';
import { SelectionActionBar } from '../../components/spatial/SelectionActionBar';
import { SplitSessionPane } from '../../components/spatial/SplitSessionPane';
import { TopDeck, type SpatialMode } from '../../components/spatial/TopDeck';
import { TriageInboxLifecycle, openTriageSession } from '../../components/TriageInbox';
import {
  ATMOSPHERES,
  applyAtmosphereToDocument,
  dispatchHmUiEvent,
  getSavedAtmosphere,
} from '../../lib/atmosphere';
import { computeDesktopPaneLayout, showSessionInspector, MAX_PINNED_SIDEBAR_WIDTH, MIN_PINNED_SIDEBAR_WIDTH } from '../../lib/desktop-pane-layout';
import type { DiagnosticEntry } from '../../lib/projector';
import { isTriageEnabled, nextAttentionSession } from '../../lib/triage';
import { createDefaultShellNavigationHandler, VALID_DEFAULT_INSPECTOR_TABS } from './navigation';
import { PluginSlotSync } from '../../slots/PluginSlotSync';
import { PluginWorkspaceStage } from '../../slots/PluginWorkspace';
import { Slot, SlotRegistryProvider, SlotSessionProvider, useSlotItems } from '../../slots';
import type { TrustedModulePageBridge } from '../../slots/TrustedPluginModuleHost';
import type { MountedSurfaceHandle } from '../../slots/surface-mounter';
import {
  useAppStore,
  type AppState,
  type InspectorTab,
} from '../../stores/app-store';
import { useKernelStore } from '../../stores/kernel-store';

const ModalHost = lazy(() =>
  import('../../components/Modals').then((m) => ({ default: m.ModalHost })),
);

class InspectorErrorBoundary extends Component<
  { children: ReactNode; onClose: () => void },
  { error: Error | null }
> {
  override state: { error: Error | null } = { error: null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  override render() {
    if (!this.state.error) return this.props.children;
    return (
      <aside
        data-testid="inspector-drawer"
        className="hm-inspector hm-spatial-card flex h-full w-[380px] shrink-0 flex-col items-center justify-center gap-3 p-5 text-center"
      >
        <AlertTriangle size={22} className="text-[var(--accent-rose)]" />
        <div className="text-[13px] font-semibold text-[var(--text-primary)]">检视台渲染异常</div>
        <p className="max-w-[300px] break-words text-[11.5px] text-[var(--text-muted)]">
          {this.state.error.message}
        </p>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => this.setState({ error: null })}
            className="cursor-pointer rounded-full bg-[var(--accent-indigo-soft)] px-3 py-1 text-[11.5px] font-medium text-[var(--accent-indigo)]"
          >
            重试加载
          </button>
          <button
            type="button"
            onClick={this.props.onClose}
            className="cursor-pointer rounded-full border border-[var(--lg-border)] px-3 py-1 text-[11.5px] text-[var(--text-secondary)]"
          >
            关闭
          </button>
        </div>
      </aside>
    );
  }
}

function StatusbarSlotStrip({ session }: { session: Session | null }) {
  const items = useSlotItems('statusbar.items');
  if (items.length === 0) return null;
  return (
    <div
      className="flex shrink-0 items-center gap-2 px-3 py-1 text-[11px] text-[var(--text-secondary)]"
      style={{
        backgroundColor: 'var(--bg-rail)',
        borderTop: '1px solid var(--border-hairline)',
      }}
    >
      <Slot
        name="statusbar.items"
        slotProps={{ session }}
        compactErrors
        className="flex flex-wrap items-center gap-2"
      />
    </div>
  );
}

function HostBoundChatStage({
  bridge,
  selectedSession,
  appearance,
}: {
  bridge?: TrustedModulePageBridge;
  selectedSession: Session | null;
  appearance?: ShellAppearance;
}) {
  const startItems = useSlotItems('workspace.start');
  const containerRef = useRef<HTMLDivElement>(null);
  const handleRef = useRef<MountedSurfaceHandle | null>(null);
  const plugins = useAppStore((s) => s.plugins);
  const hasChatProvider = useMemo(
    () =>
      plugins.some(
        (p) =>
          p.enabled &&
          (!p.runtimeState || p.runtimeState === 'ACTIVE') &&
          pluginProvidesContract(p, 'chat.view.v1'),
      ),
    [plugins],
  );

  useEffect(() => {
    const el = containerRef.current;
    if (!el || !bridge?.surfaces || (!selectedSession && startItems.length > 0)) return;
    const handle = bridge.surfaces.mountBoundSurface(el, {
      contract: 'chat.view.v1',
      surface: 'chat',
      session: selectedSession,
      props: blueFoldSurfaceProps(appearance),
    });
    handleRef.current = handle;
    return () => {
      handle.dispose();
      handleRef.current = null;
    };
  }, [bridge, Boolean(!selectedSession && startItems.length > 0)]);

  useEffect(() => {
    handleRef.current?.update({ session: selectedSession, props: blueFoldSurfaceProps(appearance) });
  }, [selectedSession, appearance]);

  if (!selectedSession && startItems.length > 0) {
    return (
      <Slot
        name="workspace.start"
        slotProps={{ session: null }}
        className="flex min-h-0 flex-1"
      />
    );
  }
  if (!hasChatProvider && plugins.length > 0) {
    return (
      <div
        role="status"
        className="flex flex-1 items-center justify-center p-8 text-[var(--text-secondary)]"
      >
        聊天插件不可用。可在插件中心启用实例或恢复组合。
      </div>
    );
  }
  return <div ref={containerRef} className="flex min-h-0 min-w-0 flex-1 flex-col" />;
}

const VALID_INSPECTOR_TABS = VALID_DEFAULT_INSPECTOR_TABS;

function extractLayoutSnapshot(state: AppState): Record<string, unknown> {
  return {
    sidebarCollapsed: state.sidebarCollapsed,
    inspectorOpen: state.inspectorOpen,
    inspectorTab: state.inspectorTab,
    selectedWorkspaceId: state.selectedWorkspaceId,
    selectedSessionId: state.selectedSessionId,
    sessions: state.sessions,
    harnesses: state.harnesses,
    workspaces: state.workspaces,
    slashCommands: state.slashCommands,
    focusedTurn: state.focusedTurn,
    accountUsage: state.accountUsage,
    failoverPolicy: state.failoverPolicy,
    agyNativeWorkbenchEnabled: state.agyNativeWorkbenchEnabled,
    agyAuthStates: state.agyAuthStates,
    nativeRuntimeBySession: state.nativeRuntimeBySession,
  };
}

export function ShellDefaultApp({ bridge, supportsBlueFold = false }: {
  bridge?: TrustedModulePageBridge;
  supportsBlueFold?: boolean;
}) {
  const [presentation, setPresentation] = useState<{
    sessionId: string;
    diagnostics: DiagnosticEntry[];
  }>();
  const [restartBanner, setRestartBanner] = useState<{ required: boolean; reason?: string } | null>(null);
  const [spatialMode, setSpatialMode] = useState<SpatialMode>('focus');
  const [preferredAppearance, setPreferredAppearance] = useState(readShellAppearance);
  const appearance = supportsBlueFold ? preferredAppearance : undefined;
  const blueFold = appearance !== undefined;
  const blueDesk = appearance === BLUE_DESK_APPEARANCE;
  const [blueDeskRailVisible, setBlueDeskRailVisible] = useState(true);
  const [blueDeskView, setBlueDeskView] = useState<'approvals' | null>(null);
  const [blueDeskPet, setBlueDeskPet] = useState(false);
  const connected = useKernelStore((state) => state.connected);
  const [blueFoldSidebarPinned, setBlueFoldSidebarPinned] = useState(true);
  const [workspaceWidth, setWorkspaceWidth] = useState(() => typeof window === 'undefined' ? 1360 : window.innerWidth);
  const blueFoldCanPin = workspaceWidth >= BLUE_FOLD_PIN_MIN_WIDTH;
  const setAppearance = (next: ShellAppearance | undefined) => {
    writeShellAppearance(next);
    setPreferredAppearance(next);
    setBlueDeskView(null);
    setDrawerOpen(false);
  };
  const [legacySidebarPinned, setLegacySidebarPinned] = useState<boolean>(() => {
    try {
      return localStorage.getItem('hm_sidebar_pinned') === '1';
    } catch {
      return false;
    }
  });
  const blueDeskDesktop = workspaceWidth >= BLUE_DESK_RAIL_MIN_WIDTH;
  const sidebarPinned = blueDesk ? blueDeskDesktop && blueDeskRailVisible
    : blueFold ? blueFoldCanPin && blueFoldSidebarPinned : legacySidebarPinned;
  const blueDeskDesktopRef = useRef(false);
  blueDeskDesktopRef.current = blueDesk && blueDeskDesktop;
  const setSidebarPinned = useCallback((pinned: boolean) => {
    if (blueFold) setBlueFoldSidebarPinned(pinned);
    else setLegacySidebarPinned(pinned);
  }, [blueFold]);
  const setSidebarPinnedRef = useRef(setSidebarPinned);
  setSidebarPinnedRef.current = setSidebarPinned;
  const [drawerOpen, setDrawerOpen] = useState(false);
  const pinSidebar = () => {
    if (blueFold && !blueFoldCanPin) return;
    setDrawerOpen(false);
    setSidebarPinned(true);
    useAppStore.getState().setSidebarCollapsed(false);
  };
  const pinnedSidebarRef = useRef<HTMLDivElement>(null);
  // The keyboard/menu handlers live for the lifetime of this layout; resolve
  // the current pinned state without re-registering every contribution.
  const sidebarPinnedRef = useRef(sidebarPinned);
  sidebarPinnedRef.current = sidebarPinned;
  const toggleSidebar = useCallback(() => {
    if (blueDeskDesktopRef.current) {
      setBlueDeskRailVisible((visible) => !visible);
      return;
    }
    if (sidebarPinnedRef.current) {
      setSidebarPinnedRef.current(false);
      useAppStore.getState().setSidebarCollapsed(true);
    } else {
      setDrawerOpen(open => !open);
    }
  }, []);
  useEffect(() => {
    const sync = () => setWorkspaceWidth(window.innerWidth);
    window.addEventListener('resize', sync);
    sync();
    return () => window.removeEventListener('resize', sync);
  }, []);
  const [splitOpen, setSplitOpen] = useState(false);
  const [splitSessionId, setSplitSessionId] = useState<string | null>(null);
  const [openTabIds, setOpenTabIds] = useState<string[]>([]);
  const [openWidgets, setOpenWidgets] = useState<Record<FloatingWidgetId, boolean>>({
    note: false,
    pomo: false,
    telemetry: false,
    git: false,
  });
  const [noteText, setNoteText] = useState<string>(() => {
    try {
      return localStorage.getItem('hm_desktop_scratchpad_v1') || '';
    } catch {
      return '';
    }
  });
  const [resizingSidebar, setResizingSidebar] = useState(false);

  const toggleWidget = useCallback((id: FloatingWidgetId, force?: boolean) => {
    setOpenWidgets((prev) => ({
      ...prev,
      [id]: typeof force === 'boolean' ? force : !prev[id],
    }));
  }, []);

  useEffect(() => {
    applyAtmosphereToDocument(getSavedAtmosphere());
    const onToggleWidget = (e: Event) => {
      const id = (e as CustomEvent<{ id?: FloatingWidgetId }>).detail?.id;
      if (id === 'note' || id === 'pomo' || id === 'telemetry' || id === 'git') {
        toggleWidget(id);
      }
    };
    const onSetMode = (e: Event) => {
      const mode = (e as CustomEvent<{ mode?: SpatialMode }>).detail?.mode;
      if (mode === 'focus' || mode === 'mission' || mode === 'workbench') {
        setSpatialMode(mode);
      }
    };
    const onAppendNote = (e: Event) => {
      const text = (e as CustomEvent<{ text?: string }>).detail?.text;
      if (!text) return;
      setNoteText((prev) => {
        const next = prev ? `${prev}\n· ${text}` : `· ${text}`;
        try {
          localStorage.setItem('hm_desktop_scratchpad_v1', next);
        } catch {
          // ignore
        }
        return next;
      });
      toggleWidget('note', true);
      useAppStore.getState().pushToast({ kind: 'info', title: '已收藏到悬浮便签 📝' });
    };
    const onToggleSplit = () => {
      setSplitOpen((v) => !v);
      setSpatialMode('focus');
    };
    const onToggleInspector = (e: Event) => {
      const detail = (e as CustomEvent<{ open?: boolean; toggle?: boolean; tab?: InspectorTab }>).detail;
      const s = useAppStore.getState();
      const nextOpen = detail?.toggle ? !s.inspectorOpen : (detail?.open ?? !s.inspectorOpen);
      if (nextOpen) {
        if (s.activePluginPage) s.setActivePluginPage(null);
        if (!s.selectedSessionId && s.sessions[0]) {
          void s.selectSession(s.sessions[0].id);
        }
        if (detail?.tab && VALID_DEFAULT_INSPECTOR_TABS.has(detail.tab)) {
          s.setInspectorTab(detail.tab);
        }
      }
      s.setInspectorOpen(nextOpen);
    };
    const onOpenFile = (e: Event) => {
      const detail = (e as CustomEvent<{ sessionId?: string; workspaceId?: string; path?: string; line?: number; column?: number }>).detail;
      if (!detail?.path) return;
      const s = useAppStore.getState();
      if (s.activePluginPage) s.setActivePluginPage(null);
      s.navigateToFile({
        workspaceId: detail.workspaceId,
        sessionId: detail.sessionId ?? s.selectedSessionId ?? undefined,
        path: detail.path,
        line: detail.line,
        column: detail.column,
        openInspector: true,
        preserveSession: true,
      });
    };
    window.addEventListener('hm:toggle-widget', onToggleWidget);
    window.addEventListener('hm:set-spatial-mode', onSetMode);
    window.addEventListener('hm:append-note', onAppendNote);
    window.addEventListener('hm:toggle-split', onToggleSplit);
    window.addEventListener('hm:toggle-inspector', onToggleInspector);
    window.addEventListener('hm:open-file', onOpenFile);
    return () => {
      window.removeEventListener('hm:toggle-widget', onToggleWidget);
      window.removeEventListener('hm:set-spatial-mode', onSetMode);
      window.removeEventListener('hm:append-note', onAppendNote);
      window.removeEventListener('hm:toggle-split', onToggleSplit);
      window.removeEventListener('hm:toggle-inspector', onToggleInspector);
      window.removeEventListener('hm:open-file', onOpenFile);
    };
  }, [toggleWidget]);

  useEffect(() => {
    try {
      localStorage.setItem('hm_sidebar_pinned', legacySidebarPinned ? '1' : '0');
    } catch {
      // ignore
    }
  }, [legacySidebarPinned]);

  useEffect(() => {
    const listener = (event: Event) => {
      const detail = (event as CustomEvent).detail;
      if (Array.isArray(detail?.diagnostics)) {
        setPresentation({ sessionId: detail.sessionId, diagnostics: detail.diagnostics });
      }
    };
    window.addEventListener('hm:presentation', listener);
    return () => window.removeEventListener('hm:presentation', listener);
  }, []);

  const triageEnabled = useAppStore((state) => isTriageEnabled(state.plugins));
  const triageSessions = useAppStore((state) => state.triageBySession);
  const pinnedSessions = useMemo(() => new Set(Object.values(triageSessions)
    .filter((item) => item.meta.pinned).map((item) => item.sessionId)), [triageSessions]);
  const previousSelected = useRef<string | null>(null);
  const [previousSessionId, setPreviousSessionId] = useState<string | null>(null);
  const {
    sessions,
    harnesses,
    workspaces,
    selectedSessionId,
    activePluginPage,
    setActivePluginPage,
    sidebarCollapsed,
    inspectorOpen,
    activeModal,
    toasts,
    dismissToast,
    setSidebarCollapsed,
    setInspectorOpen,
    setInspectorTab,
    selectSession,
    sendTurn,
    openModal,
    openCommandPalette,
    forkSession,
    refreshGitStatus,
    pushToast,
    selectedGit,
    selectedCheckpoints,
  } = useAppStore(
    useShallow((state) => ({
      sessions: state.sessions,
      harnesses: state.harnesses,
      workspaces: state.workspaces,
      selectedSessionId: state.selectedSessionId,
      activePluginPage: state.activePluginPage,
      setActivePluginPage: state.setActivePluginPage,
      sidebarCollapsed: state.sidebarCollapsed,
      inspectorOpen: state.inspectorOpen,
      activeModal: state.activeModal,
      toasts: state.toasts,
      dismissToast: state.dismissToast,
      setSidebarCollapsed: state.setSidebarCollapsed,
      setInspectorOpen: state.setInspectorOpen,
      setInspectorTab: state.setInspectorTab,
      selectSession: state.selectSession,
      sendTurn: state.sendTurn,
      openModal: state.openModal,
      openCommandPalette: state.openCommandPalette,
      forkSession: state.forkSession,
      refreshGitStatus: state.refreshGitStatus,
      pushToast: state.pushToast,
      selectedGit: state.selectedSessionId ? state.gitBySession[state.selectedSessionId] : undefined,
      selectedCheckpoints: state.selectedSessionId ? state.checkpointsBySession[state.selectedSessionId] : undefined,
    })),
  );

  const selectedSession = useMemo(
    () => sessions.find((s) => s.id === selectedSessionId) ?? null,
    [sessions, selectedSessionId],
  );

  const workspaceRowRef = useRef<HTMLDivElement>(null);
  const hadBlueFoldInspectorOverlay = useRef(false);
  const showSplit = splitOpen && spatialMode === 'focus' && !activePluginPage && !(blueDesk && blueDeskView);
  const showInspector = !(blueDesk && blueDeskView) &&
    showSessionInspector(inspectorOpen, selectedSession !== null, spatialMode, activePluginPage);
  const paneLayout = computeDesktopPaneLayout(workspaceWidth, sidebarPinned, showSplit, showInspector);
  useEffect(() => {
    const overlayWasOpen = hadBlueFoldInspectorOverlay.current;
    hadBlueFoldInspectorOverlay.current = blueFold && paneLayout.inspectorOverlay;
    if (blueFold && overlayWasOpen && !inspectorOpen) {
      workspaceRowRef.current?.querySelector<HTMLTextAreaElement>(
        '[data-hm-chat-appearance="blue-fold-v10"] [data-session-composer]',
      )?.focus({ preventScroll: true });
    }
  }, [blueFold, paneLayout.inspectorOverlay, inspectorOpen]);
  useEffect(() => {
    if (!drawerOpen && !paneLayout.inspectorOverlay) return;
    const dismiss = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented || e.isComposing || e.keyCode === 229 ||
          useAppStore.getState().activeModal || document.querySelector('[data-hm-radial-menu], :popover-open')) return;
      if (drawerOpen) {
        setDrawerOpen(false);
        document.querySelector<HTMLElement>(
          blueDesk ? '[aria-controls="hm-v10-project-rail"]' : '[aria-controls="hm-floating-sessions"]',
        )?.focus();
      } else {
        setInspectorOpen(false);
        if (!blueFold) document.querySelector<HTMLElement>('[data-testid="chat-inspector-toggle"]')?.focus();
      }
      e.preventDefault();
    };
    // Bubble after focused controls, before the window-level Escape command.
    document.addEventListener('keydown', dismiss);
    return () => document.removeEventListener('keydown', dismiss);
  }, [blueDesk, blueFold, drawerOpen, paneLayout.inspectorOverlay, setInspectorOpen]);

  useEffect(() => {
    if (previousSelected.current !== selectedSessionId) {
      if (previousSelected.current !== null) setPreviousSessionId(previousSelected.current);
      previousSelected.current = selectedSessionId;
    }
    if (!selectedSessionId) return;
    setOpenTabIds((prev) =>
      prev.includes(selectedSessionId) ? prev : [...prev.slice(-7), selectedSessionId],
    );
    if (!sidebarPinned) setDrawerOpen(false);
  }, [selectedSessionId, sidebarPinned]);

  // A transient navigation drawer should not obscure the destination it just opened.
  useEffect(() => {
    if (activePluginPage && !sidebarPinned) setDrawerOpen(false);
  }, [activePluginPage, sidebarPinned]);

  const attentionCount = useMemo(
    () =>
      sessions.filter(
        (s) => s.status === 'awaiting_approval' || s.pendingApprovalCount > 0,
      ).length,
    [sessions],
  );

  const openPluginStudio = useCallback(() => {
    setSplitOpen(false);
    setSpatialMode('studio');
    if (bridge?.navigate) {
      void openContractPage('developer.tools.v1', undefined, {}, (req) => bridge.navigate(req)).then((res) => {
        if (res.status !== 'accepted') {
          pushToast({ kind: 'warning', title: '无法打开 AI 插件工坊', body: res.message || '请确认开发工具插件已启用' });
        }
      });
    } else {
      void openContractPage('developer.tools.v1');
    }
  }, [bridge, pushToast]);

  const handleSpatialModeChange = useCallback(
    (mode: SpatialMode) => {
      const applyMode = () => {
        if (mode === 'studio') {
          openPluginStudio();
          return;
        }
        setActivePluginPage(null);
        setSpatialMode(mode);
        if (mode === 'workbench') {
          const cur = useAppStore.getState();
          if (!cur.selectedSessionId && cur.sessions[0]) {
            void selectSession(cur.sessions[0].id);
          }
          setInspectorOpen(true);
          if (cur.sessions.length === 0) {
            pushToast({
              kind: 'info',
              title: '代码工作台已就绪',
              body: '当前暂无会话，请先新建一个会话以查看文件、Git 变更与终端。',
            });
          }
        }
      };
      const doc = document as Document & { startViewTransition?: (cb: () => void) => void };
      const reduceMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
      if (!reduceMotion && typeof doc.startViewTransition === 'function') {
        try {
          doc.startViewTransition(() => applyMode());
          return;
        } catch {
          // fallback below
        }
      }
      applyMode();
    },
    [openPluginStudio, setActivePluginPage, selectSession, setInspectorOpen, pushToast],
  );

  // If user entered workbench mode while sessions were still loading, bind first session automatically
  useEffect(() => {
    if (spatialMode === 'workbench' && !selectedSessionId && sessions[0]) {
      void selectSession(sessions[0].id);
      setInspectorOpen(true);
    }
  }, [spatialMode, selectedSessionId, sessions, selectSession, setInspectorOpen]);

  const handleSidebarResizeStart = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    setResizingSidebar(true);
    document.body.classList.add('hm-is-resizing');
    const startX = e.clientX;
    const rootStyle = blueFold ? pinnedSidebarRef.current?.parentElement?.style : document.documentElement.style;
    const widthVar = blueFold ? '--hm-v10-sidebar-w' : '--hm-sidebar-w';
    const current = pinnedSidebarRef.current?.querySelector('.hm-sidebar')?.getBoundingClientRect().width ?? 264;
    const onMove = (ev: PointerEvent) => {
      const next = Math.max(MIN_PINNED_SIDEBAR_WIDTH, Math.min(MAX_PINNED_SIDEBAR_WIDTH, current + (ev.clientX - startX)));
      rootStyle?.setProperty(widthVar, `${next}px`);
    };
    const onUp = () => {
      setResizingSidebar(false);
      document.body.classList.remove('hm-is-resizing');
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
  }, [blueFold]);
  useEffect(() => {
    if (selectedSessionId) void daemonApi.getSessionBindings(selectedSessionId)
      .then((res) => {
        const map: Record<string, string | null> = {};
        for (const [contract, resolved] of Object.entries(res.resolved ?? {})) map[contract] = resolved.instanceId;
        useAppStore.setState((state) => ({
          sessionBindingsBySession: { ...state.sessionBindingsBySession, [selectedSessionId]: map },
        }));
      }).catch(() => {});
  }, [selectedSessionId]);

  // 1. Sync kernel assembly state into layout store and forward kernel actions
  useEffect(() => {
    if (!bridge?.kernel) return;
    const syncFromKernel = () => {
      const snap = bridge.kernel.getSnapshot();
      // Trusted layouts can already share the host store. Only sync a local
      // store when its snapshot differs, so publishing does not reenter here.
      const local = useKernelStore.getState();
      if (Object.entries(snap).some(([key, value]) => local[key as keyof typeof snap] !== value)) {
        useKernelStore.setState(snap);
      }
      useAppStore.setState({
        theme: snap.theme,
        connected: snap.connected,
        plugins: snap.plugins,
        emptyComposition: snap.emptyComposition,
        compositionBindings: snap.compositionBindings,
        compositionEntries: snap.compositionEntries,
        workspaceBindingsByWorkspace: snap.workspaceBindingsByWorkspace,
        sessionBindingsBySession: snap.sessionBindingsBySession,
        pluginPermissionRevision: snap.pluginPermissionRevision,
      });
      setRestartBanner(snap.restartStatus?.required ? snap.restartStatus : null);
    };

    // Route kernel-owned actions on layout store through bridge.kernel
    useAppStore.setState({
      openModal: (modal, presetHarnessId) => {
        if (modal === 'plugins' || modal === 'harnesses') {
          setSpatialMode('focus');
          void openContractPage('management.view.v1', undefined, { managementTab: modal === 'harnesses' ? 'harnesses' : 'plugins' }, request => bridge.navigate(request)).then((res) => {
            if (res.status !== 'accepted') useAppStore.getState().pushToast({ kind: 'warning', title: '无法打开插件中心', body: res.message });
          });
          return;
        }
        if (modal === 'remote_pairing') {
          setSpatialMode('focus');
          void openContractPage('remote.access.v1', undefined, {}, request => bridge.navigate(request)).then((res) => {
            if (res.status !== 'accepted') useAppStore.getState().pushToast({ kind: 'warning', title: '无法打开手机联动', body: res.message });
          });
          return;
        }
        if (modal === ('developer_tools' as unknown as typeof modal)) {
          setSpatialMode('studio');
          void openContractPage('developer.tools.v1', undefined, {}, request => bridge.navigate(request)).then((res) => {
            if (res.status !== 'accepted') useAppStore.getState().pushToast({ kind: 'warning', title: '无法打开插件工坊', body: res.message });
          });
          return;
        }
        useAppStore.setState({ activeModal: modal, newSessionPresetHarnessId: presetHarnessId ?? null });
      },
      toggleTheme: () => {
        const next = bridge.kernel.getSnapshot().theme === 'dark' ? 'light' : 'dark';
        applyAtmosphereToDocument(next === 'light' ? 'frost' : 'obsidian');
        bridge.kernel.setTheme(next);
      },
      refreshPlugins: async () => {
        await bridge.kernel.refreshPlugins();
        syncFromKernel();
      },
      refreshCompositionBindings: async (wsId?: string) => {
        await bridge.kernel.refreshComposition(wsId);
        syncFromKernel();
      },
      refreshWorkspaceBindings: async (wsId: string) => {
        await bridge.kernel.refreshWorkspaceBindings(wsId);
        syncFromKernel();
      },
      setWorkspaceBinding: async (wsId: string, contract: string, instanceId: string | null) => {
        await bridge.kernel.setWorkspaceBinding(wsId, contract, instanceId);
        syncFromKernel();
        useAppStore.getState().pushToast({
          kind: 'success',
          title: instanceId ? '已更新工作区能力绑定' : '已恢复工作区默认能力绑定',
        });
      },
      refreshSessionBindings: async (sid: string) => {
        await bridge.kernel.refreshSessionBindings(sid);
        syncFromKernel();
      },
      setSessionBinding: async (sid: string, contract: string, instanceId: string | null) => {
        await bridge.kernel.setSessionBinding(sid, contract, instanceId);
        syncFromKernel();
        useAppStore.getState().pushToast({
          kind: 'success',
          title: instanceId ? '已更新会话能力绑定' : '已恢复会话默认能力绑定',
        });
      },
      switchApplicationLayout: async (instanceId: string | null): Promise<ApplicationSwitchResult> => {
        const res = await bridge.kernel.switchApplicationEntry(instanceId);
        if (res.status === 'restart_required') {
          setRestartBanner({ required: true, reason: res.reason });
          useAppStore.getState().pushToast({
            kind: 'warning',
            title: '布局切换需要重启',
            body: res.reason,
          });
        } else if (res.status === 'failed') {
          useAppStore.getState().pushToast({
            kind: 'error',
            title: '切换应用布局失败',
            body: res.reason,
          });
        }
        return res;
      },
    });

    // Keep kernel dark/light theme aligned with the user's saved Liquid Glass atmosphere
    const atmMeta = applyAtmosphereToDocument(getSavedAtmosphere());
    if (bridge.kernel.getSnapshot().theme !== atmMeta.baseTheme) {
      bridge.kernel.setTheme(atmMeta.baseTheme);
    }
    syncFromKernel();
    const unsubKernel = bridge.kernel.subscribe(syncFromKernel);
    return () => {
      unsubKernel();
    };
  }, [bridge]);

  // 2. Initialize layout data (reusing host shared WS) & persist presentation state via application.view.v1
  useEffect(() => {
    let disposed = false;
    let persistTimer: ReturnType<typeof setTimeout> | undefined;
    const sourceId = `shell_default_${Date.now()}`;

    void useAppStore.getState().init();

    // Restore persisted layout presentation preferences from application.view.v1 storage
    if (bridge?.services) {
      void bridge.services
        .call<{ value?: { ok?: boolean; value?: { state?: Record<string, unknown> } } }>(
          APPLICATION_VIEW_CONTRACT,
          'readLayoutState',
          [{ scope: 'default' }],
          { instanceId: bridge.instanceId },
        )
        .then((res) => {
          if (disposed) return;
          const saved = res?.value?.value?.state;
          if (!saved || typeof saved !== 'object') return;
          const patch: Partial<AppState> = {};
          if (typeof saved.sidebarCollapsed === 'boolean') patch.sidebarCollapsed = saved.sidebarCollapsed;
          if (typeof saved.inspectorOpen === 'boolean') patch.inspectorOpen = saved.inspectorOpen;
          if (typeof saved.inspectorTab === 'string' && VALID_INSPECTOR_TABS.has(saved.inspectorTab as InspectorTab)) {
            patch.inspectorTab = saved.inspectorTab as InspectorTab;
          }
          if (typeof saved.selectedWorkspaceId === 'string' || saved.selectedWorkspaceId === null) {
            patch.selectedWorkspaceId = saved.selectedWorkspaceId;
          }
          if (Object.keys(patch).length > 0) useAppStore.setState(patch);
        })
        .catch(() => {});
    }

    // Publish initial & subsequent public layout state to host layoutBridge
    bridge?.application?.publishState(extractLayoutSnapshot(useAppStore.getState()));

    const unsubStore = useAppStore.subscribe((state, prev) => {
      if (disposed) return;
      bridge?.application?.publishState(extractLayoutSnapshot(state));

      if (
        bridge?.services &&
        (state.sidebarCollapsed !== prev.sidebarCollapsed ||
          state.inspectorOpen !== prev.inspectorOpen ||
          state.inspectorTab !== prev.inspectorTab ||
          state.selectedWorkspaceId !== prev.selectedWorkspaceId)
      ) {
        if (persistTimer) clearTimeout(persistTimer);
        persistTimer = setTimeout(() => {
          if (disposed) return;
          void bridge.services
            .call(
              APPLICATION_VIEW_CONTRACT,
              'writeLayoutState',
              [
                {
                  scope: 'default',
                  sourceId,
                  patch: {
                    sidebarCollapsed: state.sidebarCollapsed,
                    inspectorOpen: state.inspectorOpen,
                    inspectorTab: state.inspectorTab,
                    selectedWorkspaceId: state.selectedWorkspaceId,
                  },
                },
              ],
              { instanceId: bridge.instanceId },
            )
            .catch(() => {});
        }, 300);
      }
    });

    return () => {
      disposed = true;
      if (persistTimer) clearTimeout(persistTimer);
      unsubStore();
      useAppStore.getState().disposeLayoutSubscriptions?.();
    };
  }, [bridge]);

  // 3. Register public Toast handler, Legacy W2/W3 action delegate, Navigation handler, and UI Contributions
  useEffect(() => {
    if (!bridge) return;
    const disposers: Disposer[] = [];

    disposers.push(
      bridge.application.registerToastHandler((toast) => {
        useAppStore.getState().pushToast(toast);
      }),
    );

    // Public Navigation Handler — layout interprets target & placement
    disposers.push(bridge.navigation.registerHandler(createDefaultShellNavigationHandler()));

    // Core layout commands
    disposers.push(
      bridge.contributions.register({
        id: 'layout.setSidebarCollapsed',
        kind: 'command',
        title: '设置左侧栏折叠状态',
        category: 'navigation',
        execute: ({ args }) => {
          useAppStore.getState().setSidebarCollapsed(Boolean(args?.collapsed));
        },
      }),
      bridge.contributions.register({
        id: 'layout.setInspectorOpen',
        kind: 'command',
        title: '设置检视抽屉开关',
        category: 'navigation',
        execute: ({ args }) => {
          const s = useAppStore.getState();
          const nextOpen = args?.toggle ? !s.inspectorOpen : Boolean(args?.open);
          if (nextOpen) {
            if (s.activePluginPage) s.setActivePluginPage(null);
            if (!s.selectedSessionId && s.sessions[0]) {
              void s.selectSession(s.sessions[0].id);
            }
          }
          s.setInspectorOpen(nextOpen);
        },
      }),
      bridge.contributions.register({
        id: 'layout.syncSessions',
        kind: 'command',
        title: '同步会话列表',
        category: 'session',
        execute: async ({ args }) => {
          if (Array.isArray(args?.sessions)) {
            useAppStore.setState({ sessions: args.sessions as Session[] });
          } else if (typeof args?.sessionId === 'string') {
            await useAppStore.getState().syncImportedSession(args.sessionId);
          } else {
            const { sessions: next } = await daemonApi.listSessions();
            useAppStore.setState({ sessions: next });
          }
        },
      }),
      bridge.contributions.register({
        id: 'layout.syncWorkspaces',
        kind: 'command',
        title: '同步工作区列表',
        category: 'session',
        execute: async ({ args }) => {
          if (Array.isArray(args?.workspaces)) {
            useAppStore.setState({ workspaces: args.workspaces as AppState['workspaces'] });
          } else {
            const { workspaces: next } = await daemonApi.listWorkspaces();
            useAppStore.setState({ workspaces: next });
          }
        },
      }),
    );

    // Business keyboard shortcuts — registered in layout lifecycle & auto-revoked on unmount
    disposers.push(
      bridge.contributions.register({
        id: 'shortcut.new-session',
        kind: 'shortcut',
        title: '新建会话',
        shortcut: 'Mod+N',
        order: 10,
        execute: () => useAppStore.getState().openModal('new_session'),
      }),
      bridge.contributions.register({
        id: 'shortcut.toggle-sidebar',
        kind: 'shortcut',
        title: '切换侧栏',
        shortcut: 'Mod+B',
        order: 20,
        execute: toggleSidebar,
      }),
      bridge.contributions.register({
        id: 'shortcut.toggle-inspector',
        kind: 'shortcut',
        title: '切换检视抽屉',
        shortcut: 'Mod+I',
        order: 30,
        execute: () => {
          const s = useAppStore.getState();
          s.setInspectorOpen(!s.inspectorOpen);
        },
      }),
      bridge.contributions.register({
        id: 'shortcut.close-modal',
        kind: 'shortcut',
        title: '关闭弹窗',
        shortcut: 'Escape',
        order: 40,
        execute: () => {
          const s = useAppStore.getState();
          if (s.activeModal) s.openModal(null);
        },
      }),
    );

    // Desktop Tray / Menu business actions — auto-revoked when layout unmounts/switches
    disposers.push(
      bridge.contributions.register({
        id: 'tray.new-session',
        kind: 'tray',
        title: '新建会话',
        shortcut: 'Mod+N',
        order: 10,
        execute: () => useAppStore.getState().openModal('new_session'),
      }),
      bridge.contributions.register({
        id: 'tray.toggle-sidebar',
        kind: 'tray',
        title: '切换左侧栏',
        shortcut: 'Mod+B',
        order: 20,
        execute: toggleSidebar,
      }),
      bridge.contributions.register({
        id: 'tray.toggle-inspector',
        kind: 'tray',
        title: '切换检视抽屉',
        shortcut: 'Mod+I',
        order: 30,
        execute: () => {
          const s = useAppStore.getState();
          s.setInspectorOpen(!s.inspectorOpen);
        },
      }),
    );

    return () => {
      for (const dispose of disposers) dispose();
    };
  }, [bridge]);

  useEffect(() => {
    if (!bridge) return;
    const disposers: Disposer[] = [
      bridge.contributions.register({
        id: 'shortcut.command-palette',
        kind: 'shortcut',
        title: '打开命令面板',
        shortcut: 'Mod+K',
        allowInInput: true,
        order: 5,
        execute: () => {
          const s = useAppStore.getState();
          if (s.activeModal === 'command_palette') s.openModal(null);
          else s.openCommandPalette();
        },
      }),
      bridge.contributions.register({
        id: 'shortcut.switch-harness',
        kind: 'shortcut',
        title: '查找可切换的 Harness',
        shortcut: 'Mod+Shift+H',
        order: 6,
        execute: () => {
          const s = useAppStore.getState();
          if (s.selectedSessionId) s.openCommandPalette('switch ');
        },
      }),
      bridge.contributions.register({
        id: 'tray.command-palette',
        kind: 'tray',
        title: '命令面板',
        shortcut: 'Mod+K',
        order: 15,
        execute: () => useAppStore.getState().openCommandPalette(),
      }),
    ];
    return () => {
      for (const dispose of disposers) dispose();
    };
  }, [bridge]);

  useEffect(() => {
    if (!bridge || !triageEnabled) return;
    const disposers = [
      bridge.contributions.register({
        id: 'shortcut.next-attention',
        kind: 'shortcut',
        title: '下一个待处理会话',
        shortcut: 'Alt+ArrowDown',
        order: 7,
        execute: () => {
          const s = useAppStore.getState();
          if (s.activeModal) return;
          const next = nextAttentionSession(s.sessions, s.triageBySession, s.selectedSessionId, 1);
          if (next && next.id !== s.selectedSessionId) void openTriageSession(next);
        },
      }),
      bridge.contributions.register({
        id: 'shortcut.prev-attention',
        kind: 'shortcut',
        title: '上一个待处理会话',
        shortcut: 'Alt+ArrowUp',
        order: 8,
        execute: () => {
          const s = useAppStore.getState();
          if (s.activeModal) return;
          const next = nextAttentionSession(s.sessions, s.triageBySession, s.selectedSessionId, -1);
          if (next && next.id !== s.selectedSessionId) void openTriageSession(next);
        },
      }),
    ];
    return () => {
      for (const dispose of disposers) dispose();
    };
  }, [bridge, triageEnabled]);

  const blueDeskSection: DeskSection = activePluginPage ? 'workpage' : blueDeskView ?? (
    spatialMode === 'mission' ? 'parallel' : spatialMode === 'workbench' ? 'ledger' : selectedSession ? 'chat' : 'overview'
  );
  const blueDeskSession = (id: string) => {
    setDrawerOpen(false);
    setBlueDeskView(null);
    setActivePluginPage(null);
    setSpatialMode('focus');
    const session = sessions.find((item) => item.id === id);
    if (session) useAppStore.getState().setSelectedWorkspaceId(session.workspaceId);
    void selectSession(id);
  };
  const blueDeskHome = () => {
    setDrawerOpen(false);
    setBlueDeskView(null);
    setActivePluginPage(null);
    setSpatialMode('focus');
    void selectSession(null);
  };
  const blueDeskNewIn = (id: string) => {
    setDrawerOpen(false);
    useAppStore.getState().setSelectedWorkspaceId(id);
    openModal('new_session');
  };
  function blueDeskAction(action: Parameters<typeof BlueDeskRail>[0]['onAction'] extends (id: infer Id) => void ? Id : never) {
    setDrawerOpen(false);
    switch (action) {
      case 'new': openModal('new_session'); break;
      case 'palette': openCommandPalette(); break;
      case 'overview': blueDeskHome(); break;
      case 'search': setBlueDeskView(null); useAppStore.getState().openSessionSearchPage(); break;
      case 'history': openModal('session_explorer'); break;
      case 'add': openModal('add_workspace'); break;
      case 'approvals':
        setActivePluginPage(null);
        setBlueDeskView('approvals');
        setSpatialMode('focus');
        break;
      case 'ledger':
        if (selectedSession) {
          setBlueDeskView(null);
          setActivePluginPage(null);
          setSpatialMode('focus');
          setInspectorTab('task');
          setInspectorOpen(true);
        } else if (sessions[0]) {
          blueDeskSession(sessions[0].id);
          setInspectorTab('task');
          setInspectorOpen(true);
        } else pushToast({ kind: 'info', title: '请先打开或新建会话，再查看任务账本' });
        break;
      case 'inbox':
        setBlueDeskView(null);
        void openContractPage('session.inbox.v1', 'session-inbox', undefined,
          bridge?.navigate ? (request) => bridge.navigate(request) : undefined).then((result) => {
          if (result.status !== 'accepted') pushToast({ kind: 'info', title: '通知与分诊不可用', body: result.message });
        }).catch(() => pushToast({ kind: 'error', title: '无法打开通知与分诊' }));
        break;
      case 'parallel':
        setBlueDeskView(null);
        setSplitOpen(false);
        handleSpatialModeChange('mission');
        break;
      case 'worktools': openModal('mcp'); break;
      case 'connections': openModal('plugins'); break;
      case 'runtime': openModal('harnesses'); break;
    }
  }
  const blueDeskPending = sessions.reduce((sum, item) => sum + (deskPending(item) ? Math.max(1, item.pendingApprovalCount) : 0), 0);
  const blueDeskUtilities = <>
    <button type="button" onClick={() => openModal('harnesses')}>CLI 与运行时</button>
    <button type="button" onClick={() => openModal('plugins')}>插件与扩展</button>
    <button type="button" onClick={() => openModal('remote_pairing')}>手机联动</button>
    <button type="button" onClick={() => openModal('usage')}>配额与用量</button>
    <button type="button" onClick={() => useAppStore.getState().openHistoryImportPage()}>导入会话</button>
    <button type="button" onClick={() => openModal('worktrees')}>分支与工作树</button>
    <button type="button" onClick={() => openModal('keyboard_shortcuts')}>键盘快捷键</button>
    <button type="button" onClick={() => { setBlueDeskView(null); openPluginStudio(); }}>插件工坊</button>
    <button type="button" onClick={() => toggleWidget('note')}>工作便签</button>
    <button type="button" aria-pressed={blueDeskPet} onClick={() => setBlueDeskPet((shown) => !shown)}>桌面伙伴 Loomi</button>
  </>;
  // Keep shared WS alive check for diagnostics
  void getSharedDaemonWs;

  return (
    <SlotRegistryProvider>
      <SlotSessionProvider session={selectedSession}>
        <PluginSlotSync navigate={bridge?.navigate} />
        {triageEnabled && <TriageInboxLifecycle />}
        <div
          data-shell-layout={bridge?.pluginId ?? 'hm.plugin.shell-default'}
          data-hm-appearance={blueFold ? BLUE_FOLD_APPEARANCE : undefined}
          data-hm-layout={blueDesk ? BLUE_DESK_APPEARANCE : undefined}
          data-testid={blueDesk ? 'blue-desk-shell' : undefined}
          className="hm-shell flex h-screen w-screen flex-col overflow-hidden"
        >
          {supportsBlueFold && <style>{blueDeskShellCss}</style>}
          {blueFold ? <style>{blueFoldShellCss}</style> : <LiquidBackdrop />}

          {restartBanner?.required && (
            <div
              role="status"
              data-testid="shell-restart-banner"
              className="flex shrink-0 items-center justify-between gap-2 px-4 py-1.5 text-[11.5px]"
              style={{
                backgroundColor: 'var(--accent-star-soft)',
                borderBottom: '1px solid color-mix(in srgb, var(--accent-star) 45%, transparent)',
                color: 'var(--text-primary)',
              }}
            >
              <span className="inline-flex items-center gap-1.5">
                <AlertTriangle size={13} style={{ color: 'var(--accent-star)' }} />
                {restartBanner.reason || '当前布局变更需要重启窗口以完整生效。'}
              </span>
              <button
                type="button"
                onClick={() => void bridge?.kernel.requestRestart()}
                className="hm-primary cursor-pointer rounded-md px-2.5 py-0.5 text-[11px] font-medium text-white"
                style={{ backgroundColor: 'var(--accent-indigo)' }}
              >
                重启生效
              </button>
            </div>
          )}

          {blueDesk ? <BlueDeskHeader connected={connected} railOpen={sidebarPinned || drawerOpen}
            hasPrevious={Boolean(previousSessionId && sessions.some((item) => item.id === previousSessionId))}
            onBack={() => { if (previousSessionId) blueDeskSession(previousSessionId); }}
            onHome={blueDeskHome} onToggleRail={toggleSidebar}
            onOpenApprovals={() => blueDeskAction('approvals')} pending={blueDeskPending}
            appearance={appearance} onAppearance={setAppearance} utilities={blueDeskUtilities} /> : <TopDeck
            sessions={sessions}
            openTabIds={openTabIds}
            selectedSessionId={selectedSessionId}
            spatialMode={activePluginPage?.includes('developer-tools') ? 'studio' : spatialMode === 'studio' ? 'focus' : spatialMode}
            splitOpen={splitOpen}
            sidebarCollapsed={!sidebarPinned && !drawerOpen}
            onToggleSidebar={toggleSidebar}
            onToggleSplit={() => {
              setSplitOpen((prev) => {
                const next = !prev;
                if (next) {
                  setSpatialMode('focus');
                  if (!splitSessionId) {
                    const other = sessions.find((s) => s.id !== selectedSessionId) ?? sessions[0] ?? null;
                    setSplitSessionId(other?.id ?? null);
                  }
                }
                return next;
              });
            }}
            onGoHome={() => {
              setActivePluginPage(null);
              setSpatialMode('focus');
              void selectSession(null);
            }}
            onSelectTab={(sid) => {
              setActivePluginPage(null);
              setSpatialMode('focus');
              void selectSession(sid);
            }}
            onCloseTab={(sid) => {
              setOpenTabIds((prev) => prev.filter((id) => id !== sid));
              if (selectedSessionId === sid) {
                const remaining = openTabIds.filter((id) => id !== sid);
                void selectSession(remaining[remaining.length - 1] ?? null);
              }
            }}
            onNewSession={() => openModal('new_session')}
            onSpatialModeChange={(mode) => {
              if (mode !== 'focus') setSplitOpen(false);
              handleSpatialModeChange(mode);
            }}
            onOpenPalette={() => openCommandPalette()}
            endControls={supportsBlueFold ? <>
              {blueFold && <span
                className="hm-blue-fold-connection"
                data-connected={connected}
                role="status"
                title={connected ? '已连接本地服务' : '本地服务未连接'}
                aria-label={connected ? '已连接本地服务' : '本地服务未连接'}
              ><span aria-hidden="true" /> <span className="hm-blue-fold-connection-text">{connected ? '已连接' : '未连接'}</span></span>}
              <button
                type="button"
                aria-label="蓝白 V10 外观"
                aria-pressed={false}
                data-testid="appearance-blue-fold-toggle"
                title="打开蓝白 V10 完整布局"
                className="hm-blue-fold-switch hm-liquid-pill inline-flex h-8 cursor-pointer items-center gap-1 rounded-full px-2 text-[11px] font-semibold text-[var(--text-secondary)]"
                onClick={() => setAppearance(BLUE_DESK_APPEARANCE)}
              >
                <PanelsTopLeft size={13} aria-hidden="true" />
                <span className="hidden sm:inline">蓝白 V10</span>
              </button>
              <BlueDeskAppearanceMenu appearance={appearance} onChange={setAppearance} />
            </> : undefined}
            onThemeSynced={(baseTheme) => {
              if (bridge?.kernel && bridge.kernel.getSnapshot().theme !== baseTheme) {
                bridge.kernel.setTheme(baseTheme);
              }
            }}
          />}

          <div
            ref={workspaceRowRef}
            className="hm-workspace-row relative flex min-h-0 flex-1 gap-3 overflow-hidden px-3 pt-1 pb-3"
            style={{
              '--hm-sidebar-max-w': `${paneLayout.sidebarMaxWidth}px`,
              '--hm-inspector-max-w': sidebarPinned && !paneLayout.inspectorOverlay
                ? `calc(${paneLayout.inspectorBudget}px - var(--hm-sidebar-effective-w))`
                : `${paneLayout.inspectorBudget}px`,
            } as CSSProperties}
          >
            {blueDesk ? <>
              {!blueDeskDesktop && drawerOpen && <button type="button" className="hm-v10-scrim"
                aria-label="关闭项目栏浮层" onClick={() => setDrawerOpen(false)} />}
              <BlueDeskRail workspaces={workspaces} sessions={sessions} harnesses={harnesses} pinned={pinnedSessions}
                selectedId={selectedSessionId} currentSection={blueDeskSection}
                open={sidebarPinned || !blueDeskDesktop && drawerOpen} isDrawer={!blueDeskDesktop}
                onClose={() => setDrawerOpen(false)} onAction={blueDeskAction} onSession={blueDeskSession} onNewIn={blueDeskNewIn} />
            </> : !sidebarPinned ? (
              <>
                <MiniDockRail
                  attentionCount={attentionCount}
                  drawerOpen={drawerOpen}
                  openWidgets={openWidgets}
                  onToggleDrawer={() => setDrawerOpen((v) => !v)}
                  onPinSidebar={blueFold && !blueFoldCanPin ? undefined : pinSidebar}
                  onNewSession={() => openModal('new_session')}
                  onOpenPalette={() => openCommandPalette()}
                  onJumpAttention={() => {
                    const target = sessions.find(
                      (s) => s.status === 'awaiting_approval' || s.pendingApprovalCount > 0,
                    );
                    if (target) {
                      setSpatialMode('focus');
                      void selectSession(target.id);
                    }
                  }}
                  onToggleWidget={(id) => toggleWidget(id)}
                  onOpenPluginStudio={openPluginStudio}
                  onOpenPlugins={() => openModal('plugins')}
                  onOpenUsage={() => openModal('usage')}
                  onOpenMobile={() => openModal('remote_pairing')}
                />

                {/* Slide-Over Floating Liquid Glass Session Drawer */}
                {drawerOpen && (
                  <>
                    <div
                      className="absolute inset-0 z-[24]"
                      aria-hidden="true"
                      onClick={() => setDrawerOpen(false)}
                    />
                    <div
                      id="hm-floating-sessions"
                      role="region" aria-label="悬浮会话与工作区"
                      data-testid="floating-session-drawer"
                      className="hm-peek-drawer hm-liquid-strong hm-drawer-enter absolute top-1 bottom-3 left-[78px] z-40 flex flex-col overflow-hidden rounded-[26px]"
                    >
                      <div className="flex shrink-0 items-center justify-between border-b border-[var(--lg-border)] px-3.5 py-2 text-[11.5px] font-semibold text-[var(--text-secondary)]">
                        <span>🗂️ 悬浮会话与工作区抽屉</span>
                        <div className="flex items-center gap-1">
                          {(!blueFold || blueFoldCanPin) && <button
                            type="button"
                            onClick={pinSidebar}
                            className="cursor-pointer rounded-full px-2 py-0.5 text-[10.5px] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                          >
                            📌 固定
                          </button>}
                          <button
                            type="button"
                            onClick={() => setDrawerOpen(false)}
                            aria-label="关闭悬浮会话抽屉" title="关闭悬浮会话抽屉 (Esc)"
                            className="cursor-pointer rounded-full p-1 hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                          >
                            <X size={13} />
                          </button>
                        </div>
                      </div>
                      <div className="min-h-0 flex-1 overflow-hidden">
                        <Sidebar />
                      </div>
                    </div>
                  </>
                )}
              </>
            ) : (
              <>
                <div ref={pinnedSidebarRef} className="hm-pinned-sidebar hm-spatial-card hm-liquid-glass flex h-full shrink-0 overflow-hidden">
                  <Sidebar />
                </div>
                <div
                  role="separator"
                  aria-orientation="vertical"
                  aria-label="调整侧边栏宽度"
                  data-dragging={resizingSidebar ? 'true' : 'false'}
                  onPointerDown={handleSidebarResizeStart}
                  className="hm-resize-handle"
                />
              </>
            )}

            <div className={`${blueDesk ? 'hm-v10-primary-pane' : 'hm-spatial-card hm-liquid-glass'} flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden`}>
              <PluginWorkspaceStage surfaces={bridge?.surfaces}>
                {blueDesk && blueDeskView === 'approvals' ? (
                  <BlueDeskApprovals sessions={sessions} onSelect={blueDeskSession} />
                ) : spatialMode === 'mission' ? (
                  <div key="spatial-mission" className="hm-stage-enter flex min-h-0 flex-1 flex-col overflow-hidden">
                    <MissionControlView
                      sessions={sessions}
                      harnesses={harnesses}
                      workspaces={workspaces}
                      onSelectSession={(sid) => {
                        setSpatialMode('focus');
                        void selectSession(sid);
                      }}
                      onNewSession={(hid) => openModal('new_session', hid)}
                      onOpenHarnessSettings={() => openModal('harnesses')}
                      onForkSession={(sid) => void forkSession(sid, {})}
                      onOpenWorkbench={(sid) => {
                        void selectSession(sid);
                        setSpatialMode('workbench');
                        setInspectorTab('git');
                        setInspectorOpen(true);
                      }}
                    />
                  </div>
                ) : blueDesk && !selectedSession ? (
                  <BlueDeskProjectOverview workspaces={workspaces} sessions={sessions}
                    onAdd={() => openModal('add_workspace')} onNew={blueDeskNewIn} onSession={blueDeskSession} />
                ) : (
                  <div key="spatial-stage" className={`${blueDesk ? 'hm-v10-chat-host' : 'hm-stage-enter'} flex min-h-0 flex-1 flex-col overflow-hidden`}>
                    <HostBoundChatStage bridge={bridge} selectedSession={selectedSession} appearance={appearance} />
                  </div>
                )}
              </PluginWorkspaceStage>
            </div>

            {showSplit && (
              <SplitSessionPane
                sessions={sessions}
                harnesses={harnesses}
                sessionId={splitSessionId}
                primarySessionId={selectedSessionId}
                onChangeSessionId={setSplitSessionId}
                onSwapWithPrimary={(sid) => {
                  const prevPrimary = selectedSessionId;
                  void selectSession(sid);
                  if (prevPrimary && prevPrimary !== sid) setSplitSessionId(prevPrimary);
                }}
                onSendTurn={async (sid, text) => {
                  await sendTurn(sid, text);
                }}
                onClose={() => setSplitOpen(false)}
              />
            )}

            {paneLayout.inspectorOverlay && <div
              className="hm-inspector-overlay-backdrop absolute inset-0 z-[19] bg-black/15" aria-hidden="true"
              onClick={() => setInspectorOpen(false)}
            />}
            {showInspector && (
              <div
                data-inspector-placement={paneLayout.inspectorOverlay ? 'overlay' : 'docked'}
                className={paneLayout.inspectorOverlay ? 'absolute right-3 top-1 bottom-3 z-20' : 'h-full shrink-0'}
              >
                {selectedSession ? (
                  <InspectorErrorBoundary onClose={() => setInspectorOpen(false)}>
                    <InspectorDrawer
                      session={selectedSession}
                      workbenchWide={spatialMode === 'workbench'}
                      diagnostics={
                        presentation?.sessionId === selectedSession.id ? presentation.diagnostics : []
                      }
                    />
                  </InspectorErrorBoundary>
                ) : (
                  <aside
                    data-testid="inspector-drawer"
                    className="hm-inspector hm-inspector-enter hm-spatial-card flex h-full w-[380px] shrink-0 flex-col items-center justify-center gap-3 p-6 text-center"
                  >
                    <div className="text-[13.5px] font-semibold text-[var(--text-primary)]">代码工作台</div>
                    <p className="max-w-[260px] text-[12px] text-[var(--text-muted)]">
                      新建或选择一个会话后，即可在此浏览工作区文件、Git Diff、终端与任务账本。
                    </p>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => openModal('new_session')}
                        className="cursor-pointer rounded-full bg-[var(--accent-indigo)] px-3.5 py-1.5 text-[12px] font-medium text-white transition-all hover:brightness-110"
                      >
                        + 新建会话
                      </button>
                      <button
                        type="button"
                        onClick={() => setInspectorOpen(false)}
                        className="cursor-pointer rounded-full border border-[var(--lg-border)] px-3 py-1.5 text-[12px] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                      >
                        收起
                      </button>
                    </div>
                  </aside>
                )}
              </div>
            )}
            {activeModal && (
              <Suspense fallback={null}>
                <ModalHost />
              </Suspense>
            )}
          </div>
          <StatusbarSlotStrip session={selectedSession} />

          <FloatingWidgets
            openWidgets={openWidgets}
            onCloseWidget={(id) => toggleWidget(id, false)}
            session={selectedSession}
            git={selectedGit ?? null}
            checkpoints={selectedCheckpoints}
            noteText={noteText}
            onNoteTextChange={setNoteText}
            onOpenUsage={() => openModal('usage')}
            onOpenGitDiff={() => {
              setInspectorTab('git');
              setInspectorOpen(true);
            }}
            onRefreshGit={() => {
              if (selectedSession) void refreshGitStatus(selectedSession.id);
            }}
            onNotify={(title, body) => pushToast({ kind: 'success', title, body })}
          />

          <SelectionActionBar
            onAppendNote={(text) => {
              setNoteText((prev) => {
                const next = prev ? `${prev}\n· ${text}` : `· ${text}`;
                try {
                  localStorage.setItem('hm_desktop_scratchpad_v1', next);
                } catch {
                  // ignore
                }
                return next;
              });
              toggleWidget('note', true);
            }}
            onNotify={(title) => pushToast({ kind: 'info', title })}
          />

          <RadialMenu
            items={[
              {
                id: 'split',
                icon: '◫',
                label: '分屏双开',
                onSelect: () => dispatchHmUiEvent('hm:toggle-split'),
              },
              {
                id: 'mission',
                icon: '⊞',
                label: '并行总控',
                onSelect: () => handleSpatialModeChange(spatialMode === 'mission' ? 'focus' : 'mission'),
              },
              {
                id: 'feed',
                icon: '🌟',
                label: '喂星糖',
                onSelect: () => dispatchHmUiEvent('hm:loomi-feed'),
              },
              {
                id: 'note',
                icon: '📝',
                label: '悬浮便签',
                onSelect: () => toggleWidget('note'),
              },
              {
                id: 'theme',
                icon: '💎',
                label: '换液态色',
                onSelect: () => {
                  const cur = getSavedAtmosphere();
                  const idx = ATMOSPHERES.findIndex((a) => a.id === cur);
                  const next = ATMOSPHERES[(idx + 1) % ATMOSPHERES.length] ?? ATMOSPHERES[0]!;
                  const meta = applyAtmosphereToDocument(next.id);
                  if (bridge?.kernel) bridge.kernel.setTheme(meta.baseTheme);
                  pushToast({ kind: 'info', title: `已切换液态氛围：${meta.label}` });
                },
              },
              {
                id: 'studio',
                icon: '✨',
                label: '插件工坊',
                onSelect: () => openPluginStudio(),
              },
            ]}
          />

          {(!blueDesk || blueDeskPet) && <LoomiCompanion
            suspended={Boolean(activePluginPage || activeModal || paneLayout.inspectorOverlay || drawerOpen || (selectedSession && spatialMode !== 'mission' && workspaceWidth <= 1024))}
            session={selectedSession}
            onToggleScratchpad={() => toggleWidget('note')}
            onOpenUsage={() => openModal('usage')}
          />}

          {/* Refined Liquid Glass Floating Toast Stack with Progress Bar */}
          {toasts.length > 0 && (
            <div className="pointer-events-none fixed right-4 bottom-4 z-50 flex w-[320px] flex-col gap-2">
              {toasts.map((t) => (
                <div
                  key={t.id}
                  className="hm-liquid-strong animate-fade-up pointer-events-auto relative flex items-start justify-between gap-2.5 overflow-hidden rounded-2xl px-3.5 py-2.5 pb-3"
                  style={{
                    borderColor:
                      t.kind === 'error'
                        ? 'color-mix(in srgb, var(--accent-rose) 52%, transparent)'
                        : t.kind === 'warning'
                          ? 'color-mix(in srgb, var(--accent-star) 52%, transparent)'
                          : t.kind === 'success'
                            ? 'color-mix(in srgb, var(--accent-emerald) 48%, transparent)'
                            : undefined,
                  }}
                >
                  <div className="min-w-0">
                    <div className="text-[12.5px] font-semibold text-[var(--text-primary)]">{t.title}</div>
                    {t.body && (
                      <div className="mt-0.5 text-[11.5px] leading-snug text-[var(--text-secondary)]">
                        {t.body}
                      </div>
                    )}
                  </div>
                  <button
                    type="button"
                    onClick={() => dismissToast(t.id)}
                    className="cursor-pointer rounded-full p-0.5 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                  >
                    <X size={13} />
                  </button>
                  <div
                    className="hm-toast-progress"
                    style={{
                      background:
                        t.kind === 'error'
                          ? 'var(--accent-rose)'
                          : t.kind === 'warning'
                            ? 'var(--accent-star)'
                            : t.kind === 'success'
                              ? 'var(--accent-emerald)'
                              : 'var(--accent-indigo)',
                    }}
                  />
                </div>
              ))}
            </div>
          )}
        </div>
      </SlotSessionProvider>
    </SlotRegistryProvider>
  );
}

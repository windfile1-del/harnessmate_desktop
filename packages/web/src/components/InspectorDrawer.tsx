import { isBoundTaskLedgerPanel, TaskLedgerSurface } from '../slots/TaskLedgerSurface';
import { useBoundSessionPlugin } from '../slots/BoundSessionSurface';
import { useShallow } from 'zustand/react/shallow';
import type { Session, WorkspaceFileEntry } from '@harnessmate/protocol';
import {
  AtSign,
  BookOpen,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  FileCode2,
  FolderOpen,
  FolderTree,
  GitBranch,
  Info,
  ListChecks,
  Loader2,
  Maximize2,
  Minimize2,
  Play,
  Puzzle,
  RefreshCw,
  RotateCcw,
  ScrollText,
  Search,
  Sparkles,
  Terminal,
  Trash2,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Slot, SlotErrorBoundary, useSlotItems, useSlotRegistry } from '../slots';
import {
  daemonApi,
  type FilePreviewViewerDto,
  type ProjectInstructionInfo,
  type RenderedFilePreview,
  type SessionFileViewResponse,
  type TerminalExecResult,
} from '../api/client';
import {
  GIT_CHECKPOINT_CONTRACT,
  GIT_WORKSPACE_CONTRACT,
  TERMINAL_RUNNER_CONTRACT,
  TERMINAL_WORKSPACE_CONTRACT,
  WORKSPACE_FILES_CONTRACT,
  WORKSPACE_RULES_CONTRACT,
  isContractAvailableClientSide,
} from '../api/peer-contracts';
import { dispatchHmUiEvent, playCrystalSfx } from '../lib/atmosphere';
import { copyText } from '../lib/clipboard';
import { MIN_INSPECTOR_PANE_WIDTH } from '../lib/desktop-pane-layout';
import { formatTokenCount } from '../lib/harness-meta';
import type { DiagnosticEntry } from '../lib/projector';
import type { FileLink } from '../lib/file-links';
import { useAppStore } from '../stores/app-store';
import { FilePreviewBody, isBinaryMediaPath, isRichNativePreviewPath } from './FilePreviewBody';

const DEFAULT_DRAWER_WIDTH = 420;
const STORAGE_WIDTH_KEY = 'hm_inspector_width';

function maxDrawerWidth(): number {
  if (typeof window === 'undefined') return 1180;
  return Math.max(480, Math.floor(window.innerWidth * 0.86));
}

function preferredDrawerWidth(width: number): number {
  return Math.max(MIN_INSPECTOR_PANE_WIDTH, Math.round(width));
}

type FileTypeFilter = 'all' | 'code' | 'media' | 'style' | 'docs';
type DiagLevelFilter = 'all' | 'error' | 'warn';

interface ParsedDiffSection {
  filePath: string;
  added: number;
  deleted: number;
  lines: string[];
}

function parseUnifiedDiff(diff: string): ParsedDiffSection[] {
  const sections: ParsedDiffSection[] = [];
  let current: ParsedDiffSection | null = null;
  for (const line of diff.split('\n')) {
    if (line.startsWith('diff --git ')) {
      const m = line.match(/ b\/(.+)$/);
      current = {
        filePath: m?.[1] ?? line.slice(11),
        added: 0,
        deleted: 0,
        lines: [line],
      };
      sections.push(current);
      continue;
    }
    if (!current) {
      current = { filePath: '工作区改动', added: 0, deleted: 0, lines: [] };
      sections.push(current);
    }
    current.lines.push(line);
    if (line.startsWith('+') && !line.startsWith('+++')) current.added += 1;
    else if (line.startsWith('-') && !line.startsWith('---')) current.deleted += 1;
  }
  return sections;
}

function matchesFileFilter(path: string, filter: FileTypeFilter): boolean {
  if (filter === 'all') return true;
  const lower = path.toLowerCase();
  if (filter === 'code') return /\.(ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|c|cpp|h|sh|ps1)$/.test(lower);
  if (filter === 'media') return /\.(html|htm|svg|mp4|webm|mov|m4v|ogv|mp3|wav|ogg|png|jpe?g|webp|gif|avif)$/.test(lower);
  if (filter === 'style') return /\.(css|scss|less|html|svg)$/.test(lower);
  return /\.(md|mdx|json|yaml|yml|toml|txt|env|lock)$/.test(lower);
}

function splitFilePath(relativePath: string): { dir: string; base: string } {
  const normalized = relativePath.replaceAll('\\', '/');
  const idx = normalized.lastIndexOf('/');
  if (idx === -1) return { dir: '', base: normalized };
  return { dir: normalized.slice(0, idx), base: normalized.slice(idx + 1) };
}

export function InspectorDrawer({
  session,
  diagnostics,
  workbenchWide = false,
}: {
  session: Session;
  diagnostics: DiagnosticEntry[];
  workbenchWide?: boolean;
}) {
  const {
    harnesses,
    inspectorTab,
    inspectorFile,
    inspectorFileError,
    openInspectorFile,
    closeInspectorFile,
    setInspectorTab,
    setInspectorOpen,
    selectedGit,
    selectedCheckpoints,
    selectedTaskState,
    selectedPluginPanel,
    openPluginPanel,
    refreshGitStatus,
    refreshTaskState,
    addDraftAttachment,
    pushToast,
    plugins,
    compositionEntries,
    compositionBindings,
    workspaceBindingsByWorkspace,
    sessionBindingsBySession,
    pluginPermissionRevision,
    setSessionBinding,
  } = useAppStore(
    useShallow((state) => ({
      harnesses: state.harnesses,
      inspectorTab: state.inspectorTab,
      inspectorFile: state.inspectorFile,
      inspectorFileError: state.inspectorFileError,
      openInspectorFile: state.openInspectorFile,
      closeInspectorFile: state.closeInspectorFile,
      setInspectorTab: state.setInspectorTab,
      setInspectorOpen: state.setInspectorOpen,
      selectedGit: state.gitBySession[session.id],
      selectedCheckpoints: state.checkpointsBySession[session.id],
      selectedTaskState: state.taskStateBySession[session.id],
      selectedPluginPanel: state.selectedPluginPanel,
      openPluginPanel: state.openPluginPanel,
      refreshGitStatus: state.refreshGitStatus,
      refreshTaskState: state.refreshTaskState,
      addDraftAttachment: state.addDraftAttachment,
      pushToast: state.pushToast,
      plugins: state.plugins,
      compositionEntries: state.compositionEntries,
      compositionBindings: state.compositionBindings,
      workspaceBindingsByWorkspace: state.workspaceBindingsByWorkspace,
      sessionBindingsBySession: state.sessionBindingsBySession,
      pluginPermissionRevision: state.pluginPermissionRevision,
      setSessionBinding: state.setSessionBinding,
    })),
  );

  const contractOpts = {
    plugins,
    sessionBindings: sessionBindingsBySession[session.id],
    workspaceBindings: workspaceBindingsByWorkspace[session.workspaceId],
    compositionBindings,
    compositionEntries,
  };
  const gitWorkspaceEnabled = isContractAvailableClientSide({
    ...contractOpts,
    contract: GIT_WORKSPACE_CONTRACT,
    legacyPluginId: 'core.git-inspector',
  });
  const gitCheckpointEnabled = isContractAvailableClientSide({
    ...contractOpts,
    contract: GIT_CHECKPOINT_CONTRACT,
    legacyPluginId: 'core.git-inspector',
  });
  const filesEnabled = isContractAvailableClientSide({
    ...contractOpts,
    contract: WORKSPACE_FILES_CONTRACT,
    legacyPluginId: 'core.terminal-runner',
  });
  const rulesEnabled = isContractAvailableClientSide({
    ...contractOpts,
    contract: WORKSPACE_RULES_CONTRACT,
    legacyPluginId: 'core.workspace-rules',
  });
  const terminalRunnerEnabled = isContractAvailableClientSide({
    ...contractOpts,
    contract: TERMINAL_RUNNER_CONTRACT,
    legacyPluginId: 'core.terminal-runner',
  });
  const terminalWorkspaceEnabled = isContractAvailableClientSide({
    ...contractOpts,
    contract: TERMINAL_WORKSPACE_CONTRACT,
    legacyPluginId: 'hm.plugin.terminal-workspace',
    optionalDefaultOff: true,
  });
  const hasHistoricalCheckpoints = (selectedCheckpoints?.length ?? 0) > 0;

  const slotRegistry = useSlotRegistry();
  const asideRef = useRef<HTMLElement>(null);
  const dragBadgeRef = useRef<HTMLDivElement>(null);

  const [drawerWidth, setDrawerWidth] = useState<number>(() => {
    try {
      const saved = Number(localStorage.getItem(STORAGE_WIDTH_KEY));
      if (Number.isFinite(saved) && saved >= MIN_INSPECTOR_PANE_WIDTH) return preferredDrawerWidth(saved);
    } catch {
      // ignore
    }
    return workbenchWide ? 580 : DEFAULT_DRAWER_WIDTH;
  });
  const [resizingDrawer, setResizingDrawer] = useState(false);
  const [visibleWidth, setVisibleWidth] = useState<number>();
  const [userResized, setUserResized] = useState(false);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  // When switching into workbench mode and user hasn't dragged custom width, gently widen
  useEffect(() => {
    if (workbenchWide && !userResized && drawerWidth < 520) {
      setDrawerWidth(preferredDrawerWidth(Math.min(620, Math.floor((typeof window !== 'undefined' ? window.innerWidth : 1280) * 0.44))));
    }
  }, [workbenchWide, userResized, drawerWidth]);

  // The shell caps rendered width; do not overwrite the preferred width on window resize.
  useLayoutEffect(() => {
    const aside = asideRef.current;
    if (!aside || resizingDrawer) return;
    const sync = () => setVisibleWidth(Math.round(aside.getBoundingClientRect().width));
    sync();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(sync);
    observer.observe(aside);
    return () => observer.disconnect();
  }, [drawerWidth, resizingDrawer]);

  const applyWidthPreset = useCallback((nextWidth: number) => {
    const preferred = preferredDrawerWidth(nextWidth);
    setUserResized(true);
    setDrawerWidth(preferred);
    try {
      localStorage.setItem(STORAGE_WIDTH_KEY, String(preferred));
    } catch {
      // ignore
    }
  }, []);

  const handleCopy = useCallback(
    (key: string, text: string, label = '已复制') => {
      void copyText(text)
        .then(() => {
          playCrystalSfx('tap');
          setCopiedKey(key);
          setTimeout(() => setCopiedKey((cur) => (cur === key ? null : cur)), 1400);
          pushToast({ kind: 'info', title: label });
        })
        .catch(() => {
          pushToast({ kind: 'error', title: '复制失败' });
        });
    },
    [pushToast],
  );

  const sendPromptToComposer = useCallback(
    (text: string, toastTitle = '已填入输入框') => {
      dispatchHmUiEvent('hm:insert-draft', { text });
      playCrystalSfx('tap');
      pushToast({ kind: 'info', title: toastTitle });
    },
    [pushToast],
  );

  const git = selectedGit ?? null;
  const taskState = selectedTaskState ?? null;
  const inspectorSlotItems = useSlotItems('inspector.tabs');
  const selectedSlotItem =
    inspectorSlotItems.find(({ registrationKey }) => registrationKey === selectedPluginPanel) ??
    inspectorSlotItems[0];
  const sessionHarness = harnesses.find((harness) => harness.id === session.harnessId);
  const hasV1PanelSlot = inspectorSlotItems.some(({ sourceKind }) => sourceKind === 'v1-panel');
  const ledgerPlugin = useBoundSessionPlugin('session.ledger.v1', session);

  useEffect(() => {
    if (inspectorTab === 'plugins' && hasV1PanelSlot && !taskState) void refreshTaskState(session.id);
  }, [inspectorTab, session.id, taskState, refreshTaskState, hasV1PanelSlot]);

  // Files tab state (with 180ms debounced query & type filter)
  const [fileQuery, setFileQuery] = useState('');
  const [debouncedFileQuery, setDebouncedFileQuery] = useState('');
  const [fileFilter, setFileFilter] = useState<FileTypeFilter>('all');
  const [files, setFiles] = useState<WorkspaceFileEntry[]>([]);
  const [previewFile, setPreviewFile] = useState<{
    target: NonNullable<typeof inspectorFile>;
    relativePath: string;
    content: string;
    truncated: boolean;
  } | null>(null);
  const [selectedViewerId, setSelectedViewerId] = useState<string | undefined>(undefined);
  const [fileViewMeta, setFileViewMeta] = useState<Pick<
    SessionFileViewResponse,
    'resolvedInstanceId' | 'boundInstanceId' | 'boundSource' | 'dependencyStatus' | 'dependencyMessage' | 'availableViewers'
  > | null>(null);
  const activePreview = inspectorFile?.sessionId === session.id && previewFile?.target === inspectorFile ? previewFile : null;
  const [renderedPreview, setRenderedPreview] = useState<{
    source: NonNullable<typeof previewFile>;
    plugins: typeof plugins;
    permissionRevision: number;
    viewerId?: string;
    preview: RenderedFilePreview;
  }>();
  const clearRenderedPreview = useCallback(() => setRenderedPreview(undefined), []);
  const pluginPreview =
    renderedPreview?.source === activePreview &&
    renderedPreview.plugins === plugins &&
    renderedPreview.permissionRevision === pluginPermissionRevision &&
    renderedPreview.viewerId === selectedViewerId
      ? renderedPreview.preview
      : undefined;
  const previewPath = activePreview?.relativePath;
  const openPreviewLink = useCallback(
    ({ path, line }: FileLink) => {
      const directory = previewPath?.slice(0, previewPath.lastIndexOf('/') + 1) ?? '';
      openInspectorFile(session.id, /^(?:\/|[a-z]:\/)/i.test(path) ? path : directory + path, line);
    },
    [previewPath, openInspectorFile, session.id],
  );
  const [filesLoading, setFilesLoading] = useState(false);
  const [fileReadError, setFileReadError] = useState<string | null>(null);

  // Git diff collapsible state + Full-size Resizable Theater Lightbox state (File & Diff)
  const [expandedDiffs, setExpandedDiffs] = useState<Record<string, boolean>>({});
  const [theaterFileOpen, setTheaterFileOpen] = useState(false);
  const [theaterDiffFile, setTheaterDiffFile] = useState<string | null>(null);
  const [theaterMaximized, setTheaterMaximized] = useState(false);
  const [theaterSize, setTheaterSize] = useState<{ w: number; h: number } | null>(null);
  const theaterDialogRef = useRef<HTMLDivElement>(null);

  const startTheaterResize = useCallback(
    (edge: 'se' | 'e' | 's') => (e: React.PointerEvent<HTMLDivElement>) => {
      e.preventDefault();
      e.stopPropagation();
      const box = theaterDialogRef.current?.getBoundingClientRect();
      if (!box) return;
      setTheaterMaximized(false);
      document.body.classList.add('hm-is-resizing');
      const startX = e.clientX;
      const startY = e.clientY;
      const startW = box.width;
      const startH = box.height;
      let nextW = startW;
      let nextH = startH;

      const onMove = (ev: PointerEvent) => {
        const maxW = Math.max(520, window.innerWidth - 24);
        const maxH = Math.max(380, window.innerHeight - 24);
        if (edge === 'e' || edge === 'se') {
          nextW = Math.max(480, Math.min(maxW, Math.round(startW + (ev.clientX - startX) * 2)));
        }
        if (edge === 's' || edge === 'se') {
          nextH = Math.max(360, Math.min(maxH, Math.round(startH + (ev.clientY - startY) * 2)));
        }
        if (theaterDialogRef.current) {
          theaterDialogRef.current.style.width = `${nextW}px`;
          theaterDialogRef.current.style.height = `${nextH}px`;
        }
      };

      const onUp = () => {
        document.body.classList.remove('hm-is-resizing');
        setTheaterSize({ w: nextW, h: nextH });
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        window.removeEventListener('pointercancel', onUp);
      };
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
      window.addEventListener('pointercancel', onUp);
    },
    [],
  );

  useEffect(() => {
    if (!theaterFileOpen && theaterDiffFile === null) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setTheaterFileOpen(false);
        setTheaterDiffFile(null);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [theaterFileOpen, theaterDiffFile]);

  // Terminal tab state (with ↑/↓ command history recall)
  const [cmdInput, setCmdInput] = useState('');
  const [cmdRunning, setCmdRunning] = useState(false);
  const [cmdHistory, setCmdHistory] = useState<TerminalExecResult[]>([]);
  const [cmdCursor, setCmdCursor] = useState(-1);

  // Diagnostics filter state
  const [diagLevel, setDiagLevel] = useState<DiagLevelFilter>('all');
  const [diagQuery, setDiagQuery] = useState('');

  // Project Rules & Skills state
  const [instructions, setInstructions] = useState<ProjectInstructionInfo[]>([]);

  useEffect(() => {
    const timer = setTimeout(() => setDebouncedFileQuery(fileQuery), 180);
    return () => clearTimeout(timer);
  }, [fileQuery]);

  useEffect(() => {
    if (inspectorTab !== 'files') return;
    if (!filesEnabled) {
      setFiles([]);
      setFilesLoading(false);
      return;
    }
    let cancelled = false;
    setFilesLoading(true);
    void daemonApi
      .searchSessionFiles(session.id, debouncedFileQuery)
      .then((res) => {
        if (!cancelled) setFiles(res.files);
      })
      .catch(() => {
        if (!cancelled) setFiles([]);
      })
      .finally(() => {
        if (!cancelled) setFilesLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [inspectorTab, session.id, debouncedFileQuery, filesEnabled]);

  useEffect(() => {
    if (inspectorTab !== 'info') return;
    if (!rulesEnabled) {
      setInstructions([]);
      return;
    }
    let cancelled = false;
    void daemonApi
      .getSessionRules(session.id)
      .then((res) => {
        if (!cancelled) setInstructions(res.instructions);
      })
      .catch(() => {
        if (!cancelled) setInstructions([]);
      });
    return () => {
      cancelled = true;
    };
  }, [inspectorTab, session.id, rulesEnabled]);

  useEffect(() => {
    setSelectedViewerId(undefined);
  }, [inspectorFile?.sessionId, inspectorFile?.path, inspectorFile?.line]);

  useEffect(() => {
    if (inspectorTab !== 'files' || inspectorFile?.sessionId !== session.id) return;
    if (!filesEnabled) {
      setPreviewFile(null);
      return;
    }
    // Binary media (video/audio/raster image) streams directly via /file-raw without UTF-8 JSON decoding
    if (isBinaryMediaPath(inspectorFile.path)) {
      setFileReadError(null);
      setFileViewMeta(null);
      setRenderedPreview(undefined);
      setPreviewFile({
        target: inspectorFile,
        relativePath: inspectorFile.path,
        content: '',
        truncated: false,
      });
      return;
    }
    const controller = new AbortController();
    setFileReadError(null);
    if (typeof daemonApi.getSessionFileView === 'function') {
      void daemonApi
        .getSessionFileView(
          session.id,
          inspectorFile.path,
          inspectorFile.line,
          selectedViewerId,
          controller.signal,
        )
        .then((res) => {
          if (controller.signal.aborted) return;
          const source = { ...res.file, target: inspectorFile };
          setPreviewFile(source);
          setFileViewMeta({
            resolvedInstanceId: res.resolvedInstanceId,
            boundInstanceId: res.boundInstanceId,
            boundSource: res.boundSource,
            dependencyStatus: res.dependencyStatus,
            dependencyMessage: res.dependencyMessage,
            availableViewers: res.availableViewers,
          });
          setRenderedPreview(
            res.preview
              ? {
                  source,
                  plugins,
                  permissionRevision: pluginPermissionRevision,
                  viewerId: selectedViewerId,
                  preview: res.preview,
                }
              : undefined,
          );
        })
        .catch((err: unknown) => {
          if (!controller.signal.aborted) {
            const message = err instanceof Error ? err.message : String(err);
            setPreviewFile(null);
            setFileReadError(message);
            pushToast({ kind: 'error', title: '无法读取文件', body: message });
          }
        });
    } else {
      void daemonApi
        .readSessionFile(session.id, inspectorFile.path, controller.signal)
        .then((res) => {
          if (!controller.signal.aborted) {
            setFileViewMeta(null);
            setPreviewFile({ ...res, target: inspectorFile });
          }
        })
        .catch((err: unknown) => {
          if (!controller.signal.aborted) {
            const message = err instanceof Error ? err.message : String(err);
            setPreviewFile(null);
            setFileReadError(message);
            pushToast({ kind: 'error', title: '无法读取文件', body: message });
          }
        });
    }
    return () => controller.abort();
  }, [inspectorFile, inspectorTab, session.id, selectedViewerId, plugins, pluginPermissionRevision, pushToast, filesEnabled]);

  useEffect(() => {
    if (typeof daemonApi.getSessionFileView === 'function') return;
    if (
      inspectorTab !== 'files' ||
      !activePreview ||
      !plugins.some((plugin) => plugin.runtimeState === 'ACTIVE' && plugin.contributes.filePreview)
    ) {
      return;
    }
    const controller = new AbortController();
    const { path, line } = activePreview.target;
    void daemonApi
      .renderSessionFile(session.id, path, line, controller.signal)
      .then(({ preview }) => {
        if (!controller.signal.aborted) {
          setRenderedPreview(
            preview
              ? { source: activePreview, plugins, permissionRevision: pluginPermissionRevision, preview }
              : undefined,
          );
        }
      })
      .catch(() => {});
    return () => controller.abort();
  }, [activePreview, inspectorTab, session.id, plugins, pluginPermissionRevision]);

  const filteredFiles = useMemo(
    () => files.filter((f) => matchesFileFilter(f.relativePath, fileFilter)).slice(0, 100),
    [files, fileFilter],
  );

  const parsedDiffs = useMemo(
    () => (git?.diff ? parseUnifiedDiff(git.diff) : []),
    [git?.diff],
  );

  const filteredDiagnostics = useMemo(() => {
    const q = diagQuery.trim().toLowerCase();
    return diagnostics.filter((d) => {
      if (diagLevel !== 'all' && d.level !== diagLevel) return false;
      if (q && !d.message.toLowerCase().includes(q) && !d.stream.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [diagnostics, diagLevel, diagQuery]);

  const errorDiagCount = useMemo(
    () => diagnostics.filter((d) => d.level === 'error').length,
    [diagnostics],
  );

  const handleAttachFile = useCallback(
    (entry: Pick<WorkspaceFileEntry, 'name' | 'fullPath' | 'relativePath' | 'sizeBytes'>) => {
      addDraftAttachment(session.id, {
        id: `ref_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`,
        kind: 'file_ref',
        name: entry.name,
        path: entry.fullPath,
        relativePath: entry.relativePath,
        sizeBytes: entry.sizeBytes,
      });
      playCrystalSfx('tap');
      pushToast({ kind: 'info', title: `已添加引用 @${entry.relativePath}` });
    },
    [addDraftAttachment, pushToast, session.id],
  );

  const handleRunCommand = async (overrideCmd?: string) => {
    const cmd = (overrideCmd ?? cmdInput).trim();
    if (!cmd || cmdRunning) return;
    setCmdRunning(true);
    setCmdCursor(-1);
    if (!overrideCmd) setCmdInput('');
    try {
      const { result } = await daemonApi.runSessionTerminal(session.id, cmd);
      setCmdHistory((prev) => [result, ...prev.slice(0, 19)]);
    } catch (err) {
      pushToast({
        kind: 'error',
        title: '命令执行失败',
        body: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setCmdRunning(false);
    }
  };

  // Zero-rerender DOM-ref resize handler for buttery 60fps dragging
  const handleResizeStart = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      e.preventDefault();
      e.currentTarget.setPointerCapture(e.pointerId);
      setResizingDrawer(true);
      setUserResized(true);
      document.body.classList.add('hm-is-resizing');

      const startX = e.clientX;
      const aside = asideRef.current;
      const startW = aside?.getBoundingClientRect().width ?? drawerWidth;
      const cssLimit = aside ? Number.parseFloat(getComputedStyle(aside).maxWidth) : NaN;
      let latestW = drawerWidth;

      const onMove = (ev: PointerEvent) => {
        latestW = preferredDrawerWidth(Math.min(maxDrawerWidth(), startW + startX - ev.clientX));
        if (aside) aside.style.width = `${latestW}px`;
        if (dragBadgeRef.current) {
          const width = Number.isFinite(cssLimit) ? Math.min(latestW, cssLimit) : latestW;
          dragBadgeRef.current.textContent = `${Math.round(width)} px`;
        }
      };

      const onUp = () => {
        setResizingDrawer(false);
        document.body.classList.remove('hm-is-resizing');
        setDrawerWidth(latestW);
        try {
          localStorage.setItem(STORAGE_WIDTH_KEY, String(latestW));
        } catch {
          // ignore
        }
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        window.removeEventListener('pointercancel', onUp);
      };

      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
      window.addEventListener('pointercancel', onUp);
    },
    [drawerWidth],
  );

  const widePreset = Math.floor((typeof window !== 'undefined' ? window.innerWidth : 1280) * 0.68);
  const isExpanded = drawerWidth >= widePreset;

  return (
    <div className="relative flex h-full shrink-0">
      {/* Tactile Glass Resize Handle (drag freely or double-click to reset) */}
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label="调整检视抽屉宽度"
        title="左右拖动自由调整宽度 · 双击恢复默认 (420px)"
        data-dragging={resizingDrawer ? 'true' : 'false'}
        onPointerDown={handleResizeStart}
        onDoubleClick={() => applyWidthPreset(DEFAULT_DRAWER_WIDTH)}
        className="hm-resize-handle"
      />

      {/* Live Width Indicator Pill while dragging */}
      {resizingDrawer && (
        <div
          ref={dragBadgeRef}
          className="hm-liquid-strong pointer-events-none absolute top-3 -left-14 z-50 rounded-full px-2.5 py-1 font-mono-code text-[11px] font-semibold text-[var(--accent-indigo)] shadow-lg"
        >
          {visibleWidth ?? drawerWidth} px
        </div>
      )}

      <aside
        ref={asideRef}
        data-testid="inspector-drawer"
        className="hm-inspector hm-inspector-enter hm-spatial-card flex h-full shrink-0 flex-col overflow-hidden"
        style={{ width: drawerWidth }}
      >
        {/* Row 1: Compact Workbench Context Bar + Width Presets */}
        <div
          className="flex shrink-0 items-center justify-between gap-2 px-3 py-2"
          style={{ borderBottom: '1px solid var(--lg-border)' }}
        >
          <div className="flex min-w-0 items-center gap-2">
            <span className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-md bg-[var(--accent-indigo-soft)] text-[var(--accent-indigo)]">
              <FolderTree size={12} />
            </span>
            <div className="min-w-0">
              <div className="truncate text-[12px] font-semibold text-[var(--text-primary)]">
                工作区检视台
              </div>
              <div className="flex items-center gap-1.5 text-[10px] text-[var(--text-muted)]">
                {git?.isGitRepo && (
                  <span className="font-mono-code truncate text-[var(--accent-cyan,var(--accent-indigo))]">
                    ⎇ {git.branch || 'HEAD'}
                  </span>
                )}
                {git?.isGitRepo && <span>·</span>}
                <span className="font-mono-code tabular-nums">{visibleWidth ?? drawerWidth}px</span>
              </div>
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-1">
            {/* Quick Width Presets */}
            <div
              className="hidden items-center gap-0.5 rounded-full border border-[var(--lg-border)] bg-[var(--bg-elevated)] p-0.5 sm:inline-flex"
              role="group"
              aria-label="侧边栏宽度预设"
            >
              {(
                [
                  { label: '窄', w: 340 },
                  { label: '中', w: 460 },
                  { label: '宽', w: 640 },
                ] as const
              ).map((preset) => {
                const active = Math.abs(drawerWidth - preset.w) <= 28;
                return (
                  <button
                    key={preset.label}
                    type="button"
                    onClick={() => applyWidthPreset(preset.w)}
                    title={`切换宽度至 ${preset.w}px`}
                    className={`cursor-pointer rounded-full px-1.5 py-0.5 text-[10px] font-medium transition-colors ${
                      active
                        ? 'bg-[var(--accent-indigo-soft)] text-[var(--accent-indigo)]'
                        : 'text-[var(--text-muted)] hover:text-[var(--text-primary)]'
                    }`}
                  >
                    {preset.label}
                  </button>
                );
              })}
            </div>

            <button
              type="button"
              aria-label={isExpanded ? '还原侧栏宽度' : '最大化侧栏宽度'}
              aria-pressed={isExpanded}
              title={isExpanded ? '还原宽度 (460px)' : '展开到宽屏 (68%)'}
              onClick={() => applyWidthPreset(isExpanded ? 460 : widePreset)}
              className="cursor-pointer rounded-lg p-1.5 text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            >
              {isExpanded ? <Minimize2 size={13.5} /> : <Maximize2 size={13.5} />}
            </button>

            <button
              type="button"
              aria-label="关闭侧栏"
              title="关闭右侧检视台"
              onClick={() => setInspectorOpen(false)}
              className="cursor-pointer rounded-lg p-1.5 text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            >
              <X size={14} />
            </button>
          </div>
        </div>

        {/* Row 2: Single-Row Scrollable Segmented Tab Bar */}
        <div
          className="hm-inspector-tabs shrink-0 px-2.5 py-1.5"
          style={{ borderBottom: '1px solid var(--lg-border)' }}
          role="tablist"
          aria-label="检视台标签页"
        >
          {ledgerPlugin && (
            <TabBtn
              active={inspectorTab === 'task'}
              icon={<ListChecks size={12.5} />}
              label="任务"
              badge={taskState?.steps.length || undefined}
              onClick={() => setInspectorTab('task')}
            />
          )}
          {(gitWorkspaceEnabled || gitCheckpointEnabled || hasHistoricalCheckpoints) && (
            <TabBtn
              active={inspectorTab === 'git'}
              icon={<GitBranch size={12.5} />}
              label="变更"
              badge={git?.changes.length || undefined}
              onClick={() => setInspectorTab('git')}
            />
          )}
          {(filesEnabled ||
            Boolean(inspectorFileError) ||
            Boolean(fileReadError) ||
            inspectorTab === 'files' ||
            Boolean(activePreview)) && (
            <TabBtn
              active={inspectorTab === 'files'}
              icon={<FolderTree size={12.5} />}
              label="文件"
              onClick={() => setInspectorTab('files')}
            />
          )}
          {(terminalRunnerEnabled || terminalWorkspaceEnabled) && (
            <TabBtn
              active={inspectorTab === 'terminal'}
              icon={<Terminal size={12.5} />}
              label="终端"
              badge={cmdHistory.length || undefined}
              onClick={() => setInspectorTab('terminal')}
            />
          )}
          <TabBtn
            active={inspectorTab === 'diagnostics'}
            icon={<ScrollText size={12.5} />}
            label="日志"
            badge={diagnostics.length || undefined}
            alert={errorDiagCount > 0}
            onClick={() => setInspectorTab('diagnostics')}
          />
          <TabBtn
            active={inspectorTab === 'info'}
            icon={<Info size={12.5} />}
            label="详情"
            onClick={() => setInspectorTab('info')}
          />
          {(inspectorSlotItems.length > 0 || inspectorTab === 'plugins') && (
            <TabBtn
              active={inspectorTab === 'plugins'}
              icon={<Puzzle size={12.5} />}
              label="插件"
              badge={inspectorSlotItems.length || undefined}
              onClick={() => setInspectorTab('plugins')}
            />
          )}
        </div>

        {/* Body — Full-height flex container when previewing a file so HTML/Video/SVG/Code fills 100% height */}
        <div
          className={
            inspectorTab === 'files' && activePreview
              ? 'flex min-h-0 flex-1 flex-col overflow-hidden p-2'
              : 'min-h-0 flex-1 overflow-y-auto p-3.5'
          }
        >
          {/* ─── PLUGINS TAB ──────────────────────────────────────────── */}
          {inspectorTab === 'plugins' && (
            <div className="space-y-3">
              {inspectorSlotItems.length > 1 && selectedSlotItem && (
                <select
                  aria-label="选择插件面板"
                  value={selectedSlotItem.registrationKey}
                  onChange={(event) => openPluginPanel(event.target.value)}
                  className="w-full rounded-xl border border-[var(--lg-border)] bg-[var(--bg-surface)] px-2.5 py-2 text-[12px] text-[var(--text-primary)]"
                >
                  {inspectorSlotItems.map((item) => (
                    <option key={item.registrationKey} value={item.registrationKey}>
                      {item.title ?? item.id} ({item.pluginName})
                    </option>
                  ))}
                </select>
              )}
              {selectedSlotItem ? (
                <SlotErrorBoundary
                  key={`${session.id}:${selectedSlotItem.registrationKey}`}
                  registry={slotRegistry}
                  item={selectedSlotItem}
                >
                  {isBoundTaskLedgerPanel(selectedSlotItem, ledgerPlugin)
                    ? <TaskLedgerSurface session={session} plugin={ledgerPlugin} />
                    : selectedSlotItem.render({
                        session,
                        harness: sessionHarness && {
                          id: sessionHarness.id,
                          providerInstanceId: sessionHarness.providerInstanceId,
                        },
                      })}
                </SlotErrorBoundary>
              ) : (
                <EmptyBox text="暂无已启用的插件面板" />
              )}
            </div>
          )}

          {/* ─── TASK LEDGER TAB ──────────────────────────────────────── */}
          {inspectorTab === 'task' && <TaskLedgerSurface session={session} plugin={ledgerPlugin} />}

          {/* ─── GIT CHANGES TAB ──────────────────────────────────────── */}
          {inspectorTab === 'git' && (
            <Slot
              name="inspector.diff"
              slotProps={{
                session,
                git,
                onRefresh: () => void refreshGitStatus(session.id),
              }}
              fallback={
                <div className="space-y-3">
                  {/* Action Strip */}
                  <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--lg-border)] bg-[var(--bg-surface)] px-3 py-2">
                    <div className="flex min-w-0 items-center gap-2 text-[12px]">
                      <GitBranch size={13.5} className="shrink-0 text-[var(--accent-indigo)]" />
                      <span className="font-mono-code truncate font-semibold text-[var(--text-primary)]">
                        {git?.isGitRepo ? git.branch || 'HEAD' : '非 Git 仓库'}
                      </span>
                      {git?.isGitRepo && (
                        <span className="rounded-full bg-[var(--accent-indigo-soft)] px-2 py-0.5 text-[10px] font-medium text-[var(--accent-indigo)] tabular-nums">
                          {git.changes.length} 处改动
                        </span>
                      )}
                    </div>
                    <div className="flex items-center gap-1">
                      {git && git.changes.length > 0 && (
                        <>
                          {parsedDiffs.length > 0 && (
                            <button
                              type="button"
                              data-testid="git-open-theater-diff"
                              title="在大屏窗口中浏览所有代码改动 Diff"
                              onClick={() => setTheaterDiffFile(parsedDiffs[0]?.filePath ?? '')}
                              className="inline-flex cursor-pointer items-center gap-1 rounded-full border border-[var(--lg-border)] bg-[var(--bg-elevated)] px-2 py-1 text-[10.5px] font-medium text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-hover)]"
                            >
                              <Maximize2 size={10.5} className="text-[var(--accent-indigo)]" />
                              <span>大屏 Diff</span>
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() =>
                              sendPromptToComposer(
                                `请帮我代码审查当前分支 (${git.branch || 'HEAD'}) 的以下未提交改动，指出潜在 Bug、边界情况和改进建议：\n${git.changes
                                  .slice(0, 20)
                                  .map((c) => `- [${c.status}] ${c.path}`)
                                  .join('\n')}`,
                                '已生成 AI 变更审查指令 ✨',
                              )
                            }
                            className="inline-flex cursor-pointer items-center gap-1 rounded-full bg-[var(--accent-indigo-soft)] px-2.5 py-1 text-[10.5px] font-semibold text-[var(--accent-indigo)] transition-colors hover:brightness-110"
                          >
                            <Sparkles size={11} />
                            <span>AI 审查</span>
                          </button>
                          <button
                            type="button"
                            title="复制变更文件清单"
                            onClick={() =>
                              handleCopy(
                                'git-list',
                                git.changes.map((c) => `${c.status}: ${c.path}`).join('\n'),
                                '已复制变更清单',
                              )
                            }
                            className="cursor-pointer rounded-lg p-1 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                          >
                            {copiedKey === 'git-list' ? <Check size={12.5} /> : <Copy size={12.5} />}
                          </button>
                        </>
                      )}
                      <button
                        type="button"
                        onClick={() => void refreshGitStatus(session.id)}
                        className="inline-flex cursor-pointer items-center gap-1 rounded-lg px-2 py-1 text-[11px] text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                      >
                        <RefreshCw size={11.5} />
                        <span>刷新</span>
                      </button>
                    </div>
                  </div>

                  {!git || !git.isGitRepo ? (
                    <EmptyBox text="当前目录未检测到 Git 版本库，无法展示差异。" />
                  ) : git.changes.length === 0 ? (
                    <EmptyBox text="工作区干净，暂无未提交改动。" />
                  ) : (
                    <>
                      {/* Interactive Changed Files List */}
                      <div className="overflow-hidden rounded-xl border border-[var(--lg-border)] bg-[var(--bg-surface)]">
                        {git.changes.map((c) => {
                          const { dir, base } = splitFilePath(c.path);
                          return (
                            <div
                              key={`${c.staged ? 's' : 'u'}-${c.path}`}
                              className="group flex items-center justify-between gap-2 px-3 py-2 text-[11.5px] transition-colors hover:bg-[var(--bg-hover)]"
                              style={{ borderBottom: '1px solid var(--border-hairline)' }}
                            >
                              <button
                                type="button"
                                onClick={() => {
                                  if (filesEnabled) {
                                    setInspectorTab('files');
                                    openInspectorFile(session.id, c.path);
                                  }
                                }}
                                title="点击打开源码预览"
                                className="flex min-w-0 flex-1 cursor-pointer flex-col text-left"
                              >
                                <span className="font-mono-code truncate font-medium text-[var(--text-primary)]">
                                  {base}
                                </span>
                                {dir && (
                                  <span className="font-mono-code truncate text-[10px] text-[var(--text-muted)]">
                                    {dir}
                                  </span>
                                )}
                              </button>
                              <div className="flex shrink-0 items-center gap-1">
                                <button
                                  type="button"
                                  title="让 AI 审查此文件改动"
                                  onClick={() =>
                                    sendPromptToComposer(
                                      `请重点检查 \`${c.path}\` 的最新修改，确认逻辑是否正确、有无隐患。`,
                                      `已填入 ${base} 审查指令`,
                                    )
                                  }
                                  className="hidden cursor-pointer items-center gap-0.5 rounded-md px-1.5 py-0.5 text-[10px] text-[var(--accent-indigo)] hover:bg-[var(--accent-indigo-soft)] group-hover:inline-flex"
                                >
                                  <Sparkles size={10} />
                                  审查
                                </button>
                                <span
                                  className="rounded px-1.5 py-0.5 font-mono-code text-[10px] font-semibold uppercase"
                                  style={{
                                    color:
                                      c.status === 'added' || c.status === 'untracked'
                                        ? 'var(--accent-emerald)'
                                        : c.status === 'deleted'
                                          ? 'var(--accent-rose)'
                                          : 'var(--accent-star)',
                                    backgroundColor: 'var(--bg-elevated)',
                                  }}
                                >
                                  {c.status[0]}
                                </span>
                              </div>
                            </div>
                          );
                        })}
                      </div>

                      {/* Per-File Collapsible Diff Cards */}
                      {parsedDiffs.length > 0 && (
                        <div className="space-y-2">
                          {parsedDiffs.map((section, idx) => {
                            const key = `${section.filePath}:${idx}`;
                            const isOpen = expandedDiffs[key] ?? idx < 2;
                            return (
                              <div
                                key={key}
                                className="overflow-hidden rounded-xl border border-[var(--lg-border)] bg-[var(--code-bg)]"
                              >
                                <div
                                  className="flex w-full items-center justify-between gap-2 px-3 py-2 text-left text-[11px] hover:bg-[var(--bg-hover)]"
                                  style={{ borderBottom: isOpen ? '1px solid var(--border-hairline)' : 'none' }}
                                >
                                  <button
                                    type="button"
                                    onClick={() =>
                                      setExpandedDiffs((prev) => ({ ...prev, [key]: !isOpen }))
                                    }
                                    className="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 font-mono-code font-medium text-[var(--text-primary)]"
                                  >
                                    {isOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                                    <span className="truncate">{section.filePath}</span>
                                  </button>
                                  <div className="flex shrink-0 items-center gap-1.5">
                                    <span className="flex items-center gap-1 font-mono-code text-[10px] tabular-nums">
                                      <span className="text-[var(--accent-emerald)]">+{section.added}</span>
                                      <span className="text-[var(--accent-rose)]">-{section.deleted}</span>
                                    </span>
                                    <button
                                      type="button"
                                      title="放大全屏查看此文件 Diff"
                                      onClick={() => setTheaterDiffFile(section.filePath)}
                                      className="cursor-pointer rounded p-1 text-[var(--text-muted)] hover:bg-[var(--bg-active)] hover:text-[var(--accent-indigo)]"
                                    >
                                      <Maximize2 size={11} />
                                    </button>
                                  </div>
                                </div>
                                {isOpen && (
                                  <div className="max-h-[460px] overflow-auto p-2 font-mono-code text-[11px] leading-relaxed">
                                    {section.lines.map((line, i) => {
                                      const isAdd = line.startsWith('+') && !line.startsWith('+++');
                                      const isDel = line.startsWith('-') && !line.startsWith('---');
                                      const isHunk = line.startsWith('@@');
                                      return (
                                        <div
                                          key={i}
                                          className="whitespace-pre px-1.5"
                                          style={{
                                            backgroundColor: isAdd
                                              ? 'var(--diff-add-bg)'
                                              : isDel
                                                ? 'var(--diff-del-bg)'
                                                : 'transparent',
                                            color: isAdd
                                              ? 'var(--accent-emerald)'
                                              : isDel
                                                ? 'var(--accent-rose)'
                                                : isHunk
                                                  ? 'var(--accent-indigo)'
                                                  : 'var(--text-secondary)',
                                          }}
                                        >
                                          {line || ' '}
                                        </div>
                                      );
                                    })}
                                  </div>
                                )}
                              </div>
                            );
                          })}
                        </div>
                      )}
                    </>
                  )}
                </div>
              }
            />
          )}

          {/* ─── FILES BROWSER & PREVIEW TAB ──────────────────────────── */}
          {inspectorTab === 'files' && (
            <Slot
              name="inspector.files"
              slotProps={{ session }}
              fallback={
                <div className={activePreview ? 'flex min-h-0 flex-1 flex-col gap-2 overflow-hidden' : 'space-y-3'}>
                  {(inspectorFileError || fileReadError) && (
                    <div
                      role="alert"
                      data-testid="inspector-file-error"
                      className="flex items-start justify-between gap-2 rounded-xl px-3 py-2 text-[11.5px] text-[var(--accent-rose)]"
                      style={{
                        backgroundColor: 'var(--accent-rose-soft)',
                        border: '1px solid color-mix(in srgb, var(--accent-rose) 35%, transparent)',
                      }}
                    >
                      <div className="min-w-0 space-y-0.5">
                        <p className="font-medium">{inspectorFileError?.message ?? fileReadError}</p>
                        {inspectorFileError?.path && (
                          <p className="font-mono-code truncate text-[10.5px] opacity-85">
                            {inspectorFileError.path}
                          </p>
                        )}
                      </div>
                      <button
                        type="button"
                        aria-label="关闭文件错误提示"
                        onClick={() => {
                          setFileReadError(null);
                          closeInspectorFile();
                        }}
                        className="shrink-0 cursor-pointer text-[var(--accent-rose)] hover:opacity-75"
                      >
                        <X size={13} />
                      </button>
                    </div>
                  )}

                  {!filesEnabled ? (
                    <EmptyBox text="工作区文件插件已停用，请先启用提供 workspace.files.v1 的插件后再浏览文件。" />
                  ) : activePreview ? (
                    /* Dedicated Full-Height File Preview Mode */
                    <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-xl border border-[var(--lg-border-strong)] bg-[var(--code-bg)]">
                      <div
                        className="flex shrink-0 items-center justify-between gap-1.5 bg-[var(--bg-surface)] px-2.5 py-1.5 text-[11px]"
                        style={{ borderBottom: '1px solid var(--lg-border)' }}
                      >
                        <div className="flex min-w-0 items-center gap-1.5">
                          <button
                            type="button"
                            title="返回文件列表"
                            onClick={() => {
                              setFileReadError(null);
                              closeInspectorFile();
                            }}
                            className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-full border border-[var(--lg-border)] bg-[var(--bg-elevated)] px-2 py-0.5 text-[10.5px] font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                          >
                            <FolderOpen size={11} />
                            <span>列表</span>
                          </button>
                          <span
                            title={activePreview.relativePath}
                            className="font-mono-code truncate font-semibold text-[var(--accent-indigo)]"
                          >
                            {splitFilePath(activePreview.relativePath).base}
                            {activePreview.target.line ? `:${activePreview.target.line}` : ''}
                          </span>
                        </div>

                        <div className="flex shrink-0 items-center gap-1">
                          <button
                            type="button"
                            data-testid="file-preview-expand-btn"
                            title="在大屏可自由调大小窗口中预览"
                            onClick={() => setTheaterFileOpen(true)}
                            className="inline-flex cursor-pointer items-center gap-1 rounded-md border border-[var(--lg-border)] bg-[var(--accent-indigo-soft)] px-2 py-0.5 text-[10.5px] font-semibold text-[var(--accent-indigo)] hover:brightness-110"
                          >
                            <Maximize2 size={10.5} />
                            <span>大屏</span>
                          </button>
                          <button
                            type="button"
                            title="复制文件路径"
                            onClick={() =>
                              handleCopy('preview-path', activePreview.relativePath, '已复制文件路径')
                            }
                            className="inline-flex cursor-pointer items-center rounded-md p-1 text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                          >
                            {copiedKey === 'preview-path' ? <Check size={11.5} /> : <Copy size={11.5} />}
                          </button>
                          <button
                            type="button"
                            title="引用到聊天输入框"
                            onClick={() =>
                              handleAttachFile({
                                name: splitFilePath(activePreview.relativePath).base,
                                fullPath: activePreview.target.path,
                                relativePath: activePreview.relativePath,
                                sizeBytes: activePreview.content.length,
                              })
                            }
                            className="inline-flex cursor-pointer items-center rounded-md p-1 text-[var(--accent-indigo)] hover:bg-[var(--accent-indigo-soft)]"
                          >
                            <AtSign size={11.5} />
                          </button>
                          <button
                            type="button"
                            title="让 AI 解释或审查这个文件"
                            onClick={() =>
                              sendPromptToComposer(
                                `请帮我分析 \`${activePreview.relativePath}\` 的核心职责、关键数据流以及可以优化的地方。`,
                                '已生成 AI 文件分析指令 ✨',
                              )
                            }
                            className="inline-flex cursor-pointer items-center rounded-md p-1 text-[var(--accent-indigo)] hover:bg-[var(--accent-indigo-soft)]"
                          >
                            <Sparkles size={11.5} />
                          </button>

                          {!isRichNativePreviewPath(activePreview.relativePath) &&
                            fileViewMeta &&
                            fileViewMeta.availableViewers.some((v) => v.ready && v.authorized) && (
                              <select
                                aria-label="选择文件查看器"
                                value={
                                  selectedViewerId ??
                                  fileViewMeta.resolvedInstanceId ??
                                  fileViewMeta.boundInstanceId ??
                                  ''
                                }
                                onChange={(event) => setSelectedViewerId(event.target.value || undefined)}
                                className="max-w-[110px] rounded border border-[var(--border-hairline)] bg-[var(--bg-surface)] px-1 py-0.5 text-[10px] text-[var(--text-secondary)]"
                              >
                                {fileViewMeta.availableViewers
                                  .filter((v) => v.ready && v.authorized)
                                  .map((viewer: FilePreviewViewerDto) => (
                                    <option key={viewer.instanceId} value={viewer.instanceId}>
                                      {viewer.name}
                                    </option>
                                  ))}
                              </select>
                            )}

                          <button
                            type="button"
                            aria-label="关闭文件预览"
                            onClick={() => {
                              setFileReadError(null);
                              closeInspectorFile();
                            }}
                            className="cursor-pointer rounded p-0.5 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                          >
                            <X size={13} />
                          </button>
                        </div>
                      </div>

                      {!isRichNativePreviewPath(activePreview.relativePath) &&
                        !activePreview.content &&
                        fileViewMeta &&
                        (fileViewMeta.dependencyStatus === 'unavailable' ||
                          fileViewMeta.dependencyStatus === 'unauthorized' ||
                          fileViewMeta.dependencyStatus === 'failed') && (
                          <div
                            role="status"
                            className="flex shrink-0 flex-wrap items-center justify-between gap-2 px-3 py-1.5 text-[11px] text-[var(--accent-rose)]"
                            style={{
                              backgroundColor: 'var(--accent-rose-soft)',
                              borderBottom: '1px solid color-mix(in srgb, var(--accent-rose) 28%, transparent)',
                            }}
                          >
                            <span>
                              {fileViewMeta.dependencyMessage ?? '当前文件查看器暂不可用，已回落纯文本内容。'}
                            </span>
                          </div>
                        )}

                      <FilePreviewBody
                        key={activePreview.target.path}
                        relativePath={activePreview.relativePath}
                        content={activePreview.content}
                        line={activePreview.target.line}
                        truncated={activePreview.truncated}
                        preview={pluginPreview}
                        rawUrl={daemonApi.getSessionFileRawUrl?.(session.id, activePreview.relativePath)}
                        siteUrl={daemonApi.getSessionSiteFileUrl?.(session.id, activePreview.relativePath)}
                        onOpenFile={openPreviewLink}
                        onRenderError={clearRenderedPreview}
                      />
                    </div>
                  ) : (
                    /* Fast Filterable Workspace File Browser */
                    <>
                      <div className="space-y-2">
                        <div className="flex items-center gap-2 rounded-xl border border-[var(--lg-border)] bg-[var(--bg-surface)] px-2.5 py-1.5">
                          <Search size={13} className="shrink-0 text-[var(--text-muted)]" />
                          <input
                            value={fileQuery}
                            onChange={(e) => setFileQuery(e.target.value)}
                            placeholder="快速筛选工作区文件（路径或文件名）..."
                            className="w-full bg-transparent text-[12px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none"
                          />
                          {fileQuery && (
                            <button
                              type="button"
                              aria-label="清空筛选"
                              onClick={() => setFileQuery('')}
                              className="cursor-pointer text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                            >
                              <X size={12} />
                            </button>
                          )}
                        </div>

                        <div className="flex items-center justify-between gap-2">
                          <div className="flex items-center gap-1">
                            {(
                              [
                                { id: 'all', label: '全部' },
                                { id: 'code', label: '代码' },
                                { id: 'media', label: '媒体/HTML/SVG' },
                                { id: 'style', label: '样式' },
                                { id: 'docs', label: '文档' },
                              ] as const
                            ).map((chip) => (
                              <button
                                key={chip.id}
                                type="button"
                                onClick={() => setFileFilter(chip.id)}
                                className={`cursor-pointer rounded-full px-2.5 py-0.5 text-[10.5px] font-medium transition-colors ${
                                  fileFilter === chip.id
                                    ? 'bg-[var(--accent-indigo-soft)] text-[var(--accent-indigo)]'
                                    : 'bg-[var(--bg-elevated)] text-[var(--text-muted)] hover:text-[var(--text-primary)]'
                                }`}
                              >
                                {chip.label}
                              </button>
                            ))}
                          </div>
                          <span className="font-mono-code text-[10px] text-[var(--text-muted)] tabular-nums">
                            {filteredFiles.length} 项
                          </span>
                        </div>
                      </div>

                      {filesLoading ? (
                        <div className="py-8 text-center text-[12px] text-[var(--text-muted)]">
                          <Loader2 size={15} className="mx-auto animate-spin text-[var(--accent-indigo)]" />
                        </div>
                      ) : filteredFiles.length === 0 ? (
                        <EmptyBox text="未匹配到工作区文件" />
                      ) : (
                        <div className="overflow-hidden rounded-xl border border-[var(--lg-border)] bg-[var(--bg-surface)]">
                          {filteredFiles.map((f) => {
                            const { dir, base } = splitFilePath(f.relativePath);
                            return (
                              <div
                                key={f.relativePath}
                                className="group flex items-center justify-between gap-2 px-3 py-1.5 text-[11.5px] transition-colors hover:bg-[var(--bg-hover)]"
                                style={{ borderBottom: '1px solid var(--border-hairline)' }}
                              >
                                <button
                                  type="button"
                                  onClick={() => openInspectorFile(session.id, f.relativePath)}
                                  className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 text-left"
                                >
                                  <FileCode2 size={13} className="shrink-0 text-[var(--accent-indigo)] opacity-80" />
                                  <div className="min-w-0">
                                    <div className="font-mono-code truncate font-medium text-[var(--text-primary)]">
                                      {base}
                                    </div>
                                    {dir && (
                                      <div className="font-mono-code truncate text-[10px] text-[var(--text-muted)]">
                                        {dir}
                                      </div>
                                    )}
                                  </div>
                                </button>
                                <div className="flex shrink-0 items-center gap-1">
                                  <button
                                    type="button"
                                    title="让 AI 解释此文件"
                                    onClick={() =>
                                      sendPromptToComposer(
                                        `请帮我解释 \`${f.relativePath}\` 的实现逻辑与关键导出。`,
                                        `已填入 ${base} 分析指令`,
                                      )
                                    }
                                    className="hidden cursor-pointer items-center gap-0.5 rounded-md px-1.5 py-0.5 text-[10px] text-[var(--text-secondary)] hover:bg-[var(--bg-active)] hover:text-[var(--text-primary)] group-hover:inline-flex"
                                  >
                                    <Sparkles size={10} />
                                  </button>
                                  <button
                                    type="button"
                                    title="引用此文件到输入框"
                                    onClick={() => handleAttachFile(f)}
                                    className="inline-flex shrink-0 cursor-pointer items-center gap-0.5 rounded-md px-1.5 py-0.5 text-[10.5px] text-[var(--accent-indigo)] opacity-80 hover:bg-[var(--accent-indigo-soft)] hover:opacity-100"
                                  >
                                    <AtSign size={10.5} />
                                    引用
                                  </button>
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      )}
                    </>
                  )}
                </div>
              }
            />
          )}

          {/* ─── TERMINAL RUNNER TAB ──────────────────────────────────── */}
          {inspectorTab === 'terminal' && (
            <div className="space-y-3">
              <div className="flex items-center gap-1.5 rounded-xl border border-[var(--lg-border)] bg-[var(--code-bg)] px-2.5 py-1.5">
                <span className="font-mono-code text-[12px] font-bold text-[var(--accent-indigo)]">$</span>
                <input
                  value={cmdInput}
                  onChange={(e) => {
                    setCmdInput(e.target.value);
                    setCmdCursor(-1);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      void handleRunCommand();
                    } else if (e.key === 'ArrowUp' && cmdHistory.length > 0) {
                      e.preventDefault();
                      const nextIdx = Math.min(cmdHistory.length - 1, cmdCursor + 1);
                      setCmdCursor(nextIdx);
                      setCmdInput(cmdHistory[nextIdx]?.command ?? '');
                    } else if (e.key === 'ArrowDown' && cmdCursor >= 0) {
                      e.preventDefault();
                      const nextIdx = cmdCursor - 1;
                      setCmdCursor(nextIdx);
                      setCmdInput(nextIdx < 0 ? '' : cmdHistory[nextIdx]?.command ?? '');
                    }
                  }}
                  placeholder="输入命令（↑/↓ 翻阅历史），如 git status"
                  className="font-mono-code flex-1 bg-transparent text-[11.5px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none"
                />
                <button
                  type="button"
                  disabled={cmdRunning || !cmdInput.trim()}
                  onClick={() => void handleRunCommand()}
                  className="inline-flex cursor-pointer items-center gap-1 rounded-lg px-2.5 py-1 text-[11px] font-semibold text-white disabled:opacity-40"
                  style={{ background: 'var(--action-bg)' }}
                >
                  {cmdRunning ? <Loader2 size={11.5} className="animate-spin" /> : <Play size={11.5} />}
                  <span>运行</span>
                </button>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-1.5">
                <div className="flex flex-wrap gap-1.5">
                  {[
                    'git status -sb',
                    'git diff --stat',
                    'git log -n 5 --oneline',
                    'pnpm typecheck',
                    'pnpm test',
                  ].map((preset) => (
                    <button
                      key={preset}
                      type="button"
                      disabled={cmdRunning}
                      onClick={() => void handleRunCommand(preset)}
                      className="cursor-pointer rounded-full border border-[var(--lg-border)] bg-[var(--bg-surface)] px-2.5 py-0.5 font-mono-code text-[10.5px] text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                    >
                      {preset}
                    </button>
                  ))}
                </div>
                {cmdHistory.length > 0 && (
                  <button
                    type="button"
                    onClick={() => setCmdHistory([])}
                    title="清空执行历史"
                    className="inline-flex cursor-pointer items-center gap-1 rounded-lg px-1.5 py-0.5 text-[10.5px] text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--accent-rose)]"
                  >
                    <Trash2 size={11} />
                    <span>清空</span>
                  </button>
                )}
              </div>

              {cmdHistory.length === 0 ? (
                <EmptyBox text="输入命令或点击上方快捷胶囊，在当前会话目录执行诊断；执行结果支持一键复制或发给 AI 排查。" />
              ) : (
                <div className="space-y-2.5">
                  {cmdHistory.map((res, idx) => {
                    const outputText = [res.stdout, res.stderr ? `--- stderr ---\n${res.stderr}` : '']
                      .filter(Boolean)
                      .join('\n');
                    return (
                      <div
                        key={`${res.command}-${idx}`}
                        className="overflow-hidden rounded-xl border border-[var(--lg-border)] bg-[var(--code-bg)]"
                      >
                        <div
                          className="flex flex-wrap items-center justify-between gap-2 bg-[var(--bg-surface)] px-2.5 py-1.5 font-mono-code text-[10.5px]"
                          style={{ borderBottom: '1px solid var(--border-hairline)' }}
                        >
                          <span className="truncate font-semibold text-[var(--text-primary)]">
                            $ {res.command}
                          </span>
                          <div className="flex shrink-0 items-center gap-1.5">
                            <span
                              style={{
                                color: res.exitCode === 0 ? 'var(--accent-emerald)' : 'var(--accent-rose)',
                              }}
                            >
                              exit {res.exitCode} · {res.durationMs}ms
                            </span>
                            <button
                              type="button"
                              title="重新执行"
                              disabled={cmdRunning}
                              onClick={() => void handleRunCommand(res.command)}
                              className="cursor-pointer rounded p-0.5 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                            >
                              <RotateCcw size={11} />
                            </button>
                            <button
                              type="button"
                              title="复制输出"
                              onClick={() => handleCopy(`cmd-${idx}`, outputText || '(无输出)', '已复制命令输出')}
                              className="cursor-pointer rounded p-0.5 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                            >
                              {copiedKey === `cmd-${idx}` ? <Check size={11} /> : <Copy size={11} />}
                            </button>
                            <button
                              type="button"
                              title="发给 AI 分析排查"
                              onClick={() =>
                                sendPromptToComposer(
                                  `我在工作区执行 \`${res.command}\`（exit ${res.exitCode}），输出如下，请帮我分析原因并给出修复方案：\n\`\`\`\n${(outputText || '(无输出)').slice(0, 2400)}\n\`\`\``,
                                  '已将终端输出发送至输入框 ✨',
                                )
                              }
                              className="inline-flex cursor-pointer items-center gap-0.5 rounded-md bg-[var(--accent-indigo-soft)] px-1.5 py-0.5 text-[10px] font-sans font-medium text-[var(--accent-indigo)] hover:brightness-110"
                            >
                              <Sparkles size={10} />
                              <span>AI 诊断</span>
                            </button>
                          </div>
                        </div>
                        <pre className="m-0 max-h-[240px] overflow-auto p-2.5 font-mono-code text-[11px] leading-relaxed text-[var(--text-secondary)]">
                          {outputText || '(无输出)'}
                        </pre>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}

          {/* ─── DIAGNOSTICS TAB ──────────────────────────────────────── */}
          {inspectorTab === 'diagnostics' && (
            <div className="space-y-2.5">
              {diagnostics.length > 0 && (
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-1">
                    {(
                      [
                        { id: 'all', label: `全部 (${diagnostics.length})` },
                        { id: 'error', label: `错误 (${errorDiagCount})` },
                        {
                          id: 'warn',
                          label: `警告 (${diagnostics.filter((d) => d.level === 'warn').length})`,
                        },
                      ] as const
                    ).map((f) => (
                      <button
                        key={f.id}
                        type="button"
                        onClick={() => setDiagLevel(f.id)}
                        className={`cursor-pointer rounded-full px-2.5 py-0.5 text-[10.5px] font-medium transition-colors ${
                          diagLevel === f.id
                            ? 'bg-[var(--accent-indigo-soft)] text-[var(--accent-indigo)]'
                            : 'bg-[var(--bg-elevated)] text-[var(--text-muted)] hover:text-[var(--text-primary)]'
                        }`}
                      >
                        {f.label}
                      </button>
                    ))}
                  </div>
                  <div className="flex items-center gap-1">
                    <button
                      type="button"
                      onClick={() =>
                        handleCopy(
                          'diag-all',
                          filteredDiagnostics.map((d) => `[${d.level}] ${d.stream} #${d.seq}: ${d.message}`).join('\n'),
                          '已复制筛选日志',
                        )
                      }
                      className="inline-flex cursor-pointer items-center gap-1 rounded-full border border-[var(--lg-border)] bg-[var(--bg-surface)] px-2 py-0.5 text-[10.5px] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                    >
                      {copiedKey === 'diag-all' ? <Check size={10.5} /> : <Copy size={10.5} />}
                      <span>复制</span>
                    </button>
                    {errorDiagCount > 0 && (
                      <button
                        type="button"
                        onClick={() =>
                          sendPromptToComposer(
                            `会话产生以下错误诊断日志，请帮我排查：\n\`\`\`\n${diagnostics
                              .filter((d) => d.level === 'error')
                              .slice(-10)
                              .map((d) => `[${d.stream}] ${d.message}`)
                              .join('\n')}\n\`\`\``,
                            '已将错误日志填入输入框 ✨',
                          )
                        }
                        className="inline-flex cursor-pointer items-center gap-1 rounded-full bg-[var(--accent-indigo-soft)] px-2 py-0.5 text-[10.5px] font-medium text-[var(--accent-indigo)]"
                      >
                        <Sparkles size={10.5} />
                        <span>AI 排查</span>
                      </button>
                    )}
                  </div>
                </div>
              )}

              {diagnostics.length > 5 && (
                <div className="flex items-center gap-2 rounded-xl border border-[var(--lg-border)] bg-[var(--bg-surface)] px-2.5 py-1">
                  <Search size={12} className="text-[var(--text-muted)]" />
                  <input
                    value={diagQuery}
                    onChange={(e) => setDiagQuery(e.target.value)}
                    placeholder="过滤日志关键字..."
                    className="w-full bg-transparent text-[11.5px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none"
                  />
                </div>
              )}

              {filteredDiagnostics.length === 0 ? (
                <EmptyBox
                  text={
                    diagnostics.length === 0
                      ? '暂无 CLI 诊断日志或非 JSON 启动输出。'
                      : '当前筛选条件下暂无匹配的日志条目。'
                  }
                />
              ) : (
                <div className="space-y-1.5">
                  {filteredDiagnostics.map((d) => (
                    <div
                      key={d.seq}
                      className="rounded-xl border border-[var(--lg-border)] bg-[var(--bg-surface)] px-2.5 py-2 font-mono-code text-[11px] leading-relaxed"
                      style={{
                        color:
                          d.level === 'error'
                            ? 'var(--accent-rose)'
                            : d.level === 'warn'
                              ? 'var(--accent-star)'
                              : 'var(--text-secondary)',
                      }}
                    >
                      <div className="mb-0.5 flex items-center justify-between text-[10px] text-[var(--text-muted)]">
                        <span className="uppercase">{d.stream}</span>
                        <span>#{d.seq}</span>
                      </div>
                      <div className="break-all">{d.message}</div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {/* ─── SESSION INFO & RULES TAB ─────────────────────────────── */}
          {inspectorTab === 'info' && (
            <div className="space-y-3">
              {session.usage && (
                <div className="rounded-xl border border-[var(--lg-border)] bg-[var(--bg-surface)] p-3">
                  <div className="flex items-center justify-between text-[11px]">
                    <span className="font-semibold text-[var(--text-primary)]">本会话累计 Token 用量</span>
                    <span className="font-mono-code text-[var(--accent-indigo)] tabular-nums">
                      In {formatTokenCount(session.usage.inputTokens)} · Out{' '}
                      {formatTokenCount(session.usage.outputTokens)}
                    </span>
                  </div>
                  {session.usage.costUsd !== undefined && (
                    <div className="mt-1 font-mono-code text-[10.5px] text-[var(--text-muted)]">
                      估算成本：${session.usage.costUsd.toFixed(4)}
                    </div>
                  )}
                </div>
              )}

              <div className="space-y-2.5 rounded-xl border border-[var(--lg-border)] bg-[var(--bg-surface)] p-3.5 text-[12px]">
                <MetaRow
                  label="会话 ID"
                  value={session.id}
                  mono
                  copied={copiedKey === 'meta-sid'}
                  onCopy={() => handleCopy('meta-sid', session.id, '已复制会话 ID')}
                />
                <MetaRow label="Harness 引擎" value={`${session.harnessId} (${session.harnessKind})`} />
                <MetaRow label="用户所选模型" value={session.model ?? '跟随 CLI 默认'} mono />
                <MetaRow
                  label="CLI 实际确认模型"
                  value={session.actualModel ?? '首轮调用后回传'}
                  mono
                />
                {session.modelReroutedReason && (
                  <MetaRow label="重路由原因" value={session.modelReroutedReason} />
                )}
                <MetaRow
                  label="原生会话 ID"
                  value={session.nativeSessionId ?? '首轮发送后分配'}
                  mono
                  copied={copiedKey === 'meta-native'}
                  onCopy={
                    session.nativeSessionId
                      ? () => handleCopy('meta-native', session.nativeSessionId!, '已复制原生会话 ID')
                      : undefined
                  }
                />
                <MetaRow
                  label="工作目录"
                  value={session.cwd}
                  mono
                  copied={copiedKey === 'meta-cwd'}
                  onCopy={() => handleCopy('meta-cwd', session.cwd, '已复制工作目录路径')}
                />
                {session.worktreeBranch && (
                  <MetaRow label="隔离 Worktree 分支" value={session.worktreeBranch} mono />
                )}
                <MetaRow label="事件序列游标" value={`seq #${session.lastSeq}`} mono />
              </div>

              {/* Auto-discovered Project Rules & Skills */}
              <Slot
                name="inspector.rules"
                slotProps={{ session }}
                fallback={
                  <div className="rounded-xl border border-[var(--lg-border)] bg-[var(--bg-surface)] p-3.5">
                    <div className="mb-2 flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                      <BookOpen size={12} className="text-[var(--accent-star)]" />
                      <span>工作区规则与 Skills ({instructions.length})</span>
                    </div>
                    {!rulesEnabled ? (
                      <p className="text-[11.5px] text-[var(--text-muted)]">工作区规则发现插件已停用</p>
                    ) : instructions.length === 0 ? (
                      <p className="text-[11.5px] text-[var(--text-muted)]">
                        未检测到 AGENTS.md / CLAUDE.md / Skills 目录
                      </p>
                    ) : (
                      <div className="space-y-1.5">
                        {instructions.map((ins) => (
                          <button
                            key={ins.relativePath}
                            type="button"
                            onClick={() => {
                              setInspectorTab('files');
                              openInspectorFile(session.id, ins.relativePath);
                            }}
                            className="flex w-full cursor-pointer items-center justify-between gap-2 rounded-lg bg-[var(--bg-elevated)] px-2.5 py-1.5 text-left text-[11.5px] transition-colors hover:bg-[var(--bg-hover)]"
                          >
                            <span className="font-mono-code truncate text-[var(--text-primary)]">
                              {ins.relativePath}
                            </span>
                            <span
                              className="shrink-0 rounded px-1.5 py-0.5 text-[9.5px] uppercase"
                              style={{
                                color: ins.kind === 'skill' ? 'var(--accent-indigo)' : 'var(--accent-star)',
                                backgroundColor: 'var(--bg-surface)',
                              }}
                            >
                              {ins.kind}
                            </span>
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                }
              />
            </div>
          )}
        </div>
      </aside>

      {/* Full-Size Freely Resizable File Preview Theater Modal (HTML / Video / SVG / Image / Markdown / Code) */}
      {theaterFileOpen &&
        activePreview &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            data-testid="file-preview-theater-modal"
            className="hm-dialog-backdrop fixed inset-0 z-[90] flex items-center justify-center p-2"
            onClick={() => setTheaterFileOpen(false)}
          >
            <div
              ref={theaterDialogRef}
              className="hm-dialog relative flex flex-col overflow-hidden"
              style={{
                width: theaterMaximized
                  ? '98vw'
                  : theaterSize
                    ? `${theaterSize.w}px`
                    : 'min(94vw, 1380px)',
                height: theaterMaximized
                  ? '96vh'
                  : theaterSize
                    ? `${theaterSize.h}px`
                    : '90vh',
                maxHeight: '96vh',
                maxWidth: '98vw',
              }}
              onClick={(e) => e.stopPropagation()}
            >
              <div className="hm-dialog-heading flex shrink-0 items-center justify-between gap-3 px-4 py-2">
                <div className="flex min-w-0 items-center gap-2">
                  <FileCode2 size={15} className="shrink-0 text-[var(--accent-indigo)]" />
                  <span className="font-mono-code truncate text-[13px] font-semibold text-[var(--text-primary)]">
                    {activePreview.relativePath}
                    {activePreview.target.line ? `:${activePreview.target.line}` : ''}
                  </span>
                </div>
                <div className="flex shrink-0 items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() =>
                      handleCopy('theater-path', activePreview.relativePath, '已复制文件路径')
                    }
                    className="inline-flex cursor-pointer items-center gap-1 rounded-full border border-[var(--lg-border)] bg-[var(--bg-elevated)] px-2.5 py-1 text-[11px] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                  >
                    {copiedKey === 'theater-path' ? <Check size={11.5} /> : <Copy size={11.5} />}
                    <span>复制路径</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setTheaterFileOpen(false);
                      sendPromptToComposer(
                        `请帮我分析 \`${activePreview.relativePath}\` 的核心职责、关键数据流以及可以优化的地方。`,
                        '已生成 AI 文件分析指令 ✨',
                      );
                    }}
                    className="inline-flex cursor-pointer items-center gap-1 rounded-full bg-[var(--accent-indigo-soft)] px-2.5 py-1 text-[11px] font-medium text-[var(--accent-indigo)] hover:brightness-110"
                  >
                    <Sparkles size={11.5} />
                    <span>AI 解释</span>
                  </button>
                  <button
                    type="button"
                    title={theaterMaximized ? '还原窗口大小' : '全屏铺满窗口'}
                    onClick={() => {
                      setTheaterMaximized((v) => !v);
                      setTheaterSize(null);
                    }}
                    className="inline-flex h-7 w-7 cursor-pointer items-center justify-center rounded-full text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                  >
                    {theaterMaximized ? <Minimize2 size={14} /> : <Maximize2 size={14} />}
                  </button>
                  <button
                    type="button"
                    aria-label="关闭大屏预览"
                    onClick={() => setTheaterFileOpen(false)}
                    className="inline-flex h-7 w-7 cursor-pointer items-center justify-center rounded-full text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                  >
                    <X size={15} />
                  </button>
                </div>
              </div>
              <div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-[var(--code-bg)]">
                <FilePreviewBody
                  key={`theater:${activePreview.target.path}`}
                  relativePath={activePreview.relativePath}
                  content={activePreview.content}
                  line={activePreview.target.line}
                  truncated={activePreview.truncated}
                  preview={pluginPreview}
                  rawUrl={daemonApi.getSessionFileRawUrl?.(session.id, activePreview.relativePath)}
                  siteUrl={daemonApi.getSessionSiteFileUrl?.(session.id, activePreview.relativePath)}
                  expanded
                  onOpenFile={(link) => {
                    openPreviewLink(link);
                  }}
                  onRenderError={clearRenderedPreview}
                />
              </div>
              {/* Free Resize Handles (right edge, bottom edge, bottom-right corner) */}
              <div
                onPointerDown={startTheaterResize('e')}
                title="拖动调整宽度"
                className="absolute top-12 right-0 bottom-4 z-20 w-2 cursor-ew-resize"
              />
              <div
                onPointerDown={startTheaterResize('s')}
                title="拖动调整高度"
                className="absolute right-4 bottom-0 left-4 z-20 h-2 cursor-ns-resize"
              />
              <div
                onPointerDown={startTheaterResize('se')}
                title="拖动右下角自由调整窗口大小"
                className="absolute right-0 bottom-0 z-30 flex h-5 w-5 cursor-nwse-resize items-end justify-end p-1 text-[var(--text-muted)] opacity-70 hover:opacity-100"
              >
                <span className="h-2.5 w-2.5 border-r-2 border-b-2 border-current" />
              </div>
            </div>
          </div>,
          document.body,
        )}

      {/* Full-Size Git Diff Theater Modal */}
      {theaterDiffFile !== null &&
        parsedDiffs.length > 0 &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            data-testid="git-diff-theater-modal"
            className="hm-dialog-backdrop fixed inset-0 z-[90] flex items-center justify-center p-4"
            onClick={() => setTheaterDiffFile(null)}
          >
            <div
              className="hm-dialog flex h-[90vh] w-[min(94vw,1380px)] flex-col overflow-hidden"
              onClick={(e) => e.stopPropagation()}
            >
              <div className="hm-dialog-heading flex shrink-0 items-center justify-between gap-3 px-4 py-2.5">
                <div className="flex min-w-0 items-center gap-2">
                  <GitBranch size={15} className="shrink-0 text-[var(--accent-indigo)]" />
                  <span className="text-[13px] font-semibold text-[var(--text-primary)]">
                    代码改动大屏检视
                  </span>
                  <span className="font-mono-code rounded-full bg-[var(--bg-elevated)] px-2 py-0.5 text-[10.5px] text-[var(--text-muted)]">
                    {parsedDiffs.length} 个变更文件
                  </span>
                </div>
                <button
                  type="button"
                  aria-label="关闭 Diff 大屏视图"
                  onClick={() => setTheaterDiffFile(null)}
                  className="inline-flex h-7 w-7 cursor-pointer items-center justify-center rounded-full text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                >
                  <X size={15} />
                </button>
              </div>
              <div className="flex min-h-0 flex-1 overflow-hidden">
                {/* Left File Navigation List */}
                <div className="w-[260px] shrink-0 overflow-y-auto border-r border-[var(--lg-border)] bg-[var(--bg-surface)] p-2">
                  {parsedDiffs.map((sec) => {
                    const active = (theaterDiffFile || parsedDiffs[0]?.filePath) === sec.filePath;
                    const { dir, base } = splitFilePath(sec.filePath);
                    return (
                      <button
                        key={sec.filePath}
                        type="button"
                        onClick={() => setTheaterDiffFile(sec.filePath)}
                        className={`mb-1 flex w-full cursor-pointer items-center justify-between gap-2 rounded-xl px-2.5 py-2 text-left transition-colors ${
                          active
                            ? 'bg-[var(--accent-indigo-soft)] text-[var(--text-primary)]'
                            : 'text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]'
                        }`}
                      >
                        <div className="min-w-0">
                          <div className="font-mono-code truncate text-[11.5px] font-medium">{base}</div>
                          {dir && (
                            <div className="font-mono-code truncate text-[10px] text-[var(--text-muted)]">
                              {dir}
                            </div>
                          )}
                        </div>
                        <span className="flex shrink-0 items-center gap-1 font-mono-code text-[10px] tabular-nums">
                          <span className="text-[var(--accent-emerald)]">+{sec.added}</span>
                          <span className="text-[var(--accent-rose)]">-{sec.deleted}</span>
                        </span>
                      </button>
                    );
                  })}
                </div>
                {/* Right Spacious Diff Code View */}
                <div className="min-w-0 flex-1 overflow-auto bg-[var(--code-bg)] p-3 font-mono-code text-[12px] leading-[1.65]">
                  {(() => {
                    const currentSec =
                      parsedDiffs.find((s) => s.filePath === theaterDiffFile) ?? parsedDiffs[0];
                    if (!currentSec) return null;
                    return (
                      <div>
                        <div className="mb-2 flex items-center justify-between gap-2 border-b border-[var(--border-hairline)] pb-2">
                          <span className="font-semibold text-[var(--accent-indigo)]">
                            {currentSec.filePath}
                          </span>
                          <div className="flex items-center gap-2">
                            <button
                              type="button"
                              onClick={() => {
                                setTheaterDiffFile(null);
                                if (filesEnabled) {
                                  setInspectorTab('files');
                                  openInspectorFile(session.id, currentSec.filePath);
                                  setTheaterFileOpen(true);
                                }
                              }}
                              className="cursor-pointer rounded-full border border-[var(--lg-border)] bg-[var(--bg-elevated)] px-2.5 py-0.5 text-[11px] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                            >
                              查看完整文件
                            </button>
                            <button
                              type="button"
                              onClick={() => {
                                setTheaterDiffFile(null);
                                sendPromptToComposer(
                                  `请重点检查 \`${currentSec.filePath}\` 的最新修改，确认逻辑是否正确、有无隐患。`,
                                  `已填入 ${splitFilePath(currentSec.filePath).base} 审查指令`,
                                );
                              }}
                              className="inline-flex cursor-pointer items-center gap-1 rounded-full bg-[var(--accent-indigo-soft)] px-2.5 py-0.5 text-[11px] font-medium text-[var(--accent-indigo)]"
                            >
                              <Sparkles size={11} />
                              <span>AI 审查此文件</span>
                            </button>
                          </div>
                        </div>
                        {currentSec.lines.map((line, i) => {
                          const isAdd = line.startsWith('+') && !line.startsWith('+++');
                          const isDel = line.startsWith('-') && !line.startsWith('---');
                          const isHunk = line.startsWith('@@');
                          return (
                            <div
                              key={i}
                              className="flex gap-3 whitespace-pre px-2"
                              style={{
                                backgroundColor: isAdd
                                  ? 'var(--diff-add-bg)'
                                  : isDel
                                    ? 'var(--diff-del-bg)'
                                    : isHunk
                                      ? 'color-mix(in srgb, var(--accent-indigo-soft) 55%, transparent)'
                                      : 'transparent',
                                color: isAdd
                                  ? 'var(--accent-emerald)'
                                  : isDel
                                    ? 'var(--accent-rose)'
                                    : isHunk
                                      ? 'var(--accent-indigo)'
                                      : 'var(--text-secondary)',
                              }}
                            >
                              <span className="w-8 shrink-0 select-none text-right text-[10.5px] opacity-45">
                                {i + 1}
                              </span>
                              <span>{line || ' '}</span>
                            </div>
                          );
                        })}
                      </div>
                    );
                  })()}
                </div>
              </div>
            </div>
          </div>,
          document.body,
        )}
    </div>
  );
}

function EmptyBox({ text }: { text: string }) {
  return (
    <div className="rounded-xl border border-[var(--lg-border)] bg-[var(--bg-surface)] p-4 text-center text-[12px] leading-relaxed text-[var(--text-muted)]">
      {text}
    </div>
  );
}

function TabBtn({
  active,
  icon,
  label,
  badge,
  alert,
  onClick,
}: {
  active: boolean;
  icon: React.ReactNode;
  label: string;
  badge?: number;
  alert?: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      role="tab"
      aria-selected={active}
      onClick={onClick}
      className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-full px-2.5 py-1 text-[11.5px] font-medium whitespace-nowrap transition-colors"
      style={{
        background: active ? 'var(--lg-active-grad)' : 'transparent',
        color: active ? 'var(--text-primary)' : 'var(--text-secondary)',
        border: `1px solid ${active ? 'var(--lg-border-strong)' : 'transparent'}`,
      }}
    >
      {icon}
      <span>{label}</span>
      {badge !== undefined && (
        <span
          className="rounded-full px-1.5 text-[9.5px] font-semibold tabular-nums"
          style={{
            backgroundColor: alert ? 'var(--accent-rose-soft)' : 'var(--accent-indigo-soft)',
            color: alert ? 'var(--accent-rose)' : 'var(--accent-indigo)',
          }}
        >
          {badge}
        </span>
      )}
    </button>
  );
}

function MetaRow({
  label,
  value,
  mono,
  copied,
  onCopy,
}: {
  label: string;
  value: string;
  mono?: boolean;
  copied?: boolean;
  onCopy?: () => void;
}) {
  return (
    <div className="group flex items-start justify-between gap-2">
      <div className="min-w-0">
        <div className="text-[10px] font-medium uppercase tracking-wider text-[var(--text-muted)]">
          {label}
        </div>
        <div
          className={`mt-0.5 break-all text-[12px] text-[var(--text-primary)] ${
            mono ? 'font-mono-code' : ''
          }`}
        >
          {value}
        </div>
      </div>
      {onCopy && (
        <button
          type="button"
          title={`复制${label}`}
          onClick={onCopy}
          className="mt-2 shrink-0 cursor-pointer rounded-md p-1 text-[var(--text-muted)] opacity-65 hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] hover:opacity-100"
        >
          {copied ? <Check size={12} className="text-[var(--accent-emerald)]" /> : <Copy size={12} />}
        </button>
      )}
    </div>
  );
}

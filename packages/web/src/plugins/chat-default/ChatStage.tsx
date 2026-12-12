import { FinalSendError, steeringTarget } from '@harnessmate/protocol';
import { BoundSessionSurface, useBoundSessionPlugin } from '../../slots/BoundSessionSurface';
import gliderImage from './assets/glider.webp?inline';
import blueFoldChatCss from './blue-fold-chat.css?inline';
import blueDeskChatCss from './blue-desk-room.css?inline';
import { BlueDeskCue, BlueDeskMasthead, BlueDeskTime } from './BlueDeskRoom';
import { BLUE_DESK_APPEARANCE, BLUE_FOLD_APPEARANCE, isBlueFoldAppearance, type ShellAppearance } from '../../lib/blue-fold-appearance';
import { BlueFoldNow, BlueFoldContextSummary } from './BlueFoldPresentation';
import { resolveBlueFoldContextMeter } from './blue-fold-context';
import { BlueFoldPresets } from './BlueFoldPresets';
import { prepareBlueFoldDraftInsertion, revertBlueFoldDraftInsertion, validateBlueFoldPreset, type BlueFoldDraftInsertion, type BlueFoldPreset } from './blue-fold-actions';
import { useShallow } from 'zustand/react/shallow';
import type {
  Attachment,
  CanonicalEvent,
  FailoverPolicy,
  HarnessAccountUsage,
  HarnessCommandInfo,
  HarnessInfo,
  PermissionMode,
  ReasoningEffort,
  Session,
  SessionModelPluginTools,
  SessionPluginAction,
  TerminalContextChip,
  TurnBlockRecord,
  TurnOptionValue,
  WorkspaceFileEntry,
} from '@harnessmate/protocol';
import { HarnessCommandNameSchema, ReasoningEffortSchema } from '@harnessmate/protocol';
import {
  Activity as ActivityIcon,
  AlertTriangle,
  ArrowRightLeft,
  ArrowUpRight,
  ArrowUp,
  AtSign,
  Brain,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Columns2,
  Download,
  Ellipsis,
  Eye,
  FileCode2,
  FileText,
  Focus,
  FolderGit2,
  GitBranch,
  GitFork,
  GitMerge,
  Globe,
  ImagePlus,
  ListChecks,
  Loader2,
  PanelLeft,
  PanelRight,
  Paperclip,
  RefreshCw,
  Search,
  Smartphone,
  ShieldAlert,
  ShieldCheck,
  Slash,
  Sparkles,
  Square,
  SquarePen,
  Terminal,
  Wrench,
  X,
  XCircle,
} from 'lucide-react';
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ClipboardEvent, type DragEvent } from 'react';
import { daemonApi, resolveAttachmentUrl } from '../../api/client';
import { getActiveBridge } from './transport';
import { AttachmentImage } from './AttachmentImage';
import { ChatGlider } from './ChatGlider';
import { dispatchHmUiEvent, playCrystalSfx } from '../../lib/atmosphere';
import { copyText } from '../../lib/clipboard';
import { canStartHarness, describeHarnessAvailability } from '../../lib/harness-availability';
import {
  AGY_WORKBENCH_CONTRACT,
  SESSION_ATTACHMENTS_CONTRACT,
  WORKSPACE_FILES_CONTRACT,
  isContractAvailableClientSide,
} from '../../api/peer-contracts';
import { formatPluginSummary, listPluginPanels } from '../../lib/plugin-panels';
import {
  formatTokenCount,
  PERMISSION_MODE_LABELS,
  resolveContextWindowMeter,
  resolveHarnessMeta,
  resolveHarnessOptionDescriptors,
} from '../../lib/harness-meta';
import {
  createChunkedSessionEventProjector,
  mergeTurnBlockRecords,
  type ProjectedSwitchEvent,
  type ProjectedToolCall,
  type ProjectedTurn,
} from './projector';
import {
  buildTimelineMinimapItems,
  groupTurnBlocks,
  isExtensionOrUnknownBlock,
  readTimelinePosition,
  rememberTimelinePosition,
} from './work-groups';
import { useAppStore } from './store';
import type { FileLink } from '../../lib/file-links';
import { Slot, SlotTurnProvider } from '../../slots';
import { DEFAULT_WORKBENCH_ROUTE } from '../../components/agy/native/shared/workbench-registry';
import { EntityStatusBadge } from '../../components/agy/native/shared/EntityStatusBadge';
import { NativeActivityLink } from '../../components/agy/native/shared/NativeActivityLink';
import { resolveAgyModeOptions } from '../../components/agy/native/shared/AgyAgentModePicker';
import type { WorkflowId } from '../../lib/native-client';
import { BrandIcon, HarnessBadge, inferBrandKind, StarLoomCrest } from '../../components/BrandMark';
import { UndoRevertBanner, undoCheckpointRevert } from '../../components/CheckpointControls';
import { HarnessSwitcher } from '../../components/HarnessSwitcher';
import { HtmlRenderCard } from '../../components/HtmlRenderCard';

import { MarkdownView } from '../../components/MarkdownView';
import { StudioExtension, StudioMinimap, StudioScope, StudioWorkGroup } from '../../slots/StudioSurfaces';
import { ModelPicker } from '../../components/ModelPicker';
import { FailoverInlineBanner } from '../../components/FailoverInlineBanner';
import { ComposerPendingTerminalContexts } from '../../components/TerminalContextInlineChip';
import {
  loadSavedTraitValues,
  sanitizeTraitValues,
  TraitsPicker,
} from '../../components/TraitsPicker';

const DRIVER_LABELS: Record<string, string> = {
  native_items: '原生结构化历史注入 (native_items)',
  embedded_context: '原生嵌入式资源上下文 (embedded_context)',
  sysfile_delta: '系统约束 + 增量同步通道 (sysfile_delta)',
  inline: '结构化上下文信封 (inline)',
  codex_inject_items: '原生历史注入 (native_items)',
  acp_embedded_context: 'ACP 原生资源块 (embeddedContext)',
  claude_sysfile_delta: '系统约束 + 增量同步通道',
  prompt_envelope: '结构化上下文信封',
  native_warm: '原生热记忆（零重传）',
};
const NO_ATTACHMENTS: Attachment[] = [];
const NO_TERMINAL_CHIPS: TerminalContextChip[] = [];
const NO_EVENT_CHUNKS: readonly (readonly CanonicalEvent[])[] = [];
const NO_TURN_ITEMS: TurnBlockRecord[] = [];
const TIMELINE_PAGE_SIZE = 80;

const PERMISSION_MODE_DESC: Record<string, string> = {
  plan: '只读分析与规划，不修改文件或执行命令',
  manual: '每次修改文件或运行命令前都询问确认',
  accept_edits: '自动允许编辑文件，执行命令时再询问',
  auto: '全自动执行代码修改与终端命令',
};

const CODEX_MODE_LABELS: Record<PermissionMode, { label: string; description: string }> = {
  plan: { label: '计划', description: '生成可审阅的计划 · 只读沙箱' },
  manual: { label: '执行 · 手动确认', description: '允许写入工作区 · 依 Codex 信任规则审批' },
  accept_edits: { label: '执行 · 按需审批', description: '允许写入工作区 · 由 Codex 按需请求审批' },
  auto: { label: '执行 · 自动', description: '允许写入工作区 · Codex 不弹出审批请求' },
};

function PermissionModePopover({
  value,
  modes,
  disabled,
  codex = false,
  saving = false,
  deskLayout = false,
  onChange,
}: {
  value: PermissionMode;
  modes: readonly PermissionMode[];
  disabled: boolean;
  codex?: boolean;
  saving?: boolean;
  deskLayout?: boolean;
  onChange: (mode: PermissionMode) => void;
}) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    window.addEventListener('mousedown', onDown);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('mousedown', onDown);
      window.removeEventListener('keydown', onKey);
    };
  }, [open]);

  const currentLabel = codex ? CODEX_MODE_LABELS[value].label : PERMISSION_MODE_LABELS[value]?.label ?? value;
  const deskLabel: Record<PermissionMode, string> = { plan: '计划', manual: '手动', accept_edits: '编辑', auto: '自动' };

  return (
    <div ref={rootRef} className="hm-permission-picker relative inline-flex">
      <button
        type="button"
        aria-label={codex ? `Codex 模式：${currentLabel}` : '权限模式'}
        title={codex ? `${CODEX_MODE_LABELS[value].description}。在输入框按 Shift+Tab 切换计划。` : undefined}
        aria-haspopup="listbox"
        aria-expanded={open}
        disabled={disabled}
        onClick={() => setOpen((v) => !v)}
        className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-lg px-2 text-[11px] font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:cursor-not-allowed disabled:opacity-50"
        style={{
          backgroundColor: open || (codex && value === 'plan') ? 'var(--bg-active)' : 'var(--bg-elevated)',
          border: `1px solid ${open ? 'var(--border-focus)' : 'var(--border-hairline)'}`,
        }}
      >
        {saving ? <Loader2 size={12} className="animate-spin" /> : codex && value === 'plan'
          ? <ListChecks size={12} /> : <ShieldCheck size={11.5} className="shrink-0 opacity-75" />}
        <span aria-live={codex ? 'polite' : undefined}>{saving ? '切换中…' : deskLayout ? deskLabel[value] : codex ? currentLabel : `模式: ${currentLabel}`}</span>
        <ChevronDown size={11} className="shrink-0 opacity-65" />
      </button>

      {open && (
        <div
          role="listbox"
          aria-label={codex ? 'Codex 协作模式' : '权限模式'}
          className="hm-permission-picker-popup animate-fade-up absolute bottom-full right-0 z-50 mb-1.5 w-[236px] overflow-hidden rounded-xl p-1"
          style={{
            backgroundColor: 'var(--bg-surface-solid)',
            border: '1px solid var(--border-strong)',
            boxShadow: 'var(--shadow-float)',
          }}
        >
          <div
            className="px-2.5 py-1 text-[10px] font-semibold tracking-wide text-[var(--text-muted)]"
            style={{ borderBottom: '1px solid var(--border-hairline)' }}
          >
            {codex ? 'Codex 协作模式 · 下一条消息' : '执行权限模式'}
          </div>
          <div className="mt-1 space-y-0.5">
            {modes.map((mode) => {
              const selected = mode === value;
              const label = codex ? CODEX_MODE_LABELS[mode].label : PERMISSION_MODE_LABELS[mode]?.label ?? mode;
              const description = codex ? CODEX_MODE_LABELS[mode].description : PERMISSION_MODE_DESC[mode];
              return (
                <button
                  key={mode}
                  type="button"
                  role="option"
                  aria-selected={selected}
                  onClick={() => {
                    onChange(mode);
                    setOpen(false);
                  }}
                  className="flex w-full cursor-pointer items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-[11.5px] transition-colors hover:bg-[var(--bg-hover)]"
                  style={{
                    backgroundColor: selected ? 'var(--bg-active)' : 'transparent',
                    color: selected ? 'var(--accent-indigo)' : 'var(--text-primary)',
                  }}
                >
                  <span className="min-w-0">
                    <span className="block font-medium">
                      {label}
                    </span>
                    {description && (
                      <span className="block text-[10px] text-[var(--text-muted)]">
                        {description}
                      </span>
                    )}
                  </span>
                  {selected && <Check size={12} className="shrink-0" />}
                </button>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}

function ChatSyncNotice({ message, retry, permissionDenied }: { message: string; retry: () => void; permissionDenied: boolean }) {
  return (
    <div className="mx-4 mt-2 flex shrink-0 items-center justify-between gap-2 rounded-lg bg-[var(--accent-star-soft)] px-3 py-2 text-[12px]" role="status">
      <span className="min-w-0 [overflow-wrap:anywhere]">{permissionDenied ? '聊天同步被拒绝' : '聊天同步中断，正在重试'}：{message}</span>
      <button
        type="button"
        onClick={retry}
        className="shrink-0 rounded-lg px-2 py-1 text-[var(--accent-indigo)] hover:bg-[var(--bg-hover)]"
      >
        立即重试
      </button>
    </div>
  );
}

function SessionUndoRevertBar({ sessionId }: { sessionId: string }) {
  const lastRevert = useAppStore((s) => s.lastRevertBySession[sessionId]);
  const revertCheckpoint = useAppStore((s) => s.revertCheckpoint);
  const clearLastRevert = useAppStore((s) => s.clearLastRevert);
  const [undoing, setUndoing] = useState(false);

  if (!lastRevert) return null;

  return (
    <div className="shrink-0 px-4 pt-2.5">
      <div className="mx-auto max-w-[760px]">
        <UndoRevertBanner
          revertResult={lastRevert}
          undoing={undoing}
          onUndo={async () => {
            setUndoing(true);
            try {
              await undoCheckpointRevert(sessionId, lastRevert, revertCheckpoint, clearLastRevert);
            } finally {
              setUndoing(false);
            }
          }}
          onDismiss={() => clearLastRevert(sessionId)}
        />
      </div>
    </div>
  );
}

export function ChatStage({ appearance }: { appearance?: ShellAppearance } = {}) {
  const blueFold = isBlueFoldAppearance(appearance);
  const blueDesk = appearance === BLUE_DESK_APPEARANCE;
  const [readingSessionId, setReadingSessionId] = useState<string>();
  const [deskRequestsSessionId, setDeskRequestsSessionId] = useState<string>();
  const syncIssue = useAppStore((s) => s.chatSyncIssue);
  const connected = useAppStore((s) => s.connected);
  const {
    sessions,
    harnesses,
    workspaces,
    slashCommands,
    plugins,
    pluginPermissionRevision,
    focusedTurn,
    focusTurn,
    selectedSessionId,
    eventChunks,
    events,
    turnItems,
    historyMeta,
    loadEarlierHistory,
    accountUsage,
    failoverPolicy,
    traitsByScope,
    setTraitValue,
    selectedTaskState,
    selectedContextPreview,
    selectedDraft,
    selectedAttachments,
    selectedPendingTerminalChips,
    sidebarCollapsed,
    inspectorOpen,
    setSidebarCollapsed,
    setInspectorOpen,
    setInspectorTab,
    openInspectorFile,
    openModal,
    selectSession,
    sendTurn,
    runHarnessCommand,
    runPluginAction,
    switchHarness,
    failoverSession,
    interruptSession,
    updateSession,
    forkSession,
    mergeBackSession,
    setDraftText,
    addDraftAttachment,
    removeDraftAttachment,
    removePendingTerminalChip,
    clearDraft,
    pushToast,
    isPluginEnabled,
    compositionEntries,
    compositionBindings,
    workspaceBindingsByWorkspace,
    sessionBindingsBySession,
    agyNativeWorkbenchEnabled,
    selectedNativeRuntime,
    agyAuthStates,
    setNativeWorkbenchRoute,
    hydrateNativeRuntime,
    submitNativeCommand,
    dispatchNativeControl,
    loadNativeTimeline,
    loadNativeWorkflowResource,
  } = useAppStore(useShallow((state) => ({
    sessions: state.sessions,
    harnesses: state.harnesses,
    workspaces: state.workspaces,
    slashCommands: state.slashCommands,
    plugins: state.plugins,
    pluginPermissionRevision: state.pluginPermissionRevision,
    focusedTurn: state.focusedTurn,
    focusTurn: state.focusTurn,
    selectedSessionId: state.selectedSessionId,
    eventChunks: state.selectedSessionId ? state.eventChunksBySession?.[state.selectedSessionId] : undefined,
    events: state.selectedSessionId ? state.eventsBySession?.[state.selectedSessionId] : undefined,
    turnItems: state.selectedSessionId ? state.turnItemsBySession?.[state.selectedSessionId] : undefined,
    historyMeta: state.selectedSessionId ? state.historyMetaBySession?.[state.selectedSessionId] : undefined,
    loadEarlierHistory: state.loadEarlierHistory,
    accountUsage: state.accountUsage,
    failoverPolicy: state.failoverPolicy,
    traitsByScope: state.traitsByScope,
    setTraitValue: state.setTraitValue,
    selectedTaskState: state.selectedSessionId ? state.taskStateBySession[state.selectedSessionId] : undefined,
    selectedContextPreview: state.selectedSessionId ? state.contextPreviewBySession[state.selectedSessionId] : undefined,
    selectedDraft: state.selectedSessionId ? state.draftTextBySession[state.selectedSessionId] : undefined,
    selectedAttachments: state.selectedSessionId ? state.draftAttachmentsBySession[state.selectedSessionId] : undefined,
    selectedPendingTerminalChips: state.selectedSessionId ? state.pendingTerminalChipsBySession[state.selectedSessionId] : undefined,
    sidebarCollapsed: state.sidebarCollapsed,
    inspectorOpen: state.inspectorOpen,
    setSidebarCollapsed: state.setSidebarCollapsed,
    setInspectorOpen: state.setInspectorOpen,
    setInspectorTab: state.setInspectorTab,
    openInspectorFile: state.openInspectorFile,
    openModal: state.openModal,
    selectSession: state.selectSession,
    sendTurn: state.sendTurn,
    runHarnessCommand: state.runHarnessCommand,
    runPluginAction: state.runPluginAction,
    switchHarness: state.switchHarness,
    failoverSession: state.failoverSession,
    interruptSession: state.interruptSession,
    updateSession: state.updateSession,
    forkSession: state.forkSession,
    mergeBackSession: state.mergeBackSession,
    setDraftText: state.setDraftText,
    addDraftAttachment: state.addDraftAttachment,
    removeDraftAttachment: state.removeDraftAttachment,
    removePendingTerminalChip: state.removePendingTerminalChip,
    clearDraft: state.clearDraft,
    pushToast: state.pushToast,
    isPluginEnabled: state.isPluginEnabled,
    compositionEntries: state.compositionEntries,
    compositionBindings: state.compositionBindings,
    workspaceBindingsByWorkspace: state.workspaceBindingsByWorkspace,
    sessionBindingsBySession: state.sessionBindingsBySession,
    agyNativeWorkbenchEnabled: state.agyNativeWorkbenchEnabled,
    selectedNativeRuntime: state.selectedSessionId ? state.nativeRuntimeBySession[state.selectedSessionId] : undefined,
    agyAuthStates: state.agyAuthStates,
    setNativeWorkbenchRoute: state.setNativeWorkbenchRoute,
    hydrateNativeRuntime: state.hydrateNativeRuntime,
    submitNativeCommand: state.submitNativeCommand,
    dispatchNativeControl: state.dispatchNativeControl,
    loadNativeTimeline: state.loadNativeTimeline,
    loadNativeWorkflowResource: state.loadNativeWorkflowResource,
  })));

  const session = useMemo(
    () => sessions.find((s) => s.id === selectedSessionId) ?? null,
    [sessions, selectedSessionId],
  );

  const verifiedContext = useMemo(
    () => blueFold && connected ? resolveBlueFoldContextMeter(session, eventChunks) : null,
    [blueFold, connected, session, eventChunks],
  );
  const harness = useMemo(
    () => (session ? harnesses.find((h) => h.id === session.harnessId) ?? null : null),
    [harnesses, session],
  );
  useEffect(() => {
    if (!session || harness) return;
    void useAppStore.getState().refreshHarnesses?.();
  }, [session?.harnessId, harness]);

  const visibleEventChunks = useMemo(
    () => eventChunks ?? (events ? [events] : NO_EVENT_CHUNKS),
    [eventChunks, events],
  );
  const pendingSend = useRef(new Map<string, { fingerprint: string; requestId: string; expectedTurnId?: string }>());
  const visibleTurnItems = turnItems ?? NO_TURN_ITEMS;
  const taskState = selectedTaskState ?? null;
  const contextPreview = selectedContextPreview ?? null;
  const embeddedWorkbenchPlugin = useBoundSessionPlugin(AGY_WORKBENCH_CONTRACT, session);
  const embeddedWorkbenchSlot = embeddedWorkbenchPlugin?.contributes.slots?.find(
    (s) =>
      s.slot === 'session.stage.embedded' &&
      Boolean(s.ui) &&
      (!s.when?.harnessKinds?.length || (session !== null && s.when.harnessKinds.includes(session.harnessKind))),
  );
  const nativeWorkbenchActive = Boolean(
    session && embeddedWorkbenchPlugin && embeddedWorkbenchSlot,
  );
  const nativeProjection = nativeWorkbenchActive ? (selectedNativeRuntime?.projection ?? null) : null;
  const nativeSyncState = nativeWorkbenchActive ? (selectedNativeRuntime?.syncState ?? null) : null;
  const nativeCapabilities = nativeWorkbenchActive ? (selectedNativeRuntime?.capabilities ?? []) : [];
  const nativeRoute = nativeWorkbenchActive
    ? (selectedNativeRuntime?.route ?? DEFAULT_WORKBENCH_ROUTE)
    : DEFAULT_WORKBENCH_ROUTE;
  const nativeSelectedModeId = nativeWorkbenchActive
    ? (selectedNativeRuntime?.selectedModeId ?? 'normal')
    : 'normal';
  const nativeCommandSubmission = nativeWorkbenchActive
    ? (selectedNativeRuntime?.commandSubmission ?? null)
    : null;
  const nativeModeOptions = useMemo(() => {
    if (!nativeWorkbenchActive || !session) return [];
    const profileVerified =
      agyAuthStates[session.harnessId]?.phase === 'authenticated' ||
      Boolean(nativeProjection && nativeProjection.capabilitiesRevision > 0);
    return resolveAgyModeOptions(nativeCapabilities, profileVerified);
  }, [nativeWorkbenchActive, session, agyAuthStates, nativeProjection, nativeCapabilities]);
  const activeNativeMode = nativeModeOptions.find((m) => m.id === nativeSelectedModeId) ?? null;

  const stableLoadNativeTimeline = useCallback(
    (scope: { kind: 'activity' | 'agent'; id: string }, pageToken?: string | null, signal?: AbortSignal) =>
      loadNativeTimeline(selectedSessionId ?? '', scope, pageToken, signal),
    [selectedSessionId, loadNativeTimeline],
  );
  const stableLoadNativeWorkflowResource = useCallback(
    (workflowId: WorkflowId, resource: string, pageToken?: string | null, signal?: AbortSignal) =>
      loadNativeWorkflowResource(selectedSessionId ?? '', workflowId, resource, pageToken, signal),
    [selectedSessionId, loadNativeWorkflowResource],
  );

  // Only isolate legacy placeholder turns (`turn_bg`/`turn_unknown`) when a healthy live native projection replaces them
  const canIsolateNativePlaceholders = Boolean(
    nativeWorkbenchActive &&
      nativeProjection &&
      nativeSyncState?.phase === 'live' &&
      nativeProjection.activities.length > 0,
  );

  const project = useMemo(() => createChunkedSessionEventProjector(), [selectedSessionId]);
  const baseTimeline = project(
    visibleEventChunks,
    session ? { id: session.harnessId, kind: session.harnessKind } : undefined,
    { isolateNativePlaceholders: canIsolateNativePlaceholders },
  );
  const timeline = useMemo(
    () =>
      visibleTurnItems.length > 0
        ? mergeTurnBlockRecords(baseTimeline, visibleTurnItems)
        : baseTimeline,
    [baseTimeline, visibleTurnItems],
  );
  const lastPublishedDiagSigRef = useRef<string>('');
  useEffect(() => {
    const activeBridge = getActiveBridge();
    if (!activeBridge) return;
    const count = timeline.diagnostics.length;
    const lastSeq = count > 0 ? timeline.diagnostics[count - 1]!.seq : 0;
    const sig = `${selectedSessionId ?? ''}:${count}:${lastSeq}`;
    if (sig === lastPublishedDiagSigRef.current) return;
    lastPublishedDiagSigRef.current = sig;
    if (count === 0 && !selectedSessionId) return;
    void activeBridge.call('presentation.publish', { diagnostics: timeline.diagnostics.slice(-200) }).catch(() => {});
  }, [timeline.diagnostics, selectedSessionId]);
  const minimapCacheRef = useRef<{ sig: string; entries: ReturnType<typeof buildTimelineMinimapItems> }>({
    sig: '',
    entries: [],
  });
  const minimapEntries = useMemo(() => {
    if (!session) return [];
    const items = timeline.items;
    const tailItems = items.length > 80 ? items.slice(-80) : items;
    const firstItem = tailItems[0];
    const lastItem = tailItems[tailItems.length - 1];
    const lastStatus = lastItem?.kind === 'turn' ? lastItem.status : 'switch';
    const lastId = lastItem ? (lastItem.kind === 'turn' ? lastItem.turnId : `sw_${lastItem.seq}`) : '';
    const firstId = firstItem ? (firstItem.kind === 'turn' ? firstItem.turnId : `sw_${firstItem.seq}`) : '';
    const sig = `${session.id}|${session.harnessId}|${items.length}|${firstId}|${lastId}|${lastStatus}`;
    if (sig === minimapCacheRef.current.sig) {
      return minimapCacheRef.current.entries;
    }
    const next = buildTimelineMinimapItems(tailItems, {
      id: session.harnessId,
      kind: session.harnessKind,
    });
    minimapCacheRef.current = { sig, entries: next };
    return next;
  }, [timeline.items, session]);
  const contextBridgeEnabled = isPluginEnabled('core.context-bridge');
  const taskLedgerEnabled = Boolean(useBoundSessionPlugin('session.ledger.v1', session ?? null));
  const nativeCommandsEnabled = isPluginEnabled('core.harness-commands');
  const explorerEnabled = isPluginEnabled('hm.plugin.session-explorer');
  const requestViewPlugin = useBoundSessionPlugin('runtime.requests.view.v1', session ?? null);
  // Request facts are rendered by the bound request view; history is never a pending source.

  const commandCatalogKey = session ? `${session.id}:${session.harnessId}` : '';

  const traitScopeKey = session ? `${session.id}:${session.harnessId}` : '';
  const instanceTraitScopeKey = session ? `instance:${session.harnessId}` : '';
  const activeOptionDescriptors = useMemo(
    () => resolveHarnessOptionDescriptors(harness, session?.model),
    [harness, session?.model],
  );
  const effectiveTraitValues = useMemo(() => {
    if (!session) return {};
    const fromInstance = traitsByScope[instanceTraitScopeKey] ?? loadSavedTraitValues(instanceTraitScopeKey);
    const fromSession = traitsByScope[traitScopeKey] ?? loadSavedTraitValues(traitScopeKey);
    const merged: Record<string, TurnOptionValue | undefined> = {
      ...fromInstance,
      ...fromSession,
    };
    if (blueFold) {
      // V10 settings reflect the confirmed session config, not another session's persisted default.
      delete merged.reasoningEffort;
      delete merged.effort;
    }
    if (session.reasoningEffort) {
      if (activeOptionDescriptors.some((d) => d.key === 'reasoningEffort')) {
        merged.reasoningEffort = session.reasoningEffort;
      } else if (activeOptionDescriptors.some((d) => d.key === 'effort')) {
        merged.effort = session.reasoningEffort;
      }
    }
    return sanitizeTraitValues(activeOptionDescriptors, merged);
  }, [session, traitsByScope, instanceTraitScopeKey, traitScopeKey, activeOptionDescriptors, blueFold]);

  const handleTraitChange = useCallback(
    (key: string, value: TurnOptionValue | null) => {
      if (!session) return;
      setTraitValue(traitScopeKey, key, value);
      setTraitValue(instanceTraitScopeKey, key, value);
      if (key === 'reasoningEffort' || key === 'effort') {
        const parsedEffort =
          typeof value === 'string' ? ReasoningEffortSchema.safeParse(value) : null;
        void updateSession(session.id, {
          reasoningEffort: parsedEffort?.success ? parsedEffort.data : null,
        });
      }
    },
    [session, traitScopeKey, instanceTraitScopeKey, setTraitValue, updateSession],
  );

  const inputText = selectedDraft ?? '';
  const [draftInsertion, setDraftInsertion] = useState<{ sessionId: string; insertion: BlueFoldDraftInsertion }>();
  const addWorkSummaryToDraft = useCallback((sessionId: string, summary: string) => {
    const state = useAppStore.getState();
    if (state.selectedSessionId !== sessionId) return;
    const current = state.sessions.find((item) => item.id === sessionId);
    if (!current || current.status === 'archived' || current.importMode === 'mirror') return;
    const before = state.draftTextBySession[sessionId] ?? '';
    const insertion = prepareBlueFoldDraftInsertion(before, summary);
    if (insertion) {
      state.setDraftText(sessionId, insertion.before + insertion.appended);
      setDraftInsertion({ sessionId, insertion });
    }
    textareaRef.current?.focus();
  }, []);
  const attachments = selectedAttachments ?? NO_ATTACHMENTS;
  const pendingTerminalChips = selectedPendingTerminalChips ?? NO_TERMINAL_CHIPS;

  const [sending, setSending] = useState(false);
  const requestQueueSlot = requestViewPlugin?.contributes.slots?.find((slot) => slot.id === 'requests-queue' && slot.ui);
  const requestQueueKey = requestQueueSlot && requestViewPlugin
    ? `${requestViewPlugin.instanceId ?? requestViewPlugin.id}:${requestViewPlugin.runId ?? requestViewPlugin.packageDigest ?? requestViewPlugin.version}`
    : undefined;
  const [requestQueueLayout, setRequestQueueLayout] = useState<{ key: string; expanded: boolean }>();
  const queueControlsLayout = requestQueueKey !== undefined && requestQueueLayout?.key === requestQueueKey;
  const requestQueueExpanded = queueControlsLayout && requestQueueLayout.expanded;
  const [visibleHistory, setVisibleHistory] = useState<{ sessionId: string; count: number }>();
  const visibleCount = visibleHistory && visibleHistory.sessionId === selectedSessionId
    ? visibleHistory.count : TIMELINE_PAGE_SIZE;
  const firstVisible = Math.max(0, timeline.items.length - visibleCount);
  const openFile = useCallback(({ path, line }: FileLink) => {
    if (selectedSessionId) openInspectorFile(selectedSessionId, path, line);
  }, [selectedSessionId, openInspectorFile]);
  const onFailover = useCallback((targetHarnessId: string) => {
    if (selectedSessionId) void failoverSession(selectedSessionId, { targetHarnessId, retryLastFailedTurn: true });
  }, [selectedSessionId, failoverSession]);
  const [suggestion, setSuggestion] = useState<{ key: string; text: string; pluginNames: string[] }>();
  const suggestionKey = session ? JSON.stringify([session.id, session.harnessId, inputText, attachments.map(({ id }) => id)]) : '';
  const activeSuggestion = suggestion?.key === suggestionKey ? suggestion : undefined;
  const [omitHandoffFor, setOmitHandoffFor] = useState<string>();
  const handoffOmitted = Boolean(session && omitHandoffFor === `${session.id}:${session.harnessId}`);
  const [uploading, setUploading] = useState(false);
  const [draggingOver, setDraggingOver] = useState(false);
  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState('');
  const [lightboxImg, setLightboxImg] = useState<string | null>(null);
  const [commandCatalog, setCommandCatalog] = useState<{ key: string; commands: HarnessCommandInfo[];
    pluginActions: SessionPluginAction[]; modelTools: SessionModelPluginTools }>();
  const [commandOutputs, setCommandOutputs] = useState<Record<string, { command: string; output: string }>>({});

  // @file mention popover
  const [filePickerOpen, setFilePickerOpen] = useState(false);
  const [filePickerQuery, setFilePickerQuery] = useState('');
  const [filePickerItems, setFilePickerItems] = useState<WorkspaceFileEntry[]>([]);

  const scrollRef = useRef<HTMLDivElement>(null);
  const timelineContentRef = useRef<HTMLDivElement>(null);
  const previousHistoryHeight = useRef<number | null>(null);
  const followBottom = useRef(true);
  const previousSessionId = useRef<string | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const workbenchTriggerRef = useRef<HTMLButtonElement>(null);
  const pendingWorkbenchFocusRestoreRef = useRef(false);
  const [isNarrowViewport, setIsNarrowViewport] = useState<boolean>(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
    return window.matchMedia('(max-width: 768px)').matches;
  });
  const showWorkbench = nativeWorkbenchActive && nativeRoute.surface !== 'chat';
  const workbenchReplacesChat = showWorkbench && (isNarrowViewport || nativeRoute.layout === 'full');
  const showTimeline = !workbenchReplacesChat && !requestQueueExpanded;
  const workbenchProps = useMemo(() => ({
    route: nativeRoute,
    layout: nativeRoute.layout,
    surface: nativeRoute.surface,
    isNarrowViewport,
  }), [nativeRoute, isNarrowViewport]);

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const mql = window.matchMedia('(max-width: 768px)');
    const onChange = (event: MediaQueryListEvent) => setIsNarrowViewport(event.matches);
    setIsNarrowViewport(mql.matches);
    mql.addEventListener?.('change', onChange);
    return () => mql.removeEventListener?.('change', onChange);
  }, []);

  // Restore focus to the topbar trigger button once chat header remounts (including full-width -> chat close)
  useEffect(() => {
    if (nativeRoute.surface === 'chat' && pendingWorkbenchFocusRestoreRef.current) {
      if (workbenchTriggerRef.current) {
        pendingWorkbenchFocusRestoreRef.current = false;
        workbenchTriggerRef.current.focus();
      }
    }
  }, [nativeRoute.surface, nativeRoute.layout, isNarrowViewport]);

  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el || !showTimeline || (!eventChunks && !events && !historyMeta)) return;
    if (previousSessionId.current !== selectedSessionId) {
      previousSessionId.current = selectedSessionId;
      const saved = selectedSessionId ? readTimelinePosition(selectedSessionId) : null;
      followBottom.current = saved?.followBottom ?? true;
      previousHistoryHeight.current = null;
      if (saved && !saved.followBottom) {
        el.scrollTop = saved.scrollTop;
        return;
      }
    }
    if (followBottom.current) el.scrollTop = el.scrollHeight;
  }, [timeline.items, selectedSessionId, eventChunks, events, historyMeta, showTimeline]);

  useEffect(() => {
    const viewport = scrollRef.current;
    const content = timelineContentRef.current;
    if (!showTimeline || !viewport || !content || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => {
      if (followBottom.current && viewport.clientHeight) viewport.scrollTop = viewport.scrollHeight;
    });
    observer.observe(viewport);
    observer.observe(content);
    return () => observer.disconnect();
  }, [selectedSessionId, showTimeline]);

  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (showTimeline && el && !historyMeta?.loadingEarlier && previousHistoryHeight.current !== null) {
      el.scrollTop += el.scrollHeight - previousHistoryHeight.current;
      previousHistoryHeight.current = null;
    }
  }, [firstVisible, historyMeta?.earliestSeq, historyMeta?.loadingEarlier, showTimeline]);

  useEffect(() => {
    if (!showTimeline || !focusedTurn || focusedTurn.sessionId !== selectedSessionId) return;
    const viewport = scrollRef.current;
    if (!viewport) return;
    const itemTarget = focusedTurn.itemId
      ? viewport.querySelector<HTMLElement>(`[data-item-id="${CSS.escape(focusedTurn.itemId)}"]`)
      : null;
    const target = itemTarget ?? viewport.querySelector<HTMLElement>(`#${CSS.escape(`chat-turn-${focusedTurn.turnId}`)}`);
    if (!target) {
      const index = timeline.items.findIndex((item) => item.kind === 'turn' && item.turnId === focusedTurn.turnId);
      if (index >= 0 && index < firstVisible) {
        setVisibleHistory({ sessionId: selectedSessionId, count: timeline.items.length - index });
      } else if (index < 0 && historyMeta?.hasEarlier && !historyMeta.loadingEarlier) {
        previousHistoryHeight.current = scrollRef.current?.scrollHeight ?? null;
        void loadEarlierHistory(selectedSessionId);
      }
      return;
    }
    followBottom.current = false;
    viewport.scrollTop += target.getBoundingClientRect().top - viewport.getBoundingClientRect().top;
    target.focus({ preventScroll: true });
    focusTurn(null);
  }, [focusedTurn, selectedSessionId, timeline, focusTurn, firstVisible, historyMeta, loadEarlierHistory, showTimeline]);

  useEffect(() => {
    if (!selectedSessionId) return;
    let current = true;
    void daemonApi.getHarnessCommands(selectedSessionId).then((catalog) => {
      if (current) setCommandCatalog({ key: commandCatalogKey, ...catalog });
    }).catch(() => {});
    return () => { current = false; };
  }, [selectedSessionId, commandCatalogKey, session?.nativeSessionId, session?.status, plugins, pluginPermissionRevision]);

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 180)}px`;
  }, [inputText, selectedSessionId]);

  // Trigger workspace file search when @file picker is open
  const filesEnabled = useMemo(
    () =>
      isContractAvailableClientSide({
        contract: WORKSPACE_FILES_CONTRACT,
        legacyPluginId: 'core.terminal-runner',
        plugins,
        sessionBindings: session ? sessionBindingsBySession[session.id] : undefined,
        workspaceBindings: session ? workspaceBindingsByWorkspace[session.workspaceId] : undefined,
        compositionBindings,
        compositionEntries,
      }),
    [plugins, session, sessionBindingsBySession, workspaceBindingsByWorkspace, compositionBindings, compositionEntries],
  );

  useEffect(() => {
    if (!filePickerOpen || !session || !filesEnabled) {
      if (!filesEnabled) setFilePickerItems([]);
      return;
    }
    let cancelled = false;
    const timer = window.setTimeout(() => {
      void daemonApi
        .searchSessionFiles(session.id, filePickerQuery)
        .then((res) => {
          if (!cancelled) setFilePickerItems(res.files.slice(0, 14));
        })
        .catch(() => {});
    }, 100);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [filePickerOpen, filePickerQuery, session, filesEnabled]);

  const nativeCommands = nativeCommandsEnabled && commandCatalog?.key === commandCatalogKey
    ? commandCatalog.commands : [];
  const pluginActions = commandCatalog?.key === commandCatalogKey ? commandCatalog.pluginActions ?? [] : [];
  const modelTools = commandCatalog?.key === commandCatalogKey ? commandCatalog.modelTools : undefined;
  const pluginPanels = useMemo(() => listPluginPanels(plugins), [plugins]);
  const panelCommands = useMemo(() => pluginPanels.flatMap((entry) => {
    const action = entry.panel.copySummary;
    return action?.command ? [{ ...entry, command: action.command, description: action.label,
      argumentHint: undefined, pluginName: entry.panel.title }] : [];
  }), [pluginPanels]);
  // The active CLI catalog takes precedence over workflow shortcuts of the same name.
  const slashMatches = useMemo(() => {
    const trimmed = inputText.trimStart();
    if (!trimmed.startsWith('/') || trimmed.includes('\n')) return [];
    const firstToken = trimmed.slice(1).split(/\s/)[0]?.toLowerCase() ?? '';
    if (trimmed.includes(' ')) return [];
    const native = nativeCommands.map((command) => ({
      ...command, pluginId: 'core.harness-commands', pluginName: harness?.displayName ?? '原生命令',
    }));
    const nativeNames = new Set<string>(native.map(({ command }) => command));
    const actions = pluginActions.map((entry) => ({ ...entry, description: entry.reason ? `${entry.description} · ${entry.reason}` : entry.description,
      argumentHint: entry.kind === 'program' ? '<文本>' : undefined }));
    return [...native, ...[...panelCommands, ...actions, ...slashCommands].filter(({ command }) => !nativeNames.has(command))]
      .filter((c) => c.command.toLowerCase().includes(firstToken));
  }, [inputText, nativeCommands, slashCommands, panelCommands, pluginActions, harness?.displayName]);

  const promptHistoryRef = useRef<string[]>([]);
  const historyCursorRef = useRef<number>(-1);
  const codexExecutionMode = useRef(new Map<string, PermissionMode>());
  const pendingModeChanges = useRef(new Set<string>());
  const [savingModes, setSavingModes] = useState<ReadonlySet<string>>(new Set());

  useEffect(() => {
    if (session?.harnessKind === 'codex' && session.permissionMode !== 'plan') {
      codexExecutionMode.current.set(session.id, session.permissionMode);
    }
  }, [session?.id, session?.harnessKind, session?.permissionMode]);

  useEffect(() => {
    const onInsertDraft = (e: Event) => {
      const detail = (e as CustomEvent<{ text?: string; replace?: boolean }>).detail;
      if (!session || !detail?.text) return;
      const cur = useAppStore.getState().draftTextBySession[session.id] ?? '';
      const next = detail.replace || !cur.trim() ? detail.text : `${cur}\n${detail.text}`;
      setDraftText(session.id, next);
      textareaRef.current?.focus();
    };
    window.addEventListener('hm:insert-draft', onInsertDraft);
    return () => window.removeEventListener('hm:insert-draft', onInsertDraft);
  }, [session, setDraftText]);

  if (!session) {
    const welcome = syncIssue ? <ChatSyncNotice {...syncIssue} /> : (
      <AtelierWelcome
        sidebarCollapsed={sidebarCollapsed}
        onExpandSidebar={() => setSidebarCollapsed(false)}
        harnesses={harnesses}
        hasWorkspaces={workspaces.length > 0}
        onStartHarness={(harnessId) => openModal('new_session', harnessId)}
        onOpenHarnessSettings={() => openModal('harnesses')}
        onAddWorkspace={() => openModal('add_workspace')}
        onOpenPlugins={() => openModal('plugins')}
        onOpenPluginStudio={() => openModal('developer_tools' as unknown as Parameters<typeof openModal>[0])}
        onOpenUsage={() => openModal('usage')}
        onOpenPairing={() => openModal('remote_pairing')}
      />
    );
    return blueFold ? (
      <section data-hm-chat-appearance={BLUE_FOLD_APPEARANCE}
        data-hm-chat-layout={blueDesk ? BLUE_DESK_APPEARANCE : undefined}
        className="flex min-h-0 flex-1 flex-col overflow-hidden">
        <style>{blueFoldChatCss}</style>
        {welcome}
      </section>
    ) : welcome;
  }

  const isRunning = session.status === 'running' || session.status === 'awaiting_approval';
  const isCodex = session.harnessKind === 'codex';
  const savingMode = savingModes.has(session.id);
  const modeLocked = isRunning || sending || session.status === 'archived';
  const permissionModes = new Set<PermissionMode>(harness?.capabilities.permissionModes ?? ['plan', 'accept_edits', 'auto']);
  permissionModes.add(session.permissionMode);

  async function changePermissionMode(mode: PermissionMode) {
    if (!session || modeLocked || pendingModeChanges.current.has(session.id) || mode === session.permissionMode) return;
    pendingModeChanges.current.add(session.id);
    setSavingModes(new Set(pendingModeChanges.current));
    try {
      await updateSession(session.id, { permissionMode: mode });
    } catch (error) {
      pushToast({ kind: 'error', title: '模式切换失败', body: error instanceof Error ? error.message : String(error) });
    } finally {
      pendingModeChanges.current.delete(session.id);
      setSavingModes(new Set(pendingModeChanges.current));
    }
  }
  const attachmentsEnabled = isContractAvailableClientSide({
    contract: SESSION_ATTACHMENTS_CONTRACT,
    legacyPluginId: 'core.attachments',
    plugins,
    sessionBindings: session ? sessionBindingsBySession[session.id] : undefined,
    workspaceBindings: session ? workspaceBindingsByWorkspace[session.workspaceId] : undefined,
    compositionBindings,
    compositionEntries,
  });
  const commandMatch = /^\/([\w-]+)(?:\s+([\s\S]*))?$/.exec(inputText.trim());
  const typedCommand = commandMatch?.[1]?.toLowerCase();
  const commandArgs = commandMatch?.[2]?.trim() ?? '';
  const nativeCommandName = HarnessCommandNameSchema.safeParse(
    typedCommand === 'quota' ? 'usage' : typedCommand === 'plugins' ? 'plugin' : typedCommand);
  const supportsGoalControl = Boolean(
    harness?.capabilitiesV2?.nativeCommands?.includes('goal') ||
      nativeCommands.some((c) => c.command === 'goal'),
  );
  const isGoalControl =
    nativeCommandsEnabled &&
    supportsGoalControl &&
    typedCommand === 'goal' &&
    ['', 'status', 'pause', 'clear'].includes(commandArgs);
  const steerId = steeringTarget(session, visibleEventChunks);
  const canSteerActive = Boolean(steerId && !pendingTerminalChips.length &&
    (session.harnessKind !== 'codex' || !attachments.length));
  const contextMeter = blueFold ? verifiedContext : resolveContextWindowMeter(session.usage);
  const workspaceLabel = blueFold ? workspaces.find((item) => item.id === session.workspaceId)?.name : undefined;
  const v10Offline = blueFold && !connected;
  const blueFoldParametersLocked = modeLocked || !connected || session.importMode === 'mirror';
  const canUndoDraftInsertion = blueFold && draftInsertion?.sessionId === session.id &&
    revertBlueFoldDraftInsertion(inputText, draftInsertion.insertion) !== null;
  const undoDraftInsertion = () => {
    if (!draftInsertion || draftInsertion.sessionId !== session.id) return;
    const state = useAppStore.getState();
    if (state.selectedSessionId !== session.id) return;
    const next = revertBlueFoldDraftInsertion(state.draftTextBySession[session.id] ?? '', draftInsertion.insertion);
    if (next !== null) state.setDraftText(session.id, next);
    setDraftInsertion(undefined);
    textareaRef.current?.focus();
  };

  const applyBlueFoldPreset = async (preset: BlueFoldPreset, originHarnessId: string) => {
    const state = useAppStore.getState();
    const current = state.sessions.find((item) => item.id === session.id);
    if (!state.connected || state.selectedSessionId !== session.id || !current ||
      current.harnessId !== originHarnessId || current.importMode === 'mirror' ||
      current.status !== 'idle' && current.status !== 'error') {
      throw new Error('当前会话或引擎已变更，或暂不可修改。请重新选择。');
    }
    const invalid = validateBlueFoldPreset(state.harnesses.find((item) => item.id === preset.harnessId), preset);
    if (invalid) throw new Error(invalid);
    if (preset.harnessId === current.harnessId) {
      await state.updateSession(current.id, { model: preset.model, reasoningEffort: preset.effort });
    } else {
      await state.switchHarness(current.id, { targetHarnessId: preset.harnessId, targetModel: preset.model, reasoningEffort: preset.effort });
    }
  };

  const renderEngineControl = (placement: 'top' | 'bottom') => blueFold ? (
    <button type="button" className="hm-blue-fold-engine"
      disabled={blueFoldParametersLocked}
      title="切换引擎与交接配置" aria-label={`切换引擎：${harness?.displayName ?? session.harnessId}`}
      onClick={() => openModal('handoff')}>
      <BrandIcon brand={inferBrandKind({ harnessKind: session.harnessKind, harnessId: session.harnessId })} size={13} />
      <span>{harness?.displayName ?? session.harnessId}</span>
      <ChevronDown size={12} aria-hidden="true" />
    </button>
  ) : <HarnessSwitcher session={session} harnesses={harnesses} disabled={isRunning}
    placement={placement} onSwitch={(targetHarnessId) => void switchHarness(session.id, { targetHarnessId })} />;
  const composerTraits = <Slot
    name="composer.traits"
    slotProps={{ session, harness, disabled: blueFold ? blueFoldParametersLocked : isRunning,
      values: effectiveTraitValues, onChange: handleTraitChange }}
    compactErrors
    fallback={<TraitsPicker descriptors={activeOptionDescriptors} values={effectiveTraitValues}
      disabled={blueFold ? blueFoldParametersLocked : isRunning} onChange={handleTraitChange} />}
  />;

  const handleUploadFiles = async (fileList: FileList | File[]) => {
    const filesArr = Array.from(fileList);
    if (filesArr.length === 0) return;
    setUploading(true);
    try {
      for (const file of filesArr) {
        const isImage = file.type.startsWith('image/');
        const base64 = await readFileAsBase64(file);
        const { attachment } = await daemonApi.uploadAttachment(session.id, {
          name: file.name || (isImage ? `screenshot-${Date.now()}.png` : `file-${Date.now()}`),
          kind: isImage ? 'image' : 'file_ref',
          mimeType: file.type || (isImage ? 'image/png' : 'application/octet-stream'),
          dataBase64: base64,
        });
        addDraftAttachment(session.id, attachment);
      }
    } catch (err) {
      pushToast({
        kind: 'error',
        title: '添加附件失败',
        body: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setUploading(false);
    }
  };

  const handlePaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    if (!attachmentsEnabled) return;
    const files: File[] = [];
    for (const item of Array.from(e.clipboardData.items)) {
      if (item.kind === 'file') {
        const f = item.getAsFile();
        if (f) files.push(f);
      }
    }
    if (files.length > 0) {
      e.preventDefault();
      void handleUploadFiles(files);
    }
  };

  const handleDrop = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setDraggingOver(false);
    if (!attachmentsEnabled) return;
    if (e.dataTransfer.files?.length > 0) {
      void handleUploadFiles(e.dataTransfer.files);
    }
  };

  const handleInputChange = (val: string) => {
    setDraftText(session.id, val);
    historyCursorRef.current = -1;
    if (val.trim().length > 0) dispatchHmUiEvent('hm:composer-typing');
    // Open @file picker when user types "@" followed by non-space token at end
    const atMatch = val.match(/(?:^|\s)@([^\s@]*)$/);
    if (atMatch) {
      setFilePickerOpen(true);
      setFilePickerQuery(atMatch[1] ?? '');
    } else if (filePickerOpen) {
      setFilePickerOpen(false);
    }
  };

  const handlePolishDraft = () => {
    const raw = inputText.trim();
    if (!raw) return;
    playCrystalSfx('purr');
    const structured =
      raw.includes('【目标】')
        ? raw
        : `【目标】${raw}\n【要求】先分析关键边界与风险，再给出清晰可落地的实现方案与验证步骤。`;
    setDraftText(session.id, structured);
    dispatchHmUiEvent('hm:loomi-say', { mood: 'happy', text: '提示词已结构化润色完成，回车即可发送 ✨' });
    textareaRef.current?.focus();
  };

  const handleSelectMentionFile = (entry: WorkspaceFileEntry) => {
    const cleaned = inputText.replace(/(?:^|\s)@([^\s@]*)$/, (m) => (m.startsWith(' ') ? ' ' : ''));
    setDraftText(session.id, cleaned);
    setFilePickerOpen(false);
    addDraftAttachment(session.id, {
      id: `ref_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`,
      kind: 'file_ref',
      name: entry.name,
      path: entry.fullPath,
      relativePath: entry.relativePath,
      sizeBytes: entry.sizeBytes,
    });
    textareaRef.current?.focus();
  };

  const handleSend = async (suggestionChoice?: 'apply' | 'original') => {
    const trimmed = inputText.trim();
    if (v10Offline || (!trimmed && attachments.length === 0 && pendingTerminalChips.length === 0) || sending || pendingModeChanges.current.has(session.id) || (isRunning && !isGoalControl && !canSteerActive) ||
      (activeSuggestion && !suggestionChoice)) return;
    if (trimmed) {
      const hist = promptHistoryRef.current;
      if (hist[hist.length - 1] !== trimmed) {
        hist.push(trimmed);
        if (hist.length > 30) hist.shift();
      }
      historyCursorRef.current = -1;
    }
    if (
      nativeWorkbenchActive &&
      activeNativeMode &&
      activeNativeMode.id !== 'normal' &&
      activeNativeMode.capabilityId
    ) {
      if (activeNativeMode.gate !== 'available') {
        pushToast({
          kind: 'warning',
          title: `${activeNativeMode.label} 当前不可运行`,
          body: `${activeNativeMode.sourceNote} · 官方入口：${activeNativeMode.officialEntry}`,
        });
        return;
      }
      setSending(true);
      const sentAttIds = attachments.map((a) => a.id);
      const sentChipIds = pendingTerminalChips.map((c) => c.id);
      try {
        const ok = await submitNativeCommand(session.id, {
          capabilityId: activeNativeMode.capabilityId,
          actionKey: activeNativeMode.id,
          expectedBinding: nativeProjection?.binding,
          expectedCapabilitiesRevision: nativeProjection?.capabilitiesRevision,
          args: {
            prompt: trimmed,
            ...(sentAttIds.length > 0 ? { attachmentIds: sentAttIds } : {}),
            ...(sentChipIds.length > 0 ? { terminalContextIds: sentChipIds } : {}),
          },
        });
        if (ok) {
          const curState = useAppStore.getState();
          if (curState.draftTextBySession[session.id] === inputText) {
            setDraftText(session.id, '');
          }
          // Only remove attachments/chips that were actually part of this submission; preserve mid-flight additions
          for (const attId of sentAttIds) {
            removeDraftAttachment(session.id, attId);
          }
          for (const chipId of sentChipIds) {
            removePendingTerminalChip(session.id, chipId);
          }
        }
      } finally {
        setSending(false);
        textareaRef.current?.focus();
      }
      return;
    }
    const panelCommand = nativeCommands.some(({ command }) => command === typedCommand) ? undefined
      : panelCommands.find(({ command }) => command === typedCommand);
    if (panelCommand) {
      if (commandArgs || attachments.length > 0) {
        pushToast({ kind: 'warning', title: `请单独发送 /${panelCommand.command}` });
        return;
      }
      setSending(true);
      try {
        const { panel, pluginId } = panelCommand;
        const snapshot = await daemonApi.getPluginPanel(session.id, pluginId, panel.id);
        await copyText(formatPluginSummary(panel.title, snapshot));
        if (useAppStore.getState().draftTextBySession[session.id] === inputText) clearDraft(session.id);
        pushToast({ kind: 'success', title: '已复制轮次摘要' });
      } catch (err) {
        pushToast({ kind: 'error', title: '插件命令执行失败', body: err instanceof Error ? err.message : String(err) });
      } finally {
        setSending(false);
        textareaRef.current?.focus();
      }
      return;
    }
    const name = nativeCommandName;
    const isWorkflow = slashCommands.some((command) => command.command === typedCommand);
    const pluginAction = pluginActions.find(({ command }) => command === typedCommand);
    const actionCommand = pluginAction?.command ?? plugins.filter(({ enabled }) => enabled)
      .flatMap(({ contributes }) => contributes.actions ?? []).find(({ command }) => command === typedCommand)?.command;
    const nativeCommand = nativeCommandsEnabled && name.success && (!isWorkflow || nativeCommands.some((command) => command.command === name.data))
      ? name.data : undefined;
    if (actionCommand || nativeCommand) {
      if (pluginAction?.reason && !nativeCommand) {
        pushToast({ kind: 'warning', title: '当前会话无法执行插件动作', body: pluginAction.reason });
        return;
      }
      if (attachments.length > 0) {
        pushToast({ kind: 'warning', title: '请先移除附件再执行命令' });
        return;
      }
      setSending(true);
      try {
        const input = { args: commandArgs, harnessId: session.harnessId };
        const response = nativeCommand ? await runHarnessCommand(session.id, { ...input, command: nativeCommand })
          : await runPluginAction(session.id, { ...input, command: actionCommand! });
        if (useAppStore.getState().draftTextBySession[session.id] === inputText) clearDraft(session.id);
        setCommandOutputs((outputs) => ({ ...outputs,
          [session.id]: { command: trimmed, output: response.output || (actionCommand && !response.turnId ? '（空结果）' : '') },
        }));
      } catch (err) {
        pushToast({ kind: 'error', title: actionCommand ? '插件动作执行失败' : '原生命令执行失败', body: err instanceof Error ? err.message : String(err) });
      } finally {
        setSending(false);
        textareaRef.current?.focus();
      }
      return;
    }
    setSending(true);
    const prevDraftText = inputText;
    const outgoingAtts = [...attachments];
    const outgoingTerminalChips = [...pendingTerminalChips];
    const outgoingText =
      trimmed ||
      (outgoingTerminalChips.length > 0 && outgoingAtts.length === 0
        ? '请结合附带的终端报错上下文进行分析与修复。'
        : '请结合附带的图片/文件进行分析。');
    try {
      const turnAttachments = outgoingAtts.length > 0 ? outgoingAtts : undefined;
      const wantsPreview = !suggestionChoice && plugins.some((plugin) => plugin.hasRuntimeHook && isPluginEnabled(plugin.id));
      if (wantsPreview) {
        const { suggestion: proposed } = await daemonApi.previewTurnSuggestion(session.id, outgoingText, turnAttachments)
          .catch(() => ({ suggestion: null }));
        const currentDraft = useAppStore.getState();
        if ((currentDraft.draftTextBySession[session.id] ?? '') !== inputText ||
          JSON.stringify((currentDraft.draftAttachmentsBySession[session.id] ?? []).map(({ id }) => id)) !==
            JSON.stringify(outgoingAtts.map(({ id }) => id))) return;
        if (proposed) {
          setSuggestion({ ...proposed, key: suggestionKey });
          return;
        }
      }
      setSuggestion(undefined);
      setFilePickerOpen(false);
      const approved = suggestionChoice === 'apply' && activeSuggestion;
      const text = approved ? approved.text : outgoingText;
      const fingerprint = JSON.stringify([session.harnessId, text, outgoingAtts.map(a => a.id),
        outgoingTerminalChips.map(c => c.id), handoffOmitted, Boolean(approved), effectiveTraitValues]);
      const previous = pendingSend.current.get(session.id);
      const attempt = previous?.fingerprint === fingerprint ? previous :
        { fingerprint, requestId: crypto.randomUUID(), expectedTurnId: steerId };
      pendingSend.current.set(session.id, attempt);
      await sendTurn(session.id, text, turnAttachments, {
        requestId: attempt.requestId,
        expectedTurnId: attempt.expectedTurnId,
        omitHandoff: handoffOmitted,
        literalText: Boolean(approved),
        turnOptions:
          Object.keys(effectiveTraitValues).length > 0 ? effectiveTraitValues : undefined,
        terminalContexts: outgoingTerminalChips.length > 0 ? outgoingTerminalChips : undefined,
      });
      pendingSend.current.delete(session.id);
      if ((useAppStore.getState().draftTextBySession[session.id] ?? '') === prevDraftText) setDraftText(session.id, '');
      for (const att of outgoingAtts) removeDraftAttachment(session.id, att.id);
      for (const chip of outgoingTerminalChips) removePendingTerminalChip(session.id, chip.id);
      setOmitHandoffFor(undefined);
    } catch (err) {
      if (err instanceof FinalSendError) pendingSend.current.delete(session.id);
      pushToast({
        kind: 'error',
        title: '发送消息失败',
        body: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setSending(false);
      textareaRef.current?.focus();
    }
  };

  const handleExport = async () => {
    try {
      const { filename, markdown } = await daemonApi.exportSessionMarkdown(session.id);
      await getActiveBridge().call('files.download', { filename, text: markdown, mime: 'text/markdown;charset=utf-8' });
      pushToast({ kind: 'success', title: `已导出 ${filename}` });
    } catch (err) {
      pushToast({
        kind: 'error',
        title: '导出失败',
        body: err instanceof Error ? err.message : String(err),
      });
    }
  };

  const handleTitleSave = async () => {
    setEditingTitle(false);
    const trimmed = titleDraft.trim();
    if (trimmed && trimmed !== session.title) {
      await updateSession(session.id, { title: trimmed });
    }
  };

  const activeNativeWorkCount = nativeProjection
    ? nativeProjection.work.filter(
        (w) => w.state.kind === 'known' && (w.state.value === 'running' || w.state.value === 'waiting'),
      ).length
    : 0;
  const nativeContinuationActivities = nativeProjection
    ? nativeProjection.activities.filter(
        (act) =>
          act.origin !== 'user_turn' ||
          act.state === 'waiting_background' ||
          act.state === 'requires_action' ||
          act.state === 'reconciling',
      )
    : [];
  const byReasoningOption = (item: { key: string }) => item.key === 'reasoningEffort' || item.key === 'effort';
  const primaryThinkingOptions = blueFold ? activeOptionDescriptors.filter(byReasoningOption) : [];
  const advancedComposerTraits = blueFold ? <Slot
    name="composer.traits"
    slotProps={{ session, harness, disabled: blueFoldParametersLocked,
      values: effectiveTraitValues, onChange: handleTraitChange }}
    compactErrors
    fallback={<TraitsPicker descriptors={activeOptionDescriptors.filter((item) => !byReasoningOption(item))}
      values={effectiveTraitValues} disabled={blueFoldParametersLocked} onChange={handleTraitChange} />}
  /> : null;
  const quickComposerTools = (
      <div className="flex flex-wrap items-center gap-1.5">
              {[
                { label: '/review 评审', text: '/review 请检查当前工作区改动与潜在边界问题' },
                { label: '/explain 架构', text: '/explain 概括当前核心模块架构与数据流' },
                { label: '/test 回归', text: '/test 运行测试并定位失败原因' },
              ].map((chip) => (
                <button
                  key={chip.label}
                  type="button"
                  disabled={isRunning}
                  onClick={() => {
                    playCrystalSfx('tap');
                    setDraftText(session.id, chip.text);
                    textareaRef.current?.focus();
                  }}
                  className="hm-liquid-pill cursor-pointer rounded-full px-2.5 py-0.5 text-[10.5px] font-medium text-[var(--text-secondary)] transition-all hover:text-[var(--text-primary)] disabled:opacity-40"
                >
                  {chip.label}
                </button>
              ))}
              <button
                type="button"
                onClick={() => {
                  playCrystalSfx('tap');
                  dispatchHmUiEvent('hm:toggle-widget', { id: 'note' });
                }}
                className="hm-liquid-pill cursor-pointer rounded-full px-2.5 py-0.5 text-[10.5px] font-medium text-[var(--text-secondary)] transition-all hover:text-[var(--text-primary)]"
              >
                📝 便签片段
              </button>
              {inputText.trim().length > 0 && (
                <span className="font-mono-code text-[10.5px] text-[var(--text-muted)]">
                  ~{Math.ceil(inputText.trim().length * 0.7)} tok
                </span>
              )}
            </div>
  );
  const composerStatus = (
      <ChatGlider
              key={session.id}
              session={session}
              engineName={harness?.displayName ?? session.harnessId}
              contextMeter={contextMeter}
              onOpenUsage={() => openModal('usage')}
            />
  );
  const composerActions = <>
    <Slot
                  name="composer.actions"
                  slotProps={{ session, isRunning, hasNativeContext: Boolean(session.nativeSessionId),
                    hasDraft: Boolean(inputText.trim() || attachments.length || pendingTerminalChips.length), nativeCommandsEnabled }}
                  compactErrors
                />

                {modelTools && modelTools.count > 0 && <span role="status" className="ml-auto text-[10.5px] text-[var(--text-muted)]" title={
                  modelTools.status === 'connected' ? '当前 CLI 已查询插件工具列表'
                    : modelTools.status === 'next_turn' ? '下次发送消息时更新会话工具'
                    : modelTools.status === 'unsupported' ? '当前 CLI 会话未接受插件工具连接'
                    : '已配置会话连接，等待 CLI 查询工具列表'}>
                  {modelTools.count} 工具{modelTools.status === 'unsupported' ? '(不可用)' : modelTools.status === 'next_turn' ? '(待接入)' : ''}
                </span>}
  </>;
  const titleControl = editingTitle ? (
              <input
                value={titleDraft}
                onChange={(e) => setTitleDraft(e.target.value)}
                onBlur={() => void handleTitleSave()}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') void handleTitleSave();
                  if (e.key === 'Escape') setEditingTitle(false);
                }}
                autoFocus
                className="w-[220px] max-w-full rounded-md px-2 py-0.5 text-[13.5px] font-medium text-[var(--text-primary)] focus:outline-none"
                style={{
                  backgroundColor: 'var(--bg-elevated)',
                  border: '1px solid var(--border-focus)',
                }}
              />
            ) : (
              <Slot
                name="session.header.title"
                slotProps={{
                  session,
                  onRename: () => {
                    setTitleDraft(session.title);
                    setEditingTitle(true);
                  },
                }}
                compactErrors
                fallback={
                  <button
                    type="button"
                    onClick={() => {
                      setTitleDraft(session.title);
                      setEditingTitle(true);
                    }}
                    title="点击重命名会话"
                    className="hm-session-heading-title cursor-pointer truncate text-[13.5px] font-medium tracking-tight text-[var(--text-primary)] hover:underline"
                  >
                    {session.title}
                  </button>
                }
              />
            );
  const legacyHeaderActions = <div className="hm-chat-actions app-no-drag flex min-w-0 items-center gap-1.5">
            {nativeWorkbenchActive && (
              <button
                ref={workbenchTriggerRef}
                type="button"
                data-testid="agy-runtime-topbar-trigger"
                aria-expanded={nativeRoute.surface !== 'chat'}
                onClick={() =>
                  setNativeWorkbenchRoute(session.id, {
                    surface: nativeRoute.surface === 'chat' ? 'runtime' : 'chat',
                  })
                }
                title="打开或收起 AGY 原生工作台（切换视图不会停止 AGY）"
                className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg px-2 py-1 text-[11.5px] font-medium transition-colors hover:bg-[var(--bg-hover)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--border-focus)]"
                style={{
                  backgroundColor:
                    nativeRoute.surface !== 'chat' ? 'var(--bg-active)' : 'var(--bg-surface)',
                  color:
                    nativeRoute.surface !== 'chat'
                      ? 'var(--accent-indigo)'
                      : 'var(--text-secondary)',
                  border: `1px solid ${
                    nativeRoute.surface !== 'chat' ? 'var(--border-focus)' : 'var(--border-hairline)'
                  }`,
                }}
              >
                <ActivityIcon size={13} className="text-[var(--accent-indigo)]" aria-hidden="true" />
                <span className="hidden sm:inline">AGY 工作台</span>
                {nativeProjection && (
                  <EntityStatusBadge kind="runtime" status={nativeProjection.status} compact />
                )}
                {activeNativeWorkCount > 0 && (
                  <span className="font-mono-code text-[10px] text-[var(--accent-indigo)]">
                    {activeNativeWorkCount} 运行
                  </span>
                )}
                {session.pendingApprovalCount > 0 && (
                  <span className="rounded-full bg-[var(--accent-star-soft)] px-1.5 py-0.2 font-mono-code text-[10px] font-semibold text-[var(--accent-star)]">
                    {session.pendingApprovalCount}
                  </span>
                )}
              </button>
            )}

            {!blueFold && contextMeter && (
              <button
                type="button"
                onClick={() => openModal('usage')}
                title={
                  `上下文窗口占用 ${contextMeter.usagePercent}% (${formatTokenCount(contextMeter.usedTokens)} / ${formatTokenCount(contextMeter.maxTokens)})${contextMeter.isEstimated ? ' · 估算' : ''}` +
                  (contextMeter.cacheHitRate !== null ? ` · Prompt Cache 命中 ${contextMeter.cacheHitRate}%` : '') +
                  (contextMeter.level === 'critical'
                    ? ' · 建议立即 /compact 或开启新会话'
                    : contextMeter.level === 'warning'
                      ? ' · 上下文接近高位'
                      : '')
                }
                className="hidden cursor-pointer items-center gap-1.5 rounded-full px-2.5 py-1 font-mono-code text-[10.5px] transition-colors hover:bg-[var(--bg-hover)] xl:flex"
                style={{
                  backgroundColor:
                    contextMeter.level === 'critical'
                      ? 'var(--accent-rose-soft)'
                      : contextMeter.level === 'warning'
                        ? 'var(--accent-star-soft)'
                        : 'var(--bg-surface)',
                  color:
                    contextMeter.level === 'critical'
                      ? 'var(--accent-rose)'
                      : contextMeter.level === 'warning'
                        ? 'var(--accent-star)'
                        : 'var(--text-muted)',
                  border: `1px solid ${
                    contextMeter.level === 'critical'
                      ? 'color-mix(in srgb, var(--accent-rose) 35%, transparent)'
                      : contextMeter.level === 'warning'
                        ? 'color-mix(in srgb, var(--accent-star) 35%, transparent)'
                        : 'var(--border-hairline)'
                  }`,
                }}
              >
                <span>
                  {formatTokenCount(contextMeter.usedTokens)}/{formatTokenCount(contextMeter.maxTokens)} · {contextMeter.usagePercent}%
                </span>
                {contextMeter.cacheHitRate !== null && (
                  <span style={{ color: 'var(--accent-emerald)' }}>
                    Cache {contextMeter.cacheHitRate}%
                  </span>
                )}
                {session.usage?.costUsd !== undefined && session.usage.costUsd > 0 && (
                  <span className="text-[var(--accent-star)]">
                    ${session.usage.costUsd.toFixed(3)}
                  </span>
                )}
              </button>
            )}

            {taskLedgerEnabled && (
              <button
                type="button"
                onClick={() => {
                  setInspectorTab('task');
                  setInspectorOpen(true);
                }}
                title="查看与编辑任务状态账本（已同步至 .harnessmate/task-ledger.md）"
                className="inline-flex cursor-pointer items-center gap-1 rounded-lg px-2 py-1.5 text-[11.5px] text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                style={{ border: '1px solid var(--border-hairline)' }}
              >
                <ListChecks size={13} className="text-[var(--accent-indigo)]" />
                <span className="hidden lg:inline">任务账本</span>
                {taskState && taskState.steps.length > 0 && (
                  <span className="font-mono-code text-[10px] text-[var(--accent-emerald)]">
                    {taskState.steps.filter((s) => s.status === 'done').length}/{taskState.steps.length}
                  </span>
                )}
              </button>
            )}

            {explorerEnabled && (
              <>
                <button
                  type="button"
                  disabled={isRunning}
                  onClick={() => void forkSession(session.id, {})}
                  title="从此会话当前进度创建分叉子会话（优先原生分叉，不支持则便携降级）"
                  className="inline-flex cursor-pointer items-center gap-1 rounded-lg px-2 py-1.5 text-[11.5px] text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-40"
                  style={{ border: '1px solid var(--border-hairline)' }}
                >
                  <GitFork size={13} />
                  <span className="hidden lg:inline">分叉</span>
                </button>
                {session.parentSessionId && (
                  <button
                    type="button"
                    disabled={isRunning}
                    onClick={() => void mergeBackSession(session.id, {})}
                    title="提炼分叉增量结论 (fork_delta_summary) 并合并回父会话"
                    className="inline-flex cursor-pointer items-center gap-1 rounded-lg px-2 py-1.5 text-[11.5px] text-[var(--accent-indigo)] transition-colors hover:bg-[var(--bg-hover)] disabled:opacity-40"
                    style={{ border: '1px solid var(--border-focus)' }}
                  >
                    <GitMerge size={13} />
                    <span className="hidden lg:inline">合并回父会话</span>
                  </button>
                )}
              </>
            )}

            <button
              type="button"
              onClick={() => openModal('handoff')}
              title="切换执行引擎或分支为独立新会话"
              className="inline-flex cursor-pointer items-center gap-1 rounded-lg px-2 py-1.5 text-[11.5px] text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              style={{ border: '1px solid var(--border-hairline)' }}
            >
              <ArrowRightLeft size={13} />
              <span className="hidden md:inline">交接</span>
            </button>

            <button
              type="button"
              onClick={() => void handleExport()}
              title="导出会话为 Markdown"
              className="inline-flex cursor-pointer items-center rounded-lg p-1.5 text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              style={{ border: '1px solid var(--border-hairline)' }}
            >
              <Download size={13.5} />
            </button>

            <button
              type="button"
              data-testid="chat-inspector-toggle"
              onClick={() => {
                const targetOpen = !inspectorOpen;
                void Promise.resolve(setInspectorOpen(targetOpen) as unknown)
                  .then((res) => {
                    if (res && typeof res === 'object' && 'ok' in res && !(res as { ok?: boolean }).ok) {
                      dispatchHmUiEvent('hm:toggle-inspector', { open: targetOpen });
                    }
                  })
                  .catch(() => {
                    dispatchHmUiEvent('hm:toggle-inspector', { open: targetOpen });
                  });
              }}
              aria-label="检视" aria-expanded={inspectorOpen}
              title="切换右侧检视抽屉（变更/文件/终端/日志）"
              className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-[12px] font-medium transition-colors"
              style={{
                backgroundColor: inspectorOpen ? 'var(--bg-active)' : 'transparent',
                color: inspectorOpen ? 'var(--accent-indigo)' : 'var(--text-secondary)',
                border: `1px solid ${inspectorOpen ? 'var(--border-focus)' : 'var(--border-hairline)'}`,
              }}
            >
              <PanelRight size={14} />
              <span className="hidden sm:inline">检视</span>
            </button>
          </div>;
  const deskReading = blueDesk && readingSessionId === session.id;
  const deskRequestsShown = blueDesk && (deskRequestsSessionId === session.id || requestQueueExpanded);
  const openDeskInspector = (tab: 'files' | 'git' | 'task') => {
    setInspectorTab(tab);
    setInspectorOpen(true);
  };
  const deskMastActions = <>
    <button type="button" title="在检视台审查实际 Git 变更" onClick={() => openDeskInspector('git')}>
      <GitBranch size={13} aria-hidden="true" /><span className="hm-v10-review-text">审查</span>
    </button>
    <button type="button" data-testid="chat-inspector-toggle" aria-label="检视" aria-expanded={inspectorOpen}
      title="打开或关闭会话检视台" onClick={() => {
        const next = !inspectorOpen;
        void Promise.resolve(setInspectorOpen(next) as unknown)
          .then((result) => {
            if (result && typeof result === 'object' && 'ok' in result && !result.ok) {
              dispatchHmUiEvent('hm:toggle-inspector', { open: next });
            }
          }).catch(() => dispatchHmUiEvent('hm:toggle-inspector', { open: next }));
      }}><PanelRight size={14} aria-hidden="true" /></button>
    <button type="button" aria-label="分屏" title="用现有分屏对照会话"
      onClick={() => dispatchHmUiEvent('hm:toggle-split')}><Columns2 size={14} aria-hidden="true" /></button>
    <button type="button" aria-label="专注阅读" title="专注阅读，暂时收起输入框" aria-pressed={deskReading}
      onClick={() => setReadingSessionId(deskReading ? undefined : session.id)}><Focus size={14} aria-hidden="true" /></button>
    <details className="hm-v10-room-menu">
      <summary title="会话操作" aria-label="会话操作"><Ellipsis size={16} aria-hidden="true" /></summary>
      <div className="hm-v10-room-menu-panel">{legacyHeaderActions}</div>
    </details>
  </>;

  return (
    <div data-hm-chat-appearance={blueFold ? BLUE_FOLD_APPEARANCE : undefined}
      data-hm-chat-layout={blueDesk ? BLUE_DESK_APPEARANCE : undefined}
      data-testid={blueDesk ? 'blue-desk-room' : undefined}
      data-reading={deskReading ? 'true' : undefined}
      className="flex h-full min-h-0 min-w-0 flex-1 overflow-hidden">
      {blueFold && <style>{blueFoldChatCss}</style>}
      {blueDesk && <style>{blueDeskChatCss}</style>}
      <div
        className={`hm-conversation h-full min-h-0 min-w-0 flex-1 flex-col ${workbenchReplacesChat ? 'hidden' : 'flex'}`}
      >
        {blueDesk ? <BlueDeskMasthead session={session} workspace={workspaceLabel ?? '工作区'}
          heading={titleControl} actions={deskMastActions} connected={connected} /> : <header
          className="hm-conversation-bar app-drag flex h-[54px] shrink-0 items-center justify-between gap-2 px-4"
          style={{
            borderBottom: '1px solid var(--border-hairline)',
            backgroundColor: 'var(--bg-glass)',
            backdropFilter: 'blur(14px)',
          }}
        >
          <div className="hm-chat-identity app-no-drag flex min-w-0 items-center gap-2">
            {sidebarCollapsed && !blueFold && (
              <button
                type="button"
                onClick={() => setSidebarCollapsed(false)}
                title="展开侧边栏"
                className="cursor-pointer rounded-lg p-1.5 text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
              >
                <PanelLeft size={16} />
              </button>
            )}

            {renderEngineControl('bottom')}

            <div className={blueFold ? 'hm-blue-fold-heading min-w-0' : 'contents'}>
              {blueFold && <div className="hm-blue-fold-breadcrumb">
                <span>工作台</span><span aria-hidden="true">/</span><span>{workspaceLabel ?? '会话'}</span>
              </div>}
            {titleControl}

            </div>

            {/* Verified Active Model Badge (prevents silent model mismatch!) */}
            {session.actualModel && (
              <span
                title={
                  session.modelReroutedReason
                    ? `模型发生重路由: ${session.modelReroutedReason}`
                    : `CLI 后台已确认实际运行模型: ${session.actualModel}`
                }
                className="hidden items-center gap-1 rounded-full px-2 py-0.5 font-mono-code text-[10.5px] lg:inline-flex"
                style={{
                  backgroundColor: session.modelReroutedReason
                    ? 'var(--accent-star-soft)'
                    : 'var(--accent-emerald-soft)',
                  color: session.modelReroutedReason
                    ? 'var(--accent-star)'
                    : 'var(--accent-emerald)',
                  border: '1px solid color-mix(in srgb, currentColor 22%, transparent)',
                }}
              >
                {session.modelReroutedReason ? (
                  <AlertTriangle size={10.5} />
                ) : (
                  <BrandIcon
                    brand={inferBrandKind({
                      model: session.actualModel,
                      harnessKind: session.harnessKind,
                      harnessId: session.harnessId,
                    })}
                    size={11.5}
                  />
                )}
                <span className="max-w-[160px] truncate">{session.actualModel}</span>
              </span>
            )}

            {session.worktreeBranch && (
              <span
                className="hidden items-center gap-1 rounded-md px-2 py-0.5 font-mono-code text-[10.5px] xl:inline-flex"
                style={{
                  backgroundColor: 'var(--bg-elevated)',
                  border: '1px solid var(--border-hairline)',
                  color: 'var(--text-secondary)',
                }}
              >
                <GitBranch size={11} />
                {session.worktreeBranch}
              </span>
            )}
          </div>

          {legacyHeaderActions}
        </header>}

        {blueDesk ? <BlueDeskCue session={session} connected={connected} syncing={syncIssue?.sessionId === session.id}
          showRequests={Boolean(requestQueueKey)} requestsOpen={deskRequestsShown}
          onRequests={() => {
            if (deskRequestsShown) {
              setDeskRequestsSessionId(undefined);
              if (requestQueueKey) setRequestQueueLayout({ key: requestQueueKey, expanded: false });
            } else setDeskRequestsSessionId(session.id);
          }}
          onFiles={() => openDeskInspector('files')}
          tasks={taskLedgerEnabled ? { done: taskState?.steps.filter((item) => item.status === 'done').length ?? 0, total: taskState?.steps.length ?? 0 } : undefined}
          onLedger={() => openDeskInspector('task')} /> :
          blueFold && <BlueFoldNow session={session} connected={connected} syncing={syncIssue?.sessionId === session.id} />}
        {syncIssue?.sessionId === session.id && <ChatSyncNotice {...syncIssue} />}
        {requestQueueKey && (!blueDesk || deskRequestsShown) && (
          <div
            className={`hm-v10-request-slot min-h-0 overflow-hidden ${requestQueueExpanded ? 'flex-1' : queueControlsLayout ? 'h-12 shrink-0' : 'shrink-0'}`}
            style={queueControlsLayout ? undefined : { height: `min(${requestQueueSlot?.height ?? 180}px, 30%)` }}
          >
            <BoundSessionSurface
              plugin={requestViewPlugin}
              surface="requests-queue"
              session={session}
              onAction={(action, params) => {
                if (action === 'requests.setExpanded' && typeof params.expanded === 'boolean') {
                  setRequestQueueLayout({ key: requestQueueKey, expanded: params.expanded });
                }
              }}
            />
          </div>
        )}

        <div className={`min-h-0 flex-1 flex-col overflow-hidden ${showTimeline ? 'flex' : 'hidden'}`}>
        {/* Prominent Undo Revert Banner after a checkpoint revert */}
        <SessionUndoRevertBar sessionId={session.id} />

        {/* Main Conversation Stream + Turn Minimap */}
        <StudioScope session={session}>
        <div className="flex min-h-0 flex-1 overflow-hidden">
          <div
            ref={scrollRef}
            data-testid="chat-timeline-scroll"
            aria-label={blueDesk ? '会话时间线' : undefined}
            style={{ overflowAnchor: 'none' }}
            onScroll={(event) => {
              const el = event.currentTarget;
              if (!el.clientHeight || previousSessionId.current !== session.id) return;
              const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight <= 72;
              followBottom.current = atBottom;
              rememberTimelinePosition(session.id, el.scrollTop, atBottom);
            }}
            className="min-w-0 flex-1 overflow-y-auto overflow-x-hidden px-5 py-6"
          >
            <div ref={timelineContentRef} className={`hm-v10-thread-inner mx-auto space-y-7 ${blueDesk ? 'max-w-[790px]' : 'max-w-[760px]'}`}>
              {blueFold && <h2 className="hm-blue-fold-log" lang="zh-CN">会话记录 <small lang="en">WORK LOG</small></h2>}
              {(firstVisible > 0 || historyMeta?.hasEarlier) && (
                <button
                  type="button"
                  disabled={historyMeta?.loadingEarlier}
                  className="mx-auto block cursor-pointer rounded-lg px-3 py-1.5 text-[12px] text-[var(--accent-indigo)] hover:bg-[var(--bg-hover)] disabled:opacity-50"
                  onClick={() => {
                    previousHistoryHeight.current = scrollRef.current?.scrollHeight ?? null;
                    followBottom.current = false;
                    if (firstVisible > 0) {
                      setVisibleHistory({ sessionId: session.id, count: visibleCount + TIMELINE_PAGE_SIZE });
                    } else if (historyMeta?.hasEarlier) {
                      setVisibleHistory({ sessionId: session.id, count: visibleCount + TIMELINE_PAGE_SIZE });
                      void loadEarlierHistory(session.id);
                    }
                  }}
                >
                  {historyMeta?.loadingEarlier
                    ? '正在加载更早的消息…'
                    : firstVisible > 0
                      ? `加载更早的消息（${firstVisible}${historyMeta?.hasEarlier ? '+' : ''}）`
                      : '加载更早的历史消息'}
                </button>
              )}
              {nativeWorkbenchActive && nativeContinuationActivities.length > 0 && (
                <div className="space-y-2" data-testid="native-continuation-strip">
                  {nativeContinuationActivities.map((act) => {
                    const relatedWork = act.workId
                      ? nativeProjection?.work.find((w) => w.id === act.workId) ?? null
                      : null;
                    const actPending = Object.values(nativeProjection?.receipts ?? {}).filter(
                      (receipt) => receipt.activityId === act.id && receipt.receiptState === 'pending',
                    ).length;
                    return (
                      <NativeActivityLink
                        key={act.id}
                        activity={act}
                        relatedWork={relatedWork}
                        pendingCount={actPending}
                        onOpenWorkbench={(target) =>
                          setNativeWorkbenchRoute(session.id, {
                            surface: target.agentId ? 'subagents' : 'runtime',
                            selectedActivityId: target.id,
                            selectedWorkId: target.workId ?? null,
                            selectedAgentId: target.agentId ?? null,
                          })
                        }
                      />
                    );
                  })}
                </div>
              )}

              {timeline.detachedNativeEvents && timeline.detachedNativeEvents.length > 0 && (
                <details
                  data-testid="detached-native-fallback"
                  className="rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-surface)] px-3 py-2 text-[11.5px] text-[var(--text-secondary)]"
                >
                  <summary className="cursor-pointer font-medium text-[var(--text-primary)]">
                    已隔离的旧版原生占位事件（{timeline.detachedNativeEvents.length} 条 · 点击可只读回看）
                  </summary>
                  <div className="mt-2 max-h-40 space-y-1 overflow-y-auto font-mono-code text-[10.5px]">
                    {timeline.detachedNativeEvents.map((ev) => (
                      <div key={ev.seq} className="truncate text-[var(--text-muted)]">
                        #{ev.seq} [{ev.turnId ?? 'null'}] {ev.type}:{' '}
                        {typeof ev.payload.text === 'string'
                          ? ev.payload.text
                          : JSON.stringify(ev.payload).slice(0, 120)}
                      </div>
                    ))}
                  </div>
                </details>
              )}

              {timeline.items.length === 0 ? (
                <SessionReadyPlaceholder
                  session={session}
                  blueDesk={blueDesk}
                  onQuickPrompt={(t) => setDraftText(session.id, t)}
                />
              ) : (
                timeline.items.slice(firstVisible).map((item) =>
                  item.kind === 'switch' ? (
                    <HarnessSwitchDivider
                      key={`sw_${item.seq}`}
                      event={item}
                      harnesses={harnesses}
                      onInspect={() => openModal('context_preview')}
                    />
                  ) : (
                    <TurnBlock
                      key={item.turnId}
                      session={session}
                      turn={item}
                      harnesses={harnesses}
                      accountUsage={accountUsage}
                      failoverPolicy={failoverPolicy}
                      fallbackHarnessKind={session.harnessKind}
                      fallbackHarnessId={session.harnessId}
                      blueDesk={blueDesk}
                      allowFailover={!isRunning && item.status === 'failed'}
                      onFailover={onFailover}
                      onPreviewImage={setLightboxImg}
                      onOpenFile={openFile}
                      onDraftSummary={blueFold && session.status !== 'archived' && session.importMode !== 'mirror' ? addWorkSummaryToDraft : undefined}
                    />
                  ),
                )
              )}
              <div className="h-4" />
            </div>
          </div>

          {!blueDesk && <StudioMinimap session={session} entries={minimapEntries} activeTurnId={focusedTurn?.turnId} />}
        </div>
        </StudioScope>

        {commandOutputs[session.id]?.output && (
          <section role="status" className="mx-5 mb-2 flex min-w-0 items-start gap-3 rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-surface)] px-3 py-2 text-[12px]">
            <Terminal size={14} className="mt-0.5 shrink-0 text-[var(--accent-indigo)]" />
            <div className="min-w-0 flex-1">
              <div className="truncate font-mono-code text-[var(--text-muted)]">{commandOutputs[session.id]?.command}</div>
              <div className="mt-1 max-h-36 overflow-auto whitespace-pre-wrap break-words text-[var(--text-primary)]">
                {commandOutputs[session.id]?.output}
              </div>
            </div>
            <button type="button" aria-label="关闭命令输出" className="p-1 text-[var(--text-muted)]"
              onClick={() => setCommandOutputs((outputs) => ({ ...outputs, [session.id]: { command: '', output: '' } }))}>
              <X size={14} />
            </button>
          </section>
        )}

        {/* Floating Glass Composer Dock (Drag-Drop + Paste Image + @file + /slash + ModelPicker) */}
        <section className="hm-chat-composer-dock shrink-0 px-4 pb-4 pt-1" aria-label={blueDesk ? '编写消息' : undefined}>
          {!blueFold && <div className="mx-auto mb-1.5 flex max-w-[800px] flex-wrap items-center justify-between gap-2 px-1">
            {quickComposerTools}
            {composerStatus}
          </div>}
          <div
            onDragOver={(e) => {
              e.preventDefault();
              if (attachmentsEnabled) setDraggingOver(true);
            }}
            onDragLeave={() => setDraggingOver(false)}
            onDrop={handleDrop}
            className="hm-composer relative mx-auto max-w-[820px] rounded-2xl px-3 py-2 transition-all"
            style={{
              backgroundColor: 'var(--bg-glass)',
              backdropFilter: 'blur(18px)',
              border: `1px solid ${draggingOver ? 'var(--accent-indigo)' : 'var(--border-strong)'}`,
              boxShadow: draggingOver
                ? '0 0 0 3px var(--accent-indigo-soft), var(--shadow-float)'
                : 'var(--shadow-float)',
            }}
          >
            {draggingOver && (
              <div className="hm-drop-portal">
                <div>
                  <div className="text-[20px]">✦ 🌌 ✦</div>
                  <div className="mt-1 text-[13px] font-bold text-[var(--accent-cyan,var(--accent-indigo))]">
                    松开鼠标，投入星光传送门
                  </div>
                  <div className="mt-0.5 text-[11px] text-[var(--text-secondary)]">
                    支持截图、代码文件与日志上下文
                  </div>
                </div>
              </div>
            )}
            {/* Floating Slash Command Autocomplete */}
            {slashMatches.length > 0 && (
              <div
                className="animate-fade-up absolute right-0 bottom-full left-0 z-40 mb-2 overflow-hidden rounded-2xl p-1.5"
                style={{
                  backgroundColor: 'var(--bg-surface-solid)',
                  border: '1px solid var(--border-strong)',
                  boxShadow: 'var(--shadow-float)',
                }}
              >
                <div className="px-2.5 py-1 text-[10.5px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                  对话命令
                </div>
                <div className="max-h-[210px] overflow-y-auto">
                  {slashMatches.map((cmd) => (
                    <button
                      key={`${cmd.pluginId}-${cmd.command}`}
                      type="button"
                      onClick={() => {
                        setDraftText(session.id, `/${cmd.command} `);
                        textareaRef.current?.focus();
                      }}
                      className="flex w-full cursor-pointer items-center justify-between gap-2 rounded-xl px-2.5 py-2 text-left transition-colors hover:bg-[var(--bg-hover)]"
                    >
                      <div className="min-w-0">
                        <div className="flex items-center gap-1.5">
                          <span className="font-mono-code text-[12.5px] font-semibold text-[var(--accent-indigo)]">
                            /{cmd.command}
                          </span>
                          {cmd.argumentHint && (
                            <span className="font-mono-code text-[11px] text-[var(--text-muted)]">
                              {cmd.argumentHint}
                            </span>
                          )}
                        </div>
                        <p className="truncate text-[11.5px] text-[var(--text-secondary)]">
                          {cmd.description}
                        </p>
                      </div>
                      <span className="shrink-0 rounded-md px-1.5 py-0.5 text-[10px] text-[var(--text-muted)]" style={{ backgroundColor: 'var(--bg-elevated)' }}>
                        {cmd.pluginName}
                      </span>
                    </button>
                  ))}
                </div>
              </div>
            )}

            {/* Floating @file Workspace Mention Popover */}
            {filePickerOpen && (
              <div
                className="animate-fade-up absolute right-0 bottom-full left-0 z-40 mb-2 overflow-hidden rounded-2xl p-1.5"
                style={{
                  backgroundColor: 'var(--bg-surface-solid)',
                  border: '1px solid var(--border-strong)',
                  boxShadow: 'var(--shadow-float)',
                }}
              >
                <div className="flex items-center justify-between px-2.5 py-1 text-[10.5px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                  <span>引用工作区文件 (@{filePickerQuery})</span>
                  <button
                    type="button"
                    onClick={() => setFilePickerOpen(false)}
                    className="cursor-pointer hover:text-[var(--text-primary)]"
                  >
                    <X size={12} />
                  </button>
                </div>
                <div className="max-h-[210px] overflow-y-auto">
                  {filePickerItems.length === 0 ? (
                    <div className="px-3 py-4 text-center text-[11.5px] text-[var(--text-muted)]">
                      无匹配文件
                    </div>
                  ) : (
                    filePickerItems.map((f) => (
                      <button
                        key={f.relativePath}
                        type="button"
                        onClick={() => handleSelectMentionFile(f)}
                        className="flex w-full cursor-pointer items-center justify-between gap-2 rounded-xl px-2.5 py-1.5 text-left transition-colors hover:bg-[var(--bg-hover)]"
                      >
                        <span className="flex min-w-0 items-center gap-2">
                          <FileCode2 size={13} className="shrink-0 text-[var(--accent-indigo)]" />
                          <span className="font-mono-code truncate text-[12px] text-[var(--text-primary)]">
                            {f.relativePath}
                          </span>
                        </span>
                        <span className="shrink-0 font-mono-code text-[10.5px] text-[var(--text-muted)]">
                          {(f.sizeBytes / 1024).toFixed(1)}KB
                        </span>
                      </button>
                    ))
                  )}
                </div>
              </div>
            )}

            {activeSuggestion && <section className="mb-2 rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-surface)] p-3 text-[12px]">
              <p className="text-[var(--text-primary)]">插件建议 · {activeSuggestion.pluginNames.join('、')}</p>
              <pre className="my-2 max-h-44 overflow-auto whitespace-pre-wrap break-words text-[var(--text-secondary)]">{activeSuggestion.text}</pre>
              <div className="flex justify-end gap-3 text-[var(--accent-indigo)]">
                <button type="button" disabled={v10Offline || sending || isRunning} onClick={() => void handleSend('original')}>发送原文</button>
                <button type="button" disabled={v10Offline || sending || isRunning} onClick={() => void handleSend('apply')}>采用建议并发送</button>
              </div>
            </section>}

            {/* Context Bridge Sync Status Strip (shown when active harness has un-synced delta turns) */}
            {contextBridgeEnabled && contextPreview && contextPreview.syncNeeded && (
              <div
                className="mb-2 flex items-center justify-between gap-2 rounded-xl px-3 py-1.5 text-[11px]"
                style={{
                  backgroundColor: 'var(--accent-indigo-soft)',
                  border: '1px solid color-mix(in srgb, var(--accent-indigo) 32%, transparent)',
                  color: 'var(--text-primary)',
                }}
              >
                <div className="flex min-w-0 items-center gap-1.5 truncate">
                  <Sparkles size={12} className="shrink-0 text-[var(--accent-indigo)]" />
                  <span className="truncate">
                    {handoffOmitted ? '本轮已移除上下文交接' : <>下条消息将通过{' '}
                    <strong className="font-medium text-[var(--accent-indigo)]">
                      {DRIVER_LABELS[contextPreview.driverPlanned] ?? contextPreview.driverPlanned}
                    </strong>{' '}
                    同步{' '}
                    {contextPreview.unsyncedTurnCount > 0
                      ? `${contextPreview.unsyncedTurnCount} 轮增量对话 + 任务账本`
                      : '任务账本'}{' '}
                    <span className="font-mono-code opacity-80">
                      (~{formatTokenCount(contextPreview.estimatedTokens)} tok)
                    </span>
                    </>}
                  </span>
                </div>
                <button
                  type="button"
                  onClick={() => openModal('context_preview')}
                  className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-md px-2 py-0.5 text-[10.5px] font-medium text-[var(--accent-indigo)] transition-colors hover:bg-[var(--bg-surface)]"
                >
                  <Eye size={11} />
                  预览上下文
                </button>
                <button type="button" className="shrink-0 cursor-pointer rounded-md px-2 py-0.5 text-[var(--accent-indigo)] hover:bg-[var(--bg-surface)]"
                  onClick={() => setOmitHandoffFor(handoffOmitted ? undefined : `${session.id}:${session.harnessId}`)}>
                  {handoffOmitted ? '恢复交接' : '本轮移除'}
                </button>
              </div>
            )}

            {/* Pending Terminal Context Chips */}
            <ComposerPendingTerminalContexts
              chips={pendingTerminalChips}
              onRemove={(chipId) => removePendingTerminalChip(session.id, chipId)}
            />

            {/* Attachment Preview Strip */}
            {attachments.length > 0 && (
              <div className="mb-2 flex flex-wrap gap-2 px-2 pt-1">
                {attachments.map((att) => (
                  <div
                    key={att.id}
                    className="group relative flex items-center gap-2 rounded-xl px-2 py-1.5 text-[11.5px]"
                    style={{
                      backgroundColor: 'var(--bg-elevated)',
                      border: '1px solid var(--border-hairline)',
                    }}
                  >
                    {att.kind === 'image' && att.previewUrl ? (
                      <AttachmentImage
                        path={att.previewUrl}
                        alt={att.name}
                        className="h-9 w-9 cursor-pointer rounded-lg object-cover"
                        onPreview={setLightboxImg}
                      />
                    ) : (
                      <FileText size={14} className="shrink-0 text-[var(--accent-indigo)]" />
                    )}
                    <span className="max-w-[160px] truncate font-mono-code text-[11px] text-[var(--text-primary)]">
                      {att.relativePath || att.name}
                    </span>
                    <button
                      type="button"
                      onClick={() => removeDraftAttachment(session.id, att.id)}
                      className="cursor-pointer rounded-full p-0.5 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--accent-rose)]"
                    >
                      <X size={12} />
                    </button>
                  </div>
                ))}
              </div>
            )}

            <input
              ref={fileInputRef}
              type="file"
              multiple
              accept="image/*,.txt,.md,.json,.ts,.tsx,.js,.py,.kt,.java,.go,.rs,.yaml,.yml,.toml,.css,.html,.sql,.log,.csv"
              className="hidden"
              onChange={(e) => {
                if (e.target.files?.length) {
                  void handleUploadFiles(e.target.files);
                  e.target.value = '';
                }
              }}
            />

            {nativeWorkbenchActive && (!blueDesk || session.harnessKind === 'agy') &&
              (nativeCommandSubmission || (isRunning && !canSteerActive)) && (
              <div
                role="status"
                data-testid="agy-native-composer-status"
                className="mb-2 flex flex-wrap items-center justify-between gap-2 rounded-xl px-3 py-1.5 text-[11px]"
                style={{
                  backgroundColor:
                    nativeCommandSubmission?.phase === 'conflict' || nativeCommandSubmission?.phase === 'failed'
                      ? 'var(--accent-rose-soft)'
                      : 'var(--bg-elevated)',
                  border: '1px solid var(--border-hairline)',
                  color:
                    nativeCommandSubmission?.phase === 'conflict' || nativeCommandSubmission?.phase === 'failed'
                      ? 'var(--accent-rose)'
                      : 'var(--text-secondary)',
                }}
              >
                <span>
                  {nativeCommandSubmission?.message ??
                    '当前轮次运行中，草稿已保留；可查看正在进行的工作，等待原生完成后再发送。'}
                </span>
                <button
                  type="button"
                  onClick={() => setNativeWorkbenchRoute(session.id, { surface: 'runtime' })}
                  className="shrink-0 cursor-pointer font-medium text-[var(--accent-indigo)] underline"
                >
                  查看正在进行的工作
                </button>
              </div>
            )}

            <textarea
              ref={textareaRef}
              aria-label={blueDesk ? '消息输入' : undefined}
              data-session-composer
              rows={1}
              value={inputText}
              onChange={(e) => handleInputChange(e.target.value)}
              onPaste={handlePaste}
              onKeyDown={(e) => {
                if (isCodex && !modeLocked && permissionModes.has('plan') && e.key === 'Tab' && e.shiftKey &&
                  !e.altKey && !e.ctrlKey && !e.metaKey && !e.nativeEvent.isComposing && e.nativeEvent.keyCode !== 229) {
                  const nextMode = session.permissionMode === 'plan' ? codexExecutionMode.current.get(session.id) ?? 'manual' : 'plan';
                  if (permissionModes.has(nextMode)) {
                    e.preventDefault();
                    if (!e.repeat) void changePermissionMode(nextMode);
                  }
                } else if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  void handleSend();
                } else if (e.key === 'Escape') {
                  setFilePickerOpen(false);
                } else if (e.altKey && e.key === 'ArrowUp') {
                  const hist = promptHistoryRef.current;
                  if (hist.length === 0) return;
                  e.preventDefault();
                  const nextIdx =
                    historyCursorRef.current === -1
                      ? hist.length - 1
                      : Math.max(0, historyCursorRef.current - 1);
                  historyCursorRef.current = nextIdx;
                  setDraftText(session.id, hist[nextIdx] ?? '');
                } else if (e.altKey && e.key === 'ArrowDown') {
                  const hist = promptHistoryRef.current;
                  if (historyCursorRef.current === -1) return;
                  e.preventDefault();
                  if (historyCursorRef.current >= hist.length - 1) {
                    historyCursorRef.current = -1;
                    setDraftText(session.id, '');
                  } else {
                    historyCursorRef.current += 1;
                    setDraftText(session.id, hist[historyCursorRef.current] ?? '');
                  }
                }
              }}
              placeholder={
                draggingOver
                  ? '松开鼠标即可附带图片或文件...'
                  : isRunning
                    ? nativeWorkbenchActive && !canSteerActive
                      ? '运行期间可继续编辑草稿，或在工作台查看正在进行的工作...'
                      : 'Agent 正在执行本轮任务，可随时点击右侧停止...'
                    : nativeWorkbenchActive && activeNativeMode && activeNativeMode.id !== 'normal'
                        ? activeNativeMode.placeholder
                        : isCodex && session.permissionMode === 'plan'
                          ? '描述要规划的任务… · Shift+Tab 切换到执行'
                          : blueDesk ? `让 ${harness?.displayName ?? session.harnessId} 继续，或用 / 找命令`
                            : `向 ${harness?.displayName ?? session.harnessId} 发送指令 · / 对话命令 · @ 引用文件 · Ctrl+V 贴图`
              }
              className="max-h-[164px] min-h-[34px] w-full resize-none bg-transparent px-1.5 py-1 text-[13.5px] leading-snug text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none"
            />

            <div
              className="mt-1.5 space-y-1.5 pt-1.5"
              style={{ borderTop: '1px solid color-mix(in srgb, var(--lg-border) 65%, transparent)' }}
            >
              {/* Row 1: Core controls anchored cleanly on left; Polish & Send/Stop pinned on right */}
              <div className="hm-composer-toolbar flex items-center justify-between gap-2">
                <div className="hm-composer-parameters flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
                  {attachmentsEnabled && (
                    <>
                      <button
                        type="button"
                        disabled={uploading || isRunning}
                        onClick={() => fileInputRef.current?.click()}
                        title="上传图片或文件（也支持拖拽与 Ctrl+V 粘贴截图）"
                        aria-label={blueDesk ? '添加上下文' : undefined}
                        className="hm-v10-attach inline-flex h-7 cursor-pointer items-center gap-1 rounded-lg px-2 text-[11px] text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-40"
                        style={{
                          backgroundColor: 'var(--bg-elevated)',
                          border: '1px solid var(--border-hairline)',
                        }}
                      >
                        {uploading ? (
                          <Loader2 size={12} className="animate-spin" />
                        ) : (
                          <ImagePlus size={12.5} />
                        )}
                        <span className="hidden md:inline">{blueDesk ? '添加上下文' : '附件'}</span>
                      </button>

                      {!blueDesk && <button
                        type="button"
                        disabled={isRunning}
                        onClick={() => {
                          setFilePickerOpen(!filePickerOpen);
                          setFilePickerQuery('');
                        }}
                        title="引用工作区文件 (@file)"
                        className="inline-flex h-7 w-7 cursor-pointer items-center justify-center rounded-lg text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-40"
                        style={{
                          backgroundColor: filePickerOpen ? 'var(--bg-active)' : 'var(--bg-elevated)',
                          border: '1px solid var(--border-hairline)',
                        }}
                      >
                        <AtSign size={12.5} />
                      </button>}
                    </>
                  )}

                  {(nativeCommands.length > 0 || slashCommands.length > 0 || panelCommands.length > 0 || pluginActions.length > 0) && (
                    <button
                      type="button"
                      disabled={isRunning}
                      onClick={() => {
                        setDraftText(session.id, '/');
                        textareaRef.current?.focus();
                      }}
                      title="插件斜杠指令 (/)"
                      className="inline-flex h-7 w-7 cursor-pointer items-center justify-center rounded-lg text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-40"
                      style={{
                        backgroundColor: 'var(--bg-elevated)',
                        border: '1px solid var(--border-hairline)',
                      }}
                    >
                      <Slash size={12} />
                    </button>
                  )}

                  {/* The V10 entry opens the existing confirmed handoff UI. */}
                  {renderEngineControl('top')}

                  {/* Searchable Grouped Real Model Picker */}
                  {harness && harness.models.length > 0 && (
                    <ModelPicker
                      models={harness.models}
                      sessionId={session.id}
                      harnessInstanceId={session.harnessId}
                      value={session.model}
                      defaultModelId={harness.defaultModelId}
                      disabled={blueFold ? blueFoldParametersLocked : isRunning}
                      compact={blueFold}
                      deskLayout={blueDesk}
                      placement="top"
                      onChange={(nextModel) => {
                        const nextMeta = harness.models.find((m) => m.id === nextModel);
                        const effortStillValid =
                          !session.reasoningEffort ||
                          !nextMeta?.supportedEfforts ||
                          nextMeta.supportedEfforts.includes(session.reasoningEffort);
                        void updateSession(session.id, {
                          model: nextModel,
                          ...(effortStillValid ? {} : { reasoningEffort: nextMeta?.defaultEffort ?? null }),
                        });
                      }}
                    />
                  )}

                  {blueFold && primaryThinkingOptions.length > 0 && <div className="hm-blue-fold-effort">
                    <TraitsPicker descriptors={primaryThinkingOptions} values={effectiveTraitValues}
                      disabled={blueFoldParametersLocked} onChange={handleTraitChange} />
                  </div>}
                  {blueFold && <BlueFoldPresets
                    key={session.id}
                    session={session}
                    harnesses={harnesses}
                    disabled={blueFoldParametersLocked || !harness || !canStartHarness(harness)}
                    apply={applyBlueFoldPreset}
                  />}
                  {/* Permission Mode Custom Popover */}
                  <PermissionModePopover
                    value={session.permissionMode}
                    modes={[...permissionModes]}
                    codex={isCodex}
                    saving={savingMode}
                    deskLayout={blueDesk}
                    disabled={(blueFold ? blueFoldParametersLocked : modeLocked) || savingMode}
                    onChange={(mode) => void changePermissionMode(mode)}
                  />
                  {blueFold && <details className="hm-blue-fold-composer-tools" key={session.id}>
                    <summary aria-label="更多输入工具" title="更多输入工具"><Ellipsis size={14} aria-hidden="true" /></summary>
                    <div className="hm-blue-fold-tools-panel" aria-label="更多输入工具">
                      {quickComposerTools}
                      <div>{composerStatus}</div>
                      <div>{advancedComposerTraits}</div>
                      <div className="hm-blue-fold-additional-actions">
                        {blueDesk && attachmentsEnabled && <button type="button" disabled={isRunning}
                          className="hm-blue-fold-draft-work" onClick={(event) => {
                            event.currentTarget.closest('details')?.removeAttribute('open');
                            setFilePickerOpen(true);
                            setFilePickerQuery('');
                          }}><AtSign size={11} aria-hidden="true" /> 引用工作区文件</button>}
                        {composerActions}
                      </div>
                      {inputText.trim().length > 0 && !isRunning &&
                        <button type="button" className="hm-blue-fold-draft-work" onClick={handlePolishDraft}>润色草稿</button>}
                    </div>
                  </details>}
                  {canUndoDraftInsertion && <button type="button" className="hm-blue-fold-draft-work" onClick={undoDraftInsertion}>撤回带入</button>}
                </div>

                <div className="hm-composer-submit flex shrink-0 items-center gap-1.5">
                  {blueFold && <BlueFoldContextSummary meter={contextMeter} compact={blueDesk} onOpenUsage={() => openModal('usage')} />}
                  {!blueFold && inputText.trim().length > 0 && !isRunning && (
                    <button
                      type="button"
                      onClick={handlePolishDraft}
                      title="一键结构化润色当前提示词（补充目标与验收要求）"
                      className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-lg px-2 text-[11px] font-semibold text-[var(--accent-cyan,var(--accent-indigo))] transition-colors hover:bg-[var(--bg-active)]"
                      style={{
                        backgroundColor: 'var(--accent-indigo-soft)',
                        border: '1px solid var(--lg-border)',
                      }}
                    >
                      <Sparkles size={11} />
                      <span>润色</span>
                    </button>
                  )}
                  {isRunning && (
                    <button
                      type="button"
                      onClick={() => void interruptSession(session.id)}
                      className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-lg px-2.5 text-[11.5px] font-medium text-white transition-all hover:opacity-90"
                      style={{ backgroundColor: 'var(--accent-rose)' }}
                    >
                      <Square size={10} fill="currentColor" />
                      <span>停止</span>
                    </button>
                  )}
                  {(!isRunning || isGoalControl || canSteerActive) && (
                    <button
                      type="button"
                      title={v10Offline ? '本地服务未连接' : canSteerActive ? '发送运行中引导指令 (Mid-turn Steering)' : '发送'}
                      aria-label={canSteerActive ? '发送运行中引导指令' : '发送'}
                      disabled={v10Offline || (!inputText.trim() && attachments.length === 0 && pendingTerminalChips.length === 0) || sending || savingMode}
                      onClick={() => void handleSend()}
                      className="flex h-7 w-7 cursor-pointer items-center justify-center rounded-lg text-white transition-all hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-35"
                      style={{ backgroundColor: canSteerActive ? 'var(--accent-emerald)' : 'var(--accent-indigo)' }}
                    >
                      {sending ? <Loader2 size={13} className="animate-spin" /> : <ArrowUp size={15} />}
                    </button>
                  )}
                </div>
              </div>

              {!blueFold && <div className="flex flex-wrap items-center gap-1.5">
                {composerTraits}
                {composerActions}
              </div>}
            </div>
          </div>
          {blueDesk && <div className="hm-v10-compose-foot">
            <span>{isRunning ? '草稿可继续编辑' : '输入 / 调用命令'}</span>
            <span>Enter 发送 · Shift+Enter 换行</span>
          </div>}
        </section>
        </div>
      </div>

      {showWorkbench && embeddedWorkbenchPlugin && embeddedWorkbenchSlot && (
        <div
          className={
            workbenchReplacesChat
              ? 'h-full min-w-0 flex-1 overflow-hidden'
              : 'h-full w-[440px] max-w-[48vw] shrink-0 overflow-hidden'
          }
        >
          <BoundSessionSurface
            plugin={embeddedWorkbenchPlugin}
            surface={embeddedWorkbenchSlot.id}
            session={session}
            props={workbenchProps}
            onAction={(action, params) => {
              if (action !== 'workbench.navigate' || params.sessionId !== session.id || !params.patch || typeof params.patch !== 'object') return;
              const patch = params.patch as Partial<typeof nativeRoute>;
              if (patch.surface === 'chat') pendingWorkbenchFocusRestoreRef.current = true;
              setNativeWorkbenchRoute(session.id, patch);
            }}
          />
        </div>
      )}



      {/* Image Lightbox */}
      {lightboxImg && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-6"
          style={{ backgroundColor: 'rgba(4, 6, 12, 0.85)', backdropFilter: 'blur(8px)' }}
          onClick={() => setLightboxImg(null)}
        >
          <img
            src={lightboxImg}
            alt="Preview"
            className="max-h-[88vh] max-w-[90vw] rounded-2xl object-contain"
            style={{ boxShadow: 'var(--shadow-float)' }}
          />
        </div>
      )}
    </div>
  );
}

function readFileAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ''));
    reader.onerror = () => reject(new Error('Failed to read file'));
    reader.readAsDataURL(file);
  });
}

function HarnessSwitchDivider({
  event,
  harnesses,
  onInspect,
}: {
  event: ProjectedSwitchEvent;
  harnesses: readonly HarnessInfo[];
  onInspect: () => void;
}) {
  const fromMeta = resolveHarnessMeta(
    { harnessId: event.fromHarnessId, harnessKind: event.fromHarnessKind },
    harnesses,
  );
  const toMeta = resolveHarnessMeta(
    { harnessId: event.toHarnessId, harnessKind: event.toHarnessKind },
    harnesses,
  );

  return (
    <div className="animate-fade-up flex items-center gap-3 py-1">
      <div className="h-px flex-1" style={{ backgroundColor: 'var(--border-hairline)' }} />
      <button
        type="button"
        onClick={onInspect}
        title="点击预览当前会话上下文同步详情"
        className="inline-flex max-w-full cursor-pointer flex-wrap items-center justify-center gap-1.5 rounded-full px-3 py-1 text-[11px] text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
        style={{
          backgroundColor: 'var(--bg-surface)',
          border: '1px solid var(--border-hairline)',
        }}
      >
        <Sparkles size={11} className="shrink-0 text-[var(--accent-star)]" />
        <span style={{ color: fromMeta.accentColor }} className="font-medium">
          {fromMeta.shortLabel}
        </span>
        <span className="opacity-50">→</span>
        <span style={{ color: toMeta.accentColor }} className="font-medium">
          {toMeta.shortLabel}
        </span>
        {event.toModel && (
          <span className="font-mono-code text-[10px] text-[var(--text-muted)]">
            ({event.toModel})
          </span>
        )}
        <span className="opacity-40">·</span>
        <span className="text-[10.5px] text-[var(--text-muted)]">
          {event.isWarmBinding ? '增量同步' : '上下文同步'} {event.unsyncedTurnCount} 轮
          {event.estimatedTokens > 0 ? ` (~${formatTokenCount(event.estimatedTokens)} tok)` : ''}
        </span>
        {event.gitAnchor && (
          <>
            <span className="hidden opacity-40 sm:inline">·</span>
            <span className="hidden font-mono-code text-[10px] text-[var(--text-muted)] sm:inline">
              {event.gitAnchor}
            </span>
          </>
        )}
      </button>
      <div className="h-px flex-1" style={{ backgroundColor: 'var(--border-hairline)' }} />
    </div>
  );
}

const TurnBlock = memo(function TurnBlock({
  session,
  turn,
  harnesses,
  accountUsage,
  failoverPolicy,
  fallbackHarnessKind,
  fallbackHarnessId,
  blueDesk = false,
  allowFailover,
  onFailover,
  onPreviewImage,
  onOpenFile,
  onDraftSummary,
}: {
  session: Session;
  turn: ProjectedTurn;
  harnesses: readonly HarnessInfo[];
  accountUsage: readonly HarnessAccountUsage[];
  failoverPolicy: FailoverPolicy | null;
  fallbackHarnessKind: Session['harnessKind'];
  fallbackHarnessId: string;
  blueDesk?: boolean;
  allowFailover: boolean;
  onFailover: (targetHarnessId: string) => void;
  onPreviewImage: (src: string) => void;
  onOpenFile: (file: FileLink) => void;
  onDraftSummary?: (sessionId: string, summary: string) => void;
}) {
  const effectiveKind = turn.harnessKind ?? fallbackHarnessKind;
  const effectiveId = turn.harnessId ?? fallbackHarnessId;
  const meta = resolveHarnessMeta(
    { harnessId: effectiveId, harnessKind: effectiveKind },
    harnesses,
  );
  const turnModelLabel = turn.actualModel || turn.model;
  const groupedSegments = useMemo(
    () => (turn.blocks.length > 0 ? groupTurnBlocks(turn.blocks, turn.status === 'running') : []),
    [turn.blocks, turn.status],
  );

  return (
    <SlotTurnProvider turn={turn}>
    <article id={`chat-turn-${turn.turnId}`} tabIndex={-1}
      className="hm-v10-turn group/turn animate-fade-up relative space-y-4 rounded-2xl focus-visible:outline">
      {/* Turn Hover Quick Action Ribbon */}
      <div className="hm-liquid-strong pointer-events-none absolute -top-2.5 right-2 z-10 inline-flex items-center gap-0.5 rounded-full p-0.5 opacity-0 transition-all duration-150 group-hover/turn:pointer-events-auto group-hover/turn:opacity-100">
        {turn.assistantText && (
          <button
            type="button"
            onClick={() => {
              playCrystalSfx('tap');
              void copyText(turn.assistantText);
            }}
            className="cursor-pointer rounded-full px-2 py-0.5 text-[10.5px] font-semibold text-[var(--text-secondary)] hover:bg-[var(--bg-active)] hover:text-[var(--text-primary)]"
          >
            📋 复制
          </button>
        )}
        {(turn.assistantText || turn.userText) && (
          <button
            type="button"
            onClick={() => {
              playCrystalSfx('tap');
              dispatchHmUiEvent('hm:append-note', {
                text: (turn.assistantText || turn.userText).slice(0, 260),
              });
            }}
            className="cursor-pointer rounded-full px-2 py-0.5 text-[10.5px] font-semibold text-[var(--text-secondary)] hover:bg-[var(--bg-active)] hover:text-[var(--text-primary)]"
          >
            📌 存便签
          </button>
        )}
        {turn.userText && (
          <button
            type="button"
            onClick={() => {
              playCrystalSfx('tap');
              dispatchHmUiEvent('hm:insert-draft', { text: turn.userText, replace: true });
            }}
            className="cursor-pointer rounded-full px-2 py-0.5 text-[10.5px] font-semibold text-[var(--text-secondary)] hover:bg-[var(--bg-active)] hover:text-[var(--text-primary)]"
          >
            ↻ 重填指令
          </button>
        )}
      </div>
      {/* User Prompt + Attachments */}
      {(turn.userText || turn.userAttachments.length > 0) && (
        <div className="hm-v10-user-turn flex flex-col items-end gap-2">
          {blueDesk && <div className="hm-v10-byline"><strong>你</strong><BlueDeskTime at={turn.userTimestamp} /></div>}
          {turn.userAttachments.length > 0 && (
            <div className="flex max-w-[82%] flex-wrap justify-end gap-2">
              {turn.userAttachments.map((att) =>
                att.kind === 'image' && att.previewUrl ? (
                  <AttachmentImage
                    key={att.id}
                    path={att.previewUrl}
                    alt={att.name}
                    onPreview={onPreviewImage}
                    className="h-24 max-w-[180px] cursor-pointer rounded-xl object-cover transition-transform hover:scale-[1.02]"
                    style={{ border: '1px solid var(--border-strong)' }}
                  />
                ) : (
                  <span
                    key={att.id}
                    className="inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1 font-mono-code text-[11px] text-[var(--text-secondary)]"
                    style={{
                      backgroundColor: 'var(--bg-surface)',
                      border: '1px solid var(--border-hairline)',
                    }}
                  >
                    <Paperclip size={11} className="text-[var(--accent-indigo)]" />
                    {att.relativePath || att.name}
                  </span>
                ),
              )}
            </div>
          )}

          {turn.userText && (
            <div
              className="hm-user-prompt max-w-[82%] rounded-[20px] rounded-tr-md px-4 py-2.5 text-[14px] leading-relaxed whitespace-pre-wrap text-[var(--text-primary)]"
              style={{
                background: 'var(--lg-active-grad, var(--bg-elevated))',
                border: '1px solid var(--lg-border-strong, var(--border-strong))',
                boxShadow: 'var(--lg-card-shadow)',
              }}
            >
              {turn.expandedCommand && (
                <span
                  className="mr-2 inline-flex items-center rounded-md px-1.5 py-0.5 font-mono-code text-[11px]"
                  style={{
                    backgroundColor: 'var(--accent-indigo-soft)',
                    color: 'var(--accent-indigo)',
                  }}
                >
                  {turn.expandedCommand}
                </span>
              )}
              {turn.userText}
            </div>
          )}
        </div>
      )}

      {turn.handoffSnapshots?.map(({ seq, driver, content, sourceHarnesses, accepted }) => (
        <details key={seq} className="rounded-lg border border-[var(--border-hairline)] px-3 py-2 text-[11.5px]">
          <summary className="cursor-pointer text-[var(--text-secondary)]">
            上下文交接{sourceHarnesses.length > 0 && ` · 来自 ${sourceHarnesses.join('、')}`} · {DRIVER_LABELS[driver] ?? driver}
            {!accepted && ' · 待确认'}
          </summary>
          <pre className="mt-2 max-h-64 overflow-auto whitespace-pre-wrap break-words">{content}</pre>
        </details>
      ))}

      {/* Assistant Execution & Response Column (Per-Turn Harness & Confirmed Model Attribution) */}
      <div className="hm-v10-assistant-turn space-y-3">
        {!blueDesk && <div className="flex flex-wrap items-center gap-2 text-[11.5px] text-[var(--text-muted)]">
          <span className="h-2 w-2 rounded-full" style={{ backgroundColor: meta.accentColor }} />
          <span className="font-medium text-[var(--text-secondary)]">
            {meta.shortLabel || effectiveId}
          </span>
          {turnModelLabel && (
            <span
              className="rounded-md px-1.5 py-0.5 font-mono-code text-[10px] text-[var(--text-muted)]"
              style={{
                backgroundColor: 'var(--bg-surface)',
                border: '1px solid var(--border-hairline)',
              }}
            >
              {turnModelLabel}
            </span>
          )}
          {turn.status === 'running' && (
            <span className="inline-flex items-center gap-1 text-[var(--accent-indigo)]">
              <Loader2 size={11.5} className="animate-spin" />
              执行中
            </span>
          )}
          {turn.status === 'cancelled' && (
            <span className="text-[var(--accent-star)]">已中止</span>
          )}
        </div>}

        {groupedSegments.length > 0 ? (
          <div className="space-y-2.5">
            {groupedSegments.map((segment) => {
              if (segment.kind === 'work_group') {
                return <StudioWorkGroup key={segment.groupId} session={session} group={segment} onDraftSummary={onDraftSummary}
                  compactTitle={blueDesk ? (meta.shortLabel || effectiveId) : undefined} />;
              }
              const block = segment.block;
              if (block.type === 'assistant_text') {
                return (
                  <div key={block.blockId} data-item-id={block.blockId} className="hm-v10-answer pl-0.5">
                    {blueDesk && <div className="hm-v10-byline">
                      <BrandIcon brand={inferBrandKind({ harnessId: effectiveId, harnessKind: effectiveKind })} size={14} />
                      <strong>{meta.shortLabel || effectiveId}</strong><BlueDeskTime at={block.createdAt} />
                      {turnModelLabel && <small title="此轮实际或请求模型">{turnModelLabel}</small>}
                    </div>}
                    <Slot
                      name="chat.message.wrapper"
                      slotProps={{ session, turn, children: null }}
                    >
                      {block.streaming ? (
                        <div className="whitespace-pre-wrap break-words text-[13px] leading-relaxed">
                          {block.text}
                        </div>
                      ) : (
                        <MarkdownView content={block.text} onOpenFile={onOpenFile} />
                      )}
                    </Slot>
                  </div>
                );
              }
              if (block.type === 'html_render') {
                return (
                  <Slot
                    key={block.blockId}
                    name="chat.block"
                    matchKey="html_render"
                    slotProps={{ session, turn, block, onOpenFile, onFailover }}
                    fallback={
                      <HtmlRenderCard
                        renderId={block.renderId ?? block.blockId}
                        title={block.title}
                        html={block.html}
                        preferredHeightPx={block.preferredHeightPx}
                        allowFullscreen={block.allowFullscreen}
                      />
                    }
                  />
                );
              }
              if (block.type === 'runtime_request') {
                return (
                  <Slot
                    key={block.blockId}
                    name="chat.block"
                    matchKey="runtime_request"
                    slotProps={{ session, turn, block, onOpenFile, onFailover }}

                  />
                );
              }
              if (block.type === 'checkpoint_marker') {
                return (
                  <Slot
                    key={block.blockId}
                    name="chat.block"
                    matchKey="checkpoint_marker"
                    slotProps={{ session, turn, block, onOpenFile, onFailover }}
                    fallback={
                      <div
                        className="rounded-xl px-3 py-1.5 text-[11px] text-[var(--text-muted)]"
                        style={{
                          backgroundColor: 'var(--bg-surface)',
                          border: '1px solid var(--border-hairline)',
                        }}
                      >
                        检查点 · Turn #{block.turnSeq} (+{block.insertions} -{block.deletions} ·{' '}
                        {block.filesChanged} 个文件)
                      </div>
                    }
                  />
                );
              }
              if (block.type === 'system_notice') {
                return (
                  <div
                    key={block.blockId}
                    className="rounded-xl px-3 py-2 text-[12px]"
                    style={{
                      backgroundColor:
                        block.level === 'error'
                          ? 'var(--accent-rose-soft)'
                          : block.level === 'warn'
                            ? 'var(--accent-star-soft)'
                            : 'var(--bg-surface)',
                      border: '1px solid var(--border-hairline)',
                      color:
                        block.level === 'error'
                          ? 'var(--accent-rose)'
                          : block.level === 'warn'
                            ? 'var(--accent-star)'
                            : 'var(--text-secondary)',
                    }}
                  >
                    {block.message}
                  </div>
                );
              }
              if (isExtensionOrUnknownBlock(block)) {
                const matchKey = block.type === 'unknown_block' ? block.originalType : block.type;
                return (
                  <Slot
                    key={block.blockId}
                    name="chat.block"
                    matchKey={matchKey}
                    slotProps={{ session, turn, block, onOpenFile, onFailover }}
                    fallback={<StudioExtension session={session} block={block} />}
                  />
                );
              }
              return (
                <Slot
                  key={block.blockId}
                  name="chat.block"
                  matchKey={block.type}
                  slotProps={{ session, turn, block, onOpenFile, onFailover }}
                />
              );
            })}
          </div>
        ) : (
          <>
            {turn.thinking && (
              <ThinkingAccordion
                text={turn.thinking}
                running={turn.status === 'running' && !turn.thinkingDone}
              />
            )}

            {turn.tools.length > 0 && (
              <div className="space-y-2">
                {turn.tools.map((tool) => (
                  <ToolCallCard key={tool.toolCallId} session={session} tool={tool} />
                ))}
              </div>
            )}

            {turn.assistantText && (
              <div className="hm-v10-answer pl-0.5">
                {blueDesk && <div className="hm-v10-byline"><strong>{meta.shortLabel || effectiveId}</strong></div>}
                <Slot
                  name="chat.message.wrapper"
                  slotProps={{ session, turn, children: null }}
                >
                  {turn.status === 'running' ? (
                    <div className="whitespace-pre-wrap break-words text-[13px] leading-relaxed">{turn.assistantText}</div>
                  ) : <MarkdownView content={turn.assistantText} onOpenFile={onOpenFile} />}
                </Slot>
              </div>
            )}
          </>
        )}

        <Slot
          name="chat.node"
          matchKey={`turn.${turn.status}`}
          slotProps={{
            session,
            turn,
            eventType: `turn.${turn.status}`,
          }}
        />

        {turn.status === 'failed' && turn.errorMessage && (
          <FailoverInlineBanner
            sessionId={session.id}
            failedInstanceId={effectiveId}
            failureClass={turn.failureClass}
            errorMessage={turn.errorMessage}
            resetsAt={turn.resetsAt}
            harnesses={allowFailover ? harnesses : []}
            accountUsage={accountUsage}
            failoverPolicy={failoverPolicy}
            onFailover={onFailover}
          />
        )}
      </div>
    </article>
    </SlotTurnProvider>
  );
});

function ThinkingAccordion({ text, running }: { text: string; running: boolean }) {
  const [open, setOpen] = useState(false);

  return (
    <div
      className="overflow-hidden rounded-xl"
      style={{
        backgroundColor: 'var(--bg-surface)',
        border: '1px solid var(--border-hairline)',
      }}
    >
      <button
        type="button"
        onClick={() => setOpen(!open)}
        className="flex w-full cursor-pointer items-center justify-between px-3 py-2 text-[12px] text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)]"
      >
        <span className="inline-flex items-center gap-2">
          <Brain size={13.5} className="text-[var(--accent-indigo)]" />
          <span>{running ? '深度思考中...' : '查看思考轨迹'}</span>
        </span>
        {open ? <ChevronDown size={13.5} /> : <ChevronRight size={13.5} />}
      </button>
      {open && (
        <div
          className="max-h-[260px] overflow-y-auto px-3.5 py-2.5 text-[12.5px] leading-relaxed whitespace-pre-wrap text-[var(--text-secondary)]"
          style={{ borderTop: '1px solid var(--border-hairline)' }}
        >
          {text}
        </div>
      )}
    </div>
  );
}

function ToolCallCard({ session, tool }: { session: Session; tool: ProjectedToolCall }) {
  const [expanded, setExpanded] = useState(tool.status === 'error');

  const Icon =
    tool.toolKind === 'shell'
      ? Terminal
      : tool.toolKind === 'file_edit' || tool.toolKind === 'file_read'
        ? FileCode2
        : tool.toolKind === 'search'
          ? Search
          : tool.toolKind === 'web'
            ? Globe
            : Wrench;

  const hasDetails = Boolean(tool.output || tool.diff || tool.input);

  return (
    <div
      className="overflow-hidden rounded-xl transition-all"
      style={{
        backgroundColor: 'var(--bg-surface)',
        border: '1px solid var(--border-hairline)',
      }}
    >
      <button
        type="button"
        disabled={!hasDetails}
        onClick={() => setExpanded(!expanded)}
        className="flex w-full cursor-pointer items-center justify-between gap-2.5 px-3 py-2 text-left transition-colors hover:bg-[var(--bg-hover)] disabled:cursor-default"
      >
        <div className="flex min-w-0 items-center gap-2.5">
          <Icon size={13.5} className="shrink-0 text-[var(--text-secondary)]" />
          <span className="font-mono-code truncate text-[12px] text-[var(--text-primary)]">
            {tool.summary}
          </span>
        </div>

        <div className="flex shrink-0 items-center gap-2">
          {tool.status === 'running' && (
            <Loader2 size={13} className="animate-spin text-[var(--accent-indigo)]" />
          )}
          {tool.status === 'success' && (
            <CheckCircle2 size={13} className="text-[var(--accent-emerald)]" />
          )}
          {tool.status === 'error' && <XCircle size={13} className="text-[var(--accent-rose)]" />}
          {hasDetails && (expanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />)}
        </div>
      </button>

      {expanded && hasDetails && (
        <div
          className="space-y-2 p-3 font-mono-code text-[11.5px]"
          style={{
            borderTop: '1px solid var(--border-hairline)',
            backgroundColor: 'var(--code-bg)',
          }}
        >
          <Slot
            name="tool.result"
            matchKey={tool.toolName}
            slotProps={{ session, tool }}
            fallback={
              <>
                {tool.diff && (
                  <pre className="m-0 max-h-[220px] overflow-auto whitespace-pre-wrap text-[var(--accent-emerald)]">
                    {tool.diff}
                  </pre>
                )}
                {tool.output && (
                  <pre className="m-0 max-h-[240px] overflow-auto whitespace-pre-wrap text-[var(--text-secondary)]">
                    {tool.output}
                  </pre>
                )}
                {!tool.output && !tool.diff && tool.input != null && (
                  <pre className="m-0 max-h-[180px] overflow-auto whitespace-pre-wrap text-[var(--text-muted)]">
                    {JSON.stringify(tool.input, null, 2)}
                  </pre>
                )}
              </>
            }
          />
        </div>
      )}
    </div>
  );
}

function SessionReadyPlaceholder({
  session,
  blueDesk = false,
  onQuickPrompt,
}: {
  session: Session;
  blueDesk?: boolean;
  onQuickPrompt: (prompt: string) => void;
}) {
  const suggestions = [
    '/review 检查当前工作区最近的代码改动',
    '/explain 分析当前工作区的核心架构与入口模块',
    '/test 运行自动化测试并定位潜在问题',
  ];

  return (
    <div className="hm-v10-ready py-10 text-center">
      {!blueDesk && <div className="mx-auto mb-3.5 inline-flex">
        <StarLoomCrest size={42} />
      </div>}
      <h2 className="text-[18px] font-semibold tracking-tight text-[var(--text-primary)]">
        {blueDesk ? '接下来要做什么？' : session.title}
      </h2>
      <p className="mx-auto mt-1.5 max-w-[540px] font-mono-code text-[11.5px] leading-relaxed text-[var(--text-muted)]">
        {blueDesk ? '描述一个具体目标，或从下方选一条，只带入草稿。' : session.cwd}
      </p>

      <div
        className="mx-auto mt-6 grid max-w-[620px] gap-2.5"
        style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(175px, 1fr))' }}
      >
        {suggestions.map((s) => (
          <button
            key={s}
            type="button"
            onClick={() => onQuickPrompt(s)}
            className="cursor-pointer rounded-xl p-3.5 text-left text-[12.4px] leading-relaxed text-[var(--text-secondary)] transition-all hover:-translate-y-0.5 hover:text-[var(--text-primary)]"
            style={{
              backgroundColor: 'var(--bg-surface)',
              border: '1px solid var(--border-hairline)',
              boxShadow: 'var(--shadow-card)',
            }}
          >
            <Sparkles size={13} className="mb-2 text-[var(--accent-star)]" />
            <div>{s}</div>
          </button>
        ))}
      </div>
    </div>
  );
}

function AtelierWelcome({
  sidebarCollapsed,
  onExpandSidebar,
  harnesses,
  hasWorkspaces,
  onStartHarness,
  onOpenHarnessSettings,
  onAddWorkspace,
  onOpenPlugins,
  onOpenPluginStudio,
  onOpenUsage,
  onOpenPairing,
}: {
  sidebarCollapsed: boolean;
  onExpandSidebar: () => void;
  harnesses: import('@harnessmate/protocol').HarnessInfo[];
  hasWorkspaces: boolean;
  onStartHarness: (harnessId?: string) => void;
  onOpenHarnessSettings: () => void;
  onAddWorkspace: () => void;
  onOpenPlugins: () => void;
  onOpenPluginStudio: () => void;
  onOpenUsage: () => void;
  onOpenPairing: () => void;
}) {
  const readyCount = harnesses.filter(canStartHarness).length;
  const startAction = !hasWorkspaces ? onAddWorkspace : readyCount ? () => onStartHarness() : onOpenHarnessSettings;
  const startLabel = !hasWorkspaces ? '添加本地工作区' : readyCount ? '新建会话' : '配置 CLI 引擎';
  const StartIcon = !hasWorkspaces ? FolderGit2 : readyCount ? SquarePen : Wrench;
  return (
    <div className="hm-welcome relative flex h-full min-w-0 flex-1 flex-col overflow-y-auto">
      {sidebarCollapsed && (
        <div className="hm-welcome-expand">
          <button
            type="button"
            onClick={onExpandSidebar}
            aria-label="展开侧边栏"
            className="cursor-pointer rounded-lg p-2 text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
          >
            <PanelLeft size={16} />
          </button>
        </div>
      )}

      <div className="hm-welcome-inner">
        <header className="hm-welcome-top">
          <span><StarLoomCrest size={24} /> 工作台</span>
          <span><i aria-hidden="true" data-ready={readyCount > 0} /> {readyCount} 个引擎就绪</span>
        </header>
        <section className="hm-welcome-hero">
          <div className="hm-hero-copy">
            <h1>你的 Agent<br />工作台<span>。</span></h1>
            <p>选择 CLI 引擎和本地工作区，开始新的会话。</p>
            <button type="button" className="hm-hero-action" onClick={startAction}>
              <StartIcon size={16} />
              {startLabel}
              <ArrowUpRight size={15} />
            </button>
          </div>
          <div className="hm-mascot-stage" aria-hidden="true">
            <i className="hm-orbit" /><i className="hm-orbit hm-orbit-outer" />
            <i className="hm-starlight" /><i className="hm-starlight hm-starlight-small" />
            <img className="hm-glider" src={gliderImage} alt="" decoding="async" width={496} height={540} />
          </div>
        </section>

        <section aria-labelledby="launch-heading" className="hm-welcome-section">
          <h2 id="launch-heading">启动会话</h2>
          {!harnesses.length && <p className="hm-launch-empty">暂无已注册的 CLI 引擎。<button type="button" className="underline" onClick={onOpenHarnessSettings}>打开 CLI 引擎设置</button></p>}
          <div className="hm-launch-grid">
          {harnesses.map((h) => {
            const meta = resolveHarnessMeta({ harness: h }, harnesses);
            const ready = canStartHarness(h);
            const status = describeHarnessAvailability(h);
            return (
              <button
                key={h.id}
                type="button"
                aria-label={ready ? `启动 ${h.displayName}` : `${h.displayName}：${status.label}，打开 CLI 引擎设置`}
                title={ready ? status.hint : h.healthMessage || status.hint}
                onClick={ready ? () => onStartHarness(h.id) : onOpenHarnessSettings}
                className="hm-launch-card hm-glint group"
              >
                <div>
                  <div className="flex items-center justify-between gap-2">
                    <HarnessBadge kind={h.kind} label={h.displayName} presentation={h.presentation} />
                    <span
                      className="font-mono-code text-[11px] font-medium"
                      style={{
                        color: ready ? 'var(--accent-emerald)' : 'var(--text-muted)',
                      }}
                    >
                      {ready && h.version ? `就绪 · v${h.version}` : status.label}
                    </span>
                  </div>
                  <p className="mt-3 text-[11.5px] leading-relaxed text-[var(--text-secondary)]">
                    {ready ? h.accountSummary || h.protocolLabel : status.hint}
                  </p>
                </div>

                <div
                  className="mt-4 flex items-center justify-between pt-3 text-[11.5px]"
                  style={{ borderTop: '1px solid var(--border-hairline)' }}
                >
                  <span className="text-[var(--text-muted)]">
                    {ready ? (h.models.length > 0 ? `${h.models.length} 个模型` : '使用 CLI 默认模型') : '应用管理 · CLI 引擎'}
                  </span>
                  <span
                    className="font-medium transition-transform group-hover:translate-x-0.5"
                    style={{ color: meta.accentColor }}
                  >
                    {ready ? '开始' : '去设置'} <ArrowUpRight size={13} className="inline" />
                  </span>
                </div>
              </button>
            );
          })}
          </div>
        </section>
        <section aria-labelledby="tool-heading" className="hm-welcome-section">
          <h2 id="tool-heading">常用工具</h2>
          <div className="hm-quick-grid">
            {[
              { icon: Sparkles, label: 'AI 插件工坊', hint: '一句话造插件 · 自动打包热重载', action: onOpenPluginStudio },
              { icon: Wrench, label: '插件中心', hint: '管理应用能力与组合', action: onOpenPlugins },
              { icon: ActivityIcon, label: '配额与用量', hint: '本机用量与账号限额', action: onOpenUsage },
              { icon: Smartphone, label: '手机联动', hint: '配对设备与远程访问', action: onOpenPairing },
            ].map(({ icon: Icon, label, hint, action }) => (
              <button key={label} type="button" className="hm-quick-card hm-glint" onClick={action}>
                <span className="hm-quick-icon"><Icon size={16} /></span>
                <span><strong>{label}</strong><small>{hint}</small></span>
                <ArrowUpRight size={15} className="hm-quick-arrow" />
              </button>
            ))}
          </div>
        </section>
      </div>
    </div>
  );
}

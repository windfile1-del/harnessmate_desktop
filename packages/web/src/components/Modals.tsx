import type { PermissionMode, ReasoningEffort } from '@harnessmate/protocol';
import {
  FolderOpen,
  GitBranch,
  History,
  Plus,
  RefreshCw,
  X,
} from 'lucide-react';
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { trapDialogTab } from '../lib/dialog-focus';
import { canStartHarness, describeHarnessAvailability } from '../lib/harness-availability';
import { formatRelativeTime, PERMISSION_MODE_LABELS } from '../lib/harness-meta';
import { isImeComposing } from '../lib/ime';
import { resolveNewSessionHarness } from '../lib/new-session-harness';
import { Slot } from '../slots';
import { BoundSessionSurface, useBoundSessionPlugin } from '../slots/BoundSessionSurface';
import { useAppStore, type ActiveModal } from '../stores/app-store';
import { HarnessBadge } from './BrandMark';
import { CommandPaletteModal, KeyboardShortcuts } from './CommandPalette';
import { HarnessIntegrationModal } from './HarnessIntegrationModal';
import { ModelPicker } from './ModelPicker';
import { MergeBackReviewModal } from './OrchestratorBoard';
import { SessionExplorerModal } from './SessionExplorerModal';
import {
  ContextPreviewModal,
  HandoffModal,
} from './StudioModals';
import { WorktreeManagerModal } from './WorktreeManagerModal';

const modalTitles: Partial<Record<NonNullable<ActiveModal>, string>> = {
  new_session: '新建会话',
  add_workspace: '添加工作区',
  mcp: '跨 CLI MCP 管理',
  usage: '配额与用量',
  risk_rules: '审批规则',
  handoff: '会话交接',
  context_preview: '上下文预览',
  keyboard_shortcuts: '快捷键',
  worktrees: '工作树管理',
  session_explorer: '会话浏览器',
  subagent_merge_back: '合并审查',
};

export function ModalHost() {
  const { activeModal, openModal, paletteInitialQuery } = useAppStore(useShallow((state) => ({
    activeModal: state.activeModal,
    openModal: state.openModal,
    paletteInitialQuery: state.paletteInitialQuery,
  })));
  const dialogRef = useRef<HTMLDivElement>(null);
  const isPalette = activeModal === 'command_palette';
  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog || isPalette) return;
    const origin = document.activeElement;
    (dialog.querySelector<HTMLElement>('[data-dialog-initial-focus]') ?? dialog).focus({ preventScroll: true });
    return () => {
      if (origin instanceof HTMLElement && origin.isConnected) origin.focus({ preventScroll: true });
    };
  }, [activeModal, isPalette]);
  if (!activeModal) return null;

  const isWide =
    activeModal === 'plugins' ||
    activeModal === 'mcp' ||
    activeModal === 'usage' ||
    activeModal === 'context_preview' ||
    activeModal === 'worktrees' ||
    activeModal === 'session_explorer' ||
    activeModal === 'risk_rules' ||
    activeModal === 'subagent_merge_back';

  return (
    <div
      className="hm-dialog-backdrop fixed inset-0 z-50 flex items-center justify-center p-4"
      onClick={() => openModal(null)}
    >
      <div
        ref={dialogRef}
        tabIndex={isPalette ? undefined : -1}
        role={isPalette ? undefined : 'dialog'}
        aria-modal={isPalette ? undefined : true}
        aria-label={modalTitles[activeModal]}
        className={`hm-dialog w-full ${
          activeModal === 'usage' ? 'max-w-[1160px]' : isWide ? 'max-w-[860px]' : 'max-w-[600px]'
        }`}
        style={{
          backgroundColor: 'var(--bg-surface)',
          border: '1px solid var(--border-strong)',
          boxShadow: 'var(--shadow-float)',
        }}
        onClick={(e) => e.stopPropagation()}
        onKeyDown={(event) => {
          if (isPalette || event.defaultPrevented || isImeComposing(event, false)) return;
          if (trapDialogTab(event, event.currentTarget) || event.key !== 'Escape') return;
          event.stopPropagation();
          openModal(null);
        }}
      >
        {activeModal === 'risk_rules' && <RiskRulesDialog onClose={() => openModal(null)} />}
        {activeModal === 'new_session' && <NewSessionModal onClose={() => openModal(null)} />}
        {activeModal === 'add_workspace' && <AddWorkspaceModal onClose={() => openModal(null)} />}
        {(activeModal === 'mcp' || activeModal === 'usage') && (
          <HarnessIntegrationModal key={activeModal} kind={activeModal} onClose={() => openModal(null)} />
        )}
        {activeModal === 'handoff' && <HandoffModal onClose={() => openModal(null)} />}
        {activeModal === 'context_preview' && (
          <ContextPreviewModal onClose={() => openModal(null)} />
        )}
        {activeModal === 'command_palette' && (
          <CommandPaletteModal key={paletteInitialQuery} initialQuery={paletteInitialQuery} onClose={() => openModal(null)} />
        )}
        {activeModal === 'keyboard_shortcuts' && <KeyboardShortcuts onClose={() => openModal(null)} />}
        {activeModal === 'worktrees' && <WorktreeManagerModal onClose={() => openModal(null)} />}
        {activeModal === 'session_explorer' && <SessionExplorerModal onClose={() => openModal(null)} />}
        {activeModal === 'subagent_merge_back' && (
          <MergeBackReviewModal onClose={() => openModal(null)} />
        )}
      </div>
    </div>
  );
}

// Resolve the same requests-view peer as the chat entry, without importing
// its implementation or borrowing a chat surface's session/authorization.
function RiskRulesDialog({ onClose }: { onClose: () => void }) {
  const session = useAppStore(s => s.sessions.find(item => item.id === s.selectedSessionId) ?? null);
  const plugin = useBoundSessionPlugin('runtime.requests.view.v1', session);
  const available = plugin?.contributes.slots?.some(item => item.id === 'requests-rules' && item.slot === 'workspace.pages' && item.ui);
  return <>
    <ModalHeader title="审批规则" onClose={onClose} />
    {available ? <div className="flex h-[min(68dvh,600px)] min-h-0 flex-col">
      <BoundSessionSurface plugin={plugin} session={session} surface="requests-rules" />
    </div> : <p role="status" className="p-5 text-sm text-[var(--text-secondary)]">
      当前审批视图未提供独立的规则编辑页。请在会话中打开「风险规则」，或在插件中心检查审批视图绑定。
    </p>}
  </>;
}

function ModalHeader({
  title,
  subtitle,
  onClose,
}: {
  title: string;
  subtitle?: string;
  onClose: () => void;
}) {
  return (
    <div
      className="hm-dialog-heading flex items-start justify-between gap-4 px-5 py-4"
      style={{ borderBottom: '1px solid var(--border-hairline)' }}
    >
      <div>
        <h3 className="text-[15.5px] font-semibold tracking-tight text-[var(--text-primary)]">
          {title}
        </h3>
        {subtitle && <p className="mt-0.5 text-[12px] text-[var(--text-muted)]">{subtitle}</p>}
      </div>
      <button
        type="button"
        onClick={onClose}
        aria-label="关闭"
        className="cursor-pointer rounded-lg p-1.5 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
      >
        <X size={16} />
      </button>
    </div>
  );
}

function NewSessionModal({ onClose }: { onClose: () => void }) {
  const {
    harnesses,
    workspaces,
    selectedWorkspaceId,
    newSessionPresetHarnessId,
    discoveredSessions,
    loadDiscoveredSessions,
    createSession,
    importNativeSession,
    addWorkspace,
    openHistoryImportPage,
    openModal,
    pushToast,
  } = useAppStore();

  const [tab, setTab] = useState<'new' | 'resume'>('new');
  const [workspaceId, setWorkspaceId] = useState(
    selectedWorkspaceId ?? workspaces[0]?.id ?? '',
  );
  const [newPath, setNewPath] = useState('');
  const [engineChoice, setEngineChoice] = useState<{
    harnessId: string | null;
    model: string | null;
    effort: ReasoningEffort | '';
  }>({ harnessId: null, model: null, effort: '' });
  const [permissionMode, setPermissionMode] = useState<PermissionMode>('accept_edits');
  const [createWorktree, setCreateWorktree] = useState(false);
  const [worktreeBranch, setWorktreeBranch] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyError, setHistoryError] = useState<string | null>(null);
  const [historyLimit, setHistoryLimit] = useState(20);
  const [moreHistory, setMoreHistory] = useState(false);

  // Discovery can finish after the dialog opens. Only user choices live in state.
  const selectedHarness = resolveNewSessionHarness(harnesses, engineChoice.harnessId, newSessionPresetHarnessId);
  const harnessId = selectedHarness?.id;
  const engineReady = canStartHarness(selectedHarness);
  const openHarnessSettings = () => {
    onClose();
    openModal('harnesses');
  };
  const model = harnessId === engineChoice.harnessId ? engineChoice.model : null;
  const effort = harnessId === engineChoice.harnessId ? engineChoice.effort : '';
  const selectedWorkspace = workspaces.find((w) => w.id === workspaceId);
  const selectedModelMeta = selectedHarness?.models.find((m) => m.id === model) ?? null;
  const availableEfforts =
    selectedModelMeta?.supportedEfforts && selectedModelMeta.supportedEfforts.length > 0
      ? selectedModelMeta.supportedEfforts
      : selectedHarness?.capabilities.reasoningEfforts ?? [];

  useEffect(() => {
    if (tab !== 'resume') return;
    setHistoryLoading(true);
    setHistoryError(null);
    let mounted = true;
    void loadDiscoveredSessions(historyLimit)
      .then((hasMore) => { if (mounted) setMoreHistory(hasMore); })
      .catch((err: Error) => { if (mounted) setHistoryError(err.message); })
      .finally(() => { if (mounted) setHistoryLoading(false); });
    return () => { mounted = false; };
  }, [tab, historyLimit, loadDiscoveredSessions]);

  const handlePickFolder = async () => {
    const picked = await window.harnessMateBridge?.pickDirectory();
    if (picked) {
      const ws = await addWorkspace(picked);
      setWorkspaceId(ws.id);
    }
  };

  const handleSubmit = async (draftOnly = false) => {
    if (submitting || !harnessId || (draftOnly ? engineReady : !engineReady)) return;
    setSubmitting(true);
    try {
      let targetWsId = workspaceId;
      if (!targetWsId && newPath.trim()) {
        const ws = await addWorkspace(newPath.trim());
        targetWsId = ws.id;
      }
      if (!targetWsId) {
        pushToast({ kind: 'warning', title: '请先选择或输入本地工作区目录' });
        return;
      }

      await createSession({
        workspaceId: targetWsId,
        harnessId,
        model: draftOnly ? null : model || null,
        reasoningEffort: draftOnly ? null : effort || null,
        permissionMode: draftOnly ? 'plan' : permissionMode,
        createWorktree: !draftOnly && createWorktree && Boolean(selectedWorkspace?.isGitRepo),
        worktreeBranch: draftOnly ? undefined : worktreeBranch.trim() || undefined,
      });
    } catch (err) {
      pushToast({
        kind: 'error',
        title: '创建会话失败',
        body: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setSubmitting(false);
    }
  };

  const handleResumeDiscovered = async (item: (typeof discoveredSessions)[number]) => {
    setSubmitting(true);
    try {
      if (!item.source) throw new Error('此历史条目缺少来源信息');
      await importNativeSession({
        workspaceId: workspaceId || undefined,
        source: item.source,
        nativeSessionId: item.nativeSessionId,
      });
    } catch (err) {
      pushToast({
        kind: 'error',
        title: '接管历史会话失败',
        body: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div>
      <ModalHeader
        title="新建共享任务会话"
        subtitle="所有已注册 CLI 引擎共享同一会话与任务账本，进入对话后可随时无缝切换"
        onClose={onClose}
      />

      <div className="flex gap-2 px-5 pt-3">
        <SegmentBtn active={tab === 'new'} onClick={() => setTab('new')}>
          <Plus size={13} />
          新建会话
        </SegmentBtn>
        <SegmentBtn active={tab === 'resume'} onClick={() => setTab('resume')}>
          <History size={13} />
          导入本机会话
        </SegmentBtn>
      </div>

      {tab === 'new' ? (
        <div className="space-y-4 p-5">
          {/* Workspace */}
          <div>
            <label className="mb-1.5 block text-[11.5px] font-medium text-[var(--text-secondary)]">
              本地工作区目录
            </label>
            {workspaces.length > 0 ? (
              <div className="flex gap-2">
                <select
                  value={workspaceId}
                  onChange={(e) => setWorkspaceId(e.target.value)}
                  className="flex-1 rounded-xl px-3 py-2 text-[13px] text-[var(--text-primary)] focus:outline-none"
                  style={{
                    backgroundColor: 'var(--bg-elevated)',
                    border: '1px solid var(--border-hairline)',
                  }}
                >
                  {workspaces.map((w) => (
                    <option key={w.id} value={w.id}>
                      {w.name} — {w.rootPath}
                    </option>
                  ))}
                </select>
                {window.harnessMateBridge && (
                  <button
                    type="button"
                    onClick={() => void handlePickFolder()}
                    className="inline-flex cursor-pointer items-center gap-1.5 rounded-xl px-3 py-2 text-[12px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
                    style={{ border: '1px solid var(--border-hairline)' }}
                  >
                    <FolderOpen size={14} />
                    选择文件夹
                  </button>
                )}
              </div>
            ) : (
              <div className="flex gap-2">
                <input
                  value={newPath}
                  onChange={(e) => setNewPath(e.target.value)}
                  placeholder="输入绝对路径，例如 D:\Projects\my-app"
                  className="font-mono-code flex-1 rounded-xl px-3 py-2 text-[12.5px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none"
                  style={{
                    backgroundColor: 'var(--bg-elevated)',
                    border: '1px solid var(--border-hairline)',
                  }}
                />
                {window.harnessMateBridge && (
                  <button
                    type="button"
                    onClick={() => void handlePickFolder()}
                    className="inline-flex cursor-pointer items-center gap-1.5 rounded-xl px-3 py-2 text-[12px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
                    style={{ border: '1px solid var(--border-hairline)' }}
                  >
                    <FolderOpen size={14} />
                    浏览
                  </button>
                )}
              </div>
            )}
          </div>

          {/* Harness Cards */}
          <div>
            <label className="mb-1.5 block text-[11.5px] font-medium text-[var(--text-secondary)]">
              初始执笔引擎（随时可在会话内无缝切换）
            </label>
            <div className="grid gap-2" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(min(132px, 100%), 1fr))' }}>
              {harnesses.map((h) => {
                const active = harnessId === h.id;
                const ready = canStartHarness(h);
                const status = describeHarnessAvailability(h);
                return (
                  <button
                    key={h.id}
                    type="button"
                    aria-pressed={active}
                    aria-label={ready ? undefined : `${h.displayName}：${status.label}，仅可用于本地草稿`}
                    title={ready ? status.hint : h.healthMessage || status.hint}
                    onClick={() => setEngineChoice({ harnessId: h.id, model: null, effort: '' })}
                    className="min-w-0 flex cursor-pointer flex-col gap-1.5 rounded-xl p-3 text-left transition-all [overflow-wrap:anywhere]"
                    style={{
                      backgroundColor: active ? 'var(--bg-active)' : 'var(--bg-elevated)',
                      border: `1px solid ${active ? 'var(--border-focus)' : 'var(--border-hairline)'}`,
                      opacity: ready ? 1 : 0.65,
                    }}
                  >
                    <HarnessBadge kind={h.kind} label={h.displayName} presentation={h.presentation} compact />
                    <span className="font-mono-code text-[10.5px] text-[var(--text-muted)]">
                      {ready ? `就绪${h.version ? ` · v${h.version}` : ''} · ${h.models.length} 模型` : `${status.label} · 仅草稿`}
                    </span>
                  </button>
                );
              })}
            </div>
            {!engineReady && (
              <p className="mt-2 text-[11px] text-[var(--text-muted)]">
                {selectedHarness
                  ? `${selectedHarness.displayName} ${describeHarnessAvailability(selectedHarness).label}。仍可只创建本地草稿，不会启动 CLI 或创建工作树。`
                  : '暂时没有就绪的引擎。可以先安装或登录，也可以选择一个已注册的引擎来创建本地草稿。'}
                {' '}
                <button type="button" className="underline text-[var(--accent-indigo)]" onClick={openHarnessSettings}>打开 CLI 引擎设置</button>
              </p>
            )}
          </div>

          {/* Grouped Searchable Model + Effort + Mode */}
          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
            <div>
              <label className="mb-1 block text-[11px] text-[var(--text-muted)]">实时模型目录</label>
              <ModelPicker
                models={selectedHarness?.models ?? []}
                disabled={!engineReady}
                value={model}
                defaultModelId={selectedHarness?.defaultModelId}
                placement="bottom"
                onChange={(nextModel) => {
                  if (harnessId) setEngineChoice({ harnessId, model: nextModel, effort: '' });
                }}
              />
            </div>
            <div>
              <label className="mb-1 block text-[11px] text-[var(--text-muted)]">推理强度</label>
              <select
                value={effort}
                disabled={!engineReady}
                onChange={(e) => {
                  if (harnessId) setEngineChoice({ harnessId, model, effort: e.target.value as ReasoningEffort | '' });
                }}
                className="w-full rounded-xl px-2.5 py-1.5 text-[12px] text-[var(--text-primary)] focus:outline-none"
                style={{
                  backgroundColor: 'var(--bg-elevated)',
                  border: '1px solid var(--border-hairline)',
                }}
              >
                <option value="">默认</option>
                {availableEfforts.map((eff) => (
                  <option key={eff} value={eff}>
                    {eff}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="mb-1 block text-[11px] text-[var(--text-muted)]">权限策略</label>
              <select
                value={permissionMode}
                disabled={!engineReady}
                onChange={(e) => setPermissionMode(e.target.value as PermissionMode)}
                className="w-full rounded-xl px-2.5 py-1.5 text-[12px] text-[var(--text-primary)] focus:outline-none"
                style={{
                  backgroundColor: 'var(--bg-elevated)',
                  border: '1px solid var(--border-hairline)',
                }}
              >
                {(
                  selectedHarness?.capabilities.permissionModes ?? ['plan', 'accept_edits', 'auto']
                ).map((mode) => (
                  <option key={mode} value={mode}>
                    {PERMISSION_MODE_LABELS[mode]?.label ?? mode}
                  </option>
                ))}
              </select>
            </div>
          </div>

          {/* Optional Git Worktree Isolation */}
          {engineReady && selectedWorkspace?.isGitRepo && (
            <div
              className="rounded-xl p-3"
              style={{
                backgroundColor: 'var(--bg-elevated)',
                border: '1px solid var(--border-hairline)',
              }}
            >
              <label className="flex cursor-pointer items-center justify-between gap-2 text-[12.5px]">
                <span className="inline-flex items-center gap-2 text-[var(--text-primary)]">
                  <GitBranch size={14} className="text-[var(--accent-indigo)]" />
                  创建独立 Git Worktree（多 Agent 并行防文件冲突）
                </span>
                <input
                  type="checkbox"
                  checked={createWorktree}
                  onChange={(e) => setCreateWorktree(e.target.checked)}
                />
              </label>
              {createWorktree && (
                <input
                  value={worktreeBranch}
                  onChange={(e) => setWorktreeBranch(e.target.value)}
                  placeholder="可选新分支名，留空自动生成 hm/..."
                  className="font-mono-code mt-2.5 w-full rounded-lg px-2.5 py-1.5 text-[12px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none"
                  style={{
                    backgroundColor: 'var(--bg-surface)',
                    border: '1px solid var(--border-hairline)',
                  }}
                />
              )}
            </div>
          )}

          <div className="flex flex-wrap justify-end gap-2 pt-2">
            {!engineReady && selectedHarness && (
              <button
                type="button"
                disabled={submitting}
                onClick={() => void handleSubmit(true)}
                className="hm-ui-button text-[12px] disabled:opacity-40"
              >
                仅创建本地草稿
              </button>
            )}
            <button
              type="button"
              onClick={onClose}
              className="cursor-pointer rounded-xl px-4 py-2 text-[12.5px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
            >
              取消
            </button>
            <button
              type="button"
              disabled={submitting || !engineReady}
              onClick={() => void handleSubmit()}
              className="cursor-pointer rounded-xl px-4 py-2 text-[12.5px] font-medium text-white transition-opacity hover:opacity-90 disabled:opacity-40"
              style={{ backgroundColor: 'var(--accent-indigo)' }}
            >
              {submitting ? '创建中…' : '创建并进入对话'}
            </button>
          </div>
        </div>
      ) : (
        <div className="max-h-[420px] space-y-2 overflow-y-auto p-5">
          <div className="flex flex-wrap items-center justify-between gap-2 pb-1">
            <label className="flex flex-wrap items-center gap-2 text-[12px] text-[var(--text-secondary)]">
              原工作目录不可用时
              <select
                aria-label="历史会话的备用工作区"
                value={workspaceId}
                onChange={(event) => setWorkspaceId(event.target.value)}
                className="min-w-0 rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-elevated)] px-2 py-1"
              >
                <option value="">选择本地工作区</option>
                {workspaces.map((workspace) => <option key={workspace.id} value={workspace.id}>{workspace.name}</option>)}
              </select>
            </label>
            <button
              type="button"
              onClick={() => openHistoryImportPage()}
              className="cursor-pointer rounded-lg border border-[var(--border-focus)] px-2.5 py-1 text-[11px] font-medium text-[var(--accent-indigo)] hover:bg-[var(--bg-active)]"
            >
              打开完整历史导入工作页
            </button>
          </div>
          {historyLoading || historyError || discoveredSessions.length === 0 ? (
            <div className="py-10 text-center text-[12.5px] text-[var(--text-muted)]">
              {historyLoading ? '正在查找本机会话…' : historyError || '未发现 Codex、Claude Code 或 Antigravity 的本地会话。'}
            </div>
          ) : (
            discoveredSessions.map((item) => (
              <div
                key={`${item.source}-${item.nativeSessionId}`}
                className="flex items-center justify-between gap-3 rounded-xl px-3.5 py-2.5"
                style={{
                  backgroundColor: 'var(--bg-elevated)',
                  border: '1px solid var(--border-hairline)',
                }}
              >
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <HarnessBadge kind={item.harnessKind} compact />
                    <span className="shrink-0 text-[10px] text-[var(--text-muted)]">
                      {item.source?.endsWith('_desktop') ? '桌面端' : 'CLI'}
                    </span>
                    <span className="truncate text-[12.5px] font-medium text-[var(--text-primary)]">
                      {item.title}
                    </span>
                  </div>
                  <div className="mt-1 truncate font-mono-code text-[11px] text-[var(--text-muted)]">
                    {item.cwd ?? item.nativeSessionId} · {formatRelativeTime(item.updatedAt)}
                  </div>
                </div>
                <button
                  type="button"
                  disabled={submitting}
                  onClick={() => void handleResumeDiscovered(item)}
                  className="shrink-0 cursor-pointer rounded-lg px-3 py-1.5 text-[11.5px] font-medium text-[var(--accent-indigo)] transition-colors hover:bg-[var(--bg-active)]"
                  style={{ border: '1px solid var(--border-focus)' }}
                >
                  导入对话
                </button>
              </div>
            ))
          )}
          {moreHistory && !historyLoading && !historyError && (
            <button
              type="button"
              disabled={submitting}
              onClick={() => setHistoryLimit((limit) => Math.min(1000, limit + 30))}
              className="w-full rounded-lg py-2 text-[12px] text-[var(--accent-indigo)] hover:bg-[var(--bg-hover)]"
            >
              加载更早的会话
            </button>
          )}
        </div>
      )}
    </div>
  );
}

function AddWorkspaceModal({ onClose }: { onClose: () => void }) {
  const { addWorkspace, pushToast } = useAppStore();
  const [rootPath, setRootPath] = useState('');
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);

  const handlePick = async () => {
    const picked = await window.harnessMateBridge?.pickDirectory();
    if (picked) setRootPath(picked);
  };

  const handleSave = async () => {
    if (!rootPath.trim() || busy) return;
    setBusy(true);
    try {
      await addWorkspace(rootPath.trim(), name.trim() || undefined);
      onClose();
    } catch (err) {
      pushToast({
        kind: 'error',
        title: '添加工作区失败',
        body: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div>
      <ModalHeader title="添加本地项目工作区" subtitle="为多 Harness 会话指定本地根目录" onClose={onClose} />
      <form className="space-y-4 p-5" onSubmit={(event) => { event.preventDefault(); void handleSave(); }}>
        <div>
          <label htmlFor="workspace-root-path" className="mb-1.5 block text-[12px] text-[var(--text-secondary)]">目录路径</label>
          <div className="flex gap-2">
            <input
              id="workspace-root-path"
              data-dialog-initial-focus
              value={rootPath}
              onChange={(e) => setRootPath(e.target.value)}
              placeholder="例如 D:\Code\my-project"
              className="font-mono-code flex-1 rounded-xl px-3 py-2 text-[12.5px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none"
              style={{
                backgroundColor: 'var(--bg-elevated)',
                border: '1px solid var(--border-hairline)',
              }}
            />
            {window.harnessMateBridge && (
              <button
                type="button"
                onClick={() => void handlePick()}
                className="inline-flex cursor-pointer items-center gap-1.5 rounded-xl px-3 py-2 text-[12px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
                style={{ border: '1px solid var(--border-hairline)' }}
              >
                <FolderOpen size={14} />
                浏览
              </button>
            )}
          </div>
        </div>
        <div>
          <label htmlFor="workspace-display-name" className="mb-1.5 block text-[12px] text-[var(--text-secondary)]">
            显示名称（可选）
          </label>
          <input
            id="workspace-display-name"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="默认使用文件夹名"
            className="w-full rounded-xl px-3 py-2 text-[13px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none"
            style={{
              backgroundColor: 'var(--bg-elevated)',
              border: '1px solid var(--border-hairline)',
            }}
          />
        </div>
        <div className="flex justify-end gap-2">
          <button
            type="button"
            onClick={onClose}
            className="cursor-pointer rounded-xl px-4 py-2 text-[12.5px] text-[var(--text-secondary)]"
          >
            取消
          </button>
          <button
            type="submit"
            disabled={!rootPath.trim() || busy}
            className="cursor-pointer rounded-xl px-4 py-2 text-[12.5px] font-medium text-white disabled:opacity-40"
            style={{ backgroundColor: 'var(--accent-indigo)' }}
          >
            确认添加
          </button>
        </div>
      </form>
    </div>
  );
}

function SegmentBtn({
  active,
  onClick,
  children,
}: {
  active: boolean;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg px-3 py-1.5 text-[12px] font-medium transition-colors"
      style={{
        backgroundColor: active ? 'var(--bg-active)' : 'transparent',
        color: active ? 'var(--accent-indigo)' : 'var(--text-secondary)',
        border: `1px solid ${active ? 'var(--border-focus)' : 'var(--border-hairline)'}`,
      }}
    >
      {children}
    </button>
  );
}

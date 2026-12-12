import type { Session } from '@harnessmate/protocol';
import { createContext, memo, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { daemonApi } from '../api/client';
import type { ExtensionTurnBlock, TimelineMinimapEntry, UnknownTurnBlock, WorkGroupProjection, WorkStepBlock } from '../lib/work-groups';
import { useAppStore } from '../stores/app-store';
import { BoundSessionSurface, useBoundSessionPlugin } from './BoundSessionSurface';

const STUDIO = 'session.studio.v1';
type Plugin = ReturnType<typeof useBoundSessionPlugin>;
const StudioContext = createContext<Plugin>(undefined);

export function StudioScope({ session, children }: { session: Session; children: ReactNode }) {
  const plugin = useBoundSessionPlugin(STUDIO, session);
  return <StudioContext.Provider value={plugin}>{children}</StudioContext.Provider>;
}

function useNearViewport<T extends HTMLElement>() {
  const element = useRef<T>(null);
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    if (!element.current) return;
    if (typeof IntersectionObserver === 'undefined') {
      setVisible(true);
      return;
    }
    const observer = new IntersectionObserver(([entry]) => setVisible(Boolean(entry?.isIntersecting)), { rootMargin: '240px' });
    observer.observe(element.current);
    return () => observer.disconnect();
  }, []);
  return { element, visible };
}

function WorkStep({ session, block, plugin }: { session: Session; block: WorkStepBlock; plugin: Plugin }) {
  const [open, setOpen] = useState(block.status === 'failed');
  const callId = 'toolCallId' in block ? block.toolCallId : undefined;
  const canStream = block.type === 'command_execution' || (block.type === 'tool_call' && block.toolKind === 'shell');
  const live = useAppStore((state) => open && canStream && callId ? state.liveCommandOutputByKey[`${session.id}::${callId}`] : undefined);
  const streamDone = live?.done === true;
  const subscribe = useAppStore((state) => state.subscribeCommandOutput);
  useEffect(() => {
    if (plugin && open && canStream && callId && !streamDone) return subscribe(session.id, callId);
  }, [plugin, open, canStream, session.id, callId, streamDone, subscribe]);
  const summary = block.type === 'command_execution' ? block.command
    : block.type === 'reasoning' ? '分析过程' : block.summary;
  return (
    <details open={open} onToggle={(event) => setOpen(event.currentTarget.open)} data-item-id={block.blockId}>
      <summary className="cursor-pointer break-words px-2 py-1 text-xs">{summary}</summary>
      {open && <BoundSessionSurface
        plugin={plugin}
        session={session}
        surface="studio-tool"
        props={{ block, liveOutput: live?.text, itemId: block.blockId, toolCallId: callId }}
        onAction={(action, params, signal) => {
          if (action === 'readOutput') {
            const textOffset = typeof params.offset === 'number' ? Math.max(0, Math.floor(params.offset)) : 0;
            return daemonApi.getSessionTurnItem(session.id, block.blockId, { textOffset, maxChars: 65_536 }, signal);
          }
          if (action === 'openFile' && typeof params.path === 'string' && block.type === 'file_change'
            && block.files.some(({ path }) => path === params.path)) {
            const line = typeof params.line === 'number' && Number.isSafeInteger(params.line) && params.line > 0
              ? params.line : undefined;
            const result = useAppStore.getState().navigateToFile({
              workspaceId: session.workspaceId, sessionId: session.id, path: params.path, line, preserveSession: true,
            });
            if (!result.opened) throw new Error(result.message ?? '无法打开此文件');
            return result;
          }
          throw new Error('此条目不支持该操作');
        }}
      />}
    </details>
  );
}

function FallbackWorkStep({ session, block }: { session: Session; block: WorkStepBlock }) {
  const [open, setOpen] = useState(block.status === 'failed' || block.status === 'running');
  const summary =
    block.type === 'command_execution'
      ? block.command
      : block.type === 'reasoning'
        ? '思考过程'
        : block.summary;
  const statusColor =
    block.status === 'failed'
      ? 'var(--accent-rose)'
      : block.status === 'running'
        ? 'var(--accent-indigo)'
        : 'var(--accent-emerald)';
  return (
    <details
      open={open}
      onToggle={(event) => setOpen(event.currentTarget.open)}
      data-item-id={block.blockId}
      className="mt-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--code-bg)]/60 px-2.5 py-1.5"
    >
      <summary className="flex cursor-pointer items-center gap-2 text-[11.5px] text-[var(--text-secondary)]">
        <span className="h-1.5 w-1.5 shrink-0 rounded-full" style={{ backgroundColor: statusColor }} />
        <span className="min-w-0 flex-1 truncate font-medium text-[var(--text-primary)]">{summary}</span>
        {block.status === 'running' && <span className="text-[10.5px] text-[var(--accent-indigo)]">进行中…</span>}
      </summary>
      {open && (
        <div className="mt-1.5 space-y-1.5 border-t border-[var(--border-hairline)] pt-1.5 text-[11.5px] text-[var(--text-secondary)]">
          {block.type === 'reasoning' && (
            <div className="max-h-48 overflow-auto whitespace-pre-wrap break-words text-[var(--text-secondary)]">
              {block.text}
            </div>
          )}
          {block.type === 'command_execution' && (
            <pre className="font-mono-code max-h-48 overflow-auto whitespace-pre-wrap break-words rounded-md bg-[var(--code-bg)] p-2 text-[11px] text-[var(--text-primary)]">
              {block.outputPreview || block.command}
            </pre>
          )}
          {block.type === 'file_change' && (
            <div className="flex flex-wrap gap-1.5">
              {block.files.map((f) => (
                <button
                  key={f.path}
                  type="button"
                  onClick={() =>
                    void useAppStore.getState().navigateToFile({
                      workspaceId: session.workspaceId,
                      sessionId: session.id,
                      path: f.path,
                      preserveSession: true,
                    })
                  }
                  className="font-mono-code cursor-pointer rounded-md border border-[var(--border-hairline)] bg-[var(--bg-elevated)] px-2 py-0.5 text-[11px] text-[var(--accent-cyan,var(--accent-indigo))] underline decoration-dotted hover:border-[var(--border-focus)]"
                >
                  {f.path}
                </button>
              ))}
            </div>
          )}
          {block.type === 'tool_call' && (
            <div className="font-mono-code max-h-44 overflow-auto whitespace-pre-wrap break-words text-[11px] text-[var(--text-secondary)]">
              {block.outputPreview || block.summary}
            </div>
          )}
        </div>
      )}
    </details>
  );
}

export const StudioWorkGroup = memo(function StudioWorkGroup({ session, group, onDraftSummary, compactTitle }: {
  session: Session;
  group: WorkGroupProjection;
  onDraftSummary?: (sessionId: string, summary: string) => void;
  compactTitle?: string;
}) {
  const plugin = useContext(StudioContext);
  const { element, visible } = useNearViewport<HTMLElement>();
  const [expanded, setExpanded] = useState<boolean | undefined>();
  const open = expanded ?? (group.status === 'running' ? true : !group.collapsedByDefault);
  const groupProps = useMemo(
    () => ({ groupId: group.groupId, status: group.status, durationMs: group.durationMs, activeStep: group.activeStepTitle }),
    [group.groupId, group.status, group.durationMs, group.activeStepTitle],
  );
  return (
    <section ref={element} data-testid="work-group-row" data-work-state={compactTitle ? group.status : undefined} className="rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-surface)]/55 p-2">
      <div className="flex min-w-0 items-center gap-1">
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setExpanded(!open)}
          className="flex min-w-0 flex-1 cursor-pointer items-center justify-between gap-2 px-2 py-1 text-left text-xs text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
        >
          <span className="truncate">{compactTitle ? <><strong>{compactTitle} 工作过程</strong>
            <small className="hm-v10-log-count"> {group.blocks.length} 步</small></> : group.summaryText}</span>
          <span className="shrink-0 text-[10.5px] text-[var(--text-muted)]">{open ? '收起' : '展开详情'}</span>
        </button>
        {onDraftSummary && <button
          className="hm-blue-fold-draft-work"
          type="button"
          title="只带入这组的步骤摘要，不会自动发送"
          onClick={() => onDraftSummary(session.id, group.summaryText)}
        >带到草稿</button>}
      </div>
      {open && (
        plugin ? (
          <>
            <div className={compactTitle ? 'hm-v10-group-extension' : 'min-h-8'}>
              {visible && <BoundSessionSurface plugin={plugin} session={session} surface="studio-work-group"
                defaultHeight={32}
                props={groupProps} />}
            </div>
            {group.blocks.map((block) => <WorkStep key={block.blockId} session={session} block={block} plugin={plugin} />)}
          </>
        ) : (
          <div className="mt-1 space-y-1">
            {group.blocks.map((block) => <FallbackWorkStep key={block.blockId} session={session} block={block} />)}
          </div>
        )
      )}
    </section>
  );
});

export function StudioExtension({ session, block }: { session: Session; block: ExtensionTurnBlock | UnknownTurnBlock }) {
  const plugin = useContext(StudioContext);
  const { element, visible } = useNearViewport<HTMLDivElement>();
  const originalType = block.type === 'unknown_block' ? block.originalType : block.type;
  return (
    <div ref={element} data-item-id={block.blockId} className="min-h-6">
      {plugin && visible ? <BoundSessionSurface plugin={plugin} session={session} surface="studio-extension" props={{ block }} />
        : <p title={originalType} className="text-xs text-[var(--text-muted)]">
          {block.title || originalType} · {block.fallbackSummary}{!plugin && ' · 扩展视图不可用'}
        </p>}
    </div>
  );
}

export const StudioMinimap = memo(function StudioMinimap({ session, entries, activeTurnId }: {
  session: Session; entries: readonly TimelineMinimapEntry[]; activeTurnId?: string | null;
}) {
  const plugin = useContext(StudioContext);
  const minimapProps = useMemo(() => ({ entries, activeTurnId }), [entries, activeTurnId]);
  if (!plugin || entries.length < 3) return null;
  return (
    <aside className="hidden w-9 shrink-0 overflow-y-auto xl:block" aria-label="对话轮次小地图">
      <BoundSessionSurface plugin={plugin} session={session} surface="studio-timeline"
        props={minimapProps} defaultHeight={160}
        onAction={(action, params) => {
          const turn = entries.find((item) => item.kind === 'turn' && item.id === params.turnId);
          if (action === 'jump' && turn) useAppStore.getState().focusTurn({ sessionId: session.id, turnId: turn.id });
        }} />
    </aside>
  );
});

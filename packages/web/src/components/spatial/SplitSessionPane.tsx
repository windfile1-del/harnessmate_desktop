import type { CanonicalEvent, HarnessInfo, Session } from '@harnessmate/protocol';
import {
  ArrowLeftRight,
  ArrowUp,
  CheckCircle2,
  Loader2,
  RefreshCw,
  Wrench,
  X,
  XCircle,
} from 'lucide-react';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { daemonApi } from '../../api/client';
import { playCrystalSfx } from '../../lib/atmosphere';
import { resolveHarnessMeta } from '../../lib/harness-meta';
import { projectSessionEvents } from '../../lib/projector';
import { isNearTimelineTail, syncTimelineTail } from '../../lib/timeline-follow';
import { HarnessBadge } from '../BrandMark';
import { MarkdownView } from '../MarkdownView';

export function SplitSessionPane({
  sessions,
  harnesses,
  sessionId,
  primarySessionId,
  onChangeSessionId,
  onSwapWithPrimary,
  onSendTurn,
  onClose,
}: {
  sessions: Session[];
  harnesses: HarnessInfo[];
  sessionId: string | null;
  primarySessionId: string | null;
  onChangeSessionId: (id: string) => void;
  onSwapWithPrimary: (id: string) => void;
  onSendTurn: (sessionId: string, text: string) => Promise<void>;
  onClose: () => void;
}) {
  const session = useMemo(
    () =>
      sessions.find((s) => s.id === sessionId) ??
      sessions.find((s) => s.id !== primarySessionId) ??
      sessions[0] ??
      null,
    [sessions, sessionId, primarySessionId],
  );

  const [events, setEvents] = useState<CanonicalEvent[]>([]);
  const [loading, setLoading] = useState(false);
  const [draft, setDraft] = useState('');
  const [sending, setSending] = useState(false);
  const scrollRef = useRef<HTMLDivElement>(null);
  const timelineContentRef = useRef<HTMLDivElement>(null);
  const followBottom = useRef(true);

  const activeId = session?.id ?? null;
  const activeLastSeq = session?.lastSeq ?? 0;
  const activeUpdatedAt = session?.updatedAt ?? 0;
  const isRunning = session?.status === 'running' || session?.status === 'awaiting_approval';

  const loadEvents = async (sid: string, silent = false) => {
    if (!silent) setLoading(true);
    try {
      const res = await daemonApi.getSessionEvents(sid, 0);
      setEvents(res.events ?? []);
    } catch {
      // ignore transient errors
    } finally {
      if (!silent) setLoading(false);
    }
  };

  useEffect(() => {
    if (!activeId) {
      setEvents([]);
      return;
    }
    void loadEvents(activeId, false);
  }, [activeId]);

  useEffect(() => {
    if (!activeId) return;
    void loadEvents(activeId, true);
  }, [activeId, activeLastSeq, activeUpdatedAt]);

  useEffect(() => {
    if (!activeId || !isRunning) return;
    const timer = setInterval(() => {
      void loadEvents(activeId, true);
    }, 2200);
    return () => clearInterval(timer);
  }, [activeId, isRunning]);

  const timeline = useMemo(() => projectSessionEvents(events), [events]);

  useLayoutEffect(() => {
    followBottom.current = true;
  }, [activeId]);

  useLayoutEffect(() => {
    syncTimelineTail(scrollRef.current, followBottom.current);
  }, [activeId, timeline.turns]);

  const hasTurns = timeline.turns.length > 0;
  useEffect(() => {
    const viewport = scrollRef.current;
    const content = timelineContentRef.current;
    if (!hasTurns || !viewport || !content || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => syncTimelineTail(viewport, followBottom.current));
    observer.observe(viewport);
    observer.observe(content);
    return () => observer.disconnect();
  }, [activeId, hasTurns]);

  const harness = session ? harnesses.find((h) => h.id === session.harnessId) ?? null : null;
  const meta = session
    ? resolveHarnessMeta(
        { harness, harnessId: session.harnessId, harnessKind: session.harnessKind },
        harnesses,
      )
    : null;

  const handleSend = async () => {
    const trimmed = draft.trim();
    if (!session || !trimmed || sending) return;
    setSending(true);
    setDraft('');
    playCrystalSfx('tap');
    try {
      await onSendTurn(session.id, trimmed);
      await loadEvents(session.id, true);
    } finally {
      setSending(false);
    }
  };

  return (
    <section
      data-testid="split-session-pane"
      className="hm-spatial-card hm-liquid-glass hm-glint flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
    >
      <header className="hm-conversation-bar flex h-[50px] shrink-0 items-center justify-between gap-2 px-3.5">
        <div className="flex min-w-0 items-center gap-2">
          {session && meta && (
            <HarnessBadge
              kind={session.harnessKind}
              label={harness?.displayName ?? meta.shortLabel}
              presentation={harness?.presentation}
              compact
            />
          )}
          <select
            aria-label="选择分屏会话"
            value={session?.id ?? ''}
            onChange={(e) => {
              if (e.target.value) {
                playCrystalSfx('tap');
                onChangeSessionId(e.target.value);
              }
            }}
            className="max-w-[200px] truncate rounded-full border border-[var(--lg-border)] bg-[var(--bg-elevated)] px-2.5 py-1 text-[11.5px] font-semibold text-[var(--text-primary)] outline-none focus:border-[var(--border-focus)]"
          >
            {sessions.map((s) => (
              <option key={s.id} value={s.id} style={{ background: 'var(--bg-surface-solid)' }}>
                {s.title}
              </option>
            ))}
          </select>
        </div>

        <div className="flex shrink-0 items-center gap-1">
          {session && (
            <>
              <button
                type="button"
                title="刷新分屏对话"
                onClick={() => void loadEvents(session.id, false)}
                className="grid h-7 w-7 cursor-pointer place-items-center rounded-full text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              >
                <RefreshCw size={12.5} className={loading ? 'animate-spin' : ''} />
              </button>
              <button
                type="button"
                title="交换到主屏"
                onClick={() => {
                  playCrystalSfx('tap');
                  onSwapWithPrimary(session.id);
                }}
                className="hm-liquid-pill inline-flex h-7 cursor-pointer items-center gap-1 rounded-full px-2.5 text-[11px] font-semibold text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
              >
                <ArrowLeftRight size={11.5} />
                <span>主屏</span>
              </button>
            </>
          )}
          <button
            type="button"
            title="退出分屏双开"
            aria-label="退出分屏双开"
            onClick={() => {
              playCrystalSfx('tap');
              onClose();
            }}
            className="grid h-7 w-7 cursor-pointer place-items-center rounded-full text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            <X size={13.5} />
          </button>
        </div>
      </header>

      <div
        ref={scrollRef}
        className="min-h-0 flex-1 overflow-y-auto px-4 py-4"
        onScroll={(event) => {
          const viewport = event.currentTarget;
          if (viewport.clientHeight) followBottom.current = isNearTimelineTail(viewport);
        }}
      >
        {!session ? (
          <div className="py-12 text-center text-[12.5px] text-[var(--text-muted)]">
            暂无可分屏展示的其他会话，新建一个会话即可左右双开对比协作。
          </div>
        ) : loading && timeline.turns.length === 0 ? (
          <div className="flex items-center justify-center gap-2 py-12 text-[12.5px] text-[var(--text-muted)]">
            <Loader2 size={14} className="animate-spin text-[var(--accent-indigo)]" />
            <span>正在加载会话历史…</span>
          </div>
        ) : timeline.turns.length === 0 ? (
          <div className="py-12 text-center text-[12.5px] text-[var(--text-muted)]">
            该会话暂无消息记录，可在下方直接向 {harness?.displayName ?? session.harnessId} 发送指令。
          </div>
        ) : (
          <div ref={timelineContentRef} className="space-y-5">
            {timeline.turns.slice(-24).map((turn) => (
              <div key={turn.turnId} className="space-y-3">
                {turn.userText && (
                  <div className="flex justify-end">
                    <div
                      className="max-w-[86%] rounded-[18px] rounded-tr-sm px-3.5 py-2 text-[13px] leading-relaxed whitespace-pre-wrap text-[var(--text-primary)]"
                      style={{
                        background: 'var(--lg-active-grad)',
                        border: '1px solid var(--lg-border-strong)',
                      }}
                    >
                      {turn.userText}
                    </div>
                  </div>
                )}

                {turn.tools.length > 0 && (
                  <div className="flex flex-wrap gap-1.5">
                    {turn.tools.slice(0, 6).map((tool) => (
                      <span
                        key={tool.toolCallId}
                        className="font-mono-code inline-flex items-center gap-1 rounded-full border border-[var(--lg-border)] bg-[var(--bg-elevated)] px-2.5 py-0.5 text-[10.5px] text-[var(--text-secondary)]"
                      >
                        <Wrench size={10} />
                        <span className="max-w-[160px] truncate">{tool.summary}</span>
                        {tool.status === 'running' && <Loader2 size={10} className="animate-spin text-[var(--accent-indigo)]" />}
                        {tool.status === 'success' && <CheckCircle2 size={10} className="text-[var(--accent-emerald)]" />}
                        {tool.status === 'error' && <XCircle size={10} className="text-[var(--accent-rose)]" />}
                      </span>
                    ))}
                  </div>
                )}

                {turn.assistantText && (
                  <div className="rounded-2xl border border-[var(--lg-border)] bg-[var(--bg-elevated)] px-3.5 py-2.5">
                    <MarkdownView content={turn.assistantText} />
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
      </div>

      {session && (
        <div className="shrink-0 p-3 pt-1">
          <div className="hm-composer flex items-end gap-2 p-2">
            <textarea
              rows={1}
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  void handleSend();
                }
              }}
              placeholder={`向右侧分屏 ${harness?.displayName ?? session.harnessId} 发送指令...`}
              className="max-h-24 min-h-[32px] flex-1 resize-none bg-transparent px-2 py-1 text-[12.5px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] outline-none"
            />
            <button
              type="button"
              disabled={!draft.trim() || sending || isRunning}
              onClick={() => void handleSend()}
              className="hm-primary grid h-8 w-8 shrink-0 cursor-pointer place-items-center rounded-full disabled:opacity-40"
              title="发送到右侧分屏会话"
            >
              {sending || isRunning ? <Loader2 size={13.5} className="animate-spin" /> : <ArrowUp size={15} />}
            </button>
          </div>
        </div>
      )}
    </section>
  );
}

import type { GitStatusSummary, Session, SessionCheckpointRecord } from '@harnessmate/protocol';
import { X } from 'lucide-react';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { dispatchHmUiEvent, playCrystalSfx } from '../../lib/atmosphere';
import { formatTokenCount, resolveContextWindowMeter } from '../../lib/harness-meta';

export type FloatingWidgetId = 'note' | 'pomo' | 'telemetry' | 'git';

const NOTE_KEY = 'hm_desktop_scratchpad_v1';
const SNIPPETS_KEY = 'hm_desktop_snippets_v1';

interface PromptSnippet {
  id: string;
  title: string;
  text: string;
}

const DEFAULT_SNIPPETS: PromptSnippet[] = [
  { id: 'review', title: '严格代码评审', text: '/review 请重点检查本次改动的边界条件、性能与架构边界。' },
  { id: 'test', title: '补充回归单测', text: '/test 为本次修改补充 Vitest 回归测试，覆盖异常分支。' },
  { id: 'explain', title: '核心架构速览', text: '/explain 用简洁结构概括当前模块职责与核心数据流。' },
];

function DraggableGlassWindow({
  title,
  initialPos,
  width = 272,
  onClose,
  children,
}: {
  title: string;
  initialPos: { left?: number; right?: number; top?: number; bottom?: number };
  width?: number;
  onClose: () => void;
  children: ReactNode;
}) {
  const boxRef = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ x: number; y: number } | null>(null);
  const dragRef = useRef<{ active: boolean; ox: number; oy: number }>({ active: false, ox: 0, oy: 0 });

  useEffect(() => {
    const onMove = (e: PointerEvent) => {
      if (!dragRef.current.active || !boxRef.current) return;
      const bw = boxRef.current.offsetWidth || width;
      const bh = boxRef.current.offsetHeight || 200;
      const nx = Math.max(8, Math.min(window.innerWidth - bw - 8, e.clientX - dragRef.current.ox));
      const ny = Math.max(52, Math.min(window.innerHeight - bh - 8, e.clientY - dragRef.current.oy));
      setPos({ x: nx, y: ny });
    };
    const onUp = () => {
      dragRef.current.active = false;
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    return () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };
  }, [width]);

  return (
    <section
      ref={boxRef}
      data-no-radial
      className="hm-floating-widget hm-liquid-strong animate-fade-up fixed z-40 flex flex-col overflow-hidden rounded-3xl"
      style={{
        width,
        ...(pos
          ? { left: pos.x, top: pos.y }
          : {
              left: initialPos.left,
              right: initialPos.right,
              top: initialPos.top,
              bottom: initialPos.bottom,
            }),
      }}
    >
      <header
        onPointerDown={(e) => {
          if ((e.target as HTMLElement).closest('button')) return;
          const rect = boxRef.current?.getBoundingClientRect();
          if (!rect) return;
          dragRef.current = { active: true, ox: e.clientX - rect.left, oy: e.clientY - rect.top };
        }}
        className="flex cursor-grab items-center justify-between border-b border-[var(--lg-border)] px-3.5 py-2.5 text-[12px] font-bold text-[var(--text-primary)] active:cursor-grabbing"
        style={{ background: 'rgba(255,255,255,0.04)' }}
      >
        <span>{title}</span>
        <button
          type="button"
          aria-label={`关闭${title}`}
          onClick={onClose}
          className="grid h-6 w-6 cursor-pointer place-items-center rounded-full text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
        >
          <X size={13} />
        </button>
      </header>
      <div className="flex flex-col gap-2.5 p-3 text-[12px]">{children}</div>
    </section>
  );
}

export function FloatingWidgets({
  openWidgets,
  onCloseWidget,
  session,
  git,
  checkpoints,
  noteText,
  onNoteTextChange,
  onOpenUsage,
  onOpenGitDiff,
  onRefreshGit,
  onNotify,
}: {
  openWidgets: Record<FloatingWidgetId, boolean>;
  onCloseWidget: (id: FloatingWidgetId) => void;
  session: Session | null;
  git: GitStatusSummary | null;
  checkpoints: SessionCheckpointRecord[] | undefined;
  noteText: string;
  onNoteTextChange: (next: string) => void;
  onOpenUsage: () => void;
  onOpenGitDiff: () => void;
  onRefreshGit: () => void;
  onNotify: (title: string, body?: string) => void;
}) {
  const [noteTab, setNoteTab] = useState<'note' | 'snippets'>('note');
  const [snippets, setSnippets] = useState<PromptSnippet[]>(() => {
    try {
      const saved = localStorage.getItem(SNIPPETS_KEY);
      if (saved) {
        const parsed = JSON.parse(saved) as PromptSnippet[];
        if (Array.isArray(parsed) && parsed.length > 0) return parsed;
      }
    } catch {
      // ignore
    }
    return DEFAULT_SNIPPETS;
  });

  // Pomodoro state
  const [pomoMax, setPomoMax] = useState(25 * 60);
  const [pomoSec, setPomoSec] = useState(25 * 60);
  const [pomoRun, setPomoRun] = useState(false);

  useEffect(() => {
    if (!pomoRun) return;
    const timer = setInterval(() => {
      setPomoSec((prev) => {
        if (prev > 1) return prev - 1;
        setPomoRun(false);
        playCrystalSfx('done');
        dispatchHmUiEvent('hm:loomi-say', {
          mood: 'happy',
          text: '🍅 专注番茄钟完成！站起来伸个懒腰吧~',
        });
        onNotify('🍅 专注番茄钟完成！', '适当休息 5 分钟再继续冲刺');
        return 0;
      });
    }, 1000);
    return () => clearInterval(timer);
  }, [pomoRun, onNotify]);

  const saveSnippets = (next: PromptSnippet[]) => {
    setSnippets(next);
    try {
      localStorage.setItem(SNIPPETS_KEY, JSON.stringify(next));
    } catch {
      // ignore
    }
  };

  const contextMeter = resolveContextWindowMeter(session?.usage);
  const fmtMMSS = (s: number) => `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;

  return (
    <>
      {openWidgets.note && (
        <DraggableGlassWindow
          title="📝 灵感便签 & Prompt 片段"
          initialPos={{ left: 84, bottom: 26 }}
          width={290}
          onClose={() => onCloseWidget('note')}
        >
          <div className="flex gap-1 rounded-full bg-[var(--bg-elevated)] p-1">
            <button
              type="button"
              onClick={() => setNoteTab('note')}
              className={`flex-1 cursor-pointer rounded-full py-1 text-[11px] font-semibold transition-colors ${
                noteTab === 'note' ? 'bg-[var(--bg-active)] text-[var(--text-primary)]' : 'text-[var(--text-secondary)]'
              }`}
            >
              随手便签
            </button>
            <button
              type="button"
              onClick={() => setNoteTab('snippets')}
              className={`flex-1 cursor-pointer rounded-full py-1 text-[11px] font-semibold transition-colors ${
                noteTab === 'snippets' ? 'bg-[var(--bg-active)] text-[var(--text-primary)]' : 'text-[var(--text-secondary)]'
              }`}
            >
              快捷片段 ({snippets.length})
            </button>
          </div>

          {noteTab === 'note' ? (
            <>
              <textarea
                value={noteText}
                onChange={(e) => {
                  onNoteTextChange(e.target.value);
                  try {
                    localStorage.setItem(NOTE_KEY, e.target.value);
                  } catch {
                    // ignore
                  }
                }}
                placeholder="随手记录临时思路、报错片段或待办（自动本地保存）..."
                className="h-[116px] w-full resize-none rounded-xl border border-[var(--lg-border)] bg-[var(--code-bg)] p-2.5 text-[12px] leading-relaxed text-[var(--text-primary)] outline-none focus:border-[var(--border-focus)]"
              />
              <div className="flex gap-1.5">
                <button
                  type="button"
                  onClick={() => {
                    if (!noteText.trim()) return;
                    playCrystalSfx('tap');
                    dispatchHmUiEvent('hm:insert-draft', { text: noteText, replace: false });
                    onNotify('已插入到当前会话输入框');
                  }}
                  className="hm-primary flex-1 cursor-pointer rounded-full py-1.5 text-[11.5px] font-semibold"
                >
                  ↳ 插入输入框
                </button>
                <button
                  type="button"
                  onClick={() => {
                    const trimmed = noteText.trim();
                    if (!trimmed) return;
                    const title = (trimmed.split('\n')[0] ?? '').slice(0, 14) || '自定义片段';
                    saveSnippets([{ id: `snip_${Date.now()}`, title, text: trimmed }, ...snippets].slice(0, 12));
                    setNoteTab('snippets');
                    playCrystalSfx('tap');
                    onNotify('已保存为快捷 Prompt 片段');
                  }}
                  className="hm-ui-button text-[11px]"
                >
                  + 存片段
                </button>
              </div>
            </>
          ) : (
            <div className="max-h-[168px] space-y-1.5 overflow-y-auto">
              {snippets.map((sn) => (
                <div
                  key={sn.id}
                  className="flex items-center justify-between gap-2 rounded-xl border border-[var(--lg-border)] bg-[var(--bg-elevated)] px-2.5 py-2"
                >
                  <button
                    type="button"
                    onClick={() => {
                      playCrystalSfx('tap');
                      dispatchHmUiEvent('hm:insert-draft', { text: sn.text, replace: false });
                      onNotify(`已插入「${sn.title}」`);
                    }}
                    className="min-w-0 flex-1 cursor-pointer text-left"
                  >
                    <div className="truncate font-semibold text-[var(--text-primary)]">{sn.title}</div>
                    <div className="truncate text-[10.5px] text-[var(--text-muted)]">{sn.text}</div>
                  </button>
                  <button
                    type="button"
                    title="删除片段"
                    onClick={() => saveSnippets(snippets.filter((x) => x.id !== sn.id))}
                    className="cursor-pointer rounded p-1 text-[10px] text-[var(--text-muted)] hover:text-[var(--accent-rose)]"
                  >
                    ✕
                  </button>
                </div>
              ))}
            </div>
          )}
        </DraggableGlassWindow>
      )}

      {openWidgets.pomo && (
        <DraggableGlassWindow
          title="🍅 专注番茄钟"
          initialPos={{ left: 390, bottom: 26 }}
          width={230}
          onClose={() => onCloseWidget('pomo')}
        >
          <div className="relative mx-auto grid h-[104px] w-[104px] place-items-center">
            <svg width="104" height="104" viewBox="0 0 104 104" style={{ transform: 'rotate(-90deg)' }}>
              <circle cx="52" cy="52" r="44" fill="none" stroke="var(--lg-border)" strokeWidth="7" />
              <circle
                cx="52"
                cy="52"
                r="44"
                fill="none"
                stroke="var(--accent-cyan, var(--accent-indigo))"
                strokeWidth="7"
                strokeLinecap="round"
                strokeDasharray="276.46"
                strokeDashoffset={(276.46 * (1 - pomoSec / Math.max(1, pomoMax))).toFixed(1)}
                style={{ transition: 'stroke-dashoffset 0.4s ease' }}
              />
            </svg>
            <div className="font-mono-code absolute text-[20px] font-extrabold text-[var(--text-primary)]">
              {fmtMMSS(pomoSec)}
            </div>
          </div>
          <div className="flex gap-1.5">
            <button
              type="button"
              onClick={() => {
                playCrystalSfx('tap');
                if (pomoSec === 0) setPomoSec(pomoMax);
                setPomoRun((v) => !v);
              }}
              className="hm-primary flex-1 cursor-pointer rounded-full py-1.5 text-[11.5px] font-semibold"
            >
              {pomoRun ? '⏸ 暂停' : '▶ 开始'}
            </button>
            <button
              type="button"
              onClick={() => {
                setPomoRun(false);
                setPomoMax(25 * 60);
                setPomoSec(25 * 60);
              }}
              className="hm-ui-button text-[11px]"
            >
              25m
            </button>
            <button
              type="button"
              onClick={() => {
                setPomoRun(false);
                setPomoMax(5 * 60);
                setPomoSec(5 * 60);
              }}
              className="hm-ui-button text-[11px]"
            >
              5m
            </button>
          </div>
        </DraggableGlassWindow>
      )}

      {openWidgets.telemetry && (
        <DraggableGlassWindow
          title="◯ 上下文能量仪表"
          initialPos={{ right: 170, top: 64 }}
          width={254}
          onClose={() => onCloseWidget('telemetry')}
        >
          {contextMeter ? (
            <>
              <div className="flex items-baseline justify-between">
                <span className="text-[var(--text-secondary)]">窗口占用</span>
                <strong
                  className="font-mono-code text-[20px]"
                  style={{
                    color:
                      contextMeter.level === 'critical'
                        ? 'var(--accent-rose)'
                        : contextMeter.level === 'warning'
                          ? 'var(--accent-star)'
                          : 'var(--accent-cyan, var(--accent-indigo))',
                  }}
                >
                  {contextMeter.usagePercent}%
                </strong>
              </div>
              <div className="h-2 overflow-hidden rounded-full bg-[var(--bg-elevated)]">
                <div
                  className="h-full rounded-full transition-all duration-300"
                  style={{
                    width: `${contextMeter.usagePercent}%`,
                    background: 'var(--action-bg)',
                  }}
                />
              </div>
              <div className="font-mono-code flex justify-between text-[11px] text-[var(--text-muted)]">
                <span>
                  {formatTokenCount(contextMeter.usedTokens)} / {formatTokenCount(contextMeter.maxTokens)}
                </span>
                {contextMeter.cacheHitRate !== null && (
                  <span style={{ color: 'var(--accent-emerald)' }}>Cache {contextMeter.cacheHitRate}%</span>
                )}
              </div>
            </>
          ) : (
            <div className="rounded-xl border border-[var(--lg-border)] bg-[var(--code-bg)] p-2.5 text-[11.5px] text-[var(--text-muted)]">
              {session ? '当前会话暂无上报的上下文统计，发送一轮消息后自动更新。' : '请先选择一个会话查看实时上下文窗口。'}
            </div>
          )}
          <div className="flex gap-1.5">
            <button
              type="button"
              onClick={() => {
                playCrystalSfx('tap');
                dispatchHmUiEvent('hm:insert-draft', { text: '/compact ', replace: true });
                onNotify('已将 /compact 填入输入框');
              }}
              className="hm-primary flex-1 cursor-pointer rounded-full py-1.5 text-[11.5px] font-semibold"
            >
              ⚡ /compact
            </button>
            <button type="button" onClick={onOpenUsage} className="hm-ui-button text-[11px]">
              用量详情 →
            </button>
          </div>
        </DraggableGlassWindow>
      )}

      {openWidgets.git && (
        <DraggableGlassWindow
          title="⎇ Git & 检查点速览"
          initialPos={{ right: 170, top: 248 }}
          width={254}
          onClose={() => onCloseWidget('git')}
        >
          {session ? (
            <>
              <div className="font-mono-code flex items-center justify-between text-[11.5px]">
                <span className="truncate text-[var(--accent-cyan, var(--accent-indigo))]">
                  {git?.branch || session.worktreeBranch || '工作区分支'}
                </span>
                <span className="text-[var(--text-muted)]">
                  {git ? `${git.changes.length} 改动` : '待刷新'}
                </span>
              </div>
              <div className="flex justify-between rounded-xl border border-[var(--lg-border)] bg-[var(--code-bg)] px-2.5 py-2 text-[11px] text-[var(--text-secondary)]">
                <span>安全检查点</span>
                <strong className="font-mono-code text-[var(--accent-emerald)]">
                  {checkpoints?.length ?? 0} 个可回滚
                </strong>
              </div>
              <div className="flex gap-1.5">
                <button
                  type="button"
                  onClick={() => {
                    playCrystalSfx('tap');
                    onOpenGitDiff();
                  }}
                  className="hm-primary flex-1 cursor-pointer rounded-full py-1.5 text-[11.5px] font-semibold"
                >
                  看 Diff →
                </button>
                <button
                  type="button"
                  onClick={() => {
                    playCrystalSfx('tap');
                    onRefreshGit();
                    onNotify('已刷新工作区 Git 状态');
                  }}
                  className="hm-ui-button text-[11px]"
                >
                  刷新
                </button>
              </div>
            </>
          ) : (
            <div className="text-[11.5px] text-[var(--text-muted)]">打开任意会话即可实时查看分支变更与检查点。</div>
          )}
        </DraggableGlassWindow>
      )}
    </>
  );
}

import { Bot, Hexagon, MessageSquare, Play, RefreshCw, Sparkles, X } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import type {
  AgyDiskSubagentDetail,
  AgyDiskSwarmBoardMessage,
  AgyDiskSwarmSnapshot,
} from '../shared/disk-context';

export interface HiveNodeItem {
  readonly id: string;
  readonly conversationId?: string;
  readonly name: string;
  readonly role: 'coordinator' | 'worker' | 'verifier';
  readonly state: 'running' | 'waiting' | 'requires_action' | 'failed' | 'killed' | 'unknown';
  readonly stateLabel: string;
  readonly model?: string;
  readonly task?: string;
  readonly pendingApprovals?: number;
}

export interface SwarmHiveCanvasProps {
  readonly title?: string;
  readonly goalLine?: string;
  readonly coordinatorName?: string;
  readonly coordinatorState?: HiveNodeItem['state'];
  readonly workers: readonly HiveNodeItem[];
  readonly board?: readonly AgyDiskSwarmBoardMessage[];
  readonly threads?: AgyDiskSwarmSnapshot['threads'];
  readonly selectedWorkerId?: string | null;
  readonly onSelectWorker?: (worker: HiveNodeItem) => void;
  readonly loadWorkerDetail?: (workerId: string) => Promise<AgyDiskSubagentDetail | null>;
  readonly onLaunchSwarm?: (prompt: string) => Promise<void>;
  readonly onRefresh?: () => void;
}

function hexPoints(cx: number, cy: number, r: number): string {
  const pts: string[] = [];
  for (let i = 0; i < 6; i += 1) {
    const angle = (Math.PI / 180) * (60 * i - 30);
    pts.push(`${(cx + r * Math.cos(angle)).toFixed(1)},${(cy + r * Math.sin(angle)).toFixed(1)}`);
  }
  return pts.join(' ');
}

function shortModelName(model?: string): string {
  if (!model) return '';
  return model
    .replace(/^gemini-/i, 'g-')
    .replace(/^claude-/i, 'c-')
    .replace(/-preview$/i, '')
    .slice(0, 18);
}

function statePalette(state: HiveNodeItem['state']): {
  stroke: string;
  fill: string;
  glow: string;
  dot: string;
  label: string;
} {
  switch (state) {
    case 'running':
      return {
        stroke: '#6366f1',
        fill: 'rgba(99, 102, 241, 0.17)',
        glow: 'rgba(99, 102, 241, 0.58)',
        dot: '#38bdf8',
        label: '工作中',
      };
    case 'waiting':
      return {
        stroke: '#10b981',
        fill: 'rgba(16, 185, 129, 0.13)',
        glow: 'rgba(16, 185, 129, 0.35)',
        dot: '#10b981',
        label: '待命',
      };
    case 'requires_action':
      return {
        stroke: '#f59e0b',
        fill: 'rgba(245, 158, 11, 0.16)',
        glow: 'rgba(245, 158, 11, 0.52)',
        dot: '#f59e0b',
        label: '需审批',
      };
    case 'failed':
      return {
        stroke: '#f43f5e',
        fill: 'rgba(244, 63, 94, 0.15)',
        glow: 'rgba(244, 63, 94, 0.45)',
        dot: '#f43f5e',
        label: '失败',
      };
    case 'killed':
      return {
        stroke: '#64748b',
        fill: 'rgba(100, 116, 139, 0.1)',
        glow: 'rgba(100, 116, 139, 0.15)',
        dot: '#64748b',
        label: '已结束',
      };
    default:
      return {
        stroke: '#94a3b8',
        fill: 'rgba(148, 163, 184, 0.1)',
        glow: 'rgba(148, 163, 184, 0.25)',
        dot: '#94a3b8',
        label: '观测中',
      };
  }
}

export function normalizeDiskPhase(phase: string, killed?: boolean): HiveNodeItem['state'] {
  if (killed) return 'killed';
  const norm = phase.trim().toLowerCase();
  if (norm === 'running' || norm === 'working' || norm === 'active' || norm === 'subagent_state_alive') {
    return 'running';
  }
  if (norm === 'waiting' || norm === 'idle' || norm === 'sleeping') return 'waiting';
  if (norm === 'requires_action' || norm === 'awaiting_approval') return 'requires_action';
  if (norm === 'failed' || norm === 'error') return 'failed';
  if (norm === 'killed' || norm === 'stopped' || norm === 'cancelled') return 'killed';
  return 'unknown';
}

/**
 * Interactive Hexagonal Swarm Hive ("蜂群效果") for AGY Native Swarm.
 * Renders Coordinator + concentric Worker hexagonal cells with animated synapse pulses,
 * real message board feed, and click-to-inspect real child conversation transcripts.
 */
export function SwarmHiveCanvas({
  title,
  goalLine,
  coordinatorName = 'coordinator',
  coordinatorState = 'waiting',
  workers,
  board = [],
  threads = [],
  selectedWorkerId,
  onSelectWorker,
  loadWorkerDetail,
  onLaunchSwarm,
  onRefresh,
}: SwarmHiveCanvasProps) {
  const [localSelectedId, setLocalSelectedId] = useState<string | null>(selectedWorkerId ?? null);
  const [detailState, setDetailState] = useState<{
    id: string;
    loading: boolean;
    data: AgyDiskSubagentDetail | null;
    error?: string;
  } | null>(null);
  const [launchPrompt, setLaunchPrompt] = useState('');
  const [launching, setLaunching] = useState(false);

  const activeWorkerId = selectedWorkerId ?? localSelectedId;
  const activeWorker = useMemo(
    () => workers.find((w) => w.id === activeWorkerId || w.conversationId === activeWorkerId) ?? null,
    [workers, activeWorkerId],
  );

  useEffect(() => {
    if (!activeWorker || !loadWorkerDetail) {
      setDetailState(null);
      return;
    }
    const targetId = activeWorker.conversationId || activeWorker.id;
    let cancelled = false;
    setDetailState({ id: targetId, loading: true, data: null });
    void loadWorkerDetail(targetId)
      .then((data) => {
        if (!cancelled) setDetailState({ id: targetId, loading: false, data });
      })
      .catch((err) => {
        if (!cancelled) {
          setDetailState({
            id: targetId,
            loading: false,
            data: null,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      });
    return () => {
      cancelled = true;
    };
  }, [activeWorker?.id, activeWorker?.conversationId, loadWorkerDetail]);

  const width = 640;
  const height = workers.length > 6 ? 380 : 316;
  const cx = width / 2;
  const cy = height / 2;

  const positionedWorkers = useMemo(() => {
    const count = workers.length;
    if (count === 0) return [];
    const innerCap = Math.min(count, 6);
    const innerRadius = count <= 3 ? 110 : 122;
    const outerRadius = 176;

    return workers.map((worker, idx) => {
      if (idx < innerCap) {
        const angle = -Math.PI / 2 + (idx * 2 * Math.PI) / innerCap;
        return {
          worker,
          x: cx + innerRadius * Math.cos(angle),
          y: cy + innerRadius * Math.sin(angle),
          r: 36,
        };
      }
      const outerIdx = idx - innerCap;
      const outerTotal = count - innerCap;
      const angle = -Math.PI / 2 + Math.PI / 6 + (outerIdx * 2 * Math.PI) / Math.max(1, outerTotal);
      return {
        worker,
        x: cx + outerRadius * Math.cos(angle),
        y: cy + outerRadius * Math.sin(angle),
        r: 31,
      };
    });
  }, [workers, cx, cy]);

  const recentSpeakers = useMemo(() => {
    const set = new Set<string>();
    for (const msg of board.slice(-6)) {
      set.add(msg.agent.toLowerCase());
    }
    return set;
  }, [board]);

  const activeCount = workers.filter((w) => w.state === 'running').length;
  const coordPalette = statePalette(activeCount > 0 ? 'running' : coordinatorState);

  const handleLaunch = async () => {
    if (!onLaunchSwarm || !launchPrompt.trim() || launching) return;
    setLaunching(true);
    try {
      await onLaunchSwarm(launchPrompt.trim());
      setLaunchPrompt('');
    } finally {
      setLaunching(false);
    }
  };

  return (
    <div className="agy-hive-shell space-y-3" data-testid="agy-swarm-hive-canvas">
      <div className="agy-hive-header flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-[var(--border-hairline)] px-3.5 py-2.5">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <span className="inline-flex h-6 w-6 items-center justify-center rounded-lg bg-[var(--accent-indigo-soft)] text-[var(--accent-indigo)]">
              <Hexagon size={14} aria-hidden="true" />
            </span>
            <h3 className="truncate text-[13px] font-semibold text-[var(--text-primary)]">
              {title || 'AGY Swarm 蜂群视图'}
            </h3>
            <span className="rounded-full bg-[var(--bg-elevated)] px-2 py-0.5 font-mono-code text-[10px] text-[var(--text-secondary)]">
              {workers.length > 0 ? `${workers.length} 蜂群成员 · ${activeCount} 活跃` : '蜂群待命'}
            </span>
          </div>
          {goalLine && (
            <p className="mt-1 truncate text-[11px] text-[var(--text-secondary)]">{goalLine}</p>
          )}
        </div>
        {onRefresh && (
          <button
            type="button"
            onClick={onRefresh}
            className="inline-flex cursor-pointer items-center gap-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-surface)] px-2.5 py-1 text-[11px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
          >
            <RefreshCw size={11} aria-hidden="true" />
            <span>同步蜂群</span>
          </button>
        )}
      </div>

      {/* Hexagonal Honeycomb SVG Stage */}
      <div className="agy-hive-stage relative overflow-hidden rounded-2xl border border-[var(--border-hairline)]">
        <svg
          viewBox={`0 0 ${width} ${height}`}
          className="block h-auto w-full select-none"
          role="img"
          aria-label="AGY Swarm 蜂群拓扑网络"
        >
          <defs>
            <pattern id="agy-hex-grid" width="36" height="31.18" patternUnits="userSpaceOnUse">
              <polygon
                points="18,1 35,9.5 35,26.5 18,35 1,26.5 1,9.5"
                fill="none"
                stroke="currentColor"
                strokeOpacity="0.06"
                strokeWidth="1"
              />
            </pattern>
            <radialGradient id="agy-hive-aura" cx="50%" cy="50%" r="50%">
              <stop offset="0%" stopColor={coordPalette.glow} stopOpacity="0.28" />
              <stop offset="65%" stopColor={coordPalette.stroke} stopOpacity="0.05" />
              <stop offset="100%" stopColor="transparent" stopOpacity="0" />
            </radialGradient>
            <filter id="agy-hex-glow" x="-30%" y="-30%" width="160%" height="160%">
              <feGaussianBlur stdDeviation="4" result="blur" />
              <feMerge>
                <feMergeNode in="blur" />
                <feMergeNode in="SourceGraphic" />
              </feMerge>
            </filter>
          </defs>

          <rect width={width} height={height} fill="url(#agy-hex-grid)" className="text-[var(--text-primary)]" />
          <circle cx={cx} cy={cy} r={166} fill="url(#agy-hive-aura)" />

          <circle
            cx={cx}
            cy={cy}
            r={122}
            fill="none"
            stroke="currentColor"
            strokeOpacity="0.1"
            strokeDasharray="4 6"
            className="text-[var(--accent-indigo)]"
          />
          {workers.length > 6 && (
            <circle
              cx={cx}
              cy={cy}
              r={176}
              fill="none"
              stroke="currentColor"
              strokeOpacity="0.07"
              strokeDasharray="3 8"
              className="text-[var(--accent-indigo)]"
            />
          )}

          {/* Animated Synapse Filaments & Signal Particles */}
          {positionedWorkers.map(({ worker, x, y }, idx) => {
            const pal = statePalette(worker.state);
            const isFlowing =
              worker.state === 'running' || recentSpeakers.has(worker.name.toLowerCase());
            const midX = (cx + x) / 2 + (idx % 2 === 0 ? 12 : -12);
            const midY = (cy + y) / 2 + (idx % 2 === 0 ? -10 : 10);
            const d = `M ${cx} ${cy} Q ${midX.toFixed(1)} ${midY.toFixed(1)} ${x.toFixed(1)} ${y.toFixed(1)}`;
            return (
              <g key={`link-${worker.id}`}>
                <path
                  d={d}
                  fill="none"
                  stroke={pal.stroke}
                  strokeOpacity={isFlowing ? 0.65 : 0.22}
                  strokeWidth={isFlowing ? 1.8 : 1.1}
                  strokeDasharray={worker.state === 'killed' ? '3 4' : isFlowing ? '5 4' : undefined}
                  className={isFlowing ? 'agy-hive-filament-active' : undefined}
                />
                {isFlowing && (
                  <>
                    <circle r="3.2" fill={pal.dot} filter="url(#agy-hex-glow)">
                      <animateMotion
                        dur={`${2.1 + (idx % 3) * 0.55}s`}
                        repeatCount="indefinite"
                        path={d}
                      />
                    </circle>
                    <circle r="2.2" fill="#a5b4fc" opacity="0.85">
                      <animateMotion
                        dur={`${2.8 + (idx % 2) * 0.6}s`}
                        begin={`${0.7 + idx * 0.2}s`}
                        repeatCount="indefinite"
                        keyPoints="1;0"
                        keyTimes="0;1"
                        calcMode="linear"
                        path={d}
                      />
                    </circle>
                  </>
                )}
              </g>
            );
          })}

          {/* Dormant Satellite Hexagons when Idle */}
          {workers.length === 0 &&
            [0, 1, 2, 3, 4, 5].map((idx) => {
              const angle = -Math.PI / 2 + (idx * 2 * Math.PI) / 6;
              const x = cx + 112 * Math.cos(angle);
              const y = cy + 112 * Math.sin(angle);
              return (
                <g key={`ghost-${idx}`} opacity="0.35">
                  <line
                    x1={cx}
                    y1={cy}
                    x2={x}
                    y2={y}
                    stroke="currentColor"
                    strokeOpacity="0.18"
                    strokeDasharray="3 5"
                    className="text-[var(--text-muted)]"
                  />
                  <polygon
                    points={hexPoints(x, y, 25)}
                    fill="var(--bg-surface)"
                    stroke="var(--border-hairline)"
                    strokeWidth="1.2"
                    strokeDasharray="3 3"
                  />
                </g>
              );
            })}

          {/* Central Coordinator Queen Hexagon */}
          <g className="agy-hive-coordinator">
            {activeCount > 0 && (
              <polygon
                points={hexPoints(cx, cy, 53)}
                fill="none"
                stroke={coordPalette.stroke}
                strokeWidth="1.5"
                strokeOpacity="0.45"
                className="agy-hive-pulse-ring"
              />
            )}
            <polygon
              points={hexPoints(cx, cy, 44)}
              fill="var(--bg-surface)"
              stroke={coordPalette.stroke}
              strokeWidth="2.2"
              filter={activeCount > 0 ? 'url(#agy-hex-glow)' : undefined}
            />
            <polygon points={hexPoints(cx, cy, 40)} fill={coordPalette.fill} />
            <circle cx={cx} cy={cy - 17} r="3.5" fill={coordPalette.dot} />
            <text
              x={cx}
              y={cy + 1}
              textAnchor="middle"
              className="fill-[var(--text-primary)] text-[11px] font-semibold"
            >
              @{coordinatorName}
            </text>
            <text
              x={cx}
              y={cy + 15}
              textAnchor="middle"
              className="fill-[var(--text-muted)] text-[9px]"
            >
              {workers.length > 0 ? '协调者' : '未启动'}
            </text>
          </g>

          {/* Interactive Worker Hexagon Cells */}
          {positionedWorkers.map(({ worker, x, y, r }) => {
            const pal = statePalette(worker.state);
            const isSelected =
              activeWorker?.id === worker.id ||
              (activeWorker?.conversationId && activeWorker.conversationId === worker.conversationId);
            const label = worker.name.length > 12 ? `${worker.name.slice(0, 11)}…` : worker.name;
            return (
              <g
                key={worker.id}
                role="button"
                tabIndex={0}
                aria-label={`查看蜂群成员 ${worker.name} (${worker.stateLabel}) 对话`}
                className="agy-hive-worker cursor-pointer"
                onClick={() => {
                  setLocalSelectedId(worker.conversationId || worker.id);
                  onSelectWorker?.(worker);
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    setLocalSelectedId(worker.conversationId || worker.id);
                    onSelectWorker?.(worker);
                  }
                }}
              >
                {worker.state === 'running' && (
                  <polygon
                    points={hexPoints(x, y, r + 7)}
                    fill="none"
                    stroke={pal.stroke}
                    strokeWidth="1.2"
                    strokeOpacity="0.5"
                    className="agy-hive-pulse-ring"
                  />
                )}
                <polygon
                  points={hexPoints(x, y, r)}
                  fill="var(--bg-surface)"
                  stroke={isSelected ? '#38bdf8' : pal.stroke}
                  strokeWidth={isSelected ? 2.6 : 1.7}
                  strokeDasharray={worker.state === 'killed' ? '3 3' : undefined}
                />
                <polygon points={hexPoints(x, y, r - 3.5)} fill={pal.fill} />
                <circle cx={x} cy={y - 14} r="3" fill={pal.dot} />
                <text
                  x={x}
                  y={y + 2}
                  textAnchor="middle"
                  className="fill-[var(--text-primary)] text-[10px] font-semibold"
                >
                  {label}
                </text>
                <text
                  x={x}
                  y={y + 14}
                  textAnchor="middle"
                  className="fill-[var(--text-muted)] text-[8.5px]"
                >
                  {shortModelName(worker.model) || pal.label}
                </text>
                {(worker.pendingApprovals ?? 0) > 0 && (
                  <g>
                    <circle cx={x + r - 8} cy={y - r + 10} r="8" fill="#f59e0b" />
                    <text
                      x={x + r - 8}
                      y={y - r + 13}
                      textAnchor="middle"
                      fill="#0f172a"
                      className="text-[9px] font-bold"
                    >
                      {worker.pendingApprovals}
                    </text>
                  </g>
                )}
              </g>
            );
          })}
        </svg>

        {workers.length > 0 && (
          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border-hairline)] bg-[var(--bg-surface)]/80 px-3 py-1.5 text-[10.5px] text-[var(--text-muted)]">
            <span>点击任意六边形节点即可直接展开该成员的真实对话轨迹</span>
            <div className="flex items-center gap-3">
              <span className="inline-flex items-center gap-1"><i className="inline-block h-2 w-2 rounded-full bg-[#38bdf8]" />工作中</span>
              <span className="inline-flex items-center gap-1"><i className="inline-block h-2 w-2 rounded-full bg-[#10b981]" />待命</span>
              <span className="inline-flex items-center gap-1"><i className="inline-block h-2 w-2 rounded-full bg-[#f59e0b]" />需审批</span>
            </div>
          </div>
        )}
      </div>

      {/* Quick /swarm Launcher when Idle */}
      {workers.length === 0 && onLaunchSwarm && (
        <div className="rounded-2xl border border-[var(--border-hairline)] bg-[var(--bg-surface)] p-3">
          <div className="flex items-center gap-1.5 text-[11.5px] font-medium text-[var(--text-primary)]">
            <Sparkles size={13} className="text-[var(--accent-indigo)]" aria-hidden="true" />
            <span>在当前 AGY 会话启动原生 /swarm 蜂群协作</span>
          </div>
          <p className="mt-1 text-[11px] text-[var(--text-muted)]">
            输入协作目标后将直接向 Antigravity CLI 发送 <code>/swarm</code> 指令，Coordinator 会按需拆分并唤醒蜂群 Worker，实时映射至上方蜂群拓扑。
          </p>
          <div className="mt-2.5 flex gap-2">
            <input
              type="text"
              value={launchPrompt}
              onChange={(e) => setLaunchPrompt(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault();
                  void handleLaunch();
                }
              }}
              placeholder="例如：并行调研架构模块、修复测试回归并交叉评审…"
              className="min-w-0 flex-1 rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-elevated)] px-3 py-1.5 text-[11.5px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-[var(--border-focus)] focus:outline-none"
            />
            <button
              type="button"
              disabled={!launchPrompt.trim() || launching}
              onClick={() => void handleLaunch()}
              className="inline-flex shrink-0 cursor-pointer items-center gap-1.5 rounded-xl bg-[var(--accent-indigo)] px-3 py-1.5 text-[11.5px] font-medium text-white disabled:cursor-not-allowed disabled:opacity-50"
            >
              <Play size={12} aria-hidden="true" />
              <span>{launching ? '启动中…' : '启动 Swarm'}</span>
            </button>
          </div>
        </div>
      )}

      {/* Selected Worker Real Conversation Drawer */}
      {activeWorker && (
        <section
          className="rounded-2xl border border-[var(--border-focus)] bg-[var(--bg-surface)] p-3"
          data-testid="agy-hive-worker-conversation"
        >
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-hairline)] pb-2">
            <div className="flex min-w-0 items-center gap-2">
              <Bot size={14} className="shrink-0 text-[var(--accent-indigo)]" aria-hidden="true" />
              <span className="truncate text-[12.5px] font-semibold text-[var(--text-primary)]">
                @{activeWorker.name}
              </span>
              <span className="rounded-md bg-[var(--bg-elevated)] px-1.5 py-0.5 font-mono-code text-[10px] text-[var(--text-secondary)]">
                {activeWorker.stateLabel}
              </span>
              {activeWorker.model && (
                <span className="rounded-md bg-[var(--accent-indigo-soft)] px-1.5 py-0.5 font-mono-code text-[10px] text-[var(--accent-indigo)]">
                  {activeWorker.model}
                </span>
              )}
            </div>
            <button
              type="button"
              aria-label="关闭成员对话面板"
              onClick={() => setLocalSelectedId(null)}
              className="cursor-pointer rounded-lg p-1 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            >
              <X size={13} aria-hidden="true" />
            </button>
          </div>

          {activeWorker.task && (
            <p className="mt-2 rounded-lg bg-[var(--bg-elevated)] px-2.5 py-1.5 text-[11px] text-[var(--text-secondary)]">
              职责：{activeWorker.task}
            </p>
          )}

          <div className="mt-2.5 max-h-80 space-y-2 overflow-y-auto pr-1">
            {detailState?.loading ? (
              <p className="text-[11.5px] text-[var(--text-muted)]">正在读取该蜂群成员的原生对话记录…</p>
            ) : detailState?.error ? (
              <p className="text-[11.5px] text-[var(--accent-rose)]">读取失败：{detailState.error}</p>
            ) : detailState?.data?.messages && detailState.data.messages.length > 0 ? (
              detailState.data.messages.map((msg, idx) => (
                <article
                  key={`${msg.stepIndex}-${idx}`}
                  className="rounded-xl border border-[var(--border-hairline)] p-2.5 text-[11.5px]"
                  style={{
                    backgroundColor:
                      msg.role === 'assistant'
                        ? 'var(--bg-elevated)'
                        : msg.role === 'system'
                          ? 'var(--accent-indigo-soft)'
                          : 'var(--bg-surface)',
                  }}
                >
                  <div className="flex flex-wrap items-center justify-between gap-1 text-[10px] text-[var(--text-muted)]">
                    <span className="font-semibold text-[var(--text-primary)]">
                      {msg.role === 'assistant'
                        ? `@${activeWorker.name}`
                        : msg.role === 'user'
                          ? '用户'
                          : msg.role === 'system'
                            ? '任务派发 / 消息'
                            : '工具输出'}
                    </span>
                    <div className="flex items-center gap-2">
                      {msg.model && <span className="font-mono-code">{msg.model}</span>}
                      {msg.createdAt && <span>{new Date(msg.createdAt).toLocaleTimeString('zh-CN')}</span>}
                    </div>
                  </div>
                  {msg.thinking && (
                    <details className="mt-1 text-[10.5px] text-[var(--text-muted)]">
                      <summary className="cursor-pointer select-none">思考过程</summary>
                      <pre className="mt-1 whitespace-pre-wrap break-words font-sans">{msg.thinking}</pre>
                    </details>
                  )}
                  {msg.text && (
                    <pre className="mt-1 whitespace-pre-wrap break-words font-sans leading-relaxed text-[var(--text-primary)]">
                      {msg.text}
                    </pre>
                  )}
                  {msg.toolCalls && msg.toolCalls.length > 0 && (
                    <div className="mt-1.5 flex flex-wrap gap-1">
                      {msg.toolCalls.map((tc, tIdx) => (
                        <span
                          key={tIdx}
                          className="rounded bg-[var(--bg-surface)] px-1.5 py-0.5 font-mono-code text-[10px] text-[var(--accent-indigo)]"
                        >
                          {tc.name}
                          {tc.summary ? `(${tc.summary.slice(0, 48)})` : ''}
                        </span>
                      ))}
                    </div>
                  )}
                </article>
              ))
            ) : detailState?.data?.rawText ? (
              <pre className="whitespace-pre-wrap break-words font-mono-code text-[10.5px] text-[var(--text-secondary)]">
                {detailState.data.rawText}
              </pre>
            ) : (
              <p className="text-[11px] text-[var(--text-muted)]">
                暂无可读取的独立子对话轨迹（可能尚未生成首条响应）。
              </p>
            )}
          </div>
        </section>
      )}

      {/* Work Threads & Shared Message Board */}
      {(threads.length > 0 || board.length > 0) && (
        <div className="grid grid-cols-1 gap-3 lg:grid-cols-12">
          {threads.length > 0 && (
            <section className="space-y-1.5 rounded-2xl border border-[var(--border-hairline)] bg-[var(--bg-surface)] p-3 lg:col-span-5">
              <h4 className="text-[11px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                蜂群工作分组 ({threads.length})
              </h4>
              <div className="space-y-2">
                {threads.map((t) => (
                  <div
                    key={t.id}
                    className="rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-elevated)] p-2"
                  >
                    <div className="text-[11.5px] font-semibold text-[var(--text-primary)]">{t.title}</div>
                    {t.goal && <p className="mt-0.5 text-[10.5px] text-[var(--text-secondary)]">{t.goal}</p>}
                    {t.tasks.length > 0 && (
                      <div className="mt-1.5 flex flex-wrap gap-1">
                        {t.tasks.map((taskName) => (
                          <button
                            key={taskName}
                            type="button"
                            onClick={() => {
                              const match = workers.find((w) => w.name === taskName);
                              if (match) {
                                setLocalSelectedId(match.conversationId || match.id);
                                onSelectWorker?.(match);
                              }
                            }}
                            className="cursor-pointer rounded-md bg-[var(--accent-indigo-soft)] px-1.5 py-0.5 font-mono-code text-[10px] text-[var(--accent-indigo)] hover:opacity-85"
                          >
                            @{taskName}
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            </section>
          )}

          {board.length > 0 && (
            <section
              className={`space-y-2 rounded-2xl border border-[var(--border-hairline)] bg-[var(--bg-surface)] p-3 ${threads.length > 0 ? 'lg:col-span-7' : 'lg:col-span-12'}`}
            >
              <div className="flex items-center justify-between">
                <h4 className="inline-flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                  <MessageSquare size={12} aria-hidden="true" />
                  <span>蜂群共享看板 ({board.length})</span>
                </h4>
              </div>
              <div className="max-h-64 space-y-2 overflow-y-auto pr-1">
                {board.slice(-24).map((msg) => (
                  <article
                    key={msg.seq}
                    className="rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-elevated)] p-2 text-[11px]"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-1 text-[10px] text-[var(--text-muted)]">
                      <span className="font-mono-code font-semibold text-[var(--accent-indigo)]">
                        #{msg.seq} @{msg.agent}
                        {msg.kind ? ` · ${msg.kind}` : ''}
                      </span>
                      {msg.time && <span>{msg.time}</span>}
                    </div>
                    <p className="mt-1 whitespace-pre-wrap break-words leading-relaxed text-[var(--text-primary)]">
                      {msg.text.length > 420 ? `${msg.text.slice(0, 419)}…` : msg.text}
                    </p>
                  </article>
                ))}
              </div>
            </section>
          )}
        </div>
      )}
    </div>
  );
}

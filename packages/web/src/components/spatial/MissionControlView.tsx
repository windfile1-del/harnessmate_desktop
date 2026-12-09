import type { HarnessInfo, Session, Workspace } from '@harnessmate/protocol';
import {
  ArrowUpRight,
  Cpu,
  FolderGit2,
  GitFork,
  Plus,
  ShieldAlert,
  Sparkles,
} from 'lucide-react';
import { dispatchHmUiEvent, playCrystalSfx } from '../../lib/atmosphere';
import { canStartHarness, describeHarnessAvailability } from '../../lib/harness-availability';
import {
  formatRelativeTime,
  resolveContextWindowMeter,
  resolveHarnessMeta,
} from '../../lib/harness-meta';
import { HarnessBadge } from '../BrandMark';

export function MissionControlView({
  sessions,
  harnesses,
  workspaces,
  onSelectSession,
  onNewSession,
  onOpenHarnessSettings,
  onForkSession,
  onOpenWorkbench,
}: {
  sessions: Session[];
  harnesses: HarnessInfo[];
  workspaces: Workspace[];
  onSelectSession: (sessionId: string) => void;
  onNewSession: (harnessId?: string) => void;
  onOpenHarnessSettings: () => void;
  onForkSession: (sessionId: string) => void;
  onOpenWorkbench: (sessionId: string) => void;
}) {
  const wsMap = new Map(workspaces.map((w) => [w.id, w]));
  const harnessMap = new Map(harnesses.map((h) => [h.id, h]));

  const runningCount = sessions.filter((s) => s.status === 'running').length;
  const approvalCount = sessions.filter(
    (s) => s.status === 'awaiting_approval' || s.pendingApprovalCount > 0,
  ).length;
  const readyHarnesses = harnesses.filter(canStartHarness).length;

  const sortedSessions = [...sessions].sort((a, b) => {
    const score = (s: Session) =>
      s.status === 'awaiting_approval' || s.pendingApprovalCount > 0
        ? 3
        : s.status === 'running'
          ? 2
          : s.status === 'error'
            ? 1
            : 0;
    const diff = score(b) - score(a);
    return diff !== 0 ? diff : b.updatedAt - a.updatedAt;
  });

  return (
    <div
      data-testid="mission-control-view"
      className="h-full min-h-0 flex-1 overflow-y-auto px-5 py-4"
    >
      <div className="mx-auto flex max-w-[1200px] flex-col gap-4">
        {/* Top Live Telemetry Bento Banner */}
        <section className="hm-liquid-glass hm-glint flex flex-wrap items-center justify-between gap-4 rounded-3xl px-6 py-5">
          <div>
            <div className="flex items-center gap-2 text-[11.5px] font-bold text-[var(--accent-cyan,var(--accent-indigo))]">
              <Sparkles size={13} />
              <span>并行多 Agent 液态玻璃总控大屏</span>
            </div>
            <h1 className="mt-1 text-[21px] font-bold tracking-tight text-[var(--text-primary)]">
              {sessions.length} 个任务会话 ·{' '}
              <span style={{ color: 'var(--accent-emerald)' }}>{runningCount} 运行中</span> ·{' '}
              <span style={{ color: approvalCount > 0 ? 'var(--accent-star)' : 'var(--text-muted)' }}>
                {approvalCount} 待审批
              </span>
            </h1>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <span className="hm-liquid-pill font-mono-code inline-flex items-center gap-1.5 rounded-full px-3 py-1.5 text-[11.5px] text-[var(--text-secondary)]">
              <Cpu size={13} className="text-[var(--accent-emerald)]" />
              {readyHarnesses}/{harnesses.length} 引擎就绪
            </span>
            <button
              type="button"
              onClick={() => {
                playCrystalSfx('tap');
                dispatchHmUiEvent('hm:loomi-feed');
              }}
              className="hm-liquid-pill cursor-pointer rounded-full px-3 py-1.5 text-[11.5px] font-semibold text-[var(--text-primary)] hover:bg-[var(--bg-active)]"
            >
              🌟 喂星糖给 Loomi
            </button>
            <button
              type="button"
              onClick={() => {
                playCrystalSfx('tap');
                if (readyHarnesses > 0) onNewSession();
                else onOpenHarnessSettings();
              }}
              className="hm-primary inline-flex cursor-pointer items-center gap-1.5 rounded-full px-4 py-1.5 text-[12px] font-semibold"
            >
              <Plus size={14} />
              <span>{readyHarnesses > 0 ? '新建会话' : '配置 CLI 引擎'}</span>
            </button>
          </div>
        </section>

        {/* Live Session Bento Cards */}
        <section>
          <div className="mb-2.5 flex items-center justify-between px-1">
            <h2 className="text-[13.5px] font-bold text-[var(--text-primary)]">
              实时任务矩阵（待审批与运行中优先置顶）
            </h2>
            <span className="text-[11px] text-[var(--text-muted)]">
              点击卡片立即切入专注对话，或一键进入代码工作台
            </span>
          </div>

          {sortedSessions.length === 0 ? (
            <div className="hm-liquid-glass rounded-3xl p-10 text-center text-[var(--text-secondary)]">
              <p className="text-[13.5px] font-medium">暂无活跃会话</p>
              <p className="mt-1 text-[12px] text-[var(--text-muted)]">
                {readyHarnesses > 0 ? '点击下方任意就绪引擎，或右上角「新建会话」。' : '暂无就绪引擎，请先完成 CLI 配置和探测。'}
              </p>
            </div>
          ) : (
            <div className="hm-stagger-grid grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-3">
              {sortedSessions.map((s) => {
                const h = harnessMap.get(s.harnessId);
                const ws = wsMap.get(s.workspaceId);
                const meta = resolveHarnessMeta(
                  { harness: h, harnessId: s.harnessId, harnessKind: s.harnessKind },
                  harnesses,
                );
                const isApproval = s.status === 'awaiting_approval' || s.pendingApprovalCount > 0;
                const isRunning = s.status === 'running';
                const meter = resolveContextWindowMeter(s.usage);

                return (
                  <article
                    key={s.id}
                    onClick={() => {
                      playCrystalSfx('tap');
                      onSelectSession(s.id);
                    }}
                    className="hm-liquid-glass hm-glint group flex cursor-pointer flex-col justify-between gap-3 rounded-3xl p-4 transition-transform hover:-translate-y-0.5"
                    style={{
                      borderColor: isApproval
                        ? 'color-mix(in srgb, var(--accent-star) 60%, var(--lg-border))'
                        : isRunning
                          ? 'color-mix(in srgb, var(--accent-emerald) 55%, var(--lg-border))'
                          : undefined,
                    }}
                  >
                    <div className="space-y-2">
                      <div className="flex items-center justify-between gap-2">
                        <HarnessBadge
                          kind={s.harnessKind}
                          label={h?.displayName ?? meta.shortLabel}
                          presentation={h?.presentation}
                          compact
                        />
                        <span
                          className="font-mono-code inline-flex items-center gap-1 text-[10.5px] font-semibold"
                          style={{
                            color: isApproval
                              ? 'var(--accent-star)'
                              : isRunning
                                ? 'var(--accent-emerald)'
                                : s.status === 'error'
                                  ? 'var(--accent-rose)'
                                  : 'var(--text-muted)',
                          }}
                        >
                          {isApproval && <ShieldAlert size={11.5} />}
                          {isApproval
                            ? `待审批 (${s.pendingApprovalCount || 1})`
                            : isRunning
                              ? '运行中'
                              : formatRelativeTime(s.updatedAt)}
                        </span>
                      </div>

                      <h3 className="line-clamp-2 text-[14px] font-semibold text-[var(--text-primary)]">
                        {s.title}
                      </h3>

                      <div className="flex flex-wrap items-center gap-2 text-[11px] text-[var(--text-muted)]">
                        {ws && (
                          <span className="inline-flex items-center gap-1">
                            <FolderGit2 size={11} />
                            {ws.name}
                          </span>
                        )}
                        {s.actualModel && (
                          <span className="font-mono-code truncate opacity-85">
                            · {s.actualModel}
                          </span>
                        )}
                      </div>
                    </div>

                    <div className="space-y-2 border-t border-[var(--lg-border)] pt-2.5">
                      {meter && (
                        <div className="flex items-center gap-2">
                          <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-[var(--bg-elevated)]">
                            <div
                              className="h-full rounded-full"
                              style={{
                                width: `${meter.usagePercent}%`,
                                background: 'var(--action-bg)',
                              }}
                            />
                          </div>
                          <span className="font-mono-code text-[10px] text-[var(--text-muted)]">
                            {meter.usagePercent}%
                          </span>
                        </div>
                      )}

                      <div className="flex items-center justify-between gap-2">
                        <div className="flex gap-1.5">
                          <button
                            type="button"
                            disabled={isRunning}
                            onClick={(e) => {
                              e.stopPropagation();
                              playCrystalSfx('tap');
                              onForkSession(s.id);
                            }}
                            className="hm-ui-button inline-flex min-h-0 items-center gap-1 px-2.5 py-1 text-[10.5px] disabled:opacity-40"
                          >
                            <GitFork size={11} />
                            分叉
                          </button>
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              playCrystalSfx('tap');
                              onOpenWorkbench(s.id);
                            }}
                            className="hm-ui-button inline-flex min-h-0 items-center gap-1 px-2.5 py-1 text-[10.5px]"
                          >
                            看 Diff
                          </button>
                        </div>
                        <span className="inline-flex items-center gap-0.5 text-[11.5px] font-semibold text-[var(--accent-indigo)] transition-transform group-hover:translate-x-0.5">
                          进入 <ArrowUpRight size={12.5} />
                        </span>
                      </div>
                    </div>
                  </article>
                );
              })}
            </div>
          )}
        </section>

        {/* Quick Harness Launch Strip */}
        {harnesses.length > 0 && (
          <section>
            <h2 className="mb-2.5 px-1 text-[13.5px] font-bold text-[var(--text-primary)]">
              快速启动 CLI 引擎
            </h2>
            <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-4">
              {harnesses.map((h) => {
                const ready = canStartHarness(h);
                const status = describeHarnessAvailability(h);
                return (
                  <button
                    key={h.id}
                    type="button"
                    aria-label={ready ? `启动 ${h.displayName}` : `${h.displayName}：${status.label}，打开 CLI 引擎设置`}
                    title={ready ? status.hint : h.healthMessage || status.hint}
                    onClick={() => {
                      playCrystalSfx('tap');
                      if (ready) onNewSession(h.id);
                      else onOpenHarnessSettings();
                    }}
                    className="hm-liquid-glass hm-glint flex cursor-pointer items-center justify-between gap-2 rounded-2xl px-4 py-3 text-left transition-transform hover:-translate-y-0.5"
                  >
                    <div className="min-w-0 [overflow-wrap:anywhere]">
                      <HarnessBadge kind={h.kind} label={h.displayName} presentation={h.presentation} compact />
                      <div className="mt-1.5 truncate text-[11px] text-[var(--text-muted)]">
                        {ready ? (h.models.length > 0 ? `${h.models.length} 个模型` : h.protocolLabel) : status.label}
                      </div>
                    </div>
                    <span
                      className="font-mono-code shrink-0 text-[10.5px] font-semibold"
                      style={{ color: ready ? 'var(--accent-emerald)' : 'var(--text-muted)' }}
                    >
                      {ready ? '启动 →' : '去设置 →'}
                    </span>
                  </button>
                );
              })}
            </div>
          </section>
        )}
      </div>
    </div>
  );
}

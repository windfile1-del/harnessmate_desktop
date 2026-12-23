import { useEffect, useMemo, useRef, useState } from 'react';
import type { CanonicalEvent, PermissionMode, Session } from '@harnessmate/protocol';
import type { DeskApp } from './desk-types';
import { Icon, Surface } from './blue-ui';
import { Answer } from './Answer';
import { AtelierSelect } from './AtelierSelect';
import { ready } from './engine-profiles';
import { EngineLogo } from './brand-icons';
import { buildTimeline, extractLiveActivity } from './RoomProjection';

interface ArenaLane {
  harnessId: string;
  displayName: string;
  harnessKind: string;
  model: string;
  sessionId: string;
  startedAt: number;
  finishedAt?: number;
  status: 'starting' | 'running' | 'awaiting_approval' | 'completed' | 'stopped' | 'error';
  answerText: string;
  earlierDrafts?: string[];
  stepCount: number;
  liveHint?: string;
  errorText?: string;
  contextLabel?: string;
}

interface PersistedArenaRun {
  prompt: string;
  workspaceId: string;
  permissionMode: PermissionMode;
  createdAt: number;
  lanes: Array<{
    harnessId: string;
    displayName: string;
    harnessKind: string;
    model: string;
    sessionId: string;
    startedAt: number;
    finishedAt?: number;
  }>;
}

const ARENA_STORAGE_KEY = 'hm.v10.arena.last-run.v1';

function loadLastArenaRun(): PersistedArenaRun | null {
  try {
    const raw = sessionStorage.getItem(ARENA_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as PersistedArenaRun;
    return Array.isArray(parsed?.lanes) && parsed.lanes.length > 0 ? parsed : null;
  } catch {
    return null;
  }
}

export function ArenaPage({ app }: { app: DeskApp }) {
  const readyHarnesses = useMemo(() => app.harnesses.filter(ready), [app.harnesses]);
  const [workspaceId, setWorkspaceId] = useState(app.workspace?.id ?? app.workspaces[0]?.id ?? '');
  const [permissionMode, setPermissionMode] = useState<PermissionMode>('plan');
  const [prompt, setPrompt] = useState(() => loadLastArenaRun()?.prompt ?? '');
  const [selectedIds, setSelectedIds] = useState<string[]>(() => {
    const saved = loadLastArenaRun();
    if (saved) return saved.lanes.map((l) => l.harnessId);
    return readyHarnesses.slice(0, 3).map((h) => h.id);
  });
  const [modelByHarness, setModelByHarness] = useState<Record<string, string>>(() => {
    const saved = loadLastArenaRun();
    const map: Record<string, string> = {};
    if (saved) {
      for (const l of saved.lanes) {
        if (l.model) map[l.harnessId] = l.model;
      }
    }
    return map;
  });
  const [lanes, setLanes] = useState<ArenaLane[]>(() => {
    const saved = loadLastArenaRun();
    if (!saved) return [];
    return saved.lanes.map((l) => ({
      ...l,
      status: l.finishedAt ? 'completed' : 'running',
      answerText: '',
      stepCount: 0,
    }));
  });
  const [launching, setLaunching] = useState(false);
  const [launchError, setLaunchError] = useState('');
  const [now, setNow] = useState(() => Date.now());
  const pollBusy = useRef(false);

  useEffect(() => {
    if (!workspaceId && (app.workspace?.id || app.workspaces[0]?.id)) {
      setWorkspaceId(app.workspace?.id ?? app.workspaces[0]?.id ?? '');
    }
  }, [workspaceId, app.workspace?.id, app.workspaces]);

  useEffect(() => {
    if (selectedIds.length === 0 && readyHarnesses.length > 0) {
      setSelectedIds(readyHarnesses.slice(0, Math.min(3, readyHarnesses.length)).map((h) => h.id));
    }
  }, [readyHarnesses, selectedIds.length]);

  const anyActive = lanes.some((l) => l.status === 'starting' || l.status === 'running' || l.status === 'awaiting_approval');

  useEffect(() => {
    if (!anyActive) return;
    const t = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(t);
  }, [anyActive]);

  // Poll lane sessions & events cleanly while comparing
  useEffect(() => {
    if (!app.connected || lanes.length === 0) return;
    let cancelled = false;
    const syncLanes = async () => {
      if (pollBusy.current || cancelled) return;
      pollBusy.current = true;
      try {
        const updated = await Promise.all(
          lanes.map(async (lane): Promise<ArenaLane> => {
            try {
              const [{ session }, { events }] = await Promise.all([
                app.api.get<{ session: Session }>('/api/v1/sessions/' + encodeURIComponent(lane.sessionId)),
                app.api.get<{ events: CanonicalEvent[] }>(
                  '/api/v1/sessions/' + encodeURIComponent(lane.sessionId) + '/events?afterSeq=0&limit=400',
                ),
              ]);
              const timeline = buildTimeline(events, lane.sessionId);
              const live = extractLiveActivity(events, lane.sessionId);
              const assistantTexts = timeline
                .filter((r) => r.kind === 'assistant' && !r.interim)
                .map((r) => (r.kind === 'assistant' ? r.text : ''))
                .filter(Boolean);
              const stepCount = timeline.reduce((acc, r) => acc + (r.kind === 'run' ? r.steps.length : 0), 0);
              const failedEv = [...events].reverse().find((e) => e.type === 'turn.failed');
              const cancelledEv = [...events].reverse().find((e) => e.type === 'turn.cancelled');
              const failedPayload = failedEv?.payload as Record<string, unknown> | undefined;
              const failedMsg =
                typeof failedPayload?.message === 'string' && failedPayload.message
                  ? failedPayload.message
                  : typeof failedPayload?.errorMessage === 'string' && failedPayload.errorMessage
                    ? failedPayload.errorMessage
                    : typeof failedPayload?.code === 'string' && failedPayload.code
                      ? `执行失败 (${failedPayload.code})`
                      : undefined;

              let status: ArenaLane['status'] = lane.status;
              if (session.status === 'awaiting_approval' || session.pendingApprovalCount > 0) {
                status = 'awaiting_approval';
              } else if (session.status === 'running') {
                status = 'running';
              } else if (session.status === 'error' || (failedEv && assistantTexts.length === 0)) {
                status = 'error';
              } else if (cancelledEv && !events.some((e) => e.type === 'turn.completed' && e.seq > cancelledEv.seq)) {
                status = 'stopped';
              } else if (session.status === 'idle' && (assistantTexts.length > 0 || events.some((e) => e.type === 'turn.completed'))) {
                status = 'completed';
              } else if (session.status === 'idle' && lane.status === 'running' && events.length > 0) {
                status = 'stopped';
              }
              const activeTool = live.activeTools.at(-1);
              const liveHint = status === 'running'
                ? activeTool
                  ? `${activeTool.kindLabel}：${(activeTool.command || activeTool.path || activeTool.title).replace(/\s+/g, ' ').trim().slice(0, 96)}`
                  : live.phase === 'thinking'
                    ? '模型思考中…'
                    : live.phase === 'responding'
                      ? '正在输出回复…'
                      : '等待引擎响应…'
                : undefined;

              const usageEv = [...events].reverse().find((e) => e.type === 'usage.updated');
              const snap = (usageEv?.payload as Record<string, unknown> | undefined)?.contextSnapshot as
                | { contextTokens?: number; modelContextWindow?: number }
                | null
                | undefined;
              const usageObj = (usageEv?.payload as Record<string, unknown> | undefined)?.usage as
                | { inputTokens?: number; outputTokens?: number }
                | undefined;
              const contextLabel =
                snap?.contextTokens && snap?.modelContextWindow
                  ? `${snap.contextTokens.toLocaleString()} / ${snap.modelContextWindow.toLocaleString()} Token`
                  : usageObj && ((usageObj.inputTokens ?? 0) > 0 || (usageObj.outputTokens ?? 0) > 0)
                    ? `输入 ${(usageObj.inputTokens ?? 0).toLocaleString()} · 输出 ${(usageObj.outputTokens ?? 0).toLocaleString()}`
                    : lane.contextLabel;

              const lastEventTs = events.reduce((max, ev) => {
                const ts = typeof ev.createdAt === 'number' ? ev.createdAt : 0;
                return ts > max ? ts : max;
              }, 0);
              const resolvedFinishTs =
                lastEventTs >= lane.startedAt
                  ? lastEventTs
                  : session.updatedAt >= lane.startedAt
                    ? session.updatedAt
                    : Date.now();
              const finishedAt =
                (status === 'completed' || status === 'error')
                  ? (lane.finishedAt ?? resolvedFinishTs)
                  : undefined;

              const finalAnswer = assistantTexts.at(-1) ?? lane.answerText;
              const earlierDrafts = assistantTexts.length > 1 ? assistantTexts.slice(0, -1) : undefined;

              return {
                ...lane,
                status,
                liveHint,
                answerText: finalAnswer,
                earlierDrafts,
                stepCount,
                errorText: failedMsg,
                contextLabel,
                finishedAt,
              };
            } catch {
              return lane;
            }
          }),
        );
        if (!cancelled) {
          setLanes(updated);
          try {
            const saved = loadLastArenaRun();
            if (saved && saved.lanes.length === updated.length) {
              sessionStorage.setItem(
                ARENA_STORAGE_KEY,
                JSON.stringify({
                  ...saved,
                  lanes: saved.lanes.map((sl) => {
                    const live = updated.find((u) => u.sessionId === sl.sessionId);
                    return live?.finishedAt ? { ...sl, finishedAt: live.finishedAt } : sl;
                  }),
                } satisfies PersistedArenaRun),
              );
            }
          } catch {
            // optional
          }
        }
      } finally {
        pollBusy.current = false;
      }
    };
    void syncLanes();
    const timer = anyActive ? window.setInterval(() => void syncLanes(), 1800) : undefined;
    return () => {
      cancelled = true;
      if (timer) window.clearInterval(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [app.connected, lanes.map((l) => `${l.sessionId}:${l.status}`).join('|')]);

  const toggleEngine = (id: string) => {
    setSelectedIds((prev) => {
      if (prev.includes(id)) return prev.filter((x) => x !== id);
      if (prev.length >= 3) {
        app.notify('单次最多同时对比 3 个引擎', 'info');
        return prev;
      }
      return [...prev, id];
    });
  };

  const launchArena = async () => {
    const trimmed = prompt.trim();
    if (!trimmed || !workspaceId || selectedIds.length < 2 || launching || !app.connected) return;
    const targetEngines = selectedIds
      .map((id) => readyHarnesses.find((h) => h.id === id))
      .filter((h): h is NonNullable<typeof h> => Boolean(h));
    if (targetEngines.length < 2) {
      setLaunchError('请至少选择 2 个已就绪引擎进行对比。');
      return;
    }
    const ok = await app.confirm(
      '启动多引擎并行对比',
      `将在所选项目同时向 ${targetEngines.map((h) => h.displayName).join('、')}（共 ${targetEngines.length} 路，权限模式：${permissionMode === 'plan' ? '规划模式（只读安全）' : permissionMode}）发送同一任务，并创建独立会话。可能产生多次模型调用。`,
    );
    if (!ok) return;

    setLaunching(true);
    setLaunchError('');
    const startedAt = Date.now();
    const titlePrefix = `对比 · ${trimmed.slice(0, 26)}`;
    try {
      const settled = await Promise.allSettled(
        targetEngines.map(async (h): Promise<ArenaLane> => {
          const chosenModel = modelByHarness[h.id] || h.defaultModelId || undefined;
          const { session } = await app.api.request<{ session: Session }>('/api/v1/sessions', {
            method: 'POST',
            body: {
              workspaceId,
              harnessId: h.id,
              ...(h.providerInstanceId ? { driverProviderInstanceId: h.providerInstanceId } : {}),
              title: `${titlePrefix} [${h.displayName}]`,
              permissionMode,
              ...(chosenModel ? { model: chosenModel } : {}),
            },
          });
          await app.api.request('/api/v1/sessions/' + encodeURIComponent(session.id) + '/turns', {
            method: 'POST',
            body: { text: trimmed },
          });
          return {
            harnessId: h.id,
            displayName: h.displayName,
            harnessKind: h.kind,
            model: chosenModel ?? '引擎默认',
            sessionId: session.id,
            startedAt,
            status: 'running',
            answerText: '',
            stepCount: 0,
          };
        }),
      );
      const createdLanes: ArenaLane[] = settled.map((res, idx) => {
        if (res.status === 'fulfilled') return res.value;
        const h = targetEngines[idx]!;
        return {
          harnessId: h.id,
          displayName: h.displayName,
          harnessKind: h.kind,
          model: modelByHarness[h.id] || h.defaultModelId || '引擎默认',
          sessionId: '',
          startedAt,
          finishedAt: Date.now(),
          status: 'error',
          answerText: '',
          stepCount: 0,
          errorText: res.reason instanceof Error ? res.reason.message : '启动该引擎对比失败',
        };
      });
      setLanes(createdLanes);
      const launchedLanes = createdLanes.filter((l) => Boolean(l.sessionId));
      if (launchedLanes.length < createdLanes.length) {
        setLaunchError(`部分引擎启动失败（成功 ${launchedLanes.length}/${createdLanes.length}），已在对应卡片显示原因。`);
      }
      try {
        sessionStorage.setItem(
          ARENA_STORAGE_KEY,
          JSON.stringify({
            prompt: trimmed,
            workspaceId,
            permissionMode,
            createdAt: startedAt,
            lanes: createdLanes.map(({ harnessId, displayName, harnessKind, model, sessionId, startedAt: st }) => ({
              harnessId,
              displayName,
              harnessKind,
              model,
              sessionId,
              startedAt: st,
            })),
          } satisfies PersistedArenaRun),
        );
      } catch {
        // optional
      }
      await app.refresh();
      app.notify(`已启动 ${createdLanes.length} 路引擎并行对比`, 'ok');
    } catch (err) {
      setLaunchError(err instanceof Error ? err.message : String(err));
    } finally {
      setLaunching(false);
    }
  };

  const stopLane = async (lane: ArenaLane) => {
    try {
      await app.api.request('/api/v1/sessions/' + encodeURIComponent(lane.sessionId) + '/interrupt', {
        method: 'POST',
        body: {},
      });
      app.notify(`已向 ${lane.displayName} 发送停止请求`, 'info');
    } catch (err) {
      app.notify(err instanceof Error ? err.message : '停止失败', 'error');
    }
  };

  const exportComparison = () => {
    const wsName = app.workspaces.find((w) => w.id === workspaceId)?.name ?? workspaceId;
    const md = [
      '# HarnessMate 多引擎并行对比报告',
      `- 项目：${wsName}`,
      `- 时间：${new Date().toLocaleString('zh-CN')}`,
      `- 权限模式：${permissionMode}`,
      '',
      '## 对比任务',
      prompt.trim(),
      '',
      ...lanes.flatMap((lane) => [
        `## ${lane.displayName} (${lane.model})`,
        `- 状态：${lane.status} · 工具步数：${lane.stepCount}${lane.contextLabel ? ` · 用量：${lane.contextLabel}` : ''}`,
        '',
        ...[
          lane.errorText ? `> 错误：${lane.errorText}` : '',
          lane.answerText || (!lane.errorText ? '（暂无正文输出）' : ''),
        ].filter(Boolean),
        '',
      ]),
    ].join('\n');
    const blob = new Blob([md], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `harnessmate-arena-${new Date().toISOString().slice(0, 10)}.md`;
    a.click();
    URL.revokeObjectURL(url);
    app.notify('已导出多引擎对比 Markdown 报告', 'ok');
  };

  const statusText = (lane: ArenaLane) => {
    const sec = Math.max(1, Math.round(((lane.finishedAt ?? now) - lane.startedAt) / 1000));
    if (lane.status === 'completed') return `已完成 (${sec}s)`;
    if (lane.status === 'stopped') return `已停止 (${sec}s)`;
    if (lane.status === 'error') return `失败 (${sec}s)`;
    if (lane.status === 'awaiting_approval') return `等待审批 (${sec}s)`;
    return `执行中 (${sec}s)`;
  };

  return (
    <div className="stack" style={{ gap: 16 }}>
      <Surface title="配置多引擎对比任务">
        <div className="stack" style={{ gap: 12 }}>
          <div className="flex" style={{ gap: 10, flexWrap: 'wrap' }}>
            <label className="field" style={{ flex: '1 1 200px' }}>
              目标项目
              <AtelierSelect value={workspaceId} onChange={(e) => setWorkspaceId(e.target.value)} disabled={launching}>
                <option value="">请选择项目</option>
                {app.workspaces.map((w) => (
                  <option key={w.id} value={w.id}>
                    {w.name}
                  </option>
                ))}
              </AtelierSelect>
            </label>
            <label className="field" style={{ flex: '1 1 200px' }}>
              权限模式（推荐规划模式只读对比）
              <AtelierSelect
                value={permissionMode}
                onChange={(e) => setPermissionMode(e.target.value as PermissionMode)}
                disabled={launching}
              >
                <option value="plan">规划模式（只读安全对比）</option>
                <option value="manual">手动审批</option>
                <option value="accept_edits">接受编辑</option>
              </AtelierSelect>
            </label>
          </div>

          <div>
            <p className="bLabel" style={{ marginBottom: 6 }}>
              选择 2–3 个已就绪引擎（已选 {selectedIds.length} 个）
            </p>
            {readyHarnesses.length < 2 ? (
              <p className="aside-note">至少需要 2 个已就绪引擎才能开展多引擎对比。</p>
            ) : (
              <div className="hm-arena-pickers">
                {readyHarnesses.map((h) => {
                  const checked = selectedIds.includes(h.id);
                  return (
                    <div key={h.id} className={'hm-arena-pick-card' + (checked ? ' is-checked' : '')}>
                      <label className="flex" style={{ gap: 8, cursor: 'pointer', alignItems: 'center' }}>
                        <input
                          type="checkbox"
                          checked={checked}
                          disabled={launching}
                          onChange={() => toggleEngine(h.id)}
                        />
                        <EngineLogo kind={h.kind} id={h.id} size={16} />
                        <strong style={{ fontSize: 13 }}>{h.displayName}</strong>
                      </label>
                      {checked && (h.models.length > 0 ? (
                        <AtelierSelect
                          aria-label={`${h.displayName} 对比模型`}
                          value={modelByHarness[h.id] ?? h.defaultModelId ?? ''}
                          disabled={launching}
                          onChange={(e) => setModelByHarness((prev) => ({ ...prev, [h.id]: e.target.value }))}
                        >
                          <option value="">引擎默认 ({h.defaultModelId ?? '自动'})</option>
                          {h.models.map((m) => (
                            <option key={m.id} value={m.id}>
                              {m.displayName || m.id}
                            </option>
                          ))}
                        </AtelierSelect>
                      ) : (
                        <span className="meta" style={{ fontSize: 11.5 }}>
                          模型：{h.defaultModelId ?? '引擎默认（运行时动态解析）'}
                        </span>
                      ))}
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          <label className="field">
            对比提示词
            <textarea
              rows={3}
              maxLength={12000}
              disabled={launching}
              placeholder="输入同一项代码审查、架构设计或排错任务，同时观察多个引擎的思路与质量差异…"
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
            />
          </label>

          {launchError && <p role="alert">{launchError}</p>}

          <div className="flex" style={{ gap: 8, flexWrap: 'wrap' }}>
            <button
              type="button"
              className="btn primary"
              disabled={!app.connected || launching || !workspaceId || selectedIds.length < 2 || !prompt.trim()}
              onClick={() => void launchArena()}
            >
              <Icon name="play" size={13} />
              {launching ? '正在派发多路会话…' : `同时发送给 ${selectedIds.length} 个引擎对比`}
            </button>
            {lanes.length > 0 && (
              <>
                <button type="button" className="btn" onClick={exportComparison}>
                  <Icon name="download" size={13} />
                  导出对比报告 (Markdown)
                </button>
                <button
                  type="button"
                  className="btn subtle"
                  onClick={() => {
                    setLanes([]);
                    try {
                      sessionStorage.removeItem(ARENA_STORAGE_KEY);
                    } catch {
                      /* optional */
                    }
                  }}
                >
                  清空画板
                </button>
              </>
            )}
          </div>
        </div>
      </Surface>

      {lanes.length > 0 && (
        <div
          className="hm-arena-board"
          style={{ gridTemplateColumns: `repeat(${Math.min(3, lanes.length)}, minmax(0, 1fr))` }}
        >
          {lanes.map((lane) => (
            <section key={lane.sessionId} className="panel-card hm-arena-lane" aria-label={`对比结果：${lane.displayName}`}>
              <header className="hm-arena-lane-head">
                <div className="fit">
                  <strong>{lane.displayName}</strong>
                  <small className="meta" style={{ display: 'block' }}>
                    {lane.model}
                  </small>
                </div>
                <span
                  className={
                    'badge ' +
                    (lane.status === 'completed'
                      ? 'good'
                      : lane.status === 'error'
                        ? 'bad'
                        : lane.status === 'awaiting_approval'
                          ? 'warn'
                          : '')
                  }
                >
                  {statusText(lane)}
                </span>
              </header>
              <div className="hm-arena-lane-meta">
                <span>工具操作：{lane.stepCount} 步</span>
                {lane.contextLabel && <span>{lane.contextLabel}</span>}
              </div>
              <div className="hm-arena-lane-body">
                {lane.errorText && <p role="alert">{lane.errorText}</p>}
                {lane.answerText ? (
                  <>
                    <Answer text={lane.answerText} />
                    {lane.earlierDrafts && lane.earlierDrafts.length > 0 && (
                      <details style={{ marginTop: 10 }}>
                        <summary className="meta" style={{ cursor: 'pointer' }}>
                          查看更早 {lane.earlierDrafts.length} 段中间过程说明
                        </summary>
                        <div style={{ marginTop: 6, opacity: 0.85 }}>
                          <Answer text={lane.earlierDrafts.join('\n\n---\n\n')} />
                        </div>
                      </details>
                    )}
                  </>
                ) : !lane.errorText ? (
                  <p className="aside-note" role="status">
                    {lane.status === 'awaiting_approval'
                      ? '该引擎正在等待审批，请打开原会话或前往审批中心处理。'
                      : lane.status === 'stopped'
                        ? '本轮已手动停止。'
                        : lane.status === 'error'
                          ? '本轮执行异常结束，请打开原会话查看日志详情。'
                          : lane.status === 'completed'
                            ? '本轮已结束，但引擎未输出最终正文（可能因只读/规划模式拦截了工具调用，可打开原会话查看步骤详情）。'
                            : lane.liveHint || '正在等待引擎返回回复…'}
                  </p>
                ) : null}
              </div>
              <footer className="hm-arena-lane-foot">
                <button type="button" className="btn primary" onClick={() => app.openSession(lane.sessionId)}>
                  打开原会话
                </button>
                {lane.answerText && (
                  <button
                    type="button"
                    className="btn subtle"
                    onClick={() =>
                      void navigator.clipboard
                        ?.writeText(lane.answerText)
                        .then(() => app.notify(`已复制 ${lane.displayName} 回复`, 'ok'))
                    }
                  >
                    <Icon name="copy" size={12} />
                    复制回复
                  </button>
                )}
                {(lane.status === 'running' || lane.status === 'awaiting_approval') && (
                  <button type="button" className="btn caution" onClick={() => void stopLane(lane)}>
                    停止
                  </button>
                )}
              </footer>
            </section>
          ))}
        </div>
      )}
    </div>
  );
}

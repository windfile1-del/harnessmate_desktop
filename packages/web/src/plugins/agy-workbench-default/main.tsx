import { useCallback, useEffect, useMemo, useState } from 'react';
import { createRoot } from 'react-dom/client';
import './workbench.css';
import { AgyArtifactReviewPanel, AgyEcosystemPanel } from '../../components/agy/AgyArtifactReviewPanel';
import { AgyComposerControls } from '../../components/agy/AgyComposerControls';
import type { AgyAuthState, HarnessInfo } from '@harnessmate/protocol';
import { AgySettingsSlot, type AgyAccountsClient } from '../../components/agy/AgySettingsSlot';
import { registerBoostStudioView } from '../../components/agy/native/boost/register';
import { registerSubagentManagerView } from '../../components/agy/native/child/register';
import { registerAgyNativeRuntimeView } from '../../components/agy/native/runtime';
import { AgyWorkbenchShell, DEFAULT_WORKBENCH_ROUTE } from '../../components/agy/native/shared';
import {
  AgyDiskContextProvider,
  type AgyDiskSubagentDetail,
  type AgyDiskSubagentSummary,
  type AgyDiskSwarmSnapshot,
} from '../../components/agy/native/shared/disk-context';
import type { WorkbenchRouteState, WorkbenchSurfaceId } from '../../components/agy/native/shared/workbench-registry';
import { registerSwarmStudioView } from '../../components/agy/native/swarm/register';
import { registerNativeTasksView } from '../../components/agy/native/tasks/register';
import { registerTeamworkStudioView } from '../../components/agy/native/teamwork/register';
import { registerDynamicWorkflowStudioView } from '../../components/agy/native/workflow';
import { startWorkbenchBridgeSync, useAppStore, workbenchBridge } from './store';

function AgyWorkbenchPluginRoot() {
  const slotId = workbenchBridge?.slotId ?? 'agy-workbench';
  const isWorkspacePage = workbenchBridge?.slot === 'workspace.pages';
  const isEmbedded = workbenchBridge?.slot === 'session.stage.embedded';
  const [embeddedContext, setEmbeddedContext] = useState(() => ({
    session: workbenchBridge?.session ?? null,
    props: workbenchBridge?.props ?? {},
  }));
  const [navigationError, setNavigationError] = useState('');
  const [diskSubagents, setDiskSubagents] = useState<AgyDiskSubagentSummary[]>([]);
  const [diskSwarm, setDiskSwarm] = useState<AgyDiskSwarmSnapshot | null>(null);
  const [diskLoading, setDiskLoading] = useState(false);
  const [diskTick, setDiskTick] = useState(0);
  const sessions = useAppStore((s) => s.sessions);
  const harnesses = useAppStore((s) => s.harnesses);
  const selectedSessionId = useAppStore((s) => s.selectedSessionId);
  const pendingApprovals = useAppStore((s) => s.pendingApprovals);
  const nativeRuntimeBySession = useAppStore((s) => s.nativeRuntimeBySession);
  const setRoute = useAppStore((s) => s.setNativeWorkbenchRoute);
  const hydrate = useAppStore((s) => s.hydrateNativeRuntime);
  const submitNativeCommand = useAppStore((s) => s.submitNativeCommand);
  const dispatchNativeControl = useAppStore((s) => s.dispatchNativeControl);
  const loadNativeTimeline = useAppStore((s) => s.loadNativeTimeline);
  const loadNativeWorkflowResource = useAppStore((s) => s.loadNativeWorkflowResource);

  useEffect(() => {
    return workbenchBridge?.onContext((nextSession, props) => {
      setEmbeddedContext({ session: nextSession, props });
      const targetSurface = typeof props?.initialSurface === 'string'
        ? (props.initialSurface as WorkbenchSurfaceId)
        : typeof props?.surface === 'string'
          ? (props.surface as WorkbenchSurfaceId)
          : undefined;
      const targetAgent = typeof props?.selectedAgentId === 'string' ? props.selectedAgentId : undefined;
      if (nextSession?.id && (targetSurface || targetAgent)) {
        setRoute(nextSession.id, {
          ...(targetSurface ? { surface: targetSurface } : {}),
          ...(targetAgent ? { selectedAgentId: targetAgent as never } : {}),
        });
      }
    });
  }, [setRoute]);

  useEffect(() => {
    const unregisterViews = [
      registerAgyNativeRuntimeView(),
      registerSubagentManagerView(),
      registerSwarmStudioView(),
      registerBoostStudioView(),
      registerTeamworkStudioView(),
      registerDynamicWorkflowStudioView(),
      registerNativeTasksView(),
    ];
    const stopBridge = startWorkbenchBridgeSync();
    return () => {
      stopBridge();
      unregisterViews.reverse().forEach((dispose) => dispose());
    };
  }, []);

  const session = useMemo(
    () => isEmbedded ? embeddedContext.session : sessions.find((item) => item.id === selectedSessionId) ?? embeddedContext.session ?? workbenchBridge?.session ?? null,
    [isEmbedded, embeddedContext.session, sessions, selectedSessionId],
  );

  // Sync initialSurface / selectedAgentId from host slot props (e.g. V10 AGY mode strip)
  useEffect(() => {
    const props = embeddedContext.props;
    if (!session?.id || !props) return;
    const targetSurface = typeof props.initialSurface === 'string'
      ? (props.initialSurface as WorkbenchSurfaceId)
      : typeof props.surface === 'string'
        ? (props.surface as WorkbenchSurfaceId)
        : undefined;
    const targetAgent = typeof props.selectedAgentId === 'string' ? props.selectedAgentId : undefined;
    if (targetSurface || targetAgent) {
      setRoute(session.id, {
        ...(targetSurface ? { surface: targetSurface } : {}),
        ...(targetAgent ? { selectedAgentId: targetAgent as never } : {}),
      });
    }
  }, [session?.id, embeddedContext.props?.initialSurface, embeddedContext.props?.surface, embeddedContext.props?.selectedAgentId, setRoute]);

  // Ensure native projection hydrates for active AGY sessions (and refreshes while running)
  useEffect(() => {
    if (!session?.id || session.harnessKind !== 'agy') return;
    void hydrate(session.id);
    if (session.status !== 'running') return;
    const timer = window.setInterval(() => void hydrate(session.id), 5_000);
    return () => window.clearInterval(timer);
  }, [session?.id, session?.harnessKind, session?.status, hydrate]);

  // Read real disk subagents & Swarm snapshot for AGY sessions via agy.runtime.v1 peer service
  useEffect(() => {
    const bridge = workbenchBridge;
    if (!session?.id || session.harnessKind !== 'agy' || !bridge) {
      setDiskSubagents([]);
      setDiskSwarm(null);
      return;
    }
    let cancelled = false;
    const fetchDisk = async () => {
      setDiskLoading(true);
      try {
        const envelope = (await bridge.services.call(
          'agy.runtime.v1',
          'listSubagents',
          [{ sessionId: session.id }],
          { sessionId: session.id },
        )) as {
          value?: {
            ok?: boolean;
            value?: {
              subagents?: AgyDiskSubagentSummary[];
              swarm?: AgyDiskSwarmSnapshot | null;
            };
          };
        };
        const data = envelope?.value?.ok ? envelope.value.value : undefined;
        if (!cancelled && data) {
          setDiskSubagents(Array.isArray(data.subagents) ? data.subagents : []);
          setDiskSwarm(data.swarm ?? null);
        }
      } catch {
        // Non-fatal when session has not started native CLI yet
      } finally {
        if (!cancelled) setDiskLoading(false);
      }
    };
    void fetchDisk();
    if (session.status !== 'running') {
      return () => {
        cancelled = true;
      };
    }
    const timer = window.setInterval(() => void fetchDisk(), 5_000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [session?.id, session?.harnessKind, session?.status, diskTick]);

  const loadDiskSubagentDetail = useCallback(
    async (subagentId: string): Promise<AgyDiskSubagentDetail | null> => {
      if (!session?.id || !workbenchBridge) return null;
      const envelope = (await workbenchBridge.services.call(
        'agy.runtime.v1',
        'readSubagentDetail',
        [{ sessionId: session.id, subagentId }],
        { sessionId: session.id },
      )) as {
        value?: {
          ok?: boolean;
          value?: { subagent?: AgyDiskSubagentDetail };
        };
      };
      return envelope?.value?.ok ? (envelope.value.value?.subagent ?? null) : null;
    },
    [session?.id],
  );

  const launchModeCommand = useCallback(
    async (command: string, prompt?: string): Promise<void> => {
      if (!session?.id || !workbenchBridge) return;
      const cleanCmd = command.startsWith('/') ? command : `/${command}`;
      const hasPrompt = Boolean(prompt?.trim());
      const text = hasPrompt ? `${cleanCmd} ${prompt!.trim()}` : `${cleanCmd} `;

      // If caller provided a concrete task prompt, try direct session.runtime.v1 sendTurn first
      if (hasPrompt) {
        try {
          const sent = (await workbenchBridge.services.call(
            'session.runtime.v1',
            'sendTurn',
            [{ sessionId: session.id, text: text.trim(), cliCommand: cleanCmd, harnessId: session.harnessId }],
            { sessionId: session.id, workspaceId: session.workspaceId },
          )) as { value?: { ok?: boolean } };
          if (sent?.value?.ok !== false) {
            void workbenchBridge.call('ui.toast', {
              kind: 'success',
              title: `已派发 ${cleanCmd}`,
              body: prompt!.trim().slice(0, 120),
            }).catch(() => {});
            setDiskTick((n) => n + 1);
            void hydrate(session.id);
            return;
          }
        } catch {
          // Fall back to composer draft when sandboxed slot cannot invoke session.runtime.v1 directly
        }
      }

      // Reliable cross-slot fallback: fill chat composer draft so user can review/send immediately
      await workbenchBridge.call('composer.setDraft', { text });
      void workbenchBridge.call('ui.toast', {
        kind: 'info',
        title: `已填入 ${cleanCmd} 到聊天输入框`,
        body: hasPrompt ? '按回车即可立即启动 AGY 原生模式' : '补充任务描述后按回车即可启动',
      }).catch(() => {});
      setDiskTick((n) => n + 1);
    },
    [session?.id, session?.harnessId, session?.workspaceId, hydrate],
  );

  const diskContextValue = useMemo(
    () => ({
      subagents: diskSubagents,
      swarm: diskSwarm,
      loading: diskLoading,
      refresh: () => setDiskTick((n) => n + 1),
      loadSubagentDetail: loadDiskSubagentDetail,
      launchModeCommand,
    }),
    [diskSubagents, diskSwarm, diskLoading, loadDiskSubagentDetail, launchModeCommand],
  );

  const slice = session ? nativeRuntimeBySession[session.id] : undefined;
  const sessionPending = useMemo(
    () => (session ? pendingApprovals.filter((a) => a.sessionId === session.id && a.status === 'pending') : []),
    [pendingApprovals, session],
  );

  async function navigateToSession(sessionId: string, closeWorkspace: boolean) {
    setNavigationError('');
    try {
      const result = await workbenchBridge?.call<{ ok: boolean; message?: string }>('session.navigate', { sessionId, closeWorkspace });
      if (result?.ok === false) setNavigationError(result.message ?? '无法打开此会话。');
    } catch (error) {
      setNavigationError(error instanceof Error ? error.message : String(error));
    }
  }

  function navigateWorkbench(sessionId: string, patch: Partial<WorkbenchRouteState>) {
    if (!isEmbedded) {
      setRoute(sessionId, patch);
      return;
    }
    setNavigationError('');
    void workbenchBridge?.call('surface.action', {
      action: 'workbench.navigate', sessionId, patch,
    }).catch((error) => setNavigationError(error instanceof Error ? error.message : String(error)));
  }

  const accountsApi = useMemo<AgyAccountsClient | undefined>(() => {
    const bridge = workbenchBridge;
    if (!bridge) return undefined;
    const toAuthState = (dto: Record<string, unknown> | undefined, fallbackId: string): AgyAuthState => ({
      instanceId: typeof dto?.instanceId === 'string' ? dto.instanceId : fallbackId,
      phase: (typeof dto?.phase === 'string' ? dto.phase : 'idle') as AgyAuthState['phase'],
      flowId: typeof dto?.flowId === 'string' ? dto.flowId : null,
      authorizationUrl: typeof dto?.authUrl === 'string' ? dto.authUrl : typeof dto?.authorizationUrl === 'string' ? dto.authorizationUrl : null,
      expiresAt: typeof dto?.expiresAt === 'number' ? dto.expiresAt : null,
      message: typeof dto?.message === 'string' ? dto.message : typeof dto?.error === 'string' ? dto.error : null,
    });
    const callAccounts = async <T,>(method: string, args: unknown[] = []): Promise<T> => {
      const res = (await bridge.services.call('agy.accounts.v1', method, args, {})) as {
        value?: { ok?: boolean; value?: T; error?: { code?: string; message?: string } };
      };
      const payload = res?.value;
      if (!payload || payload.ok === false) {
        throw new Error(payload?.error?.message || `AGY 账号操作失败 (${payload?.error?.code ?? 'unknown'})`);
      }
      return payload.value as T;
    };
    return {
      async listAgyInstances() {
        const data = await callAccounts<{
          instances: Array<{ profile: Record<string, unknown>; authState: Record<string, unknown> }>;
        }>('listInstances', []);
        return {
          instances: (data.instances ?? []).map((item) => ({
            profile: item.profile as never,
            authState: toAuthState(item.authState, String(item.profile?.instanceId ?? 'agy')),
          })),
        };
      },
      async upsertAgyInstance(profile) {
        return callAccounts('upsertInstance', [{ profile }]);
      },
      async deleteAgyInstance(profileInstanceId, purgeData = false) {
        return callAccounts('deleteInstance', [{ profileInstanceId, purgeData }]);
      },
      async startAgyLogin(profileInstanceId) {
        const data = await callAccounts<{ state: Record<string, unknown> }>('startLogin', [{ profileInstanceId }]);
        return { state: toAuthState(data.state, profileInstanceId) };
      },
      async respondAgyLogin(profileInstanceId, flowId, codeOrUrl) {
        return callAccounts('respondLogin', [{ profileInstanceId, flowId, codeOrUrl }]);
      },
      async cancelAgyLogin(profileInstanceId, flowId) {
        return callAccounts('cancelLogin', [{ profileInstanceId, ...(flowId ? { flowId } : {}) }]);
      },
      async logoutAgy(profileInstanceId, confirmSharedKeyring) {
        return callAccounts('logout', [{ profileInstanceId, confirmSharedKeyring }]);
      },
    };
  }, []);

  if (slotId === 'agy-settings') {
    const propsHarness = embeddedContext.props.harness as HarnessInfo | undefined;
    const agyHarness = propsHarness && (propsHarness.driverId === 'agy' || propsHarness.kind === 'agy')
      ? propsHarness
      : harnesses.find((h) => h.driverId === 'agy' || h.kind === 'agy') ?? {
          id: 'agy',
          driverId: 'agy',
          kind: 'agy' as const,
          displayName: 'Antigravity CLI',
          description: 'AGY ACP',
          protocolLabel: 'ACP',
          binaryPath: null,
          version: null,
          health: 'ready' as const,
          models: [],
          capabilities: {
            streaming: true,
            interactiveApproval: true,
            reasoningEfforts: [],
            permissionModes: ['manual'],
            sessionResume: true,
            sessionFork: false,
            imageInput: true,
            subagents: true,
          },
        };
    return <AgySettingsSlot harness={agyHarness} accountsApi={accountsApi} onRefresh={() => {
      if (typeof embeddedContext.props.onRefresh === 'function') {
        (embeddedContext.props.onRefresh as () => void)();
      }
    }} />;
  }

  if (isWorkspacePage && session?.harnessKind !== 'agy') {
    const listedSessions: unknown = workbenchBridge?.props.sessions;
    const agySessions = Array.isArray(listedSessions)
      ? listedSessions.filter((item): item is { id: string; title: string } =>
        item?.harnessKind === 'agy' && typeof item.id === 'string' && typeof item.title === 'string').slice(0, 8)
      : [];
    return (
      <main className="mx-auto grid max-w-[760px] gap-3 p-5">
        <header className="hm-secondary-hero">
          <div><h1>打开 AGY 原生工作台</h1><p>选择一场 Antigravity 会话，查看运行状态和子代理。</p></div>
        </header>
        {agySessions.map(({ id, title }) => (
          <button key={id} type="button" className="hm-ui-button text-left" onClick={() => void navigateToSession(id, false)}>
            {title}
          </button>
        ))}
        {!agySessions.length && <p className="text-sm text-[var(--text-secondary)]">暂无 AGY 会话。可从工作台新建 Antigravity 会话。</p>}
        {navigationError && <p role="alert" className="text-sm text-[var(--accent-rose)]">{navigationError}</p>}
      </main>
    );
  }

  if (!session) {
    return (
      <div className="flex h-full items-center justify-center p-4 text-[12px] text-[var(--text-muted)]">
        请选择一个 AGY 会话以打开原生工作台。
      </div>
    );
  }

  if (slotId === 'agy-composer') {
    const isRunning = session.status === 'running';
    return <AgyComposerControls session={session} isRunning={isRunning} />;
  }

  if (slotId === 'agy-artifacts') {
    return <AgyArtifactReviewPanel session={session} />;
  }

  if (slotId === 'agy-ecosystem') {
    return <AgyEcosystemPanel session={session} />;
  }

  if (slotId === 'agy-native-badge') {
    if (session.harnessKind !== 'agy' || !slice?.projection) return null;
    const runningCount = slice.projection.work.filter(
      (w) => w.state.kind === 'known' && (w.state.value === 'running' || w.state.value === 'waiting'),
    ).length;
    const pendingCount = sessionPending.length;
    if (runningCount === 0 && pendingCount === 0 && slice.projection.status === 'attached') return null;
    return (
      <span
        data-testid="agy-native-sidebar-badge"
        className="rounded px-1.5 py-0.5 font-mono-code text-[10px]"
        style={{
          backgroundColor: pendingCount > 0 ? 'var(--accent-star-soft)' : 'var(--accent-indigo-soft)',
          color: pendingCount > 0 ? 'var(--accent-star)' : 'var(--accent-indigo)',
        }}
      >
        {pendingCount > 0 ? `需操作 ${pendingCount}` : slice.projection.status === 'reconciling' ? '校准中' : `原生 ${runningCount}`}
      </span>
    );
  }

  return (
    <AgyDiskContextProvider value={diskContextValue}>
      <div className="flex h-full min-h-0 flex-1 flex-col overflow-hidden">
        {navigationError && <p role="alert" className="px-4 py-2 text-sm text-[var(--accent-rose)]">{navigationError}</p>}
        <AgyWorkbenchShell
          session={session}
          projection={slice?.projection ?? null}
          syncState={slice?.syncState ?? null}
          capabilities={slice?.capabilities ?? []}
          pendingApprovals={sessionPending}
          route={(isEmbedded ? embeddedContext.props.route as WorkbenchRouteState | undefined : slice?.route)
            ?? { ...DEFAULT_WORKBENCH_ROUTE, surface: 'runtime' }}
          isNarrowViewport={isEmbedded && embeddedContext.props.isNarrowViewport === true}
          onNavigate={(patch) => navigateWorkbench(session.id, patch)}
          onBackToChat={() => isWorkspacePage ? void navigateToSession(session.id, true) : navigateWorkbench(session.id, { surface: 'chat' })}
          onRefresh={() => {
            setDiskTick((n) => n + 1);
            void hydrate(session.id);
          }}
          onResolveRequest={async () => { throw new Error('请在绑定的请求视图处理'); }}
          onSubmitCommand={async (req) => {
            await submitNativeCommand(session.id, req);
          }}
          onDispatchControl={async (req) => {
            await dispatchNativeControl(session.id, req);
          }}
          loadTimeline={(scope, pageToken, signal) => loadNativeTimeline(session.id, scope, pageToken, signal)}
          loadWorkflowResource={(workflowId, resource, pageToken, signal) =>
            loadNativeWorkflowResource(session.id, workflowId, resource, pageToken, signal)
          }
        />
      </div>
    </AgyDiskContextProvider>
  );
}

createRoot(document.getElementById('root')!).render(<AgyWorkbenchPluginRoot />);

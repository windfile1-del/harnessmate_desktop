import { useEffect, useMemo, useState } from 'react';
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
import type { WorkbenchRouteState } from '../../components/agy/native/shared/workbench-registry';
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
    if (!isEmbedded) return;
    return workbenchBridge?.onContext((session, props) => setEmbeddedContext({ session, props }));
  }, [isEmbedded]);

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
    () => isEmbedded ? embeddedContext.session : sessions.find((item) => item.id === selectedSessionId) ?? workbenchBridge?.session ?? null,
    [isEmbedded, embeddedContext.session, sessions, selectedSessionId],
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
        onRefresh={() => void hydrate(session.id)}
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
  );
}

createRoot(document.getElementById('root')!).render(<AgyWorkbenchPluginRoot />);

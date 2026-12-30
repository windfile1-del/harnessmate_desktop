import { describe, expect, it, vi } from 'vitest';
import { DelegateSubagentRequestSchema } from '@harnessmate/protocol';
import { AgyAdapter } from '../src/harnesses/agy/agy-driver.js';
import { assertAgyConsumerProvenance } from '../src/harnesses/agy/native/wiring/provenance.js';
import type { Session, SubagentRunRecord } from '@harnessmate/protocol';
import { OrchestratorError, OrchestratorService, type OrchestratorStorePort } from '../src/core/orchestrator-service.js';
import { HarnessRegistry } from '../src/harnesses/registry.js';
import { resolveChildReasoningEffort } from '../src/plugins/orchestrator-default/index.js';
import { ORCHESTRATOR_MCP_DESCRIPTORS } from '../src/plugins/plugin-mcp.js';

function createMemoryOrchestrator(initialRuns: SubagentRunRecord[] = []) {
  const runs = new Map<string, SubagentRunRecord>(initialRuns.map((r) => [r.subagentId, { ...r }]));
  const store: OrchestratorStorePort = {
    createSubagentRun: (r) => {
      const copy = { ...r };
      runs.set(r.subagentId, copy);
      return copy;
    },
    getSubagentRun: (id) => runs.get(id) ?? null,
    getSubagentRunByChildSession: (childId) =>
      [...runs.values()].find((r) => r.childSessionId === childId) ?? null,
    listSubagentRuns: (filter) =>
      [...runs.values()].filter((r) => {
        if (filter?.parentSessionId && r.parentSessionId !== filter.parentSessionId) return false;
        if (filter?.cohortId && r.cohortId !== filter.cohortId) return false;
        if (filter?.statuses && !filter.statuses.includes(r.status)) return false;
        return true;
      }),
    updateSubagentRun: (id, patch) => {
      const cur = runs.get(id);
      if (!cur) return null;
      const updated = { ...cur, ...patch };
      runs.set(id, updated);
      return updated;
    },
    settleActiveSubagentRuns: () => [],
    hasRunningSubagents: (parentId) =>
      [...runs.values()].some(
        (r) => r.parentSessionId === parentId && (r.status === 'running' || r.status === 'awaiting_approval'),
      ),
    deleteSubagentRun: (id) => runs.delete(id),
    getSession: () => null,
    getWorkspace: () => null,
    getTurnItem: () => null,
    upsertTurnItem: () => {},
    listTurnItems: () => [],
    getEventsAfter: () => [],
  };

  const registry = new HarnessRegistry();
  const svc = new OrchestratorService(store, registry);
  svc.attachHooks({
    createChildSession: async () => ({} as Session),
    sendTurn: async () => ({ turnId: 't1' }),
    interruptSession: async () => {},
    disposeSessionHandles: async () => {},
    emitCanonical: (_sid, type, payload) => ({
      sessionId: _sid,
      seq: 1,
      turnId: null,
      type,
      payload,
      createdAt: Date.now(),
    }),
    publishAttention: () => {},
    getGitService: () => undefined,
    getTaskLedger: () => undefined,
    isOrchestratorEnabled: () => true,
  });
  return { svc, runs, store, registry };
}

function makeRun(overrides: Partial<SubagentRunRecord> = {}): SubagentRunRecord {
  return {
    subagentId: 'sub_1',
    cohortId: 'cohort_1',
    parentSessionId: 'parent_1',
    childSessionId: 'child_1',
    targetInstanceId: 'codex',
    targetDriverId: 'codex',
    roleTitle: 'Test Subagent',
    prompt: 'hello',
    isolation: 'read_only',
    worktreePath: null,
    branchName: null,
    baseBranch: null,
    effectiveApprovalPolicy: 'plan',
    requestedApprovalPolicy: null,
    depth: 1,
    timeoutMs: 60_000,
    failFast: false,
    status: 'completed',
    diffStat: null,
    summary: null,
    error: null,
    mergedAt: null,
    mergedIntoBranch: null,
    worktreeCleaned: false,
    createdAt: 1,
    finishedAt: 2,
    ...overrides,
  };
}

describe('orchestrator bug fixes & MCP discovery', () => {
  it('preserves failed status and original error message on handleChildTurnFailed', async () => {
    const { svc } = createMemoryOrchestrator([makeRun({ status: 'running', finishedAt: null })]);
    await svc.handleChildTurnFailed('child_1', 'model_not_found: gpt-6-luna');
    const result = svc.getSubagentResult('sub_1').subagent;
    expect(result.status).toBe('failed');
    expect(result.error).toBe('model_not_found: gpt-6-luna');
  });

  it('deletes terminal clean runs safely and cleans up orphans on session deletion', () => {
    const { svc, runs } = createMemoryOrchestrator([
      makeRun({ subagentId: 'sub_ro', childSessionId: 'child_ro', status: 'completed' }),
      makeRun({ subagentId: 'sub_active', childSessionId: 'child_active', status: 'running', finishedAt: null }),
      makeRun({
        subagentId: 'sub_wt_dirty',
        childSessionId: 'child_wt_dirty',
        isolation: 'worktree_write',
        worktreePath: 'D:/wt/dirty',
        worktreeCleaned: false,
        mergedAt: null,
        status: 'completed',
      }),
    ]);

    expect(() => svc.deleteSubagent('sub_active')).toThrow(OrchestratorError);
    expect(() => svc.deleteSubagent('sub_wt_dirty')).toThrow(OrchestratorError);

    expect(svc.onSessionDeleted('child_ro')).toBe(1);
    expect(runs.has('sub_ro')).toBe(false);

    // Unmerged worktree record must be preserved on automatic session delete cleanup
    expect(svc.onSessionDeleted('child_wt_dirty')).toBe(0);
    expect(runs.has('sub_wt_dirty')).toBe(true);

    // Explicit force delete removes it
    svc.deleteSubagent('sub_wt_dirty', { force: true });
    expect(runs.has('sub_wt_dirty')).toBe(false);
  });

  it('resolves child reasoningEffort safely across engines, explicit requests, and model support', () => {
    expect(
      resolveChildReasoningEffort({
        parentHarnessKind: 'agy',
        parentEffort: 'xhigh',
        targetKind: 'codex',
        supportedEfforts: ['low', 'medium', 'high', 'xhigh'],
      }),
    ).toBeNull();

    expect(
      resolveChildReasoningEffort({
        parentHarnessKind: 'codex',
        parentEffort: 'xhigh',
        targetKind: 'codex',
        supportedEfforts: ['low', 'medium', 'high', 'xhigh'],
        modelSupportedEfforts: ['low', 'medium', 'high'],
      }),
    ).toBeNull();

    expect(
      resolveChildReasoningEffort({
        parentHarnessKind: 'codex',
        parentEffort: 'high',
        targetKind: 'codex',
        supportedEfforts: ['low', 'medium', 'high', 'xhigh'],
        modelSupportedEfforts: ['low', 'medium', 'high'],
      }),
    ).toBe('high');

    // Explicit requestedEffort pins child effort instead of inheriting parent xhigh
    expect(
      resolveChildReasoningEffort({
        parentHarnessKind: 'agy',
        parentEffort: 'xhigh',
        targetKind: 'agy',
        supportedEfforts: ['low', 'medium', 'high', 'xhigh'],
        modelSupportedEfforts: ['low', 'medium', 'high', 'xhigh'],
        requestedEffort: 'high',
      }),
    ).toBe('high');

    expect(
      resolveChildReasoningEffort({
        parentHarnessKind: 'agy',
        parentEffort: 'xhigh',
        targetKind: 'agy',
        supportedEfforts: ['low', 'medium', 'high', 'xhigh'],
        requestedEffort: null,
      }),
    ).toBeNull();

    expect(() =>
      resolveChildReasoningEffort({
        parentHarnessKind: 'agy',
        parentEffort: 'xhigh',
        targetKind: 'agy',
        supportedEfforts: ['low', 'medium', 'high'],
        modelSupportedEfforts: ['low', 'medium'],
        requestedEffort: 'high',
      }),
    ).toThrow(OrchestratorError);
  });

  it('exposes read-only hm_list_harnesses descriptor and reasoningEffort on hm_delegate_task', () => {
    const tool = ORCHESTRATOR_MCP_DESCRIPTORS.find((d) => d.name === 'hm_list_harnesses');
    expect(tool).toBeDefined();
    expect(tool?.annotations.readOnlyHint).toBe(true);
    const delegate = ORCHESTRATOR_MCP_DESCRIPTORS.find((d) => d.name === 'hm_delegate_task');
    expect((delegate?.inputSchema as { properties?: Record<string, unknown> })?.properties?.reasoningEffort).toBeDefined();
    expect(
      DelegateSubagentRequestSchema.parse({
        targetInstanceId: 'agy',
        roleTitle: 'Pinned High Effort',
        prompt: 'hello',
        isolation: 'shared_write',
        model: 'gemini-4-neon',
        reasoningEffort: 'high',
      }).reasoningEffort,
    ).toBe('high');
  });

  it('surfaces E_OFFICIAL_ACP_UNVERIFIED on signature timeout instead of misleading compliance guardrail', async () => {
    const { svc, store } = createMemoryOrchestrator();
    const parent = { id: 'lead', workspaceId: 'safe-ws', harnessId: 'codex', harnessKind: 'codex', cwd: 'synthetic', permissionMode: 'manual', status: 'running', lastSeq: 1 } as Session;
    store.getSession = (id) => (id === parent.id ? parent : null);
    store.getWorkspace = () => ({ id: parent.workspaceId, rootPath: 'synthetic', name: 'ws' });
    const worker = new AgyAdapter({
      profilesRootDir: 'synthetic',
      profile: {
        instanceId: 'agy-timeout',
        displayName: 'AGY',
        isolationMode: 'profile_isolated',
        authMethod: 'oauth-personal',
        enabled: true,
        appDataDirName: '.agy-fixture',
        defaults: { linkGlobalSkills: false, syncGlobalRules: false, additionalDirectories: [] },
      },
    });
    vi.spyOn(worker, 'getOfficialAcpWorkerStatus').mockResolvedValue({
      allowed: false,
      reason: 'verification_timeout',
      detail: 'Signature check timed out after 45000ms',
    });
    svc.attachHooks({
      createChildSession: async () => parent,
      sendTurn: async () => ({ turnId: 't1' }),
      interruptSession: async () => {},
      disposeSessionHandles: async () => {},
      emitCanonical: (sessionId, type, payload) => ({ sessionId, type, payload, seq: 1, turnId: null, createdAt: Date.now() }),
      publishAttention: () => {},
      getGitService: () => ({ inspect: async () => ({ isGitRepo: false }) } as never),
      getTaskLedger: () => undefined,
      isOrchestratorEnabled: () => true,
      resolveTargetAdapter: () => worker,
    });
    await expect(
      svc.delegateTask(parent.id, {
        targetInstanceId: worker.id,
        roleTitle: 'Timeout check',
        prompt: 'hello',
        isolation: 'shared_write',
      }),
    ).rejects.toMatchObject({ code: 'E_OFFICIAL_ACP_UNVERIFIED' });
  });

  it('delivers targeted consumer AGY wakeup by default, blocks when HM_ENABLE_AGY_COHORT_WAKEUP=0, and never auto-wakes manual cohorts', async () => {
    const agyParent = {
      id: 'agy_parent',
      workspaceId: 'ws_1',
      harnessId: 'gemini-agy',
      harnessKind: 'agy',
      cwd: 'D:/HarnessMate',
      title: 'Consumer AGY Parent',
      permissionMode: 'auto',
      status: 'idle',
      lastSeq: 10,
    } as Session;
    const makeParentAdapter = () =>
      new AgyAdapter({
        profilesRootDir: 'synthetic',
        profile: {
          instanceId: 'gemini-agy',
          displayName: 'gemini-agy',
          isolationMode: 'profile_isolated',
          authMethod: 'oauth-personal',
          enabled: true,
          appDataDirName: '.agy-fixture',
          defaults: { linkGlobalSkills: false, syncGlobalRules: false, additionalDirectories: [] },
        },
      });

    // 1. Default enabled: idle consumer AGY parent receives aggregated wakeup with sealed target-bound provenance
    {
      const { svc, store, registry } = createMemoryOrchestrator([
        makeRun({
          subagentId: 'sub_wake_allow',
          cohortId: 'cohort_wake_allow',
          parentSessionId: 'agy_parent',
          childSessionId: 'codex_child_allow',
          status: 'running',
          finishedAt: null,
        }),
      ]);
      const parentAdapter = makeParentAdapter();
      registry.register(parentAdapter);
      store.getSession = (id) => (id === agyParent.id ? agyParent : null);
      const sentTurns: Array<{ sid: string; channel?: string; actor?: string; targetInstanceId?: string }> = [];
      svc.attachHooks({
        createChildSession: async () => agyParent,
        sendTurn: async (sid, _text, opts) => {
          // Verify downstream AGY provenance check accepts the sealed wakeup proof
          assertAgyConsumerProvenance(
            { instanceId: agyParent.harnessId, driverId: 'agy', profile: parentAdapter.getProfile() },
            opts?.dispatchProvenance,
          );
          sentTurns.push({
            sid,
            channel: opts?.dispatchProvenance?.channel,
            actor: opts?.dispatchProvenance?.actor,
            targetInstanceId: opts?.dispatchProvenance?.targetInstanceId,
          });
          return { turnId: 't_wake_1' };
        },
        interruptSession: async () => {},
        disposeSessionHandles: async () => {},
        emitCanonical: (sessionId, type, payload) => ({ sessionId, type, payload, seq: 1, turnId: null, createdAt: Date.now() }),
        publishAttention: () => {},
        getGitService: () => undefined,
        getTaskLedger: () => undefined,
        isOrchestratorEnabled: () => true,
      });
      await svc.handleChildTurnCompleted('codex_child_allow');
      expect(sentTurns).toEqual([
        {
          sid: 'agy_parent',
          channel: 'hm_orchestrator_wakeup',
          actor: 'system',
          targetInstanceId: 'gemini-agy',
        },
      ]);
      const cohort = svc.getBoard('agy_parent').cohorts.find((c) => c.cohortId === 'cohort_wake_allow');
      expect(cohort?.wakeupDelivered).toBe(true);
      expect(cohort?.wakeupQueued).toBe(false);
      expect(cohort?.wakeupSkippedReason).toBeUndefined();
    }

    // 2. Manual cohort still never auto-wakes even when HM_ENABLE_AGY_COHORT_WAKEUP is enabled
    {
      const { svc, store, registry } = createMemoryOrchestrator([
        makeRun({
          subagentId: 'sub_manual',
          cohortId: 'cohort_manual',
          parentSessionId: 'agy_parent',
          childSessionId: 'codex_child_manual',
          parentContinuation: 'manual',
          status: 'running',
          finishedAt: null,
        }),
      ]);
      registry.register(makeParentAdapter());
      store.getSession = (id) => (id === agyParent.id ? agyParent : null);
      const sentTurns: string[] = [];
      svc.attachHooks({
        createChildSession: async () => agyParent,
        sendTurn: async (sid) => {
          sentTurns.push(sid);
          return { turnId: 't_manual' };
        },
        interruptSession: async () => {},
        disposeSessionHandles: async () => {},
        emitCanonical: (sessionId, type, payload) => ({ sessionId, type, payload, seq: 1, turnId: null, createdAt: Date.now() }),
        publishAttention: () => {},
        getGitService: () => undefined,
        getTaskLedger: () => undefined,
        isOrchestratorEnabled: () => true,
      });
      await svc.handleChildTurnCompleted('codex_child_manual');
      expect(sentTurns).toEqual([]);
    }

    // 3. Explicit opt-out HM_ENABLE_AGY_COHORT_WAKEUP=0 blocks auto-wakeup and records consumer_agy_policy
    vi.stubEnv('HM_ENABLE_AGY_COHORT_WAKEUP', '0');
    try {
      const { svc, store, registry } = createMemoryOrchestrator([
        makeRun({
          subagentId: 'sub_wake',
          cohortId: 'cohort_wake',
          parentSessionId: 'agy_parent',
          childSessionId: 'codex_child',
          status: 'running',
          finishedAt: null,
        }),
      ]);
      registry.register(makeParentAdapter());
      store.getSession = (id) => (id === agyParent.id ? agyParent : null);
      const sentTurns: string[] = [];
      const attentionSummaries: string[] = [];
      svc.attachHooks({
        createChildSession: async () => agyParent,
        sendTurn: async (sid) => {
          sentTurns.push(sid);
          return { turnId: 't1' };
        },
        interruptSession: async () => {},
        disposeSessionHandles: async () => {},
        emitCanonical: (sessionId, type, payload) => ({ sessionId, type, payload, seq: 1, turnId: null, createdAt: Date.now() }),
        publishAttention: (item) => { attentionSummaries.push(item.summary); },
        getGitService: () => undefined,
        getTaskLedger: () => undefined,
        isOrchestratorEnabled: () => true,
      });
      await svc.handleChildTurnCompleted('codex_child');
      expect(sentTurns).toEqual([]);
      const cohort = svc.getBoard('agy_parent').cohorts.find((c) => c.cohortId === 'cohort_wake');
      expect(cohort?.wakeupDelivered).toBe(false);
      expect(cohort?.wakeupQueued).toBe(false);
      expect(cohort?.wakeupSkippedReason).toBe('consumer_agy_policy');
      expect(attentionSummaries.some((s) => s.includes('已按合规护栏跳过自动唤醒'))).toBe(true);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

it('dispatches a synthetic Codex cohort to official ACP and a second engine, then returns both results', async () => {
  const { svc, store } = createMemoryOrchestrator();
  const parent = { id: 'lead', workspaceId: 'safe-ws', harnessId: 'codex', harnessKind: 'codex', cwd: 'synthetic', permissionMode: 'manual', status: 'running', lastSeq: 1 } as Session;
  const sessions = new Map([[parent.id, parent]]);
  const worker = new AgyAdapter({ profilesRootDir: 'synthetic', profile: { instanceId: 'agy-verified', displayName: 'AGY', isolationMode: 'profile_isolated', authMethod: 'oauth-personal', enabled: true, appDataDirName: '.agy-fixture', defaults: { linkGlobalSkills: false, syncGlobalRules: false, additionalDirectories: [] } } });
  // Only replace verification (already tested separately), never the dispatch/result logic.
  vi.spyOn(worker, 'getOfficialAcpWorkerStatus').mockResolvedValue({ allowed: true });
  const alternate = { id: 'gemini-fixture', driverId: 'gemini', kind: 'gemini', supportsStrictReadOnly: true } as never;
  const observed: Array<{ target: string; text: string; source: string | undefined }> = [];
  const attention: string[] = [];
  let failParentDispatch = false;
  let failInterrupt = false;
  const summaries = new Map<string, string>();
  store.getSession = (id) => sessions.get(id) ?? null;
  store.getWorkspace = () => ({ id: parent.workspaceId, rootPath: 'synthetic' } as never);
  svc.attachHooks({
    getGitService: () => ({ inspect: async () => ({ isGitRepo: true, branch: 'main' }), createWorktree: async () => ({ worktreePath: 'synthetic-child', branch: 'hm/synthetic' }) } as never),
    resolveTargetAdapter: (id) => id === worker.id ? worker : alternate,
    createChildSession: async (cfg) => {
      const initialId = 'child-' + cfg.targetInstanceId;
      const id = sessions.has(initialId) ? initialId + '-' + sessions.size : initialId;
      const result = { ...parent, id, harnessId: cfg.targetInstanceId, harnessKind: cfg.targetInstanceId === worker.id ? 'agy' : 'gemini', cwd: cfg.cwd, parentSessionId: parent.id } as Session;
      sessions.set(result.id, result);
      if (cfg.targetInstanceId === worker.id) {
        expect(cfg.model).toBe('agy-fixture-model');
        if (cfg.roleTitle === 'Implement synthetic change') expect(cfg.reasoningEffort).toBe('high');
      }
      return result;
    },
    sendTurn: async (id, text, opts) => {
      if (id === 'child-' + worker.id) assertAgyConsumerProvenance({ instanceId: worker.id, driverId: 'agy', profile: worker.getProfile() }, opts?.dispatchProvenance);
      observed.push({ target: id, text, source: opts?.dispatchProvenance?.channel });
      if (id === parent.id && failParentDispatch) throw new Error('synthetic transport failure');
      return { turnId: id + '-turn' };
    },
    listTurnItems: async (id) => summaries.has(id) ? [{ textBody: summaries.get(id) } as never] : [],
    interruptSession: async () => { if (failInterrupt) throw new Error('no cancellation receipt'); }, disposeSessionHandles: async () => {},
    emitCanonical: (sessionId, type, payload) => ({ sessionId, type, payload, seq: 1, turnId: null, createdAt: Date.now() }),
    publishAttention: (item) => { attention.push(item.summary); }, getTaskLedger: () => undefined, isOrchestratorEnabled: () => true,
  });
  const a = await svc.delegateTask(parent.id, { targetInstanceId: worker.id, roleTitle: 'Implement synthetic change', prompt: 'Add sample A', reasoningEffort:'high', model: 'agy-fixture-model', isolation: 'worktree_write', requestedApprovalPolicy: 'manual', cohortId: 'cohort-fixture' });
  const b = await svc.delegateTask(parent.id, { targetInstanceId: 'gemini-fixture', roleTitle: 'Review synthetic change', prompt: 'Review sample B', isolation: 'read_only', cohortId: 'cohort-fixture' });
  expect(observed[0]?.source).toBe('hm_official_acp_worker');
  expect(observed[1]?.target).toBe('child-gemini-fixture');
  summaries.set(a.childSessionId, 'AGY implementation result');
  summaries.set(b.childSessionId, 'Gemini review result');
  await svc.handleChildTurnCompleted(a.childSessionId);
  expect(observed.filter((turn) => turn.target === parent.id)).toHaveLength(0);
  await svc.handleChildTurnCompleted(b.childSessionId);
  expect(observed.filter((turn) => turn.target === parent.id)).toHaveLength(0);
  sessions.set(parent.id, { ...parent, status: 'idle' });
  svc.onParentSessionIdle(parent.id);
  svc.onParentSessionIdle(parent.id);
  await vi.waitFor(() => expect(observed.filter((turn) => turn.target === parent.id)).toHaveLength(1));
  const returned = observed.filter((turn) => turn.target === parent.id);
  expect(returned).toHaveLength(1);
  expect(returned[0]?.text).toContain('AGY implementation result');
  expect(returned[0]?.text).toContain('Gemini review result');
  expect(svc.getBoard(parent.id).cohorts.find((c) => c.cohortId === 'cohort-fixture')?.wakeupDelivered).toBe(true);
  const sharedReq = DelegateSubagentRequestSchema.parse({
    targetInstanceId: 'gemini-fixture', roleTitle: 'Shared checkout', prompt: 'Synthetic shared edit',
    isolation: 'shared_write', requestedApprovalPolicy: 'manual', cohortId: 'shared-fixture',
  });
  const shared = await svc.delegateTask(parent.id, sharedReq);
  expect(shared.worktreePath).toBeNull();
  expect(sessions.get(shared.childSessionId)?.cwd).toBe(parent.cwd);
  expect(shared.effectiveApprovalPolicy).toBe('manual');
  expect(observed.at(-1)?.text).toContain('Shared Workspace Write');
  expect(observed.at(-1)?.text).not.toContain('DO NOT modify repository files');
  await expect(svc.delegateTask(parent.id, { ...sharedReq, cohortId: 'blocked-fixture' })).rejects.toMatchObject({code: 'E_SUBAGENT_BUSY'});
  failInterrupt = true;
  await expect(svc.stopSubagent(shared.subagentId)).rejects.toThrow('workspace lock remains');
  await expect(svc.delegateTask(parent.id, { ...sharedReq, cohortId: 'still-blocked' })).rejects.toMatchObject({code: 'E_SUBAGENT_BUSY'});
  failInterrupt = false;
  failParentDispatch = true;
  await svc.handleChildTurnCompleted(shared.childSessionId);
  const declined = svc.getBoard(parent.id).cohorts.find((c) => c.cohortId === 'shared-fixture');
  expect(declined?.wakeupDelivered).toBe(false);
  expect(declined?.wakeupQueued).toBe(false);
  expect(declined?.wakeupSkippedReason).toBe('dispatch_failed');
  expect(attention.some((line) => line.includes('automatic follow-up was not confirmed'))).toBe(true);
  const following = await svc.delegateTask(parent.id, { ...sharedReq, cohortId: 'next-fixture' });
  expect(following.isolation).toBe('shared_write');
  await svc.stopSubagent(following.subagentId, 'test finished', { suppressWakeup: true });
});

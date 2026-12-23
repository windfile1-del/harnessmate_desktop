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

  it('resolves child reasoningEffort safely across engines and model support', () => {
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
  });

  it('exposes read-only hm_list_harnesses descriptor alongside orchestrator MCP tools', () => {
    const tool = ORCHESTRATOR_MCP_DESCRIPTORS.find((d) => d.name === 'hm_list_harnesses');
    expect(tool).toBeDefined();
    expect(tool?.annotations.readOnlyHint).toBe(true);
  });
});

it('dispatches a synthetic Codex cohort to official ACP and a second engine, then returns both results', async () => {
  const { svc, store } = createMemoryOrchestrator();
  const parent = { id: 'lead', workspaceId: 'safe-ws', harnessId: 'codex', harnessKind: 'codex', cwd: 'synthetic', permissionMode: 'manual', status: 'running', lastSeq: 1 } as Session;
  const sessions = new Map([[parent.id, parent]]);
  const worker = new AgyAdapter({ profilesRootDir: 'synthetic', profile: { instanceId: 'agy-verified', displayName: 'AGY', isolationMode: 'profile_isolated', authMethod: 'oauth-personal', enabled: true, appDataDirName: '.agy-fixture', defaults: { linkGlobalSkills: false, syncGlobalRules: false, additionalDirectories: [] } } });
  // Only replace verification (already tested separately), never the dispatch/result logic.
  vi.spyOn(worker, 'canUseOfficialAcpWorker').mockResolvedValue(true);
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
      if (cfg.targetInstanceId === worker.id) expect(cfg.model).toBe('agy-fixture-model');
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
  const a = await svc.delegateTask(parent.id, { targetInstanceId: worker.id, roleTitle: 'Implement synthetic change', prompt: 'Add sample A', model: 'agy-fixture-model', isolation: 'worktree_write', requestedApprovalPolicy: 'manual', cohortId: 'cohort-fixture' });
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
  expect(attention.some((line) => line.includes('automatic follow-up was not confirmed'))).toBe(true);
  const following = await svc.delegateTask(parent.id, { ...sharedReq, cohortId: 'next-fixture' });
  expect(following.isolation).toBe('shared_write');
  await svc.stopSubagent(following.subagentId, 'test finished', { suppressWakeup: true });
});

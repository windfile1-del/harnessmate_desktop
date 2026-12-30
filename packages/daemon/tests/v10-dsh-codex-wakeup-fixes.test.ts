import { describe, expect, it, vi } from 'vitest';
import type { Session, SubagentRunRecord, TurnBlockRecord } from '@harnessmate/protocol';
import { AgyAdapter } from '../src/harnesses/agy/agy-driver.js';
import {
  assertAgyConsumerProvenance,
  mintAgyDispatchProvenance,
} from '../src/harnesses/agy/native/wiring/provenance.js';
import { parseCodexNativeSubagentItem } from '../src/harnesses/codex-adapter.js';
import { formatDeepSeekHarnessError } from '../src/harnesses/deepseek-harness-adapter.js';
import { HarnessRegistry } from '../src/harnesses/registry.js';
import { OrchestratorService, type OrchestratorStorePort } from '../src/core/orchestrator-service.js';
import {
  mergeSecretSettingsOnSave,
  sanitizePluginSettingsConfig,
} from '../src/server/routes/plugin-settings.js';

describe('Codex native subagent/collaboration item parsing', () => {
  it('parses collabAgentToolCall started and completed items with agentsStates', () => {
    const started = parseCodexNativeSubagentItem(
      {
        type: 'collabAgentToolCall',
        id: 'collab_1',
        tool: 'spawnAgent',
        status: 'inProgress',
        senderThreadId: 'thread_parent',
        receiverThreadIds: ['thread_worker_1'],
        prompt: 'Inspect auth middleware and summarize issues',
        model: 'gpt-5.3-codex',
        reasoningEffort: 'high',
        agentsStates: {},
      },
      'started',
    );
    expect(started).not.toBeNull();
    expect(started!.toolName).toBe('spawnAgent');
    expect(started!.blockStatus).toBe('running');
    expect(started!.payload.actionLabel).toBe('创建子 Agent');
    expect(started!.payload.receiverThreadIds).toEqual(['thread_worker_1']);

    const completed = parseCodexNativeSubagentItem(
      {
        type: 'collabAgentToolCall',
        id: 'collab_1',
        tool: 'wait',
        status: 'completed',
        senderThreadId: 'thread_parent',
        receiverThreadIds: ['thread_worker_1'],
        prompt: null,
        model: null,
        reasoningEffort: null,
        agentsStates: {
          thread_worker_1: { status: 'completed', message: 'Found 0 security issues' },
        },
      },
      'completed',
    );
    expect(completed).not.toBeNull();
    expect(completed!.blockStatus).toBe('completed');
    expect(completed!.toolStatus).toBe('success');
    expect(completed!.fallbackSummary).toContain('Found 0 security issues');
  });

  it('parses subAgentActivity and preserves non-subagent Codex item types', () => {
    const activity = parseCodexNativeSubagentItem(
      {
        type: 'subAgentActivity',
        id: 'act_1',
        kind: 'completed',
        agentThreadId: 'thread_worker_2',
        agentPath: 'reviewer',
        model: 'gpt-5.3-codex',
        reasoningEffort: 'medium',
      },
      'completed',
    );
    expect(activity).not.toBeNull();
    expect(activity!.toolName).toBe('subAgentActivity');
    expect(activity!.payload.role).toBe('reviewer');
    expect(activity!.blockStatus).toBe('completed');

    for (const existingType of ['commandExecution', 'fileChange', 'mcpToolCall', 'webSearch', 'agentMessage', 'reasoning']) {
      expect(parseCodexNativeSubagentItem({ type: existingType, id: 'x' }, 'started')).toBeNull();
      expect(parseCodexNativeSubagentItem({ type: existingType, id: 'x' }, 'completed')).toBeNull();
    }
  });
});

describe('DeepSeek Harness auth error formatting & plugin settings secret masking', () => {
  it('formats ACCOUNT_SIGN_IN_REQUIRED and 401 AUTH into concise Chinese hints without leaking secrets', () => {
    const signIn = formatDeepSeekHarnessError(new Error('RPC failed: ACCOUNT_SIGN_IN_REQUIRED'));
    expect(signIn?.authRequired).toBe(true);
    expect(signIn?.message).toContain('dsh web');
    expect(signIn?.message).toContain('DSH_HOME');

    const badKey = formatDeepSeekHarnessError(new Error('401 AUTH: invalid key sk-secret-never-echo-999'));
    expect(badKey?.authRequired).toBe(true);
    expect(badKey?.message).toContain('DEEPSEEK_API_KEY');
    expect(badKey?.message).not.toContain('sk-secret-never-echo-999');

    expect(formatDeepSeekHarnessError(new Error('network timeout'))).toBeNull();
  });

  it('masks authToken on read and preserves/replaces/clears it safely on save', () => {
    const sanitized = sanitizePluginSettingsConfig({
      apiBaseUrl: 'https://api.deepseek.com',
      authToken: 'sk-super-secret-value',
    });
    expect(sanitized.authToken).toBeUndefined();
    expect(sanitized.authTokenConfigured).toBe(true);
    expect(sanitized.apiBaseUrl).toBe('https://api.deepseek.com');

    // Omitting authToken preserves existing saved secret
    const kept = mergeSecretSettingsOnSave(
      { apiBaseUrl: 'https://api.deepseek.com', authTokenConfigured: true },
      { authToken: 'sk-super-secret-value' },
    );
    expect(kept.authToken).toBe('sk-super-secret-value');
    expect(kept.authTokenConfigured).toBeUndefined();

    // Explicit empty string clears saved secret
    const cleared = mergeSecretSettingsOnSave(
      { apiBaseUrl: 'https://api.deepseek.com', authToken: '' },
      { authToken: 'sk-super-secret-value' },
    );
    expect(cleared.authToken).toBeUndefined();

    // Non-empty string replaces saved secret
    const replaced = mergeSecretSettingsOnSave(
      { authToken: '  sk-new-key  ' },
      { authToken: 'sk-super-secret-value' },
    );
    expect(replaced.authToken).toBe('sk-new-key');
  });
});

describe('Orchestrator persists wakeupSkippedReason into ext:orchestrator.cohort payload', () => {
  it('persists consumer_agy_policy when HM_ENABLE_AGY_COHORT_WAKEUP=0 and survives fresh OrchestratorService restart', async () => {
    vi.stubEnv('HM_ENABLE_AGY_COHORT_WAKEUP', '0');
    try {
      const runs = new Map<string, SubagentRunRecord>([
        [
          'sub_persist',
          {
            subagentId: 'sub_persist',
            cohortId: 'cohort_persist',
            parentSessionId: 'agy_parent',
            childSessionId: 'codex_child',
            targetInstanceId: 'codex',
            targetDriverId: 'codex',
            roleTitle: 'Persist Check',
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
            status: 'running',
            diffStat: null,
            summary: null,
            error: null,
            mergedAt: null,
            mergedIntoBranch: null,
            worktreeCleaned: false,
            createdAt: 1,
            finishedAt: null,
          },
        ],
      ]);
      const turnItems = new Map<string, TurnBlockRecord>();
      const agyParent = {
        id: 'agy_parent',
        workspaceId: 'ws_1',
        harnessId: 'gemini-agy',
        harnessKind: 'agy',
        cwd: 'D:/HarnessMate',
        title: 'Consumer AGY Parent',
        permissionMode: 'auto',
        status: 'idle',
        lastSeq: 12,
      } as Session;

      const store: OrchestratorStorePort = {
        createSubagentRun: (r) => {
          runs.set(r.subagentId, { ...r });
          return { ...r };
        },
        getSubagentRun: (id) => runs.get(id) ?? null,
        getSubagentRunByChildSession: (cid) => [...runs.values()].find((r) => r.childSessionId === cid) ?? null,
        listSubagentRuns: (f) =>
          [...runs.values()].filter((r) => {
            if (f?.parentSessionId && r.parentSessionId !== f.parentSessionId) return false;
            if (f?.cohortId && r.cohortId !== f.cohortId) return false;
            return true;
          }),
        updateSubagentRun: (id, patch) => {
          const cur = runs.get(id);
          if (!cur) return null;
          const next = { ...cur, ...patch };
          runs.set(id, next);
          return next;
        },
        settleActiveSubagentRuns: () => [],
        hasRunningSubagents: () => false,
        deleteSubagentRun: (id) => runs.delete(id),
        getSession: (id) => (id === agyParent.id ? agyParent : null),
        getWorkspace: () => null,
        getTurnItem: (id) => turnItems.get(id) ?? null,
        upsertTurnItem: (item) => {
          turnItems.set(item.itemId, { ...item });
        },
        listTurnItems: () => [...turnItems.values()],
        getEventsAfter: () => [],
      };

      const registry = new HarnessRegistry();
      registry.register(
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
        }),
      );

      const svc = new OrchestratorService(store, registry);
      svc.attachHooks({
        createChildSession: async () => agyParent,
        sendTurn: async () => ({ turnId: 'should-not-fire' }),
        interruptSession: async () => {},
        disposeSessionHandles: async () => {},
        emitCanonical: (sessionId, type, payload) => ({ sessionId, type, payload, seq: 1, turnId: null, createdAt: Date.now() }),
        publishAttention: () => {},
        getGitService: () => undefined,
        getTaskLedger: () => undefined,
        isOrchestratorEnabled: () => true,
      });

      await svc.handleChildTurnCompleted('codex_child');

      const block = turnItems.get('orchestrator:cohort:cohort_persist');
      expect(block).toBeDefined();
      expect(block?.payload?.wakeupSkippedReason).toBe('consumer_agy_policy');
      expect(typeof block?.payload?.wakeupSkippedAt).toBe('number');

      // Simulate daemon restart with fresh OrchestratorService reading persisted turn_items
      const restarted = new OrchestratorService(store, registry);
      const board = restarted.getBoard('agy_parent');
      expect(board.cohorts.find((c) => c.cohortId === 'cohort_persist')?.wakeupSkippedReason).toBe('consumer_agy_policy');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('passes sealed hm_orchestrator_wakeup proof through downstream assertAgyConsumerProvenance only for matching instance', () => {
    const target = { instanceId: 'gemini-agy', driverId: 'agy', authMethod: 'oauth-personal' as const };
    const proof = mintAgyDispatchProvenance('hm_orchestrator_wakeup', 'system', 'orchestrator.drainPendingWakeups', 'gemini-agy');
    expect(() => assertAgyConsumerProvenance(target, proof)).not.toThrow();
    expect(() =>
      assertAgyConsumerProvenance({ instanceId: 'other-agy', driverId: 'agy', authMethod: 'oauth-personal' }, proof),
    ).toThrow(/合规护栏/);
  });
});

import { describe, expect, it, vi } from 'vitest';
import { OrchestratorService, type OrchestratorHooks, type OrchestratorStorePort } from '../src/core/orchestrator-service.js';
import { HarnessRegistry } from '../src/harnesses/registry.js';
import type { HarnessAdapter } from '../src/harnesses/types.js';
import type { Session } from '@harnessmate/protocol';

const parent = {
  id: 'fixture-parent', workspaceId: 'fixture-workspace', cwd: 'fixture-checkout', title: 'Parent',
  harnessId: 'fixture-driver', harnessKind: 'codex', permissionMode: 'auto', status: 'idle',
} as Session;

const createFixture = (supportsStrictReadOnly: boolean) => {
  const registry = new HarnessRegistry();
  registry.register({ id: parent.harnessId, kind: 'codex', supportsStrictReadOnly } as HarnessAdapter);
  const store = {
    listSubagentRuns: () => [],
    getSubagentRunByChildSession: () => null,
    getSession: () => parent,
    getWorkspace: () => ({ id: parent.workspaceId, rootPath: parent.cwd, name: 'Fixture' }),
    createSubagentRun: vi.fn(),
  } as unknown as OrchestratorStorePort;
  const createChildSession = vi.fn().mockRejectedValue(new Error('simulated session create failure'));
  const git = {
    inspect: vi.fn().mockResolvedValue({ isGitRepo: true, branch: 'main' }),
    createWorktree: vi.fn().mockResolvedValue({ worktreePath: 'created-worktree', branch: 'created-branch' }),
    removeWorktree: vi.fn().mockResolvedValue(undefined),
    deleteLocalBranch: vi.fn().mockResolvedValue(true),
  };
  const service = new OrchestratorService(store, registry, { maxConcurrent: 1 });
  service.attachHooks({
    isOrchestratorEnabled: () => true,
    getGitService: () => git,
    createChildSession,
  } as unknown as OrchestratorHooks);
  return { service, createChildSession, git, store };
};

describe('audit: subagent setup ownership', () => {
  it('compensates a newly allocated worktree and releases its slot when child creation fails', async () => {
    const { service, git, createChildSession, store } = createFixture(true);
    const request = { targetInstanceId: parent.harnessId, roleTitle: 'Fixture', prompt: 'Document the sample', isolation: 'worktree_write' as const };
    await expect(service.delegateTask(parent.id, request)).rejects.toThrow('simulated session create failure');
    expect(git.removeWorktree).toHaveBeenCalledWith(parent.cwd, 'created-worktree', { force: false });
    expect(git.deleteLocalBranch).toHaveBeenCalledWith(parent.cwd, 'created-branch');
    expect(store.createSubagentRun).not.toHaveBeenCalled();

    await expect(service.delegateTask(parent.id, request)).rejects.toThrow('simulated session create failure');
    expect(createChildSession).toHaveBeenCalledTimes(2);
  });

  it('does not create a review task on a driver without enforceable sandbox support', async () => {
    const { service, git, createChildSession } = createFixture(false);
    await expect(service.delegateTask(parent.id, {
      targetInstanceId: parent.harnessId, roleTitle: 'Fixture', prompt: 'Review the sample', isolation: 'read_only',
    })).rejects.toMatchObject({ code: 'E_READ_ONLY_UNSUPPORTED' });
    expect(createChildSession).not.toHaveBeenCalled();
    expect(git.createWorktree).not.toHaveBeenCalled();
  });
});

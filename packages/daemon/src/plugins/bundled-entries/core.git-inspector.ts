import {
  PEER_CONTRACTS,
  PluginApiError,
  type GitCheckpointServiceV1,
  type GitWorkspaceServiceV1,
  type ServiceMethodResult,
} from '@harnessmate/plugin-api';
import type { SessionCheckpointRecord } from '@harnessmate/protocol';
import type { HostPluginContext } from '../../plugin-host/runtime/lifecycle.js';
import { CheckpointService } from '../../core/checkpoint-service.js';
import { resolveGitRepoLockKey } from '../../core/git-repo-lock.js';
import { SessionDataClient } from '../../core/session-data-client.js';
import { toPublicGitStatusSummary } from '../../core/w1-service-helpers.js';
import {
  createGitWorktree,
  discardFile,
  dryRunMerge,
  executeTrustedSetupScript,
  getFileDiff,
  getGitStatusSummary,
  gitCommit,
  gitCreatePr,
  gitPull,
  gitPush,
  initGitRepo,
  inspectGitRepo,
  inspectSetupScript,
  listGitWorktrees,
  removeGitWorktree,
  setSetupScriptTrust,
  workspaceTruthDigest,
} from '../../core/git-service.js';
import type { KernelKvStore } from '../../db/kernel-db.js';
import { gitService } from '../git-inspector/git-service-facade.js';
import { CheckpointRepository } from '../git-inspector/persistence.js';
import { requireKernelRuntime } from './_kernel-runtime.js';

function peerOk<T>(value: T): ServiceMethodResult<T> {
  return { ok: true, value };
}

function peerErr(err: unknown, fallbackCode = 'conflict'): ServiceMethodResult<never> {
  const message = err instanceof Error ? err.message : String(err);
  const rawCode =
    err && typeof err === 'object' && 'code' in err && typeof (err as { code?: unknown }).code === 'string'
      ? String((err as { code: string }).code)
      : '';
  const codeMap: Record<string, string> = {
    E_NOT_FOUND: 'not_found',
    E_NOT_GIT_REPO: 'git_required',
    E_WORKTREE_BUSY: 'busy',
    E_SETUP_SCRIPT_UNTRUSTED: 'permission_denied',
    E_INVALID_INPUT: 'invalid_request',
    E_CHECKPOINT_NOT_FOUND: 'not_found',
    E_CHECKPOINT_MISSING: 'not_found',
    E_NATIVE_ROLLBACK_UNSUPPORTED: 'not_supported',
  };
  return { ok: false, error: { code: codeMap[rawCode] ?? (rawCode || fallbackCode), message } };
}

function createGitWorkspacePeerService(
  kv: KernelKvStore,
  dataClient: SessionDataClient,
  instanceId = 'git',
): GitWorkspaceServiceV1 {
  return {
    async getStatus(req) {
      let targetCwd = req.cwd || '';
      if (!targetCwd && req.sessionId) {
        try {
          targetCwd = (await dataClient.getSession(req.sessionId))?.cwd || '';
        } catch {
          // ignore unavailable data provider when falling back to workspace/cwd
        }
      }
      if (!targetCwd && req.workspaceId) {
        try {
          targetCwd = (await dataClient.getWorkspace(req.workspaceId))?.rootPath || '';
        } catch {
          // ignore
        }
      }
      if (!targetCwd) {
        return peerOk({ available: false, reason: 'unavailable', instanceId, status: null });
      }
      try {
        const status = await getGitStatusSummary(targetCwd);
        const commonDirKey = status.isGitRepo ? await resolveGitRepoLockKey(targetCwd) : null;
        return peerOk({
          available: true,
          ...(status.isGitRepo ? {} : { reason: 'not_git_repo' as const }),
          instanceId,
          status: toPublicGitStatusSummary(
            targetCwd,
            status,
            commonDirKey?.replace(/^git:/, '') ?? null,
          ),
        });
      } catch (err) {
        return peerErr(err);
      }
    },
    async inspect(req) {
      try {
        const info = await inspectGitRepo(req.cwd);
        const commonDirKey = info.isGitRepo ? await resolveGitRepoLockKey(req.cwd) : null;
        return peerOk({
          isGitRepo: info.isGitRepo,
          branch: info.branch,
          repoRoot: info.isGitRepo ? req.cwd : null,
          gitCommonDir: commonDirKey?.replace(/^git:/, '') ?? null,
        });
      } catch (err) {
        return peerErr(err);
      }
    },
    async getFileDiff(req) {
      try {
        const staged = Boolean((req as { staged?: boolean }).staged);
        return peerOk((await getFileDiff(req.cwd, req.filePath, staged)) as unknown as Record<string, unknown>);
      } catch (err) {
        return peerErr(err);
      }
    },
    async getTruthDigest(req) {
      try {
        return peerOk((await workspaceTruthDigest(req.cwd)) as unknown as Record<string, unknown>);
      } catch (err) {
        return peerErr(err);
      }
    },
    async initRepo(req) {
      try {
        return peerOk((await initGitRepo(req.cwd)) as unknown as Record<string, unknown>);
      } catch (err) {
        return peerErr(err);
      }
    },
    async discardFile(req) {
      try {
        return peerOk((await discardFile(req.cwd, req.filePath)) as unknown as Record<string, unknown>);
      } catch (err) {
        return peerErr(err);
      }
    },
    async commit(req) {
      try {
        return peerOk((await gitCommit(req.cwd, req)) as unknown as Record<string, unknown>);
      } catch (err) {
        return peerErr(err);
      }
    },
    async push(req) {
      try {
        return peerOk((await gitPush(req.cwd, req)) as unknown as Record<string, unknown>);
      } catch (err) {
        return peerErr(err);
      }
    },
    async pull(req) {
      try {
        return peerOk((await gitPull(req.cwd, req)) as unknown as Record<string, unknown>);
      } catch (err) {
        return peerErr(err);
      }
    },
    async createPr(req) {
      try {
        return peerOk(
          (await gitCreatePr(req.cwd, {
            title: req.title,
            body: req.body,
            base: req.baseBranch,
            draft: req.draft,
          })) as unknown as Record<string, unknown>,
        );
      } catch (err) {
        return peerErr(err);
      }
    },
    async listWorktrees(req) {
      try {
        const sessions =
          (req as { sessions?: Array<{ sessionId: string; cwd: string }> }).sessions ??
          (req.workspaceId
            ? (await dataClient.listSessions({ workspaceId: req.workspaceId, includeArchived: true }).catch(() => [])).map((s) => ({
                sessionId: s.id,
                cwd: s.cwd,
              }))
            : []);
        const worktrees = await listGitWorktrees(req.repoRoot, sessions);
        return peerOk({
          worktrees: worktrees.map((w) => ({
            path: w.path,
            branch: w.branch,
            headSha: w.headSha ?? '',
            isMain: w.isMain,
            dirtyCount: w.dirtyCount,
            isLocked: Boolean(w.locked),
            linkedSessionIds: w.linkedSessionIds,
          })),
        });
      } catch (err) {
        return peerErr(err);
      }
    },
    async createWorktree(req) {
      try {
        return peerOk(await createGitWorktree(req.repoRoot, req.branchName, { baseBranch: req.baseBranch }));
      } catch (err) {
        return peerErr(err);
      }
    },
    async removeWorktree(req) {
      try {
        return peerOk((await removeGitWorktree(req.repoRoot, req.worktreePath, { force: req.force })) as unknown as Record<string, unknown>);
      } catch (err) {
        return peerErr(err);
      }
    },
    async dryRunMerge(req) {
      try {
        const r = req as { repoRoot: string; baseBranch?: string; targetBranch?: string; headBranch?: string; sourceBranch?: string };
        return peerOk(
          (await dryRunMerge(
            r.repoRoot,
            r.baseBranch ?? r.targetBranch ?? 'main',
            r.headBranch ?? r.sourceBranch ?? '',
          )) as unknown as Record<string, unknown>,
        );
      } catch (err) {
        return peerErr(err);
      }
    },
    async getSetupScriptInfo(req) {
      try {
        return peerOk(inspectSetupScript(req.repoRoot, kv));
      } catch (err) {
        return peerErr(err);
      }
    },
    async setSetupScriptTrust(req) {
      try {
        const current = inspectSetupScript(req.repoRoot, kv);
        const expectedSha = (req as { expectedSha256?: string }).expectedSha256 ?? current.sha256 ?? '';
        return peerOk(setSetupScriptTrust(req.repoRoot, kv, expectedSha, req.trusted));
      } catch (err) {
        return peerErr(err);
      }
    },
    async runSetupScript(req) {
      try {
        return peerOk((await executeTrustedSetupScript(req.repoRoot, req.targetDir, kv)) as unknown as Record<string, unknown>);
      } catch (err) {
        return peerErr(err);
      }
    },
  };
}

function createGitCheckpointPeerService(repo: CheckpointRepository, checkpointSvc: CheckpointService): GitCheckpointServiceV1 {
  return {
    async list(req) {
      return peerOk({ checkpoints: checkpointSvc.list(req.sessionId, req.limit) as unknown as Record<string, unknown>[] });
    },
    async get(req) {
      return peerOk({ checkpoint: checkpointSvc.get(req.checkpointId) as unknown as Record<string, unknown> | null });
    },
    async capture(req) {
      try {
        const rec = await checkpointSvc.capture({
          sessionId: req.sessionId,
          cwd: req.cwd,
          turnSeq: req.turnSeq,
          phase: req.phase as SessionCheckpointRecord['phase'],
          skipIfUnchangedFromTreeSha: (req as { skipIfUnchangedFromTreeSha?: string | null }).skipIfUnchangedFromTreeSha,
          compareAgainstTreeSha: (req as { compareAgainstTreeSha?: string | null }).compareAgainstTreeSha,
        });
        return peerOk({ checkpoint: rec as unknown as Record<string, unknown> | null });
      } catch (err) {
        return peerErr(err);
      }
    },
    async diff(req) {
      try {
        return peerOk((await checkpointSvc.diff(req)) as unknown as Record<string, unknown>);
      } catch (err) {
        return peerErr(err);
      }
    },
    async revert(req) {
      try {
        const res = await checkpointSvc.revert({
          sessionId: req.sessionId,
          cwd: req.cwd,
          checkpointId: req.checkpointId,
          targetTurnSeq: (req as { targetTurnSeq?: number }).targetTurnSeq,
          mode: req.mode as 'native_and_files' | 'files_only' | 'fork_new_branch',
          hooks: { supportsNativeRollback: false },
        });
        return peerOk(res as unknown as Record<string, unknown>);
      } catch (err) {
        return peerErr(err);
      }
    },
    async gc(req) {
      try {
        return peerOk(
          (await checkpointSvc.gcCheckpoints({
            sessionId: req.sessionId,
            cwd: req.cwd,
            keepLast: (req as { keepLast?: number; keepLatestTurns?: number }).keepLast ?? (req as { keepLatestTurns?: number }).keepLatestTurns,
            olderThanDays: (req as { olderThanDays?: number }).olderThanDays,
          })) as unknown as Record<string, unknown>,
        );
      } catch (err) {
        return peerErr(err);
      }
    },
    async deleteSession(req) {
      try {
        const removed = repo.deleteCheckpointRecords(req.sessionId);
        return peerOk({ removed });
      } catch (err) {
        return peerErr(err);
      }
    },
  };
}

export function apply(ctx: HostPluginContext): void {
  if (!ctx.db) {
    throw new PluginApiError('E_SERVICE_UNAVAILABLE', 'core.git-inspector requires public ctx.db');
  }
  const kernel = requireKernelRuntime(ctx, 'core.git-inspector');
  const checkpointRepo = new CheckpointRepository(ctx.db);
  checkpointRepo.ensureMigrated();
  const dataClient = new SessionDataClient(kernel.pluginManager);
  const checkpointSvc = new CheckpointService(checkpointRepo);
  const gitPeer = createGitWorkspacePeerService(kernel.kernelDb, dataClient, ctx.instanceId ?? 'git');
  const ckptPeer = createGitCheckpointPeerService(checkpointRepo, checkpointSvc);

  ctx.provide('git', gitService);
  ctx.provide('checkpoints', checkpointSvc);
  ctx.provide(PEER_CONTRACTS.gitWorkspace, gitPeer, {
    version: '1.0.0',
    metadata: { title: 'Git Diff 与 Worktree 隔离插件' },
  });
  ctx.provide(PEER_CONTRACTS.gitCheckpoint, ckptPeer, {
    version: '1.0.0',
    metadata: { title: 'Git 检查点与原子回滚' },
  });
  ctx.routes?.register('/status', () => ({
    status: 200,
    body: { ok: true, instanceId: ctx.instanceId ?? 'core.git-inspector', pluginId: 'core.git-inspector' },
  }));
  ctx.routes?.register('/git-status', async (req) => ({
    status: 200,
    body: await gitPeer.getStatus((req.body ?? req.query) as { workspaceId: string; sessionId?: string; cwd?: string }),
  }));
  ctx.routes?.register('/inspect', async (req) => ({
    status: 200,
    body: await gitPeer.inspect((req.body ?? req.query) as { cwd: string; workspaceId?: string }),
  }));
  ctx.routes?.register('/worktrees', async (req) => ({
    status: 200,
    body: await gitPeer.listWorktrees((req.body ?? req.query) as { repoRoot: string; workspaceId?: string }),
  }));
  ctx.routes?.register('/checkpoints', async (req) => ({
    status: 200,
    body: await ckptPeer.list((req.body ?? req.query) as { sessionId: string; limit?: number }),
  }));
}

import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  CheckpointRevertMode,
  CheckpointRevertResult,
  SessionCheckpointRecord,
} from '@harnessmate/protocol';
import type { CheckpointRepository } from '../plugins/git-inspector/persistence.js';

export type CheckpointStorePort = Pick<
  CheckpointRepository,
  'createCheckpointRecord' | 'listCheckpointRecords' | 'getCheckpointRecord' | 'deleteCheckpointRecords'
>;
import { sharedGitRepoCoordinator } from './git-repo-lock.js';
import { inspectGitRepo, runGitFull } from './git-service.js';

export const CHECKPOINT_REF_PREFIX = 'refs/harnessmate/checkpoints';
export const DEFAULT_MAX_SINGLE_UNTRACKED_BYTES = 10 * 1024 * 1024; // 10 MB
export const DEFAULT_MAX_TOTAL_UNTRACKED_BYTES = 100 * 1024 * 1024; // 100 MB
export const DEFAULT_CAPTURE_TIMEOUT_MS = 4_000;
const EMPTY_TREE_SHA = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';

export class CheckpointError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly preRevertCheckpointId?: string,
  ) {
    super(message);
    this.name = 'CheckpointError';
  }
}

export interface CheckpointServiceOptions {
  maxSingleFileBytes?: number;
  maxTotalUntrackedBytes?: number;
  captureTimeoutMs?: number;
}

export interface CheckpointDiffResult {
  fromCheckpointId: string | null;
  toCheckpointId: string | null;
  fromTreeSha: string;
  toTreeSha: string;
  diff: string;
  filesChanged: number;
  insertions: number;
  deletions: number;
  files: Array<{
    path: string;
    status: 'added' | 'modified' | 'deleted' | 'renamed';
    additions: number;
    deletions: number;
  }>;
}

export interface CheckpointRevertHooks {
  /** Whether the session's active harness driver declares `supportsNativeRollback: true`. */
  supportsNativeRollback: boolean;
  /** Number of recent turns to roll back natively when `mode === 'native_and_files'`. */
  turnsToRollback?: number;
  /** Invoked after backup/validation and before working-tree writes in `native_and_files` mode. */
  performNativeRollback?: (numTurns: number) => Promise<void>;
  /** Invoked after backup/validation and before working-tree writes to reset the native session binding. */
  resetNativeBinding?: () => Promise<void>;
  /** Optional post-revert hook to publish `checkpoint.reverted` and refresh ledger/UI. */
  onReverted?: (result: CheckpointRevertResult, target: SessionCheckpointRecord) => Promise<void> | void;
}

function runGitWithStdin(
  cwd: string,
  args: string[],
  stdinData: Buffer,
  opts?: { timeoutMs?: number; env?: NodeJS.ProcessEnv },
): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn('git', args, {
      cwd,
      env: opts?.env ? { ...process.env, ...opts.env } : process.env,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
      resolve({ ok: false, stdout: '', stderr: `git ${args[0]} timed out after ${opts?.timeoutMs}ms` });
    }, opts?.timeoutMs ?? DEFAULT_CAPTURE_TIMEOUT_MS);

    child.stdout.on('data', (chunk: Buffer) => outChunks.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => errChunks.push(chunk));
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ ok: false, stdout: '', stderr: err.message });
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        ok: code === 0,
        stdout: Buffer.concat(outChunks).toString('utf8'),
        stderr: Buffer.concat(errChunks).toString('utf8'),
      });
    });

    child.stdin.on('error', () => {
      // ignore EPIPE if git exits early
    });
    child.stdin.end(stdinData);
  });
}

function sanitizeRefSegment(value: string): string {
  return value.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 80) || 'default';
}

function parseNullTerminatedPaths(raw: string): string[] {
  // NUL, not whitespace, delimits Git paths. Leading spaces are legal filenames.
  return raw.split('\0').filter(Boolean);
}

function statIfPresent(filePath: string): fs.Stats | undefined {
  try {
    return fs.lstatSync(filePath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return undefined;
    throw err;
  }
}

function worktreePathKey(rel: string): string {
  // Avoid clobbering a differently-cased spelling of a protected file on
  // case-insensitive filesystems. Be conservative about macOS volumes.
  return process.platform === 'win32' || process.platform === 'darwin' ? rel.toLowerCase() : rel;
}

function gitPathAncestors(rel: string): string[] {
  const ancestors: string[] = [];
  for (let end = rel.lastIndexOf('/'); end > 0; end = rel.lastIndexOf('/', end - 1)) {
    ancestors.push(rel.slice(0, end));
  }
  return ancestors;
}

function matchesObservedFile(current: fs.Stats | undefined, previous: fs.Stats | undefined): boolean {
  if (!current || !previous) return current === previous;
  return current.dev === previous.dev && current.ino === previous.ino &&
    current.mode === previous.mode && current.size === previous.size &&
    current.mtimeMs === previous.mtimeMs && current.ctimeMs === previous.ctimeMs;
}

interface RestorePlan {
  targetFiles: string[];
  removeFiles: string[];
  removeDirectories: string[];
  observedFiles: ReadonlyMap<string, fs.Stats | undefined>;
}

function parseNumstat(raw: string): {
  filesChanged: number;
  insertions: number;
  deletions: number;
  byPath: Map<string, { additions: number; deletions: number }>;
} {
  let filesChanged = 0;
  let insertions = 0;
  let deletions = 0;
  const byPath = new Map<string, { additions: number; deletions: number }>();
  for (const line of raw.split(/\r?\n/)) {
    const m = line.match(/^(\d+|-)\t(\d+|-)\t(.+)$/);
    if (!m) continue;
    filesChanged += 1;
    const add = m[1] === '-' ? 0 : Number(m[1]) || 0;
    const del = m[2] === '-' ? 0 : Number(m[2]) || 0;
    insertions += add;
    deletions += del;
    byPath.set(m[3]!.trim(), { additions: add, deletions: del });
  }
  return { filesChanged, insertions, deletions, byPath };
}

function makeTempIndexPath(): string {
  return path.join(os.tmpdir(), `hm-ckpt-idx-${crypto.randomUUID()}`);
}

function cleanupTempIndex(indexPath: string): void {
  try {
    if (fs.existsSync(indexPath)) fs.unlinkSync(indexPath);
    if (fs.existsSync(`${indexPath}.lock`)) fs.unlinkSync(`${indexPath}.lock`);
  } catch {
    // best-effort cleanup
  }
}

function pruneEmptyParentDirs(rootDir: string, filePath: string): void {
  const normalizedRoot = path.resolve(rootDir);
  let dir = path.dirname(path.resolve(filePath));
  while (dir.length > normalizedRoot.length && dir.startsWith(normalizedRoot)) {
    try {
      const entries = fs.readdirSync(dir);
      if (entries.length > 0) break;
      fs.rmdirSync(dir);
      dir = path.dirname(dir);
    } catch {
      break;
    }
  }
}

function hasDotGitAncestor(cwd: string): boolean {
  let dir = path.resolve(cwd);
  for (;;) {
    try {
      if (fs.existsSync(path.join(dir, '.git'))) return true;
    } catch {
      return false;
    }
    const parent = path.dirname(dir);
    if (parent === dir) return false;
    dir = parent;
  }
}

/**
 * Zero-pollution Hidden Git Ref Checkpoint Engine (`hm.plugin.git-checkpoints`).
 *
 * Uses an isolated temporary `GIT_INDEX_FILE` and stores tree snapshots under
 * `refs/harnessmate/checkpoints/<sessionId>/<checkpointId>` (tree refs), so:
 * - User `.git/index` (staging area) is NEVER touched or locked;
 * - User `HEAD` and `git log --all --oneline` stay 100% clean;
 * - Objects remain rooted against `git gc` until explicitly pruned by `gcCheckpoints`.
 */
export class CheckpointService {
  private readonly maxSingleFileBytes: number;
  private readonly maxTotalUntrackedBytes: number;
  private readonly captureTimeoutMs: number;

  constructor(
    private readonly store: CheckpointStorePort,
    opts?: CheckpointServiceOptions,
  ) {
    this.maxSingleFileBytes = opts?.maxSingleFileBytes ?? DEFAULT_MAX_SINGLE_UNTRACKED_BYTES;
    this.maxTotalUntrackedBytes = opts?.maxTotalUntrackedBytes ?? DEFAULT_MAX_TOTAL_UNTRACKED_BYTES;
    this.captureTimeoutMs = opts?.captureTimeoutMs ?? DEFAULT_CAPTURE_TIMEOUT_MS;
  }

  /**
   * Captures a hidden Git Ref tree snapshot of the working tree into
   * `refs/harnessmate/checkpoints/<sessionId>/<checkpointId>` without mutating
   * `.git/index`, `HEAD`, or `git log`.
   *
   * Returns `null` gracefully if `cwd` is not a Git repository, or when `skipIfUnchangedFromTreeSha`
   * matches the newly captured tree SHA.
   */
  async capture(params: {
    sessionId: string;
    cwd: string;
    turnSeq: number;
    phase: SessionCheckpointRecord['phase'];
    skipIfUnchangedFromTreeSha?: string | null;
    compareAgainstTreeSha?: string | null;
  }): Promise<SessionCheckpointRecord | null> {
    return sharedGitRepoCoordinator.runExclusive(params.cwd, () => this.captureUnlocked(params));
  }

  private async captureUnlocked(params: {
    sessionId: string;
    cwd: string;
    turnSeq: number;
    phase: SessionCheckpointRecord['phase'];
    skipIfUnchangedFromTreeSha?: string | null;
    compareAgainstTreeSha?: string | null;
  }, observedAtCapture?: Map<string, fs.Stats | undefined>): Promise<SessionCheckpointRecord | null> {
    if (!hasDotGitAncestor(params.cwd)) return null;
    const repo = await inspectGitRepo(params.cwd);
    if (!repo.isGitRepo) return null;

    const startedAt = Date.now();
    const remainingBudget = () => Math.max(500, this.captureTimeoutMs - (Date.now() - startedAt));
    const tempIndex = makeTempIndexPath();

    try {
      const headRes = await runGitFull(params.cwd, ['rev-parse', '--verify', 'HEAD'], {
        timeoutMs: remainingBudget(),
      });
      const baseHeadSha = headRes.ok ? headRes.stdout.trim() : null;

      let manifest: Awaited<ReturnType<CheckpointService['buildSnapshotManifest']>>;
      try {
        manifest = await this.buildSnapshotManifest(params.cwd, remainingBudget(), observedAtCapture);
      } catch {
        // Best-effort turn captures fail without creating a misleading tree/ref.
        return null;
      }
      const { filesToSnapshot, skippedLargeFiles } = manifest;

      let treeSha = EMPTY_TREE_SHA;
      if (filesToSnapshot.length > 0) {
        // Populate isolated temporary index strictly via GIT_INDEX_FILE (zero touch on .git/index)
        const payload = Buffer.from(`${filesToSnapshot.join('\0')}\0`, 'utf8');
        const updateRes = await runGitWithStdin(
          params.cwd,
          ['update-index', '--add', '--replace', '-z', '--stdin'],
          payload,
          { timeoutMs: remainingBudget(), env: { GIT_INDEX_FILE: tempIndex } },
        );
        if (!updateRes.ok) {
          return null;
        }
        const writeTreeRes = await runGitFull(params.cwd, ['write-tree'], {
          timeoutMs: remainingBudget(),
          env: { GIT_INDEX_FILE: tempIndex },
        });
        if (!writeTreeRes.ok) {
          return null;
        }
        treeSha = writeTreeRes.stdout.trim();
      }

      if (params.skipIfUnchangedFromTreeSha && treeSha === params.skipIfUnchangedFromTreeSha) {
        return null;
      }

      // Compute diff stats against baseline tree (turn_pre or HEAD)
      const baselineTree = params.compareAgainstTreeSha ?? baseHeadSha ?? EMPTY_TREE_SHA;
      let filesChanged = 0;
      let insertions = 0;
      let deletions = 0;
      if (baselineTree && baselineTree !== treeSha) {
        const statRes = await runGitFull(
          params.cwd,
          ['diff', '--numstat', baselineTree, treeSha],
          { timeoutMs: remainingBudget() },
        );
        if (statRes.ok) {
          const parsed = parseNumstat(statRes.stdout);
          filesChanged = parsed.filesChanged;
          insertions = parsed.insertions;
          deletions = parsed.deletions;
        }
      }

      const checkpointId = `ckpt_${params.phase}_${params.turnSeq}_${crypto.randomBytes(4).toString('hex')}`;
      const gitRef = `${CHECKPOINT_REF_PREFIX}/${sanitizeRefSegment(params.sessionId)}/${sanitizeRefSegment(checkpointId)}`;

      // Point hidden ref directly to the tree object: roots tree + blobs against git gc while keeping `git log --all` 100% clean!
      const refRes = await runGitFull(params.cwd, ['update-ref', gitRef, treeSha], {
        timeoutMs: remainingBudget(),
      });
      if (!refRes.ok) {
        return null;
      }

      const record: SessionCheckpointRecord = {
        checkpointId,
        sessionId: params.sessionId,
        turnSeq: params.turnSeq,
        phase: params.phase,
        gitRef,
        treeSha,
        baseHeadSha,
        filesChanged,
        insertions,
        deletions,
        skippedLargeFiles,
        createdAt: Date.now(),
      };
      try {
        this.store.createCheckpointRecord(record);
      } catch (err) {
        // Do not leave a live, undiscoverable snapshot ref after a failed DB write.
        await runGitFull(params.cwd, ['update-ref', '-d', gitRef, treeSha], { timeoutMs: 4000 });
        throw err;
      }
      return record;
    } finally {
      cleanupTempIndex(tempIndex);
    }
  }

  list(sessionId: string, limit = 100): SessionCheckpointRecord[] {
    return this.store.listCheckpointRecords(sessionId, limit);
  }

  get(checkpointId: string): SessionCheckpointRecord | null {
    return this.store.getCheckpointRecord(checkpointId);
  }

  /**
   * Verifies that a checkpoint's Git tree object is still alive (not pruned by external `git gc`).
   */
  async verifyTreeAlive(cwd: string, treeSha: string): Promise<boolean> {
    if (treeSha === EMPTY_TREE_SHA) return true;
    const res = await runGitFull(cwd, ['cat-file', '-t', treeSha], { timeoutMs: 3000 });
    return res.ok && res.stdout.trim() === 'tree';
  }

  /**
   * Computes a precise Git diff between any two checkpoints (by ID or turnSeq)
   * or between a checkpoint and the current working tree.
   */
  async diff(params: {
    sessionId: string;
    cwd: string;
    fromCheckpointId?: string;
    toCheckpointId?: string;
    fromSeq?: number;
    toSeq?: number;
  }): Promise<CheckpointDiffResult> {
    const records = this.list(params.sessionId, 500);

    const pickBySeq = (seq: number, preferPost: boolean): SessionCheckpointRecord | undefined => {
      const matching = records.filter((r) => r.turnSeq === seq);
      if (matching.length === 0) return undefined;
      if (preferPost) {
        return matching.find((r) => r.phase === 'turn_post') ?? matching[0];
      }
      return matching.find((r) => r.phase === 'turn_pre') ?? matching[0];
    };

    const fromRec = params.fromCheckpointId
      ? this.get(params.fromCheckpointId) ?? undefined
      : params.fromSeq !== undefined
        ? pickBySeq(params.fromSeq, false)
        : records[records.length - 1];

    const toRec = params.toCheckpointId
      ? this.get(params.toCheckpointId) ?? undefined
      : params.toSeq !== undefined
        ? pickBySeq(params.toSeq, true)
        : undefined;

    const explicitlySelectedTarget = params.toCheckpointId !== undefined || params.toSeq !== undefined;
    if (!fromRec || fromRec.sessionId !== params.sessionId) {
      throw new CheckpointError('E_CHECKPOINT_NOT_FOUND', 'Could not find the source checkpoint in this session.');
    }
    if ((explicitlySelectedTarget && !toRec) || (toRec && toRec.sessionId !== params.sessionId)) {
      throw new CheckpointError('E_CHECKPOINT_NOT_FOUND', 'Could not find the target checkpoint in this session.');
    }
    if (!(await this.verifyTreeAlive(params.cwd, fromRec.treeSha))) {
      throw new CheckpointError(
        'E_CHECKPOINT_MISSING',
        `检查点对象已丢失 (${fromRec.treeSha.slice(0, 10)})，可能已被外部 git gc 回收`,
      );
    }

    let toTreeSha: string;
    if (toRec) {
      if (!(await this.verifyTreeAlive(params.cwd, toRec.treeSha))) {
        throw new CheckpointError(
          'E_CHECKPOINT_MISSING',
          `目标检查点对象已丢失 (${toRec.treeSha.slice(0, 10)})，可能已被外部 git gc 回收`,
        );
      }
      toTreeSha = toRec.treeSha;
    } else {
      // Snapshot current working tree ephemerally (without persisting a ref) to diff against fromRec
      toTreeSha = await this.buildEphemeralTree(params.cwd);
    }

    const [diffRes, numstatRes, nameStatusRes] = await Promise.all([
      runGitFull(params.cwd, ['diff', '--no-color', fromRec.treeSha, toTreeSha], {
        timeoutMs: 8000,
      }),
      runGitFull(params.cwd, ['diff', '--numstat', fromRec.treeSha, toTreeSha], {
        timeoutMs: 8000,
      }),
      runGitFull(params.cwd, ['diff', '--name-status', fromRec.treeSha, toTreeSha], {
        timeoutMs: 8000,
      }),
    ]);

    if (!diffRes.ok || !numstatRes.ok || !nameStatusRes.ok) {
      throw new CheckpointError('E_CHECKPOINT_DIFF_FAILED', 'Git could not finish computing the checkpoint diff.');
    }
    const parsedStats = parseNumstat(numstatRes.stdout);
    const files: CheckpointDiffResult['files'] = [];
    for (const line of nameStatusRes.stdout.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const parts = line.split('\t');
      const code = parts[0]?.[0] ?? 'M';
      const filePath = (parts[2] ?? parts[1] ?? '').trim();
      if (!filePath) continue;
      const stat = parsedStats.byPath.get(filePath);
      files.push({
        path: filePath,
        status:
          code === 'A'
            ? 'added'
            : code === 'D'
              ? 'deleted'
              : code === 'R'
                ? 'renamed'
                : 'modified',
        additions: stat?.additions ?? 0,
        deletions: stat?.deletions ?? 0,
      });
    }

    return {
      fromCheckpointId: fromRec.checkpointId,
      toCheckpointId: toRec?.checkpointId ?? null,
      fromTreeSha: fromRec.treeSha,
      toTreeSha,
      diff: diffRes.stdout,
      filesChanged: parsedStats.filesChanged,
      insertions: parsedStats.insertions,
      deletions: parsedStats.deletions,
      files,
    };
  }

  /**
   * Validate the target, persist a protective checkpoint and prepare the file
   * changes before touching the native conversation. Native rollback, if chosen,
   * still runs before any working-tree writes. Git and the native service are not
   * a single transaction: surface partial failure and keep the protective checkpoint.
   */
  async revert(params: {
    sessionId: string;
    cwd: string;
    targetTurnSeq?: number;
    checkpointId?: string;
    mode: CheckpointRevertMode;
    hooks: CheckpointRevertHooks;
  }): Promise<CheckpointRevertResult> {
    return sharedGitRepoCoordinator.runExclusive(params.cwd, async () => {
      const records = this.list(params.sessionId, 500);
      let target: SessionCheckpointRecord | null = null;
      if (params.checkpointId) {
        target = this.get(params.checkpointId);
        if (target && target.sessionId !== params.sessionId) target = null;
      } else if (params.targetTurnSeq !== undefined) {
        const matching = records.filter((r) => r.turnSeq === params.targetTurnSeq);
        // Reverting to a turn restores the state BEFORE that turn ran (`turn_pre`), falling back to any record for that seq
        target =
          matching.find((r) => r.phase === 'turn_pre') ??
          matching.find((r) => r.phase === 'pre_revert') ??
          matching[0] ??
          null;
      }

      if (!target) {
        throw new CheckpointError('E_CHECKPOINT_NOT_FOUND', '未找到目标检查点记录');
      }

      // Step 1: Verify Git object health BEFORE touching anything
      const alive = await this.verifyTreeAlive(params.cwd, target.treeSha);
      if (!alive) {
        throw new CheckpointError(
          'E_CHECKPOINT_MISSING',
          `检查点 Git 对象已丢失 (${target.treeSha.slice(0, 10)})，无法安全回滚（可能已被外部 git gc 清理），未修改任何工作区文件。`,
        );
      }

      const nativeRollback = params.mode === 'native_and_files' ? params.hooks.performNativeRollback : undefined;
      if (params.mode === 'native_and_files') {
        if (!params.hooks.supportsNativeRollback) {
          throw new CheckpointError(
            'E_NATIVE_ROLLBACK_UNSUPPORTED',
            'This harness cannot roll back its native conversation. Select files only or start a new native session.',
          );
        }
        if (!nativeRollback) {
          throw new CheckpointError('E_NATIVE_ROLLBACK_FAILED', 'No native conversation rollback interface is available.');
        }
      }

      const observedAtCapture = new Map<string, fs.Stats | undefined>();
      let preRevert: SessionCheckpointRecord | null;
      try {
        preRevert = await this.captureUnlocked({
          sessionId: params.sessionId,
          cwd: params.cwd,
          turnSeq: target.turnSeq,
          phase: 'pre_revert',
          compareAgainstTreeSha: target.treeSha,
        }, observedAtCapture);
      } catch (err) {
        throw new CheckpointError(
          'E_PRE_REVERT_FAILED',
          `Could not save a protective checkpoint: ${err instanceof Error ? err.message : String(err)}. Nothing was rolled back.`,
        );
      }
      if (!preRevert) {
        throw new CheckpointError('E_PRE_REVERT_FAILED', 'Could not save a protective checkpoint. Nothing was rolled back.');
      }

      let nativeRolledBack = false;
      let newNativeBindingReset = false;
      let filesRestored: number;
      let untrackedRemoved: number;
      const tempIndex = makeTempIndexPath();
      try {
        const plan = await this.prepareRestore(params.cwd, target, preRevert, tempIndex, observedAtCapture);
        if (nativeRollback) {
          await nativeRollback(Math.max(1, params.hooks.turnsToRollback ?? 1));
          nativeRolledBack = true;
        } else if (params.mode === 'fork_new_branch' && params.hooks.resetNativeBinding) {
          await params.hooks.resetNativeBinding();
          newNativeBindingReset = true;
        }
        try {
          ({ filesRestored, untrackedRemoved } = await this.applyRestore(params.cwd, target.treeSha, tempIndex, plan));
        } catch (err) {
          const nativeStatus = nativeRolledBack ? ' The native conversation was rolled back.'
            : newNativeBindingReset ? ' The native session binding was reset.' : '';
          throw new CheckpointError(
            'E_REVERT_FAILED',
            `File restoration did not complete: ${err instanceof Error ? err.message : String(err)}.${nativeStatus} The working tree may be partially changed; use protective checkpoint ${preRevert.checkpointId} to recover.`,
            preRevert.checkpointId,
          );
        }
      } finally {
        cleanupTempIndex(tempIndex);
      }

      const result: CheckpointRevertResult = {
        revertedToCheckpointId: target.checkpointId,
        targetTurnSeq: target.turnSeq,
        preRevertCheckpointId: preRevert.checkpointId,
        modeUsed: params.mode,
        nativeRolledBack,
        newNativeBindingReset,
        filesRestored,
        untrackedRemoved,
        skippedLargeFiles: target.skippedLargeFiles ?? [],
      };

      // Step 5: Emit checkpoint.reverted & notify downstream
      try {
        await params.hooks.onReverted?.(result, target);
      } catch (err) {
        throw new CheckpointError(
          'E_REVERT_NOTIFICATION_FAILED',
          `Files were restored, but recording the result failed: ${err instanceof Error ? err.message : String(err)}. Protective checkpoint: ${preRevert.checkpointId}.`,
          preRevert.checkpointId,
        );
      }

      return result;
    });
  }

  /**
   * Manual garbage collection for hidden checkpoint refs & SQLite rows.
   * Never invoked automatically when disabling/uninstalling a plugin.
   */
  async gcCheckpoints(params: {
    sessionId: string;
    cwd: string;
    keepLast?: number;
    olderThanDays?: number;
  }): Promise<{ deletedCount: number; deletedRefs: string[] }> {
    return sharedGitRepoCoordinator.runExclusive(params.cwd, async () => {
      const keepLast = Math.max(0, params.keepLast ?? 20);
      const cutoffTs =
        params.olderThanDays !== undefined
          ? Date.now() - params.olderThanDays * 86_400_000
          : null;

      const all = this.list(params.sessionId, 2000);
      const toDelete: SessionCheckpointRecord[] = [];
      for (let i = 0; i < all.length; i += 1) {
        const rec = all[i]!;
        const beyondKeep = i >= keepLast;
        const tooOld = cutoffTs !== null && rec.createdAt < cutoffTs;
        if (beyondKeep || tooOld) {
          toDelete.push(rec);
        }
      }

      if (toDelete.length === 0) {
        return { deletedCount: 0, deletedRefs: [] };
      }

      const deletedRefs: string[] = [];
      for (const rec of toDelete) {
        await runGitFull(params.cwd, ['update-ref', '-d', rec.gitRef], { timeoutMs: 4000 });
        deletedRefs.push(rec.gitRef);
      }

      const deletedCount = this.store.deleteCheckpointRecords(
        params.sessionId,
        toDelete.map((r) => r.checkpointId),
      );
      return { deletedCount, deletedRefs };
    });
  }

  private async listCurrentGitPaths(cwd: string, timeoutMs: number): Promise<{ tracked: string[]; untracked: string[] }> {
    const [tracked, untracked] = await Promise.all([
      runGitFull(cwd, ['ls-files', '-z'], { timeoutMs }),
      runGitFull(cwd, ['ls-files', '--others', '--exclude-standard', '-z'], { timeoutMs }),
    ]);
    if (!tracked.ok || !untracked.ok) {
      throw new CheckpointError('E_CHECKPOINT_ENUMERATION_FAILED', 'Git could not finish enumerating working-tree files.');
    }
    return {
      tracked: parseNullTerminatedPaths(tracked.stdout),
      untracked: parseNullTerminatedPaths(untracked.stdout),
    };
  }

  private async buildSnapshotManifest(
    cwd: string,
    timeoutMs: number,
    observedAtCapture?: Map<string, fs.Stats | undefined>,
  ): Promise<{
    filesToSnapshot: string[];
    skippedLargeFiles: string[];
  }> {
    const { tracked, untracked } = await this.listCurrentGitPaths(cwd, timeoutMs);
    const seen = new Set<string>();
    const filesToSnapshot: string[] = [];
    const skippedLargeFiles: string[] = [];
    let untrackedBytes = 0;
    for (const [paths, trackedPaths] of [[tracked, true], [untracked, false]] as const) {
      for (const rel of paths) {
        if (seen.has(rel)) continue;
        seen.add(rel);
        const stat = statIfPresent(path.join(cwd, rel));
        observedAtCapture?.set(rel, stat);
        if (!stat || (!stat.isFile() && !stat.isSymbolicLink())) continue;
        if (!trackedPaths && stat.isFile()) {
          if (stat.size > this.maxSingleFileBytes || untrackedBytes + stat.size > this.maxTotalUntrackedBytes) {
            skippedLargeFiles.push(rel);
            continue;
          }
          untrackedBytes += stat.size;
        }
        filesToSnapshot.push(rel);
      }
    }
    return { filesToSnapshot, skippedLargeFiles };
  }

  private async buildEphemeralTree(cwd: string): Promise<string> {
    const tempIndex = makeTempIndexPath();
    try {
      const { filesToSnapshot } = await this.buildSnapshotManifest(cwd, this.captureTimeoutMs);
      if (filesToSnapshot.length === 0) return EMPTY_TREE_SHA;
      const updateRes = await runGitWithStdin(
        cwd,
        ['update-index', '--add', '--replace', '-z', '--stdin'],
        Buffer.from(`${filesToSnapshot.join('\0')}\0`, 'utf8'),
        { timeoutMs: this.captureTimeoutMs, env: { GIT_INDEX_FILE: tempIndex } },
      );
      if (!updateRes.ok) {
        throw new CheckpointError('E_CHECKPOINT_DIFF_FAILED', 'Git could not index the current working tree.');
      }
      const writeRes = await runGitFull(cwd, ['write-tree'], {
        timeoutMs: this.captureTimeoutMs,
        env: { GIT_INDEX_FILE: tempIndex },
      });
      if (!writeRes.ok) {
        throw new CheckpointError('E_CHECKPOINT_DIFF_FAILED', 'Git could not snapshot the current working tree.');
      }
      return writeRes.stdout.trim();
    } finally {
      cleanupTempIndex(tempIndex);
    }
  }

  private async listTreePaths(cwd: string, treeSha: string): Promise<string[]> {
    if (treeSha === EMPTY_TREE_SHA) return [];
    const res = await runGitFull(cwd, ['ls-tree', '-r', '--name-only', '-z', treeSha], { timeoutMs: 8000 });
    if (!res.ok) {
      throw new CheckpointError('E_CHECKPOINT_MISSING', `Could not enumerate checkpoint tree ${treeSha}.`);
    }
    return parseNullTerminatedPaths(res.stdout);
  }

  private async prepareRestore(
    cwd: string,
    target: SessionCheckpointRecord,
    backup: SessionCheckpointRecord,
    tempIndex: string,
    observedAtCapture: ReadonlyMap<string, fs.Stats | undefined>,
  ): Promise<RestorePlan> {
    const [targetFiles, backedFiles, current] = await Promise.all([
      this.listTreePaths(cwd, target.treeSha),
      this.listTreePaths(cwd, backup.treeSha),
      this.listCurrentGitPaths(cwd, 8000),
    ]);
    const targetKeys = new Set(targetFiles.map(worktreePathKey));
    const backedKeys = new Set(backedFiles.map(worktreePathKey));
    const targetAncestors = new Set(targetFiles.flatMap(gitPathAncestors).map(worktreePathKey));
    const protectedFiles = [...(backup.skippedLargeFiles ?? []), ...(target.skippedLargeFiles ?? [])];
    const protectedKeys = new Set(protectedFiles.map(worktreePathKey));
    const observedFiles = new Map<string, fs.Stats | undefined>();
    const abort = (rel: string): never => {
      throw new CheckpointError(
        'E_PRE_REVERT_CONFLICT',
        `Restoring would overwrite or remove ${JSON.stringify(rel)} without a verified backup. Nothing was rolled back. Move or back up the file and try again.`,
        backup.checkpointId,
      );
    };
    const observe = (rel: string): fs.Stats | undefined => {
      if (!observedFiles.has(rel)) {
        const stat = statIfPresent(path.join(cwd, rel));
        if (observedAtCapture.has(rel) && !matchesObservedFile(stat, observedAtCapture.get(rel))) abort(rel);
        observedFiles.set(rel, stat);
      }
      return observedFiles.get(rel);
    };

    for (const rel of protectedFiles) {
      const key = worktreePathKey(rel);
      if (
        (targetKeys.has(key) || targetAncestors.has(key) ||
          gitPathAncestors(rel).some((parent) => targetKeys.has(worktreePathKey(parent)))) &&
        observe(rel)
      ) {
        abort(rel);
      }
    }

    const removeFiles: string[] = [];
    const removeKeys = new Set<string>();
    for (const rel of new Set([...current.tracked, ...current.untracked])) {
      const key = worktreePathKey(rel);
      if (targetKeys.has(key) || protectedKeys.has(key)) continue;
      const stat = observe(rel);
      // Gitlinks and embedded repositories are directories, not captured files.
      if (!stat || stat.isDirectory()) continue;
      if (!backedKeys.has(key)) abort(rel);
      removeFiles.push(rel);
      removeKeys.add(key);
    }

    const removeDirectories: string[] = [];
    for (const rel of targetFiles) {
      let hasRemovedAncestor = false;
      // Check from the root down so no target is resolved through a junction or symlink.
      for (const parent of gitPathAncestors(rel).reverse()) {
        const ancestor = observe(parent);
        if (ancestor && !ancestor.isDirectory()) {
          if (!removeKeys.has(worktreePathKey(parent))) abort(parent);
          hasRemovedAncestor = true;
          break;
        }
      }
      if (hasRemovedAncestor) continue;
      const existing = observe(rel);
      if (!existing) continue;
      if (!existing.isDirectory()) {
        // Also protects existing Git-ignored files when an old checkpoint wants
        // to restore a file at the same location.
        if (!backedKeys.has(worktreePathKey(rel))) abort(rel);
        continue;
      }

      // A directory can be replaced by a file only if every current file in the
      // directory was backed up and is explicitly scheduled for removal.
      const directories = [rel];
      for (let i = 0; i < directories.length; i += 1) {
        const dir = directories[i]!;
        for (const entry of fs.readdirSync(path.join(cwd, dir))) {
          const child = `${dir}/${entry}`;
          const stat = observe(child);
          if (stat?.isDirectory()) {
            directories.push(child);
          } else if (stat && !removeKeys.has(worktreePathKey(child))) {
            abort(child);
          }
        }
      }
      removeDirectories.push(...directories.reverse());
    }

    if (targetFiles.length > 0) {
      // An invalid or unreadable target index must not cause deletions or a native rollback.
      const readRes = await runGitFull(cwd, ['read-tree', target.treeSha], {
        timeoutMs: 8000,
        env: { GIT_INDEX_FILE: tempIndex },
      });
      if (!readRes.ok) {
        throw new CheckpointError('E_CHECKPOINT_MISSING', 'Git could not prepare the target checkpoint.');
      }
    }
    return { targetFiles, removeFiles, removeDirectories, observedFiles };
  }

  private async applyRestore(
    cwd: string,
    targetTreeSha: string,
    tempIndex: string,
    plan: RestorePlan,
  ): Promise<{ filesRestored: number; untrackedRemoved: number }> {
    // Catch external editors/commands changing paths during the native RPC.
    // This check is not a filesystem transaction; external writers can still race.
    for (const [rel, previous] of plan.observedFiles) {
      if (!matchesObservedFile(statIfPresent(path.join(cwd, rel)), previous)) {
        throw new Error(`The workspace changed during restore preparation: ${JSON.stringify(rel)}`);
      }
    }
    let untrackedRemoved = 0;
    for (const rel of plan.removeFiles) {
      try {
        fs.unlinkSync(path.join(cwd, rel));
        untrackedRemoved += 1;
      } catch (err) {
        throw new Error(`Could not remove ${JSON.stringify(rel)}: ${(err as NodeJS.ErrnoException).code ?? String(err)}`);
      }
    }
    for (const rel of plan.removeDirectories) {
      fs.rmdirSync(path.join(cwd, rel));
    }

    if (plan.targetFiles.length > 0) {
      const indexEnv = { GIT_INDEX_FILE: tempIndex };
      const checkout = await runGitFull(cwd, ['checkout-index', '--all', '--force', '--index'], {
        timeoutMs: 12_000,
        env: indexEnv,
      });
      if (!checkout.ok) throw new Error(checkout.stderr.trim() || 'Git checkout failed');
      const verify = await runGitFull(cwd, ['diff-files', '--no-ext-diff', '--name-only', '-z', '--relative', '--'], {
        timeoutMs: 8_000,
        env: indexEnv,
      });
      if (!verify.ok || verify.stdout.length > 0) {
        throw new Error(`Git could not verify restored files against checkpoint tree ${targetTreeSha}`);
      }
    }
    const targetAncestors = new Set(plan.targetFiles.flatMap(gitPathAncestors).map(worktreePathKey));
    for (const rel of plan.removeFiles) {
      const current = statIfPresent(path.join(cwd, rel));
      if (current && (!current.isDirectory() || !targetAncestors.has(worktreePathKey(rel)))) {
        throw new Error(`A removed path is still present: ${JSON.stringify(rel)}`);
      }
      pruneEmptyParentDirs(cwd, path.join(cwd, rel));
    }
    return { filesRestored: plan.targetFiles.length, untrackedRemoved };
  }
}

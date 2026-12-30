import crypto from 'node:crypto';
import type { KernelResourceOwnerStore } from '../db/kernel-db.js';
import type {
  ApprovalRequest,
  AttentionItem,
  CanonicalEvent,
  DelegateSubagentRequest,
  GitDryRunMergeResult,
  MergeSubagentRequest,
  OrchestratorBoardResponse,
  PermissionMode,
  ReasoningEffort,
  Session,
  SubagentCohortSummary,
  SubagentDiffStat,
  SubagentRunRecord,
  SubagentStatus,
  TurnBlockRecord,
} from '@harnessmate/protocol';
import type { OrchestratorRepository } from '../plugins/orchestrator-default/persistence.js';

export interface OrchestratorStorePort
  extends Pick<
    OrchestratorRepository,
    | 'createSubagentRun'
    | 'getSubagentRun'
    | 'getSubagentRunByChildSession'
    | 'listSubagentRuns'
    | 'updateSubagentRun'
    | 'settleActiveSubagentRuns'
    | 'hasRunningSubagents'
  > {
  deleteSubagentRun?(subagentId: string): boolean;
  getSession(id: string): Session | null;
  getWorkspace(id: string): { id: string; rootPath: string; name: string } | null;
  listPendingApprovals?(sessionId?: string): ApprovalRequest[];
  getTurnItem(itemId: string): TurnBlockRecord | null;
  upsertTurnItem(item: TurnBlockRecord): void;
  listTurnItems(sessionId: string, opts?: { limit?: number; afterSeq?: number; blockTypes?: string[] }): TurnBlockRecord[];
  getEventsAfter(sessionId: string, afterSeq?: number, limit?: number): CanonicalEvent[];
}
import { AgyAdapter } from '../harnesses/agy/agy-driver.js';
import {
  evaluateAgyConsumerProvenance,
  mintAgyDispatchProvenance,
  type AgyDispatchProvenance,
} from '../harnesses/agy/native/wiring/provenance.js';
import type { HarnessRegistry } from '../harnesses/registry.js';
import type { GitService } from '../plugins/git-inspector/git-service-facade.js';
import type { TaskLedgerService } from './task-ledger-service.js';

export const ORCHESTRATOR_PLUGIN_ID = 'hm.plugin.multi-harness-orchestrator';
export const ORCHESTRATOR_READ_ONLY_CONTRACT = 'harnessmate.orchestrator.read-only';
export function recordReadOnlySubagent(store: KernelResourceOwnerStore, sessionId: string, workspaceId: string): void {
  store.upsertResourceOwner({
    resourceType: 'session',
    resourceId: sessionId,
    contract: ORCHESTRATOR_READ_ONLY_CONTRACT,
    instanceId: ORCHESTRATOR_PLUGIN_ID,
    workspaceId,
  });
}

export function isReadOnlySubagent(store: KernelResourceOwnerStore, sessionId: string): boolean {
  return Boolean(store.getResourceOwner('session', sessionId, ORCHESTRATOR_READ_ONLY_CONTRACT));
}

export const DEFAULT_MAX_DEPTH = 1;
export const HARD_MAX_DEPTH_CAP = 2;
export const DEFAULT_MAX_CONCURRENT = 4;
export const DEFAULT_SUBAGENT_TIMEOUT_MS = 15 * 60 * 1000;

export class OrchestratorError extends Error {
  static [Symbol.hasInstance](instance: unknown): boolean {
    if (this !== OrchestratorError) {
      return Function.prototype[Symbol.hasInstance].call(this, instance);
    }
    if (Function.prototype[Symbol.hasInstance].call(this, instance)) return true;
    return (
      instance instanceof Error &&
      instance.name === 'OrchestratorError' &&
      typeof (instance as { code?: unknown }).code === 'string'
    );
  }

  constructor(
    readonly code: string,
    message: string,
    readonly conflictFiles?: string[],
  ) {
    super(message);
    this.name = 'OrchestratorError';
  }
}

const PERMISSION_RANK: Record<PermissionMode, number> = {
  plan: 0,
  manual: 1,
  accept_edits: 2,
  auto: 3,
};

/**
 * Normalizes permission mode / approval policy aliases into canonical `PermissionMode`.
 */
export function normalizeApprovalPolicy(raw?: string | null): PermissionMode | null {
  if (!raw) return null;
  const v = raw.trim().toLowerCase();
  if (!v) return null;
  if (v === 'plan' || v === 'read_only' || v === 'readonly') return 'plan';
  if (v === 'manual' || v === 'ask' || v === 'supervised' || v === 'confirm' || v === 'default') return 'manual';
  if (v === 'accept_edits' || v === 'acceptedits' || v === 'edits') return 'accept_edits';
  if (v === 'auto' || v === 'full_auto' || v === 'full-auto' || v === 'bypass' || v === 'yolo') return 'auto';
  return null;
}

/**
 * Enforces the No-Privilege-Escalation Ceiling:
 * `effectiveApprovalPolicy = min(parentPolicy, requestedPolicy)`.
 * A child subagent can narrow permissions (e.g. `accept_edits -> manual` or `plan`),
 * but can NEVER escalate above its parent session's approval policy.
 */
export function capApprovalPolicy(
  parentPolicy: PermissionMode,
  requestedPolicy?: string | null,
): PermissionMode {
  const normalized = normalizeApprovalPolicy(requestedPolicy);
  if (!normalized) return parentPolicy;
  return PERMISSION_RANK[normalized] <= PERMISSION_RANK[parentPolicy]
    ? normalized
    : parentPolicy;
}

export type OrchestratorWorktreePolicy = 'required_for_write' | 'optional' | 'always';

export interface OrchestratorConfig {
  maxDepth?: number;
  maxConcurrent?: number;
  defaultTimeoutMs?: number;
  worktreePolicy?: OrchestratorWorktreePolicy;
}

export interface OrchestratorHooks {
  createChildSession(opts: {
    parentSession: Session;
    targetInstanceId: string;
    roleTitle: string;
    cwd: string;
    worktreeBranch: string | null;
    permissionMode: PermissionMode;
    strictReadOnly?: boolean;
    driverProviderInstanceId?: string;
    model?: string | null;
    reasoningEffort?: ReasoningEffort | null;
  }): Promise<Session>;
  sendTurn(
    sessionId: string,
    text: string,
    opts?: { omitHandoff?: boolean; literalText?: boolean; dispatchProvenance?: AgyDispatchProvenance },
  ): Promise<{ turnId: string }>;
  interruptSession(sessionId: string): Promise<void>;
  disposeSessionHandles(sessionId: string): Promise<void>;
  emitCanonical(
    sessionId: string,
    type: CanonicalEvent['type'],
    payload: Record<string, unknown>,
    turnId?: string | null,
  ): CanonicalEvent;
  commitCohort?(sessionId: string, payload: Record<string, unknown>): Promise<void>;
  publishAttention(item: AttentionItem): void;
  getGitService(): GitService | undefined;
  getTaskLedger(): TaskLedgerService | undefined;
  isOrchestratorEnabled(): boolean;
  resolveTargetAdapter?(targetInstanceId: string, parentSession: Session): import('../harnesses/types.js').HarnessAdapter | undefined;
  getSession?(sessionId: string): Promise<Session | null>;
  getWorkspace?(workspaceId: string): Promise<{ id: string; rootPath: string; name: string } | null>;
  listTurnItems?(
    sessionId: string,
    opts?: { blockTypes?: string[]; limit?: number },
  ): Promise<Array<{ textBody: string }>>;
  getLatestChildReply?(sessionId: string): Promise<string | null>;
  getEventsAfter?(sessionId: string, afterSeq: number, limit?: number): Promise<CanonicalEvent[]>;
  listPendingApprovals?(sessionId: string): ApprovalRequest[];
}

interface PendingWakeupEntry {
  cohortId: string;
  summaryMarkdown: string;
  subagents: SubagentRunRecord[];
  createdAt: number;
}

const ACTIVE_SUBAGENT_STATUSES: SubagentStatus[] = ['queued', 'running', 'awaiting_approval'];
const TERMINAL_SUBAGENT_STATUSES = new Set<SubagentStatus>(['completed', 'failed', 'stopped']);

export class OrchestratorService {
  private hooks: OrchestratorHooks | null = null;
  private maxDepth: number;
  private maxConcurrent: number;
  private defaultTimeoutMs: number;
  private worktreePolicy: OrchestratorWorktreePolicy;
  private readonly reservedStarts = new Map<string, number>();
  private readonly subagentTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly pendingWakeupsByParent = new Map<string, PendingWakeupEntry[]>();
  private readonly deliveredCohorts = new Set<string>();
  private readonly cohortEnrollment = new Map<string,{ mode: 'auto' | 'manual'; count: number }>();
  private cohortKey(parentSessionId: string, cohortId: string): string { return JSON.stringify([parentSessionId, cohortId]); }
  private readonly sharedWriteOwners = new Map<string, string>();
  private readonly drainingParents = new Set<string>();
  private readonly inFlightWakeups = new Map<string, PendingWakeupEntry[]>();
  private readonly acknowledgedWakeups = new Set<string>();
  private readonly wakeupSkippedReasons = new Map<string, string>();
  private readonly wakeupSkippedAtMap = new Map<string, number>();
  private readonly settlingChildren = new Set<string>();
  private readonly wakeupDeliveriesByParent = new Map<string, number>();

  constructor(
    private readonly store: OrchestratorStorePort,
    private readonly registry: HarnessRegistry,
    config?: OrchestratorConfig,
  ) {
    this.maxDepth = Math.max(1, Math.floor(config?.maxDepth ?? DEFAULT_MAX_DEPTH));
    this.maxConcurrent = Math.max(1, Math.floor(config?.maxConcurrent ?? DEFAULT_MAX_CONCURRENT));
    this.defaultTimeoutMs = Math.max(200, Math.floor(config?.defaultTimeoutMs ?? DEFAULT_SUBAGENT_TIMEOUT_MS));
    this.worktreePolicy = config?.worktreePolicy ?? 'required_for_write';
  }

  attachHooks(hooks: OrchestratorHooks): void {
    this.hooks = hooks;
  }

  configure(patch: OrchestratorConfig): void {
    if (patch.maxDepth !== undefined) {
      this.maxDepth = Math.max(1, Math.floor(patch.maxDepth));
    }
    if (patch.maxConcurrent !== undefined) {
      this.maxConcurrent = Math.max(1, Math.floor(patch.maxConcurrent));
    }
    if (patch.defaultTimeoutMs !== undefined) {
      this.defaultTimeoutMs = Math.max(200, Math.floor(patch.defaultTimeoutMs));
    }
    if (patch.worktreePolicy !== undefined) {
      this.worktreePolicy = patch.worktreePolicy;
    }
  }

  getLimits(): {
    maxDepth: number;
    maxConcurrent: number;
    defaultTimeoutMs: number;
    worktreePolicy: OrchestratorWorktreePolicy;
  } {
    return {
      maxDepth: this.maxDepth,
      maxConcurrent: this.maxConcurrent,
      defaultTimeoutMs: this.defaultTimeoutMs,
      worktreePolicy: this.worktreePolicy,
    };
  }

  getWakeupCount(parentSessionId: string): number {
    return this.wakeupDeliveriesByParent.get(parentSessionId) ?? 0;
  }

  /**
   * Computes orchestration nesting depth of a session (0 = root parent, 1 = direct child, etc.).
   */
  computeSessionDepth(sessionId: string): number {
    let depth = 0;
    const visited = new Set<string>();
    let currentId: string | null | undefined = sessionId;
    while (currentId && !visited.has(currentId)) {
      visited.add(currentId);
      const run = this.store.getSubagentRunByChildSession(currentId);
      if (run) {
        return depth + run.depth;
      }
      const sess = this.store.getSession(currentId);
      if (!sess?.parentSessionId) break;
      // Only count orchestrator subagent hierarchy when checking parent chain
      const parentRun = this.store.getSubagentRunByChildSession(sess.parentSessionId);
      if (parentRun) {
        return depth + 1 + parentRun.depth;
      }
      currentId = sess.parentSessionId;
      // Do not falsely treat a normal user-forked session as depth>0 unless part of subagent tree
      break;
    }
    return depth;
  }

  private requireHooks(): OrchestratorHooks {
    if (!this.hooks) {
      throw new OrchestratorError('E_ORCHESTRATOR_NOT_READY', 'Orchestrator service hooks are not initialized');
    }
    return this.hooks;
  }

  private assertEnabled(): void {
    const hooks = this.requireHooks();
    if (!hooks.isOrchestratorEnabled()) {
      throw new OrchestratorError(
        'E_PLUGIN_DISABLED',
        'Multi-Harness Parallel Orchestrator 插件当前未启用，请先在插件管理中启用后再试。',
      );
    }
  }

  // ── Delegation (Scenario D: 1 Parent -> N Isolated Children) ─────────

  async delegateManualReviewTask(parentSessionId: string, req: DelegateSubagentRequest): Promise<SubagentRunRecord> {
    if (req.isolation !== 'worktree_write' || !req.cohortId) {
      throw new OrchestratorError('E_INVALID_REQUEST', 'Manual review requires an explicit cohort and isolated Git worktree.');
    }
    return this.delegateTask(parentSessionId, req, 'manual');
  }

  async delegateTask(
    parentSessionId: string,
    req: DelegateSubagentRequest,
    parentContinuation?: 'manual',
  ): Promise<SubagentRunRecord> {
    this.assertEnabled();
    const hooks = this.requireHooks();

    const parent = (await hooks.getSession?.(parentSessionId)) ?? this.store.getSession(parentSessionId);
    if (!parent || parent.status === 'archived') {
      throw new OrchestratorError('E_SESSION_NOT_FOUND', `Parent session not found or archived: ${parentSessionId}`);
    }

    // Plugin-configured recursion depth cap (default plugin setting: maxDepth = 1)
    const currentDepth = this.computeSessionDepth(parentSessionId);
    const nextDepth = currentDepth + 1;
    if (nextDepth > this.maxDepth) {
      throw new OrchestratorError(
        'E_MAX_DEPTH_EXCEEDED',
        `Subagent nesting depth limit exceeded (depth ${nextDepth} > maxDepth ${this.maxDepth}). Subagents cannot recursively spawn deeper subagents.`,
      );
    }

    // Validate target harness instance (prefer scoped driver lookup when provided)
    const adapter: import('../harnesses/types.js').HarnessAdapter | undefined =
      hooks.resolveTargetAdapter?.(req.targetInstanceId, parent) ?? this.registry.get(req.targetInstanceId);
    if (!adapter) {
      throw new OrchestratorError(
        'E_TARGET_INSTANCE_NOT_FOUND',
        `Target harness instance not registered: ${req.targetInstanceId}`,
      );
    }

    // Only the opt-in, signed official ACP adapter gets a distinct worker origin.
    const targetDriverId = adapter.driverId ?? adapter.kind;
    let dispatchProvenance: AgyDispatchProvenance;
    const agyAdapter = adapter instanceof AgyAdapter ? adapter : null;
    const agyProfile = agyAdapter ? agyAdapter.getProfile() : null;
    if (agyAdapter) {
      const workerStatus = await agyAdapter.getOfficialAcpWorkerStatus();
      if (!workerStatus.allowed && (workerStatus.reason === 'verification_timeout' || workerStatus.reason === 'verification_error')) {
        throw new OrchestratorError(
          'E_OFFICIAL_ACP_UNVERIFIED',
          workerStatus.reason === 'verification_timeout'
            ? `官方 AGY 可执行文件签名校验超时，暂未启动子任务；请稍后重试。${workerStatus.detail ? ` (${workerStatus.detail})` : ''}`
            : `官方 AGY 可执行文件签名校验失败，暂未启动子任务；请稍后重试。${workerStatus.detail ? ` (${workerStatus.detail})` : ''}`,
        );
      }
      dispatchProvenance = workerStatus.allowed
        ? mintAgyDispatchProvenance('hm_official_acp_worker', 'system', 'orchestrator.delegate', adapter.id)
        : mintAgyDispatchProvenance('hm_orchestrator_delegation', 'system', 'orchestrator.delegate');
    } else {
      dispatchProvenance = mintAgyDispatchProvenance('hm_orchestrator_delegation', 'system', 'orchestrator.delegate');
    }
    const provenanceDecision = evaluateAgyConsumerProvenance(
      {
        instanceId: adapter.id,
        driverId: targetDriverId,
        profile: agyProfile,
      },
      dispatchProvenance,
    );
    if (!provenanceDecision.allowed) {
      throw new OrchestratorError(
        'E_CONSUMER_PROVENANCE_BLOCKED',
        provenanceDecision.reason ?? 'Consumer AGY instance cannot be used as an automated orchestrator worker',
      );
    }

    // Guardrail 2: No Privilege Escalation Ceiling
    const normalizedRequested = normalizeApprovalPolicy(req.requestedApprovalPolicy);
    const strictReadOnly = req.isolation === 'read_only';
    if (strictReadOnly && adapter.supportsStrictReadOnly !== true) {
      throw new OrchestratorError(
        'E_READ_ONLY_UNSUPPORTED',
        `Harness ${adapter.id} does not enforce a read-only sandbox. Choose a supported driver for read-only delegation.`,
      );
    }
    const effectiveApprovalPolicy = strictReadOnly
      ? 'plan'
      : capApprovalPolicy(parent.permissionMode, req.requestedApprovalPolicy);

    const workspace = (await hooks.getWorkspace?.(parent.workspaceId)) ?? this.store.getWorkspace(parent.workspaceId);
    if (!workspace) {
      throw new OrchestratorError('E_WORKSPACE_NOT_FOUND', `Workspace not found: ${parent.workspaceId}`);
    }

    const git = hooks.getGitService();
    if (!git) {
      throw new OrchestratorError('E_SERVICE_UNAVAILABLE', 'Git service is unavailable');
    }

    const subagentId = `sub_${crypto.randomBytes(5).toString('hex')}`;
    const cohortId = req.cohortId?.trim() || `cohort_${crypto.randomBytes(4).toString('hex')}`;
    const timeoutMs = req.timeoutMs ?? this.defaultTimeoutMs;
    const failFast = Boolean(req.failFast);

    let childCwd = parent.cwd;
    let worktreePath: string | null = null;
    let branchName: string | null = null;
    let baseBranch: string | null = null;

    if (req.isolation === 'shared_write' && (this.worktreePolicy === 'always' || req.baseBranch)) {
      throw new OrchestratorError('E_INVALID_REQUEST', 'Shared write cannot select a base branch or override mandatory worktree isolation.');
    }
    const wantsWorktree =
      this.worktreePolicy === 'always' ||
      req.isolation === 'worktree_write';
    const enrollmentKey = this.cohortKey(parentSessionId, cohortId);
    const mode = parentContinuation ?? 'auto';
    const pending = this.cohortEnrollment.get(enrollmentKey);
    if ((pending && pending.mode !== mode) || this.store.listSubagentRuns({ parentSessionId, cohortId, limit: 1 })
      .some(run => (run.parentContinuation ?? 'auto') !== mode)) {
      throw new OrchestratorError('E_COHORT_POLICY_MISMATCH', '并行批次的主会话继续方式不一致。未启动任务。');
    }
    const releaseStart = this.reserveStart(parentSessionId);
    const enrollment = pending ?? { mode, count: 0 };
    enrollment.count++;
    this.cohortEnrollment.set(enrollmentKey, enrollment);

    let record: SubagentRunRecord;
    let childSession: Session;
    let now: number;
    try {
      if (req.isolation === 'shared_write') this.reserveSharedWrite(parent.workspaceId, subagentId);
      if (wantsWorktree) {
        const repoInfo = await git.inspect(workspace.rootPath);
        if (repoInfo.isGitRepo) {
          baseBranch = req.baseBranch?.trim() || repoInfo.branch || 'main';
          const targetBranch = `hm/sub/${subagentId}`;
          const wt = await git.createWorktree(workspace.rootPath, targetBranch, { baseBranch });
          childCwd = wt.worktreePath;
          worktreePath = wt.worktreePath;
          branchName = wt.branch;
        } else if (req.isolation === 'worktree_write') {
          throw new OrchestratorError('E_GIT_REPO_REQUIRED', 'Write delegation requires a Git repository');
        }
      }

      this.assertEnabled();
      childSession = await hooks.createChildSession({
        parentSession: parent,
        targetInstanceId: adapter.id,
        roleTitle: req.roleTitle,
        cwd: childCwd,
        worktreeBranch: branchName,
        permissionMode: effectiveApprovalPolicy,
        strictReadOnly,
        driverProviderInstanceId: adapter.providerInstanceId,
        model: req.model ?? null,
        reasoningEffort: req.reasoningEffort,
      });
      now = Date.now();
      record = this.store.createSubagentRun({
        subagentId,
        cohortId,
        parentSessionId: parent.id,
        childSessionId: childSession.id,
        targetInstanceId: adapter.id,
        targetDriverId: adapter.kind,
        roleTitle: req.roleTitle,
        prompt: req.prompt,
        isolation: req.isolation,
        worktreePath,
        branchName,
        baseBranch,
        effectiveApprovalPolicy,
        requestedApprovalPolicy: normalizedRequested,
        depth: nextDepth,
        timeoutMs,
        failFast,
        ...(parentContinuation ? { parentContinuation } : {}),
        status: 'running',
        diffStat: null,
        summary: null,
        error: null,
        mergedAt: null,
        mergedIntoBranch: null,
        worktreeCleaned: false,
        createdAt: now,
        finishedAt: null,
      });
    } catch (error) {
      this.releaseSharedWrite(subagentId);
      if (worktreePath && branchName) {
        try {
          // Only compensate for this operation's newly created worktree. Never
          // force-remove an unexpected change or a concurrently modified branch.
          await git.removeWorktree(workspace.rootPath, worktreePath, { force: false });
          const deleted = await git.deleteLocalBranch(workspace.rootPath, branchName);
          if (!deleted) throw new Error('new branch could not be removed safely');
        } catch (cleanupError) {
          const message = error instanceof Error ? error.message : String(error);
          const cleanup = cleanupError instanceof Error ? cleanupError.message : String(cleanupError);
          throw new OrchestratorError(
            'E_WORKTREE_CLEANUP_FAILED',
            `${message}; preserved worktree/branch for review (${worktreePath}, ${branchName}): ${cleanup}`,
          );
        }
      }
      throw error;
    } finally {
      if (--enrollment.count === 0) this.cohortEnrollment.delete(enrollmentKey);
      releaseStart();
    }

    // Reset cohort delivery tracking if a new subagent joins an existing cohort
    this.deliveredCohorts.delete(this.cohortKey(parentSessionId, cohortId));
    this.acknowledgedWakeups.delete(this.cohortKey(parentSessionId, cohortId));

    hooks.emitCanonical(parent.id, 'subagent.spawned', {
      subagent: record,
      cohortId,
      subagentId,
      childSessionId: childSession.id,
      targetInstanceId: adapter.id,
      roleTitle: req.roleTitle,
      isolation: req.isolation,
      branchName,
      effectiveApprovalPolicy,
    });

    hooks.publishAttention({
      kind: 'session_updated',
      sessionId: parent.id,
      sessionTitle: parent.title,
      harnessId: adapter.id,
      summary: `已派生并行子任务：${req.roleTitle} (${adapter.id})`,
      timestamp: now,
    });

    this.syncTaskLedgerStep(parent.id, record);
    this.armSubagentTimer(subagentId, timeoutMs);

    // Build clean, isolated subtask prompt (Scenario D: zero full parent history bloat, focused SubtaskSpec)
    const isolationHeader =
      req.isolation === 'worktree_write'
        ? `[Orchestrator Subtask · Isolated Git Worktree]\nRole: ${req.roleTitle}\nBranch: ${branchName} (base: ${baseBranch})\nWorking Directory: ${childCwd}\nRules: Perform your assigned implementation strictly inside this isolated worktree. Provide a concise final summary when done.\n\n`
        : req.isolation === 'shared_write'
          ? `[Orchestrator Subtask · Shared Workspace Write]\nRole: ${req.roleTitle}\nWorking Directory: ${childCwd}\nRules: Edit only assigned files in the coordinator’s current checkout. There is no separate worktree or merge-back. Preserve existing and concurrent unrelated changes; stop and report conflicting edits instead of overwriting or reverting them.\n\n`
          : `[Orchestrator Subtask · Read-Only Research/Review]\nRole: ${req.roleTitle}\nIsolation: read_only (DO NOT modify repository files)\nWorking Directory: ${childCwd}\nRules: Perform read-only inspection/review only and report structured findings.\n\n`;

    const composedPrompt = `${isolationHeader}${req.prompt}`;

    try {
      await hooks.sendTurn(childSession.id, composedPrompt, {
        dispatchProvenance,
        omitHandoff: true,
        literalText: true,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      await this.handleChildTerminal(childSession.id, 'failed', msg);
    }

    return this.store.getSubagentRun(subagentId) ?? record;
  }

  private reserveStart(parentSessionId: string): () => void {
    const active = this.store.listSubagentRuns({ parentSessionId, statuses: ACTIVE_SUBAGENT_STATUSES }).length;
    const reserved = this.reservedStarts.get(parentSessionId) ?? 0;
    if (active + reserved >= this.maxConcurrent) {
      throw new OrchestratorError(
        'E_MAX_CONCURRENT_EXCEEDED',
        `Maximum concurrent subagents reached (${active + reserved}/${this.maxConcurrent}) for parent session ${parentSessionId}.`,
      );
    }
    this.reservedStarts.set(parentSessionId, reserved + 1);
    return () => {
      const remaining = (this.reservedStarts.get(parentSessionId) ?? 1) - 1;
      if (remaining > 0) this.reservedStarts.set(parentSessionId, remaining);
      else this.reservedStarts.delete(parentSessionId);
    };
  }

  // ── Inspection, Follow-up & Stop Controls ────────────────────────────

  private listPendingApprovalsForSession(sessionId: string): ApprovalRequest[] {
    if (this.hooks?.listPendingApprovals) {
      return this.hooks.listPendingApprovals(sessionId);
    }
    return this.store.listPendingApprovals?.(sessionId) ?? [];
  }

  getBoard(parentSessionId: string): OrchestratorBoardResponse {
    const enabled = this.hooks?.isOrchestratorEnabled() ?? false;
    const runs = this.store.listSubagentRuns({ parentSessionId }).map((run) => ({
      ...run,
      pendingApprovalCount: this.listPendingApprovalsForSession(run.childSessionId).length,
    }));
    const activeCount = runs.filter((r) => ACTIVE_SUBAGENT_STATUSES.includes(r.status)).length;
    const currentDepth = this.computeSessionDepth(parentSessionId);

    const byCohort = new Map<string, SubagentRunRecord[]>();
    for (const run of runs) {
      const bucket = byCohort.get(run.cohortId) ?? [];
      bucket.push(run);
      byCohort.set(run.cohortId, bucket);
    }

    const queuedCohortIds = new Set(
      [...(this.pendingWakeupsByParent.get(parentSessionId) ?? []),
       ...(this.inFlightWakeups.get(parentSessionId) ?? [])].map((w) => w.cohortId),
    );

    const cohorts: SubagentCohortSummary[] = [];
    for (const [cohortId, items] of byCohort) {
      const completedCount = items.filter((i) => i.status === 'completed').length;
      const failedCount = items.filter((i) => i.status === 'failed').length;
      const stoppedCount = items.filter((i) => i.status === 'stopped').length;
      const runningCount = items.filter((i) => ACTIVE_SUBAGENT_STATUSES.includes(i.status)).length;
      const status: SubagentCohortSummary['status'] =
        runningCount > 0
          ? 'running'
          : failedCount === items.length
            ? 'failed'
            : failedCount > 0 || stoppedCount > 0
              ? 'partial'
              : 'completed';
      const createdAt = Math.min(...items.map((i) => i.createdAt));
      const finishedTimes = items.map((i) => i.finishedAt).filter((t): t is number => typeof t === 'number');
      const key = this.cohortKey(parentSessionId, cohortId);
      let wakeupSkippedReason = this.wakeupSkippedReasons.get(key) ?? null;
      if (!wakeupSkippedReason && runningCount === 0) {
        const blockItemId = items.some((r) => r.parentContinuation === 'manual')
          ? `orchestrator:cohort:${parentSessionId}:${cohortId}`
          : `orchestrator:cohort:${cohortId}`;
        const persisted = this.store.getTurnItem(blockItemId);
        const persistedReason = persisted?.payload?.wakeupSkippedReason;
        if (typeof persistedReason === 'string' && persistedReason) {
          wakeupSkippedReason = persistedReason;
        }
      }
      cohorts.push({
        cohortId,
        parentSessionId,
        status,
        total: items.length,
        completedCount,
        failedCount,
        stoppedCount,
        runningCount,
        wakeupDelivered: this.acknowledgedWakeups.has(key) && !queuedCohortIds.has(cohortId),
        wakeupQueued: queuedCohortIds.has(cohortId),
        ...(wakeupSkippedReason ? { wakeupSkippedReason } : {}),
        subagents: items,
        createdAt,
        completedAt: runningCount === 0 && finishedTimes.length > 0 ? Math.max(...finishedTimes) : null,
      });
    }
    cohorts.sort((a, b) => b.createdAt - a.createdAt);

    return {
      parentSessionId,
      enabled,
      activeCount,
      maxConcurrent: this.maxConcurrent,
      maxDepth: this.maxDepth,
      currentDepth,
      subagents: runs,
      cohorts,
    };
  }

  listSubagents(parentSessionId: string, opts?: { cohortId?: string; status?: SubagentStatus }): SubagentRunRecord[] {
    return this.store
      .listSubagentRuns({
        parentSessionId,
        cohortId: opts?.cohortId,
        statuses: opts?.status ? [opts.status] : undefined,
      })
      .map((run) => ({
        ...run,
        pendingApprovalCount: this.listPendingApprovalsForSession(run.childSessionId).length,
      }));
  }

  getSubagentResult(subagentId: string): {
    subagent: SubagentRunRecord;
    pendingApprovals: ApprovalRequest[];
    recentOutput: string;
  } {
    const run = this.store.getSubagentRun(subagentId);
    if (!run) {
      throw new OrchestratorError('E_SUBAGENT_NOT_FOUND', `Subagent not found: ${subagentId}`);
    }
    const pendingApprovals = this.listPendingApprovalsForSession(run.childSessionId);
    const recentOutput = run.summary || this.extractLatestAssistantSummarySync(run.childSessionId) || '';
    return {
      subagent: {
        ...run,
        pendingApprovalCount: pendingApprovals.length,
      },
      pendingApprovals,
      recentOutput,
    };
  }

  private async resolveSessionAsync(sessionId: string): Promise<Session | null> {
    if (this.hooks?.getSession) {
      const s = await this.hooks.getSession(sessionId).catch(() => null);
      if (s) return s;
    }
    return this.store.getSession(sessionId);
  }

  private async resolveWorkspaceAsync(
    workspaceId: string,
  ): Promise<{ id: string; rootPath: string; name: string } | null> {
    if (this.hooks?.getWorkspace) {
      const ws = await this.hooks.getWorkspace(workspaceId).catch(() => null);
      if (ws) return ws;
    }
    return this.store.getWorkspace(workspaceId);
  }

  private reserveSharedWrite(workspaceId: string, subagentId: string): void {
    if (this.sharedWriteOwners.has(workspaceId)) {
      throw new OrchestratorError('E_SUBAGENT_BUSY', 'Another worker is writing in this workspace. Queue the task or use a separate worktree.');
    }
    this.sharedWriteOwners.set(workspaceId, subagentId);
  }
  private releaseSharedWrite(subagentId: string): void {
    for (const [workspaceId, owner] of this.sharedWriteOwners) {
      if (owner === subagentId) this.sharedWriteOwners.delete(workspaceId);
    }
  }

  async sendToSubagent(subagentId: string, text: string): Promise<{ subagent: SubagentRunRecord; turnId: string }> {
    this.assertEnabled();
    const hooks = this.requireHooks();
    const run = this.store.getSubagentRun(subagentId);
    if (!run) {
      throw new OrchestratorError('E_SUBAGENT_NOT_FOUND', `Subagent not found: ${subagentId}`);
    }
    const child = await this.resolveSessionAsync(run.childSessionId);
    if (!child || child.status === 'archived') {
      throw new OrchestratorError('E_SESSION_NOT_FOUND', `Child session is missing or archived: ${run.childSessionId}`);
    }
    if (child.status === 'running' || child.status === 'awaiting_approval') {
      throw new OrchestratorError('E_SUBAGENT_BUSY', `Subagent ${subagentId} is currently busy (${child.status})`);
    }

    // The session read awaited above, so check the run again before taking a
    // concurrency slot. Two follow-ups must not both restart the same child.
    const latest = this.store.getSubagentRun(subagentId);
    if (!latest || ACTIVE_SUBAGENT_STATUSES.includes(latest.status)) {
      throw new OrchestratorError('E_SUBAGENT_BUSY', `Subagent ${subagentId} is currently busy`);
    }
    const releaseStart = this.reserveStart(run.parentSessionId);
    let updatedRunning: SubagentRunRecord;
    try {
      if (run.isolation === 'shared_write') {
        if (this.worktreePolicy === 'always') throw new OrchestratorError('E_INVALID_REQUEST', 'Mandatory worktree isolation is enabled.');
        this.reserveSharedWrite(child.workspaceId, subagentId);
      }
      const updated = this.store.updateSubagentRun(subagentId, {
        status: 'running',
        error: null,
        finishedAt: null,
      });
      if (!updated) throw new OrchestratorError('E_SUBAGENT_NOT_FOUND', `Subagent not found: ${subagentId}`);
      updatedRunning = updated;
    } catch (err) {
      this.releaseSharedWrite(subagentId);
      throw err;
    } finally {
      releaseStart();
    }
    const cohortKey = this.cohortKey(run.parentSessionId, run.cohortId);
    this.deliveredCohorts.delete(cohortKey);
    this.acknowledgedWakeups.delete(cohortKey);
    this.wakeupSkippedReasons.delete(cohortKey);
    this.wakeupSkippedAtMap.delete(cohortKey);
    this.armSubagentTimer(subagentId, run.timeoutMs);
    hooks.emitCanonical(run.parentSessionId, 'subagent.updated', { subagent: updatedRunning });

    try {
      const child = await this.resolveSessionAsync(run.childSessionId);
      const parent = await this.resolveSessionAsync(run.parentSessionId);
      const adapter = child && parent
        ? hooks.resolveTargetAdapter?.(child.harnessId, parent) ?? this.registry.get(child.harnessId)
        : null;
      let dispatchProvenance: AgyDispatchProvenance | undefined;
      if (adapter instanceof AgyAdapter) {
        const workerStatus = await adapter.getOfficialAcpWorkerStatus();
        if (!workerStatus.allowed && (workerStatus.reason === 'verification_timeout' || workerStatus.reason === 'verification_error')) {
          throw new OrchestratorError(
            'E_OFFICIAL_ACP_UNVERIFIED',
            workerStatus.reason === 'verification_timeout'
              ? `官方 AGY 可执行文件签名校验超时，暂未发送追问；请稍后重试。${workerStatus.detail ? ` (${workerStatus.detail})` : ''}`
              : `官方 AGY 可执行文件签名校验失败，暂未发送追问；请稍后重试。${workerStatus.detail ? ` (${workerStatus.detail})` : ''}`,
          );
        }
        dispatchProvenance = workerStatus.allowed
          ? mintAgyDispatchProvenance('hm_official_acp_worker', 'system', 'orchestrator.followup', adapter.id)
          : undefined;
      }
      const { turnId } = await hooks.sendTurn(run.childSessionId, text, {
        dispatchProvenance,
        omitHandoff: true,
        literalText: true,
      });
      return {
        subagent: this.store.getSubagentRun(subagentId) ?? updatedRunning,
        turnId,
      };
    } catch (error) {
      await this.handleChildTerminal(run.childSessionId, 'failed', error instanceof Error ? error.message : String(error));
      throw error;
    }
  }

  async stopSubagent(
    subagentId: string,
    reason = 'Stopped by coordinator or user',
    opts?: { suppressWakeup?: boolean },
  ): Promise<SubagentRunRecord> {
    const hooks = this.requireHooks();
    const run = this.store.getSubagentRun(subagentId);
    if (!run) {
      throw new OrchestratorError('E_SUBAGENT_NOT_FOUND', `Subagent not found: ${subagentId}`);
    }
    this.clearSubagentTimer(subagentId);
    if (TERMINAL_SUBAGENT_STATUSES.has(run.status)) {
      return run;
    }

    // Mark settling before interrupt so handleChildTerminal doesn't double-process
    this.settlingChildren.add(run.childSessionId);
    try {
      if (run.isolation === 'shared_write') {
        try { await hooks.interruptSession(run.childSessionId); }
        catch {
          const current = this.store.getSubagentRun(run.subagentId);
          if (current && TERMINAL_SUBAGENT_STATUSES.has(current.status)) {
            this.releaseSharedWrite(run.subagentId);
            return current;
          }
          throw new OrchestratorError('E_SUBAGENT_BUSY', 'Could not confirm that the shared writer stopped. The workspace lock remains until a terminal event; retry Stop or inspect the child session.');
        }
      } else await hooks.interruptSession(run.childSessionId).catch(() => {});
      const diffStat = await this.snapshotWorktreeAndDiffStat(run, `chore(subagent): snapshot before stop (${run.roleTitle})`);
      const summary = (await this.extractLatestAssistantSummary(run.childSessionId)) ?? run.summary ?? null;
      const updated =
        this.store.updateSubagentRun(subagentId, {
          status: 'stopped',
          error: reason,
          summary,
          diffStat,
          finishedAt: Date.now(),
        }) ?? run;
      this.releaseSharedWrite(subagentId);

      hooks.emitCanonical(run.parentSessionId, 'subagent.updated', {
        subagent: updated,
        reason,
      });
      this.syncTaskLedgerStep(run.parentSessionId, updated);

      if (!opts?.suppressWakeup) {
        await this.evaluateCohortCompletion(updated.parentSessionId, updated.cohortId);
      }
      return updated;
    } finally {
      this.settlingChildren.delete(run.childSessionId);
    }
  }

  // ── Dry-Run Merge Pre-Check, Human-Confirmed Merge-Back & Cleanup ────

  async dryRunMergeSubagent(
    subagentId: string,
    baseBranchOverride?: string,
  ): Promise<{
    subagent: SubagentRunRecord;
    dryRun: GitDryRunMergeResult;
    diffStat: SubagentDiffStat;
  }> {
    const hooks = this.requireHooks();
    const git = hooks.getGitService();
    if (!git) {
      throw new OrchestratorError('E_SERVICE_UNAVAILABLE', 'Git service is unavailable');
    }
    const run = this.store.getSubagentRun(subagentId);
    if (!run) {
      throw new OrchestratorError('E_SUBAGENT_NOT_FOUND', `Subagent not found: ${subagentId}`);
    }
    if (run.isolation !== 'worktree_write' || !run.branchName) {
      throw new OrchestratorError(
        'E_NOT_WORKTREE_SUBAGENT',
        `Subagent ${subagentId} has no isolated worktree branch to merge; shared edits are already in the workspace`,
      );
    }
    const parent = await this.resolveSessionAsync(run.parentSessionId);
    const workspace = parent ? await this.resolveWorkspaceAsync(parent.workspaceId) : null;
    if (!workspace) {
      throw new OrchestratorError('E_WORKSPACE_NOT_FOUND', 'Parent workspace not found');
    }

    const repoInfo = await git.inspect(workspace.rootPath);
    if (!repoInfo.isGitRepo) {
      throw new OrchestratorError('E_GIT_REPO_REQUIRED', 'Workspace is not a Git repository');
    }
    const baseBranch = baseBranchOverride?.trim() || run.baseBranch || repoInfo.branch || 'main';

    // Ensure uncommitted worktree edits are captured on the isolated child branch before dry-run
    const diffStat =
      (await this.snapshotWorktreeAndDiffStat(run, `chore(subagent): ${run.roleTitle}`)) ??
      { filesChanged: 0, insertions: 0, deletions: 0, changedFiles: [] };

    const dryRun = await git.dryRunMerge(workspace.rootPath, baseBranch, run.branchName);
    const updated = this.store.updateSubagentRun(subagentId, { diffStat }) ?? run;
    return { subagent: updated, dryRun, diffStat };
  }

  async mergeBackSubagent(
    subagentId: string,
    req: MergeSubagentRequest,
  ): Promise<{
    subagentId: string;
    branchName: string;
    baseBranch: string;
    merged: boolean;
    commitSha: string | null;
    worktreeCleaned: boolean;
    branchDeleted: boolean;
    dryRun: GitDryRunMergeResult;
    message: string;
  }> {
    // Hard Safety Rule: NEVER auto-merge without explicit human confirmation
    if (!req.confirmMerge) {
      throw new OrchestratorError(
        'E_CONFIRMATION_REQUIRED',
        'Merge-back requires explicit human confirmation (confirmMerge: true). Auto-merge is strictly prohibited.',
      );
    }

    const hooks = this.requireHooks();
    const git = hooks.getGitService();
    if (!git) {
      throw new OrchestratorError('E_SERVICE_UNAVAILABLE', 'Git service is unavailable');
    }
    const run = this.store.getSubagentRun(subagentId);
    if (!run) {
      throw new OrchestratorError('E_SUBAGENT_NOT_FOUND', `Subagent not found: ${subagentId}`);
    }
    if (ACTIVE_SUBAGENT_STATUSES.includes(run.status)) {
      throw new OrchestratorError(
        'E_SUBAGENT_ACTIVE',
        `Cannot merge active subagent ${subagentId} (status: ${run.status}). Stop or wait for completion first.`,
      );
    }
    if (run.isolation !== 'worktree_write' || !run.branchName) {
      throw new OrchestratorError(
        'E_NOT_WORKTREE_SUBAGENT',
        `Subagent ${subagentId} does not have an isolated worktree branch`,
      );
    }

    const parent = await this.resolveSessionAsync(run.parentSessionId);
    const workspace = parent ? await this.resolveWorkspaceAsync(parent.workspaceId) : null;
    if (!workspace) {
      throw new OrchestratorError('E_WORKSPACE_NOT_FOUND', 'Parent workspace not found');
    }

    const repoInfo = await git.inspect(workspace.rootPath);
    if (!repoInfo.isGitRepo) {
      throw new OrchestratorError('E_GIT_REPO_REQUIRED', 'Workspace is not a Git repository');
    }
    const baseBranch = req.baseBranch?.trim() || run.baseBranch || repoInfo.branch || 'main';

    // 1. Commit any pending edits inside the isolated child worktree
    await this.snapshotWorktreeAndDiffStat(run, `chore(subagent): ${run.roleTitle}`);

    // 2. Mandatory zero-side-effect dry-run merge conflict pre-check
    const dryRun = await git.dryRunMerge(workspace.rootPath, baseBranch, run.branchName);
    if (dryRun.hasConflicts) {
      throw new OrchestratorError(
        'E_MERGE_CONFLICT',
        `合并预检发现 ${dryRun.conflictFiles.length} 个冲突文件，已阻止合并以防污染主工作区: ${dryRun.conflictFiles.join(', ')}`,
        dryRun.conflictFiles,
      );
    }

    // 3. Execute explicit merge into baseBranch
    const mergeRes = await git.mergeBranchExplicit(workspace.rootPath, baseBranch, run.branchName, {
      commitMessage: req.commitMessage ?? `Merge subagent '${run.roleTitle}' (${run.branchName}) into ${baseBranch}`,
    });

    // 4. Optional safe Worktree & branch cleanup after confirmed merge
    let worktreeCleaned = Boolean(run.worktreeCleaned);
    let branchDeleted = false;
    if (req.cleanupWorktree && run.worktreePath && !worktreeCleaned) {
      await hooks.disposeSessionHandles(run.childSessionId).catch(() => {});
      await git.removeWorktree(workspace.rootPath, run.worktreePath, { force: true });
      worktreeCleaned = true;
      if (req.deleteBranch) {
        branchDeleted = await git.deleteLocalBranch(workspace.rootPath, run.branchName);
      }
    }

    const now = Date.now();
    const updated =
      this.store.updateSubagentRun(subagentId, {
        mergedAt: now,
        mergedIntoBranch: baseBranch,
        worktreeCleaned,
      }) ?? run;

    hooks.emitCanonical(run.parentSessionId, 'subagent.merged', {
      subagent: updated,
      subagentId,
      branchName: run.branchName,
      baseBranch,
      commitSha: mergeRes.commitSha,
      worktreeCleaned,
      branchDeleted,
    });

    // Refresh cohort chat block so UI immediately reflects merged state
    this.upsertCohortBlock(run.parentSessionId, run.cohortId);

    return {
      subagentId,
      branchName: run.branchName,
      baseBranch,
      merged: true,
      commitSha: mergeRes.commitSha,
      worktreeCleaned,
      branchDeleted,
      dryRun,
      message: worktreeCleaned
        ? `已成功合回 ${run.branchName} → ${baseBranch} 并安全清理隔离 Worktree`
        : `已成功合回 ${run.branchName} → ${baseBranch}（Worktree 分支已保留）`,
    };
  }

  async cleanupSubagentWorktree(
    subagentId: string,
    opts?: { force?: boolean; deleteBranch?: boolean },
  ): Promise<{ subagent: SubagentRunRecord; worktreeCleaned: boolean; branchDeleted: boolean }> {
    const hooks = this.requireHooks();
    const git = hooks.getGitService();
    if (!git) {
      throw new OrchestratorError('E_SERVICE_UNAVAILABLE', 'Git service is unavailable');
    }
    const run = this.store.getSubagentRun(subagentId);
    if (!run) {
      throw new OrchestratorError('E_SUBAGENT_NOT_FOUND', `Subagent not found: ${subagentId}`);
    }
    if (ACTIVE_SUBAGENT_STATUSES.includes(run.status)) {
      throw new OrchestratorError('E_SUBAGENT_ACTIVE', '请先停止运行中的子任务后再清理 Worktree');
    }
    if (!run.worktreePath) {
      return { subagent: run, worktreeCleaned: false, branchDeleted: false };
    }
    const parent = await this.resolveSessionAsync(run.parentSessionId);
    const workspace = parent ? await this.resolveWorkspaceAsync(parent.workspaceId) : null;
    if (!workspace) {
      throw new OrchestratorError('E_WORKSPACE_NOT_FOUND', 'Parent workspace not found');
    }

    await hooks.disposeSessionHandles(run.childSessionId).catch(() => {});
    await git.removeWorktree(workspace.rootPath, run.worktreePath, { force: opts?.force ?? true });
    let branchDeleted = false;
    if (opts?.deleteBranch && run.branchName) {
      branchDeleted = await git.deleteLocalBranch(workspace.rootPath, run.branchName);
    }
    const updated = this.store.updateSubagentRun(subagentId, { worktreeCleaned: true }) ?? run;
    hooks.emitCanonical(run.parentSessionId, 'subagent.updated', { subagent: updated });
    this.upsertCohortBlock(run.parentSessionId, run.cohortId);
    return { subagent: updated, worktreeCleaned: true, branchDeleted };
  }

  /**
   * Deletes a terminal subagent history record. Rejects active runs and
   * uncleaned/unmerged worktrees unless `force: true` is explicitly passed.
   */
  deleteSubagent(subagentId: string, opts?: { force?: boolean }): SubagentRunRecord {
    const run = this.store.getSubagentRun(subagentId);
    if (!run) {
      throw new OrchestratorError('E_SUBAGENT_NOT_FOUND', `Subagent not found: ${subagentId}`);
    }
    if (!TERMINAL_SUBAGENT_STATUSES.has(run.status)) {
      throw new OrchestratorError(
        'E_SUBAGENT_ACTIVE',
        `Subagent ${subagentId} is still active (${run.status}); stop it before deleting.`,
      );
    }
    if (run.worktreePath && !run.worktreeCleaned && !run.mergedAt && !opts?.force) {
      throw new OrchestratorError(
        'E_WORKTREE_BUSY',
        `Subagent ${subagentId} still has an unmerged worktree (${run.worktreePath}); clean it up or confirm force delete.`,
      );
    }
    this.clearSubagentTimer(subagentId);
    if (!this.store.deleteSubagentRun?.(subagentId)) {
      throw new OrchestratorError('E_SUBAGENT_NOT_FOUND', `Subagent record could not be deleted: ${subagentId}`);
    }
    return run;
  }

  /**
   * Cleans up orphaned terminal subagent records when a child or parent session is deleted.
   * Preserves records that still reference an unmerged, uncleaned worktree on disk so work is never hidden.
   */
  onSessionDeleted(sessionId: string): number {
    this.pendingWakeupsByParent.delete(sessionId);
    this.inFlightWakeups.delete(sessionId);
    const deleteFn = this.store.deleteSubagentRun;
    if (!deleteFn) return 0;
    const allRuns = this.store.listSubagentRuns({ limit: 1000 });
    let deleted = 0;
    for (const run of allRuns) {
      if (run.childSessionId !== sessionId && run.parentSessionId !== sessionId) continue;
      if (!TERMINAL_SUBAGENT_STATUSES.has(run.status)) continue;
      if (run.worktreePath && !run.worktreeCleaned && !run.mergedAt) continue;
      this.clearSubagentTimer(run.subagentId);
      if (deleteFn(run.subagentId)) deleted += 1;
    }
    return deleted;
  }

  // ── Lifecycle & Event Wiring ─────────────────────────────────────────

  async handleChildTurnCompleted(childSessionId: string): Promise<void> {
    await this.handleChildTerminal(childSessionId, 'completed');
  }

  async handleChildTurnFailed(childSessionId: string, message?: string | null): Promise<void> {
    await this.handleChildTerminal(childSessionId, 'failed', message ?? 'Subagent turn failed');
  }

  async handleChildTurnCancelled(childSessionId: string): Promise<void> {
    await this.handleChildTerminal(childSessionId, 'stopped', 'Subagent turn cancelled');
  }

  handleChildApprovalRequested(childSessionId: string, approvalId: string, toolName: string): void {
    const run = this.store.getSubagentRunByChildSession(childSessionId);
    if (!run || TERMINAL_SUBAGENT_STATUSES.has(run.status)) return;
    const updated = this.store.updateSubagentRun(run.subagentId, { status: 'awaiting_approval' });
    if (updated && this.hooks) {
      this.hooks.emitCanonical(run.parentSessionId, 'subagent.updated', {
        subagent: {
          ...updated,
          pendingApprovalCount: this.listPendingApprovalsForSession(childSessionId).length,
        },
        approvalId,
        toolName,
      });
    }
  }

  handleChildApprovalResolved(childSessionId: string): void {
    const run = this.store.getSubagentRunByChildSession(childSessionId);
    if (!run || run.status !== 'awaiting_approval') return;
    const pending = this.listPendingApprovalsForSession(childSessionId);
    if (pending.length > 0) return;
    const updated = this.store.updateSubagentRun(run.subagentId, { status: 'running' });
    if (updated && this.hooks) {
      this.hooks.emitCanonical(run.parentSessionId, 'subagent.updated', {
        subagent: { ...updated, pendingApprovalCount: 0 },
      });
    }
  }

  /**
   * Cascade-stops all active child subagents when the parent session is closed or interrupted,
   * while 100% preserving all unmerged Worktree branches on disk.
   */
  async cascadeStopChildren(parentSessionId: string, reason = 'Parent session closed or interrupted'): Promise<number> {
    this.pendingWakeupsByParent.delete(parentSessionId);
    const active = this.store.listSubagentRuns({
      parentSessionId,
      statuses: ACTIVE_SUBAGENT_STATUSES,
    });
    for (const run of active) {
      await this.stopSubagent(run.subagentId, reason, { suppressWakeup: true }).catch(() => {});
    }
    return active.length;
  }

  /**
   * Called when a parent session transitions back to `idle` after a turn completes/fails/cancels.
   * Drains all queued cohort wakeups for this parent into ONE SINGLE aggregated wakeup.
   */
  onParentSessionIdle(parentSessionId: string): void {
    const queue = this.pendingWakeupsByParent.get(parentSessionId);
    if (!queue || queue.length === 0) return;
    queueMicrotask(() => { void this.drainPendingWakeups(parentSessionId).catch(() => {}); });
  }

  /**
   * Converges any orphaned active subagent records to `stopped` on startup or plugin activation.
   * Strictly preserves all unmerged Worktree directories & Git branches.
   */
  recoverOrphanedRuns(): number {
    const settled = this.store.settleActiveSubagentRuns(
      'Daemon restarted or orchestrator re-enabled; subagent stopped and worktree preserved',
    );
    return settled.length;
  }

  /**
   * Called when `hm.plugin.multi-harness-orchestrator` is disabled or unloaded:
   * - Interrupts all active subagents across all parents
   * - Clears timeout timers & pending wakeup queues
   * - NEVER deletes any unmerged Worktree or branch!
   */
  async onPluginDisabled(): Promise<void> {
    for (const timer of this.subagentTimers.values()) {
      clearTimeout(timer);
    }
    this.subagentTimers.clear();
    this.pendingWakeupsByParent.clear();
    this.inFlightWakeups.clear();
    this.acknowledgedWakeups.clear();

    const reason = 'Orchestrator plugin disabled; worktree preserved for manual review';
    const active = this.store.listSubagentRuns({ statuses: ACTIVE_SUBAGENT_STATUSES });
    // Do not pre-settle a shared writer: it may still be mutating the checkout.
    // Confirm cancellation through the normal host stop path before releasing its lock.
    for (const run of active.filter((item) => item.isolation === 'shared_write')) {
      await this.stopSubagent(run.subagentId, reason, { suppressWakeup: true }).catch(() => {});
    }
    const isolatedOrReadOnly = active.filter((item) => item.isolation !== 'shared_write');
    const now = Date.now();
    for (const run of isolatedOrReadOnly) {
      this.settlingChildren.add(run.childSessionId);
      const updated = this.store.updateSubagentRun(run.subagentId, {
        status: 'stopped',
        error: reason,
        finishedAt: now,
      }) ?? { ...run, status: 'stopped' as const, error: reason, finishedAt: now };
      this.hooks?.emitCanonical(run.parentSessionId, 'subagent.updated', {
        subagent: updated,
        reason,
      });
      this.syncTaskLedgerStep(run.parentSessionId, updated);
    }

    for (const run of isolatedOrReadOnly) {
      if (this.hooks) {
        await this.hooks.interruptSession(run.childSessionId).catch(() => {});
        const diffStat = await this.snapshotWorktreeAndDiffStat(run, `chore(subagent): snapshot before disable (${run.roleTitle})`).catch(() => null);
        if (diffStat) {
          this.store.updateSubagentRun(run.subagentId, { diffStat });
        }
      }
      this.settlingChildren.delete(run.childSessionId);
    }
  }

  // ── Internal Settlement & Cohort Wakeup Machinery ────────────────────

  private async handleChildTerminal(
    childSessionId: string,
    terminalStatus: 'completed' | 'failed' | 'stopped',
    errorMessage?: string | null,
  ): Promise<void> {
    if (this.settlingChildren.has(childSessionId)) return;
    const run = this.store.getSubagentRunByChildSession(childSessionId);
    if (!run || TERMINAL_SUBAGENT_STATUSES.has(run.status)) return;

    this.settlingChildren.add(childSessionId);
    this.clearSubagentTimer(run.subagentId);
    try {
      const diffStat = await this.snapshotWorktreeAndDiffStat(
        run,
        `chore(subagent): ${run.roleTitle} (${terminalStatus})`,
      );
      const summary = (await this.extractLatestAssistantSummary(childSessionId)) ?? run.summary ?? null;
      const updated =
        this.store.updateSubagentRun(run.subagentId, {
          status: terminalStatus,
          summary,
          error: terminalStatus === 'completed' ? null : (errorMessage ?? run.error ?? null),
          diffStat,
          finishedAt: Date.now(),
        }) ?? run;

      this.releaseSharedWrite(run.subagentId);
      this.hooks?.emitCanonical(run.parentSessionId, 'subagent.updated', {
        subagent: updated,
      });
      this.syncTaskLedgerStep(run.parentSessionId, updated);

      // Fail-fast policy: if this subagent failed with failFast=true, stop active siblings in the same cohort
      if (terminalStatus === 'failed' && updated.failFast) {
        const siblings = this.store.listSubagentRuns({
          parentSessionId: updated.parentSessionId,
          cohortId: updated.cohortId,
          statuses: ACTIVE_SUBAGENT_STATUSES,
        });
        for (const sibling of siblings) {
          if (sibling.subagentId !== updated.subagentId) {
            await this.stopSubagent(
              sibling.subagentId,
              `Stopped by fail-fast policy after sibling "${updated.roleTitle}" failed`,
              { suppressWakeup: true },
            ).catch(() => {});
          }
        }
      }

      await this.evaluateCohortCompletion(updated.parentSessionId, updated.cohortId);
    } finally {
      this.settlingChildren.delete(childSessionId);
    }
  }

  private async evaluateCohortCompletion(parentSessionId: string, cohortId: string): Promise<void> {
    const runs = this.store.listSubagentRuns({ parentSessionId, cohortId });
    if (runs.length === 0) return;

    const allTerminal = runs.every((r) => TERMINAL_SUBAGENT_STATUSES.has(r.status));
    if (!allTerminal) return;
    const key = this.cohortKey(parentSessionId, cohortId);
    if (this.deliveredCohorts.has(key)) return;

    this.deliveredCohorts.add(key);
    const parent = await this.resolveSessionAsync(parentSessionId);
    if (!parent || parent.status === 'archived') return;

    const summaryMarkdown = this.buildCohortSummaryMarkdown(cohortId, runs);
    const completedCount = runs.filter((r) => r.status === 'completed').length;
    const failedCount = runs.filter((r) => r.status === 'failed').length;
    const stoppedCount = runs.filter((r) => r.status === 'stopped').length;

    // 1. Write structured `ext:orchestrator.cohort` block & emit `subagent.cohort_completed`
    this.upsertCohortBlock(parentSessionId, cohortId, summaryMarkdown, parent);
    const cohortEvent = {
      cohortId,
      parentSessionId,
      total: runs.length,
      completedCount,
      failedCount,
      stoppedCount,
      subagents: runs,
      summaryMarkdown,
    };
    if (this.hooks?.commitCohort) {
      try {
        await this.hooks.commitCohort(parentSessionId, cohortEvent);
      } catch {
        this.deliveredCohorts.delete(key);
        this.hooks.publishAttention({ kind: 'cohort_finished', sessionId: parentSessionId,
          sessionTitle: parent.title, harnessId: parent.harnessId, timestamp: Date.now(),
          summary: '子任务结果未能写入会话，请在并行工作台核对批次 ' + cohortId });
        return;
      }
    } else {
      this.hooks?.emitCanonical(parentSessionId, 'subagent.cohort_completed', cohortEvent);
    }

    this.hooks?.publishAttention({
      kind: 'cohort_finished',
      sessionId: parentSessionId,
      sessionTitle: parent.title,
      harnessId: parent.harnessId,
      summary: `并行协作批次 ${cohortId} 完成（${completedCount}/${runs.length} 成功）`,
      timestamp: Date.now(),
    });

    // Manual cohorts retain the real result and summary, but must never
    // generate a hidden parent turn, including after the plugin restarts.
    if (runs.some(run => run.parentContinuation === 'manual')) return;

    const entry: PendingWakeupEntry = {
      cohortId,
      summaryMarkdown,
      subagents: runs,
      createdAt: Date.now(),
    };

    // 2. Completion Cohort Wakeup Queue:
    // If parent is currently busy (running / awaiting_approval), queue wakeup until parent is idle!
    const freshParent = await this.resolveSessionAsync(parentSessionId);
    if (!freshParent || freshParent.status === 'archived') return;

    if (freshParent.status === 'running' || freshParent.status === 'awaiting_approval') {
      const queue = this.pendingWakeupsByParent.get(parentSessionId) ?? [];
      const existingIdx = queue.findIndex((q) => q.cohortId === cohortId);
      if (existingIdx >= 0) queue[existingIdx] = entry;
      else queue.push(entry);
      this.pendingWakeupsByParent.set(parentSessionId, queue);
      return;
    }

    if (freshParent.status === 'idle') {
      const queue = this.pendingWakeupsByParent.get(parentSessionId) ?? [];
      queue.push(entry);
      this.pendingWakeupsByParent.set(parentSessionId, queue);
      await this.drainPendingWakeups(parentSessionId);
    }
  }

  private async drainPendingWakeups(parentSessionId: string): Promise<void> {
    if (this.drainingParents.has(parentSessionId)) return;
    this.drainingParents.add(parentSessionId);
    try {
      let queue = this.pendingWakeupsByParent.get(parentSessionId);
      if (!queue || queue.length === 0) return;

      const parent = await this.resolveSessionAsync(parentSessionId);
      if (!parent || parent.status !== 'idle') return;
      queue = this.pendingWakeupsByParent.get(parentSessionId);
      if (!queue || queue.length === 0) return;
      if (!this.hooks?.isOrchestratorEnabled()) {
        this.pendingWakeupsByParent.delete(parentSessionId);
        return;
      }

      // Consumer AGY provenance guard: bind sealed system wakeup proof to the exact parent AGY instance
      const parentAdapter = this.registry.get(parent.harnessId);
      const parentDriverId = parentAdapter?.driverId ?? parentAdapter?.kind ?? parent.harnessKind;
      const wakeupProvenanceProof = mintAgyDispatchProvenance(
        'hm_orchestrator_wakeup',
        'system',
        'orchestrator.drainPendingWakeups',
        parent.harnessId,
      );
      const wakeupProvenance = evaluateAgyConsumerProvenance(
        {
          instanceId: parent.harnessId,
          driverId: parentDriverId,
          profile: parentAdapter instanceof AgyAdapter ? parentAdapter.getProfile() : null,
        },
        wakeupProvenanceProof,
      );
      if (!wakeupProvenance.allowed) {
        const skipped = queue.splice(0, queue.length);
        this.pendingWakeupsByParent.delete(parentSessionId);
        const skippedAt = Date.now();
        for (const entry of skipped) {
          const key = this.cohortKey(parentSessionId, entry.cohortId);
          this.wakeupSkippedReasons.set(key, 'consumer_agy_policy');
          this.wakeupSkippedAtMap.set(key, skippedAt);
          this.upsertCohortBlock(parentSessionId, entry.cohortId, entry.summaryMarkdown, parent, {
            wakeupSkippedReason: 'consumer_agy_policy',
            wakeupSkippedAt: skippedAt,
          });
        }
        const cohortIds = skipped.map((entry) => entry.cohortId).join(', ');
        this.hooks.publishAttention({
          kind: 'session_updated',
          sessionId: parentSessionId,
          sessionTitle: parent.title,
          harnessId: parent.harnessId,
          timestamp: skippedAt,
          summary: `子任务批次（${cohortIds}）已结束；因主会话为个人 OAuth AGY，已按合规护栏跳过自动唤醒，请在主会话手动查看结果。`,
        });
        return;
      }

      // Drain ALL queued cohorts into a SINGLE aggregated wakeup turn so parent is never spammed
      const batch = queue.splice(0, queue.length);
      this.pendingWakeupsByParent.delete(parentSessionId);
      this.inFlightWakeups.set(parentSessionId, batch);

      const aggregatedPrompt =
        batch.length === 1
          ? `[Orchestrator Cohort Wakeup · ${batch[0]!.cohortId}]\nAll parallel subagents in this cohort have finished. Review the aggregated results below and decide next steps (note: worktree branches are NOT auto-merged; human confirmation is required before merge-back).\n\n${batch[0]!.summaryMarkdown}`
          : `[Orchestrator Aggregated Wakeup · ${batch.length} Cohorts]\nMultiple parallel subagent cohorts finished while you were busy. Review the combined results below:\n\n${batch.map((b) => b.summaryMarkdown).join('\n\n---\n\n')}`;

      try {
        await this.hooks.sendTurn(parentSessionId, aggregatedPrompt, {
          omitHandoff: true,
          literalText: true,
          ...(parentDriverId === 'agy' ? { dispatchProvenance: wakeupProvenanceProof } : {}),
        });
        if (this.inFlightWakeups.get(parentSessionId) !== batch) return;
        for (const entry of batch) this.acknowledgedWakeups.add(this.cohortKey(parentSessionId, entry.cohortId));
        this.wakeupDeliveriesByParent.set(parentSessionId, (this.wakeupDeliveriesByParent.get(parentSessionId) ?? 0) + 1);
      } catch {
        if (this.inFlightWakeups.get(parentSessionId) !== batch) return;
        const skippedAt = Date.now();
        for (const entry of batch) {
          const key = this.cohortKey(parentSessionId, entry.cohortId);
          this.wakeupSkippedReasons.set(key, 'dispatch_failed');
          this.wakeupSkippedAtMap.set(key, skippedAt);
          this.upsertCohortBlock(parentSessionId, entry.cohortId, entry.summaryMarkdown, parent, {
            wakeupSkippedReason: 'dispatch_failed',
            wakeupSkippedAt: skippedAt,
          });
        }
        this.hooks.publishAttention({ kind: 'session_updated', sessionId: parentSessionId,
          sessionTitle: parent.title, harnessId: parent.harnessId, timestamp: skippedAt,
          summary: 'Worker results are available, but automatic follow-up was not confirmed. Open the cohort results to continue.' });
      }
    } finally {
      const wasInFlight = this.inFlightWakeups.delete(parentSessionId);
      this.drainingParents.delete(parentSessionId);
      if (wasInFlight && this.pendingWakeupsByParent.get(parentSessionId)?.length) {
        this.onParentSessionIdle(parentSessionId);
      }
    }
  }

  private upsertCohortBlock(
    parentSessionId: string,
    cohortId: string,
    summaryMarkdown?: string,
    resolvedParent?: Session | null,
    wakeupMeta?: { wakeupSkippedReason?: string | null; wakeupSkippedAt?: number | null },
  ): void {
    const parent = resolvedParent ?? this.store.getSession(parentSessionId);
    if (!parent) return;
    const runs = this.store.listSubagentRuns({ parentSessionId, cohortId });
    if (runs.length === 0) return;

    const completedCount = runs.filter((r) => r.status === 'completed').length;
    const failedCount = runs.filter((r) => r.status === 'failed').length;
    const stoppedCount = runs.filter((r) => r.status === 'stopped').length;
    const runningCount = runs.filter((r) => ACTIVE_SUBAGENT_STATUSES.includes(r.status)).length;
    const now = Date.now();
    const itemId = runs.some(run => run.parentContinuation === 'manual')
      ? `orchestrator:cohort:${parentSessionId}:${cohortId}`
      : `orchestrator:cohort:${cohortId}`;
    const existing = this.store.getTurnItem(itemId);
    const md = summaryMarkdown ?? this.buildCohortSummaryMarkdown(cohortId, runs);
    const cohortKey = this.cohortKey(parentSessionId, cohortId);
    const existingSkippedReason =
      runningCount === 0 && typeof existing?.payload?.wakeupSkippedReason === 'string'
        ? existing.payload.wakeupSkippedReason
        : null;
    const existingSkippedAt =
      runningCount === 0 && typeof existing?.payload?.wakeupSkippedAt === 'number'
        ? existing.payload.wakeupSkippedAt
        : null;
    const effectiveWakeupSkippedReason =
      wakeupMeta?.wakeupSkippedReason ?? this.wakeupSkippedReasons.get(cohortKey) ?? existingSkippedReason;
    const effectiveWakeupSkippedAt =
      wakeupMeta?.wakeupSkippedAt ?? this.wakeupSkippedAtMap.get(cohortKey) ?? existingSkippedAt;

    this.store.upsertTurnItem({
      itemId,
      schemaVersion: 2,
      sessionId: parentSessionId,
      turnId: existing?.turnId ?? null,
      seq: existing?.seq ?? Math.max(1, parent.lastSeq),
      instanceId: parent.harnessId,
      driverId: parent.harnessKind,
      blockType: 'ext:orchestrator.cohort',
      status: runningCount > 0 ? 'running' : failedCount === runs.length ? 'failed' : 'completed',
      title: `并行协作批次 · ${completedCount}/${runs.length} 完成`,
      textBody: md,
      payload: {
        cohortId,
        parentSessionId,
        total: runs.length,
        completedCount,
        failedCount,
        stoppedCount,
        runningCount,
        ...(effectiveWakeupSkippedReason ? { wakeupSkippedReason: effectiveWakeupSkippedReason } : {}),
        ...(effectiveWakeupSkippedAt ? { wakeupSkippedAt: effectiveWakeupSkippedAt } : {}),
        subagents: runs.map((r) => ({
          subagentId: r.subagentId,
          childSessionId: r.childSessionId,
          targetInstanceId: r.targetInstanceId,
          targetDriverId: r.targetDriverId ?? null,
          roleTitle: r.roleTitle,
          isolation: r.isolation,
          branchName: r.branchName ?? null,
          baseBranch: r.baseBranch ?? null,
          worktreePath: r.worktreePath ?? null,
          effectiveApprovalPolicy: r.effectiveApprovalPolicy,
          status: r.status,
          diffStat: r.diffStat ?? null,
          summary: r.summary ?? null,
          error: r.error ?? null,
          mergedAt: r.mergedAt ?? null,
          mergedIntoBranch: r.mergedIntoBranch ?? null,
          worktreeCleaned: Boolean(r.worktreeCleaned),
        })),
      },
      outputOmitted: false,
      omittedBytes: 0,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    });
  }

  private buildCohortSummaryMarkdown(cohortId: string, runs: SubagentRunRecord[]): string {
    const lines: string[] = [
      `### 并行协作批次汇总 (${cohortId})`,
      '',
      '| 角色 | 引擎实例 | 隔离模式 | 状态 | 分支 / 变更统计 | 摘要 |',
      '| --- | --- | --- | --- | --- | --- |',
    ];
    for (const r of runs) {
      const diffText = r.diffStat
        ? `${r.branchName ?? '-'} (+${r.diffStat.insertions} -${r.diffStat.deletions}, ${r.diffStat.filesChanged} files)`
        : r.branchName ?? (r.isolation === 'shared_write' ? 'shared workspace (no merge)' : r.isolation);
      const summaryCell = [r.error, r.summary].filter(Boolean).join(' · ').replace(/\r?\n/g, ' ').replace(/\|/g, '\\|').slice(0, 500) || '-';
      lines.push(
        `| ${r.subagentId} · ${r.roleTitle.replace(/\|/g, '\\|')} | ${r.targetInstanceId} | ${r.isolation} | ${r.status} | ${diffText} | ${summaryCell} |`,
      );
    }
    return lines.join('\n');
  }

  private async snapshotWorktreeAndDiffStat(
    run: SubagentRunRecord,
    commitMessage: string,
  ): Promise<SubagentDiffStat | null> {
    if (run.isolation !== 'worktree_write' || !run.worktreePath || !run.branchName) {
      return run.diffStat ?? null;
    }
    const git = this.hooks?.getGitService();
    const parent = await this.resolveSessionAsync(run.parentSessionId);
    const workspace = parent ? await this.resolveWorkspaceAsync(parent.workspaceId) : null;
    if (!git || !workspace) return run.diffStat ?? null;

    try {
      await git.commitWorktreeChangesIfDirty(run.worktreePath, commitMessage);
      const baseBranch = run.baseBranch || (await git.inspect(workspace.rootPath)).branch || 'main';
      return await git.computeBranchDiffStat(workspace.rootPath, baseBranch, run.branchName);
    } catch {
      return run.diffStat ?? null;
    }
  }

  private extractLatestAssistantSummarySync(childSessionId: string): string | null {
    const items = this.store.listTurnItems(childSessionId, {
      blockTypes: ['assistant_text'],
      limit: 50,
    });
    for (let i = items.length - 1; i >= 0; i -= 1) {
      const text = items[i]?.textBody?.trim();
      if (text) return text.slice(0, 1500);
    }
    const events = this.store.getEventsAfter(childSessionId, 0, 200);
    for (let i = events.length - 1; i >= 0; i -= 1) {
      const ev = events[i]!;
      if (ev.type === 'message.assistant.completed' && typeof ev.payload.text === 'string') {
        const text = ev.payload.text.trim();
        if (text) return text.slice(0, 1500);
      }
    }
    return null;
  }

  private async extractLatestAssistantSummary(childSessionId: string): Promise<string | null> {
    if (this.hooks?.getLatestChildReply) {
      const reply = await this.hooks.getLatestChildReply(childSessionId).catch(() => null);
      if (!reply) return null;
      return reply.length > 1500 ? reply.slice(0, 600) + '\n[…]\n' + reply.slice(-890) : reply;
    }
    const items = this.hooks?.listTurnItems
      ? await this.hooks.listTurnItems(childSessionId, { blockTypes: ['assistant_text'], limit: 50 }).catch(() => [])
      : this.store.listTurnItems(childSessionId, {
          blockTypes: ['assistant_text'],
          limit: 50,
        });
    for (let i = items.length - 1; i >= 0; i -= 1) {
      const text = items[i]?.textBody?.trim();
      if (text) return text.slice(0, 1500);
    }
    const events = this.hooks?.getEventsAfter
      ? await this.hooks.getEventsAfter(childSessionId, 0, 200).catch(() => [])
      : this.store.getEventsAfter(childSessionId, 0, 200);
    for (let i = events.length - 1; i >= 0; i -= 1) {
      const ev = events[i]!;
      if (ev.type === 'message.assistant.completed' && typeof ev.payload.text === 'string') {
        const text = ev.payload.text.trim();
        if (text) return text.slice(0, 1500);
      }
    }
    return null;
  }

  private syncTaskLedgerStep(parentSessionId: string, run: SubagentRunRecord): void {
    const ledger = this.hooks?.getTaskLedger();
    const parent = this.store.getSession(parentSessionId);
    if (!ledger || !parent) return;
    try {
      const state = ledger.getOrCreate(parent);
      const stepId = `subagent:${run.subagentId}`;
      const mappedStatus: 'pending' | 'in_progress' | 'done' | 'blocked' =
        run.status === 'completed'
          ? 'done'
          : run.status === 'failed' || run.status === 'awaiting_approval'
            ? 'blocked'
            : run.status === 'stopped'
              ? 'pending'
              : 'in_progress';
      const title = `[${run.targetInstanceId}] ${run.roleTitle}${run.branchName ? ` (${run.branchName})` : ''}`;
      const existingSteps = [...state.steps];
      const idx = existingSteps.findIndex((s) => s.id === stepId);
      const nextStep = {
        id: stepId,
        title,
        status: mappedStatus,
        ownerHarnessId: run.targetInstanceId,
        updatedAt: Date.now(),
      };
      if (idx >= 0) existingSteps[idx] = nextStep;
      else existingSteps.push(nextStep);
      ledger.updateManual(parent, { steps: existingSteps });
    } catch {
      // Optional ledger integration must never fail orchestration
    }
  }

  private armSubagentTimer(subagentId: string, timeoutMs: number): void {
    this.clearSubagentTimer(subagentId);
    const timer = setTimeout(() => {
      this.subagentTimers.delete(subagentId);
      void this.stopSubagent(subagentId, `Subagent execution timed out after ${timeoutMs}ms`).catch(() => {});
    }, timeoutMs);
    timer.unref?.();
    this.subagentTimers.set(subagentId, timer);
  }

  private clearSubagentTimer(subagentId: string): void {
    const existing = this.subagentTimers.get(subagentId);
    if (existing) {
      clearTimeout(existing);
      this.subagentTimers.delete(subagentId);
    }
  }
}

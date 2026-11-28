import { ApprovalRepository } from './approval-queries.js';
import {
  KernelDatabase,
  KERNEL_TABLES,
  type ResourceOwnerRecord,
  type SqlTransactionAccess,
  type SqlTransactionContext,
  type StoredPluginPermission,
} from './kernel-db.js';
import {
  SessionDataRepository,
  type CommittedChangeRawRow,
  type HistoryImportMappingRecord,
  type HistoryImportReceiptRecord,
  type LocalHarnessUsageAggregate,
  type LocalInstanceUsageAggregate,
  type SessionChangeKind,
  type SessionTurnReceiptRecord,
  type SnapshotTurnItemRow,
} from '../plugins/session-data-default/repository.js';
import type { DatabaseSync } from 'node:sqlite';
export {
  KernelDatabase,
  KERNEL_TABLES,
  type CommittedChangeRawRow,
  type HistoryImportMappingRecord,
  type HistoryImportReceiptRecord,
  type LocalHarnessUsageAggregate,
  type LocalInstanceUsageAggregate,
  type ResourceOwnerRecord,
  type SessionChangeKind,
  type SessionTurnReceiptRecord,
  type SnapshotTurnItemRow,
  type SqlTransactionAccess,
  type SqlTransactionContext,
  type StoredPluginPermission,
};
import {
  AGY_NATIVE_MIGRATION_COMPONENT,
  AGY_NATIVE_MIGRATION_VERSION,
  type ApprovalAnnotationDto,
  ApprovalDecision,
  ApprovalRequest,
  ApprovalStatus,
  CanonicalEvent,
  CanonicalEventType,
  ContextInjectionDriver,
  ContextSyncMode,
  DailyTokenBucket,
  DiscoveredCliSession,
  EffectOutboxDurability,
  EffectOutboxRecord,
  EffectOutboxStatus,
  HandoffDeliveryStatus,
  HarnessKind,
  PairedDevice,
  PluginPanelQuery,
  PluginProjection,
  PluginTurnRow,
  PermissionMode,
  ReasoningEffort,
  RiskLevel,
  RuntimeRequestKind,
  SecretRequestSpec,
  Session,
  SessionCheckpointRecord,
  SessionHandoffRecord,
  SessionHarnessBinding,
  SessionRunRecord,
  SessionRunStatus,
  SessionSearchHit,
  SessionStatus,
  SessionTaskState,
  SubagentDiffStat,
  SubagentIsolation,
  SubagentRunRecord,
  SubagentStatus,
  TaskFailedAttempt,
  TaskStep,
  TaskVerification,
  TokenUsage,
  ToolKind,
  TurnBlockRecord,
  TurnBlockStatus,
  UserQuestionAnswer,
  UserQuestionSpec,
  Workspace,
} from '@harnessmate/protocol';

interface TaskStateRow {
  session_id: string;
  objective: string;
  steps_json: string;
  decisions_json: string;
  touched_files_json: string;
  verifications_json: string;
  blockers_json: string;
  pinned_facts_json: string;
  failed_attempts_json?: string | null;
  rolling_summary: string;
  summarized_up_to_seq: number;
  version: number;
  ledger_file_path: string | null;
  updated_at: number;
}

interface DeviceRow {
  id: string;
  device_name: string;
  platform: string;
  token_hash: string;
  created_at: number;
  last_seen_at: number | null;
  revoked_at: number | null;
}

interface SubagentRunRow {
  subagent_id: string;
  cohort_id: string;
  parent_session_id: string;
  child_session_id: string;
  target_instance_id: string;
  target_driver_id: string | null;
  role_title: string;
  prompt: string;
  isolation: string;
  worktree_path: string | null;
  branch_name: string | null;
  base_branch: string | null;
  effective_approval_policy: string;
  requested_approval_policy: string | null;
  depth: number;
  timeout_ms: number;
  fail_fast: number;
  status: string;
  diff_stat_json: string | null;
  summary: string | null;
  error: string | null;
  merged_at: number | null;
  merged_into_branch: string | null;
  worktree_cleaned: number;
  created_at: number;
  finished_at: number | null;
}

export interface NativeRuntimeSchemaStatus {
  component: typeof AGY_NATIVE_MIGRATION_COMPONENT;
  supportedVersion: number;
  storedVersion: number;
  compatible: boolean;
  newerThanReader: boolean;
}

export class HarnessMateStoreView {
  readonly kernelDb: KernelDatabase;
  protected readonly db: DatabaseSync;
  private readonly ownsKernelDb: boolean;
  private readonly sessionDataRepo: SessionDataRepository;

  constructor(dbPathOrKernel: string | KernelDatabase) {
    if (typeof dbPathOrKernel === 'string') {
      this.kernelDb = new KernelDatabase(dbPathOrKernel);
      this.ownsKernelDb = true;
    } else {
      this.kernelDb = dbPathOrKernel;
      this.ownsKernelDb = false;
    }
    this.db = this.kernelDb.getDatabaseSync();
    this.sessionDataRepo = new SessionDataRepository(this.kernelDb.createScopedSqlResource(() => {}));
  }

  static fromKernel(kernelDb: KernelDatabase): HarnessMateStoreView {
    return new HarnessMateStoreView(kernelDb);
  }

  isOpen(): boolean {
    return this.kernelDb.isOpen();
  }

  getNativeRuntimeSchemaStatus(): NativeRuntimeSchemaStatus {
    if (!this.isOpen()) {
      return {
        component: AGY_NATIVE_MIGRATION_COMPONENT,
        supportedVersion: AGY_NATIVE_MIGRATION_VERSION,
        storedVersion: 0,
        compatible: false,
        newerThanReader: false,
      };
    }
    const row = this.db
      .prepare('SELECT version FROM component_schema_migrations WHERE component = ?')
      .get(AGY_NATIVE_MIGRATION_COMPONENT) as { version?: number } | undefined;
    const storedVersion = typeof row?.version === 'number' ? row.version : 0;
    const newerThanReader = storedVersion > AGY_NATIVE_MIGRATION_VERSION;
    return {
      component: AGY_NATIVE_MIGRATION_COMPONENT,
      supportedVersion: AGY_NATIVE_MIGRATION_VERSION,
      storedVersion,
      compatible: !newerThanReader,
      newerThanReader,
    };
  }

  onSessionChangeCommitted(listener: (latestSeq: number) => void): () => void {
    return this.sessionDataRepo.onSessionChangeCommitted(listener);
  }

  runInImmediateTransaction<T>(fn: (db: DatabaseSync) => T): T {
    return this.kernelDb.runInImmediateTransaction(fn);
  }

  runInReadTransaction<T>(fn: (db: DatabaseSync) => T): T {
    return this.kernelDb.runInReadTransaction(fn);
  }

  getDatabaseSync(): DatabaseSync {
    return this.db;
  }

  close(): void {
    if (this.ownsKernelDb) {
      this.kernelDb.close();
    }
  }

  // ── Workspaces (W1 transitional delegation -> SessionDataRepository; W3 removes) ──

  listWorkspaces = (...args: Parameters<SessionDataRepository['listWorkspaces']>) =>
    this.sessionDataRepo.listWorkspaces(...args);
  getWorkspace = (...args: Parameters<SessionDataRepository['getWorkspace']>) =>
    this.sessionDataRepo.getWorkspace(...args);
  getWorkspaceByPath = (...args: Parameters<SessionDataRepository['getWorkspaceByPath']>) =>
    this.sessionDataRepo.getWorkspaceByPath(...args);
  createWorkspace = (ws: Workspace) => this.sessionDataRepo.createWorkspace(ws);
  updateWorkspaceGit = (...args: Parameters<SessionDataRepository['updateWorkspaceGit']>) =>
    this.sessionDataRepo.updateWorkspaceGit(...args);
  deleteWorkspace = (id: string) => this.sessionDataRepo.deleteWorkspace(id);

  // ── Sessions (W1 transitional delegation -> SessionDataRepository; W3 removes) ────

  listSessions = (...args: Parameters<SessionDataRepository['listSessions']>) =>
    this.sessionDataRepo.listSessions(...args);
  getSession = (...args: Parameters<SessionDataRepository['getSession']>) =>
    this.sessionDataRepo.getSession(...args);
  createSession = (session: Session) =>
    this.sessionDataRepo.createSession(session, { initializeLegacyTaskState: true });
  getImportedSession = (...args: Parameters<SessionDataRepository['getImportedSession']>) =>
    this.sessionDataRepo.getImportedSession(...args);
  getImportedSessionBySourceId = (...args: Parameters<SessionDataRepository['getImportedSessionBySourceId']>) =>
    this.sessionDataRepo.getImportedSessionBySourceId(...args);
  getHistoryImportReceipt = (...args: Parameters<SessionDataRepository['getHistoryImportReceipt']>) =>
    this.sessionDataRepo.getHistoryImportReceipt(...args);
  recordHistoryImportReceipt = (...args: Parameters<SessionDataRepository['recordHistoryImportReceipt']>) =>
    this.sessionDataRepo.recordHistoryImportReceipt(...args);
  upsertHistoryImportMapping = (...args: Parameters<SessionDataRepository['upsertHistoryImportMapping']>) =>
    this.sessionDataRepo.upsertHistoryImportMapping(...args);
  getNativeHistory = (...args: Parameters<SessionDataRepository['getNativeHistory']>) =>
    this.sessionDataRepo.getNativeHistory(...args);
  importSession = (
    session: Session,
    source: NonNullable<DiscoveredCliSession['source']>,
    sourcePath: string | undefined,
    events: Array<Omit<CanonicalEvent, 'sessionId' | 'seq'>>,
  ) => this.sessionDataRepo.importSession(session, source, sourcePath, events, { initializeLegacyTaskState: true });
  updateSession = (...args: Parameters<SessionDataRepository['updateSession']>) =>
    this.sessionDataRepo.updateSession(...args);
  deleteSession = (id: string) => this.sessionDataRepo.deleteSession(id, { cleanupLegacyFts: true });
  updateSessionForkMeta = (...args: Parameters<SessionDataRepository['updateSessionForkMeta']>) =>
    this.sessionDataRepo.updateSessionForkMeta(...args);
  getUsageAggregatesByHarness = (...args: Parameters<SessionDataRepository['getUsageAggregatesByHarness']>) =>
    this.sessionDataRepo.getUsageAggregatesByHarness(...args);
  getUsageAggregatesByInstance = (...args: Parameters<SessionDataRepository['getUsageAggregatesByInstance']>) =>
    this.sessionDataRepo.getUsageAggregatesByInstance(...args);

  // ── Canonical Events (W1 transitional delegation -> SessionDataRepository) ────────

  appendEvent = (...args: Parameters<SessionDataRepository['appendEvent']>) =>
    this.sessionDataRepo.appendEvent(...args);
  insertEventsBatchInTx = (...args: Parameters<SessionDataRepository['insertEventsBatchInTx']>) =>
    this.sessionDataRepo.insertEventsBatchInTx(...args);
  insertLegacyNativeImportIgnore = (...args: Parameters<SessionDataRepository['insertLegacyNativeImportIgnore']>) =>
    this.sessionDataRepo.insertLegacyNativeImportIgnore(...args);
  getEventsAfter = (...args: Parameters<SessionDataRepository['getEventsAfter']>) =>
    this.sessionDataRepo.getEventsAfter(...args);
  getLastHandoffReceipt = (...args: Parameters<SessionDataRepository['getLastHandoffReceipt']>) =>
    this.sessionDataRepo.getLastHandoffReceipt(...args);
  getEventsInRange = (...args: Parameters<SessionDataRepository['getEventsInRange']>) =>
    this.sessionDataRepo.getEventsInRange(...args);
  getEventsBefore = (...args: Parameters<SessionDataRepository['getEventsBefore']>) =>
    this.sessionDataRepo.getEventsBefore(...args);
  hasEventsBefore = (...args: Parameters<SessionDataRepository['hasEventsBefore']>) =>
    this.sessionDataRepo.hasEventsBefore(...args);
  iterateEvents = (...args: Parameters<SessionDataRepository['iterateEvents']>) =>
    this.sessionDataRepo.iterateEvents(...args);
  readCommittedLedgerEvents = (...args: Parameters<SessionDataRepository['readCommittedLedgerEvents']>) =>
    this.sessionDataRepo.readCommittedLedgerEvents(...args);
  readPluginTurns = (...args: Parameters<SessionDataRepository['readPluginTurns']>) =>
    this.sessionDataRepo.readPluginTurns(...args);
  getPluginTurnToolEvents = (...args: Parameters<SessionDataRepository['getPluginTurnToolEvents']>) =>
    this.sessionDataRepo.getPluginTurnToolEvents(...args);

  // ── Kernel Permissions, KV & Bindings (W1 delegation -> KernelDatabase; W3 removes) ──

  getPluginPermissions = (...args: Parameters<KernelDatabase['getPluginPermissions']>) =>
    this.kernelDb.getPluginPermissions(...args);
  getGlobalPluginPermissions = (...args: Parameters<KernelDatabase['getGlobalPluginPermissions']>) =>
    this.kernelDb.getGlobalPluginPermissions(...args);
  setPluginPermission = (...args: Parameters<KernelDatabase['setPluginPermission']>) =>
    this.kernelDb.setPluginPermission(...args);
  setGlobalPluginPermission = (...args: Parameters<KernelDatabase['setGlobalPluginPermission']>) =>
    this.kernelDb.setGlobalPluginPermission(...args);
  clearPluginPermissions = (...args: Parameters<KernelDatabase['clearPluginPermissions']>) =>
    this.kernelDb.clearPluginPermissions(...args);

  getLatestCompletedTurnSeq = (...args: Parameters<SessionDataRepository['getLatestCompletedTurnSeq']>) =>
    this.sessionDataRepo.getLatestCompletedTurnSeq(...args);

  hasRunningSubagents(sessionId: string): boolean {
    try {
      return !!this.db.prepare(
        "SELECT 1 FROM subagent_runs WHERE parent_session_id = ? AND status IN ('running', 'awaiting_approval') LIMIT 1",
      ).get(sessionId);
    } catch {
      return false;
    }
  }

  listSessionIds = (...args: Parameters<SessionDataRepository['listSessionIds']>) =>
    this.sessionDataRepo.listSessionIds(...args);

  getPluginStorageValue = (...args: Parameters<KernelDatabase['getPluginStorageValue']>) =>
    this.kernelDb.getPluginStorageValue(...args);
  setPluginStorageValue = (...args: Parameters<KernelDatabase['setPluginStorageValue']>) =>
    this.kernelDb.setPluginStorageValue(...args);
  deletePluginStorageValue = (...args: Parameters<KernelDatabase['deletePluginStorageValue']>) =>
    this.kernelDb.deletePluginStorageValue(...args);
  listPluginStorageKeys = (...args: Parameters<KernelDatabase['listPluginStorageKeys']>) =>
    this.kernelDb.listPluginStorageKeys(...args);

  getCapabilityBinding = (...args: Parameters<KernelDatabase['getCapabilityBinding']>) =>
    this.kernelDb.getCapabilityBinding(...args);
  listCapabilityBindings = (...args: Parameters<KernelDatabase['listCapabilityBindings']>) =>
    this.kernelDb.listCapabilityBindings(...args);
  setCapabilityBinding = (...args: Parameters<KernelDatabase['setCapabilityBinding']>) =>
    this.kernelDb.setCapabilityBinding(...args);
  deleteCapabilityBindingsForScope = (...args: Parameters<KernelDatabase['deleteCapabilityBindingsForScope']>) =>
    this.kernelDb.deleteCapabilityBindingsForScope(...args);

  // ── Session Harness Bindings (W1 transitional delegation -> SessionDataRepository) ──

  listSessionBindings = (...args: Parameters<SessionDataRepository['listSessionBindings']>) =>
    this.sessionDataRepo.listSessionBindings(...args);
  getSessionBinding = (...args: Parameters<SessionDataRepository['getSessionBinding']>) =>
    this.sessionDataRepo.getSessionBinding(...args);
  upsertSessionBinding = (...args: Parameters<SessionDataRepository['upsertSessionBinding']>) =>
    this.sessionDataRepo.upsertSessionBinding(...args);
  setSessionBindingExact = (...args: Parameters<SessionDataRepository['setSessionBindingExact']>) =>
    this.sessionDataRepo.setSessionBindingExact(...args);

  // ── Externalized Task State Ledger ───────────────────────────────────

  getTaskState(sessionId: string): SessionTaskState | null {
    const row = this.db
      .prepare('SELECT * FROM session_task_state WHERE session_id = ?')
      .get(sessionId) as unknown as TaskStateRow | undefined;
    return row ? mapTaskState(row) : null;
  }

  upsertTaskState(state: SessionTaskState): SessionTaskState {
    this.db
      .prepare(
        `INSERT INTO session_task_state (
          session_id, objective, steps_json, decisions_json, touched_files_json,
          verifications_json, blockers_json, pinned_facts_json, failed_attempts_json,
          rolling_summary, summarized_up_to_seq, version, ledger_file_path, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(session_id) DO UPDATE SET
          objective = excluded.objective,
          steps_json = excluded.steps_json,
          decisions_json = excluded.decisions_json,
          touched_files_json = excluded.touched_files_json,
          verifications_json = excluded.verifications_json,
          blockers_json = excluded.blockers_json,
          pinned_facts_json = excluded.pinned_facts_json,
          failed_attempts_json = excluded.failed_attempts_json,
          rolling_summary = excluded.rolling_summary,
          summarized_up_to_seq = excluded.summarized_up_to_seq,
          version = excluded.version,
          ledger_file_path = excluded.ledger_file_path,
          updated_at = excluded.updated_at`,
      )
      .run(
        state.sessionId,
        state.objective ?? '',
        JSON.stringify(state.steps ?? []),
        JSON.stringify(state.decisions ?? []),
        JSON.stringify(state.touchedFiles ?? []),
        JSON.stringify(state.verifications ?? []),
        JSON.stringify(state.blockers ?? []),
        JSON.stringify(state.pinnedFacts ?? []),
        JSON.stringify(state.failedAttempts ?? []),
        state.rollingSummary ?? '',
        state.summarizedUpToSeq ?? 0,
        state.version ?? 1,
        state.ledgerFilePath ?? null,
        state.updatedAt ?? Date.now(),
      );
    return this.getTaskState(state.sessionId)!;
  }

  // Compatibility delegates: request schema and queries belong to the request plugin.
  createApproval = (...args: Parameters<ApprovalRepository['createApproval']>) => new ApprovalRepository(this.db).createApproval(...args);
  getApproval = (...args: Parameters<ApprovalRepository['getApproval']>) => new ApprovalRepository(this.db).getApproval(...args);
  listPendingApprovals = (...args: Parameters<ApprovalRepository['listPendingApprovals']>) => new ApprovalRepository(this.db).listPendingApprovals(...args);
  listApprovals = (...args: Parameters<ApprovalRepository['listApprovals']>) => new ApprovalRepository(this.db).listApprovals(...args);
  addApprovalAnnotation = (...args: Parameters<ApprovalRepository['addApprovalAnnotation']>) => new ApprovalRepository(this.db).addApprovalAnnotation(...args);
  setApprovalAnnotationsAndRisk = (...args: Parameters<ApprovalRepository['setApprovalAnnotationsAndRisk']>) => new ApprovalRepository(this.db).setApprovalAnnotationsAndRisk(...args);
  resolveApprovalIfPending = (...args: Parameters<ApprovalRepository['resolveApprovalIfPending']>) => new ApprovalRepository(this.db).resolveApprovalIfPending(...args);
  cancelPendingApprovals = (...args: Parameters<ApprovalRepository['cancelPendingApprovals']>) => new ApprovalRepository(this.db).cancelPendingApprovals(...args);
  expirePendingApprovals = (...args: Parameters<ApprovalRepository['expirePendingApprovals']>) => new ApprovalRepository(this.db).expirePendingApprovals(...args);
  expireApprovalIfPending = (...args: Parameters<ApprovalRepository['expireApprovalIfPending']>) => new ApprovalRepository(this.db).expireApprovalIfPending(...args);
  listUnpublishedExpiredApprovals = (...args: Parameters<ApprovalRepository['listUnpublishedExpiredApprovals']>) => new ApprovalRepository(this.db).listUnpublishedExpiredApprovals(...args);

  // ── Paired Remote Devices ────────────────────────────────────────────

  createPairedDevice(device: {
    id: string;
    deviceName: string;
    platform: 'android' | 'ios' | 'web';
    tokenHash: string;
    createdAt: number;
  }): PairedDevice {
    this.db
      .prepare(
        `INSERT INTO paired_devices (id, device_name, platform, token_hash, created_at, last_seen_at, revoked_at)
         VALUES (?, ?, ?, ?, ?, ?, NULL)`,
      )
      .run(device.id, device.deviceName, device.platform, device.tokenHash, device.createdAt, device.createdAt);
    return {
      id: device.id,
      deviceName: device.deviceName,
      platform: device.platform,
      createdAt: device.createdAt,
      lastSeenAt: device.createdAt,
      revokedAt: null,
    };
  }

  listPairedDevices(): PairedDevice[] {
    const rows = this.db
      .prepare('SELECT * FROM paired_devices ORDER BY created_at DESC')
      .all() as unknown as DeviceRow[];
    return rows.map(mapDevice);
  }

  findActiveDeviceByTokenHash(tokenHash: string): PairedDevice | null {
    const row = this.db
      .prepare('SELECT * FROM paired_devices WHERE token_hash = ? AND revoked_at IS NULL')
      .get(tokenHash) as unknown as DeviceRow | undefined;
    if (!row) return null;
    this.db
      .prepare('UPDATE paired_devices SET last_seen_at = ? WHERE id = ?')
      .run(Date.now(), row.id);
    return mapDevice(row);
  }

  revokePairedDevice(id: string): boolean {
    const res = this.db
      .prepare('UPDATE paired_devices SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL')
      .run(Date.now(), id);
    return Number(res.changes) > 0;
  }

  // ── Turn Items, Change Log & Session Runs (W1 transitional delegation -> SessionDataRepository) ──

  upsertTurnItem = (...args: Parameters<SessionDataRepository['upsertTurnItem']>) =>
    this.sessionDataRepo.upsertTurnItem(...args);
  deleteTurnItem = (...args: Parameters<SessionDataRepository['deleteTurnItem']>) =>
    this.sessionDataRepo.deleteTurnItem(...args);
  getLatestSessionChangeSeq = (...args: Parameters<SessionDataRepository['getLatestSessionChangeSeq']>) =>
    this.sessionDataRepo.getLatestSessionChangeSeq(...args);
  listSnapshotTurnItems = (...args: Parameters<SessionDataRepository['listSnapshotTurnItems']>) =>
    this.sessionDataRepo.listSnapshotTurnItems(...args);
  listCommittedSessionChanges = (...args: Parameters<SessionDataRepository['listCommittedSessionChanges']>) =>
    this.sessionDataRepo.listCommittedSessionChanges(...args);
  getTurnItem = (...args: Parameters<SessionDataRepository['getTurnItem']>) =>
    this.sessionDataRepo.getTurnItem(...args);
  listTurnItems = (...args: Parameters<SessionDataRepository['listTurnItems']>) =>
    this.sessionDataRepo.listTurnItems(...args);
  settleRunningTurnItems = (...args: Parameters<SessionDataRepository['settleRunningTurnItems']>) =>
    this.sessionDataRepo.settleRunningTurnItems(...args);
  startSessionRun = (...args: Parameters<SessionDataRepository['startSessionRun']>) =>
    this.sessionDataRepo.startSessionRun(...args);
  finishSessionRun = (...args: Parameters<SessionDataRepository['finishSessionRun']>) =>
    this.sessionDataRepo.finishSessionRun(...args);
  listSessionRuns = (...args: Parameters<SessionDataRepository['listSessionRuns']>) =>
    this.sessionDataRepo.listSessionRuns(...args);

  recordCommandReceipt(receipt: {
    receiptId: string;
    sessionId: string;
    idempotencyKey: string;
    commandType: string;
    status: string;
    result?: Record<string, unknown> | null;
  }): boolean {
    const now = Date.now();
    const res = this.db
      .prepare(
        `INSERT OR IGNORE INTO command_receipts (
          receipt_id, session_id, idempotency_key, command_type, status, result_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        receipt.receiptId,
        receipt.sessionId,
        receipt.idempotencyKey,
        receipt.commandType,
        receipt.status,
        receipt.result ? JSON.stringify(receipt.result) : null,
        now,
        now,
      );
    return Number(res.changes) === 1;
  }

  getCommandReceiptByKey(idempotencyKey: string): {
    receiptId: string;
    sessionId: string;
    commandType: string;
    status: string;
    result: Record<string, unknown> | null;
  } | null {
    const row = this.db
      .prepare('SELECT * FROM command_receipts WHERE idempotency_key = ?')
      .get(idempotencyKey) as
      | { receipt_id: string; session_id: string; command_type: string; status: string; result_json: string | null }
      | undefined;
    if (!row) return null;
    return {
      receiptId: row.receipt_id,
      sessionId: row.session_id,
      commandType: row.command_type,
      status: row.status,
      result: safeJsonParse<Record<string, unknown> | null>(row.result_json, null),
    };
  }

  enqueueOutboxEffect(effect: {
    effectId: string;
    sessionId: string;
    effectType: string;
    durability: EffectOutboxDurability;
    payload: Record<string, unknown>;
  }): EffectOutboxRecord {
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO effect_outbox (
          effect_id, session_id, effect_type, durability, payload_json, status, attempts, last_error, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, 'pending', 0, NULL, ?, ?)`,
      )
      .run(
        effect.effectId,
        effect.sessionId,
        effect.effectType,
        effect.durability,
        JSON.stringify(effect.payload ?? {}),
        now,
        now,
      );
    return {
      ...effect,
      status: 'pending',
      attempts: 0,
      lastError: null,
      createdAt: now,
      updatedAt: now,
    };
  }

  claimPendingOutboxEffects(limit = 32): EffectOutboxRecord[] {
    const now = Date.now();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const rows = this.db
        .prepare(
          `SELECT * FROM effect_outbox
           WHERE status = 'pending'
           ORDER BY created_at ASC
           LIMIT ?`,
        )
        .all(limit) as unknown as EffectOutboxRow[];
      const mark = this.db.prepare(
        "UPDATE effect_outbox SET status = 'running', attempts = attempts + 1, updated_at = ? WHERE effect_id = ?",
      );
      for (const row of rows) {
        mark.run(now, row.effect_id);
      }
      this.db.exec('COMMIT');
      return rows.map((row) => ({ ...mapOutboxRow(row), status: 'running', attempts: row.attempts + 1, updatedAt: now }));
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  completeOutboxEffect(effectId: string): void {
    this.db
      .prepare("UPDATE effect_outbox SET status = 'completed', updated_at = ? WHERE effect_id = ?")
      .run(Date.now(), effectId);
  }

  failOutboxEffect(effectId: string, error: string, retryable = false): void {
    const nextStatus: EffectOutboxStatus = retryable ? 'pending' : 'failed';
    this.db
      .prepare('UPDATE effect_outbox SET status = ?, last_error = ?, updated_at = ? WHERE effect_id = ?')
      .run(nextStatus, error.slice(0, 1000), Date.now(), effectId);
  }

  listOutboxEffects(status?: EffectOutboxStatus): EffectOutboxRecord[] {
    const rows = status
      ? (this.db
          .prepare('SELECT * FROM effect_outbox WHERE status = ? ORDER BY created_at ASC')
          .all(status) as unknown as EffectOutboxRow[])
      : (this.db
          .prepare('SELECT * FROM effect_outbox ORDER BY created_at ASC')
          .all() as unknown as EffectOutboxRow[]);
    return rows.map(mapOutboxRow);
  }

  /**
   * Atomic crash recovery on daemon startup:
   * - Settles any orphaned 'running' session_runs and 'pending'/'running' session_turn_items to 'interrupted'
   * - Cancels PROCESS_BOUND outbox effects (must NEVER replay across dead OS processes)
   * - Resets interrupted REPLAY_SAFE outbox effects back to 'pending' so EffectWorker resumes them
   * - Expires orphaned pending approvals
   */
  recoverCrashStateOnStartup(): {
    settledRuns: number;
    settledItems: number;
    cancelledProcessBoundEffects: number;
    requeuedReplaySafeEffects: number;
    expiredApprovals: number;
    settledSubagents: number;
  } {
    const now = Date.now();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const settledRuns = Number(
        this.db
          .prepare(
            `UPDATE session_runs
             SET status = 'interrupted', failure_class = COALESCE(failure_class, 'process_restart'), ended_at = ?
             WHERE status = 'running'`,
          )
          .run(now).changes,
      );
      const settledItems = Number(
        this.db
          .prepare(
            `UPDATE session_turn_items
             SET status = 'interrupted', updated_at = ?
             WHERE status IN ('pending', 'running')`,
          )
          .run(now).changes,
      );
      const cancelledProcessBoundEffects = Number(
        this.db
          .prepare(
            `UPDATE effect_outbox
             SET status = 'cancelled', last_error = 'Cancelled on restart (PROCESS_BOUND)', updated_at = ?
             WHERE durability = 'PROCESS_BOUND' AND status IN ('pending', 'running')`,
          )
          .run(now).changes,
      );
      const requeuedReplaySafeEffects = Number(
        this.db
          .prepare(
            `UPDATE effect_outbox
             SET status = 'pending', updated_at = ?
             WHERE durability = 'REPLAY_SAFE' AND status = 'running'`,
          )
          .run(now).changes,
      );
      const expiredApprovals = 0; // request provider performs its own recovery before snapshots
      // Converge orphaned running/queued/awaiting_approval subagent runs to stopped while preserving worktree_path & branch_name
      const settledSubagents = Number(
        this.db
          .prepare(
            `UPDATE subagent_runs
             SET status = 'stopped',
                 error = COALESCE(error, 'Daemon restarted; subagent stopped and worktree preserved'),
                 finished_at = COALESCE(finished_at, ?)
             WHERE status IN ('queued', 'running', 'awaiting_approval')`,
          )
          .run(now).changes,
      );
      this.db.exec('COMMIT');
      return {
        settledRuns,
        settledItems,
        cancelledProcessBoundEffects,
        requeuedReplaySafeEffects,
        expiredApprovals,
        settledSubagents,
      };
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  createHandoffRecord(record: SessionHandoffRecord): SessionHandoffRecord {
    this.db
      .prepare(
        `INSERT INTO session_handoffs (
          handoff_id, session_id, turn_id, from_instance_id, to_instance_id, mode,
          delivery_channel, delivery_status, covered_up_to_seq, estimated_chars,
          redacted_count, force_fresh_reason, snapshot_json, created_at, confirmed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        record.handoffId,
        record.sessionId,
        record.turnId ?? null,
        record.fromInstanceId ?? null,
        record.toInstanceId,
        record.mode,
        record.deliveryChannel,
        record.deliveryStatus,
        record.coveredUpToSeq,
        record.estimatedChars ?? 0,
        record.redactedCount ?? 0,
        record.forceFreshReason ?? null,
        JSON.stringify(record.snapshot ?? {}),
        record.createdAt,
        record.confirmedAt ?? null,
      );
    return record;
  }

  updateHandoffDeliveryStatus(
    handoffId: string,
    status: HandoffDeliveryStatus,
    confirmedAt?: number | null,
  ): void {
    this.db
      .prepare('UPDATE session_handoffs SET delivery_status = ?, confirmed_at = COALESCE(?, confirmed_at) WHERE handoff_id = ?')
      .run(status, status === 'confirmed' ? (confirmedAt ?? Date.now()) : null, handoffId);
  }

  getLatestHandoffRecord(sessionId: string, toInstanceId: string): SessionHandoffRecord | null {
    const row = this.db
      .prepare(
        `SELECT * FROM session_handoffs
         WHERE session_id = ? AND to_instance_id = ?
         ORDER BY created_at DESC LIMIT 1`,
      )
      .get(sessionId, toInstanceId) as unknown as HandoffRow | undefined;
    return row ? mapHandoffRow(row) : null;
  }

  listHandoffRecords(sessionId: string, limit = 50): SessionHandoffRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM session_handoffs WHERE session_id = ? ORDER BY created_at DESC LIMIT ?')
      .all(sessionId, limit) as unknown as HandoffRow[];
    return rows.map(mapHandoffRow);
  }

  createCheckpointRecord(record: SessionCheckpointRecord): SessionCheckpointRecord {
    this.db
      .prepare(
        `INSERT INTO session_checkpoints (
          checkpoint_id, session_id, turn_seq, phase, git_ref, tree_sha, base_head_sha,
          files_changed, insertions, deletions, skipped_large_files_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        record.checkpointId,
        record.sessionId,
        record.turnSeq,
        record.phase,
        record.gitRef,
        record.treeSha,
        record.baseHeadSha ?? null,
        record.filesChanged ?? 0,
        record.insertions ?? 0,
        record.deletions ?? 0,
        JSON.stringify(record.skippedLargeFiles ?? []),
        record.createdAt,
      );
    return record;
  }

  listCheckpointRecords(sessionId: string, limit = 100): SessionCheckpointRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM session_checkpoints WHERE session_id = ? ORDER BY turn_seq DESC, created_at DESC LIMIT ?')
      .all(sessionId, limit) as unknown as CheckpointRow[];
    return rows.map(mapCheckpointRow);
  }

  getCheckpointRecord(checkpointId: string): SessionCheckpointRecord | null {
    const row = this.db
      .prepare('SELECT * FROM session_checkpoints WHERE checkpoint_id = ?')
      .get(checkpointId) as unknown as CheckpointRow | undefined;
    return row ? mapCheckpointRow(row) : null;
  }

  deleteCheckpointRecords(sessionId: string, checkpointIds?: string[]): number {
    if (checkpointIds && checkpointIds.length > 0) {
      const placeholders = checkpointIds.map(() => '?').join(', ');
      const res = this.db
        .prepare(`DELETE FROM session_checkpoints WHERE session_id = ? AND checkpoint_id IN (${placeholders})`)
        .run(sessionId, ...checkpointIds);
      return Number(res.changes);
    }
    const res = this.db
      .prepare('DELETE FROM session_checkpoints WHERE session_id = ?')
      .run(sessionId);
    return Number(res.changes);
  }

  // ── Multi-Harness Parallel Subagent Runs ────────────────────────────

  createSubagentRun(record: SubagentRunRecord): SubagentRunRecord {
    this.db
      .prepare(
        `INSERT INTO subagent_runs (
          subagent_id, cohort_id, parent_session_id, child_session_id,
          target_instance_id, target_driver_id, role_title, prompt,
          isolation, worktree_path, branch_name, base_branch,
          effective_approval_policy, requested_approval_policy,
          depth, timeout_ms, fail_fast, status,
          diff_stat_json, summary, error,
          merged_at, merged_into_branch, worktree_cleaned,
          created_at, finished_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        record.subagentId,
        record.cohortId,
        record.parentSessionId,
        record.childSessionId,
        record.targetInstanceId,
        record.targetDriverId ?? null,
        record.roleTitle,
        record.prompt ?? '',
        record.isolation,
        record.worktreePath ?? null,
        record.branchName ?? null,
        record.baseBranch ?? null,
        record.effectiveApprovalPolicy,
        record.requestedApprovalPolicy ?? null,
        record.depth ?? 1,
        record.timeoutMs ?? 15 * 60 * 1000,
        record.failFast ? 1 : 0,
        record.status,
        record.diffStat ? JSON.stringify(record.diffStat) : null,
        record.summary ?? null,
        record.error ?? null,
        record.mergedAt ?? null,
        record.mergedIntoBranch ?? null,
        record.worktreeCleaned ? 1 : 0,
        record.createdAt,
        record.finishedAt ?? null,
      );
    return this.getSubagentRun(record.subagentId)!;
  }

  getSubagentRun(subagentId: string): SubagentRunRecord | null {
    const row = this.db
      .prepare('SELECT * FROM subagent_runs WHERE subagent_id = ?')
      .get(subagentId) as unknown as SubagentRunRow | undefined;
    return row ? mapSubagentRunRow(row) : null;
  }

  getSubagentRunByChildSession(childSessionId: string): SubagentRunRecord | null {
    const row = this.db
      .prepare('SELECT * FROM subagent_runs WHERE child_session_id = ?')
      .get(childSessionId) as unknown as SubagentRunRow | undefined;
    return row ? mapSubagentRunRow(row) : null;
  }

  listSubagentRuns(filter?: {
    parentSessionId?: string;
    cohortId?: string;
    statuses?: SubagentStatus[];
    limit?: number;
  }): SubagentRunRecord[] {
    const where: string[] = [];
    const params: Array<string | number> = [];
    if (filter?.parentSessionId) {
      where.push('parent_session_id = ?');
      params.push(filter.parentSessionId);
    }
    if (filter?.cohortId) {
      where.push('cohort_id = ?');
      params.push(filter.cohortId);
    }
    if (filter?.statuses && filter.statuses.length > 0) {
      where.push(`status IN (${filter.statuses.map(() => '?').join(', ')})`);
      params.push(...filter.statuses);
    }
    const sql = `SELECT * FROM subagent_runs ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at ASC LIMIT ?`;
    params.push(filter?.limit ?? 200);
    const rows = this.db.prepare(sql).all(...params) as unknown as SubagentRunRow[];
    return rows.map(mapSubagentRunRow);
  }

  updateSubagentRun(
    subagentId: string,
    patch: Partial<
      Pick<
        SubagentRunRecord,
        | 'status'
        | 'diffStat'
        | 'summary'
        | 'error'
        | 'mergedAt'
        | 'mergedIntoBranch'
        | 'worktreeCleaned'
        | 'finishedAt'
      >
    >,
  ): SubagentRunRecord | null {
    const current = this.getSubagentRun(subagentId);
    if (!current) return null;
    const fields: string[] = [];
    const params: Array<string | number | null> = [];
    if (patch.status !== undefined) {
      fields.push('status = ?');
      params.push(patch.status);
    }
    if (patch.diffStat !== undefined) {
      fields.push('diff_stat_json = ?');
      params.push(patch.diffStat ? JSON.stringify(patch.diffStat) : null);
    }
    if (patch.summary !== undefined) {
      fields.push('summary = ?');
      params.push(patch.summary ?? null);
    }
    if (patch.error !== undefined) {
      fields.push('error = ?');
      params.push(patch.error ?? null);
    }
    if (patch.mergedAt !== undefined) {
      fields.push('merged_at = ?');
      params.push(patch.mergedAt ?? null);
    }
    if (patch.mergedIntoBranch !== undefined) {
      fields.push('merged_into_branch = ?');
      params.push(patch.mergedIntoBranch ?? null);
    }
    if (patch.worktreeCleaned !== undefined) {
      fields.push('worktree_cleaned = ?');
      params.push(patch.worktreeCleaned ? 1 : 0);
    }
    if (patch.finishedAt !== undefined) {
      fields.push('finished_at = ?');
      params.push(patch.finishedAt ?? null);
    }
    if (fields.length === 0) return current;
    params.push(subagentId);
    this.db.prepare(`UPDATE subagent_runs SET ${fields.join(', ')} WHERE subagent_id = ?`).run(...params);
    return this.getSubagentRun(subagentId);
  }

  settleActiveSubagentRuns(reason = 'Recovered on startup; worktree preserved'): SubagentRunRecord[] {
    const active = this.listSubagentRuns({ statuses: ['queued', 'running', 'awaiting_approval'] });
    if (active.length === 0) return [];
    const now = Date.now();
    this.db
      .prepare(
        `UPDATE subagent_runs
         SET status = 'stopped',
             error = COALESCE(error, ?),
             finished_at = COALESCE(finished_at, ?)
         WHERE status IN ('queued', 'running', 'awaiting_approval')`,
      )
      .run(reason, now);
    return active.map((r) => this.getSubagentRun(r.subagentId)!).filter(Boolean);
  }

  indexSearchItem(entry: {
    sessionId: string;
    itemId: string;
    turnId: string | null;
    driverId: string;
    title: string;
    body: string;
  }): void {
    if (!this.kernelDb.tableExists('session_search_fts')) return;
    this.db.prepare('DELETE FROM session_search_fts WHERE item_id = ?').run(entry.itemId);
    this.db
      .prepare(
        'INSERT INTO session_search_fts (session_id, item_id, turn_id, driver_id, title, body) VALUES (?, ?, ?, ?, ?, ?)',
      )
      .run(entry.sessionId, entry.itemId, entry.turnId ?? '', entry.driverId, entry.title, entry.body);
  }

  deleteSessionSearchIndex(sessionId: string): void {
    if (!this.kernelDb.tableExists('session_search_fts')) return;
    this.db.prepare('DELETE FROM session_search_fts WHERE session_id = ?').run(sessionId);
  }

  listUnindexedTurnItems(limit = 20): Array<TurnBlockRecord & { sessionTitle: string }> {
    if (!this.kernelDb.tableExists('session_search_fts')) return [];
    const rows = this.db
      .prepare(
        `SELECT ti.*, s.title AS session_title
         FROM session_turn_items ti
         JOIN sessions s ON s.id = ti.session_id
         WHERE ti.text_body != ''
           AND ti.block_type NOT IN ('secret_request')
           AND NOT EXISTS (SELECT 1 FROM session_search_fts f WHERE f.item_id = ti.item_id)
         ORDER BY ti.created_at DESC
         LIMIT ?`,
      )
      .all(Math.min(200, Math.max(1, limit))) as unknown as Array<TurnItemRow & { session_title: string }>;
    return rows.map((row) => ({ ...mapTurnItem(row), sessionTitle: row.session_title }));
  }

  searchSessionFts(query: string, limit = 25): Array<{
    sessionId: string;
    itemId: string;
    turnId: string;
    driverId: string;
    title: string;
    snippet: string;
  }> {
    const res = this.searchSessionFtsV2({ q: query, limit });
    return res.hits.map((h) => ({
      sessionId: h.sessionId,
      itemId: h.itemId,
      turnId: h.turnId,
      driverId: h.driverId,
      title: h.sessionTitle,
      snippet: h.snippetText,
    }));
  }

  searchSessionFtsV2(opts: {
    q: string;
    workspaceId?: string;
    driverId?: string;
    fromTs?: number;
    toTs?: number;
    limit?: number;
    offset?: number;
    forceLikeFallback?: boolean;
  }): { hits: SessionSearchHit[]; fallbackUsed: boolean } {
    const rawQuery = opts.q.trim();
    if (!rawQuery) return { hits: [], fallbackUsed: false };

    const limit = Math.min(100, Math.max(1, opts.limit ?? 25));
    const offset = Math.max(0, opts.offset ?? 0);
    const terms = extractSearchTerms(rawQuery);
    const ftsQuery = buildSafeFts5Query(rawQuery);

    const buildFilterClauses = (alias: { session: string; item: string; ftsDriverExpr: string }) => {
      const clauses: string[] = [];
      const params: (string | number)[] = [];
      if (opts.workspaceId) {
        clauses.push(`${alias.session}.workspace_id = ?`);
        params.push(opts.workspaceId);
      }
      if (opts.driverId) {
        clauses.push(`(${alias.ftsDriverExpr} = ? OR ${alias.session}.harness_kind = ? OR ${alias.session}.harness_id = ?)`);
        params.push(opts.driverId, opts.driverId, opts.driverId);
      }
      if (typeof opts.fromTs === 'number' && Number.isFinite(opts.fromTs)) {
        clauses.push(`COALESCE(${alias.item}.created_at, ${alias.session}.updated_at) >= ?`);
        params.push(opts.fromTs);
      }
      if (typeof opts.toTs === 'number' && Number.isFinite(opts.toTs)) {
        clauses.push(`COALESCE(${alias.item}.created_at, ${alias.session}.updated_at) <= ?`);
        params.push(opts.toTs);
      }
      return { clauses, params };
    };

    const runLikeFallback = (): SessionSearchHit[] => {
      const escapedPattern = `%${escapeLikePattern(rawQuery)}%`;
      const filter = buildFilterClauses({ session: 's', item: 'ti', ftsDriverExpr: 'ti.driver_id' });
      const whereParts = [
        "(ti.text_body LIKE ? ESCAPE '\\' OR ti.title LIKE ? ESCAPE '\\' OR s.title LIKE ? ESCAPE '\\')",
        ...filter.clauses,
      ];
      const rows = this.db
        .prepare(
          `SELECT ti.session_id, s.title AS session_title, s.workspace_id,
                  COALESCE(ti.turn_id, '') AS turn_id, ti.seq AS turn_seq,
                  ti.item_id, ti.block_type, ti.text_body AS body, ti.driver_id,
                  ti.created_at
           FROM session_turn_items ti
           JOIN sessions s ON s.id = ti.session_id
           WHERE ${whereParts.join(' AND ')}
           ORDER BY ti.created_at DESC
           LIMIT ? OFFSET ?`,
        )
        .all(escapedPattern, escapedPattern, escapedPattern, ...filter.params, limit, offset) as unknown as Array<{
        session_id: string;
        session_title: string;
        workspace_id: string;
        turn_id: string;
        turn_seq: number;
        item_id: string;
        block_type: string;
        body: string;
        driver_id: string;
        created_at: number;
      }>;
      return rows.map((row) => {
        const snippet = buildSafeHighlightedSnippet(row.body || row.session_title, terms);
        return {
          sessionId: row.session_id,
          sessionTitle: row.session_title,
          workspaceId: row.workspace_id,
          turnId: row.turn_id,
          turnSeq: row.turn_seq ?? 0,
          itemId: row.item_id,
          blockType: row.block_type || 'assistant_text',
          snippetText: snippet.text,
          snippetHtmlSafe: snippet.htmlSafe,
          highlights: snippet.highlights,
          driverId: row.driver_id,
          createdAt: row.created_at,
        };
      });
    };

    if (opts.forceLikeFallback || !ftsQuery) {
      return { hits: runLikeFallback(), fallbackUsed: true };
    }

    try {
      const filter = buildFilterClauses({ session: 's', item: 'ti', ftsDriverExpr: 'f.driver_id' });
      const whereParts = ['session_search_fts MATCH ?', ...filter.clauses];
      const rows = this.db
        .prepare(
          `SELECT f.session_id,
                  COALESCE(s.title, f.title) AS session_title,
                  COALESCE(s.workspace_id, '') AS workspace_id,
                  f.turn_id,
                  COALESCE(ti.seq, 0) AS turn_seq,
                  f.item_id,
                  COALESCE(ti.block_type, 'assistant_text') AS block_type,
                  f.body,
                  f.driver_id,
                  COALESCE(ti.created_at, s.updated_at, 0) AS created_at
           FROM session_search_fts f
           LEFT JOIN sessions s ON s.id = f.session_id
           LEFT JOIN session_turn_items ti ON ti.item_id = f.item_id
           WHERE ${whereParts.join(' AND ')}
           ORDER BY bm25(session_search_fts) ASC, created_at DESC
           LIMIT ? OFFSET ?`,
        )
        .all(ftsQuery, ...filter.params, limit, offset) as unknown as Array<{
        session_id: string;
        session_title: string;
        workspace_id: string;
        turn_id: string;
        turn_seq: number;
        item_id: string;
        block_type: string;
        body: string;
        driver_id: string;
        created_at: number;
      }>;

      if (rows.length === 0 && /[\u4e00-\u9fff]/.test(rawQuery)) {
        // SQLite default unicode61 tokenizer treats contiguous CJK runs as single tokens;
        // fall back cleanly to parameterized LIKE so substring CJK searches always work.
        const likeHits = runLikeFallback();
        if (likeHits.length > 0) {
          return { hits: likeHits, fallbackUsed: true };
        }
      }

      const hits: SessionSearchHit[] = rows.map((row) => {
        const snippet = buildSafeHighlightedSnippet(row.body || row.session_title, terms);
        return {
          sessionId: row.session_id,
          sessionTitle: row.session_title,
          workspaceId: row.workspace_id,
          turnId: row.turn_id,
          turnSeq: row.turn_seq ?? 0,
          itemId: row.item_id,
          blockType: row.block_type || 'assistant_text',
          snippetText: snippet.text,
          snippetHtmlSafe: snippet.htmlSafe,
          highlights: snippet.highlights,
          driverId: row.driver_id,
          createdAt: row.created_at,
        };
      });
      return { hits, fallbackUsed: false };
    } catch {
      return { hits: runLikeFallback(), fallbackUsed: true };
    }
  }

  getSqlTransactionAccess(): SqlTransactionAccess {
    return this.kernelDb.getSqlTransactionAccess();
  }

  upsertResourceOwner = (...args: Parameters<KernelDatabase['upsertResourceOwner']>) =>
    this.kernelDb.upsertResourceOwner(...args);
  getResourceOwner = (...args: Parameters<KernelDatabase['getResourceOwner']>) =>
    this.kernelDb.getResourceOwner(...args);
  deleteResourceOwner = (...args: Parameters<KernelDatabase['deleteResourceOwner']>) =>
    this.kernelDb.deleteResourceOwner(...args);
  listResourceOwners = (...args: Parameters<KernelDatabase['listResourceOwners']>) =>
    this.kernelDb.listResourceOwners(...args);

  getSessionTurnReceipt = (...args: Parameters<SessionDataRepository['getSessionTurnReceipt']>) =>
    this.sessionDataRepo.getSessionTurnReceipt(...args);
  upsertSessionTurnReceipt = (...args: Parameters<SessionDataRepository['upsertSessionTurnReceipt']>) =>
    this.sessionDataRepo.upsertSessionTurnReceipt(...args);
  updateSessionTurnReceiptStatus = (...args: Parameters<SessionDataRepository['updateSessionTurnReceiptStatus']>) =>
    this.sessionDataRepo.updateSessionTurnReceiptStatus(...args);
}

export function escapeFts5Query(raw: string): string {
  return buildSafeFts5Query(raw);
}

function buildSafeFts5Query(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  // Split on whitespace & FTS5 syntax punctuation so -, ", *, NEAR, NOT, AND, OR, :, ^, () cannot break FTS5 MATCH
  const tokens = trimmed
    .replace(/["*^():+~]/g, ' ')
    .split(/\s+/)
    .map((tok) => tok.replace(/^-+/, '').trim())
    .filter((tok) => tok.length > 0);
  if (tokens.length === 0) return '';
  return tokens.map((tok) => `"${tok.replace(/"/g, '""')}"`).join(' ');
}

function extractSearchTerms(raw: string): string[] {
  const stripped = raw
    .replace(/["*^():+~]/g, ' ')
    .split(/\s+/)
    .map((tok) => tok.replace(/^-+/, '').trim())
    .filter((tok) => tok.length > 0);
  const unique = [...new Set(stripped.length > 0 ? stripped : [raw.trim()].filter(Boolean))];
  return unique.sort((a, b) => b.length - a.length);
}

function escapeLikePattern(raw: string): string {
  return raw.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

export function escapeHtml(input: string): string {
  return input
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function buildSafeHighlightedSnippet(
  body: string,
  terms: string[],
  windowChars = 160,
): { text: string; htmlSafe: string; highlights: Array<{ start: number; end: number }> } {
  const normalized = body.replace(/\s+/g, ' ').trim();
  if (!normalized) return { text: '', htmlSafe: '', highlights: [] };

  const lower = normalized.toLowerCase();
  let firstMatch = -1;
  for (const term of terms) {
    const idx = lower.indexOf(term.toLowerCase());
    if (idx >= 0 && (firstMatch < 0 || idx < firstMatch)) {
      firstMatch = idx;
    }
  }

  let start = 0;
  let end = Math.min(normalized.length, windowChars);
  if (firstMatch > 40) {
    start = Math.max(0, firstMatch - 40);
    end = Math.min(normalized.length, start + windowChars);
  }
  const prefix = start > 0 ? '...' : '';
  const suffix = end < normalized.length ? '...' : '';
  const snippetText = `${prefix}${normalized.slice(start, end)}${suffix}`;

  // Locate non-overlapping highlight spans inside snippetText
  const lowerSnippet = snippetText.toLowerCase();
  const spans: Array<{ start: number; end: number }> = [];
  for (const term of terms) {
    const needle = term.toLowerCase();
    if (!needle) continue;
    let pos = 0;
    while (pos < lowerSnippet.length) {
      const idx = lowerSnippet.indexOf(needle, pos);
      if (idx < 0) break;
      const spanEnd = idx + needle.length;
      const overlaps = spans.some((s) => !(spanEnd <= s.start || idx >= s.end));
      if (!overlaps) {
        spans.push({ start: idx, end: spanEnd });
      }
      pos = spanEnd;
    }
  }
  spans.sort((a, b) => a.start - b.start);

  // Build XSS-safe HTML string with <mark> only around matched ranges
  let cursor = 0;
  let html = '';
  for (const span of spans) {
    if (span.start > cursor) {
      html += escapeHtml(snippetText.slice(cursor, span.start));
    }
    html += `<mark>${escapeHtml(snippetText.slice(span.start, span.end))}</mark>`;
    cursor = span.end;
  }
  if (cursor < snippetText.length) {
    html += escapeHtml(snippetText.slice(cursor));
  }
  return { text: snippetText, htmlSafe: html, highlights: spans };
}

function safeJsonParse<T>(raw: string | null, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function mapTaskState(row: TaskStateRow): SessionTaskState {
  const failedAttempts = safeJsonParse<TaskFailedAttempt[]>(row.failed_attempts_json ?? null, []);
  return {
    sessionId: row.session_id,
    objective: row.objective ?? '',
    steps: safeJsonParse<TaskStep[]>(row.steps_json, []),
    decisions: safeJsonParse<string[]>(row.decisions_json, []),
    touchedFiles: safeJsonParse<string[]>(row.touched_files_json, []),
    verifications: safeJsonParse<TaskVerification[]>(row.verifications_json, []),
    blockers: safeJsonParse<string[]>(row.blockers_json, []),
    pinnedFacts: safeJsonParse<string[]>(row.pinned_facts_json, []),
    ...(failedAttempts.length > 0 ? { failedAttempts } : {}),
    rollingSummary: row.rolling_summary ?? '',
    summarizedUpToSeq: row.summarized_up_to_seq ?? 0,
    version: row.version ?? 1,
    ledgerFilePath: row.ledger_file_path ?? null,
    updatedAt: row.updated_at,
  };
}


function mapDevice(row: DeviceRow): PairedDevice {
  return {
    id: row.id,
    deviceName: row.device_name,
    platform: row.platform as 'android' | 'ios' | 'web',
    createdAt: row.created_at,
    lastSeenAt: row.last_seen_at,
    revokedAt: row.revoked_at,
  };
}

interface TurnItemRow {
  item_id: string;
  session_id: string;
  turn_id: string | null;
  seq: number;
  instance_id: string;
  driver_id: string;
  block_type: string;
  status: string;
  title: string;
  text_body: string;
  payload_json: string;
  output_omitted: number;
  omitted_bytes: number;
  raw_ref_json: string | null;
  created_at: number;
  updated_at: number;
}

interface EffectOutboxRow {
  effect_id: string;
  session_id: string;
  effect_type: string;
  durability: string;
  payload_json: string;
  status: string;
  attempts: number;
  last_error: string | null;
  created_at: number;
  updated_at: number;
}

interface HandoffRow {
  handoff_id: string;
  session_id: string;
  turn_id: string | null;
  from_instance_id: string | null;
  to_instance_id: string;
  mode: string;
  delivery_channel: string;
  delivery_status: string;
  covered_up_to_seq: number;
  estimated_chars: number;
  redacted_count: number;
  force_fresh_reason: string | null;
  snapshot_json: string;
  created_at: number;
  confirmed_at: number | null;
}

interface CheckpointRow {
  checkpoint_id: string;
  session_id: string;
  turn_seq: number;
  phase: string;
  git_ref: string;
  tree_sha: string;
  base_head_sha: string | null;
  files_changed: number;
  insertions: number;
  deletions: number;
  skipped_large_files_json: string;
  created_at: number;
}

function mapTurnItem(row: TurnItemRow): TurnBlockRecord {
  return {
    itemId: row.item_id,
    schemaVersion: 2,
    sessionId: row.session_id,
    turnId: row.turn_id,
    seq: row.seq,
    instanceId: row.instance_id,
    driverId: row.driver_id,
    blockType: row.block_type,
    status: row.status as TurnBlockStatus,
    title: row.title,
    textBody: row.text_body,
    payload: safeJsonParse<Record<string, unknown>>(row.payload_json, {}),
    outputOmitted: row.output_omitted === 1,
    omittedBytes: row.omitted_bytes ?? 0,
    rawRef: safeJsonParse<TurnBlockRecord['rawRef']>(row.raw_ref_json, null),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapOutboxRow(row: EffectOutboxRow): EffectOutboxRecord {
  return {
    effectId: row.effect_id,
    sessionId: row.session_id,
    effectType: row.effect_type,
    durability: row.durability as EffectOutboxDurability,
    payload: safeJsonParse<Record<string, unknown>>(row.payload_json, {}),
    status: row.status as EffectOutboxStatus,
    attempts: row.attempts,
    lastError: row.last_error,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapHandoffRow(row: HandoffRow): SessionHandoffRecord {
  return {
    handoffId: row.handoff_id,
    sessionId: row.session_id,
    turnId: row.turn_id,
    fromInstanceId: row.from_instance_id,
    toInstanceId: row.to_instance_id,
    mode: row.mode as SessionHandoffRecord['mode'],
    deliveryChannel: row.delivery_channel as SessionHandoffRecord['deliveryChannel'],
    deliveryStatus: row.delivery_status as HandoffDeliveryStatus,
    coveredUpToSeq: row.covered_up_to_seq,
    estimatedChars: row.estimated_chars,
    redactedCount: row.redacted_count,
    forceFreshReason: row.force_fresh_reason,
    snapshot: safeJsonParse<Record<string, unknown>>(row.snapshot_json, {}),
    createdAt: row.created_at,
    confirmedAt: row.confirmed_at,
  };
}

function mapCheckpointRow(row: CheckpointRow): SessionCheckpointRecord {
  return {
    checkpointId: row.checkpoint_id,
    sessionId: row.session_id,
    turnSeq: row.turn_seq,
    phase: row.phase as SessionCheckpointRecord['phase'],
    gitRef: row.git_ref,
    treeSha: row.tree_sha,
    baseHeadSha: row.base_head_sha,
    filesChanged: row.files_changed,
    insertions: row.insertions,
    deletions: row.deletions,
    skippedLargeFiles: safeJsonParse<string[]>(row.skipped_large_files_json, []),
    createdAt: row.created_at,
  };
}

function mapSubagentRunRow(row: SubagentRunRow): SubagentRunRecord {
  return {
    subagentId: row.subagent_id,
    cohortId: row.cohort_id,
    parentSessionId: row.parent_session_id,
    childSessionId: row.child_session_id,
    targetInstanceId: row.target_instance_id,
    targetDriverId: row.target_driver_id ?? undefined,
    roleTitle: row.role_title,
    prompt: row.prompt ?? '',
    isolation: row.isolation as SubagentIsolation,
    worktreePath: row.worktree_path,
    branchName: row.branch_name,
    baseBranch: row.base_branch,
    effectiveApprovalPolicy: row.effective_approval_policy as PermissionMode,
    requestedApprovalPolicy: (row.requested_approval_policy as PermissionMode | null) ?? null,
    depth: row.depth,
    timeoutMs: row.timeout_ms,
    failFast: row.fail_fast === 1,
    status: row.status as SubagentStatus,
    diffStat: row.diff_stat_json ? safeJsonParse<SubagentDiffStat | null>(row.diff_stat_json, null) : null,
    summary: row.summary,
    error: row.error,
    mergedAt: row.merged_at,
    mergedIntoBranch: row.merged_into_branch,
    worktreeCleaned: row.worktree_cleaned === 1,
    createdAt: row.created_at,
    finishedAt: row.finished_at,
  };
}

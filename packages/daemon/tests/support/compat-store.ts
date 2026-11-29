import type { DatabaseSync } from 'node:sqlite';
import {
  KernelDatabase,
  KERNEL_TABLES,
  type ResourceOwnerRecord,
  type SqlTransactionAccess,
  type SqlTransactionContext,
  type StoredPluginPermission,
} from '../../src/db/kernel-db.js';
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
} from '../../src/plugins/session-data-default/repository.js';
import { sessionDataMigration } from '../../src/plugins/session-data-default/persistence.js';
import { approvalCenterMigration, ApprovalRepository } from '../../src/plugins/requests-default/persistence.js';
import { sessionRuntimeMigration, RuntimeOutboxRepository } from '../../src/plugins/session-runtime-default/persistence.js';
import { agyNativeMigration, getNativeRuntimeSchemaStatus } from '../../src/plugins/harness-agy-default/persistence.js';
import { remoteMobileMigration } from '../../src/plugins/remote-mobile/persistence.js';
import { taskLedgerMigration, TaskLedgerRepository } from '../../src/plugins/task-ledger/persistence.js';
import { sessionHandoffMigration, HandoffRepository } from '../../src/plugins/session-handoff-default/persistence.js';
import { gitInspectorMigration, CheckpointRepository } from '../../src/plugins/git-inspector/persistence.js';
import { orchestratorMigration, OrchestratorRepository } from '../../src/plugins/orchestrator-default/persistence.js';
import {
  sessionSearchFtsMigration,
  SearchFtsRepository,
  escapeFts5Query,
  escapeHtml,
} from '../../src/plugins/session-search-fts/persistence.js';
import type { CanonicalEvent, DiscoveredCliSession, Session, Workspace } from '@harnessmate/protocol';

export {
  KernelDatabase,
  KERNEL_TABLES,
  escapeFts5Query,
  escapeHtml,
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

function runAllDomainMigrationsForCompatTests(kernelDb: KernelDatabase): void {
  kernelDb.runMigration(sessionDataMigration);
  kernelDb.runMigration(sessionRuntimeMigration);
  kernelDb.runMigration(approvalCenterMigration);
  kernelDb.runMigration(agyNativeMigration);
  kernelDb.runMigration(remoteMobileMigration);
  kernelDb.runMigration(taskLedgerMigration);
  kernelDb.runMigration(sessionHandoffMigration);
  kernelDb.runMigration(gitInspectorMigration);
  kernelDb.runMigration(orchestratorMigration);
  kernelDb.runMigration(sessionSearchFtsMigration);
}

/**
 * TEST-ONLY compatibility assembler over per-plugin repositories.
 * Production kernel and production plugins MUST NEVER import this file.
 */
export class HarnessMateStoreView {
  readonly kernelDb: KernelDatabase;
  protected readonly db: DatabaseSync;
  private readonly ownsKernelDb: boolean;
  private readonly sessionDataRepo: SessionDataRepository;
  private readonly taskLedgerRepo: TaskLedgerRepository;
  private readonly handoffRepo: HandoffRepository;
  private readonly checkpointRepo: CheckpointRepository;
  private readonly orchestratorRepo: OrchestratorRepository;

  constructor(dbPathOrKernel: string | KernelDatabase) {
    if (typeof dbPathOrKernel === 'string') {
      this.kernelDb = new KernelDatabase(dbPathOrKernel);
      this.ownsKernelDb = true;
    } else {
      this.kernelDb = dbPathOrKernel;
      this.ownsKernelDb = false;
    }
    this.db = this.kernelDb.getDatabaseSync();
    const sql = this.kernelDb.createScopedSqlResource(() => {});
    this.sessionDataRepo = new SessionDataRepository(sql);
    this.taskLedgerRepo = new TaskLedgerRepository(sql);
    this.handoffRepo = new HandoffRepository(sql);
    this.checkpointRepo = new CheckpointRepository(sql);
    this.orchestratorRepo = new OrchestratorRepository(sql);
  }

  static fromKernel(kernelDb: KernelDatabase): HarnessMateStoreView {
    return new HarnessMateStoreView(kernelDb);
  }

  isOpen(): boolean {
    return this.kernelDb.isOpen();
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

  // Workspaces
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

  // Sessions
  listSessions = (...args: Parameters<SessionDataRepository['listSessions']>) =>
    this.sessionDataRepo.listSessions(...args);
  getSession = (...args: Parameters<SessionDataRepository['getSession']>) =>
    this.sessionDataRepo.getSession(...args);
  createSession = (session: Session) => this.sessionDataRepo.createSession(session);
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
  ) => this.sessionDataRepo.importSession(session, source, sourcePath, events);
  updateSession = (...args: Parameters<SessionDataRepository['updateSession']>) =>
    this.sessionDataRepo.updateSession(...args);
  deleteSession = (id: string) => this.sessionDataRepo.deleteSession(id);
  updateSessionForkMeta = (...args: Parameters<SessionDataRepository['updateSessionForkMeta']>) =>
    this.sessionDataRepo.updateSessionForkMeta(...args);
  getUsageAggregatesByHarness = (...args: Parameters<SessionDataRepository['getUsageAggregatesByHarness']>) =>
    this.sessionDataRepo.getUsageAggregatesByHarness(...args);
  getUsageAggregatesByInstance = (...args: Parameters<SessionDataRepository['getUsageAggregatesByInstance']>) =>
    this.sessionDataRepo.getUsageAggregatesByInstance(...args);

  // Canonical Events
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

  // Kernel Permissions, KV & Bindings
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
  hasRunningSubagents = (...args: Parameters<OrchestratorRepository['hasRunningSubagents']>) =>
    this.orchestratorRepo.hasRunningSubagents(...args);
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

  // Session Harness Bindings
  listSessionBindings = (...args: Parameters<SessionDataRepository['listSessionBindings']>) =>
    this.sessionDataRepo.listSessionBindings(...args);
  getSessionBinding = (...args: Parameters<SessionDataRepository['getSessionBinding']>) =>
    this.sessionDataRepo.getSessionBinding(...args);
  upsertSessionBinding = (...args: Parameters<SessionDataRepository['upsertSessionBinding']>) =>
    this.sessionDataRepo.upsertSessionBinding(...args);
  setSessionBindingExact = (...args: Parameters<SessionDataRepository['setSessionBindingExact']>) =>
    this.sessionDataRepo.setSessionBindingExact(...args);

  // Task State Ledger
  getTaskState = (...args: Parameters<TaskLedgerRepository['getTaskState']>) =>
    this.taskLedgerRepo.getTaskState(...args);
  upsertTaskState = (...args: Parameters<TaskLedgerRepository['upsertTaskState']>) =>
    this.taskLedgerRepo.upsertTaskState(...args);

  // Turn Items, Change Log & Session Runs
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

  // Handoffs, Checkpoints & Subagents
  createHandoffRecord = (...args: Parameters<HandoffRepository['createHandoffRecord']>) =>
    this.handoffRepo.createHandoffRecord(...args);
  updateHandoffDeliveryStatus = (...args: Parameters<HandoffRepository['updateHandoffDeliveryStatus']>) =>
    this.handoffRepo.updateHandoffDeliveryStatus(...args);
  getLatestHandoffRecord = (...args: Parameters<HandoffRepository['getLatestHandoffRecord']>) =>
    this.handoffRepo.getLatestHandoffRecord(...args);
  listHandoffRecords = (...args: Parameters<HandoffRepository['listHandoffRecords']>) =>
    this.handoffRepo.listHandoffRecords(...args);

  createCheckpointRecord = (...args: Parameters<CheckpointRepository['createCheckpointRecord']>) =>
    this.checkpointRepo.createCheckpointRecord(...args);
  listCheckpointRecords = (...args: Parameters<CheckpointRepository['listCheckpointRecords']>) =>
    this.checkpointRepo.listCheckpointRecords(...args);
  getCheckpointRecord = (...args: Parameters<CheckpointRepository['getCheckpointRecord']>) =>
    this.checkpointRepo.getCheckpointRecord(...args);
  deleteCheckpointRecords = (...args: Parameters<CheckpointRepository['deleteCheckpointRecords']>) =>
    this.checkpointRepo.deleteCheckpointRecords(...args);

  createSubagentRun = (...args: Parameters<OrchestratorRepository['createSubagentRun']>) =>
    this.orchestratorRepo.createSubagentRun(...args);
  getSubagentRun = (...args: Parameters<OrchestratorRepository['getSubagentRun']>) =>
    this.orchestratorRepo.getSubagentRun(...args);
  getSubagentRunByChildSession = (...args: Parameters<OrchestratorRepository['getSubagentRunByChildSession']>) =>
    this.orchestratorRepo.getSubagentRunByChildSession(...args);
  listSubagentRuns = (...args: Parameters<OrchestratorRepository['listSubagentRuns']>) =>
    this.orchestratorRepo.listSubagentRuns(...args);
  updateSubagentRun = (...args: Parameters<OrchestratorRepository['updateSubagentRun']>) =>
    this.orchestratorRepo.updateSubagentRun(...args);
  settleActiveSubagentRuns = (...args: Parameters<OrchestratorRepository['settleActiveSubagentRuns']>) =>
    this.orchestratorRepo.settleActiveSubagentRuns(...args);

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

/**
 * TEST-ONLY composite store for standalone unit tests that inspect SQLite domain tables directly.
 */
export class HarnessMateStore extends HarnessMateStoreView {
  private readonly testApprovalRepo: ApprovalRepository;
  private readonly testOutboxRepo: RuntimeOutboxRepository;
  private readonly testDataRepo: SessionDataRepository;
  private readonly testSearchRepo: SearchFtsRepository;

  constructor(dbPathOrKernel: string | KernelDatabase, opts?: { runDomainMigrations?: boolean }) {
    super(dbPathOrKernel);
    const shouldMigrateDomains = opts?.runDomainMigrations ?? (typeof dbPathOrKernel === 'string');
    if (shouldMigrateDomains) {
      runAllDomainMigrationsForCompatTests(this.kernelDb);
    }
    const sql = this.kernelDb.createScopedSqlResource(() => {});
    this.testApprovalRepo = new ApprovalRepository(sql);
    this.testOutboxRepo = new RuntimeOutboxRepository(sql);
    this.testDataRepo = new SessionDataRepository(sql);
    this.testSearchRepo = new SearchFtsRepository(sql);
  }

  static override fromKernel(kernelDb: KernelDatabase): HarnessMateStore {
    return new HarnessMateStore(kernelDb, { runDomainMigrations: false });
  }

  createApproval = (...args: Parameters<ApprovalRepository['createApproval']>) =>
    this.testApprovalRepo.createApproval(...args);
  getApproval = (...args: Parameters<ApprovalRepository['getApproval']>) =>
    this.testApprovalRepo.getApproval(...args);
  listPendingApprovals = (...args: Parameters<ApprovalRepository['listPendingApprovals']>) =>
    this.testApprovalRepo.listPendingApprovals(...args);
  listApprovals = (...args: Parameters<ApprovalRepository['listApprovals']>) =>
    this.testApprovalRepo.listApprovals(...args);
  addApprovalAnnotation = (...args: Parameters<ApprovalRepository['addApprovalAnnotation']>) =>
    this.testApprovalRepo.addApprovalAnnotation(...args);
  setApprovalAnnotationsAndRisk = (...args: Parameters<ApprovalRepository['setApprovalAnnotationsAndRisk']>) =>
    this.testApprovalRepo.setApprovalAnnotationsAndRisk(...args);
  resolveApprovalIfPending = (...args: Parameters<ApprovalRepository['resolveApprovalIfPending']>) =>
    this.testApprovalRepo.resolveApprovalIfPending(...args);
  cancelPendingApprovals = (...args: Parameters<ApprovalRepository['cancelPendingApprovals']>) =>
    this.testApprovalRepo.cancelPendingApprovals(...args);
  expirePendingApprovals = (...args: Parameters<ApprovalRepository['expirePendingApprovals']>) =>
    this.testApprovalRepo.expirePendingApprovals(...args);
  expireApprovalIfPending = (...args: Parameters<ApprovalRepository['expireApprovalIfPending']>) =>
    this.testApprovalRepo.expireApprovalIfPending(...args);
  listUnpublishedExpiredApprovals = (...args: Parameters<ApprovalRepository['listUnpublishedExpiredApprovals']>) =>
    this.testApprovalRepo.listUnpublishedExpiredApprovals(...args);

  recordCommandReceipt = (...args: Parameters<RuntimeOutboxRepository['recordCommandReceipt']>) =>
    this.testOutboxRepo.recordCommandReceipt(...args);
  getCommandReceiptByKey = (...args: Parameters<RuntimeOutboxRepository['getCommandReceiptByKey']>) =>
    this.testOutboxRepo.getCommandReceiptByKey(...args);
  enqueueOutboxEffect = (...args: Parameters<RuntimeOutboxRepository['enqueueOutboxEffect']>) =>
    this.testOutboxRepo.enqueueOutboxEffect(...args);
  claimPendingOutboxEffects = (...args: Parameters<RuntimeOutboxRepository['claimPendingOutboxEffects']>) =>
    this.testOutboxRepo.claimPendingOutboxEffects(...args);
  completeOutboxEffect = (...args: Parameters<RuntimeOutboxRepository['completeOutboxEffect']>) =>
    this.testOutboxRepo.completeOutboxEffect(...args);
  failOutboxEffect = (...args: Parameters<RuntimeOutboxRepository['failOutboxEffect']>) =>
    this.testOutboxRepo.failOutboxEffect(...args);
  listOutboxEffects = (...args: Parameters<RuntimeOutboxRepository['listOutboxEffects']>) =>
    this.testOutboxRepo.listOutboxEffects(...args);

  indexSearchItem = (...args: Parameters<SearchFtsRepository['indexSearchItem']>) =>
    this.testSearchRepo.indexSearchItem(...args);
  deleteSessionSearchIndex = (...args: Parameters<SearchFtsRepository['deleteSessionSearchIndex']>) =>
    this.testSearchRepo.deleteSessionSearchIndex(...args);
  searchSessionFts = (...args: Parameters<SearchFtsRepository['searchSessionFts']>) =>
    this.testSearchRepo.searchSessionFts(...args);
  searchSessionFtsV2 = (...args: Parameters<SearchFtsRepository['searchSessionFtsV2']>) =>
    this.testSearchRepo.searchSessionFtsV2(...args);

  getNativeRuntimeSchemaStatus = () =>
    getNativeRuntimeSchemaStatus(this.kernelDb);

  recoverCrashStateOnStartup() {
    const data = this.testDataRepo.recoverCrashState();
    const outbox = this.testOutboxRepo.recoverCrashState();
    const settledSubagents = this.settleActiveSubagentRuns(
      'Daemon restarted; subagent stopped and worktree preserved',
    ).length;
    return {
      settledRuns: data.recoveredRuns,
      settledItems: data.recoveredItems,
      cancelledProcessBoundEffects: outbox.cancelledProcessBoundEffects,
      requeuedReplaySafeEffects: outbox.requeuedReplaySafeEffects,
      expiredApprovals: 0,
      settledSubagents,
    };
  }
}

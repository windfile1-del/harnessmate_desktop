import { approvalCenterMigration, ApprovalRepository } from '../plugins/requests-default/persistence.js';
import { sessionDataMigration } from '../plugins/session-data-default/persistence.js';
import { SessionDataRepository } from '../plugins/session-data-default/repository.js';
import { sessionRuntimeMigration, RuntimeOutboxRepository } from '../plugins/session-runtime-default/persistence.js';
import { agyNativeMigration } from '../plugins/harness-agy-default/persistence.js';
import { remoteMobileMigration } from '../plugins/remote-mobile/persistence.js';
import { taskLedgerMigration } from '../plugins/task-ledger/persistence.js';
import { sessionHandoffMigration } from '../plugins/session-handoff-default/persistence.js';
import { gitInspectorMigration } from '../plugins/git-inspector/persistence.js';
import { orchestratorMigration } from '../plugins/orchestrator-default/persistence.js';
import {
  sessionSearchFtsMigration,
  SearchFtsRepository,
  escapeFts5Query,
  escapeHtml,
} from '../plugins/session-search-fts/persistence.js';
export { escapeFts5Query, escapeHtml };
import { KernelDatabase } from './kernel-db.js';
import { HarnessMateStoreView } from './sqlite-view.js';

export * from './sqlite-view.js';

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
 * Compatibility subclass for standalone unit tests that construct `new HarnessMateStore(dbPath)`
 * directly without booting the plugin host. Production kernel code uses `KernelDatabase` +
 * `HarnessMateStoreView.fromKernel(kernelDb)` (zero domain DDL/imports).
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

  // Test-only compat delegates (approvals belong to hm.plugin.requests-default / ApprovalRepository)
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

  // Test-only compat delegates (outbox/receipts belong to hm.plugin.session-runtime-default / RuntimeOutboxRepository)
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

  // Test-only compat delegates (FTS belongs to hm.plugin.session-search-fts / SearchFtsRepository)
  indexSearchItem = (...args: Parameters<SearchFtsRepository['indexSearchItem']>) =>
    this.testSearchRepo.indexSearchItem(...args);
  deleteSessionSearchIndex = (...args: Parameters<SearchFtsRepository['deleteSessionSearchIndex']>) =>
    this.testSearchRepo.deleteSessionSearchIndex(...args);
  searchSessionFts = (...args: Parameters<SearchFtsRepository['searchSessionFts']>) =>
    this.testSearchRepo.searchSessionFts(...args);
  searchSessionFtsV2 = (...args: Parameters<SearchFtsRepository['searchSessionFtsV2']>) =>
    this.testSearchRepo.searchSessionFtsV2(...args);

  /** Test-only composite helper (production runs per-plugin recovery in each domain plugin). */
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

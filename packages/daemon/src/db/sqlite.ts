import { initializeApprovalSchema } from '../plugins/requests-default/persistence.js';
import { sessionDataMigration } from '../plugins/session-data-default/persistence.js';
import { sessionRuntimeMigration } from '../plugins/session-runtime-default/persistence.js';
import { agyNativeMigration } from '../plugins/harness-agy-default/persistence.js';
import { remoteMobileMigration } from '../plugins/remote-mobile/persistence.js';
import { taskLedgerMigration } from '../plugins/task-ledger/persistence.js';
import { sessionHandoffMigration } from '../plugins/session-handoff-default/persistence.js';
import { gitInspectorMigration } from '../plugins/git-inspector/persistence.js';
import { orchestratorMigration } from '../plugins/orchestrator-default/persistence.js';
import { sessionSearchFtsMigration } from '../plugins/session-search-fts/persistence.js';
import { KernelDatabase } from './kernel-db.js';
import { HarnessMateStoreView } from './sqlite-view.js';

export * from './sqlite-view.js';

function runAllDomainMigrationsForCompatTests(kernelDb: KernelDatabase): void {
  const db = kernelDb.getDatabaseSync();
  kernelDb.runMigration(sessionDataMigration);
  kernelDb.runMigration(sessionRuntimeMigration);
  kernelDb.runMigration({
    component: 'approval-center',
    targetVersion: 1,
    up: () => initializeApprovalSchema(db),
  });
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
  constructor(dbPathOrKernel: string | KernelDatabase, opts?: { runDomainMigrations?: boolean }) {
    super(dbPathOrKernel);
    const shouldMigrateDomains = opts?.runDomainMigrations ?? (typeof dbPathOrKernel === 'string');
    if (shouldMigrateDomains) {
      runAllDomainMigrationsForCompatTests(this.kernelDb);
    }
  }

  static override fromKernel(kernelDb: KernelDatabase): HarnessMateStore {
    return new HarnessMateStore(kernelDb, { runDomainMigrations: false });
  }
}

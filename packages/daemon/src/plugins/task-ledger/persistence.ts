import type { PluginSqlMigrationSpecV1, PluginSqlTxV1 } from '@harnessmate/plugin-api';

export const TASK_LEDGER_SCHEMA_COMPONENT = 'task-ledger';
export const TASK_LEDGER_SCHEMA_VERSION = 1;

export function initializeTaskLedgerSchema(tx: PluginSqlTxV1): void {
  tx.exec(`
    CREATE TABLE IF NOT EXISTS session_task_state (
      session_id TEXT PRIMARY KEY,
      objective TEXT NOT NULL DEFAULT '',
      steps_json TEXT NOT NULL DEFAULT '[]',
      decisions_json TEXT NOT NULL DEFAULT '[]',
      touched_files_json TEXT NOT NULL DEFAULT '[]',
      verifications_json TEXT NOT NULL DEFAULT '[]',
      blockers_json TEXT NOT NULL DEFAULT '[]',
      pinned_facts_json TEXT NOT NULL DEFAULT '[]',
      failed_attempts_json TEXT NOT NULL DEFAULT '[]',
      rolling_summary TEXT NOT NULL DEFAULT '',
      summarized_up_to_seq INTEGER NOT NULL DEFAULT 0,
      version INTEGER NOT NULL DEFAULT 1,
      ledger_file_path TEXT,
      updated_at INTEGER NOT NULL
    );
  `);

  const taskCols = new Set(
    tx.query<{ name: string }>('PRAGMA table_info(session_task_state)').map((c) => c.name),
  );
  if (!taskCols.has('failed_attempts_json')) {
    tx.exec("ALTER TABLE session_task_state ADD COLUMN failed_attempts_json TEXT NOT NULL DEFAULT '[]';");
  }

  const taskTableSql = tx.get<{ sql?: string }>(
    "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'session_task_state'",
  )?.sql;
  if (taskTableSql && /REFERENCES\s+sessions/i.test(taskTableSql)) {
    tx.exec(`
      CREATE TABLE session_task_state_v2 (
        session_id TEXT PRIMARY KEY,
        objective TEXT NOT NULL DEFAULT '',
        steps_json TEXT NOT NULL DEFAULT '[]',
        decisions_json TEXT NOT NULL DEFAULT '[]',
        touched_files_json TEXT NOT NULL DEFAULT '[]',
        verifications_json TEXT NOT NULL DEFAULT '[]',
        blockers_json TEXT NOT NULL DEFAULT '[]',
        pinned_facts_json TEXT NOT NULL DEFAULT '[]',
        failed_attempts_json TEXT NOT NULL DEFAULT '[]',
        rolling_summary TEXT NOT NULL DEFAULT '',
        summarized_up_to_seq INTEGER NOT NULL DEFAULT 0,
        version INTEGER NOT NULL DEFAULT 1,
        ledger_file_path TEXT,
        updated_at INTEGER NOT NULL
      );
      INSERT INTO session_task_state_v2 (
        session_id, objective, steps_json, decisions_json, touched_files_json,
        verifications_json, blockers_json, pinned_facts_json, failed_attempts_json,
        rolling_summary, summarized_up_to_seq, version, ledger_file_path, updated_at
      )
      SELECT
        session_id, objective, steps_json, decisions_json, touched_files_json,
        verifications_json, blockers_json, pinned_facts_json, failed_attempts_json,
        rolling_summary, summarized_up_to_seq, version, ledger_file_path, updated_at
      FROM session_task_state;
      DROP TABLE session_task_state;
      ALTER TABLE session_task_state_v2 RENAME TO session_task_state;
    `);
  }

  // Idempotent backfill for existing sessions if sessions table exists
  if (tx.tableExists('sessions')) {
    const legacyRows = tx.query<{ id: string; title: string; updated_at: number }>(
      'SELECT id, title, updated_at FROM sessions',
    );
    for (const s of legacyRows) {
      const hasTask = tx.get('SELECT 1 FROM session_task_state WHERE session_id = ?', [s.id]);
      if (!hasTask) {
        tx.run(
          `INSERT INTO session_task_state (
            session_id, objective, steps_json, decisions_json, touched_files_json,
            verifications_json, blockers_json, pinned_facts_json,
            rolling_summary, summarized_up_to_seq, version, ledger_file_path, updated_at
          ) VALUES (?, ?, '[]', '[]', '[]', '[]', '[]', '[]', '', 0, 1, NULL, ?)`,
          [s.id, s.title || '', s.updated_at || Date.now()],
        );
      }
    }
  }
}

export const taskLedgerMigration: PluginSqlMigrationSpecV1 = {
  component: TASK_LEDGER_SCHEMA_COMPONENT,
  targetVersion: TASK_LEDGER_SCHEMA_VERSION,
  up(tx) {
    initializeTaskLedgerSchema(tx);
  },
};

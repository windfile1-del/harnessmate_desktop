import type { PluginSqlMigrationSpecV1, PluginSqlResourceV1, PluginSqlTxV1 } from '@harnessmate/plugin-api';
import type {
  SessionTaskState,
  TaskFailedAttempt,
  TaskStep,
  TaskVerification,
} from '@harnessmate/protocol';

export const TASK_LEDGER_SCHEMA_COMPONENT = 'task-ledger';
export const TASK_LEDGER_SCHEMA_VERSION = 1;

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

function safeJsonParse<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function mapTaskState(row: TaskStateRow): SessionTaskState {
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

/**
 * Domain repository owned by `core.task-ledger` for `session_task_state`.
 */
export class TaskLedgerRepository {
  constructor(private readonly db: PluginSqlResourceV1) {}

  ensureMigrated(): void {
    this.db.runMigration(taskLedgerMigration);
  }

  getTaskState(sessionId: string): SessionTaskState | null {
    return this.db.runRead((tx) => {
      if (!this.db.tableExists('session_task_state')) return null;
      const row = tx.get<TaskStateRow>('SELECT * FROM session_task_state WHERE session_id = ?', [sessionId]);
      return row ? mapTaskState(row) : null;
    });
  }

  upsertTaskState(state: SessionTaskState): SessionTaskState {
    return this.db.runImmediate((tx) => {
      tx.run(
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
        [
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
        ],
      );
      const row = tx.get<TaskStateRow>('SELECT * FROM session_task_state WHERE session_id = ?', [state.sessionId]);
      return mapTaskState(row!);
    });
  }

  deleteTaskState(sessionId: string): boolean {
    return this.db.runImmediate((tx) => {
      if (!this.db.tableExists('session_task_state')) return false;
      return tx.run('DELETE FROM session_task_state WHERE session_id = ?', [sessionId]).changes > 0;
    });
  }
}

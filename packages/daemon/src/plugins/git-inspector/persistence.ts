import type { PluginSqlMigrationSpecV1, PluginSqlResourceV1, PluginSqlTxV1 } from '@harnessmate/plugin-api';
import type { SessionCheckpointRecord } from '@harnessmate/protocol';

export const GIT_INSPECTOR_SCHEMA_COMPONENT = 'git-inspector';
export const GIT_INSPECTOR_SCHEMA_VERSION = 1;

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

function safeJsonParse<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function mapCheckpointRow(row: CheckpointRow): SessionCheckpointRecord {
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

export function initializeGitInspectorSchema(tx: PluginSqlTxV1): void {
  tx.exec(`
    CREATE TABLE IF NOT EXISTS session_checkpoints (
      checkpoint_id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      turn_seq INTEGER NOT NULL,
      phase TEXT NOT NULL,
      git_ref TEXT NOT NULL,
      tree_sha TEXT NOT NULL,
      base_head_sha TEXT,
      files_changed INTEGER NOT NULL DEFAULT 0,
      insertions INTEGER NOT NULL DEFAULT 0,
      deletions INTEGER NOT NULL DEFAULT 0,
      skipped_large_files_json TEXT NOT NULL DEFAULT '[]',
      created_at INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_session_checkpoints_session_turn
      ON session_checkpoints(session_id, turn_seq DESC);
  `);
}

export const gitInspectorMigration: PluginSqlMigrationSpecV1 = {
  component: GIT_INSPECTOR_SCHEMA_COMPONENT,
  targetVersion: GIT_INSPECTOR_SCHEMA_VERSION,
  up(tx) {
    initializeGitInspectorSchema(tx);
  },
};

/**
 * Domain repository owned by `core.git-inspector` for `session_checkpoints`.
 */
export class CheckpointRepository {
  constructor(private readonly db: PluginSqlResourceV1) {}

  ensureMigrated(): void {
    this.db.runMigration(gitInspectorMigration);
  }

  createCheckpointRecord(record: SessionCheckpointRecord): SessionCheckpointRecord {
    return this.db.runImmediate((tx) => {
      tx.run(
        `INSERT INTO session_checkpoints (
          checkpoint_id, session_id, turn_seq, phase, git_ref, tree_sha, base_head_sha,
          files_changed, insertions, deletions, skipped_large_files_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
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
        ],
      );
      return record;
    });
  }

  listCheckpointRecords(sessionId: string, limit = 100): SessionCheckpointRecord[] {
    return this.db.runRead((tx) => {
      if (!this.db.tableExists('session_checkpoints')) return [];
      const rows = tx.query<CheckpointRow>(
        'SELECT * FROM session_checkpoints WHERE session_id = ? ORDER BY turn_seq DESC, created_at DESC LIMIT ?',
        [sessionId, limit],
      );
      return rows.map(mapCheckpointRow);
    });
  }

  getCheckpointRecord(checkpointId: string): SessionCheckpointRecord | null {
    return this.db.runRead((tx) => {
      if (!this.db.tableExists('session_checkpoints')) return null;
      const row = tx.get<CheckpointRow>('SELECT * FROM session_checkpoints WHERE checkpoint_id = ?', [checkpointId]);
      return row ? mapCheckpointRow(row) : null;
    });
  }

  deleteCheckpointRecords(sessionId: string, checkpointIds?: string[]): number {
    return this.db.runImmediate((tx) => {
      if (!this.db.tableExists('session_checkpoints')) return 0;
      if (checkpointIds && checkpointIds.length > 0) {
        const placeholders = checkpointIds.map(() => '?').join(', ');
        return tx.run(
          `DELETE FROM session_checkpoints WHERE session_id = ? AND checkpoint_id IN (${placeholders})`,
          [sessionId, ...checkpointIds],
        ).changes;
      }
      return tx.run('DELETE FROM session_checkpoints WHERE session_id = ?', [sessionId]).changes;
    });
  }
}

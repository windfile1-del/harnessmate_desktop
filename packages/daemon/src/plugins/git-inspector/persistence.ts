import type { PluginSqlMigrationSpecV1, PluginSqlTxV1 } from '@harnessmate/plugin-api';

export const GIT_INSPECTOR_SCHEMA_COMPONENT = 'git-inspector';
export const GIT_INSPECTOR_SCHEMA_VERSION = 1;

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

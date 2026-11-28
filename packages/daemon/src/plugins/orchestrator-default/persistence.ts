import type { PluginSqlMigrationSpecV1, PluginSqlTxV1 } from '@harnessmate/plugin-api';

export const ORCHESTRATOR_SCHEMA_COMPONENT = 'multi-harness-orchestrator';
export const ORCHESTRATOR_SCHEMA_VERSION = 1;

export function initializeOrchestratorSchema(tx: PluginSqlTxV1): void {
  tx.exec(`
    CREATE TABLE IF NOT EXISTS subagent_runs (
      subagent_id TEXT PRIMARY KEY,
      cohort_id TEXT NOT NULL,
      parent_session_id TEXT NOT NULL,
      child_session_id TEXT NOT NULL,
      target_instance_id TEXT NOT NULL,
      target_driver_id TEXT,
      role_title TEXT NOT NULL,
      prompt TEXT NOT NULL DEFAULT '',
      isolation TEXT NOT NULL,
      worktree_path TEXT,
      branch_name TEXT,
      base_branch TEXT,
      effective_approval_policy TEXT NOT NULL,
      requested_approval_policy TEXT,
      depth INTEGER NOT NULL DEFAULT 1,
      timeout_ms INTEGER NOT NULL DEFAULT 900000,
      fail_fast INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL,
      diff_stat_json TEXT,
      summary TEXT,
      error TEXT,
      merged_at INTEGER,
      merged_into_branch TEXT,
      worktree_cleaned INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      finished_at INTEGER
    );

    CREATE INDEX IF NOT EXISTS idx_subagent_runs_parent
      ON subagent_runs(parent_session_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_subagent_runs_cohort
      ON subagent_runs(cohort_id, created_at ASC);
    CREATE INDEX IF NOT EXISTS idx_subagent_runs_child
      ON subagent_runs(child_session_id);
  `);

  const subagentTableSql = tx.get<{ sql?: string }>(
    "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'subagent_runs'",
  )?.sql;
  if (subagentTableSql && /REFERENCES\s+sessions/i.test(subagentTableSql)) {
    tx.exec(`
      CREATE TABLE subagent_runs_v2 (
        subagent_id TEXT PRIMARY KEY,
        cohort_id TEXT NOT NULL,
        parent_session_id TEXT NOT NULL,
        child_session_id TEXT NOT NULL,
        target_instance_id TEXT NOT NULL,
        target_driver_id TEXT,
        role_title TEXT NOT NULL,
        prompt TEXT NOT NULL DEFAULT '',
        isolation TEXT NOT NULL,
        worktree_path TEXT,
        branch_name TEXT,
        base_branch TEXT,
        effective_approval_policy TEXT NOT NULL,
        requested_approval_policy TEXT,
        depth INTEGER NOT NULL DEFAULT 1,
        timeout_ms INTEGER NOT NULL DEFAULT 900000,
        fail_fast INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL,
        diff_stat_json TEXT,
        summary TEXT,
        error TEXT,
        merged_at INTEGER,
        merged_into_branch TEXT,
        worktree_cleaned INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        finished_at INTEGER
      );
      INSERT INTO subagent_runs_v2 (
        subagent_id, cohort_id, parent_session_id, child_session_id,
        target_instance_id, target_driver_id, role_title, prompt,
        isolation, worktree_path, branch_name, base_branch,
        effective_approval_policy, requested_approval_policy, depth,
        timeout_ms, fail_fast, status, diff_stat_json, summary, error,
        merged_at, merged_into_branch, worktree_cleaned, created_at, finished_at
      )
      SELECT
        subagent_id, cohort_id, parent_session_id, child_session_id,
        target_instance_id, target_driver_id, role_title, prompt,
        isolation, worktree_path, branch_name, base_branch,
        effective_approval_policy, requested_approval_policy, depth,
        timeout_ms, fail_fast, status, diff_stat_json, summary, error,
        merged_at, merged_into_branch, worktree_cleaned, created_at, finished_at
      FROM subagent_runs;
      DROP TABLE subagent_runs;
      ALTER TABLE subagent_runs_v2 RENAME TO subagent_runs;
      CREATE INDEX IF NOT EXISTS idx_subagent_runs_parent
        ON subagent_runs(parent_session_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_subagent_runs_cohort
        ON subagent_runs(cohort_id, created_at ASC);
      CREATE INDEX IF NOT EXISTS idx_subagent_runs_child
        ON subagent_runs(child_session_id);
    `);
  }
}

export const orchestratorMigration: PluginSqlMigrationSpecV1 = {
  component: ORCHESTRATOR_SCHEMA_COMPONENT,
  targetVersion: ORCHESTRATOR_SCHEMA_VERSION,
  up(tx) {
    initializeOrchestratorSchema(tx);
  },
};

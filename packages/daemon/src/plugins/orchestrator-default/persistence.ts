import { PluginApiError, type PluginSqlMigrationSpecV1, type PluginSqlResourceV1, type PluginSqlTxV1 } from '@harnessmate/plugin-api';
import type {
  PermissionMode,
  SubagentDiffStat,
  SubagentIsolation,
  SubagentRunRecord,
  SubagentStatus,
} from '@harnessmate/protocol';

export const ORCHESTRATOR_SCHEMA_COMPONENT = 'multi-harness-orchestrator';
export const ORCHESTRATOR_SCHEMA_VERSION = 2;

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
  parent_continuation: 'auto' | 'manual';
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

function safeJsonParse<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function mapSubagentRunRow(row: SubagentRunRow): SubagentRunRecord {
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
    ...(row.parent_continuation === 'manual' ? { parentContinuation: 'manual' as const } : {}),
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
    // Legacy rows retain automatic continuation, including across upgrades.
    const columns = tx.query<{ name: string }>('PRAGMA table_info(subagent_runs)');
    if (!columns.some(column => column.name === 'parent_continuation')) {
      tx.exec("ALTER TABLE subagent_runs ADD COLUMN parent_continuation TEXT NOT NULL DEFAULT 'auto' CHECK (parent_continuation IN ('auto', 'manual'))");
    }
  },
};

/**
 * Domain repository owned by `hm.plugin.multi-harness-orchestrator` for `subagent_runs`.
 */
export class OrchestratorRepository {
  constructor(private readonly db: PluginSqlResourceV1) {}

  ensureMigrated(): void {
    this.db.runMigration(orchestratorMigration);
  }

  createSubagentRun(record: SubagentRunRecord): SubagentRunRecord {
    return this.db.runImmediate((tx) => {
      const mode = record.parentContinuation ?? 'auto';
      const conflicting = tx.get<{ parent_continuation: string }>(
        'SELECT parent_continuation FROM subagent_runs WHERE parent_session_id = ? AND cohort_id = ? AND parent_continuation <> ? LIMIT 1',
        [record.parentSessionId, record.cohortId, mode],
      );
      if (conflicting) throw new PluginApiError('E_CONFLICT', '并行批次的主会话继续方式不一致。');

      tx.run(
        `INSERT INTO subagent_runs (
          subagent_id, cohort_id, parent_session_id, child_session_id,
          target_instance_id, target_driver_id, role_title, prompt,
          isolation, worktree_path, branch_name, base_branch,
          effective_approval_policy, requested_approval_policy,
          depth, timeout_ms, fail_fast, parent_continuation, status,
          diff_stat_json, summary, error,
          merged_at, merged_into_branch, worktree_cleaned,
          created_at, finished_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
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
          mode,
          record.status,
          record.diffStat ? JSON.stringify(record.diffStat) : null,
          record.summary ?? null,
          record.error ?? null,
          record.mergedAt ?? null,
          record.mergedIntoBranch ?? null,
          record.worktreeCleaned ? 1 : 0,
          record.createdAt,
          record.finishedAt ?? null,
        ],
      );
      const row = tx.get<SubagentRunRow>('SELECT * FROM subagent_runs WHERE subagent_id = ?', [record.subagentId]);
      return mapSubagentRunRow(row!);
    });
  }

  getSubagentRun(subagentId: string): SubagentRunRecord | null {
    return this.db.runRead((tx) => {
      if (!this.db.tableExists('subagent_runs')) return null;
      const row = tx.get<SubagentRunRow>('SELECT * FROM subagent_runs WHERE subagent_id = ?', [subagentId]);
      return row ? mapSubagentRunRow(row) : null;
    });
  }

  getSubagentRunByChildSession(childSessionId: string): SubagentRunRecord | null {
    return this.db.runRead((tx) => {
      if (!this.db.tableExists('subagent_runs')) return null;
      const row = tx.get<SubagentRunRow>('SELECT * FROM subagent_runs WHERE child_session_id = ?', [childSessionId]);
      return row ? mapSubagentRunRow(row) : null;
    });
  }

  listSubagentRuns(filter?: {
    parentSessionId?: string;
    cohortId?: string;
    statuses?: SubagentStatus[];
    limit?: number;
  }): SubagentRunRecord[] {
    return this.db.runRead((tx) => {
      if (!this.db.tableExists('subagent_runs')) return [];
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
      const rows = tx.query<SubagentRunRow>(sql, params);
      return rows.map(mapSubagentRunRow);
    });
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
    return this.db.runImmediate((tx) => {
      const currentRow = tx.get<SubagentRunRow>('SELECT * FROM subagent_runs WHERE subagent_id = ?', [subagentId]);
      if (!currentRow) return null;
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
      if (fields.length === 0) return mapSubagentRunRow(currentRow);
      params.push(subagentId);
      tx.run(`UPDATE subagent_runs SET ${fields.join(', ')} WHERE subagent_id = ?`, params);
      const updated = tx.get<SubagentRunRow>('SELECT * FROM subagent_runs WHERE subagent_id = ?', [subagentId]);
      return updated ? mapSubagentRunRow(updated) : null;
    });
  }

  /**
   * Startup crash recovery scoped strictly to `subagent_runs`:
   * converges orphaned `queued`/`running`/`awaiting_approval` runs to `stopped`
   * while preserving `worktree_path` & `branch_name` for user inspection/cleanup.
   */
  settleActiveSubagentRuns(reason = 'Recovered on startup; worktree preserved'): SubagentRunRecord[] {
    return this.db.runImmediate((tx) => {
      if (!this.db.tableExists('subagent_runs')) return [];
      const active = tx.query<SubagentRunRow>(
        "SELECT * FROM subagent_runs WHERE status IN ('queued', 'running', 'awaiting_approval') ORDER BY created_at ASC",
      );
      if (active.length === 0) return [];
      const now = Date.now();
      tx.run(
        `UPDATE subagent_runs
         SET status = 'stopped',
             error = COALESCE(error, ?),
             finished_at = COALESCE(finished_at, ?)
         WHERE status IN ('queued', 'running', 'awaiting_approval')`,
        [reason, now],
      );
      return active
        .map((r) => tx.get<SubagentRunRow>('SELECT * FROM subagent_runs WHERE subagent_id = ?', [r.subagent_id]))
        .filter((r): r is SubagentRunRow => Boolean(r))
        .map(mapSubagentRunRow);
    });
  }

  hasRunningSubagents(sessionId: string): boolean {
    return this.db.runRead((tx) => {
      if (!this.db.tableExists('subagent_runs')) return false;
      return Boolean(
        tx.get(
          "SELECT 1 FROM subagent_runs WHERE parent_session_id = ? AND status IN ('running', 'awaiting_approval') LIMIT 1",
          [sessionId],
        ),
      );
    });
  }

  deleteSubagentRun(subagentId: string): boolean {
    return this.db.runImmediate((tx) => {
      if (!this.db.tableExists('subagent_runs')) return false;
      const res = tx.run('DELETE FROM subagent_runs WHERE subagent_id = ?', [subagentId]);
      return res.changes > 0;
    });
  }
}

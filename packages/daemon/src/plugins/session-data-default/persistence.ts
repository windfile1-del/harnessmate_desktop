import type { PluginSqlMigrationSpecV1, PluginSqlTxV1 } from '@harnessmate/plugin-api';

export const SESSION_DATA_SCHEMA_COMPONENT = 'session-data-default';
export const SESSION_DATA_SCHEMA_VERSION = 2;

function safeJsonParse<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function initializeSessionDataSchema(tx: PluginSqlTxV1): void {
  tx.exec(`
    CREATE TABLE IF NOT EXISTS workspaces (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      root_path TEXT NOT NULL UNIQUE,
      is_git_repo INTEGER NOT NULL DEFAULT 0,
      git_branch TEXT,
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
      harness_id TEXT NOT NULL,
      harness_kind TEXT NOT NULL,
      native_session_id TEXT,
      cwd TEXT NOT NULL,
      worktree_branch TEXT,
      title TEXT NOT NULL,
      status TEXT NOT NULL,
      model TEXT,
      actual_model TEXT,
      model_rerouted_reason TEXT,
      reasoning_effort TEXT,
      permission_mode TEXT NOT NULL,
      last_seq INTEGER NOT NULL DEFAULT 0,
      usage_json TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_sessions_workspace_updated
      ON sessions(workspace_id, updated_at DESC);

    CREATE TABLE IF NOT EXISTS native_history_imports (
      source TEXT NOT NULL,
      native_session_id TEXT NOT NULL,
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      source_path TEXT,
      PRIMARY KEY (source, native_session_id)
    );

    CREATE TABLE IF NOT EXISTS session_events (
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      seq INTEGER NOT NULL,
      type TEXT NOT NULL,
      turn_id TEXT,
      payload_json TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (session_id, seq)
    );

    CREATE INDEX IF NOT EXISTS idx_plugin_turn_events ON session_events(session_id, turn_id, seq)
      WHERE type IN ('turn.completed', 'turn.failed', 'turn.cancelled');
    CREATE INDEX IF NOT EXISTS idx_plugin_tool_events ON session_events(session_id, turn_id, seq)
      WHERE type IN ('tool.call.started', 'tool.call.completed');
    CREATE INDEX IF NOT EXISTS idx_approval_resolution_events
      ON session_events(session_id, json_extract(payload_json, '$.approvalId')) WHERE type = 'approval.resolved';

    CREATE TABLE IF NOT EXISTS session_harness_bindings (
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      harness_id TEXT NOT NULL,
      harness_kind TEXT NOT NULL,
      native_session_id TEXT,
      last_model TEXT,
      last_actual_model TEXT,
      last_effort TEXT,
      synced_up_to_seq INTEGER NOT NULL DEFAULT 0,
      driver_used TEXT,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (session_id, harness_id)
    );

    CREATE INDEX IF NOT EXISTS idx_bindings_session
      ON session_harness_bindings(session_id, updated_at DESC);

    CREATE TABLE IF NOT EXISTS session_runs (
      run_id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      turn_id TEXT NOT NULL,
      instance_id TEXT NOT NULL,
      driver_id TEXT NOT NULL,
      model TEXT,
      status TEXT NOT NULL,
      failure_class TEXT,
      usage_json TEXT,
      started_at INTEGER NOT NULL,
      ended_at INTEGER
    );

    CREATE INDEX IF NOT EXISTS idx_session_runs_session_started
      ON session_runs(session_id, started_at DESC);

    CREATE TABLE IF NOT EXISTS session_turn_items (
      item_id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      turn_id TEXT,
      seq INTEGER NOT NULL,
      instance_id TEXT NOT NULL,
      driver_id TEXT NOT NULL,
      block_type TEXT NOT NULL,
      status TEXT NOT NULL,
      title TEXT NOT NULL DEFAULT '',
      text_body TEXT NOT NULL DEFAULT '',
      payload_json TEXT NOT NULL DEFAULT '{}',
      output_omitted INTEGER NOT NULL DEFAULT 0,
      omitted_bytes INTEGER NOT NULL DEFAULT 0,
      raw_ref_json TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_turn_items_session_seq
      ON session_turn_items(session_id, seq ASC);
    CREATE INDEX IF NOT EXISTS idx_turn_items_session_turn
      ON session_turn_items(session_id, turn_id, seq ASC);

    CREATE TABLE IF NOT EXISTS command_receipts (
      receipt_id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      idempotency_key TEXT NOT NULL UNIQUE,
      command_type TEXT NOT NULL,
      status TEXT NOT NULL,
      result_json TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS history_import_mappings (
      source_id TEXT NOT NULL,
      native_session_id TEXT NOT NULL,
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      legacy_source TEXT,
      source_instance_id TEXT,
      source_path TEXT,
      harness_kind TEXT,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (source_id, native_session_id)
    );

    CREATE INDEX IF NOT EXISTS idx_history_import_mappings_session
      ON history_import_mappings(session_id);

    CREATE TABLE IF NOT EXISTS history_import_receipts (
      request_id TEXT PRIMARY KEY,
      request_hash TEXT NOT NULL,
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      disposition TEXT NOT NULL,
      partial INTEGER NOT NULL DEFAULT 0,
      warnings_json TEXT NOT NULL DEFAULT '[]',
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS session_change_log (
      change_seq INTEGER PRIMARY KEY AUTOINCREMENT,
      kind TEXT NOT NULL,
      session_id TEXT NOT NULL,
      workspace_id TEXT NOT NULL,
      item_id TEXT,
      payload_json TEXT,
      committed_at INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_session_change_log_ws_seq
      ON session_change_log(workspace_id, change_seq ASC);
    CREATE INDEX IF NOT EXISTS idx_session_change_log_session
      ON session_change_log(session_id, change_seq ASC);

    CREATE TABLE IF NOT EXISTS session_turn_receipts (
      session_id TEXT NOT NULL,
      request_id TEXT NOT NULL,
      request_hash TEXT NOT NULL DEFAULT '',
      turn_id TEXT NOT NULL,
      run_id TEXT NOT NULL,
      status TEXT NOT NULL,
      runtime_instance_id TEXT NOT NULL,
      runtime_run_id TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (session_id, request_id)
    );

    CREATE INDEX IF NOT EXISTS idx_session_turn_receipts_status
      ON session_turn_receipts(status, runtime_instance_id);
  `);

  const cols = new Set(tx.query<{ name: string }>('PRAGMA table_info(sessions)').map((c) => c.name));
  if (!cols.has('actual_model')) tx.exec('ALTER TABLE sessions ADD COLUMN actual_model TEXT;');
  if (!cols.has('model_rerouted_reason')) tx.exec('ALTER TABLE sessions ADD COLUMN model_rerouted_reason TEXT;');
  if (!cols.has('participating_harnesses_json')) {
    tx.exec("ALTER TABLE sessions ADD COLUMN participating_harnesses_json TEXT NOT NULL DEFAULT '[]';");
  }
  if (!cols.has('context_sync_mode')) {
    tx.exec("ALTER TABLE sessions ADD COLUMN context_sync_mode TEXT NOT NULL DEFAULT 'auto';");
  }
  if (!cols.has('parent_session_id')) tx.exec('ALTER TABLE sessions ADD COLUMN parent_session_id TEXT;');
  if (!cols.has('forked_from_turn_seq')) tx.exec('ALTER TABLE sessions ADD COLUMN forked_from_turn_seq INTEGER;');
  if (!cols.has('fork_mode')) tx.exec('ALTER TABLE sessions ADD COLUMN fork_mode TEXT;');
  if (!cols.has('import_mode')) tx.exec('ALTER TABLE sessions ADD COLUMN import_mode TEXT;');
  if (!cols.has('import_source')) tx.exec('ALTER TABLE sessions ADD COLUMN import_source TEXT;');

  const bindingCols = new Set(
    tx.query<{ name: string }>('PRAGMA table_info(session_harness_bindings)').map((c) => c.name),
  );
  if (!bindingCols.has('continuation_key')) {
    tx.exec('ALTER TABLE session_harness_bindings ADD COLUMN continuation_key TEXT;');
  }
  if (!bindingCols.has('last_handoff_id')) {
    tx.exec('ALTER TABLE session_harness_bindings ADD COLUMN last_handoff_id TEXT;');
  }
  if (!bindingCols.has('last_delivery_status')) {
    tx.exec('ALTER TABLE session_harness_bindings ADD COLUMN last_delivery_status TEXT;');
  }

  // Idempotent backfill for legacy sessions -> session_harness_bindings & participating_harnesses
  const legacyRows = tx.query<{
    id: string;
    harness_id: string;
    harness_kind: string;
    native_session_id: string | null;
    model: string | null;
    actual_model: string | null;
    reasoning_effort: string | null;
    last_seq: number;
    participating_harnesses_json: string | null;
    updated_at: number;
  }>('SELECT id, harness_id, harness_kind, native_session_id, model, actual_model, reasoning_effort, last_seq, participating_harnesses_json, updated_at FROM sessions');

  for (const s of legacyRows) {
    const hasBinding = tx.get(
      'SELECT 1 FROM session_harness_bindings WHERE session_id = ? AND harness_id = ?',
      [s.id, s.harness_id],
    );
    if (!hasBinding) {
      tx.run(
        `INSERT INTO session_harness_bindings (
          session_id, harness_id, harness_kind, native_session_id,
          last_model, last_actual_model, last_effort, synced_up_to_seq, driver_used, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
        [
          s.id,
          s.harness_id,
          s.harness_kind,
          s.native_session_id ?? null,
          s.model ?? null,
          s.actual_model ?? null,
          s.reasoning_effort ?? null,
          s.last_seq ?? 0,
          s.updated_at || Date.now(),
        ],
      );
    }
    const existingParticipating = safeJsonParse<string[]>(s.participating_harnesses_json, []);
    if (existingParticipating.length === 0 && s.harness_id) {
      tx.run('UPDATE sessions SET participating_harnesses_json = ? WHERE id = ?', [
        JSON.stringify([s.harness_id]),
        s.id,
      ]);
    }
  }
}

export const sessionDataMigration: PluginSqlMigrationSpecV1 = {
  component: SESSION_DATA_SCHEMA_COMPONENT,
  targetVersion: SESSION_DATA_SCHEMA_VERSION,
  up(tx, fromVersion) {
    if (fromVersion < 1) initializeSessionDataSchema(tx);
    tx.exec(`
      CREATE INDEX IF NOT EXISTS idx_usage_log_turn ON session_events(session_id, turn_id, seq)
        WHERE type IN ('usage.updated','turn.started','message.assistant.delta','tool.call.started');
      CREATE INDEX IF NOT EXISTS idx_usage_log_previous ON session_events(session_id, seq)
        WHERE type = 'usage.updated';
    `);
  },
};

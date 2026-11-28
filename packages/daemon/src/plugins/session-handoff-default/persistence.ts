import type { PluginSqlMigrationSpecV1, PluginSqlTxV1 } from '@harnessmate/plugin-api';

export const SESSION_HANDOFF_SCHEMA_COMPONENT = 'context-bridge';
export const SESSION_HANDOFF_SCHEMA_VERSION = 1;

export function initializeSessionHandoffSchema(tx: PluginSqlTxV1): void {
  tx.exec(`
    CREATE TABLE IF NOT EXISTS session_handoffs (
      handoff_id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      turn_id TEXT,
      from_instance_id TEXT,
      to_instance_id TEXT NOT NULL,
      mode TEXT NOT NULL,
      delivery_channel TEXT NOT NULL,
      delivery_status TEXT NOT NULL,
      covered_up_to_seq INTEGER NOT NULL DEFAULT 0,
      estimated_chars INTEGER NOT NULL DEFAULT 0,
      redacted_count INTEGER NOT NULL DEFAULT 0,
      force_fresh_reason TEXT,
      snapshot_json TEXT NOT NULL DEFAULT '{}',
      created_at INTEGER NOT NULL,
      confirmed_at INTEGER
    );

    CREATE INDEX IF NOT EXISTS idx_session_handoffs_session_target
      ON session_handoffs(session_id, to_instance_id, created_at DESC);
  `);

  const handoffTableSql = tx.get<{ sql?: string }>(
    "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'session_handoffs'",
  )?.sql;
  if (handoffTableSql && /REFERENCES\s+sessions/i.test(handoffTableSql)) {
    tx.exec(`
      CREATE TABLE session_handoffs_v2 (
        handoff_id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        turn_id TEXT,
        from_instance_id TEXT,
        to_instance_id TEXT NOT NULL,
        mode TEXT NOT NULL,
        delivery_channel TEXT NOT NULL,
        delivery_status TEXT NOT NULL,
        covered_up_to_seq INTEGER NOT NULL DEFAULT 0,
        estimated_chars INTEGER NOT NULL DEFAULT 0,
        redacted_count INTEGER NOT NULL DEFAULT 0,
        force_fresh_reason TEXT,
        snapshot_json TEXT NOT NULL DEFAULT '{}',
        created_at INTEGER NOT NULL,
        confirmed_at INTEGER
      );
      INSERT INTO session_handoffs_v2 (
        handoff_id, session_id, turn_id, from_instance_id, to_instance_id,
        mode, delivery_channel, delivery_status, covered_up_to_seq,
        estimated_chars, redacted_count, force_fresh_reason, snapshot_json,
        created_at, confirmed_at
      )
      SELECT
        handoff_id, session_id, turn_id, from_instance_id, to_instance_id,
        mode, delivery_channel, delivery_status, covered_up_to_seq,
        estimated_chars, redacted_count, force_fresh_reason, snapshot_json,
        created_at, confirmed_at
      FROM session_handoffs;
      DROP TABLE session_handoffs;
      ALTER TABLE session_handoffs_v2 RENAME TO session_handoffs;
      CREATE INDEX IF NOT EXISTS idx_session_handoffs_session_target
        ON session_handoffs(session_id, to_instance_id, created_at DESC);
    `);
  }
}

export const sessionHandoffMigration: PluginSqlMigrationSpecV1 = {
  component: SESSION_HANDOFF_SCHEMA_COMPONENT,
  targetVersion: SESSION_HANDOFF_SCHEMA_VERSION,
  up(tx) {
    initializeSessionHandoffSchema(tx);
  },
};

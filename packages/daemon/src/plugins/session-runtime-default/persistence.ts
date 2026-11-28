import type { PluginSqlMigrationSpecV1, PluginSqlTxV1 } from '@harnessmate/plugin-api';

export const SESSION_RUNTIME_SCHEMA_COMPONENT = 'session-runtime-default';
export const SESSION_RUNTIME_SCHEMA_VERSION = 1;

export function initializeSessionRuntimeSchema(tx: PluginSqlTxV1): void {
  tx.exec(`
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

    CREATE TABLE IF NOT EXISTS effect_outbox (
      effect_id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      effect_type TEXT NOT NULL,
      durability TEXT NOT NULL,
      payload_json TEXT NOT NULL DEFAULT '{}',
      status TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      last_error TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_effect_outbox_status
      ON effect_outbox(status, durability, created_at ASC);
  `);
}

export const sessionRuntimeMigration: PluginSqlMigrationSpecV1 = {
  component: SESSION_RUNTIME_SCHEMA_COMPONENT,
  targetVersion: SESSION_RUNTIME_SCHEMA_VERSION,
  up(tx) {
    initializeSessionRuntimeSchema(tx);
  },
};

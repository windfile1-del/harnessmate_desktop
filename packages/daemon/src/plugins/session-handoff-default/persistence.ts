import type { PluginSqlMigrationSpecV1, PluginSqlResourceV1, PluginSqlTxV1 } from '@harnessmate/plugin-api';
import type { HandoffDeliveryStatus, SessionHandoffRecord } from '@harnessmate/protocol';

export const SESSION_HANDOFF_SCHEMA_COMPONENT = 'context-bridge';
export const SESSION_HANDOFF_SCHEMA_VERSION = 1;

interface HandoffRow {
  handoff_id: string;
  session_id: string;
  turn_id: string | null;
  from_instance_id: string | null;
  to_instance_id: string;
  mode: string;
  delivery_channel: string;
  delivery_status: string;
  covered_up_to_seq: number;
  estimated_chars: number;
  redacted_count: number;
  force_fresh_reason: string | null;
  snapshot_json: string;
  created_at: number;
  confirmed_at: number | null;
}

function safeJsonParse<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function mapHandoffRow(row: HandoffRow): SessionHandoffRecord {
  return {
    handoffId: row.handoff_id,
    sessionId: row.session_id,
    turnId: row.turn_id,
    fromInstanceId: row.from_instance_id,
    toInstanceId: row.to_instance_id,
    mode: row.mode as SessionHandoffRecord['mode'],
    deliveryChannel: row.delivery_channel as SessionHandoffRecord['deliveryChannel'],
    deliveryStatus: row.delivery_status as HandoffDeliveryStatus,
    coveredUpToSeq: row.covered_up_to_seq,
    estimatedChars: row.estimated_chars,
    redactedCount: row.redacted_count,
    forceFreshReason: row.force_fresh_reason,
    snapshot: safeJsonParse<Record<string, unknown>>(row.snapshot_json, {}),
    createdAt: row.created_at,
    confirmedAt: row.confirmed_at,
  };
}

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

/**
 * Domain repository owned by `core.context-bridge` (`hm.plugin.session-handoff-default`)
 * for `session_handoffs`.
 */
export class HandoffRepository {
  constructor(private readonly db: PluginSqlResourceV1) {}

  ensureMigrated(): void {
    this.db.runMigration(sessionHandoffMigration);
  }

  createHandoffRecord(record: SessionHandoffRecord): SessionHandoffRecord {
    return this.db.runImmediate((tx) => {
      tx.run(
        `INSERT INTO session_handoffs (
          handoff_id, session_id, turn_id, from_instance_id, to_instance_id, mode,
          delivery_channel, delivery_status, covered_up_to_seq, estimated_chars,
          redacted_count, force_fresh_reason, snapshot_json, created_at, confirmed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          record.handoffId,
          record.sessionId,
          record.turnId ?? null,
          record.fromInstanceId ?? null,
          record.toInstanceId,
          record.mode,
          record.deliveryChannel,
          record.deliveryStatus,
          record.coveredUpToSeq,
          record.estimatedChars ?? 0,
          record.redactedCount ?? 0,
          record.forceFreshReason ?? null,
          JSON.stringify(record.snapshot ?? {}),
          record.createdAt,
          record.confirmedAt ?? null,
        ],
      );
      return record;
    });
  }

  updateHandoffDeliveryStatus(
    handoffId: string,
    status: HandoffDeliveryStatus,
    confirmedAt?: number | null,
  ): void {
    this.db.runImmediate((tx) => {
      tx.run(
        'UPDATE session_handoffs SET delivery_status = ?, confirmed_at = COALESCE(?, confirmed_at) WHERE handoff_id = ?',
        [status, status === 'confirmed' ? (confirmedAt ?? Date.now()) : null, handoffId],
      );
    });
  }

  getLatestHandoffRecord(sessionId: string, toInstanceId: string): SessionHandoffRecord | null {
    return this.db.runRead((tx) => {
      if (!this.db.tableExists('session_handoffs')) return null;
      const row = tx.get<HandoffRow>(
        `SELECT * FROM session_handoffs
         WHERE session_id = ? AND to_instance_id = ?
         ORDER BY created_at DESC LIMIT 1`,
        [sessionId, toInstanceId],
      );
      return row ? mapHandoffRow(row) : null;
    });
  }

  listHandoffRecords(sessionId: string, limit = 50): SessionHandoffRecord[] {
    return this.db.runRead((tx) => {
      if (!this.db.tableExists('session_handoffs')) return [];
      const rows = tx.query<HandoffRow>(
        'SELECT * FROM session_handoffs WHERE session_id = ? ORDER BY created_at DESC LIMIT ?',
        [sessionId, limit],
      );
      return rows.map(mapHandoffRow);
    });
  }

  /**
   * Startup recovery for in-flight handoffs interrupted across a restart:
   * marks any `pending` records as `uncertain` so callers do not assume delivery succeeded.
   */
  recoverPendingHandoffs(): number {
    return this.db.runImmediate((tx) => {
      if (!this.db.tableExists('session_handoffs')) return 0;
      return tx.run("UPDATE session_handoffs SET delivery_status = 'uncertain' WHERE delivery_status = 'pending'").changes;
    });
  }
}

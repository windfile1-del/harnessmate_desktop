import type { PluginSqlMigrationSpecV1, PluginSqlResourceV1, PluginSqlTxV1 } from '@harnessmate/plugin-api';
import type {
  EffectOutboxDurability,
  EffectOutboxRecord,
  EffectOutboxStatus,
} from '@harnessmate/protocol';

export const SESSION_RUNTIME_SCHEMA_COMPONENT = 'session-runtime-default';
export const SESSION_RUNTIME_SCHEMA_VERSION = 1;

function safeJsonParse<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

interface EffectOutboxRow {
  effect_id: string;
  session_id: string;
  effect_type: string;
  durability: string;
  payload_json: string;
  status: string;
  attempts: number;
  last_error: string | null;
  created_at: number;
  updated_at: number;
}

export function mapOutboxRow(row: EffectOutboxRow): EffectOutboxRecord {
  return {
    effectId: row.effect_id,
    sessionId: row.session_id,
    effectType: row.effect_type,
    durability: row.durability as EffectOutboxDurability,
    payload: safeJsonParse<Record<string, unknown>>(row.payload_json, {}),
    status: row.status as EffectOutboxStatus,
    attempts: row.attempts,
    lastError: row.last_error,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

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

    CREATE TABLE IF NOT EXISTS command_receipts (
      receipt_id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      idempotency_key TEXT NOT NULL UNIQUE,
      command_type TEXT NOT NULL,
      status TEXT NOT NULL,
      result_json TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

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

export interface RuntimeOutboxRecoveryReport {
  cancelledProcessBoundEffects: number;
  requeuedReplaySafeEffects: number;
}

/**
 * Domain repository owned by `hm.plugin.session-runtime-default` for `command_receipts`
 * and `effect_outbox`. Note: `session_runs` and `session_turn_receipts` remain owned
 * by `session.data.v1` (`SessionDataRepository`) to avoid double-writing.
 */
export class RuntimeOutboxRepository {
  constructor(private readonly db: PluginSqlResourceV1) {}

  ensureMigrated(): void {
    this.db.runMigration(sessionRuntimeMigration);
    this.db.runImmediate((tx) => {
      initializeSessionRuntimeSchema(tx);
    });
  }

  recordCommandReceipt(receipt: {
    receiptId: string;
    sessionId: string;
    idempotencyKey: string;
    commandType: string;
    status: string;
    result?: Record<string, unknown> | null;
  }): boolean {
    return this.db.runImmediate((tx) => {
      const now = Date.now();
      const res = tx.run(
        `INSERT OR IGNORE INTO command_receipts (
          receipt_id, session_id, idempotency_key, command_type, status, result_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          receipt.receiptId,
          receipt.sessionId,
          receipt.idempotencyKey,
          receipt.commandType,
          receipt.status,
          receipt.result ? JSON.stringify(receipt.result) : null,
          now,
          now,
        ],
      );
      return res.changes === 1;
    });
  }

  getCommandReceiptByKey(idempotencyKey: string): {
    receiptId: string;
    sessionId: string;
    commandType: string;
    status: string;
    result: Record<string, unknown> | null;
  } | null {
    return this.db.runRead((tx) => {
      const row = tx.get<{
        receipt_id: string;
        session_id: string;
        command_type: string;
        status: string;
        result_json: string | null;
      }>('SELECT * FROM command_receipts WHERE idempotency_key = ?', [idempotencyKey]);
      if (!row) return null;
      return {
        receiptId: row.receipt_id,
        sessionId: row.session_id,
        commandType: row.command_type,
        status: row.status,
        result: safeJsonParse<Record<string, unknown> | null>(row.result_json, null),
      };
    });
  }

  enqueueOutboxEffect(effect: {
    effectId: string;
    sessionId: string;
    effectType: string;
    durability: EffectOutboxDurability;
    payload: Record<string, unknown>;
  }): EffectOutboxRecord {
    return this.db.runImmediate((tx) => {
      const now = Date.now();
      tx.run(
        `INSERT INTO effect_outbox (
          effect_id, session_id, effect_type, durability, payload_json, status, attempts, last_error, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, 'pending', 0, NULL, ?, ?)`,
        [
          effect.effectId,
          effect.sessionId,
          effect.effectType,
          effect.durability,
          JSON.stringify(effect.payload ?? {}),
          now,
          now,
        ],
      );
      return {
        ...effect,
        status: 'pending',
        attempts: 0,
        lastError: null,
        createdAt: now,
        updatedAt: now,
      };
    });
  }

  claimPendingOutboxEffects(limit = 32): EffectOutboxRecord[] {
    return this.db.runImmediate((tx) => {
      const now = Date.now();
      const rows = tx.query<EffectOutboxRow>(
        `SELECT * FROM effect_outbox
         WHERE status = 'pending'
         ORDER BY created_at ASC
         LIMIT ?`,
        [limit],
      );
      for (const row of rows) {
        tx.run(
          "UPDATE effect_outbox SET status = 'running', attempts = attempts + 1, updated_at = ? WHERE effect_id = ?",
          [now, row.effect_id],
        );
      }
      return rows.map((row) => ({
        ...mapOutboxRow(row),
        status: 'running' as const,
        attempts: row.attempts + 1,
        updatedAt: now,
      }));
    });
  }

  completeOutboxEffect(effectId: string): void {
    this.db.runImmediate((tx) => {
      tx.run("UPDATE effect_outbox SET status = 'completed', updated_at = ? WHERE effect_id = ?", [
        Date.now(),
        effectId,
      ]);
    });
  }

  failOutboxEffect(effectId: string, error: string, retryable = false): void {
    const nextStatus: EffectOutboxStatus = retryable ? 'pending' : 'failed';
    this.db.runImmediate((tx) => {
      tx.run('UPDATE effect_outbox SET status = ?, last_error = ?, updated_at = ? WHERE effect_id = ?', [
        nextStatus,
        error.slice(0, 1000),
        Date.now(),
        effectId,
      ]);
    });
  }

  listOutboxEffects(status?: EffectOutboxStatus): EffectOutboxRecord[] {
    return this.db.runRead((tx) => {
      const rows = status
        ? tx.query<EffectOutboxRow>('SELECT * FROM effect_outbox WHERE status = ? ORDER BY created_at ASC', [status])
        : tx.query<EffectOutboxRow>('SELECT * FROM effect_outbox ORDER BY created_at ASC');
      return rows.map(mapOutboxRow);
    });
  }

  /**
   * Startup crash recovery scoped strictly to `effect_outbox`:
   * - Cancels `PROCESS_BOUND` effects (must NEVER replay across dead OS processes)
   * - Requeues interrupted `REPLAY_SAFE` effects back to `pending`
   */
  recoverCrashState(): RuntimeOutboxRecoveryReport {
    return this.db.runImmediate((tx) => {
      const now = Date.now();
      const cancelledProcessBoundEffects = tx.run(
        `UPDATE effect_outbox
         SET status = 'cancelled', last_error = 'Cancelled on restart (PROCESS_BOUND)', updated_at = ?
         WHERE durability = 'PROCESS_BOUND' AND status IN ('pending', 'running')`,
        [now],
      ).changes;
      const requeuedReplaySafeEffects = tx.run(
        `UPDATE effect_outbox
         SET status = 'pending', updated_at = ?
         WHERE durability = 'REPLAY_SAFE' AND status = 'running'`,
        [now],
      ).changes;
      return {
        cancelledProcessBoundEffects,
        requeuedReplaySafeEffects,
      };
    });
  }
}

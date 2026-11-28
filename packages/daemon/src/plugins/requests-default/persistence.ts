import type { DatabaseSync } from 'node:sqlite';
export { ApprovalRepository } from '../../db/approval-queries.js';

export function initializeApprovalSchema(db: DatabaseSync): void {
  db.exec(`
      CREATE TABLE IF NOT EXISTS approvals (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        native_request_id TEXT NOT NULL,
        tool_name TEXT NOT NULL,
        tool_kind TEXT NOT NULL DEFAULT 'other',
        summary TEXT NOT NULL,
        input_json TEXT NOT NULL,
        diff_preview TEXT,
        risk_level TEXT NOT NULL,
        status TEXT NOT NULL,
        resolved_by TEXT,
        decision TEXT,
        comment TEXT,
        created_at INTEGER NOT NULL,
        resolved_at INTEGER
      );

      CREATE INDEX IF NOT EXISTS idx_approvals_session_status
        ON approvals(session_id, status);
  `);
  const approvalCols = new Set(
    (db.prepare('PRAGMA table_info(approvals)').all() as unknown as Array<{ name: string }>).map((c) => c.name),
  );
  if (!approvalCols.has('annotations_json')) {
    db.exec('ALTER TABLE approvals ADD COLUMN annotations_json TEXT;');
  }
  if (!approvalCols.has('kind')) {
    db.exec("ALTER TABLE approvals ADD COLUMN kind TEXT NOT NULL DEFAULT 'command_approval';");
  }
  if (!approvalCols.has('parent_session_id')) {
    db.exec('ALTER TABLE approvals ADD COLUMN parent_session_id TEXT;');
  }
  if (!approvalCols.has('instance_id')) {
    db.exec('ALTER TABLE approvals ADD COLUMN instance_id TEXT;');
  }
  if (!approvalCols.has('supported_decisions_json')) {
    db.exec('ALTER TABLE approvals ADD COLUMN supported_decisions_json TEXT;');
  }
  if (!approvalCols.has('question_spec_json')) {
    db.exec('ALTER TABLE approvals ADD COLUMN question_spec_json TEXT;');
  }
  if (!approvalCols.has('question_answer_json')) {
    db.exec('ALTER TABLE approvals ADD COLUMN question_answer_json TEXT;');
  }
  if (!approvalCols.has('secret_spec_json')) {
    db.exec('ALTER TABLE approvals ADD COLUMN secret_spec_json TEXT;');
  }
  if (!approvalCols.has('secret_provided')) {
    db.exec('ALTER TABLE approvals ADD COLUMN secret_provided INTEGER NOT NULL DEFAULT 0;');
  }
}

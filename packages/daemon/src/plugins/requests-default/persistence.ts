import type {
  PluginSqlMigrationSpecV1,
  PluginSqlResourceV1,
  PluginSqlTxV1,
  RequestModeReceiptDto,
  RuntimeRequestDto,
} from '@harnessmate/plugin-api';
import type {
  ApprovalAnnotationDto,
  ApprovalDecision,
  ApprovalRequest,
  ApprovalStatus,
  RiskLevel,
  RuntimeRequestKind,
  SecretRequestSpec,
  ToolKind,
  UserQuestionAnswer,
  UserQuestionSpec,
} from '@harnessmate/protocol';

export const APPROVAL_CENTER_SCHEMA_COMPONENT = 'approval-center';
export const APPROVAL_CENTER_SCHEMA_VERSION = 1;

function safeJsonParse<T>(input: string | null | undefined, fallback: T): T {
  try {
    return input ? (JSON.parse(input) as T) : fallback;
  } catch {
    return fallback;
  }
}

interface ApprovalRow {
  id: string;
  session_id: string;
  parent_session_id?: string | null;
  instance_id?: string | null;
  native_request_id: string;
  kind?: string | null;
  tool_name: string;
  tool_kind: string;
  summary: string;
  input_json: string;
  diff_preview: string | null;
  risk_level: string;
  supported_decisions_json?: string | null;
  question_spec_json?: string | null;
  question_answer_json?: string | null;
  secret_spec_json?: string | null;
  secret_provided?: number | null;
  status: string;
  resolved_by: string | null;
  decision: string | null;
  comment: string | null;
  annotations_json?: string | null;
  created_at: number;
  resolved_at: number | null;
}

export interface RequestFactRow {
  request_id: string;
  owner: string;
  workspace_id: string;
  origin_json: string;
  version: number;
  idempotency_key: string;
  deadline: number;
  delivery: RuntimeRequestDto['delivery'];
  closed: number;
  policy_instance: string | null;
  policy_revision: string | null;
  terminal_reason: string | null;
  presentation_json: string | null;
  decision_receipt_json: string | null;
}

export function initializeApprovalSchema(tx: PluginSqlTxV1): void {
  tx.exec(`
      CREATE TABLE IF NOT EXISTS approvals (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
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

      CREATE TABLE IF NOT EXISTS request_facts (
        request_id TEXT PRIMARY KEY REFERENCES approvals(id) ON DELETE CASCADE,
        owner TEXT NOT NULL,
        workspace_id TEXT NOT NULL,
        origin_json TEXT NOT NULL,
        version INTEGER NOT NULL,
        idempotency_key TEXT NOT NULL,
        deadline INTEGER NOT NULL,
        delivery TEXT NOT NULL,
        closed INTEGER NOT NULL DEFAULT 0,
        policy_instance TEXT,
        policy_revision TEXT,
        terminal_reason TEXT,
        presentation_json TEXT,
        decision_receipt_json TEXT,
        UNIQUE(owner, idempotency_key)
      );

      CREATE TABLE IF NOT EXISTS request_commits (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        request_id TEXT NOT NULL,
        version INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS request_modes (
        session_id TEXT PRIMARY KEY,
        receipt_json TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS request_delivery_attempts (
        request_id TEXT PRIMARY KEY,
        state TEXT NOT NULL,
        started_at INTEGER,
        finished_at INTEGER
      );

      CREATE TABLE IF NOT EXISTS request_tool_results (
        request_id TEXT PRIMARY KEY,
        state TEXT NOT NULL,
        finished_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS request_mode_history (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL,
        receipt_json TEXT NOT NULL
      );
  `);

  const approvalCols = new Set(
    tx.query<{ name: string }>('PRAGMA table_info(approvals)').map((c) => c.name),
  );
  if (!approvalCols.has('annotations_json')) {
    tx.exec('ALTER TABLE approvals ADD COLUMN annotations_json TEXT;');
  }
  if (!approvalCols.has('kind')) {
    tx.exec("ALTER TABLE approvals ADD COLUMN kind TEXT NOT NULL DEFAULT 'command_approval';");
  }
  if (!approvalCols.has('parent_session_id')) {
    tx.exec('ALTER TABLE approvals ADD COLUMN parent_session_id TEXT;');
  }
  if (!approvalCols.has('instance_id')) {
    tx.exec('ALTER TABLE approvals ADD COLUMN instance_id TEXT;');
  }
  if (!approvalCols.has('supported_decisions_json')) {
    tx.exec('ALTER TABLE approvals ADD COLUMN supported_decisions_json TEXT;');
  }
  if (!approvalCols.has('question_spec_json')) {
    tx.exec('ALTER TABLE approvals ADD COLUMN question_spec_json TEXT;');
  }
  if (!approvalCols.has('question_answer_json')) {
    tx.exec('ALTER TABLE approvals ADD COLUMN question_answer_json TEXT;');
  }
  if (!approvalCols.has('secret_spec_json')) {
    tx.exec('ALTER TABLE approvals ADD COLUMN secret_spec_json TEXT;');
  }
  if (!approvalCols.has('secret_provided')) {
    tx.exec('ALTER TABLE approvals ADD COLUMN secret_provided INTEGER NOT NULL DEFAULT 0;');
  }

  const factCols = new Set(
    tx.query<{ name: string }>('PRAGMA table_info(request_facts)').map((c) => c.name),
  );
  if (!factCols.has('presentation_json')) {
    tx.exec('ALTER TABLE request_facts ADD COLUMN presentation_json TEXT;');
  }
  if (!factCols.has('decision_receipt_json')) {
    tx.exec('ALTER TABLE request_facts ADD COLUMN decision_receipt_json TEXT;');
  }
}

export const approvalCenterMigration: PluginSqlMigrationSpecV1 = {
  component: APPROVAL_CENTER_SCHEMA_COMPONENT,
  targetVersion: APPROVAL_CENTER_SCHEMA_VERSION,
  up(tx) {
    initializeApprovalSchema(tx);
  },
};

/**
 * Domain repository owned by `hm.plugin.requests-default` (`hm.plugin.approval-center`).
 * Operates exclusively over public `PluginSqlResourceV1` (`ctx.db`).
 */
export class ApprovalRepository {
  constructor(private readonly db: PluginSqlResourceV1) {}

  ensureMigrated() {
    this.db.runMigration(approvalCenterMigration);
    // Ensure request_* tables and additive columns exist even when an older DB already recorded version 1
    this.db.runImmediate((tx) => {
      initializeApprovalSchema(tx);
    });
  }

  runImmediate<T>(fn: (tx: PluginSqlTxV1) => T): T {
    return this.db.runImmediate(fn);
  }

  runRead<T>(fn: (tx: PluginSqlTxV1) => T): T {
    return this.db.runRead(fn);
  }

  tableExists(name: string): boolean {
    return this.db.tableExists(name);
  }

  createApproval(req: ApprovalRequest): ApprovalRequest {
    return this.db.runImmediate((tx) => {
      tx.run(
        `INSERT INTO approvals (
          id, session_id, parent_session_id, instance_id, native_request_id, kind,
          tool_name, tool_kind, summary, input_json, diff_preview, risk_level,
          supported_decisions_json, question_spec_json, question_answer_json,
          secret_spec_json, secret_provided, status, resolved_by, decision, comment,
          annotations_json, created_at, resolved_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          req.id,
          req.sessionId,
          req.parentSessionId ?? null,
          req.instanceId ?? null,
          req.nativeRequestId,
          req.kind ?? 'command_approval',
          req.toolName,
          req.toolKind,
          req.summary,
          JSON.stringify(req.input ?? {}),
          req.diffPreview ?? null,
          req.riskLevel,
          req.supportedDecisions ? JSON.stringify(req.supportedDecisions) : null,
          req.questionSpec ? JSON.stringify(req.questionSpec) : null,
          req.questionAnswer ? JSON.stringify(req.questionAnswer) : null,
          req.secretSpec ? JSON.stringify(req.secretSpec) : null,
          req.secretProvided ? 1 : 0,
          req.status,
          req.resolvedBy ?? null,
          req.decision ?? null,
          req.comment ?? null,
          req.annotations ? JSON.stringify(req.annotations) : null,
          req.createdAt,
          req.resolvedAt ?? null,
        ],
      );
      return req;
    });
  }

  getApproval(id: string): ApprovalRequest | null {
    return this.db.runRead((tx) => {
      const row = tx.get<ApprovalRow>('SELECT * FROM approvals WHERE id = ?', [id]);
      return row ? mapApproval(row) : null;
    });
  }

  listPendingApprovals(sessionId?: string): ApprovalRequest[] {
    return this.db.runRead((tx) => {
      const rows = sessionId
        ? tx.query<ApprovalRow>(
            "SELECT * FROM approvals WHERE session_id = ? AND status = 'pending' ORDER BY created_at ASC",
            [sessionId],
          )
        : tx.query<ApprovalRow>(
            "SELECT * FROM approvals WHERE status = 'pending' ORDER BY created_at ASC",
          );
      return rows.map(mapApproval);
    });
  }

  listApprovals(filter?: { sessionId?: string; status?: ApprovalStatus; limit?: number }): ApprovalRequest[] {
    return this.db.runRead((tx) => {
      const clauses: string[] = [];
      const params: (string | number)[] = [];
      if (filter?.sessionId) {
        clauses.push('session_id = ?');
        params.push(filter.sessionId);
      }
      if (filter?.status) {
        clauses.push('status = ?');
        params.push(filter.status);
      }
      const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
      const limit = Math.min(500, Math.max(1, filter?.limit ?? 100));
      params.push(limit);
      const rows = tx.query<ApprovalRow>(
        `SELECT * FROM approvals ${where} ORDER BY created_at DESC LIMIT ?`,
        params,
      );
      return rows.map(mapApproval);
    });
  }

  addApprovalAnnotation(
    approvalId: string,
    annotation: ApprovalAnnotationDto,
  ): ApprovalRequest | null {
    return this.db.runImmediate((tx) => {
      const existingRow = tx.get<ApprovalRow>('SELECT * FROM approvals WHERE id = ?', [approvalId]);
      if (!existingRow) return null;
      const existing = mapApproval(existingRow);
      const current = existing.annotations ?? [];
      const next = [
        ...current.filter((item) => item.pluginId !== annotation.pluginId || item.label !== annotation.label),
        annotation,
      ].slice(0, 24);
      tx.run('UPDATE approvals SET annotations_json = ? WHERE id = ?', [JSON.stringify(next), approvalId]);
      const updated = tx.get<ApprovalRow>('SELECT * FROM approvals WHERE id = ?', [approvalId]);
      return updated ? mapApproval(updated) : null;
    });
  }

  setApprovalAnnotationsAndRisk(
    approvalId: string,
    annotations: ApprovalAnnotationDto[],
    riskLevel?: RiskLevel,
  ): ApprovalRequest | null {
    return this.db.runImmediate((tx) => {
      const existingRow = tx.get<ApprovalRow>('SELECT * FROM approvals WHERE id = ?', [approvalId]);
      if (!existingRow) return null;
      if (riskLevel) {
        tx.run('UPDATE approvals SET annotations_json = ?, risk_level = ? WHERE id = ?', [
          JSON.stringify(annotations.slice(0, 24)),
          riskLevel,
          approvalId,
        ]);
      } else {
        tx.run('UPDATE approvals SET annotations_json = ? WHERE id = ?', [
          JSON.stringify(annotations.slice(0, 24)),
          approvalId,
        ]);
      }
      const updated = tx.get<ApprovalRow>('SELECT * FROM approvals WHERE id = ?', [approvalId]);
      return updated ? mapApproval(updated) : null;
    });
  }

  resolveApprovalIfPending(
    id: string,
    decision: ApprovalDecision | null,
    resolvedBy: 'desktop' | 'mobile' | 'auto',
    comment?: string,
    opts?: {
      statusOverride?: ApprovalStatus;
      questionAnswer?: UserQuestionAnswer | null;
      secretProvided?: boolean;
    },
  ): { updated: boolean; approval: ApprovalRequest | null } {
    return this.db.runImmediate((tx) => {
      const now = Date.now();
      const status: ApprovalStatus =
        opts?.statusOverride ?? (decision === 'deny' ? 'denied' : 'approved');
      const res = tx.run(
        `UPDATE approvals
         SET status = ?,
             resolved_by = ?,
             decision = ?,
             comment = ?,
             question_answer_json = COALESCE(?, question_answer_json),
             secret_provided = CASE WHEN ? = 1 THEN 1 ELSE secret_provided END,
             resolved_at = ?
         WHERE id = ? AND status = 'pending'`,
        [
          status,
          resolvedBy,
          decision ?? null,
          comment ?? null,
          opts?.questionAnswer ? JSON.stringify(opts.questionAnswer) : null,
          opts?.secretProvided ? 1 : 0,
          now,
          id,
        ],
      );
      const updated = tx.get<ApprovalRow>('SELECT * FROM approvals WHERE id = ?', [id]);
      return {
        updated: res.changes === 1,
        approval: updated ? mapApproval(updated) : null,
      };
    });
  }

  cancelPendingApprovals(sessionId?: string): ApprovalRequest[] {
    return this.db.runImmediate((tx) => {
      const rows = sessionId
        ? tx.query<ApprovalRow>(
            "SELECT * FROM approvals WHERE session_id = ? AND status = 'pending' ORDER BY created_at ASC",
            [sessionId],
          )
        : tx.query<ApprovalRow>(
            "SELECT * FROM approvals WHERE status = 'pending' ORDER BY created_at ASC",
          );
      if (rows.length === 0) return [];
      const now = Date.now();
      if (sessionId) {
        tx.run("UPDATE approvals SET status = 'cancelled', resolved_at = ? WHERE session_id = ? AND status = 'pending'", [
          now,
          sessionId,
        ]);
      } else {
        tx.run("UPDATE approvals SET status = 'cancelled', resolved_at = ? WHERE status = 'pending'", [now]);
      }
      return rows.map((row) => ({ ...mapApproval(row), status: 'cancelled' as const, resolvedAt: now }));
    });
  }

  expirePendingApprovals(sessionId?: string): number {
    return this.db.runImmediate((tx) => {
      const now = Date.now();
      const res = sessionId
        ? tx.run(
            "UPDATE approvals SET status = 'expired', resolved_at = ? WHERE session_id = ? AND status = 'pending'",
            [now, sessionId],
          )
        : tx.run("UPDATE approvals SET status = 'expired', resolved_at = ? WHERE status = 'pending'", [now]);
      return res.changes;
    });
  }

  expireApprovalIfPending(id: string): boolean {
    return this.db.runImmediate((tx) => {
      const res = tx.run(
        "UPDATE approvals SET status = 'expired', resolved_at = ? WHERE id = ? AND status = 'pending'",
        [Date.now(), id],
      );
      return res.changes === 1;
    });
  }

  listUnpublishedExpiredApprovals(): ApprovalRequest[] {
    return this.db.runRead((tx) => {
      if (!this.db.tableExists('session_events')) return [];
      const rows = tx.query<ApprovalRow>(
        `SELECT a.* FROM approvals a
         WHERE a.status = 'expired' AND NOT EXISTS (
           SELECT 1 FROM session_events e WHERE e.session_id = a.session_id
           AND e.type = 'approval.resolved' AND json_extract(e.payload_json, '$.approvalId') = a.id
         )`,
      );
      return rows.map(mapApproval);
    });
  }

  // ── Request Facts, Commits, Modes & Delivery State ──────────────────

  adoptLegacyApprovals(owner: string): void {
    this.db.runImmediate((tx) => {
      if (this.db.tableExists('sessions')) {
        tx.run(
          `INSERT OR IGNORE INTO request_facts
            (request_id, owner, workspace_id, origin_json, version, idempotency_key, deadline, delivery)
           SELECT a.id, ?, s.workspace_id,
             json_object('providerInstanceId', COALESCE(a.instance_id, s.harness_id),
               'driverGeneration', 'legacy-disconnected', 'nativeRequestId', a.native_request_id, 'turnId', NULL),
             1, 'legacy:' || a.id, a.created_at + 120000, 'unavailable'
           FROM approvals a JOIN sessions s ON s.id = a.session_id`,
          [owner],
        );
      } else {
        tx.run(
          `INSERT OR IGNORE INTO request_facts
            (request_id, owner, workspace_id, origin_json, version, idempotency_key, deadline, delivery)
           SELECT a.id, ?, '',
             json_object('providerInstanceId', COALESCE(a.instance_id, 'legacy'),
               'driverGeneration', 'legacy-disconnected', 'nativeRequestId', a.native_request_id, 'turnId', NULL),
             1, 'legacy:' || a.id, a.created_at + 120000, 'unavailable'
           FROM approvals a`,
          [owner],
        );
      }
      tx.run("UPDATE request_facts SET delivery = 'unknown' WHERE owner = ? AND delivery = 'sending'", [owner]);
      tx.run(
        "UPDATE request_delivery_attempts SET state = 'unknown' WHERE state = 'sending' AND request_id IN (SELECT request_id FROM request_facts WHERE owner = ?)",
        [owner],
      );
      tx.run(
        "UPDATE request_facts SET delivery = 'unavailable' WHERE owner = ? AND delivery = 'pending' AND request_id IN (SELECT id FROM approvals WHERE status <> 'pending')",
        [owner],
      );
    });
  }

  getFact(id: string, owner: string): RuntimeRequestDto | null {
    return this.db.runRead((tx) => {
      const row = tx.get<RequestFactRow>(
        'SELECT * FROM request_facts WHERE request_id = ? AND owner = ?',
        [id, owner],
      );
      if (!row) return null;
      const approvalRow = tx.get<ApprovalRow>('SELECT * FROM approvals WHERE id = ?', [id]);
      if (!approvalRow) return null;
      const approval = mapApproval(approvalRow);
      const execution = tx.get<{ state: 'succeeded' | 'failed'; finishedAtMs: number }>(
        'SELECT state, finished_at AS finishedAtMs FROM request_tool_results WHERE request_id = ?',
        [id],
      );
      return {
        requestId: id,
        workspaceId: row.workspace_id,
        sessionId: approval.sessionId,
        origin: JSON.parse(row.origin_json),
        execution: execution ?? undefined,
        version: row.version,
        idempotencyKey: row.idempotency_key,
        deadlineAtMs: row.deadline,
        status: approval.status,
        delivery: row.delivery,
        closed: Boolean(row.closed),
        approval: approval as unknown as Record<string, unknown>,
        policyInstanceId: row.policy_instance ?? undefined,
        policyRevision: row.policy_revision ?? undefined,
        decisionReceipt: row.decision_receipt_json ? JSON.parse(row.decision_receipt_json) : undefined,
        presentation: row.presentation_json
          ? { ...JSON.parse(row.presentation_json), requestId: id, requestVersion: row.version }
          : undefined,
      };
    });
  }

  listFacts(owner: string, sessionId?: string, history = false): RuntimeRequestDto[] {
    const ids = this.db.runRead((tx) =>
      tx.query<{ request_id: string }>(
        `SELECT request_id FROM request_facts f JOIN approvals a ON a.id = f.request_id
         WHERE owner = ? ${sessionId ? 'AND a.session_id = ?' : ''} ${history ? '' : "AND a.status = 'pending' AND f.closed = 0"}
         ORDER BY a.created_at`,
        sessionId ? [owner, sessionId] : [owner],
      ),
    );
    return ids.map((row) => this.getFact(row.request_id, owner)!).filter(Boolean);
  }

  findFactIdByIdempotencyKey(owner: string, idempotencyKey: string): string | null {
    return this.db.runRead((tx) => {
      const row = tx.get<{ request_id: string }>(
        'SELECT request_id FROM request_facts WHERE owner = ? AND idempotency_key = ?',
        [owner, idempotencyKey],
      );
      return row?.request_id ?? null;
    });
  }

  insertFact(params: {
    requestId: string;
    owner: string;
    workspaceId: string;
    origin: unknown;
    idempotencyKey: string;
    deadlineAtMs: number;
    delivery: RuntimeRequestDto['delivery'];
    presentation?: unknown;
    policyInstanceId?: string | null;
    policyRevision?: string | null;
  }): void {
    this.db.runImmediate((tx) => {
      tx.run(
        `INSERT INTO request_facts(
          request_id, owner, workspace_id, origin_json, version, idempotency_key,
          deadline, delivery, presentation_json, policy_instance, policy_revision
        ) VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?)`,
        [
          params.requestId,
          params.owner,
          params.workspaceId,
          JSON.stringify(params.origin),
          params.idempotencyKey,
          params.deadlineAtMs,
          params.delivery,
          params.presentation ? JSON.stringify(params.presentation) : null,
          params.policyInstanceId ?? null,
          params.policyRevision ?? null,
        ],
      );
    });
  }

  recordCommit(requestId: string, version: number): void {
    this.db.runImmediate((tx) => {
      tx.run('INSERT INTO request_commits(request_id, version) VALUES (?, ?)', [requestId, version]);
    });
  }

  getLatestCommitSeq(): number {
    return this.db.runRead((tx) => {
      const row = tx.get<{ seq: number | null }>('SELECT MAX(seq) AS seq FROM request_commits');
      return Number(row?.seq ?? 0);
    });
  }

  updateFactPolicy(requestId: string, owner: string, policyInstanceId: string, policyRevision: string): void {
    this.db.runImmediate((tx) => {
      tx.run(
        'UPDATE request_facts SET policy_instance = ?, policy_revision = ?, version = version + 1 WHERE request_id = ? AND owner = ?',
        [policyInstanceId, policyRevision, requestId, owner],
      );
    });
  }

  updateFactDecision(
    requestId: string,
    owner: string,
    delivery: RuntimeRequestDto['delivery'],
    decisionReceipt: RuntimeRequestDto['decisionReceipt'],
  ): void {
    this.db.runImmediate((tx) => {
      tx.run(
        'UPDATE request_facts SET version = version + 1, delivery = ?, decision_receipt_json = ? WHERE request_id = ? AND owner = ?',
        [delivery, decisionReceipt ? JSON.stringify(decisionReceipt) : null, requestId, owner],
      );
    });
  }

  markDeliverySending(requestId: string, owner: string, now = Date.now()): void {
    this.db.runImmediate((tx) => {
      tx.run(
        "UPDATE request_facts SET delivery = 'sending', version = version + 1 WHERE request_id = ? AND owner = ?",
        [requestId, owner],
      );
      tx.run(
        "INSERT INTO request_delivery_attempts VALUES (?, 'sending', ?, NULL) ON CONFLICT(request_id) DO UPDATE SET state = 'sending', started_at = excluded.started_at",
        [requestId, now],
      );
    });
  }

  markDeliveryFinished(
    requestId: string,
    owner: string,
    delivery: RuntimeRequestDto['delivery'],
    now = Date.now(),
  ): void {
    this.db.runImmediate((tx) => {
      tx.run(
        'UPDATE request_facts SET delivery = ?, version = version + 1 WHERE request_id = ? AND owner = ?',
        [delivery, requestId, owner],
      );
      tx.run('UPDATE request_delivery_attempts SET state = ?, finished_at = ? WHERE request_id = ?', [
        delivery,
        now,
        requestId,
      ]);
    });
  }

  markFactTerminated(
    requestId: string,
    owner: string,
    reason: string,
    delivery: RuntimeRequestDto['delivery'],
  ): void {
    this.db.runImmediate((tx) => {
      tx.run(
        'UPDATE request_facts SET version = version + 1, terminal_reason = ?, delivery = ? WHERE request_id = ? AND owner = ?',
        [reason, delivery, requestId, owner],
      );
    });
  }

  markFactClosed(requestId: string, owner: string): void {
    this.db.runImmediate((tx) => {
      tx.run('UPDATE request_facts SET closed = 1, version = version + 1 WHERE request_id = ? AND owner = ?', [
        requestId,
        owner,
      ]);
    });
  }

  bumpFactVersion(requestId: string, owner: string): void {
    this.db.runImmediate((tx) => {
      tx.run('UPDATE request_facts SET version = version + 1 WHERE request_id = ? AND owner = ?', [
        requestId,
        owner,
      ]);
    });
  }

  recordToolResult(requestId: string, owner: string, state: 'succeeded' | 'failed', now = Date.now()): void {
    this.db.runImmediate((tx) => {
      tx.run('INSERT OR REPLACE INTO request_tool_results VALUES (?, ?, ?)', [requestId, state, now]);
      tx.run('UPDATE request_facts SET version = version + 1 WHERE request_id = ? AND owner = ?', [
        requestId,
        owner,
      ]);
    });
  }

  recordModeReceipt(sessionId: string, receipt: RequestModeReceiptDto): void {
    const json = JSON.stringify(receipt);
    this.db.runImmediate((tx) => {
      tx.run('INSERT OR REPLACE INTO request_modes VALUES (?, ?)', [sessionId, json]);
      tx.run('INSERT INTO request_mode_history(session_id, receipt_json) VALUES (?, ?)', [sessionId, json]);
    });
  }

  getModeReceipt(sessionId: string): RequestModeReceiptDto | null {
    return this.db.runRead((tx) => {
      const row = tx.get<{ receipt_json: string }>('SELECT receipt_json FROM request_modes WHERE session_id = ?', [
        sessionId,
      ]);
      return row ? (JSON.parse(row.receipt_json) as RequestModeReceiptDto) : null;
    });
  }
}

export function mapApproval(row: ApprovalRow): ApprovalRequest {
  const annotations = safeJsonParse<ApprovalRequest['annotations']>(row.annotations_json ?? null, undefined);
  const supportedDecisions = safeJsonParse<string[] | undefined>(row.supported_decisions_json ?? null, undefined);
  const questionSpec = safeJsonParse<UserQuestionSpec | null>(row.question_spec_json ?? null, null);
  const questionAnswer = safeJsonParse<UserQuestionAnswer | null>(row.question_answer_json ?? null, null);
  const secretSpec = safeJsonParse<SecretRequestSpec | null>(row.secret_spec_json ?? null, null);
  const inferredKind: RuntimeRequestKind =
    (row.kind as RuntimeRequestKind) ||
    (row.tool_kind === 'file_edit'
      ? 'file_change_approval'
      : row.tool_kind === 'mcp'
        ? 'mcp_tool_approval'
        : 'command_approval');
  return {
    id: row.id,
    sessionId: row.session_id,
    ...(row.parent_session_id ? { parentSessionId: row.parent_session_id } : {}),
    ...(row.instance_id ? { instanceId: row.instance_id } : {}),
    nativeRequestId: row.native_request_id,
    kind: inferredKind,
    toolName: row.tool_name,
    toolKind: row.tool_kind as ToolKind,
    summary: row.summary,
    input: safeJsonParse<unknown>(row.input_json, {}),
    diffPreview: row.diff_preview,
    riskLevel: row.risk_level as RiskLevel,
    ...(supportedDecisions?.length ? { supportedDecisions } : {}),
    ...(questionSpec ? { questionSpec } : {}),
    ...(questionAnswer ? { questionAnswer } : {}),
    ...(secretSpec ? { secretSpec } : {}),
    ...(row.secret_provided === 1 ? { secretProvided: true } : {}),
    status: row.status as ApprovalStatus,
    resolvedBy: row.resolved_by as 'desktop' | 'mobile' | 'auto' | null,
    decision: row.decision as ApprovalDecision | null,
    comment: row.comment,
    ...(annotations?.length ? { annotations } : {}),
    createdAt: row.created_at,
    resolvedAt: row.resolved_at,
  };
}

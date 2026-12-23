import path from 'node:path';
import {
  SESSION_DATA_CONTRACT,
  PluginApiError,
  type Disposer,
  type PluginSqlCommitMetaV1,
  type PluginSqlResourceV1,
  type PluginSqlTxV1,
} from '@harnessmate/plugin-api';
import type {
  CanonicalEvent,
  CanonicalEventType,
  ContextInjectionDriver,
  ContextSyncMode,
  DailyTokenBucket,
  DiscoveredCliSession,
  HarnessKind,
  PermissionMode,
  PluginPanelQuery,
  PluginProjection,
  PluginTurnRow,
  ReasoningEffort,
  Session,
  SessionHarnessBinding,
  SessionRunRecord,
  SessionRunStatus,
  SessionStatus,
  TokenUsage,
  TurnBlockRecord,
  TurnBlockStatus,
  Workspace,
} from '@harnessmate/protocol';
import type { UsageHistoryHint } from '@harnessmate/plugin-api';
import { usageDelta, hasCounters, readUsageLog } from './usage-log.js';
import { sessionDataMigration } from './persistence.js';

import { localUsageDay } from '../../core/usage-day.js';

export interface SessionTurnReceiptRecord {
  sessionId: string;
  requestId: string;
  requestHash: string;
  turnId: string;
  runId: string;
  status: 'running' | 'completed' | 'failed' | 'cancelled' | 'unknown';
  runtimeInstanceId: string;
  runtimeRunId: string;
  createdAt: number;
  updatedAt: number;
}

export interface LocalHarnessUsageAggregate {
  harnessId: string;
  sessionCount: number;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  costUsd: number;
}

export interface LocalInstanceUsageAggregate extends LocalHarnessUsageAggregate {
  instanceId: string;
  dailyBuckets: DailyTokenBucket[];
}

type DailyUsage = import('@harnessmate/plugin-api').SessionUsageAggregateDto['dailyBuckets'][number];

interface DetailedInstanceUsageAggregate extends LocalInstanceUsageAggregate {
  dailyUsage: DailyUsage[];
}

export type SessionChangeKind = 'upsert_item' | 'upsert_session' | 'delete_session' | 'delete_item';

export interface HistoryImportMappingRecord {
  sourceId: string;
  nativeSessionId: string;
  sessionId: string;
  legacySource?: string | null;
  sourceInstanceId?: string | null;
  sourcePath?: string | null;
  harnessKind?: string | null;
  createdAt: number;
}

export interface HistoryImportReceiptRecord {
  requestId: string;
  requestHash: string;
  sessionId: string;
  disposition: 'created' | 'reused';
  partial: boolean;
  warnings: string[];
  createdAt: number;
}

export interface SnapshotTurnItemRow {
  sessionId: string;
  sessionTitle: string;
  workspaceId: string;
  itemId: string;
  turnId: string;
  turnSeq: number;
  driverId: string;
  blockType: string;
  textBody: string;
  createdAt: number;
  updatedAt: number;
}

export interface CommittedChangeRawRow {
  changeSeq: number;
  kind: SessionChangeKind;
  sessionId: string;
  workspaceId: string;
  itemId: string | null;
  committedAt: number;
  payloadJson: string | null;
  turnId: string | null;
  turnSeq: number | null;
  driverId: string | null;
  blockType: string | null;
  textBody: string | null;
  itemPayloadJson: string | null;
  itemCreatedAt: number | null;
  itemUpdatedAt: number | null;
  sessionTitle: string | null;
  harnessId: string | null;
  harnessKind: string | null;
  sessionStatus: string | null;
  sessionUpdatedAt: number | null;
}

interface WorkspaceRow {
  id: string;
  name: string;
  root_path: string;
  is_git_repo: number;
  git_branch: string | null;
  created_at: number;
}

interface SessionRow {
  id: string;
  workspace_id: string;
  harness_id: string;
  harness_kind: string;
  native_session_id: string | null;
  parent_session_id?: string | null;
  forked_from_turn_seq?: number | null;
  fork_mode?: string | null;
  import_mode?: string | null;
  import_source?: string | null;
  participating_harnesses_json: string | null;
  context_sync_mode: string | null;
  cwd: string;
  worktree_branch: string | null;
  title: string;
  status: string;
  model: string | null;
  actual_model: string | null;
  model_rerouted_reason: string | null;
  reasoning_effort: string | null;
  permission_mode: string;
  last_seq: number;
  usage_json: string | null;
  created_at: number;
  updated_at: number;
  pending_approval_count?: number;
}

interface BindingRow {
  session_id: string;
  harness_id: string;
  harness_kind: string;
  native_session_id: string | null;
  last_model: string | null;
  last_actual_model: string | null;
  last_effort: string | null;
  synced_up_to_seq: number;
  driver_used: string | null;
  updated_at: number;
}

interface EventRow {
  session_id: string;
  seq: number;
  type: string;
  turn_id: string | null;
  payload_json: string;
  created_at: number;
}

interface TurnItemRow {
  item_id: string;
  session_id: string;
  turn_id: string | null;
  seq: number;
  instance_id: string;
  driver_id: string;
  block_type: string;
  status: string;
  title: string;
  text_body: string;
  payload_json: string;
  output_omitted: number;
  omitted_bytes: number;
  raw_ref_json: string | null;
  created_at: number;
  updated_at: number;
}

interface SessionRunRow {
  run_id: string;
  session_id: string;
  turn_id: string;
  instance_id: string;
  driver_id: string;
  model: string | null;
  status: string;
  failure_class: string | null;
  usage_json: string | null;
  started_at: number;
  ended_at: number | null;
}

const SESSION_CHANGE_COMMIT_TAG_KIND = 'hm.session-data.change-seq';

interface SessionChangeCommitTag {
  readonly kind: typeof SESSION_CHANGE_COMMIT_TAG_KIND;
  readonly seq: number;
}

function isSessionChangeCommitTag(value: unknown): value is SessionChangeCommitTag {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as { kind?: unknown }).kind === SESSION_CHANGE_COMMIT_TAG_KIND &&
    typeof (value as { seq?: unknown }).seq === 'number'
  );
}

function safeJsonParse<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function isSecretTurnBlock(blockType: string, payload?: Record<string, unknown>): boolean {
  return blockType === 'secret_request' || (blockType === 'runtime_request' && payload?.kind === 'secret_request');
}

function mapWorkspace(row: WorkspaceRow): Workspace {
  return {
    id: row.id,
    name: row.name,
    rootPath: row.root_path,
    isGitRepo: row.is_git_repo === 1,
    gitBranch: row.git_branch,
    createdAt: row.created_at,
  };
}

function mapBinding(row: BindingRow): SessionHarnessBinding {
  return {
    sessionId: row.session_id,
    harnessId: row.harness_id,
    harnessKind: row.harness_kind as HarnessKind,
    nativeSessionId: row.native_session_id,
    lastModel: row.last_model,
    lastActualModel: row.last_actual_model,
    lastEffort: row.last_effort as ReasoningEffort | null,
    syncedUpToSeq: row.synced_up_to_seq ?? 0,
    driverUsed: (row.driver_used as ContextInjectionDriver | null) ?? null,
    updatedAt: row.updated_at,
  };
}

function mapSession(row: SessionRow, bindings?: SessionHarnessBinding[]): Session {
  const parsedParticipating = safeJsonParse<string[]>(row.participating_harnesses_json, []);
  const participatingSet = new Set<string>(parsedParticipating);
  if (row.harness_id) participatingSet.add(row.harness_id);
  if (bindings) {
    for (const b of bindings) {
      if (b.harnessId) participatingSet.add(b.harnessId);
    }
  }

  return {
    id: row.id,
    workspaceId: row.workspace_id,
    harnessId: row.harness_id,
    harnessKind: row.harness_kind as HarnessKind,
    nativeSessionId: row.native_session_id,
    ...(row.parent_session_id ? { parentSessionId: row.parent_session_id } : {}),
    ...(row.forked_from_turn_seq != null ? { forkedFromTurnSeq: row.forked_from_turn_seq } : {}),
    ...(row.fork_mode ? { forkMode: row.fork_mode as 'native' | 'portable' } : {}),
    ...(row.import_mode ? { importMode: row.import_mode as 'mirror' | 'attach' } : {}),
    ...(row.import_source ? { importSource: row.import_source } : {}),
    participatingHarnesses: Array.from(participatingSet),
    contextSyncMode: (row.context_sync_mode as ContextSyncMode) || 'auto',
    bindings,
    cwd: row.cwd,
    worktreeBranch: row.worktree_branch,
    title: row.title,
    status: row.status as SessionStatus,
    model: row.model,
    actualModel: row.actual_model ?? null,
    modelReroutedReason: row.model_rerouted_reason ?? null,
    reasoningEffort: row.reasoning_effort as ReasoningEffort | null,
    permissionMode: row.permission_mode as PermissionMode,
    lastSeq: row.last_seq,
    usage: safeJsonParse<TokenUsage | null>(row.usage_json, null),
    pendingApprovalCount: row.pending_approval_count ?? 0,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapTurnItem(row: TurnItemRow): TurnBlockRecord {
  return {
    itemId: row.item_id,
    schemaVersion: 2,
    sessionId: row.session_id,
    turnId: row.turn_id,
    seq: row.seq,
    instanceId: row.instance_id,
    driverId: row.driver_id,
    blockType: row.block_type,
    status: row.status as TurnBlockStatus,
    title: row.title,
    textBody: row.text_body,
    payload: safeJsonParse<Record<string, unknown>>(row.payload_json, {}),
    outputOmitted: row.output_omitted === 1,
    omittedBytes: row.omitted_bytes ?? 0,
    rawRef: safeJsonParse<TurnBlockRecord['rawRef']>(row.raw_ref_json, null),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapSessionRun(row: SessionRunRow): SessionRunRecord {
  return {
    runId: row.run_id,
    sessionId: row.session_id,
    turnId: row.turn_id,
    instanceId: row.instance_id,
    driverId: row.driver_id,
    model: row.model,
    status: row.status as SessionRunStatus,
    failureClass: row.failure_class,
    usage: safeJsonParse<TokenUsage | null>(row.usage_json, null),
    startedAt: row.started_at,
    endedAt: row.ended_at,
  };
}

/**
 * Authoritative SQLite repository owned by `hm.plugin.session-data-default`.
 *
 * Constructed exclusively over the public `PluginSqlResourceV1` (`ctx.db`) or an
 * equivalent plugin-owned SQL connection — zero dependency on `HarnessMateStore`
 * or `getStoreView`.
 */
export class SessionDataRepository {
  constructor(private readonly db: PluginSqlResourceV1) {}

  ensureMigrated() {
    const status = this.db.runMigration(sessionDataMigration);
    if (!status.compatible) {
      throw new PluginApiError(
        'E_SERVICE_UNAVAILABLE',
        `Session database schema ${status.storedVersion} is newer than supported (${status.supportedVersion}). Upgrade HarnessMate to open it.`,
      );
    }
    if (!this.db.tableExists('session_turn_receipts')) {
      this.db.runImmediate((tx) => {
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
        `);
      });
    }
    return status;
  }

  runImmediate<T>(fn: (tx: PluginSqlTxV1) => T): T {
    return this.db.runImmediate(fn);
  }

  runRead<T>(fn: (tx: PluginSqlTxV1) => T): T {
    return this.db.runRead(fn);
  }

  tableExists(tableName: string): boolean {
    return this.db.tableExists(tableName);
  }

  /**
   * Subscribes to outermost transaction commits that wrote to `session_change_log`.
   * Backed by the domain-agnostic `PluginSqlResourceV1.onCommit` hook so rollback,
   * nested transaction deferral, listener isolation, and generation revocation are
   * enforced uniformly.
   */
  onSessionChangeCommitted(listener: (latestSeq: number) => void): Disposer {
    if (!this.db.onCommit) {
      return () => {};
    }
    return this.db.onCommit((commit: PluginSqlCommitMetaV1) => {
      let maxSeq: number | null = null;
      for (const tag of commit.tags) {
        if (isSessionChangeCommitTag(tag)) {
          maxSeq = maxSeq === null ? tag.seq : Math.max(maxSeq, tag.seq);
        }
      }
      if (maxSeq !== null) {
        listener(maxSeq);
      }
    });
  }

  markCommittedChangeSeqInTx(tx: PluginSqlTxV1, seq: number): void {
    tx.recordCommitMeta?.({ kind: SESSION_CHANGE_COMMIT_TAG_KIND, seq } satisfies SessionChangeCommitTag);
  }

  appendSessionChangeInTx(
    tx: PluginSqlTxV1,
    kind: SessionChangeKind,
    sessionId: string,
    workspaceId: string,
    itemId: string | null = null,
    payload?: Record<string, unknown>,
    committedAt = Date.now(),
  ): number {
    const res = tx.run(
      `INSERT INTO session_change_log (kind, session_id, workspace_id, item_id, payload_json, committed_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [kind, sessionId, workspaceId, itemId, payload ? JSON.stringify(payload) : null, committedAt],
    );
    const seq = Number(res.lastInsertRowid);
    this.markCommittedChangeSeqInTx(tx, seq);
    return seq;
  }

  upsertResourceOwnerInTx(
    tx: PluginSqlTxV1,
    resourceType: 'workspace' | 'session',
    resourceId: string,
    instanceId: string,
    workspaceId: string | null,
    updatedAt = Date.now(),
    contract = SESSION_DATA_CONTRACT,
  ): void {
    if (!tx.tableExists('resource_owners')) return;
    tx.run(
      `INSERT INTO resource_owners (resource_type, resource_id, contract, instance_id, workspace_id, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(resource_type, resource_id, contract) DO UPDATE SET
         instance_id = excluded.instance_id,
         workspace_id = COALESCE(excluded.workspace_id, resource_owners.workspace_id),
         updated_at = excluded.updated_at`,
      [resourceType, resourceId, contract, instanceId, workspaceId, updatedAt],
    );
  }

  deleteResourceOwnerInTx(
    tx: PluginSqlTxV1,
    resourceType: 'workspace' | 'session',
    resourceId: string,
    contract = SESSION_DATA_CONTRACT,
  ): void {
    if (!tx.tableExists('resource_owners')) return;
    tx.run(
      'DELETE FROM resource_owners WHERE resource_type = ? AND resource_id = ? AND contract = ?',
      [resourceType, resourceId, contract],
    );
  }

  /**
   * Idempotently backfills `resource_owners` for existing SQLite workspaces/sessions
   * when this plugin activates, without overwriting any external provider's ownership.
   */
  backfillResourceOwners(instanceId: string, contract = SESSION_DATA_CONTRACT): void {
    this.db.runImmediate((tx) => {
      if (!tx.tableExists('resource_owners')) return;
      const now = Date.now();
      if (tx.tableExists('workspaces')) {
        const wsRows = tx.query<{ id: string }>('SELECT id FROM workspaces');
        for (const ws of wsRows) {
          tx.run(
            `INSERT OR IGNORE INTO resource_owners (resource_type, resource_id, contract, instance_id, workspace_id, updated_at)
             VALUES ('workspace', ?, ?, ?, ?, ?)`,
            [ws.id, contract, instanceId, ws.id, now],
          );
        }
      }
      if (tx.tableExists('sessions')) {
        const sessRows = tx.query<{ id: string; workspace_id: string }>('SELECT id, workspace_id FROM sessions');
        for (const sess of sessRows) {
          tx.run(
            `INSERT OR IGNORE INTO resource_owners (resource_type, resource_id, contract, instance_id, workspace_id, updated_at)
             VALUES ('session', ?, ?, ?, ?, ?)`,
            [sess.id, contract, instanceId, sess.workspace_id, now],
          );
        }
      }
    });
  }

  // ── Workspaces ───────────────────────────────────────────────────────

  listWorkspaces(): Workspace[] {
    return this.db.runRead((tx) => {
      if (!tx.tableExists('workspaces')) return [];
      const rows = tx.query<WorkspaceRow>('SELECT * FROM workspaces ORDER BY created_at DESC');
      return rows.map(mapWorkspace);
    });
  }

  getWorkspace(id: string): Workspace | null {
    return this.db.runRead((tx) => {
      if (!tx.tableExists('workspaces')) return null;
      const row = tx.get<WorkspaceRow>('SELECT * FROM workspaces WHERE id = ?', [id]);
      return row ? mapWorkspace(row) : null;
    });
  }

  getWorkspaceByPath(rootPath: string): Workspace | null {
    return this.db.runRead((tx) => {
      if (!tx.tableExists('workspaces')) return null;
      const row = tx.get<WorkspaceRow>('SELECT * FROM workspaces WHERE root_path = ?', [rootPath]);
      return row ? mapWorkspace(row) : null;
    });
  }

  createWorkspace(ws: Workspace, ownerInstanceId?: string): Workspace {
    return this.db.runImmediate((tx) => {
      tx.run(
        `INSERT INTO workspaces (id, name, root_path, is_git_repo, git_branch, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [ws.id, ws.name, ws.rootPath, ws.isGitRepo ? 1 : 0, ws.gitBranch ?? null, ws.createdAt],
      );
      if (ownerInstanceId) {
        this.upsertResourceOwnerInTx(tx, 'workspace', ws.id, ownerInstanceId, ws.id, ws.createdAt);
      }
      return ws;
    });
  }

  updateWorkspaceSettings(
    id: string,
    expectedRootPath: string,
    name?: string,
    root?: { path: string; isGitRepo: boolean; gitBranch: string | null },
  ): Workspace | null {
    return this.db.runImmediate((tx) => {
      const row = tx.get<WorkspaceRow>('SELECT * FROM workspaces WHERE id = ?', [id]);
      if (!row) return null;
      const current = mapWorkspace(row);
      if (current.rootPath !== expectedRootPath) {
        throw new PluginApiError('E_CONFLICT', '项目目录已更改，请重新打开项目设置。');
      }
      if (root) {
        if (tx.get('SELECT id FROM sessions WHERE workspace_id = ? LIMIT 1', [id])) {
          throw new PluginApiError('E_CONFLICT', '项目已有会话（包括归档和镜像），不能更改目录。');
        }
        const overlaps = (a: string, b: string) => {
          const contains = (base: string, candidate: string) => {
            const rel = path.relative(base,candidate);
            return !rel || (rel !== '..' && !rel.startsWith('..'+path.sep) && !path.isAbsolute(rel));
          };
          return contains(a,b) || contains(b,a);
        };
        const existing = tx.query<{ root_path: string }>('SELECT root_path FROM workspaces WHERE id != ?', [id]);
        if (existing.some(other=>overlaps(other.root_path,root.path))) {
          throw new PluginApiError('E_CONFLICT', '目标目录与另一项目的目录重叠。');
        }
        tx.run('UPDATE workspaces SET name = ?, root_path = ?, is_git_repo = ?, git_branch = ? WHERE id = ?', [
          name ?? current.name, root.path, root.isGitRepo ? 1 : 0, root.gitBranch, id,
        ]);
      } else if (name !== undefined) {
        tx.run('UPDATE workspaces SET name = ? WHERE id = ?', [name, id]);
      }
      return {...current, name: name ?? current.name, ...(root
        ? { rootPath: root.path, isGitRepo: root.isGitRepo, gitBranch: root.gitBranch }
        : {})};
    });
  }

  updateWorkspaceGit(id: string, isGitRepo: boolean, gitBranch: string | null): void {
    this.db.runImmediate((tx) => {
      tx.run('UPDATE workspaces SET is_git_repo = ?, git_branch = ? WHERE id = ?', [
        isGitRepo ? 1 : 0,
        gitBranch,
        id,
      ]);
    });
  }

  deleteWorkspace(id: string, cleanupOwnerContract?: string): boolean {
    return this.db.runImmediate((tx) => {
      const sessions = tx.query<{ id: string }>('SELECT id FROM sessions WHERE workspace_id = ?', [id]);
      const res = tx.run('DELETE FROM workspaces WHERE id = ?', [id]);
      const deleted = res.changes > 0;
      if (deleted) {
        const now = Date.now();
        for (const s of sessions) {
          this.appendSessionChangeInTx(tx, 'delete_session', s.id, id, null, undefined, now);
          if (cleanupOwnerContract) {
            this.deleteResourceOwnerInTx(tx, 'session', s.id, cleanupOwnerContract);
          }
        }
        if (cleanupOwnerContract) {
          this.deleteResourceOwnerInTx(tx, 'workspace', id, cleanupOwnerContract);
        }
      }
      return deleted;
    });
  }

  // ── Sessions ─────────────────────────────────────────────────────────

  listSessions(filter?: {
    workspaceId?: string;
    harnessId?: string;
    includeArchived?: boolean;
  }): Session[] {
    return this.db.runRead((tx) => {
      if (!tx.tableExists('sessions')) return [];
      const clauses: string[] = [];
      const params: (string | number)[] = [];

      if (filter?.workspaceId) {
        clauses.push('s.workspace_id = ?');
        params.push(filter.workspaceId);
      }
      if (filter?.harnessId) {
        clauses.push(
          '(s.harness_id = ? OR EXISTS (SELECT 1 FROM session_harness_bindings b WHERE b.session_id = s.id AND b.harness_id = ?))',
        );
        params.push(filter.harnessId, filter.harnessId);
      }
      if (!filter?.includeArchived) {
        clauses.push("s.status != 'archived'");
      }

      const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
      const pendingExpr = tx.tableExists('approvals')
        ? "(SELECT COUNT(*) FROM approvals a WHERE a.session_id = s.id AND a.status = 'pending')"
        : '0';
      const rows = tx.query<SessionRow>(
        `SELECT s.*,
                ${pendingExpr} AS pending_approval_count
         FROM sessions s
         ${where}
         ORDER BY s.updated_at DESC`,
        params,
      );

      const allBindings = tx.query<BindingRow>('SELECT * FROM session_harness_bindings ORDER BY updated_at DESC');
      const bindingsBySession = new Map<string, SessionHarnessBinding[]>();
      for (const b of allBindings) {
        const list = bindingsBySession.get(b.session_id) ?? [];
        list.push(mapBinding(b));
        bindingsBySession.set(b.session_id, list);
      }

      return rows.map((row) => mapSession(row, bindingsBySession.get(row.id) ?? []));
    });
  }

  getSession(id: string): Session | null {
    return this.db.runRead((tx) => this.getSessionInTx(tx, id));
  }

  private getSessionInTx(tx: PluginSqlTxV1, id: string): Session | null {
    if (!tx.tableExists('sessions')) return null;
    const pendingExpr = tx.tableExists('approvals')
      ? "(SELECT COUNT(*) FROM approvals a WHERE a.session_id = s.id AND a.status = 'pending')"
      : '0';
    const row = tx.get<SessionRow>(
      `SELECT s.*,
              ${pendingExpr} AS pending_approval_count
       FROM sessions s
       WHERE s.id = ?`,
      [id],
    );
    if (!row) return null;
    const bindings = tx
      .query<BindingRow>('SELECT * FROM session_harness_bindings WHERE session_id = ? ORDER BY updated_at DESC', [id])
      .map(mapBinding);
    return mapSession(row, bindings);
  }

  listSessionIds(): string[] {
    return this.db.runRead((tx) => {
      if (!tx.tableExists('sessions')) return [];
      return tx.query<{ id: string }>('SELECT id FROM sessions').map(({ id }) => id);
    });
  }

  createSession(
    session: Session,
    opts?: { ownerInstanceId?: string; initializeLegacyTaskState?: boolean; expectedWorkspaceRootPath?: string },
  ): Session {
    return this.db.runImmediate((tx) => {
      if (opts?.expectedWorkspaceRootPath !== undefined) {
        const work = tx.get<{ root_path: string }>('SELECT root_path FROM workspaces WHERE id = ?', [session.workspaceId]);
        if (work?.root_path !== opts.expectedWorkspaceRootPath) {
          throw new PluginApiError('E_CONFLICT', '项目目录在创建会话期间已更改，请重试。');
        }
      }
      const participating =
        session.participatingHarnesses && session.participatingHarnesses.length > 0
          ? session.participatingHarnesses
          : [session.harnessId];
      tx.run(
        `INSERT INTO sessions (
          id, workspace_id, harness_id, harness_kind, native_session_id,
          parent_session_id, forked_from_turn_seq, fork_mode, import_mode, import_source,
          participating_harnesses_json, context_sync_mode,
          cwd, worktree_branch,
          title, status, model, actual_model, model_rerouted_reason, reasoning_effort, permission_mode,
          last_seq, usage_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          session.id,
          session.workspaceId,
          session.harnessId,
          session.harnessKind,
          session.nativeSessionId,
          session.parentSessionId ?? null,
          session.forkedFromTurnSeq ?? null,
          session.forkMode ?? null,
          session.importMode ?? null,
          session.importSource ?? null,
          JSON.stringify(participating),
          session.contextSyncMode ?? 'auto',
          session.cwd,
          session.worktreeBranch ?? null,
          session.title,
          session.status,
          session.model,
          session.actualModel ?? null,
          session.modelReroutedReason ?? null,
          session.reasoningEffort,
          session.permissionMode,
          session.lastSeq,
          session.usage ? JSON.stringify(session.usage) : null,
          session.createdAt,
          session.updatedAt,
        ],
      );

      this.upsertSessionBindingInTx(tx, {
        sessionId: session.id,
        harnessId: session.harnessId,
        harnessKind: session.harnessKind,
        nativeSessionId: session.nativeSessionId,
        lastModel: session.model,
        lastActualModel: session.actualModel ?? null,
        lastEffort: session.reasoningEffort,
        syncedUpToSeq: session.lastSeq,
        driverUsed: null,
        updatedAt: session.updatedAt,
      });

      if (opts?.ownerInstanceId) {
        this.upsertResourceOwnerInTx(tx, 'session', session.id, opts.ownerInstanceId, session.workspaceId, session.updatedAt);
        this.upsertResourceOwnerInTx(tx, 'workspace', session.workspaceId, opts.ownerInstanceId, session.workspaceId, session.updatedAt);
      }

      if (opts?.initializeLegacyTaskState && tx.tableExists('session_task_state')) {
        tx.run(
          `INSERT OR IGNORE INTO session_task_state (
            session_id, objective, steps_json, decisions_json, touched_files_json,
            verifications_json, blockers_json, pinned_facts_json, failed_attempts_json,
            rolling_summary, summarized_up_to_seq, version, ledger_file_path, updated_at
          ) VALUES (?, '', '[]', '[]', '[]', '[]', '[]', '[]', '[]', '', 0, 1, NULL, ?)`,
          [session.id, session.updatedAt],
        );
      }

      this.appendSessionChangeInTx(tx, 'upsert_session', session.id, session.workspaceId, null, {
        title: session.title,
        status: session.status,
        harnessId: session.harnessId,
        harnessKind: session.harnessKind,
      });

      return this.getSessionInTx(tx, session.id)!;
    });
  }

  updateSession(
    id: string,
    patch: Partial<{
      harnessId: string;
      harnessKind: HarnessKind;
      nativeSessionId: string | null;
      participatingHarnesses: string[];
      contextSyncMode: ContextSyncMode;
      title: string;
      status: SessionStatus;
      model: string | null;
      actualModel: string | null;
      modelReroutedReason: string | null;
      reasoningEffort: ReasoningEffort | null;
      permissionMode: PermissionMode;
      usage: TokenUsage | null;
      worktreeBranch: string | null;
      cwd: string;
      updatedAt: number;
    }>,
  ): Session | null {
    return this.db.runImmediate((tx) => {
      const sets: string[] = [];
      const params: (string | number | null)[] = [];

      if (patch.harnessId !== undefined) {
        sets.push('harness_id = ?');
        params.push(patch.harnessId);
      }
      if (patch.harnessKind !== undefined) {
        sets.push('harness_kind = ?');
        params.push(patch.harnessKind);
      }
      if (patch.nativeSessionId !== undefined) {
        sets.push('native_session_id = ?');
        params.push(patch.nativeSessionId);
      }
      if (patch.participatingHarnesses !== undefined) {
        sets.push('participating_harnesses_json = ?');
        params.push(JSON.stringify(patch.participatingHarnesses));
      }
      if (patch.contextSyncMode !== undefined) {
        sets.push('context_sync_mode = ?');
        params.push(patch.contextSyncMode);
      }
      if (patch.title !== undefined) {
        sets.push('title = ?');
        params.push(patch.title);
      }
      if (patch.status !== undefined) {
        sets.push('status = ?');
        params.push(patch.status);
      }
      if (patch.model !== undefined) {
        sets.push('model = ?');
        params.push(patch.model);
      }
      if (patch.actualModel !== undefined) {
        sets.push('actual_model = ?');
        params.push(patch.actualModel);
      }
      if (patch.modelReroutedReason !== undefined) {
        sets.push('model_rerouted_reason = ?');
        params.push(patch.modelReroutedReason);
      }
      if (patch.reasoningEffort !== undefined) {
        sets.push('reasoning_effort = ?');
        params.push(patch.reasoningEffort);
      }
      if (patch.permissionMode !== undefined) {
        sets.push('permission_mode = ?');
        params.push(patch.permissionMode);
      }
      if (patch.usage !== undefined) {
        sets.push('usage_json = ?');
        params.push(patch.usage ? JSON.stringify(patch.usage) : null);
      }
      if (patch.worktreeBranch !== undefined) {
        sets.push('worktree_branch = ?');
        params.push(patch.worktreeBranch);
      }
      if (patch.cwd !== undefined) {
        sets.push('cwd = ?');
        params.push(patch.cwd);
      }

      const updatedAt = patch.updatedAt ?? Date.now();
      sets.push('updated_at = ?');
      params.push(updatedAt);
      params.push(id);

      const res = tx.run(`UPDATE sessions SET ${sets.join(', ')} WHERE id = ?`, params);
      const updated = this.getSessionInTx(tx, id);
      if (res.changes > 0 && updated) {
        this.appendSessionChangeInTx(
          tx,
          'upsert_session',
          updated.id,
          updated.workspaceId,
          null,
          {
            title: updated.title,
            status: updated.status,
            harnessId: updated.harnessId,
            harnessKind: updated.harnessKind,
          },
          updatedAt,
        );
      }
      return updated;
    });
  }

  deleteSession(
    id: string,
    opts?: { cleanupOwnerContract?: string; cleanupLegacyFts?: boolean },
  ): boolean {
    return this.db.runImmediate((tx) => {
      const existing = tx.get<{ workspace_id?: string }>('SELECT workspace_id FROM sessions WHERE id = ?', [id]);
      if (opts?.cleanupLegacyFts && tx.tableExists('session_search_fts')) {
        try {
          tx.run('DELETE FROM session_search_fts WHERE session_id = ?', [id]);
        } catch {
          // ignore if FTS table is unavailable
        }
      }
      const res = tx.run('DELETE FROM sessions WHERE id = ?', [id]);
      const deleted = res.changes > 0;
      if (deleted) {
        if (existing?.workspace_id) {
          this.appendSessionChangeInTx(tx, 'delete_session', id, existing.workspace_id, null);
        }
        if (opts?.cleanupOwnerContract) {
          this.deleteResourceOwnerInTx(tx, 'session', id, opts.cleanupOwnerContract);
        }
      }
      return deleted;
    });
  }

  updateSessionForkMeta(
    id: string,
    meta: { parentSessionId?: string | null; forkedFromTurnSeq?: number | null; forkMode?: 'native' | 'portable' | null },
  ): Session | null {
    return this.db.runImmediate((tx) => {
      tx.run(
        `UPDATE sessions
         SET parent_session_id = ?, forked_from_turn_seq = ?, fork_mode = ?, updated_at = ?
         WHERE id = ?`,
        [
          meta.parentSessionId ?? null,
          meta.forkedFromTurnSeq ?? null,
          meta.forkMode ?? null,
          Date.now(),
          id,
        ],
      );
      return this.getSessionInTx(tx, id);
    });
  }

  // ── Usage Aggregates (Session + Session Runs) ────────────────────────

  getUsageAggregatesByHarness(): Map<string, LocalHarnessUsageAggregate> {
    return this.db.runRead((tx) => {
      const map = new Map<string, LocalHarnessUsageAggregate>();
      if (!tx.tableExists('sessions')) return map;
      const rows = tx.query<{ harness_id: string; usage_json: string | null }>(
        'SELECT harness_id, usage_json FROM sessions',
      );
      for (const row of rows) {
        let agg = map.get(row.harness_id);
        if (!agg) {
          agg = {
            harnessId: row.harness_id,
            sessionCount: 0,
            inputTokens: 0,
            outputTokens: 0,
            cachedTokens: 0,
            costUsd: 0,
          };
          map.set(row.harness_id, agg);
        }
        agg.sessionCount += 1;
        const usage = safeJsonParse<TokenUsage | null>(row.usage_json, null);
        if (usage) {
          agg.inputTokens += usage.inputTokens || 0;
          agg.outputTokens += usage.outputTokens || 0;
          agg.cachedTokens += usage.cachedTokens || 0;
          agg.costUsd += usage.costUsd || 0;
        }
      }
      return map;
    });
  }

  getUsageAggregatesByInstance(hints?: UsageHistoryHint[]): Map<string, DetailedInstanceUsageAggregate> {
    return this.db.runRead((tx) => {
      const result = new Map<string, DetailedInstanceUsageAggregate>();
      if (!tx.tableExists('sessions')) return result;
      const runRows = tx.query<{
        run_id:string; session_id:string; turn_id:string; instance_id:string; native_session_id:string|null;
        usage_json:string|null; started_at:number; ended_at:number|null;
      }>(`SELECT r.run_id,r.session_id,r.turn_id,r.instance_id,r.usage_json,r.started_at,r.ended_at,b.native_session_id
          FROM session_runs r LEFT JOIN session_harness_bindings b
            ON b.session_id=r.session_id AND b.harness_id=r.instance_id`);
      const map = new Map<
        string,
        LocalHarnessUsageAggregate & { _sessions: Set<string>; _daily: Map<string, DailyUsage> }
      >();
      const covered = new Set<string>();

      const ensure = (instanceId: string) => {
        let agg = map.get(instanceId);
        if (!agg) {
          agg = {
            harnessId: instanceId,
            sessionCount: 0,
            inputTokens: 0,
            outputTokens: 0,
            cachedTokens: 0,
            costUsd: 0,
            _sessions: new Set<string>(),
            _daily: new Map<string, DailyUsage>(),
          };
          map.set(instanceId, agg);
        }
        return agg;
      };

      const cutoff = new Date();
      cutoff.setHours(0,0,0,0);
      cutoff.setDate(cutoff.getDate()-370);
      const cutoffMs = +cutoff;
      function recordUsage(agg: ReturnType<typeof ensure>, usage: TokenUsage, timestamp: number) {
        const rawInput = usage.inputTokens ?? 0;
        const outputTokens = usage.outputTokens ?? 0;
        const costUsd = usage.costUsd ?? 0;
        const inputTokens = rawInput;
        const cachedTokens = usage.cachedTokens || usage.cacheReadTokens || 0;
        agg.inputTokens += inputTokens;
        agg.outputTokens += outputTokens;
        agg.cachedTokens += cachedTokens;
        agg.costUsd += costUsd;
        if (timestamp < cutoffMs) return;
        const date = localUsageDay(timestamp);
        const bucket = agg._daily.get(date) ?? { date, inputTokens: 0, outputTokens: 0, cachedTokens: 0, costUsd: 0 };
        bucket.inputTokens += inputTokens;
        bucket.outputTokens += outputTokens;
        bucket.cachedTokens += cachedTokens;
        bucket.costUsd += costUsd;
        agg._daily.set(date, bucket);
      }
      // A session can switch engines and span many days. Its final snapshot
      // cannot be charged to its last instance or its last edit date.
      const runs = new Map<string, (typeof runRows)[number]>();
      const withEvents = new Set<string>();
      const measured = new Set<string>();
      const contextOnly = new Map<string, UsageHistoryHint>();
      for (const row of runRows) {
        runs.set(row.session_id + ':' + row.turn_id, row);
        const agg = ensure(row.instance_id);
        agg._sessions.add(row.session_id);
        const usage = safeJsonParse<TokenUsage | null>(row.usage_json, null);
        if (usage && hasCounters(usage)) {
          measured.add(row.run_id);
          covered.add(row.session_id);
          recordUsage(agg, usage, row.started_at);
        }
      }
      let previous: {session_id:string;payload_json:string} | undefined;
      for (const event of tx.query<{
        session_id:string;turn_id:string|null;payload_json:string;created_at:number;harness_id:string;
      }>(`SELECT e.session_id,e.turn_id,e.payload_json,e.created_at,s.harness_id
          FROM session_events e JOIN sessions s ON s.id=e.session_id
          WHERE e.type='usage.updated' ORDER BY e.session_id,e.seq`)) {
        const reading = usageDelta(event.payload_json,
          previous?.session_id === event.session_id ? previous.payload_json : undefined);
        previous = event;
        const run = event.turn_id ? runs.get(event.session_id + ':' + event.turn_id) : undefined;
        if (run && measured.has(run.run_id)) continue;
        const reported = safeJsonParse<{harnessId?:string}>(event.payload_json, {})?.harnessId;
        const instanceId = run?.instance_id ?? (typeof reported === 'string' && reported || event.harness_id);
        const agg = ensure(instanceId);
        agg._sessions.add(event.session_id);
        if (reading.delta && hasCounters(reading.delta)) {
          covered.add(event.session_id);
          recordUsage(agg, reading.delta, event.created_at);
          if (run) {
            contextOnly.delete(run.run_id);
            withEvents.add(run.run_id);
          }
        } else if (run?.native_session_id && !withEvents.has(run.run_id) && reading.snapshot?.contextTokens) {
          const hint = contextOnly.get(run.run_id) ?? {
            instanceId,runId:run.run_id,nativeSessionId:run.native_session_id,
            startedAt:run.started_at,endedAt:run.ended_at,contextSizes:[] as number[],
          };
          hint.contextSizes.push(reading.snapshot.contextTokens);
          contextOnly.set(run.run_id,hint);
        }
      }
      if (hints) for (const hint of contextOnly.values()) hints.push(hint);

      for (const row of tx.query<{id:string;harness_id:string;usage_json:string|null}>(
        'SELECT id,harness_id,usage_json FROM sessions')) {
        const agg = ensure(row.harness_id);
        agg._sessions.add(row.id);
        if (covered.has(row.id)) continue;
        const usage = safeJsonParse<TokenUsage | null>(row.usage_json, null);
        // Unattributed legacy snapshots contribute to lifetime counts only.
        if (usage && hasCounters(usage)) recordUsage(agg, usage, 0);
      }

      for (const [instanceId, agg] of map.entries()) {
        const dailyUsage = [...agg._daily.values()].sort((a, b) => a.date.localeCompare(b.date));
        const recent = localUsageDay(Date.now() - 13 * 86_400_000);
        const dailyBuckets = dailyUsage.filter((day) => day.date >= recent).slice(-14)
          .map(({ date, inputTokens, outputTokens }) => ({ date, tokens: inputTokens + outputTokens }));
        result.set(instanceId, {
          instanceId,
          harnessId: instanceId,
          sessionCount: agg._sessions.size,
          inputTokens: agg.inputTokens,
          outputTokens: agg.outputTokens,
          cachedTokens: agg.cachedTokens,
          costUsd: agg.costUsd,
          dailyBuckets,
          dailyUsage,
        });
      }
      return result;
    });
  }

  // ── Canonical Events ─────────────────────────────────────────────────

  appendEvent(
    sessionId: string,
    type: CanonicalEventType,
    payload: Record<string, unknown>,
    turnId: string | null = null,
    createdAt: number = Date.now(),
  ): CanonicalEvent {
    return this.db.runImmediate((tx) => {
      const row = tx.get<{ last_seq: number }>('SELECT last_seq FROM sessions WHERE id = ?', [sessionId]);
      if (!row) {
        throw new Error(`Session not found: ${sessionId}`);
      }
      const nextSeq = row.last_seq + 1;
      tx.run(
        `INSERT INTO session_events (session_id, seq, type, turn_id, payload_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [sessionId, nextSeq, type, turnId, JSON.stringify(payload), createdAt],
      );
      tx.run('UPDATE sessions SET last_seq = ?, updated_at = ? WHERE id = ?', [nextSeq, createdAt, sessionId]);

      return {
        sessionId,
        seq: nextSeq,
        type,
        turnId,
        createdAt,
        payload,
      };
    });
  }

  insertEventsBatchInTx(
    sessionId: string,
    events: Array<Omit<CanonicalEvent, 'sessionId' | 'seq'>>,
    startingSeq = 0,
  ): number {
    return this.db.runImmediate((tx) => {
      let seq = startingSeq;
      for (const ev of events) {
        seq += 1;
        tx.run(
          `INSERT INTO session_events (session_id, seq, type, turn_id, payload_json, created_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
          [sessionId, seq, ev.type, ev.turnId ?? null, JSON.stringify(ev.payload), ev.createdAt],
        );
      }
      tx.run('UPDATE sessions SET last_seq = ? WHERE id = ?', [seq, sessionId]);
      return seq;
    });
  }

  getEventsAfter(sessionId: string, afterSeq = 0, limit = 1000): CanonicalEvent[] {
    return this.db.runRead((tx) => {
      const rows = tx.query<EventRow>(
        `SELECT * FROM session_events
         WHERE session_id = ? AND seq > ?
         ORDER BY seq ASC
         LIMIT ?`,
        [sessionId, afterSeq, limit],
      );
      return rows.map((r) => ({
        sessionId: r.session_id,
        seq: r.seq,
        type: r.type as CanonicalEventType,
        turnId: r.turn_id,
        createdAt: r.created_at,
        payload: safeJsonParse<Record<string, unknown>>(r.payload_json, {}),
      }));
    });
  }

  getLastHandoffReceipt(sessionId: string, harnessId: string, nativeSessionId: string) {
    return this.db.runRead((tx) => {
      const row = tx.get<{ payload_json: string }>(
        `SELECT receipt.payload_json FROM session_events AS receipt
         WHERE receipt.session_id = ? AND receipt.type = 'handoff.snapshot_delivered'
           AND json_extract(receipt.payload_json, '$.targetHarnessId') = ?
           AND json_extract(receipt.payload_json, '$.nativeSessionId') = ?
           AND NOT EXISTS (SELECT 1 FROM session_events AS terminal
             WHERE terminal.session_id = receipt.session_id AND terminal.turn_id = receipt.turn_id
               AND terminal.type IN ('turn.failed', 'turn.cancelled'))
         ORDER BY receipt.seq DESC LIMIT 1`,
        [sessionId, harnessId, nativeSessionId],
      );
      if (!row) return;
      const payload = safeJsonParse<{ snapshotId?: string; sectionHashes?: Record<string, string> }>(
        row.payload_json,
        {},
      );
      if (payload.snapshotId && payload.sectionHashes) {
        return { snapshotId: payload.snapshotId, sectionHashes: payload.sectionHashes };
      }
      return undefined;
    });
  }

  getEventsInRange(
    sessionId: string,
    afterSeq = 0,
    upToSeq = Number.MAX_SAFE_INTEGER,
    limit = 4000,
  ): CanonicalEvent[] {
    return this.db.runRead((tx) => {
      const rows = tx.query<EventRow>(
        `SELECT * FROM session_events
         WHERE session_id = ? AND seq > ? AND seq <= ?
         ORDER BY seq ASC
         LIMIT ?`,
        [sessionId, afterSeq, upToSeq, limit],
      );
      return rows.map((r) => ({
        sessionId: r.session_id,
        seq: r.seq,
        type: r.type as CanonicalEventType,
        turnId: r.turn_id,
        createdAt: r.created_at,
        payload: safeJsonParse<Record<string, unknown>>(r.payload_json, {}),
      }));
    });
  }

  getEventsBefore(
    sessionId: string,
    beforeSeq = Number.MAX_SAFE_INTEGER,
    limit = 400,
    afterSeq = 0,
    minTurnEvents = 0,
  ): CanonicalEvent[] {
    return this.db.runRead((tx) => {
      let rows = tx.query<EventRow>(
        `SELECT * FROM session_events
         WHERE session_id = ? AND seq > ? AND seq < ?
         ORDER BY seq DESC
         LIMIT ?`,
        [sessionId, afterSeq, beforeSeq, limit],
      );

      if (minTurnEvents > 0 && rows.length >= limit) {
        let turnEventCount = 0;
        for (const r of rows) {
          if (r.turn_id !== null) turnEventCount += 1;
        }
        if (turnEventCount < minTurnEvents) {
          const anchorRows = tx.query<{ seq: number }>(
            `SELECT seq FROM session_events
             WHERE session_id = ? AND seq > ? AND seq < ? AND turn_id IS NOT NULL
             ORDER BY seq DESC
             LIMIT ?`,
            [sessionId, afterSeq, beforeSeq, minTurnEvents],
          );
          const anchorSeq = anchorRows.length > 0 ? anchorRows[anchorRows.length - 1]!.seq : undefined;
          const currentOldest = rows[rows.length - 1]!.seq;
          if (anchorSeq !== undefined && anchorSeq < currentOldest) {
            const maxSpan = Math.max(limit, 4000);
            rows = tx.query<EventRow>(
              `SELECT * FROM session_events
               WHERE session_id = ? AND seq >= ? AND seq < ?
               ORDER BY seq DESC
               LIMIT ?`,
              [sessionId, anchorSeq, beforeSeq, maxSpan],
            );
          }
        }
      }

      rows.reverse();
      return rows.map((r) => ({
        sessionId: r.session_id,
        seq: r.seq,
        type: r.type as CanonicalEventType,
        turnId: r.turn_id,
        createdAt: r.created_at,
        payload: safeJsonParse<Record<string, unknown>>(r.payload_json, {}),
      }));
    });
  }

  hasEventsBefore(sessionId: string, beforeSeq: number, afterSeq = 0): boolean {
    return this.db.runRead((tx) => {
      const row = tx.get<{ hit?: number }>(
        `SELECT 1 AS hit FROM session_events
         WHERE session_id = ? AND seq > ? AND seq < ?
         LIMIT 1`,
        [sessionId, afterSeq, beforeSeq],
      );
      return Boolean(row?.hit);
    });
  }

  *iterateEvents(sessionId: string, afterSeq = 0, upToSeq = Number.MAX_SAFE_INTEGER): Generator<CanonicalEvent> {
    const pageSize = 1000;
    while (afterSeq < upToSeq) {
      const page = this.getEventsInRange(sessionId, afterSeq, upToSeq, pageSize);
      yield* page;
      if (page.length < pageSize) return;
      afterSeq = page.at(-1)!.seq;
    }
  }

  getLatestCompletedTurnSeq(sessionId: string): number {
    return this.db.runRead((tx) => {
      const row = tx.get<{ seq: number }>(
        `SELECT seq FROM session_events
         WHERE session_id = ? AND turn_id IS NOT NULL AND type = 'turn.completed'
           AND COALESCE(json_extract(payload_json, '$.maintenance'), 0) != 1
         ORDER BY seq DESC LIMIT 1`,
        [sessionId],
      );
      return row?.seq ?? 0;
    });
  }

  readCommittedLedgerEvents(
    sessionId: string,
    range: { afterSeq: number; throughSeq: number },
    turnId?: string,
  ): CanonicalEvent[] {
    return this.db.runRead((tx) => {
      const filter =
        turnId === undefined
          ? "type IN ('turn.completed', 'turn.failed', 'turn.cancelled', 'checkpoint.reverted', 'session.harness_switched')"
          : 'turn_id = ?';
      const args = [sessionId, range.afterSeq, range.throughSeq, ...(turnId === undefined ? [] : [turnId])];
      const rows = tx.query<EventRow>(
        `SELECT * FROM session_events WHERE session_id = ? AND seq > ? AND seq <= ? AND ${filter} ORDER BY seq ASC`,
        args,
      );
      return rows.map((row) => ({
        sessionId,
        seq: row.seq,
        type: row.type as CanonicalEventType,
        turnId: row.turn_id,
        createdAt: row.created_at,
        payload: safeJsonParse<Record<string, unknown>>(row.payload_json, {}),
      }));
    });
  }

  readPluginTurns(session: Session, projection: PluginProjection, query: PluginPanelQuery, pageSize: number) {
    return this.db.runRead((tx) => {
      const scopeColumn = projection.scope === 'workspace' ? 's.workspace_id' : 's.id';
      const scopeId = projection.scope === 'workspace' ? session.workspaceId : session.id;
      const placeholders = projection.events.map(() => '?').join(', ');
      const source = `WITH ranked AS (
        SELECT e.seq, e.session_id AS sessionId, s.title AS sessionTitle, e.turn_id AS turnId,
               json_extract(e.payload_json, '$.harnessId') AS harnessId,
               COALESCE(json_extract(e.payload_json, '$.imported'), 0) AS imported,
               e.type AS event, e.created_at AS timestamp,
               ROW_NUMBER() OVER (PARTITION BY e.session_id, e.turn_id ORDER BY e.seq DESC) AS rank
          FROM sessions s JOIN session_events e ON e.session_id = s.id
         WHERE ${scopeColumn} = ? AND e.turn_id IS NOT NULL
           AND e.type IN ('turn.completed', 'turn.failed', 'turn.cancelled')
           AND COALESCE(json_extract(e.payload_json, '$.maintenance'), 0) != 1
      ), matching AS (
        SELECT * FROM ranked WHERE rank = 1 AND event IN (${placeholders})
      )`;
      const params = [scopeId, ...projection.events];
      const counts = tx.query<Pick<PluginTurnRow, 'event' | 'harnessId'> & { count: number }>(
        `${source}
         SELECT event, harnessId, COUNT(*) AS count FROM matching GROUP BY event, harnessId`,
        params,
      );
      const total = counts.reduce((sum, row) => {
        const included =
          (!query.event || row.event === query.event) && (!query.harnessId || row.harnessId === query.harnessId);
        return sum + (included ? row.count : 0);
      }, 0);
      const rows =
        query.offset < total
          ? tx.query<Omit<PluginTurnRow, 'imported'> & { imported: number }>(
              `${source}
               SELECT seq, sessionId, sessionTitle, turnId, harnessId, imported, event, timestamp FROM matching
               WHERE (? IS NULL OR event = ?) AND (? IS NULL OR harnessId = ?)
               ORDER BY timestamp DESC, sessionId DESC, seq DESC LIMIT ? OFFSET ?`,
              [
                ...params,
                query.event ?? null,
                query.event ?? null,
                query.harnessId ?? null,
                query.harnessId ?? null,
                pageSize,
                query.offset,
              ],
            )
          : [];
      return { counts, total, rows };
    });
  }

  getPluginTurnToolEvents(sessionId: string, turnId: string, upToSeq: number): CanonicalEvent[] {
    return this.db.runRead((tx) => {
      const rows = tx.query<EventRow>(
        `SELECT * FROM session_events
         WHERE session_id = ? AND turn_id = ? AND seq <= ? AND type IN ('tool.call.started', 'tool.call.completed')
         ORDER BY seq`,
        [sessionId, turnId, upToSeq],
      );
      return rows.map((row) => ({
        sessionId,
        turnId,
        seq: row.seq,
        type: row.type as CanonicalEventType,
        createdAt: row.created_at,
        payload: safeJsonParse<Record<string, unknown>>(row.payload_json, {}),
      }));
    });
  }

  // ── Imports, Dedup & Receipts ────────────────────────────────────────

  getImportedSession(
    source: NonNullable<DiscoveredCliSession['source']>,
    nativeSessionId: string,
  ): Session | null {
    return this.db.runRead((tx) => {
      const row = tx.get<{ session_id?: string }>(
        'SELECT session_id FROM native_history_imports WHERE source = ? AND native_session_id = ?',
        [source, nativeSessionId],
      );
      return typeof row?.session_id === 'string' ? this.getSessionInTx(tx, row.session_id) : null;
    });
  }

  getImportedSessionBySourceId(
    sourceId: string,
    nativeSessionId: string,
    compatLegacySources: readonly string[] = [],
  ): { session: Session; matchedVia: 'mapping' | 'legacy' } | null {
    return this.db.runRead((tx) => {
      const mapped = tx.get<{ session_id?: string }>(
        'SELECT session_id FROM history_import_mappings WHERE source_id = ? AND native_session_id = ?',
        [sourceId, nativeSessionId],
      );
      if (typeof mapped?.session_id === 'string') {
        const session = this.getSessionInTx(tx, mapped.session_id);
        if (session) return { session, matchedVia: 'mapping' };
      }
      for (const legacySource of compatLegacySources) {
        const legacy = tx.get<{ session_id?: string }>(
          'SELECT session_id FROM native_history_imports WHERE source = ? AND native_session_id = ?',
          [legacySource, nativeSessionId],
        );
        if (typeof legacy?.session_id === 'string') {
          const session = this.getSessionInTx(tx, legacy.session_id);
          if (session) return { session, matchedVia: 'legacy' };
        }
      }
      return null;
    });
  }

  getHistoryImportReceipt(requestId: string): HistoryImportReceiptRecord | null {
    return this.db.runRead((tx) => {
      const row = tx.get<{
        request_id: string;
        request_hash: string;
        session_id: string;
        disposition: string;
        partial: number;
        warnings_json: string;
        created_at: number;
      }>('SELECT * FROM history_import_receipts WHERE request_id = ?', [requestId]);
      if (!row) return null;
      return {
        requestId: row.request_id,
        requestHash: row.request_hash,
        sessionId: row.session_id,
        disposition: row.disposition === 'created' ? 'created' : 'reused',
        partial: row.partial === 1,
        warnings: safeJsonParse<string[]>(row.warnings_json, []),
        createdAt: row.created_at,
      };
    });
  }

  recordHistoryImportReceipt(receipt: HistoryImportReceiptRecord): void {
    this.db.runImmediate((tx) => {
      tx.run(
        `INSERT OR IGNORE INTO history_import_receipts (
          request_id, request_hash, session_id, disposition, partial, warnings_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [
          receipt.requestId,
          receipt.requestHash,
          receipt.sessionId,
          receipt.disposition,
          receipt.partial ? 1 : 0,
          JSON.stringify(receipt.warnings ?? []),
          receipt.createdAt,
        ],
      );
    });
  }

  upsertHistoryImportMapping(mapping: HistoryImportMappingRecord): void {
    this.db.runImmediate((tx) => {
      tx.run(
        `INSERT INTO history_import_mappings (
          source_id, native_session_id, session_id, legacy_source, source_instance_id, source_path, harness_kind, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(source_id, native_session_id) DO NOTHING`,
        [
          mapping.sourceId,
          mapping.nativeSessionId,
          mapping.sessionId,
          mapping.legacySource ?? null,
          mapping.sourceInstanceId ?? null,
          mapping.sourcePath ?? null,
          mapping.harnessKind ?? null,
          mapping.createdAt,
        ],
      );
    });
  }

  insertLegacyNativeImportIgnore(
    source: string,
    nativeSessionId: string,
    sessionId: string,
    sourcePath?: string | null,
  ): void {
    this.db.runImmediate((tx) => {
      tx.run(
        `INSERT OR IGNORE INTO native_history_imports (source, native_session_id, session_id, source_path)
         VALUES (?, ?, ?, ?)`,
        [source, nativeSessionId, sessionId, sourcePath ?? null],
      );
    });
  }

  getNativeHistory(
    sessionId: string,
    nativeSessionId: string,
  ): { source: DiscoveredCliSession['source']; sourcePath?: string } | undefined {
    return this.db.runRead((tx) => {
      const row = tx.get<{ source: string; source_path?: string | null }>(
        'SELECT source, source_path FROM native_history_imports WHERE session_id = ? AND native_session_id = ?',
        [sessionId, nativeSessionId],
      );
      if (row) {
        return {
          source: row.source as DiscoveredCliSession['source'],
          sourcePath: typeof row.source_path === 'string' ? row.source_path : undefined,
        };
      }
      const mapped = tx.get<{ legacy_source?: string | null; source_id?: string; source_path?: string | null }>(
        'SELECT legacy_source, source_id, source_path FROM history_import_mappings WHERE session_id = ? AND native_session_id = ?',
        [sessionId, nativeSessionId],
      );
      if (!mapped) return undefined;
      return {
        source: (mapped.legacy_source || mapped.source_id || 'custom') as DiscoveredCliSession['source'],
        sourcePath: typeof mapped.source_path === 'string' ? mapped.source_path : undefined,
      };
    });
  }

  importSession(
    session: Session,
    source: NonNullable<DiscoveredCliSession['source']>,
    sourcePath: string | undefined,
    events: Array<Omit<CanonicalEvent, 'sessionId' | 'seq'>>,
    opts?: { ownerInstanceId?: string; initializeLegacyTaskState?: boolean },
  ): Session {
    return this.db.runImmediate((tx) => {
      const existing = this.getImportedSession(source, session.nativeSessionId!);
      if (existing) return existing;
      const imported = this.createSession({ ...session, lastSeq: events.length }, opts);
      for (const [index, event] of events.entries()) {
        tx.run(
          `INSERT INTO session_events (session_id, seq, type, turn_id, payload_json, created_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
          [session.id, index + 1, event.type, event.turnId, JSON.stringify(event.payload), event.createdAt],
        );
      }
      tx.run(
        `INSERT INTO native_history_imports (source, native_session_id, session_id, source_path)
         VALUES (?, ?, ?, ?)`,
        [source, session.nativeSessionId, session.id, sourcePath ?? null],
      );
      this.upsertHistoryImportMapping({
        sourceId: source,
        nativeSessionId: session.nativeSessionId!,
        sessionId: session.id,
        legacySource: source,
        sourcePath: sourcePath ?? null,
        harnessKind: session.harnessKind,
        createdAt: session.createdAt,
      });
      return imported;
    });
  }

  // ── Session Harness Bindings ─────────────────────────────────────────

  listSessionBindings(sessionId: string): SessionHarnessBinding[] {
    return this.db.runRead((tx) => {
      const rows = tx.query<BindingRow>(
        'SELECT * FROM session_harness_bindings WHERE session_id = ? ORDER BY updated_at DESC',
        [sessionId],
      );
      return rows.map(mapBinding);
    });
  }

  getSessionBinding(sessionId: string, harnessId: string): SessionHarnessBinding | null {
    return this.db.runRead((tx) => this.getSessionBindingInTx(tx, sessionId, harnessId));
  }

  private getSessionBindingInTx(
    tx: PluginSqlTxV1,
    sessionId: string,
    harnessId: string,
  ): SessionHarnessBinding | null {
    const row = tx.get<BindingRow>(
      'SELECT * FROM session_harness_bindings WHERE session_id = ? AND harness_id = ?',
      [sessionId, harnessId],
    );
    return row ? mapBinding(row) : null;
  }

  private upsertSessionBindingInTx(tx: PluginSqlTxV1, binding: SessionHarnessBinding): SessionHarnessBinding {
    tx.run(
      `INSERT INTO session_harness_bindings (
        session_id, harness_id, harness_kind, native_session_id,
        last_model, last_actual_model, last_effort, synced_up_to_seq, driver_used, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(session_id, harness_id) DO UPDATE SET
        harness_kind = excluded.harness_kind,
        native_session_id = COALESCE(excluded.native_session_id, session_harness_bindings.native_session_id),
        last_model = CASE WHEN excluded.last_model IS NOT NULL THEN excluded.last_model ELSE session_harness_bindings.last_model END,
        last_actual_model = CASE WHEN excluded.last_actual_model IS NOT NULL THEN excluded.last_actual_model ELSE session_harness_bindings.last_actual_model END,
        last_effort = CASE WHEN excluded.last_effort IS NOT NULL THEN excluded.last_effort ELSE session_harness_bindings.last_effort END,
        synced_up_to_seq = MAX(session_harness_bindings.synced_up_to_seq, excluded.synced_up_to_seq),
        driver_used = COALESCE(excluded.driver_used, session_harness_bindings.driver_used),
        updated_at = excluded.updated_at`,
      [
        binding.sessionId,
        binding.harnessId,
        binding.harnessKind,
        binding.nativeSessionId ?? null,
        binding.lastModel ?? null,
        binding.lastActualModel ?? null,
        binding.lastEffort ?? null,
        binding.syncedUpToSeq ?? 0,
        binding.driverUsed ?? null,
        binding.updatedAt ?? Date.now(),
      ],
    );
    return this.getSessionBindingInTx(tx, binding.sessionId, binding.harnessId)!;
  }

  upsertSessionBinding(binding: SessionHarnessBinding): SessionHarnessBinding {
    return this.db.runImmediate((tx) => this.upsertSessionBindingInTx(tx, binding));
  }

  setSessionBindingExact(
    sessionId: string,
    harnessId: string,
    patch: Partial<{
      nativeSessionId: string | null;
      lastModel: string | null;
      lastActualModel: string | null;
      lastEffort: ReasoningEffort | null;
      syncedUpToSeq: number;
      driverUsed: ContextInjectionDriver | null;
    }>,
  ): SessionHarnessBinding | null {
    return this.db.runImmediate((tx) => {
      const sets: string[] = [];
      const params: (string | number | null)[] = [];
      if (patch.nativeSessionId !== undefined) {
        sets.push('native_session_id = ?');
        params.push(patch.nativeSessionId);
      }
      if (patch.lastModel !== undefined) {
        sets.push('last_model = ?');
        params.push(patch.lastModel);
      }
      if (patch.lastActualModel !== undefined) {
        sets.push('last_actual_model = ?');
        params.push(patch.lastActualModel);
      }
      if (patch.lastEffort !== undefined) {
        sets.push('last_effort = ?');
        params.push(patch.lastEffort);
      }
      if (patch.syncedUpToSeq !== undefined) {
        sets.push('synced_up_to_seq = ?');
        params.push(patch.syncedUpToSeq);
      }
      if (patch.driverUsed !== undefined) {
        sets.push('driver_used = ?');
        params.push(patch.driverUsed);
      }
      sets.push('updated_at = ?');
      params.push(Date.now());
      params.push(sessionId, harnessId);
      tx.run(
        `UPDATE session_harness_bindings SET ${sets.join(', ')} WHERE session_id = ? AND harness_id = ?`,
        params,
      );
      return this.getSessionBindingInTx(tx, sessionId, harnessId);
    });
  }

  // ── Materialized Turn Items & Change Log ─────────────────────────────

  upsertTurnItem(item: TurnBlockRecord): TurnBlockRecord {
    return this.db.runImmediate((tx) => {
      const writeResult = tx.run(
        `INSERT INTO session_turn_items (
          item_id, session_id, turn_id, seq, instance_id, driver_id, block_type,
          status, title, text_body, payload_json, output_omitted, omitted_bytes,
          raw_ref_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(item_id) DO UPDATE SET
          status = excluded.status,
          title = CASE WHEN excluded.title != '' THEN excluded.title ELSE session_turn_items.title END,
          text_body = excluded.text_body,
          payload_json = excluded.payload_json,
          output_omitted = excluded.output_omitted,
          omitted_bytes = excluded.omitted_bytes,
          raw_ref_json = COALESCE(excluded.raw_ref_json, session_turn_items.raw_ref_json),
          updated_at = excluded.updated_at
        WHERE session_turn_items.session_id = excluded.session_id`,
        [
          item.itemId,
          item.sessionId,
          item.turnId ?? null,
          item.seq,
          item.instanceId,
          item.driverId,
          item.blockType,
          item.status,
          item.title ?? '',
          item.textBody ?? '',
          JSON.stringify(item.payload ?? {}),
          item.outputOmitted ? 1 : 0,
          item.omittedBytes ?? 0,
          item.rawRef ? JSON.stringify(item.rawRef) : null,
          item.createdAt,
          item.updatedAt,
        ],
      );
      if (writeResult.changes === 0) {
        throw new PluginApiError('E_CONFLICT', 'The turn item ID already belongs to a different session.');
      }
      if (!isSecretTurnBlock(item.blockType, item.payload) && (item.textBody ?? '').trim()) {
        const row = tx.get<{ workspace_id?: string }>('SELECT workspace_id FROM sessions WHERE id = ?', [
          item.sessionId,
        ]);
        if (row?.workspace_id) {
          this.appendSessionChangeInTx(
            tx,
            'upsert_item',
            item.sessionId,
            row.workspace_id,
            item.itemId,
            undefined,
            item.updatedAt,
          );
        }
      }
      return this.getTurnItemInTx(tx, item.itemId)!;
    });
  }

  deleteTurnItem(sessionId: string, itemId: string): boolean {
    return this.db.runImmediate((tx) => {
      const row = tx.get<{ workspace_id?: string }>('SELECT workspace_id FROM sessions WHERE id = ?', [sessionId]);
      const res = tx.run('DELETE FROM session_turn_items WHERE session_id = ? AND item_id = ?', [
        sessionId,
        itemId,
      ]);
      const deleted = res.changes > 0;
      if (deleted && row?.workspace_id) {
        this.appendSessionChangeInTx(tx, 'delete_item', sessionId, row.workspace_id, itemId);
      }
      return deleted;
    });
  }

  getLatestSessionChangeSeq(): number {
    return this.db.runRead((tx) => {
      if (!tx.tableExists('session_change_log')) return 0;
      const row = tx.get<{ latest_seq?: number }>(
        'SELECT COALESCE(MAX(change_seq), 0) AS latest_seq FROM session_change_log',
      );
      return typeof row?.latest_seq === 'number' ? row.latest_seq : 0;
    });
  }

  listSnapshotTurnItems(workspaceId?: string): { watermarkSeq: number; items: SnapshotTurnItemRow[] } {
    return this.db.runRead((tx) => {
      const watermarkRow = tx.tableExists('session_change_log')
        ? tx.get<{ latest_seq?: number }>('SELECT COALESCE(MAX(change_seq), 0) AS latest_seq FROM session_change_log')
        : undefined;
      const watermarkSeq = typeof watermarkRow?.latest_seq === 'number' ? watermarkRow.latest_seq : 0;
      const sql = `SELECT ti.session_id, s.title AS session_title, s.workspace_id,
                          ti.item_id, COALESCE(ti.turn_id, '') AS turn_id, ti.seq AS turn_seq,
                          ti.driver_id, ti.block_type, ti.text_body, ti.payload_json,
                          ti.created_at, ti.updated_at
                   FROM session_turn_items ti
                   JOIN sessions s ON s.id = ti.session_id
                   WHERE ti.text_body != ''
                     AND ti.block_type != 'secret_request'
                     ${workspaceId ? 'AND s.workspace_id = ?' : ''}
                   ORDER BY ti.session_id ASC, ti.seq ASC, ti.item_id ASC`;
      const rows = tx.query<{
        session_id: string;
        session_title: string;
        workspace_id: string;
        item_id: string;
        turn_id: string;
        turn_seq: number;
        driver_id: string;
        block_type: string;
        text_body: string;
        payload_json: string;
        created_at: number;
        updated_at: number;
      }>(sql, workspaceId ? [workspaceId] : []);

      const items: SnapshotTurnItemRow[] = [];
      for (const row of rows) {
        if (!row.text_body.trim()) continue;
        const payload = safeJsonParse<Record<string, unknown>>(row.payload_json, {});
        if (isSecretTurnBlock(row.block_type, payload)) continue;
        items.push({
          sessionId: row.session_id,
          sessionTitle: row.session_title,
          workspaceId: row.workspace_id,
          itemId: row.item_id,
          turnId: row.turn_id,
          turnSeq: row.turn_seq,
          driverId: row.driver_id,
          blockType: row.block_type,
          textBody: row.text_body,
          createdAt: row.created_at,
          updatedAt: row.updated_at,
        });
      }
      return { watermarkSeq, items };
    });
  }

  listCommittedSessionChanges(opts: {
    afterSeq: number;
    limit: number;
    workspaceId?: string;
  }): { latestSeq: number; rows: CommittedChangeRawRow[]; hasMore: boolean } {
    return this.db.runRead((tx) => {
      const latestRow = tx.tableExists('session_change_log')
        ? tx.get<{ latest_seq?: number }>('SELECT COALESCE(MAX(change_seq), 0) AS latest_seq FROM session_change_log')
        : undefined;
      const latestSeq = typeof latestRow?.latest_seq === 'number' ? latestRow.latest_seq : 0;
      const safeAfter = Math.max(0, Math.floor(opts.afterSeq));
      const safeLimit = Math.min(1000, Math.max(1, Math.floor(opts.limit)));
      const sql = `SELECT l.change_seq, l.kind, l.session_id, l.workspace_id, l.item_id, l.payload_json, l.committed_at,
                          ti.turn_id, ti.seq AS turn_seq, ti.driver_id, ti.block_type, ti.text_body,
                          ti.payload_json AS item_payload_json, ti.created_at AS item_created_at, ti.updated_at AS item_updated_at,
                          s.title AS session_title, s.harness_id, s.harness_kind, s.status AS session_status, s.updated_at AS session_updated_at
                   FROM session_change_log l
                   LEFT JOIN session_turn_items ti ON ti.item_id = l.item_id
                   LEFT JOIN sessions s ON s.id = l.session_id
                   WHERE l.change_seq > ?
                     ${opts.workspaceId ? 'AND l.workspace_id = ?' : ''}
                   ORDER BY l.change_seq ASC
                   LIMIT ?`;
      const params: Array<string | number> = opts.workspaceId
        ? [safeAfter, opts.workspaceId, safeLimit + 1]
        : [safeAfter, safeLimit + 1];
      const raw = tx.query<{
        change_seq: number;
        kind: string;
        session_id: string;
        workspace_id: string;
        item_id: string | null;
        payload_json: string | null;
        committed_at: number;
        turn_id: string | null;
        turn_seq: number | null;
        driver_id: string | null;
        block_type: string | null;
        text_body: string | null;
        item_payload_json: string | null;
        item_created_at: number | null;
        item_updated_at: number | null;
        session_title: string | null;
        harness_id: string | null;
        harness_kind: string | null;
        session_status: string | null;
        session_updated_at: number | null;
      }>(sql, params);
      const hasMore = raw.length > safeLimit;
      const sliced = hasMore ? raw.slice(0, safeLimit) : raw;
      return {
        latestSeq,
        hasMore,
        rows: sliced.map((r) => ({
          changeSeq: r.change_seq,
          kind: r.kind as SessionChangeKind,
          sessionId: r.session_id,
          workspaceId: r.workspace_id,
          itemId: r.item_id,
          committedAt: r.committed_at,
          payloadJson: r.payload_json,
          turnId: r.turn_id,
          turnSeq: r.turn_seq,
          driverId: r.driver_id,
          blockType: r.block_type,
          textBody: r.text_body,
          itemPayloadJson: r.item_payload_json,
          itemCreatedAt: r.item_created_at,
          itemUpdatedAt: r.item_updated_at,
          sessionTitle: r.session_title,
          harnessId: r.harness_id,
          harnessKind: r.harness_kind,
          sessionStatus: r.session_status,
          sessionUpdatedAt: r.session_updated_at,
        })),
      };
    });
  }

  private getTurnItemInTx(tx: PluginSqlTxV1, itemId: string): TurnBlockRecord | null {
    const row = tx.get<TurnItemRow>('SELECT * FROM session_turn_items WHERE item_id = ?', [itemId]);
    return row ? mapTurnItem(row) : null;
  }

  getTurnItem(itemId: string): TurnBlockRecord | null {
    return this.db.runRead((tx) => this.getTurnItemInTx(tx, itemId));
  }

  listTurnItems(
    sessionId: string,
    opts?: {
      afterSeq?: number;
      afterItemId?: string;
      beforeSeq?: number;
      turnId?: string;
      blockTypes?: string[];
      limit?: number;
      lookahead?: boolean;
    },
  ): TurnBlockRecord[] {
    return this.db.runRead((tx) => {
      const clauses = ['session_id = ?'];
      const params: (string | number)[] = [sessionId];
      if (opts?.afterSeq !== undefined) {
        if (opts.afterItemId !== undefined) {
          clauses.push('(seq, item_id) > (?, ?)');
          params.push(opts.afterSeq, opts.afterItemId);
        } else {
          clauses.push('seq > ?');
          params.push(opts.afterSeq);
        }
      }
      if (opts?.beforeSeq !== undefined) {
        clauses.push('seq < ?');
        params.push(opts.beforeSeq);
      }
      if (opts?.turnId) {
        clauses.push('turn_id = ?');
        params.push(opts.turnId);
      }
      if (opts?.blockTypes && opts.blockTypes.length > 0) {
        clauses.push(`block_type IN (${opts.blockTypes.map(() => '?').join(', ')})`);
        params.push(...opts.blockTypes);
      }
      const limit = Math.min(2000, Math.max(1, opts?.limit ?? 500));
      params.push(limit + (opts?.lookahead ? 1 : 0));
      const rows = tx.query<TurnItemRow>(
        `SELECT * FROM session_turn_items
         WHERE ${clauses.join(' AND ')}
         ORDER BY seq ASC, item_id ASC
         LIMIT ?`,
        params,
      );
      return rows.map(mapTurnItem);
    });
  }

  settleRunningTurnItems(sessionId?: string, status: TurnBlockStatus = 'interrupted'): number {
    return this.db.runImmediate((tx) => {
      const now = Date.now();
      const res = sessionId
        ? tx.run(
            `UPDATE session_turn_items
             SET status = ?, updated_at = ?
             WHERE session_id = ? AND status IN ('pending', 'running')`,
            [status, now, sessionId],
          )
        : tx.run(
            `UPDATE session_turn_items
             SET status = ?, updated_at = ?
             WHERE status IN ('pending', 'running')`,
            [status, now],
          );
      return res.changes;
    });
  }

  // ── Session Runs & Turn Idempotency Receipts (owned by session.data.v1) ─

  startSessionRun(run: SessionRunRecord): SessionRunRecord {
    return this.db.runImmediate((tx) => {
      tx.run(
        `INSERT INTO session_runs (
          run_id, session_id, turn_id, instance_id, driver_id, model,
          status, failure_class, usage_json, started_at, ended_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          run.runId,
          run.sessionId,
          run.turnId,
          run.instanceId,
          run.driverId,
          run.model ?? null,
          run.status,
          run.failureClass ?? null,
          run.usage ? JSON.stringify(run.usage) : null,
          run.startedAt,
          run.endedAt ?? null,
        ],
      );
      return run;
    });
  }

  finishSessionRun(
    runId: string,
    patch: { status: SessionRunStatus; failureClass?: string | null; usage?: TokenUsage | null; endedAt?: number },
  ): void {
    this.db.runImmediate((tx) => {
      tx.run(
        `UPDATE session_runs
         SET status = ?, failure_class = COALESCE(?, failure_class),
             usage_json = COALESCE(?, usage_json), ended_at = ?
         WHERE run_id = ?`,
        [
          patch.status,
          patch.failureClass ?? null,
          patch.usage ? JSON.stringify(patch.usage) : null,
          patch.endedAt ?? Date.now(),
          runId,
        ],
      );
    });
  }

  listUsageLog(req: { before?: number; limit: number }) {
    return this.db.runRead(tx => readUsageLog(tx, req));
  }

  listSessionRuns(sessionId: string, limit = 100): SessionRunRecord[] {
    return this.db.runRead((tx) => {
      const rows = tx.query<SessionRunRow>(
        'SELECT * FROM session_runs WHERE session_id = ? ORDER BY started_at DESC LIMIT ?',
        [sessionId, limit],
      );
      return rows.map(mapSessionRun);
    });
  }

  getSessionTurnReceipt(sessionId: string, requestId: string): SessionTurnReceiptRecord | null {
    return this.db.runRead((tx) => {
      if (!tx.tableExists('session_turn_receipts')) return null;
      const row = tx.get<{
        session_id: string;
        request_id: string;
        request_hash: string;
        turn_id: string;
        run_id: string;
        status: string;
        runtime_instance_id: string;
        runtime_run_id: string;
        created_at: number;
        updated_at: number;
      }>(
        `SELECT session_id, request_id, request_hash, turn_id, run_id, status, runtime_instance_id, runtime_run_id, created_at, updated_at
         FROM session_turn_receipts
         WHERE session_id = ? AND request_id = ?`,
        [sessionId, requestId],
      );
      if (!row) return null;
      return {
        sessionId: row.session_id,
        requestId: row.request_id,
        requestHash: row.request_hash,
        turnId: row.turn_id,
        runId: row.run_id,
        status: row.status as SessionTurnReceiptRecord['status'],
        runtimeInstanceId: row.runtime_instance_id,
        runtimeRunId: row.runtime_run_id,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      };
    });
  }

  upsertSessionTurnReceipt(
    input: Omit<SessionTurnReceiptRecord, 'createdAt' | 'updatedAt'> & {
      createdAt?: number;
      updatedAt?: number;
    },
  ): SessionTurnReceiptRecord {
    return this.db.runImmediate((tx) => {
      const now = Date.now();
      const createdAt = input.createdAt ?? now;
      const updatedAt = input.updatedAt ?? now;
      tx.run(
        `INSERT INTO session_turn_receipts (
           session_id, request_id, request_hash, turn_id, run_id, status, runtime_instance_id, runtime_run_id, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(session_id, request_id) DO UPDATE SET
           request_hash = excluded.request_hash,
           turn_id = excluded.turn_id,
           run_id = excluded.run_id,
           status = excluded.status,
           runtime_instance_id = excluded.runtime_instance_id,
           runtime_run_id = excluded.runtime_run_id,
           updated_at = excluded.updated_at`,
        [
          input.sessionId,
          input.requestId,
          input.requestHash,
          input.turnId,
          input.runId,
          input.status,
          input.runtimeInstanceId,
          input.runtimeRunId,
          createdAt,
          updatedAt,
        ],
      );
      return {
        ...input,
        createdAt,
        updatedAt,
      };
    });
  }

  updateSessionTurnReceiptStatus(
    sessionId: string,
    requestId: string,
    patch: {
      turnId?: string;
      runId?: string;
      status: SessionTurnReceiptRecord['status'];
    },
  ): void {
    this.db.runImmediate((tx) => {
      tx.run(
        `UPDATE session_turn_receipts
         SET turn_id = COALESCE(?, turn_id),
             run_id = COALESCE(?, run_id),
             status = ?,
             updated_at = ?
         WHERE session_id = ? AND request_id = ?`,
        [patch.turnId ?? null, patch.runId ?? null, patch.status, Date.now(), sessionId, requestId],
      );
    });
  }

  /**
   * Session-data owned crash recovery: settles orphaned pending/running turn items,
   * running session_runs, running turn_receipts, and running sessions in one atomic transaction.
   */
  recoverCrashState(): {
    recoveredRuns: number;
    recoveredItems: number;
    touchedSessions: Array<{ id: string; workspaceId: string }>;
  } {
    return this.db.runImmediate((tx) => {
      const now = Date.now();
      const runningSess = tx.query<{ id: string; workspace_id: string }>(
        // Capture orphaned approval turns before marking their runs interrupted.
        // Independent pending requests with no running turn remain owned by the request provider.
        `SELECT id, workspace_id FROM sessions
          WHERE status = 'running' OR (status = 'awaiting_approval' AND EXISTS (
            SELECT 1 FROM session_runs WHERE session_id = sessions.id AND status = 'running'
          ))`,
      );
      const settledItems = this.settleRunningTurnItems(undefined, 'interrupted');
      const runsRes = tx.run(
        "UPDATE session_runs SET status = 'interrupted', failure_class = 'process_exit', ended_at = ? WHERE status = 'running'",
        [now],
      );
      const recoveredRuns = runsRes.changes;
      if (tx.tableExists('session_turn_receipts')) {
        tx.run("UPDATE session_turn_receipts SET status = 'unknown', updated_at = ? WHERE status = 'running'", [now]);
      }
      const touchedSessions: Array<{ id: string; workspaceId: string }> = [];
      for (const row of runningSess) {
        this.updateSession(row.id, { status: 'error' });
        touchedSessions.push({ id: row.id, workspaceId: row.workspace_id });
      }
      if (touchedSessions.length > 0 || recoveredRuns > 0 || settledItems > 0) {
        this.markCommittedChangeSeqInTx(tx, this.getLatestSessionChangeSeq());
      }
      return { recoveredRuns, recoveredItems: settledItems, touchedSessions };
    });
  }
}

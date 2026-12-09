import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import {
  PluginApiError,
  type Disposer,
  type PluginSqlCommitMetaV1,
  type PluginSqlMigrationSpecV1,
  type PluginSqlMigrationStatusV1,
  type PluginSqlResourceV1,
  type PluginSqlStatementResultV1,
  type PluginSqlTxV1,
} from '@harnessmate/plugin-api';

export const KERNEL_TABLES = [
  'component_schema_migrations',
  'plugin_permissions',
  'plugin_global_permissions',
  'plugin_kv_storage',
  'capability_bindings',
  'resource_owners',
] as const;

export interface StoredPluginPermission {
  pluginId: string;
  digest: string;
  capability: string;
  coverFuture: boolean;
  declaredPermissions: string[];
}

export interface ResourceOwnerRecord {
  resourceType: 'workspace' | 'session';
  resourceId: string;
  contract: string;
  instanceId: string;
  workspaceId: string | null;
  updatedAt: number;
}

/** Narrow structural interface for kernel permission consumers (satisfied directly by KernelDatabase). */
export interface KernelPermissionStore {
  getPluginPermissions(workspaceId: string): StoredPluginPermission[];
  getGlobalPluginPermissions(): StoredPluginPermission[];
  setPluginPermission(
    workspaceId: string,
    pluginId: string,
    digest: string,
    capability: string,
    granted: boolean,
    opts?: { coverFuture?: boolean; declaredPermissions?: readonly string[] },
  ): void;
  setGlobalPluginPermission(
    pluginId: string,
    digest: string,
    capability: string,
    granted: boolean,
    opts?: { coverFuture?: boolean; declaredPermissions?: readonly string[] },
  ): void;
  getResourceOwner(
    resourceType: 'workspace' | 'session',
    resourceId: string,
    contract: string,
  ): ResourceOwnerRecord | null;
}

/** Narrow structural interface for kernel plugin KV storage consumers (satisfied directly by KernelDatabase). */
export interface KernelKvStore {
  getPluginStorageValue(scope: string, pluginId: string, key: string): unknown;
  setPluginStorageValue(scope: string, pluginId: string, key: string, value: unknown): void;
  deletePluginStorageValue(scope: string, pluginId: string, key: string): void;
  listPluginStorageKeys(scope: string, pluginId: string): string[];
}

/** Narrow structural interface for kernel resource ownership consumers (satisfied directly by KernelDatabase). */
export interface KernelResourceOwnerStore {
  upsertResourceOwner(input: Omit<ResourceOwnerRecord, 'updatedAt'> & { updatedAt?: number }): ResourceOwnerRecord;
  getResourceOwner(
    resourceType: 'workspace' | 'session',
    resourceId: string,
    contract: string,
  ): ResourceOwnerRecord | null;
  deleteResourceOwner(
    resourceType: 'workspace' | 'session',
    resourceId: string,
    contract?: string,
  ): void;
  listResourceOwners(filter?: {
    resourceType?: 'workspace' | 'session';
    contract?: string;
    instanceId?: string;
    workspaceId?: string;
  }): ResourceOwnerRecord[];
}

/** Narrow structural interface for kernel capability binding resolution (satisfied directly by KernelDatabase). */
export interface KernelCapabilityBindingStore {
  getCapabilityBinding(
    scopeType: 'workspace' | 'session',
    scopeId: string,
    contract: string,
  ): { instanceId: string; updatedAt: number } | null;
  listCapabilityBindings?(
    scopeType: 'workspace' | 'session',
    scopeId: string,
  ): Array<{ contract: string; instanceId: string; updatedAt: number }>;
  setCapabilityBinding?(
    scopeType: 'workspace' | 'session',
    scopeId: string,
    contract: string,
    instanceId: string | null,
  ): void;
  getResourceOwner(
    resourceType: 'workspace' | 'session',
    resourceId: string,
    contract: string,
  ): ResourceOwnerRecord | null;
}

export interface SqlTransactionContext {
  exec(sql: string): void;
  prepare(sql: string): ReturnType<DatabaseSync['prepare']>;
  recordCommitMeta(meta: unknown): void;
}

export interface SqlTransactionAccess {
  runImmediate<T>(fn: (tx: SqlTransactionContext) => T): T;
  runRead<T>(fn: (tx: { prepare(sql: string): ReturnType<DatabaseSync['prepare']> }) => T): T;
}

function safeJsonParse<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function tableExists(db: DatabaseSync, tableName: string): boolean {
  const row = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type IN ('table', 'view') AND name = ?")
    .get(tableName);
  return Boolean(row);
}

/**
 * Minimal kernel SQLite connection.
 *
 * On startup (including fresh empty-composition databases), ONLY the 6 kernel
 * tables (`component_schema_migrations`, `plugin_permissions`,
 * `plugin_global_permissions`, `plugin_kv_storage`, `capability_bindings`,
 * `resource_owners`) are created. All business/domain tables are owned and
 * migrated lazily by their respective peer plugins via `createScopedSqlResource()`.
 * Existing domain tables on upgraded databases are preserved untouched.
 */
export class KernelDatabase {
  private readonly db: DatabaseSync;
  private closed = false;
  private txDepth = 0;
  private pendingCommitTags: unknown[] = [];
  private readonly commitListeners = new Set<(commit: PluginSqlCommitMetaV1) => void>();

  constructor(readonly dbPath: string) {
    this.db = new DatabaseSync(dbPath);
    try {
      this.db.exec('PRAGMA journal_mode = WAL;');
      this.db.exec('PRAGMA foreign_keys = ON;');
      this.db.exec('PRAGMA synchronous = NORMAL;');
      this.db.exec('PRAGMA busy_timeout = 5000;');
      this.runInImmediateTransaction(() => this.migrateKernelTables());
    } catch (err) {
      this.db.close();
      throw err;
    }
  }

  private migrateKernelTables(): void {
    // Older builds issued each permission-table swap statement outside a transaction.
    // If the source table was dropped but the replacement was not yet renamed, its
    // staged copy is authoritative. Recover it before CREATE IF NOT EXISTS can make
    // a new, empty source table. If both already exist and the source no longer has
    // the legacy foreign key, do NOT resurrect potentially revoked grants from v2.
    if (!tableExists(this.db, 'plugin_permissions') && tableExists(this.db, 'plugin_permissions_v2')) {
      this.db.exec('ALTER TABLE plugin_permissions_v2 RENAME TO plugin_permissions;');
    }
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS component_schema_migrations (
        component TEXT PRIMARY KEY,
        version INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS plugin_permissions (
        workspace_id TEXT NOT NULL,
        plugin_id TEXT NOT NULL,
        digest TEXT NOT NULL,
        capability TEXT NOT NULL,
        cover_future INTEGER NOT NULL DEFAULT 0,
        declared_permissions_json TEXT,
        PRIMARY KEY (workspace_id, plugin_id, capability)
      );

      CREATE TABLE IF NOT EXISTS plugin_global_permissions (
        plugin_id TEXT NOT NULL,
        digest TEXT NOT NULL,
        capability TEXT NOT NULL,
        cover_future INTEGER NOT NULL DEFAULT 0,
        declared_permissions_json TEXT,
        PRIMARY KEY (plugin_id, capability)
      );

      CREATE TABLE IF NOT EXISTS plugin_kv_storage (
        scope TEXT NOT NULL,
        plugin_id TEXT NOT NULL,
        key TEXT NOT NULL,
        value_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (scope, plugin_id, key)
      );

      CREATE TABLE IF NOT EXISTS capability_bindings (
        scope_type TEXT NOT NULL,
        scope_id TEXT NOT NULL,
        contract TEXT NOT NULL,
        instance_id TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (scope_type, scope_id, contract)
      );

      CREATE TABLE IF NOT EXISTS resource_owners (
        resource_type TEXT NOT NULL,
        resource_id TEXT NOT NULL,
        contract TEXT NOT NULL,
        instance_id TEXT NOT NULL,
        workspace_id TEXT,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (resource_type, resource_id, contract)
      );

      CREATE INDEX IF NOT EXISTS idx_resource_owners_instance
        ON resource_owners(instance_id, contract);
    `);

    const permCols = new Set(
      (this.db.prepare('PRAGMA table_info(plugin_permissions)').all() as unknown as Array<{ name: string }>).map(
        (c) => c.name,
      ),
    );
    if (!permCols.has('cover_future')) {
      this.db.exec('ALTER TABLE plugin_permissions ADD COLUMN cover_future INTEGER NOT NULL DEFAULT 0;');
    }
    if (!permCols.has('declared_permissions_json')) {
      this.db.exec('ALTER TABLE plugin_permissions ADD COLUMN declared_permissions_json TEXT;');
    }
    const permissionForeignKeys = this.db.prepare('PRAGMA foreign_key_list(plugin_permissions)').all();
    if (permissionForeignKeys.some((fk) => String(fk.table).toLowerCase() === 'workspaces')) {
      // The legacy source still exists and is authoritative. Discard any stale
      // staging copy from a prior interrupted swap; the transaction preserves
      // both the source and staging tables if the new migration fails.
      this.db.exec('DROP TABLE IF EXISTS plugin_permissions_v2;');
      this.db.exec(`
        CREATE TABLE plugin_permissions_v2 (
          workspace_id TEXT NOT NULL,
          plugin_id TEXT NOT NULL,
          digest TEXT NOT NULL,
          capability TEXT NOT NULL,
          cover_future INTEGER NOT NULL DEFAULT 0,
          declared_permissions_json TEXT,
          PRIMARY KEY (workspace_id, plugin_id, capability)
        );
        INSERT INTO plugin_permissions_v2 (workspace_id, plugin_id, digest, capability, cover_future, declared_permissions_json)
        SELECT workspace_id, plugin_id, digest, capability, cover_future, declared_permissions_json FROM plugin_permissions;
        DROP TABLE plugin_permissions;
        ALTER TABLE plugin_permissions_v2 RENAME TO plugin_permissions;
      `);
    }
  }

  isOpen(): boolean {
    return !this.closed;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.commitListeners.clear();
    this.db.close();
  }

  getDatabaseSync(): DatabaseSync {
    return this.db;
  }

  tableExists(tableName: string): boolean {
    return tableExists(this.db, tableName);
  }

  listTables(): string[] {
    const rows = this.db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name ASC")
      .all() as Array<{ name: string }>;
    return rows.map((r) => r.name);
  }

  listComponentMigrations(): Array<{ component: string; version: number; updatedAt: number }> {
    const rows = this.db
      .prepare('SELECT component, version, updated_at FROM component_schema_migrations ORDER BY component ASC')
      .all() as Array<{ component: string; version: number; updated_at: number }>;
    return rows.map((r) => ({ component: r.component, version: r.version, updatedAt: r.updated_at }));
  }

  onCommit(listener: (commit: PluginSqlCommitMetaV1) => void): Disposer {
    this.commitListeners.add(listener);
    return () => {
      this.commitListeners.delete(listener);
    };
  }

  recordCommitMeta(meta: unknown): void {
    if (this.txDepth <= 0) return;
    this.pendingCommitTags.push(meta);
  }

  runInImmediateTransaction<T>(fn: (db: DatabaseSync) => T): T {
    if (this.txDepth > 0) {
      return fn(this.db);
    }
    this.db.exec('BEGIN IMMEDIATE');
    this.txDepth += 1;
    try {
      const result = fn(this.db);
      this.db.exec('COMMIT');
      this.txDepth -= 1;
      const tags = this.pendingCommitTags;
      this.pendingCommitTags = [];
      if (tags.length > 0) {
        const commitMeta: PluginSqlCommitMetaV1 = { tags };
        for (const listener of [...this.commitListeners]) {
          try {
            listener(commitMeta);
          } catch {
            // Isolate listener errors from committed DB mutations
          }
        }
      }
      return result;
    } catch (err) {
      this.pendingCommitTags = [];
      this.txDepth -= 1;
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // ignore rollback failure
      }
      throw err;
    }
  }

  runInReadTransaction<T>(fn: (db: DatabaseSync) => T): T {
    if (this.txDepth > 0) {
      return fn(this.db);
    }
    this.db.exec('BEGIN DEFERRED');
    this.txDepth += 1;
    try {
      const result = fn(this.db);
      this.db.exec('COMMIT');
      this.txDepth -= 1;
      return result;
    } catch (err) {
      this.txDepth -= 1;
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // ignore rollback failure
      }
      throw err;
    }
  }

  getSqlTransactionAccess(): SqlTransactionAccess {
    return {
      runImmediate: <T>(fn: (tx: SqlTransactionContext) => T): T =>
        this.runInImmediateTransaction((db) =>
          fn({
            exec: (sql) => db.exec(sql),
            prepare: (sql) => db.prepare(sql),
            recordCommitMeta: (meta) => {
              this.recordCommitMeta(meta);
            },
          }),
        ),
      runRead: <T>(fn: (tx: { prepare(sql: string): ReturnType<DatabaseSync['prepare']> }) => T): T =>
        this.runInReadTransaction((db) =>
          fn({
            prepare: (sql) => db.prepare(sql),
          }),
        ),
    };
  }

  private createTxHandle(assertActive?: () => void): PluginSqlTxV1 {
    const check = () => {
      if (this.closed) throw new PluginApiError('E_SERVICE_UNAVAILABLE', '内核数据库连接已关闭');
      assertActive?.();
    };
    return {
      exec: (sql: string) => {
        check();
        this.db.exec(sql);
      },
      query: <T = Record<string, unknown>>(sql: string, params: readonly unknown[] = []): T[] => {
        check();
        return this.db.prepare(sql).all(...(params as SQLInputValue[])) as unknown as T[];
      },
      get: <T = Record<string, unknown>>(sql: string, params: readonly unknown[] = []): T | undefined => {
        check();
        return this.db.prepare(sql).get(...(params as SQLInputValue[])) as unknown as T | undefined;
      },
      run: (sql: string, params: readonly unknown[] = []): PluginSqlStatementResultV1 => {
        check();
        const res = this.db.prepare(sql).run(...(params as SQLInputValue[]));
        return { changes: Number(res.changes), lastInsertRowid: res.lastInsertRowid };
      },
      tableExists: (name: string) => {
        check();
        return tableExists(this.db, name);
      },
      recordCommitMeta: (meta: unknown) => {
        check();
        this.recordCommitMeta(meta);
      },
    };
  }

  /**
   * Executes an idempotent, atomic `BEGIN IMMEDIATE` component schema migration.
   * - Serialized via SQLite `BEGIN IMMEDIATE` + `busy_timeout = 5000`.
   * - If stored version > targetVersion, leaves DB untouched and reports `compatible: false`.
   * - If `up` throws, rolls back the transaction cleanly so no half-migrated state persists.
   */
  runMigration(spec: PluginSqlMigrationSpecV1, assertActive?: () => void): PluginSqlMigrationStatusV1 {
    const component = spec.component.trim();
    if (!component) {
      throw new PluginApiError('E_INVALID_INPUT', 'Migration component name is required');
    }
    if (!Number.isInteger(spec.targetVersion) || spec.targetVersion < 1) {
      throw new PluginApiError('E_INVALID_INPUT', `Invalid targetVersion for ${component}`);
    }
    assertActive?.();
    return this.runInImmediateTransaction(() => {
      const tx = this.createTxHandle(assertActive);
      const row = tx.get<{ version?: number }>(
        'SELECT version FROM component_schema_migrations WHERE component = ?',
        [component],
      );
      const storedVersion = typeof row?.version === 'number' ? row.version : 0;

      if (storedVersion > spec.targetVersion) {
        return {
          component,
          supportedVersion: spec.targetVersion,
          storedVersion,
          compatible: false,
          newerThanReader: true,
          applied: false,
        };
      }

      let applied = false;
      if (storedVersion < spec.targetVersion) {
        spec.up(tx, storedVersion);
        tx.run(
          `INSERT INTO component_schema_migrations (component, version, updated_at)
           VALUES (?, ?, ?)
           ON CONFLICT(component) DO UPDATE SET version = excluded.version, updated_at = excluded.updated_at`,
          [component, spec.targetVersion, Date.now()],
        );
        applied = true;
      }

      return {
        component,
        supportedVersion: spec.targetVersion,
        storedVersion: Math.max(storedVersion, spec.targetVersion),
        compatible: true,
        newerThanReader: false,
        applied,
      };
    });
  }

  /**
   * Creates a revocable public `PluginSqlResourceV1` handle bound to a plugin
   * instance + run generation. Once the instance stops, every call fails with `E_STALE_RUN`
   * and any `onCommit` listeners registered through this handle are automatically revoked.
   */
  createScopedSqlResource(
    assertActive: () => void,
    registerEffect?: (activate: () => Disposer) => Disposer,
  ): PluginSqlResourceV1 {
    return {
      runMigration: (spec) => this.runMigration(spec, assertActive),
      runImmediate: <T>(fn: (tx: PluginSqlTxV1) => T): T => {
        assertActive();
        return this.runInImmediateTransaction(() => fn(this.createTxHandle(assertActive)));
      },
      runRead: <T>(fn: (tx: PluginSqlTxV1) => T): T => {
        assertActive();
        return this.runInReadTransaction(() => fn(this.createTxHandle(assertActive)));
      },
      tableExists: (tableName: string) => {
        assertActive();
        return tableExists(this.db, tableName);
      },
      onCommit: (listener: (commit: PluginSqlCommitMetaV1) => void): Disposer => {
        assertActive();
        const guarded = (commit: PluginSqlCommitMetaV1) => {
          try {
            assertActive();
          } catch {
            return;
          }
          listener(commit);
        };
        if (registerEffect) {
          return registerEffect(() => this.onCommit(guarded));
        }
        return this.onCommit(guarded);
      },
    };
  }

  // ── Kernel Permissions ────────────────────────────────────────────────

  getPluginPermissions(workspaceId: string): StoredPluginPermission[] {
    const rows = this.db
      .prepare(
        `SELECT plugin_id AS pluginId, digest, capability, cover_future AS coverFuture, declared_permissions_json AS declaredPermissionsJson
         FROM plugin_permissions WHERE workspace_id = ?`,
      )
      .all(workspaceId) as Array<{
      pluginId: string;
      digest: string;
      capability: string;
      coverFuture?: number;
      declaredPermissionsJson?: string | null;
    }>;
    return rows.map((row) => ({
      pluginId: row.pluginId,
      digest: row.digest,
      capability: row.capability,
      coverFuture: Boolean(row.coverFuture),
      declaredPermissions: safeJsonParse<string[]>(row.declaredPermissionsJson ?? null, []),
    }));
  }

  getGlobalPluginPermissions(): StoredPluginPermission[] {
    const rows = this.db
      .prepare(
        `SELECT plugin_id AS pluginId, digest, capability, cover_future AS coverFuture, declared_permissions_json AS declaredPermissionsJson
         FROM plugin_global_permissions`,
      )
      .all() as Array<{
      pluginId: string;
      digest: string;
      capability: string;
      coverFuture?: number;
      declaredPermissionsJson?: string | null;
    }>;
    return rows.map((row) => ({
      pluginId: row.pluginId,
      digest: row.digest,
      capability: row.capability,
      coverFuture: Boolean(row.coverFuture),
      declaredPermissions: safeJsonParse<string[]>(row.declaredPermissionsJson ?? null, []),
    }));
  }

  setPluginPermission(
    workspaceId: string,
    pluginId: string,
    digest: string,
    capability: string,
    granted: boolean,
    opts?: { coverFuture?: boolean; declaredPermissions?: readonly string[] },
  ): void {
    const coverFuture = opts?.coverFuture ? 1 : 0;
    const declaredJson = opts?.declaredPermissions
      ? JSON.stringify([...new Set(opts.declaredPermissions)].sort())
      : null;
    if (granted) {
      this.db
        .prepare(
          `INSERT INTO plugin_permissions (workspace_id, plugin_id, digest, capability, cover_future, declared_permissions_json)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT (workspace_id, plugin_id, capability) DO UPDATE SET
             digest = excluded.digest,
             cover_future = excluded.cover_future,
             declared_permissions_json = excluded.declared_permissions_json`,
        )
        .run(workspaceId, pluginId, digest, capability, coverFuture, declaredJson);
    } else {
      this.db
        .prepare('DELETE FROM plugin_permissions WHERE workspace_id = ? AND plugin_id = ? AND capability = ?')
        .run(workspaceId, pluginId, capability);
    }
  }

  setGlobalPluginPermission(
    pluginId: string,
    digest: string,
    capability: string,
    granted: boolean,
    opts?: { coverFuture?: boolean; declaredPermissions?: readonly string[] },
  ): void {
    const coverFuture = opts?.coverFuture ? 1 : 0;
    const declaredJson = opts?.declaredPermissions
      ? JSON.stringify([...new Set(opts.declaredPermissions)].sort())
      : null;
    if (granted) {
      this.db
        .prepare(
          `INSERT INTO plugin_global_permissions (plugin_id, digest, capability, cover_future, declared_permissions_json)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT (plugin_id, capability) DO UPDATE SET
             digest = excluded.digest,
             cover_future = excluded.cover_future,
             declared_permissions_json = excluded.declared_permissions_json`,
        )
        .run(pluginId, digest, capability, coverFuture, declaredJson);
    } else {
      this.db
        .prepare('DELETE FROM plugin_global_permissions WHERE plugin_id = ? AND capability = ?')
        .run(pluginId, capability);
    }
  }

  clearPluginPermissions(pluginId: string): void {
    this.db.prepare('DELETE FROM plugin_permissions WHERE plugin_id = ?').run(pluginId);
    this.db.prepare('DELETE FROM plugin_global_permissions WHERE plugin_id = ?').run(pluginId);
    this.db.prepare('DELETE FROM plugin_kv_storage WHERE plugin_id = ?').run(pluginId);
  }

  // ── Kernel Plugin KV Storage ──────────────────────────────────────────

  getPluginStorageValue(scope: string, pluginId: string, key: string): unknown {
    const row = this.db
      .prepare('SELECT value_json FROM plugin_kv_storage WHERE scope = ? AND plugin_id = ? AND key = ?')
      .get(scope, pluginId, key) as { value_json: string } | undefined;
    return row ? safeJsonParse<unknown>(row.value_json, undefined) : undefined;
  }

  setPluginStorageValue(scope: string, pluginId: string, key: string, value: unknown): void {
    this.db
      .prepare(
        `INSERT INTO plugin_kv_storage (scope, plugin_id, key, value_json, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (scope, plugin_id, key) DO UPDATE SET
           value_json = excluded.value_json,
           updated_at = excluded.updated_at`,
      )
      .run(scope, pluginId, key, JSON.stringify(value), Date.now());
  }

  deletePluginStorageValue(scope: string, pluginId: string, key: string): void {
    this.db
      .prepare('DELETE FROM plugin_kv_storage WHERE scope = ? AND plugin_id = ? AND key = ?')
      .run(scope, pluginId, key);
  }

  listPluginStorageKeys(scope: string, pluginId: string): string[] {
    const rows = this.db
      .prepare('SELECT key FROM plugin_kv_storage WHERE scope = ? AND plugin_id = ? ORDER BY key ASC')
      .all(scope, pluginId) as Array<{ key: string }>;
    return rows.map(({ key }) => key);
  }

  // ── Kernel Scoped Capability Bindings ─────────────────────────────────

  getCapabilityBinding(
    scopeType: 'workspace' | 'session',
    scopeId: string,
    contract: string,
  ): { instanceId: string; updatedAt: number } | null {
    const row = this.db
      .prepare(
        'SELECT instance_id, updated_at FROM capability_bindings WHERE scope_type = ? AND scope_id = ? AND contract = ?',
      )
      .get(scopeType, scopeId, contract) as { instance_id: string; updated_at: number } | undefined;
    return row ? { instanceId: row.instance_id, updatedAt: row.updated_at } : null;
  }

  listCapabilityBindings(
    scopeType: 'workspace' | 'session',
    scopeId: string,
  ): Array<{ contract: string; instanceId: string; updatedAt: number }> {
    const rows = this.db
      .prepare(
        'SELECT contract, instance_id, updated_at FROM capability_bindings WHERE scope_type = ? AND scope_id = ? ORDER BY contract ASC',
      )
      .all(scopeType, scopeId) as Array<{ contract: string; instance_id: string; updated_at: number }>;
    return rows.map((row) => ({
      contract: row.contract,
      instanceId: row.instance_id,
      updatedAt: row.updated_at,
    }));
  }

  setCapabilityBinding(
    scopeType: 'workspace' | 'session',
    scopeId: string,
    contract: string,
    instanceId: string | null,
  ): void {
    if (!instanceId) {
      this.db
        .prepare('DELETE FROM capability_bindings WHERE scope_type = ? AND scope_id = ? AND contract = ?')
        .run(scopeType, scopeId, contract);
      return;
    }
    this.db
      .prepare(
        `INSERT INTO capability_bindings (scope_type, scope_id, contract, instance_id, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (scope_type, scope_id, contract) DO UPDATE SET
           instance_id = excluded.instance_id,
           updated_at = excluded.updated_at`,
      )
      .run(scopeType, scopeId, contract, instanceId, Date.now());
  }

  deleteCapabilityBindingsForScope(scopeType: 'workspace' | 'session', scopeId: string): void {
    this.db
      .prepare('DELETE FROM capability_bindings WHERE scope_type = ? AND scope_id = ?')
      .run(scopeType, scopeId);
  }

  // ── Kernel Resource Ownership Index ───────────────────────────────────

  upsertResourceOwner(input: Omit<ResourceOwnerRecord, 'updatedAt'> & { updatedAt?: number }): ResourceOwnerRecord {
    const updatedAt = input.updatedAt ?? Date.now();
    this.db
      .prepare(
        `INSERT INTO resource_owners (resource_type, resource_id, contract, instance_id, workspace_id, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(resource_type, resource_id, contract) DO UPDATE SET
           instance_id = excluded.instance_id,
           workspace_id = COALESCE(excluded.workspace_id, resource_owners.workspace_id),
           updated_at = excluded.updated_at`,
      )
      .run(
        input.resourceType,
        input.resourceId,
        input.contract,
        input.instanceId,
        input.workspaceId ?? null,
        updatedAt,
      );
    return {
      resourceType: input.resourceType,
      resourceId: input.resourceId,
      contract: input.contract,
      instanceId: input.instanceId,
      workspaceId: input.workspaceId ?? null,
      updatedAt,
    };
  }

  getResourceOwner(
    resourceType: 'workspace' | 'session',
    resourceId: string,
    contract: string,
  ): ResourceOwnerRecord | null {
    const row = this.db
      .prepare(
        `SELECT resource_type, resource_id, contract, instance_id, workspace_id, updated_at
         FROM resource_owners
         WHERE resource_type = ? AND resource_id = ? AND contract = ?`,
      )
      .get(resourceType, resourceId, contract) as
      | {
          resource_type: string;
          resource_id: string;
          contract: string;
          instance_id: string;
          workspace_id: string | null;
          updated_at: number;
        }
      | undefined;
    if (!row) return null;
    return {
      resourceType: row.resource_type as 'workspace' | 'session',
      resourceId: row.resource_id,
      contract: row.contract,
      instanceId: row.instance_id,
      workspaceId: row.workspace_id,
      updatedAt: row.updated_at,
    };
  }

  deleteResourceOwner(
    resourceType: 'workspace' | 'session',
    resourceId: string,
    contract?: string,
  ): void {
    if (contract) {
      this.db
        .prepare('DELETE FROM resource_owners WHERE resource_type = ? AND resource_id = ? AND contract = ?')
        .run(resourceType, resourceId, contract);
      return;
    }
    this.db
      .prepare('DELETE FROM resource_owners WHERE resource_type = ? AND resource_id = ?')
      .run(resourceType, resourceId);
  }

  listResourceOwners(filter?: {
    resourceType?: 'workspace' | 'session';
    contract?: string;
    instanceId?: string;
    workspaceId?: string;
  }): ResourceOwnerRecord[] {
    const clauses: string[] = [];
    const args: string[] = [];
    if (filter?.resourceType) {
      clauses.push('resource_type = ?');
      args.push(filter.resourceType);
    }
    if (filter?.contract) {
      clauses.push('contract = ?');
      args.push(filter.contract);
    }
    if (filter?.instanceId) {
      clauses.push('instance_id = ?');
      args.push(filter.instanceId);
    }
    if (filter?.workspaceId) {
      clauses.push('workspace_id = ?');
      args.push(filter.workspaceId);
    }
    const whereSql = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = this.db
      .prepare(
        `SELECT resource_type, resource_id, contract, instance_id, workspace_id, updated_at
         FROM resource_owners
         ${whereSql}
         ORDER BY updated_at ASC`,
      )
      .all(...args) as Array<{
      resource_type: string;
      resource_id: string;
      contract: string;
      instance_id: string;
      workspace_id: string | null;
      updated_at: number;
    }>;
    return rows.map((row) => ({
      resourceType: row.resource_type as 'workspace' | 'session',
      resourceId: row.resource_id,
      contract: row.contract,
      instanceId: row.instance_id,
      workspaceId: row.workspace_id,
      updatedAt: row.updated_at,
    }));
  }
}

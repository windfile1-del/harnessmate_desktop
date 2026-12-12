import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { SESSION_DATA_CONTRACT, type SessionDataServiceV1 } from '@harnessmate/plugin-api';
import { KernelDatabase } from '../src/db/kernel-db.js';
import { PluginHost } from '../src/plugin-host/runtime/lifecycle.js';
import {
  createDefaultSessionDataPlugin,
  SESSION_DATA_DEFAULT_PLUGIN_ID,
} from '../src/plugins/session-data-default/index.js';
import {
  SESSION_DATA_SCHEMA_COMPONENT,
  SESSION_DATA_SCHEMA_VERSION,
} from '../src/plugins/session-data-default/persistence.js';
import { SessionDataRepository } from '../src/plugins/session-data-default/repository.js';

function withLegacyDatabase(test: (dbPath: string) => void): void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-legacy-kernel-'));
  try {
    test(path.join(dir, 'legacy.sqlite'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function seedLegacyPermissions(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE workspaces (id TEXT PRIMARY KEY);
    INSERT INTO workspaces VALUES ('workspace');
    CREATE TABLE plugin_permissions (
      workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
      plugin_id TEXT NOT NULL,
      digest TEXT NOT NULL,
      capability TEXT NOT NULL,
      PRIMARY KEY (workspace_id, plugin_id, capability)
    );
    INSERT INTO plugin_permissions VALUES ('workspace', 'example.plugin', 'digest', 'session:read');
  `);
}

function seedStagedPermissions(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE plugin_permissions_v2 (
      workspace_id TEXT NOT NULL,
      plugin_id TEXT NOT NULL,
      digest TEXT NOT NULL,
      capability TEXT NOT NULL,
      cover_future INTEGER NOT NULL DEFAULT 0,
      declared_permissions_json TEXT,
      PRIMARY KEY (workspace_id, plugin_id, capability)
    );
    INSERT INTO plugin_permissions_v2
      VALUES ('workspace', 'example.plugin', 'digest', 'session:read', 1, '["session:read"]');
  `);
}

function loadSessionData(db: KernelDatabase): PluginHost {
  const host = new PluginHost();
  host.setKernelResources({ kernelDb: db });
  const plugin = createDefaultSessionDataPlugin();
  host.reconcile([{
    id: SESSION_DATA_DEFAULT_PLUGIN_ID,
    pluginId: SESSION_DATA_DEFAULT_PLUGIN_ID,
    revision: 'regression-test',
    enabled: true,
    provides: plugin.provides,
    apply: plugin.apply,
  }]);
  return host;
}

describe('Atomic legacy permission table migration', () => {
  it('rolls back schema changes and keeps both source and staged rows if the swap fails', () => {
    withLegacyDatabase((dbPath) => {
      const seed = new DatabaseSync(dbPath);
      seedLegacyPermissions(seed);
      seedStagedPermissions(seed);
      seed.exec(`
        CREATE TABLE plugin_permission_dependents (
          workspace_id TEXT NOT NULL,
          plugin_id TEXT NOT NULL,
          capability TEXT NOT NULL,
          FOREIGN KEY (workspace_id, plugin_id, capability)
            REFERENCES plugin_permissions(workspace_id, plugin_id, capability) ON DELETE RESTRICT
        );
        INSERT INTO plugin_permission_dependents VALUES ('workspace', 'example.plugin', 'session:read');
      `);
      seed.close();

      expect(() => new KernelDatabase(dbPath)).toThrow(/foreign key/i);
      const after = new DatabaseSync(dbPath);
      try {
        expect(after.prepare('SELECT digest FROM plugin_permissions').get()).toMatchObject({ digest: 'digest' });
        expect(after.prepare('SELECT cover_future FROM plugin_permissions_v2').get()).toMatchObject({ cover_future: 1 });
        expect(after.prepare("SELECT name FROM sqlite_master WHERE name = 'component_schema_migrations'").get()).toBeUndefined();
        after.exec('DROP TABLE plugin_permission_dependents');
      } finally {
        after.close();
      }

      const fixed = new KernelDatabase(dbPath);
      try {
        expect(fixed.getPluginPermissions('workspace')).toEqual([{
          pluginId: 'example.plugin', digest: 'digest', capability: 'session:read',
          coverFuture: false, declaredPermissions: [],
        }]);
        expect(fixed.tableExists('plugin_permissions_v2')).toBe(false);
      } finally {
        fixed.close();
      }
    });
  });

  it('recovers staged grants when an earlier release already dropped the legacy source', () => {
    withLegacyDatabase((dbPath) => {
      const seed = new DatabaseSync(dbPath);
      seedStagedPermissions(seed);
      seed.close();
      const restored = new KernelDatabase(dbPath);
      try {
        expect(restored.getPluginPermissions('workspace')).toEqual([{
          pluginId: 'example.plugin', digest: 'digest', capability: 'session:read',
          coverFuture: true, declaredPermissions: ['session:read'],
        }]);
        expect(restored.tableExists('plugin_permissions_v2')).toBe(false);
      } finally {
        restored.close();
      }
    });
  });

  it('does not revive stale staged permissions over an already-upgraded source', () => {
    withLegacyDatabase((dbPath) => {
      const initial = new KernelDatabase(dbPath);
      seedStagedPermissions(initial.getDatabaseSync());
      initial.close();
      const reopened = new KernelDatabase(dbPath);
      try {
        expect(reopened.getPluginPermissions('workspace')).toEqual([]);
        expect(reopened.tableExists('plugin_permissions_v2')).toBe(true);
      } finally {
        reopened.close();
      }
    });
  });
});

describe('Default session storage compatibility and paging', () => {
  it('refuses to activate on a future schema without writing compatibility tables', () => {
    const db = new KernelDatabase(':memory:');
    try {
      db.getDatabaseSync().prepare(
        'INSERT INTO component_schema_migrations (component, version, updated_at) VALUES (?, ?, ?)',
      ).run(SESSION_DATA_SCHEMA_COMPONENT, SESSION_DATA_SCHEMA_VERSION + 1, Date.now());
      const repo = new SessionDataRepository(db.createScopedSqlResource(() => {}));
      expect(() => repo.ensureMigrated()).toThrow(/newer than supported/i);
      const host = loadSessionData(db);
      expect(host.getServiceByInstance(SESSION_DATA_DEFAULT_PLUGIN_ID, SESSION_DATA_CONTRACT)).toBeUndefined();
      expect(db.tableExists('session_turn_receipts')).toBe(false);
      expect(db.tableExists('sessions')).toBe(false);
    } finally {
      db.close();
    }
  });

  it('interrupts a crashed approval turn but preserves independent pending approvals and accepted steer receipts', () => {
    const db = new KernelDatabase(':memory:');
    try {
      const repo = new SessionDataRepository(db.createScopedSqlResource(() => {}));
      repo.ensureMigrated();
      db.getDatabaseSync().exec(`
        INSERT INTO workspaces (id, name, root_path, is_git_repo, created_at)
          VALUES ('work', 'Example', 'example-dir', 0, 0);
        INSERT INTO sessions (id, workspace_id, harness_id, harness_kind, cwd, title, status, permission_mode, created_at, updated_at)
          VALUES ('s1', 'work', 'codex', 'codex', 'dir', 'Crash', 'awaiting_approval', 'manual', 0, 0),
                 ('s2', 'work', 'codex', 'codex', 'dir', 'Pending', 'awaiting_approval', 'manual', 0, 0);
      `);
      const turn = { sessionId: 's1', turnId: 'turn', runId: 'run' };
      repo.startSessionRun({ ...turn, instanceId: 'codex', driverId: 'codex', status: 'running', startedAt: 0 });
      for (const status of ['completed', 'running'] as const) {
        repo.upsertSessionTurnReceipt({ ...turn, requestId: status, requestHash: 'steer:hash',
          status, runtimeInstanceId: 'runtime', runtimeRunId: 'generation' });
      }
      const recovered = repo.recoverCrashState();
      expect(recovered.recoveredRuns).toBe(1);
      expect(repo.getSessionTurnReceipt('s1', 'completed')?.status).toBe('completed');
      expect(repo.getSessionTurnReceipt('s1', 'running')?.status).toBe('unknown');
      expect(repo.getSession('s1')?.status).toBe('error');
      expect(repo.getSession('s2')?.status).toBe('awaiting_approval');
    } finally {
      db.close();
    }
  });

  it('keeps cross-session turn item collisions from overwriting the original row', () => {
    const db = new KernelDatabase(':memory:');
    try {
      const repo = new SessionDataRepository(db.createScopedSqlResource(() => {}));
      repo.ensureMigrated();
      db.getDatabaseSync().exec(`
        INSERT INTO workspaces (id, name, root_path, is_git_repo, created_at)
          VALUES ('work', 'Example', 'example-dir', 0, 0);
        INSERT INTO sessions (id, workspace_id, harness_id, harness_kind, cwd, title, status, permission_mode, created_at, updated_at)
          VALUES ('s1', 'work', 'codex', 'codex', 'example-dir', 'Example One', 'idle', 'manual', 0, 0),
                 ('s2', 'work', 'codex', 'codex', 'example-dir', 'Example Two', 'idle', 'manual', 0, 0);
      `);
      const original = repo.upsertTurnItem({
        itemId: 'item', schemaVersion: 2, sessionId: 's1', seq: 1, instanceId: 'test', driverId: 'test',
        blockType: 'assistant_message', status: 'completed', title: '', textBody: 'original', payload: {},
        outputOmitted: false, omittedBytes: 0, createdAt: 0, updatedAt: 0,
      });
      expect(() => repo.upsertTurnItem({ ...original, sessionId: 's2', textBody: 'other' }))
        .toThrow(expect.objectContaining({ code: 'E_CONFLICT' }));
      expect(repo.listTurnItems('s2')).toEqual([]);
      expect(repo.getTurnItem('item')).toMatchObject({ sessionId: 's1', textBody: 'original' });
      expect(repo.upsertTurnItem({ ...original, textBody: 'same session update' }).textBody).toBe('same session update');
    } finally {
      db.close();
    }
  });

  it('paginates beyond a full 2000-item page including multiple items at one sequence', async () => {
    const db = new KernelDatabase(':memory:');
    try {
      const host = loadSessionData(db);
      const svc = host.getServiceByInstance<SessionDataServiceV1>(
        SESSION_DATA_DEFAULT_PLUGIN_ID, SESSION_DATA_CONTRACT,
      );
      expect(svc).toBeTruthy();
      db.runInImmediateTransaction((sql) => {
        sql.exec(`
          INSERT INTO workspaces (id, name, root_path, is_git_repo, created_at)
            VALUES ('work', 'Example', 'example-dir', 0, 0);
          INSERT INTO sessions (id, workspace_id, harness_id, harness_kind, cwd, title, status, permission_mode, created_at, updated_at)
            VALUES ('sess', 'work', 'codex', 'codex', 'example-dir', 'Example', 'idle', 'manual', 0, 0);
        `);
        const insert = sql.prepare(`
          INSERT INTO session_turn_items
          (item_id, session_id, seq, instance_id, driver_id, block_type, status, created_at, updated_at)
          VALUES (?, 'sess', ?, 'codex', 'codex', 'tool_call', 'completed', 0, 0)
        `);
        for (let i = 0; i < 2002; i += 1) {
          insert.run(`item-${String(i).padStart(4, '0')}`, i < 2001 ? 7 : 8);
        }
      });
      const first = await svc!.listTurnItems({ sessionId: 'sess', limit: 2000 });
      if (!first.ok) throw new Error(first.error.message);
      expect(first.value.items).toHaveLength(2000);
      expect(first.value.nextSeq).toBe(7);
      expect(first.value.nextItemId).toBe('item-1999');

      const second = await svc!.listTurnItems({
        sessionId: 'sess', afterSeq: first.value.nextSeq!, afterItemId: first.value.nextItemId!,
      });
      if (!second.ok) throw new Error(second.error.message);
      expect(second.value.items.map((item) => item.itemId)).toEqual(['item-2000', 'item-2001']);
      expect(second.value.nextSeq).toBeNull();
      expect(second.value.nextItemId).toBeNull();

      const bounded = await svc!.listTurnItems({
        sessionId: 'sess', afterSeq: 7, afterItemId: 'item-1999', beforeSeq: 8, limit: 1,
      });
      if (!bounded.ok) throw new Error(bounded.error.message);
      expect(bounded.value.items.map((item) => item.itemId)).toEqual(['item-2000']);
      expect(bounded.value.nextSeq).toBeNull();
    } finally {
      db.close();
    }
  });
});

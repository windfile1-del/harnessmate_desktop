import { describe, expect, it, vi } from 'vitest';
import { createSessionExplorerDataPortFromClient, SessionExplorerService } from '../src/core/session-explorer-service.js';
import { HistoryImportAdapter, type HistoryImportRepository } from '../src/core/history-import-adapter.js';
import type { SessionDataClient } from '../src/core/session-data-client.js';
import { HarnessRegistry } from '../src/harnesses/registry.js';
import type { HarnessAdapter } from '../src/harnesses/types.js';
import type { CanonicalEvent, Session, TurnBlockRecord, Workspace } from '@harnessmate/protocol';

const codex = { id: 'codex', kind: 'codex', displayName: 'Codex fixture', capabilities: {} } as HarnessAdapter;
const claude = { id: 'claude', kind: 'claude', displayName: 'Claude fixture', capabilities: {} } as HarnessAdapter;
const workspace: Workspace = {
  id: 'workspace', rootPath: process.cwd(), name: 'fixture', isGitRepo: false, gitBranch: null, createdAt: 1,
};
const source: Session = {
  id: 'session', workspaceId: workspace.id, harnessId: 'codex', harnessKind: 'codex',
  nativeSessionId: null, title: 'History fixture', cwd: workspace.rootPath, status: 'idle',
  model: null, actualModel: null, reasoningEffort: null, permissionMode: 'manual',
  lastSeq: 5001, participatingHarnesses: ['codex'], contextSyncMode: 'auto', worktreeBranch: null,
  pendingApprovalCount: 0, usage: null, createdAt: 1, updatedAt: 1,
};
const block = (id: string, seq: number, turnId = 'fixture'): TurnBlockRecord => ({
  itemId: id, seq, sessionId: source.id, schemaVersion: 2, turnId, instanceId: 'codex',
  driverId: 'codex', blockType: 'user_message', status: 'completed',
  title: 'User', textBody: id, payload: {}, outputOmitted: false, omittedBytes: 0, createdAt: seq, updatedAt: seq,
});

describe('audit: complete portable session history', () => {
  it('exports all events and all blocks across tied sequence numbers', async () => {
    const events: CanonicalEvent[] = Array.from({ length: source.lastSeq }, (_, i) => ({
      sessionId: source.id, seq: i + 1, turnId: 'fixture', type: 'message.user',
      createdAt: i + 1, payload: { text: String(i + 1) },
    }));
    const items = Array.from({ length: 2001 }, (_, i) => block(String(i).padStart(5, '0'), Math.floor(i / 3) + 1));
    const client = {
      getSession: async () => source,
      listEvents: async ({ afterSeq, limit }: { afterSeq: number; limit: number }) => ({
        events: events.slice(afterSeq, afterSeq + limit), hasMore: afterSeq + limit < events.length,
      }),
      listTurnItems: async ({ afterSeq, afterItemId, limit }: { afterSeq?: number; afterItemId?: string; limit: number }) => {
        const rest = items.filter(item => afterSeq === undefined || item.seq > afterSeq ||
          (item.seq === afterSeq && item.itemId > (afterItemId ?? '')));
        const page = rest.slice(0, limit);
        return {
          items: page, nextSeq: rest.length > limit ? page.at(-1)!.seq : null,
          nextItemId: rest.length > limit ? page.at(-1)!.itemId : null,
        };
      },
    } as unknown as SessionDataClient;

    const service = new SessionExplorerService(createSessionExplorerDataPortFromClient(client), new HarnessRegistry());
    const exported = await service.exportSession(source.id, 'json_bundle');
    expect(exported.format).toBe('json_bundle');
    if (exported.format !== 'json_bundle') throw new Error('Expected JSON bundle');
    expect(exported.bundle.events).toHaveLength(5001);
    expect(exported.bundle.events.at(-1)?.seq).toBe(5001);
    expect(exported.bundle.items.map(item => item.itemId)).toEqual(items.map(item => item.itemId));
  });

  it('rejects detach-unsafe native attach when the source driver is absent', async () => {
    const registry = new HarnessRegistry();
    registry.register(claude);
    const createSession = vi.fn();
    const store = {
      getWorkspaceByPath: () => workspace, createSession, getWorkspace: () => workspace,
    } as unknown as HistoryImportRepository;

    const result = await new HistoryImportAdapter(store, registry).commitNativeImport({
      requestId: 'native-fixture', requestHash: 'input-hash', mode: 'attach',
      ref: { sourceInstanceId: 'fixture', sourceId: 'codex:default', nativeSessionId: 'original-codex-id' },
      workspaceId: workspace.id, cwd: workspace.rootPath, items: [{ role: 'user', text: 'Test message' }],
    });
    expect(result).toMatchObject({ ok: false, error: { code: 'not_importable' } });
    expect(createSession).not.toHaveBeenCalled();
  });

  it('anchors each imported block to its canonical message sequence', async () => {
    const registry = new HarnessRegistry();
    registry.register(codex);
    const sessions = new Map<string, Session>();
    let events: CanonicalEvent[] = [];
    const items: TurnBlockRecord[] = [];
    const store = {
      runImmediate: (fn: (tx: unknown) => unknown) => fn({}),
      getWorkspaceByPath: () => workspace, getWorkspace: () => workspace,
      getSession: (id: string) => sessions.get(id) ?? null,
      createSession: (value: Session) => { sessions.set(value.id, value); return value; },
      getHistoryImportReceipt: () => null, recordHistoryImportReceipt: () => {},
      getImportedSessionBySourceId: () => null, upsertHistoryImportMapping: () => {}, insertLegacyNativeImportIgnore: () => {},
      insertEventsBatchInTx: (sessionId: string, data: Omit<CanonicalEvent, 'sessionId' | 'seq'>[]) => {
        events = data.map((entry, i) => ({ ...entry, sessionId, seq: i + 1 }));
        return events.length;
      },
      upsertTurnItem: (item: TurnBlockRecord) => { items.push(item); return item; },
    } as unknown as HistoryImportRepository;
    const result = await new HistoryImportAdapter(store, registry).commitNativeImport({
      requestId: 'import-twice', requestHash: 'input-hash', mode: 'attach',
      ref: { sourceInstanceId: 'fixture', sourceId: 'codex:default', nativeSessionId: 'original-codex-id' },
      workspaceId: workspace.id, cwd: workspace.rootPath,
      items: [
        { role: 'user', text: 'Q first' }, { role: 'assistant', text: 'A first' },
        { role: 'user', text: 'Q second' }, { role: 'assistant', text: 'A second' },
      ],
    });
    expect(result.ok).toBe(true);
    expect(items.map(item => item.seq)).toEqual([1, 2, 4, 5]);
    expect(events.filter(event => event.type === 'turn.completed').map(event => event.seq)).toEqual([3, 6]);
    expect(items.filter(item => item.seq <= 3).map(item => item.textBody)).toEqual(['Q first', 'A first']);
  });
});

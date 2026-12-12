import { EventEmitter } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { CodexSessionHandle } from '../src/harnesses/codex-adapter.js';

function fixture(servers: readonly string[] = []) {
  const sent: Array<{ method: string; id?: number; params?: Record<string, unknown> }> = [];
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const stdin = new Writable({
    write(buffer, _encoding, done) {
      for (const line of buffer.toString('utf8').trim().split('\n')) {
        if (!line) continue;
        const frame = JSON.parse(line);
        sent.push(frame);
        if (frame.id === undefined) continue;
        let result: Record<string, unknown> = {};
        if (frame.method === 'mcpServerStatus/list') {
          result = { data: servers.map(name => ({ name })), nextCursor: null };
        } else if (frame.method === 'thread/start') {
          result = { thread: { id: 'read-only-thread', model: 'fixture-model' } };
        } else if (frame.method === 'collaborationMode/list') {
          result = { data: [{ mode: 'plan', model: 'fixture-model' }] };
        } else if (frame.method === 'turn/start') {
          result = { turn: { id: 'read-only-turn' } };
        }
        queueMicrotask(() => stdout.write(JSON.stringify({ jsonrpc: '2.0', id: frame.id, result }) + '\n'));
      }
      done();
    },
  });
  const child = Object.assign(new EventEmitter(), { stdin, stdout, stderr });
  const handle = new CodexSessionHandle(child as unknown as ConstructorParameters<typeof CodexSessionHandle>[0], {
    cwd: process.cwd(), permissionMode: 'plan', strictReadOnly: true, model: 'fixture-model',
  });
  return { handle, sent };
}

describe('audit: strict Codex read-only RPC policy', () => {
  it('pins deny-escalation sandbox settings both at session creation and turn dispatch', async () => {
    const { handle, sent } = fixture();
    try {
      await handle.initialize();
      await handle.sendTurn({ turnId: 'fixture-turn', text: 'Read the documentation', permissionMode: 'manual' });
      expect(sent.find(frame => frame.method === 'thread/start')?.params).toMatchObject({
        approvalPolicy: 'never', sandbox: 'read-only',
      });
      expect(sent.find(frame => frame.method === 'turn/start')?.params).toMatchObject({
        approvalPolicy: 'never', sandboxPolicy: { type: 'readOnly', networkAccess: false },
      });
    } finally {
      await handle.dispose();
    }
  });

  it('does not start a model session if any MCP server remains enabled', async () => {
    const { handle, sent } = fixture(['local-test-server']);
    try {
      await expect(handle.initialize()).rejects.toThrow(/MCP/);
      expect(sent.some(frame => frame.method === 'thread/start')).toBe(false);
    } finally {
      await handle.dispose();
    }
  });
});

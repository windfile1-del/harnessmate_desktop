import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AcpAdapter } from '../src/harnesses/acp/strict-acp-adapter.js';
import { createTestDaemon } from './support/test-daemon.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const root = process.env.TEMP || os.tmpdir();
  const dir = fs.mkdtempSync(path.join(root, prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('AGY/ACP seamless steering, reliable stop & workspace HTML preview', () => {
  it('keeps the turn alive seamlessly when a steered session/prompt causes the initial prompt to return cancelled', async () => {
    const dir = makeTempDir('hm-acp-steer-');
    const mockScript = path.join(dir, 'mock-acp-steer.mjs');
    fs.writeFileSync(
      mockScript,
      `
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
let firstPromptId = null;
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentInfo: { name: 'antigravity', version: '1.6.0' } } });
  } else if (msg.method === 'session/new') {
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 's_steer_1' } });
  } else if (msg.method === 'session/prompt') {
    if (firstPromptId === null) {
      firstPromptId = msg.id;
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's_steer_1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Working on original plan...' } } } });
    } else {
      // Simulate AGY cancelling the superseded first prompt and continuing on the steered prompt
      send({ jsonrpc: '2.0', id: firstPromptId, result: { stopReason: 'cancelled' } });
      setTimeout(() => {
        send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's_steer_1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: ' Pivoted to steered direction!' } } } });
        send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
      }, 80);
    }
  }
});
`,
      'utf8',
    );

    const adapter = new AcpAdapter({
      id: 'acp-steer-test',
      displayName: 'ACP Steer Test',
      command: process.execPath,
      args: [mockScript],
      flavor: 'strict_acp',
    });

    const handle = await adapter.createSession({ cwd: dir, permissionMode: 'auto' });
    const events: Array<{ type: string; [k: string]: unknown }> = [];
    handle.onEvent((ev) => events.push(ev as { type: string; [k: string]: unknown }));

    try {
      await handle.sendTurn({ turnId: 'turn_steer_1', text: 'Initial task' });
      // Wait for first chunk
      const waitDelta = Date.now() + 3000;
      while (Date.now() < waitDelta && !events.some((e) => e.type === 'message.assistant.delta')) {
        await new Promise((r) => setTimeout(r, 20));
      }
      expect(events.some((e) => e.type === 'message.assistant.delta')).toBe(true);

      // Steer mid-turn
      await handle.steerTurn!({ turnId: 'turn_steer_1', text: 'Change direction now' });

      // Wait for turn.completed
      const waitDone = Date.now() + 3000;
      while (Date.now() < waitDone && !events.some((e) => e.type === 'turn.completed')) {
        await new Promise((r) => setTimeout(r, 20));
      }

      // MUST NOT have emitted turn.cancelled when the first prompt was superseded!
      expect(events.some((e) => e.type === 'turn.cancelled')).toBe(false);
      expect(events.some((e) => e.type === 'turn.completed')).toBe(true);
      const completedMsg = events.find((e) => e.type === 'message.assistant.completed');
      expect(String(completedMsg?.text ?? '')).toContain('Pivoted to steered direction!');
    } finally {
      await handle.dispose();
    }
  });

  it('serves workspace HTML via /api/v1/sessions/:id/preview/* and blocks traversal outside workspace', async () => {
    const dir = makeTempDir('hm-preview-route-');
    const wsDir = path.join(dir, 'workspace');
    const dataDir = path.join(dir, 'data');
    fs.mkdirSync(wsDir, { recursive: true });
    fs.writeFileSync(path.join(wsDir, 'ai-chat.html'), '<!doctype html><h1>Live Atelier</h1>', 'utf8');
    fs.writeFileSync(path.join(dir, 'secret.txt'), 'top-secret', 'utf8');

    const daemon = createTestDaemon({ dataDir, port: 0 });
    const { port } = await daemon.start();
    try {
      const base = `http://127.0.0.1:${port}`;
      const wsRes = await fetch(`${base}/api/v1/workspaces`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Preview WS', rootPath: wsDir }),
      });
      const { workspace } = (await wsRes.json()) as { workspace: { id: string } };
      const harnessesRes = await fetch(`${base}/api/v1/harnesses`);
      const { harnesses } = (await harnessesRes.json()) as { harnesses: Array<{ id: string }> };
      const harnessId = harnesses[0]?.id ?? 'agy';
      const sessRes = await fetch(`${base}/api/v1/sessions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ workspaceId: workspace.id, title: 'Preview Session', harnessId }),
      });
      expect(sessRes.ok).toBe(true);
      const { session } = (await sessRes.json()) as { session: { id: string } };

      const okRes = await fetch(`${base}/api/v1/sessions/${encodeURIComponent(session.id)}/preview/ai-chat.html`);
      expect(okRes.status).toBe(200);
      expect(okRes.headers.get('content-type')).toContain('text/html');
      expect(await okRes.text()).toContain('Live Atelier');

      const traversalRes = await fetch(`${base}/api/v1/sessions/${encodeURIComponent(session.id)}/preview/..%2Fsecret.txt`);
      expect(traversalRes.status).toBe(403);
    } finally {
      await daemon.stop();
    }
  });
});

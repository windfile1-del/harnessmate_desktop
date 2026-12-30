import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { HmAdapter } from '../src/harnesses/hm-adapter.js';
import type { NormalizedAdapterEvent } from '../src/harnesses/types.js';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const worker = path.join(root, 'packages/hm-cli/src/cli.mjs');
const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

describe('HmAdapter dynamic model catalog discovery', () => {
  it('discovers /v1/models, groups by provider prefix, launches sessions with any discovered model, and rejects unknown models', async () => {
    const requestedModels: string[] = [];
    const server = http.createServer((req, res) => {
      if (req.method === 'GET' && req.url === '/v1/models') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          data: [
            { id: 'auto/gemini-4-neon' },
            { id: 'auto/gpt-6-luna' },
            { id: 'xingpan/gemini-4-carbon' },
          ],
        }));
        return;
      }
      if (req.method === 'POST' && req.url === '/v1/chat/completions') {
        let raw = '';
        req.on('data', (chunk) => { raw += chunk; });
        req.on('end', () => {
          const body = JSON.parse(raw) as { model: string };
          requestedModels.push(body.model);
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'OK' } }] })}\n\n`);
          res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`);
          res.write('data: [DONE]\n\n');
          res.end();
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address() as { port: number };
    const baseUrl = `http://127.0.0.1:${addr.port}/v1`;
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));

    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-models-'));
    cleanups.push(() => fs.rmSync(cwd, { recursive: true, force: true }));

    const adapter = new HmAdapter('hm', { worker, baseUrl, model: 'auto/gemini-4-neon' });
    const info = await adapter.probe();
    expect(info.health).toBe('ready');
    expect(info.defaultModelId).toBe('auto/gemini-4-neon');
    expect(info.models.map((m) => m.id)).toEqual([
      'auto/gemini-4-neon',
      'auto/gpt-6-luna',
      'xingpan/gemini-4-carbon',
    ]);
    expect(info.models[1]).toMatchObject({ group: 'auto', displayName: 'gpt-6-luna', isDefault: false });

    // Unknown model must still be rejected.
    await expect(adapter.createSession({ cwd, permissionMode: 'plan', model: 'not-in-catalog' }))
      .rejects.toThrow('当前实例未配置此模型');

    // Selecting another discovered model works end-to-end.
    const session = await adapter.createSession({ cwd, permissionMode: 'plan', model: 'auto/gpt-6-luna' });
    cleanups.push(() => session.dispose());
    const events: NormalizedAdapterEvent[] = [];
    session.onEvent((ev) => events.push(ev));

    await session.sendTurn({ turnId: 't1', text: 'hi' });
    const deadline = Date.now() + 8000;
    while (!events.some((e) => e.type === 'turn.completed') && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 30));
    }
    expect(events.some((e) => e.type === 'turn.completed')).toBe(true);
    expect(requestedModels).toEqual(['auto/gpt-6-luna']);
    expect(events.find((e) => e.type === 'config.confirmed')).toMatchObject({ model: 'auto/gpt-6-luna' });

    // Mid-session model switch explains the checkpoint binding clearly.
    await expect(session.updateConfig?.({ model: 'xingpan/gemini-4-carbon' }))
      .rejects.toThrow('新建会话');
  });
});

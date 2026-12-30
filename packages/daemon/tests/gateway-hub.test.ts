import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { LocalGatewayServer } from '../src/core/gateway/server.js';
import { GatewayStore, sanitizeProvider } from '../src/core/gateway/store.js';

function createTempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'hm-gw-test-'));
}

function startMockUpstream(
  handler: (req: http.IncomingMessage, body: Record<string, unknown>, res: http.ServerResponse) => void,
): Promise<{ server: http.Server; baseUrl: string }> {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        let parsed: Record<string, unknown> = {};
        try {
          const text = Buffer.concat(chunks).toString('utf8');
          if (text) parsed = JSON.parse(text) as Record<string, unknown>;
        } catch {
          // ignore
        }
        handler(req, parsed, res);
      });
    });
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as AddressInfo;
      resolve({ server, baseUrl: `http://127.0.0.1:${addr.port}` });
    });
  });
}

describe('LocalGatewayServer & GatewayStore', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn();
    }
  });

  it('exposes aggregated /v1/models, proxies OpenAI Chat SSE passthrough, and logs usage', async () => {
    const dir = createTempDir();
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));

    const upstream = await startMockUpstream((req, body, res) => {
      expect(req.url).toBe('/v1/chat/completions');
      expect(req.headers.authorization).toBe('Bearer sk-real-upstream-key');
      expect(body.model).toBe('deepseek-chat');
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(
        `data: ${JSON.stringify({
          id: 'chatcmpl-1',
          object: 'chat.completion.chunk',
          model: 'deepseek-chat',
          choices: [{ index: 0, delta: { role: 'assistant', content: 'Hello from gateway!' }, finish_reason: null }],
        })}\n\n`,
      );
      res.write(
        `data: ${JSON.stringify({
          id: 'chatcmpl-1',
          object: 'chat.completion.chunk',
          model: 'deepseek-chat',
          choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
          usage: {
            prompt_tokens: 1200,
            completion_tokens: 300,
            prompt_tokens_details: { cached_tokens: 800 },
          },
        })}\n\n`,
      );
      res.write('data: [DONE]\n\n');
      res.end();
    });
    cleanups.push(() => new Promise<void>((r) => upstream.server.close(() => r())));

    const store = new GatewayStore(dir);
    store.updateServerConfig({ port: 0, requireKey: false });
    const saved = store.upsertProvider({
      id: 'ds',
      name: 'DeepSeek',
      chat: `${upstream.baseUrl}/v1/chat/completions`, // tests auto-normalization!
      apiKey: 'sk-real-upstream-key',
      models: ['deepseek-chat'],
    });
    expect(saved.chat).toBe(`${upstream.baseUrl}/v1`);

    // Secret masking & preservation on update
    const sanitized = sanitizeProvider(saved);
    expect(sanitized.keys[0]?.keyPreview).not.toContain('real-upstream');
    expect(sanitized.keys[0]?.hasKey).toBe(true);
    const updated = store.upsertProvider({ id: 'ds', name: 'DeepSeek Renamed' });
    expect(updated.keys[0]?.key).toBe('sk-real-upstream-key');

    const gateway = new LocalGatewayServer(store);
    await gateway.start();
    cleanups.push(() => gateway.stop());

    const base = gateway.getBoundBaseUrl();
    const modelsRes = await fetch(`${base}/v1/models`);
    expect(modelsRes.status).toBe(200);
    const modelsJson = (await modelsRes.json()) as { data: Array<{ id: string }> };
    expect(modelsJson.data.map((m) => m.id)).toContain('ds/deepseek-chat');

    const chatRes = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer hm-gateway-hm',
      },
      body: JSON.stringify({
        model: 'ds/deepseek-chat',
        stream: true,
        messages: [{ role: 'user', content: 'hi' }],
      }),
    });
    expect(chatRes.status).toBe(200);
    const sseText = await chatRes.text();
    expect(sseText).toContain('Hello from gateway!');
    expect(sseText).toContain('[DONE]');

    const calls = store.readUsageCalls();
    expect(calls).toHaveLength(1);
    expect(calls[0]?.agent).toBe('hm');
    expect(calls[0]?.providerId).toBe('ds');
    expect(calls[0]?.inputTokens).toBe(400);
    expect(calls[0]?.cachedTokens).toBe(800);
    expect(calls[0]?.outputTokens).toBe(300);
    expect(calls[0]?.costUsd).toBeGreaterThan(0);
  });

  it('translates Anthropic /v1/messages (with tool_use) and OpenAI /v1/responses to OpenAI Chat upstream', async () => {
    const dir = createTempDir();
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));

    const upstream = await startMockUpstream((_req, body, res) => {
      const hasTools = Array.isArray(body.tools) && body.tools.length > 0;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'chatcmpl-trans',
          object: 'chat.completion',
          model: String(body.model),
          choices: [
            {
              index: 0,
              message: {
                role: 'assistant',
                content: hasTools ? 'Calling tool now.' : 'Translated answer.',
                ...(hasTools
                  ? {
                      tool_calls: [
                        {
                          id: 'call_abc',
                          type: 'function',
                          function: { name: 'read_file', arguments: '{"path":"README.md"}' },
                        },
                      ],
                    }
                  : {}),
              },
              finish_reason: hasTools ? 'tool_calls' : 'stop',
            },
          ],
          usage: { prompt_tokens: 500, completion_tokens: 80, prompt_tokens_details: { cached_tokens: 100 } },
        }),
      );
    });
    cleanups.push(() => new Promise<void>((r) => upstream.server.close(() => r())));

    const store = new GatewayStore(dir);
    store.updateServerConfig({ port: 0 });
    store.upsertProvider({
      id: 'relay',
      name: 'OpenAI Relay',
      chat: `${upstream.baseUrl}/v1`,
      apiKey: 'sk-relay',
      models: ['gpt-5.4'],
    });

    const gateway = new LocalGatewayServer(store);
    await gateway.start();
    cleanups.push(() => gateway.stop());
    const base = gateway.getBoundBaseUrl();

    // 1. Anthropic Messages -> OpenAI Chat (with tool_use + streaming SSE!)
    const anthRes = await fetch(`${base}/v1/messages`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': 'hm-gateway-claude',
      },
      body: JSON.stringify({
        model: 'relay/gpt-5.4',
        max_tokens: 1024,
        stream: true,
        system: 'You are Claude Code.',
        messages: [{ role: 'user', content: 'Read README.md' }],
        tools: [
          {
            name: 'read_file',
            description: 'Read file contents',
            input_schema: { type: 'object', properties: { path: { type: 'string' } } },
          },
        ],
      }),
    });
    expect(anthRes.status).toBe(200);
    expect(anthRes.headers.get('x-harnessmate-translated')).toBe('anthropic->chat');
    const anthSse = await anthRes.text();
    expect(anthSse).toContain('event: message_start');
    expect(anthSse).toContain('"type":"tool_use"');
    expect(anthSse).toContain('"name":"read_file"');
    expect(anthSse).toContain('"stop_reason":"tool_use"');

    // 2. OpenAI Responses -> OpenAI Chat (Codex streaming SSE!)
    const respRes = await fetch(`${base}/v1/responses`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer hm-gateway-codex',
      },
      body: JSON.stringify({
        model: 'relay/gpt-5.4',
        stream: true,
        instructions: 'You are Codex.',
        input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Say hello' }] }],
      }),
    });
    expect(respRes.status).toBe(200);
    expect(respRes.headers.get('x-harnessmate-translated')).toBe('responses->chat');
    const respSse = await respRes.text();
    expect(respSse).toContain('event: response.created');
    expect(respSse).toContain('Translated answer.');
    expect(respSse).toContain('event: response.completed');
  });

  it('automatically fails over across routing group targets on 429 and sets cooldown', async () => {
    const dir = createTempDir();
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));

    let primaryHits = 0;
    const primaryUp = await startMockUpstream((_req, _body, res) => {
      primaryHits++;
      res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '15' });
      res.end(JSON.stringify({ error: { message: 'Rate limit exceeded' } }));
    });
    cleanups.push(() => new Promise<void>((r) => primaryUp.server.close(() => r())));

    let backupHits = 0;
    const backupUp = await startMockUpstream((_req, body, res) => {
      backupHits++;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'chatcmpl-backup',
          object: 'chat.completion',
          model: String(body.model),
          choices: [{ index: 0, message: { role: 'assistant', content: 'Served by backup!' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 100, completion_tokens: 20 },
        }),
      );
    });
    cleanups.push(() => new Promise<void>((r) => backupUp.server.close(() => r())));

    const store = new GatewayStore(dir);
    store.updateServerConfig({ port: 0 });
    store.upsertProvider({ id: 'p1', name: 'Primary', chat: `${primaryUp.baseUrl}/v1`, apiKey: 'k1', models: ['m1'] });
    store.upsertProvider({ id: 'p2', name: 'Backup', chat: `${backupUp.baseUrl}/v1`, apiKey: 'k2', models: ['m2'] });
    store.upsertGroup({
      id: 'coding',
      name: 'Coding Failover',
      strategy: 'order',
      stickySession: true,
      targets: ['p1/m1', 'p2/m2'],
    });

    const gateway = new LocalGatewayServer(store);
    await gateway.start();
    cleanups.push(() => gateway.stop());

    const res = await fetch(`${gateway.getBoundBaseUrl()}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-session-id': 'sess-1' },
      body: JSON.stringify({ model: 'group/coding', messages: [{ role: 'user', content: 'test' }] }),
    });
    expect(res.status).toBe(200);
    const json = (await res.json()) as { choices: Array<{ message: { content: string } }> };
    expect(json.choices[0]?.message.content).toBe('Served by backup!');
    expect(primaryHits).toBe(1);
    expect(backupHits).toBe(1);

    const stats = gateway.getStats();
    expect(stats.cooldowns.some((c) => c.providerId === 'p1')).toBe(true);
    const calls = store.readUsageCalls();
    expect(calls[0]?.failoverAttempts).toBe(1);
    expect(calls[0]?.providerId).toBe('p2');
  });

  it('imports providers and groups read-only from Magpie providers.json format', () => {
    const dir = createTempDir();
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));

    const magpieFile = path.join(dir, 'magpie-providers.json');
    fs.writeFileSync(
      magpieFile,
      JSON.stringify({
        providers: [
          {
            id: 'heyroute',
            name: 'Heyroute Relay',
            key: 'sk-primary-1234',
            keys: [{ id: 'k2', name: 'Backup Key', key: 'sk-backup-5678' }],
            chat: 'https://heyroute.ai/v1',
            anthropic: 'https://heyroute.ai',
            models: ['claude-opus-5', 'gpt-5.4'],
            priceRate: 0.5,
          },
          {
            id: 'no-endpoints',
            name: 'Should Skip',
            key: 'sk-none',
          },
        ],
        groups: [
          {
            id: 'daily',
            name: 'Daily Coding',
            routing: 'order',
            members: ['heyroute/claude-opus-5', 'heyroute/gpt-5.4'],
          },
        ],
      }),
      'utf8',
    );

    const store = new GatewayStore(dir);
    const result = store.importFromMagpie(magpieFile);
    expect(result.importedProviders).toBe(1);
    expect(result.skippedProviders).toBe(1);
    expect(result.importedGroups).toBe(1);

    const p = store.getProvider('heyroute');
    expect(p?.keys).toHaveLength(2);
    expect(p?.priceRate).toBe(0.5);
    expect(store.getGroup('daily')?.targets).toEqual(['heyroute/claude-opus-5', 'heyroute/gpt-5.4']);
  });
});

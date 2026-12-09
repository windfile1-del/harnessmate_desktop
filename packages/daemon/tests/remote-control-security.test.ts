import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { createDaemon, type DaemonInstance } from '../src/server/app.js';
import type { RemoteMobileService } from '../src/plugins/remote-mobile/index.js';

const bundledPluginsDir = fileURLToPath(new URL('../../../plugins/bundled/', import.meta.url));
const host = { host: '127.0.0.1' };
const source = '192.0.2.17';
let dir: string;
let daemon: DaemonInstance;
let port: number;
const sockets: WebSocket[] = [];

beforeEach(async () => {
  const root = process.env.HARNESSMATE_TEST_TMP ?? os.tmpdir();
  fs.mkdirSync(root, { recursive: true });
  dir = fs.mkdtempSync(path.join(root, 'hm-wp12-'));
  daemon = createDaemon({ dataDir: dir, port: 0, bundledPluginsDir });
  ({ port } = await daemon.start());
});

afterEach(async () => {
  vi.useRealTimers();
  for (const socket of sockets.splice(0)) socket.terminate();
  await daemon.stop();
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

async function createPairing(): Promise<{ code: string; qrUri: string }> {
  const result = await daemon.app.inject({ method: 'POST', url: '/api/v1/pair/create', headers: host });
  expect(result.statusCode).toBe(200);
  return result.json().activePairing;
}

function exchange(code: string) {
  return daemon.app.inject({
    method: 'POST', url: '/api/v1/pair/exchange', remoteAddress: '127.0.0.1', headers: host,
    payload: { pairingCode: code, deviceName: 'Fixture Device', platform: 'android' },
  });
}

it('applies a sliding failure window and a five-minute per-source cooldown across new pairing rounds', async () => {
  vi.useFakeTimers({ toFake: ['performance'] });
  const service = daemon.pluginManager.host.get<RemoteMobileService>('remote.internal')!;
  // Unit exercise of rate-limit state with synthetic peers; non-loopback plain HTTP is now rejected at the transport boundary.
  const exchange = (code: string, remoteAddress = source, forwardedFor?: string) => {
    const headers = { host: 'desk.example.test', ...(forwardedFor ? { 'x-forwarded-for': forwardedFor } : {}) };
    const result = service.exchangeFromRequest(remoteAddress, headers, {
      pairingCode: code, deviceName: 'Fixture Device', platform: 'android',
    });
    return { statusCode: result.status, headers: result.headers };
  };
  const first = await createPairing();
  const invalidCode = '000000';
  expect((await exchange(invalidCode)).statusCode).toBe(401);
  expect((await exchange(invalidCode)).statusCode).toBe(401);
  vi.advanceTimersByTime(4 * 60_000);
  expect((await exchange(invalidCode)).statusCode).toBe(401);
  expect((await exchange(invalidCode)).statusCode).toBe(401);
  vi.advanceTimersByTime(60_001);
  // The two oldest failures have aged out even though later failures are still in-window.
  expect((await exchange(invalidCode)).statusCode).toBe(401);
  expect((await exchange(invalidCode)).statusCode).toBe(401);
  const blocked = await exchange(invalidCode, '::ffff:192.0.2.17', '192.0.2.88');
  expect(blocked.statusCode).toBe(429);
  expect(blocked.headers['retry-after']).toBe('300');

  expect((await exchange(first.code, '192.0.2.22')).statusCode).toBe(401);
  const second = await createPairing();
  expect((await exchange(second.code, source, '192.0.2.88')).statusCode).toBe(429);
  expect((await exchange(second.code, '192.0.2.22')).statusCode).toBe(201);

  const third = await createPairing();
  vi.advanceTimersByTime(5 * 60_000);
  expect((await exchange(third.code)).statusCode).toBe(201);
  expect((await exchange(third.code)).statusCode).toBe(401);
});

it('grants CORS and local controls only through the expected desktop frontend', async () => {
  const deskOrigin = 'http://127.0.0.1:' + port;
  const corsHeaders = {
    host: '127.0.0.1:' + port,
    'access-control-request-method': 'POST',
    'access-control-request-headers': 'content-type',
  };
  const allowed = await daemon.app.inject({
    method: 'OPTIONS', url: '/api/v1/pair/create', headers: { ...corsHeaders, origin: deskOrigin },
  });
  expect(allowed.statusCode).toBe(204);
  expect(allowed.headers['access-control-allow-origin']).toBe(deskOrigin);
  const unrelated = 'https://other-frontend.example.invalid';
  const denied = await daemon.app.inject({
    method: 'OPTIONS', url: '/api/v1/pair/create', headers: { ...corsHeaders, origin: unrelated },
  });
  expect(denied.headers['access-control-allow-origin']).toBeUndefined();
  const validRequest = await daemon.app.inject({
    method: 'POST', url: '/api/v1/pair/create', headers: { host: '127.0.0.1:' + port, origin: deskOrigin },
  });
  expect(validRequest.statusCode).toBe(200);
  for (const headers of [
    { ...host, origin: unrelated },
    { ...host, origin: 'null' },
    { ...host, 'sec-fetch-site': 'same-site' },
    { host: 'other-frontend.example.invalid' },
  ]) {
    const deniedRequest = await daemon.app.inject({ method: 'POST', url: '/api/v1/pair/create', headers });
    expect(deniedRequest.statusCode).toBe(403);
  }
  for (const headers of [
    { ...host, authorization: 'Basic fixture' },
    { ...host, authorization: 'Bearer' },
  ]) {
    const deniedRequest = await daemon.app.inject({ method: 'GET', url: '/api/v1/remote/status', headers });
    expect(deniedRequest.statusCode).toBe(401);
  }
  const remoteLocalToken = await daemon.app.inject({
    method: 'GET', url: '/api/v1/remote/status', remoteAddress: source,
    headers: { ...host, authorization: 'Bearer ' + daemon.config.localToken },
  });
  expect(remoteLocalToken.statusCode).toBe(403);
  expect(remoteLocalToken.json()).toHaveProperty('code', 'SECURE_TRANSPORT_REQUIRED');
});

it('hides the pairing code and its QR URI from device requests on both status routes', async () => {
  const first = await createPairing();
  const response = await exchange(first.code);
  expect(response.statusCode).toBe(201);
  const headers = { ...host, authorization: 'Bearer ' + response.json().token };
  const active = await createPairing();

  for (const url of ['/api/v1/remote/status', '/api/v1/plugin-instances/core.remote-mobile/routes/status']) {
    const desktop = await daemon.app.inject({ url, headers: host });
    expect(desktop.statusCode).toBe(200);
    expect(desktop.headers['cache-control']).toBe('no-store');
    expect(desktop.json().activePairing).toMatchObject(active);
    const device = await daemon.app.inject({ url, remoteAddress: '127.0.0.1', headers });
    expect(device.statusCode).toBe(200);
    expect(device.json().activePairing).toBeNull();
  }
});

it('previews a pairing invitation through the local MCP page without returning credentials', async () => {
  const invite = 'i'.repeat(22);
  const secret = 's'.repeat(43);
  const url = '/api/v1/plugin-instances/core.mcp-hub/routes/pair/preview';
  const response = await daemon.app.inject({
    method: 'POST', url, headers: host,
    payload: { uri: 'harnessmate-mcp://pair?v=1&hosts=192.168.0.9&port=8843&tls=0&fp=&invite=' + invite + '&secret=' + secret },
  });
  expect(response.statusCode).toBe(200);
  expect(response.headers['cache-control']).toBe('no-store');
  expect(response.json()).toEqual({ endpoints: ['http://192.168.0.9:8843/mcp'] });
  expect(response.body).not.toContain(secret);
  expect(response.body).not.toContain(invite);
});

it('accepts Bearer headers and first-frame authentication before WebSocket controls', async () => {
  const wsUrl = 'ws://127.0.0.1:' + port + '/api/v1/ws';
  const dial = (url: string, headers?: Record<string, string>) => {
    const socket = new WebSocket(url, { headers });
    sockets.push(socket);
    return socket;
  };

  const first = await createPairing();
  const response = await exchange(first.code);
  expect(response.statusCode).toBe(201);
  const token: string = response.json().token;
  const authHeader = { authorization: 'Bearer ' + token };
  const readFrame = async (socket: WebSocket) => JSON.parse(String((await once(socket, 'message'))[0]));
  expect((await readFrame(dial(wsUrl, authHeader))).op).toBe('hello');
  await expect(once(dial(wsUrl + '?token=' + encodeURIComponent(token)), 'open')).rejects.toThrow(/401/);
  await expect(once(dial(wsUrl, { origin: 'https://other-frontend.example.invalid' }), 'open')).rejects.toThrow(/403/);

  const pending = dial(wsUrl);
  await once(pending, 'open');
  const received: unknown[] = [];
  pending.on('message', (data) => received.push(data));
  pending.send(JSON.stringify({ op: 'ping', ts: 17 }));
  expect((await once(pending, 'close'))[0]).toBe(1008);
  expect(received).toEqual([]);

  const invalid = dial(wsUrl);
  await once(invalid, 'open');
  invalid.send(JSON.stringify({ op: 'authenticate', token: 'fixture_rejected_token' }));
  expect((await once(invalid, 'close'))[0]).toBe(1008);

  const browser = dial(wsUrl, { origin: 'http://127.0.0.1:' + port });
  await once(browser, 'open');
  browser.send(JSON.stringify({ op: 'authenticate' }));
  expect((await readFrame(browser)).op).toBe('hello');
  browser.send(JSON.stringify({ op: 'ping', ts: 18 }));
  expect(await readFrame(browser)).toMatchObject({ op: 'pong', ts: 18 });

  const client = dial(wsUrl);
  await once(client, 'open');
  client.send(JSON.stringify({ op: 'authenticate', token }));
  expect((await readFrame(client)).op).toBe('hello');
});

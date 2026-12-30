import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { CodexAppServerAdapter } from '../src/harnesses/codex-adapter.js';
import {
  createCodexAccountRoute,
  validateCodexBrowserAuthUrl,
  type CodexAccountAdapter,
} from '../src/plugins/harness-codex-default/account-routes.js';
import { createDaemon } from '../src/server/app.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const base =
    process.env.HARNESSMATE_TEST_TMP ??
    (fs.existsSync('D:\\HarnessMate\\tmp') ? 'D:\\HarnessMate\\tmp' : os.tmpdir());
  fs.mkdirSync(base, { recursive: true });
  const dir = fs.mkdtempSync(path.join(base, prefix));
  tempDirs.push(dir);
  return dir;
}

const VALID_BROWSER_AUTH_URL =
  'https://auth.openai.com/oauth/authorize?response_type=code&client_id=app_EMoamEEZ73f0CkXaXp7hrann&redirect_uri=http%3A%2F%2F127.0.0.1%3A1455%2Fauth%2Fcallback&code_challenge=TNOaeP_pPvIeuU6908ew1LWde9cRT6-9PYtkqeHRQl4&code_challenge_method=S256&state=uzKYYFa2N6ytmkX3BFNpHQ6LqbXsryuSPBamlzdcF0w&scope=openid+profile+email+offline_access';

function writeMockBrowserOAuthCodexCli(filePath: string): void {
  fs.writeFileSync(
    filePath,
    `
    const fs = require('node:fs');
    const path = require('node:path');
    const home = process.env.CODEX_HOME || '';
    const stateFile = path.join(home, 'mock-account.json');
    const controlFile = path.join(home, 'mock-control.txt');
    const send = (obj) => console.log(JSON.stringify({ jsonrpc: '2.0', ...obj }));
    const readControl = () => fs.existsSync(controlFile) ? fs.readFileSync(controlFile, 'utf8').trim() : '';
    let activeLoginId = null;
    let pollTimer = null;

    function complete(success) {
      if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
      const loginId = activeLoginId;
      activeLoginId = null;
      if (success) {
        const label = path.basename(home);
        fs.mkdirSync(home, { recursive: true });
        fs.writeFileSync(stateFile, JSON.stringify({
          type: 'chatgpt',
          email: label + '@example.test',
          planType: label.startsWith('codex-') ? 'pro' : 'plus',
          accessToken: 'secret-oauth-token-must-never-leak',
          sawHostApiKey: Boolean(process.env.OPENAI_API_KEY),
        }));
      }
      if (loginId) {
        send({ method: 'account/login/completed', params: { loginId, success, error: success ? null : 'synthetic-login-error' } });
      }
    }

    require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
      let msg;
      try { msg = JSON.parse(line); } catch { return; }
      const { id, method, params } = msg;
      if (id == null) return;
      if (method === 'initialize') return send({ id, result: {} });
      if (method === 'account/read') {
        const saved = fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, 'utf8')) : null;
        return send({ id, result: { requiresOpenaiAuth: true, account: saved } });
      }
      if (method === 'account/login/start') {
        const ctrl = readControl();
        if (ctrl === 'unsupported') {
          return send({ id, error: { code: -32602, message: 'unsupported login type synthetic-secret-detail' } });
        }
        if (ctrl === 'port-conflict') {
          return send({ id, error: { code: -32000, message: 'Failed to bind local callback server 127.0.0.1:1455: Address already in use (secret-token)' } });
        }
        const label = path.basename(home);
        const loginId = 'login-' + params.type + '-' + label;
        activeLoginId = loginId;
        if (params.type === 'chatgpt') {
          const authUrl = ctrl === 'spoofed-url'
            ? 'https://auth.openai.com.evil.test/oauth/authorize?response_type=code&client_id=app_1&redirect_uri=http%3A%2F%2F127.0.0.1%3A1455%2Fauth%2Fcallback&code_challenge=TNOaeP_pPvIeuU6908ew1LWde9cRT6-9PYtkqeHRQl4&code_challenge_method=S256&state=uzKYYFa2N6ytmkX3BFNpHQ6LqbXsryuSPBamlzdcF0w'
            : ctrl === 'control-char-url'
              ? '${VALID_BROWSER_AUTH_URL}\\r\\ninjected'
              : ctrl === 'fallback-port'
                ? '${VALID_BROWSER_AUTH_URL.replace('1455', '1457')}'
                : '${VALID_BROWSER_AUTH_URL}';
          send({ id, result: { type: 'chatgpt', loginId, authUrl } });
        } else if (params.type === 'chatgptDeviceCode') {
          send({
            id,
            result: {
              type: 'chatgptDeviceCode',
              loginId,
              userCode: 'DEV-9876',
              verificationUrl: 'https://auth.openai.com/codex/device',
            },
          });
        } else {
          return send({ id, error: { code: -32602, message: 'Unknown login type' } });
        }
        if (ctrl === 'auto-fail') {
          setTimeout(() => complete(false), 30);
        } else {
          pollTimer = setInterval(() => {
            const nowCtrl = readControl();
            if (nowCtrl === 'authorize') complete(true);
            else if (nowCtrl === 'fail') complete(false);
          }, 25);
          pollTimer.unref();
        }
        return;
      }
      if (method === 'account/login/cancel') {
        if (params?.loginId !== activeLoginId) {
          return send({ id, result: { status: 'notFound' } });
        }
        complete(false);
        return send({ id, result: { status: 'canceled' } });
      }
      if (method === 'account/logout') {
        if (fs.existsSync(stateFile)) fs.unlinkSync(stateFile);
        return send({ id, result: {} });
      }
      send({ id, result: {} });
    });
    `,
    'utf8',
  );
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      // ignore transient Windows cleanup handle locks
    }
  }
});

describe('Codex browser OAuth URL validation', () => {
  it('accepts official auth.openai.com OAuth URLs with PKCE S256 and loopback callback ports', () => {
    expect(validateCodexBrowserAuthUrl(VALID_BROWSER_AUTH_URL)).toBe(VALID_BROWSER_AUTH_URL);
    const fallbackPortUrl = VALID_BROWSER_AUTH_URL.replace('1455', '1457');
    expect(validateCodexBrowserAuthUrl(fallbackPortUrl)).toBe(fallbackPortUrl);
    const localhostUrl = VALID_BROWSER_AUTH_URL.replace('127.0.0.1', 'localhost');
    expect(validateCodexBrowserAuthUrl(localhostUrl)).toBe(localhostUrl);
  });

  it('rejects untrusted origins, control/unsafe characters, invalid redirect URIs, and missing PKCE/state', () => {
    const badUrls: unknown[] = [
      '',
      null,
      undefined,
      'javascript:alert(1)',
      'file:///C:/Windows/System32/calc.exe',
      VALID_BROWSER_AUTH_URL.replace('https://', 'http://'),
      VALID_BROWSER_AUTH_URL.replace('auth.openai.com', 'auth.openai.com.evil.test'),
      VALID_BROWSER_AUTH_URL.replace('auth.openai.com', 'user:pass@auth.openai.com'),
      VALID_BROWSER_AUTH_URL.replace('auth.openai.com', 'auth.openai.com:8443'),
      VALID_BROWSER_AUTH_URL.replace('/oauth/authorize', '/login'),
      `${VALID_BROWSER_AUTH_URL}#fragment`,
      `${VALID_BROWSER_AUTH_URL} `,
      ` ${VALID_BROWSER_AUTH_URL}`,
      `${VALID_BROWSER_AUTH_URL}\r\nX-Injected: 1`,
      `${VALID_BROWSER_AUTH_URL}\0`,
      `${VALID_BROWSER_AUTH_URL}&x="quoted"`,
      `${VALID_BROWSER_AUTH_URL}&x=<script>`,
      VALID_BROWSER_AUTH_URL.replace('code_challenge_method=S256', 'code_challenge_method=plain'),
      VALID_BROWSER_AUTH_URL.replace('response_type=code', 'response_type=token'),
      VALID_BROWSER_AUTH_URL.replace(/&state=[^&]+/, ''),
      VALID_BROWSER_AUTH_URL.replace(/&code_challenge=[^&]+/, ''),
      VALID_BROWSER_AUTH_URL.replace(/&client_id=[^&]+/, ''),
      VALID_BROWSER_AUTH_URL.replace(
        encodeURIComponent('http://127.0.0.1:1455/auth/callback'),
        encodeURIComponent('https://evil.example/auth/callback'),
      ),
      VALID_BROWSER_AUTH_URL.replace(
        encodeURIComponent('http://127.0.0.1:1455/auth/callback'),
        encodeURIComponent('http://127.0.0.1:80/auth/callback'),
      ),
      VALID_BROWSER_AUTH_URL.replace(
        encodeURIComponent('http://127.0.0.1:1455/auth/callback'),
        encodeURIComponent('http://127.0.0.1:1455/other'),
      ),
      VALID_BROWSER_AUTH_URL.replace(
        encodeURIComponent('http://127.0.0.1:1455/auth/callback'),
        encodeURIComponent('http://0.0.0.0:1455/auth/callback'),
      ),
    ];

    for (const candidate of badUrls) {
      expect(() => validateCodexBrowserAuthUrl(candidate), `Expected rejection for: ${String(candidate)}`).toThrow();
    }
  });
});

describe('Codex browser OAuth multi-account daemon flows', () => {
  it('supports browser OAuth login for default and isolated accounts, enforces mutual exclusion with device-code fallback, and isolates credentials', async () => {
    const root = makeTempDir('hm-codex-oauth-');
    const cli = path.join(root, 'mock-codex-oauth.cjs');
    const defaultHome = path.join(root, 'default-home');
    const externalHome = path.join(root, 'external-home');
    fs.mkdirSync(defaultHome, { recursive: true });
    fs.mkdirSync(externalHome, { recursive: true });
    writeMockBrowserOAuthCodexCli(cli);

    const managedId = `codex-${randomUUID()}`;
    const externalId = 'codex-ext-work02';
    const prevApiKey = process.env.OPENAI_API_KEY;
    process.env.OPENAI_API_KEY = 'sk-host-key-must-not-leak';

    const daemon = createDaemon({ dataDir: root, port: 0, hostOverride: '127.0.0.1' });
    const setControl = (dir: string, value: string) => {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'mock-control.txt'), value, 'utf8');
    };

    try {
      await daemon.start();
      const settingsUrl = '/api/v1/plugins/harness-codex/settings';
      const put = await daemon.app.inject({
        method: 'PUT',
        url: settingsUrl,
        payload: {
          config: {
            binaryPath: process.execPath,
            homeDir: defaultHome,
            extraArgs: [cli],
            instances: [
              { driverId: 'codex', instanceId: managedId, displayName: '工作隔离号', enabled: true, managedHome: true },
              {
                driverId: 'codex',
                instanceId: externalId,
                displayName: '外部工作号',
                enabled: true,
                managedHome: false,
                homeDir: externalHome,
              },
            ],
          },
        },
      });
      expect(put.statusCode, put.body).toBe(200);

      const harnesses = (await daemon.app.inject('/api/v1/harnesses')).json().harnesses as Array<{
        id: string;
        providerRunId?: string;
      }>;
      const runId = harnesses.find((h) => h.id === 'codex')!.providerRunId!;
      const accountUrl = '/api/v1/plugin-instances/harness-codex/routes/account';
      const post = (payload: Record<string, unknown>) =>
        daemon.app.inject({ method: 'POST', url: accountUrl, payload: { runId, ...payload } });

      const managedHome = path.join(root, 'codex-profiles', managedId);

      // 1. Invalid method rejected with 400
      const invalidMethod = await post({ action: 'start', harnessId: 'codex', method: 'apiKey' });
      expect(invalidMethod.statusCode).toBe(400);

      // 2. Start browser OAuth on default instance
      const startDefault = await post({ action: 'start', harnessId: 'codex', method: 'browser' });
      expect(startDefault.statusCode, startDefault.body).toBe(200);
      expect(startDefault.headers['cache-control']).toBe('no-store');
      expect(startDefault.json().value).toMatchObject({
        flowId: expect.any(String),
        method: 'browser',
        status: 'pending',
        authUrl: VALID_BROWSER_AUTH_URL,
        expiresAt: expect.any(Number),
      });
      const defaultFlowId = startDefault.json().value.flowId as string;

      // 3. Concurrent browser OAuth on managed instance is rejected (409) with clear device-code guidance
      const conflictBrowser = await post({ action: 'start', harnessId: managedId, method: 'browser' });
      expect(conflictBrowser.statusCode, conflictBrowser.body).toBe(409);
      expect(conflictBrowser.json().error.message).toContain('设备码登录');
      expect(conflictBrowser.json().error.message).toContain('本地回调端口互斥');

      // 4. Device code login on managed instance STILL succeeds concurrently as fallback
      const fallbackDevice = await post({ action: 'start', harnessId: managedId, method: 'deviceCode' });
      expect(fallbackDevice.statusCode, fallbackDevice.body).toBe(200);
      expect(fallbackDevice.json().value).toMatchObject({
        status: 'pending',
        userCode: 'DEV-9876',
        verificationUrl: 'https://auth.openai.com/codex/device',
      });
      const deviceFlowId = fallbackDevice.json().value.flowId as string;
      const cancelDevice = await post({ action: 'cancel', harnessId: managedId, flowId: deviceFlowId });
      expect(cancelDevice.statusCode, cancelDevice.body).toBe(200);
      expect(cancelDevice.json().value).toEqual({ flowId: deviceFlowId, status: 'canceled' });

      // 5. Complete browser OAuth on default instance -> status updates & credentials stay isolated
      setControl(defaultHome, 'authorize');
      await expect
        .poll(
          async () => (await post({ action: 'status', harnessId: 'codex', flowId: defaultFlowId })).json().value?.status,
          { timeout: 5000 },
        )
        .toBe('succeeded');

      const readDefault = await post({ action: 'read', harnessId: 'codex' });
      expect(readDefault.statusCode).toBe(200);
      expect(readDefault.json().value).toEqual({ kind: 'chatgpt', email: 'default-home@example.test', planType: 'plus' });
      expect(readDefault.body).not.toContain('secret-oauth-token-must-never-leak');
      expect((await post({ action: 'read', harnessId: managedId })).json().value).toEqual({ kind: 'signedOut' });
      expect((await post({ action: 'read', harnessId: externalId })).json().value).toEqual({ kind: 'signedOut' });

      // 6. Once default browser login finishes, global browser lock is released -> managed instance can run browser OAuth
      setControl(managedHome, 'fallback-port');
      const startManaged = await post({ action: 'start', harnessId: managedId, method: 'browser' });
      expect(startManaged.statusCode, startManaged.body).toBe(200);
      expect(startManaged.json().value.authUrl).toContain('1457');
      const managedFlowId = startManaged.json().value.flowId as string;

      // Cancel managed browser login cleanly and verify lock is freed for external instance
      const cancelManaged = await post({ action: 'cancel', harnessId: managedId, flowId: managedFlowId });
      expect(cancelManaged.statusCode, cancelManaged.body).toBe(200);
      expect(cancelManaged.json().value).toEqual({ flowId: managedFlowId, status: 'canceled' });

      // 7. Complete browser login on external instance and verify zero secret/env leakage
      setControl(externalHome, '');
      const startExternal = await post({ action: 'start', harnessId: externalId, method: 'browser' });
      expect(startExternal.statusCode, startExternal.body).toBe(200);
      const extFlowId = startExternal.json().value.flowId as string;
      setControl(externalHome, 'authorize');
      await expect
        .poll(
          async () => (await post({ action: 'status', harnessId: externalId, flowId: extFlowId })).json().value?.status,
          { timeout: 5000 },
        )
        .toBe('succeeded');
      const readExt = await post({ action: 'read', harnessId: externalId });
      expect(readExt.json().value).toEqual({ kind: 'chatgpt', email: 'external-home@example.test', planType: 'plus' });
      expect(JSON.parse(fs.readFileSync(path.join(externalHome, 'mock-account.json'), 'utf8')).sawHostApiKey).toBe(false);

      // 8. Logout default leaves external intact
      expect((await post({ action: 'logout', harnessId: 'codex' })).json().value).toEqual({ kind: 'signedOut' });
      expect((await post({ action: 'read', harnessId: externalId })).json().value.email).toBe('external-home@example.test');

      // 9. Error handling: spoofed URL (502), control chars (502), port conflict (409), unsupported (501), auto-fail (failed)
      setControl(managedHome, 'spoofed-url');
      const spoofed = await post({ action: 'start', harnessId: managedId, method: 'browser' });
      expect(spoofed.statusCode).toBe(502);
      expect(spoofed.body).not.toContain('evil.test');

      setControl(managedHome, 'control-char-url');
      const controlChars = await post({ action: 'start', harnessId: managedId, method: 'browser' });
      expect(controlChars.statusCode).toBe(502);

      setControl(managedHome, 'port-conflict');
      const portConflict = await post({ action: 'start', harnessId: managedId, method: 'browser' });
      expect(portConflict.statusCode).toBe(409);
      expect(portConflict.json().error.message).toContain('设备码登录');
      expect(portConflict.body).not.toContain('secret-token');

      setControl(managedHome, 'unsupported');
      const unsupported = await post({ action: 'start', harnessId: managedId, method: 'browser' });
      expect(unsupported.statusCode).toBe(501);
      expect(unsupported.json().error.message).toContain('设备码登录');
      expect(unsupported.body).not.toContain('synthetic-secret-detail');

      setControl(managedHome, 'auto-fail');
      const failedStart = await post({ action: 'start', harnessId: managedId, method: 'browser' });
      expect(failedStart.statusCode).toBe(200);
      const failedFlowId = failedStart.json().value.flowId as string;
      await expect
        .poll(
          async () => (await post({ action: 'status', harnessId: managedId, flowId: failedFlowId })).json().value?.status,
          { timeout: 5000 },
        )
        .toBe('failed');
    } finally {
      if (prevApiKey === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = prevApiKey;
      await daemon.stop();
    }
  }, 60_000);

  it('expires browser OAuth flow on timeout and releases both per-home and global locks', async () => {
    const root = makeTempDir('hm-codex-oauth-ttl-');
    const cli = path.join(root, 'mock-codex-oauth.cjs');
    const home = path.join(root, 'home');
    fs.mkdirSync(home, { recursive: true });
    writeMockBrowserOAuthCodexCli(cli);

    const adapter = new CodexAppServerAdapter(process.execPath, [cli], { instanceId: 'codex-ttl', codexHome: home });
    const lifetime = new AbortController();
    const route = createCodexAccountRoute(
      new Map<string, CodexAccountAdapter>([['codex-ttl', adapter]]),
      root,
      'run-ttl',
      lifetime.signal,
      { loginTtlMs: 120 },
    );

    const call = (body: Record<string, unknown>) =>
      route({
        method: 'POST',
        path: '/account',
        query: {},
        headers: {},
        body: { runId: 'run-ttl', harnessId: 'codex-ttl', ...body },
        principal: { kind: 'local' },
      });

    try {
      const started = await call({ action: 'start', method: 'browser' });
      expect(started.status ?? 200).toBe(200);
      const flowId = (started.body as { value: { flowId: string } }).value.flowId;

      await expect
        .poll(
          async () => ((await call({ action: 'status', flowId })).body as { value?: { status?: string } }).value?.status,
          { timeout: 4000 },
        )
        .toBe('expired');

      // Locks must be released after expiration so a new browser login starts cleanly
      const restarted = await call({ action: 'start', method: 'browser' });
      expect(restarted.status ?? 200).toBe(200);
      const nextFlowId = (restarted.body as { value: { flowId: string } }).value.flowId;
      const canceled = await call({ action: 'cancel', flowId: nextFlowId });
      expect((canceled.body as { value?: { status?: string } }).value?.status).toBe('canceled');
    } finally {
      lifetime.abort();
    }
  }, 30_000);
});

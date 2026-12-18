import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { inspectRemoteTlsConfig, loadRemoteTlsConfig } from '../src/server/remote-tls.js';
import { generateSelfSignedServerCert, writeManagedRemoteTls } from '../src/server/self-signed-tls.js';
import { createDaemon } from '../src/server/app.js';
import { fileURLToPath } from 'node:url';
import { RemoteMobileService } from '../src/plugins/remote-mobile/index.js';
import type { RemoteDeviceRepository } from '../src/plugins/remote-mobile/persistence.js';

const tmpBase = process.env.HARNESSMATE_TEST_TMP ?? 'D:/HarnessMate/tmp/remote-tls-diag-tests';
const createdDirs: string[] = [];

afterEach(() => {
  for (const dir of createdDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('remote TLS diagnostics and certificate fingerprint surfacing', () => {
  it('reports exact missing env var names without leaking values', () => {
    const empty = inspectRemoteTlsConfig({});
    expect(empty.config).toBeUndefined();
    expect(empty.diagnostic?.reason).toBe('missing_env');
    expect(empty.diagnostic?.missingVars).toEqual([
      'HARNESSMATE_LAN_HTTPS_URL',
      'HARNESSMATE_LAN_HTTPS_CERT',
      'HARNESSMATE_LAN_HTTPS_KEY',
    ]);

    const partial = inspectRemoteTlsConfig({
      HARNESSMATE_LAN_HTTPS_URL: 'https://desk.example.test:8443',
      HARNESSMATE_LAN_HTTPS_CERT: 'D:/secret-path/cert.pem',
    });
    expect(partial.diagnostic?.reason).toBe('missing_env');
    expect(partial.diagnostic?.missingVars).toEqual(['HARNESSMATE_LAN_HTTPS_KEY']);
    expect(partial.diagnostic?.hint).not.toContain('secret-path');
  });

  it('rejects invalid origins and unreadable or malformed PEM files without leaking paths', () => {
    const badUrl = inspectRemoteTlsConfig({
      HARNESSMATE_LAN_HTTPS_URL: 'http://desk.example.test:8443',
      HARNESSMATE_LAN_HTTPS_CERT: 'D:/private/cert.pem',
      HARNESSMATE_LAN_HTTPS_KEY: 'D:/private/key.pem',
    });
    expect(badUrl.config).toBeUndefined();
    expect(badUrl.diagnostic?.reason).toBe('invalid_url');
    expect(loadRemoteTlsConfig({ HARNESSMATE_LAN_HTTPS_URL: 'http://desk.example.test:8443' })).toBeUndefined();

    fs.mkdirSync(tmpBase, { recursive: true });
    const dir = fs.mkdtempSync(path.join(tmpBase, 'tls-'));
    createdDirs.push(dir);
    const missingFile = inspectRemoteTlsConfig({
      HARNESSMATE_LAN_HTTPS_URL: 'https://desk.example.test:8443',
      HARNESSMATE_LAN_HTTPS_CERT: path.join(dir, 'nope-cert.pem'),
      HARNESSMATE_LAN_HTTPS_KEY: path.join(dir, 'nope-key.pem'),
    });
    expect(missingFile.diagnostic?.reason).toBe('file_unreadable');
    expect(missingFile.diagnostic?.hint).not.toContain('nope-cert.pem');

    const badCert = path.join(dir, 'bad.crt');
    const badKey = path.join(dir, 'bad.key');
    fs.writeFileSync(badCert, 'not-a-pem-cert');
    fs.writeFileSync(badKey, 'not-a-pem-key');
    const malformed = inspectRemoteTlsConfig({
      HARNESSMATE_LAN_HTTPS_URL: 'https://desk.example.test:8443',
      HARNESSMATE_LAN_HTTPS_CERT: badCert,
      HARNESSMATE_LAN_HTTPS_KEY: badKey,
    });
    expect(malformed.diagnostic?.reason).toBe('invalid_tls_pair');
    expect(malformed.diagnostic?.hint).not.toContain('not-a-pem');
  });

  it('includes TLS fingerprint and expiry on RemoteMobileService status while keeping qrUri empty', () => {
    const fakeRepo = { listDevices: () => [] } as unknown as RemoteDeviceRepository;
    const svc = new RemoteMobileService(
      fakeRepo,
      {
        config: {
          desktopId: 'desk-1',
          desktopName: 'Workstation',
          port: 4789,
          lanEnabled: true,
          localToken: 'local-secret-never-leaked',
        },
        paths: { configPath: 'D:/unused/config.json' } as never,
        getBoundPort: () => 4789,
        getRemoteUrl: () => 'https://desk.example.ts.net:8443',
        remoteTlsConfigured: true,
        remoteTlsFingerprint256: 'AA:BB:CC:DD',
        remoteTlsValidTo: '2027-01-01T00:00:00.000Z',
        stopRemoteAccess: async () => {},
      },
      () => {},
    );
    svc.generatePairingCode();
    const status = svc.buildStatus(true);
    expect(status.remoteUrl).toBe('https://desk.example.ts.net:8443');
    expect(status.tlsFingerprint256).toBe('AA:BB:CC:DD');
    expect(status.tlsValidTo).toBe('2027-01-01T00:00:00.000Z');
    expect(status.activePairing?.qrUri).toBe('');
    expect(JSON.stringify(status)).not.toContain('local-secret-never-leaked');
  });

  it('generates valid self-signed X.509 v3 certs for IPv4 and DNS SANs that pass inspectRemoteTlsConfig', () => {
    fs.mkdirSync(tmpBase, { recursive: true });
    const dir = fs.mkdtempSync(path.join(tmpBase, 'self-signed-'));
    createdDirs.push(dir);

    const ipRecord = writeManagedRemoteTls(dir, '192.168.48.212', 18443, { commonName: 'Test Desk' });
    const ipInspect = inspectRemoteTlsConfig({
      HARNESSMATE_LAN_HTTPS_URL: ipRecord.url,
      HARNESSMATE_LAN_HTTPS_CERT: ipRecord.certPath,
      HARNESSMATE_LAN_HTTPS_KEY: ipRecord.keyPath,
      HARNESSMATE_LAN_HTTPS_BIND: ipRecord.bindHost,
    });
    expect(ipInspect.diagnostic).toBeUndefined();
    expect(ipInspect.config?.origin).toBe('https://192.168.48.212:18443');
    expect(ipInspect.config?.fingerprint256).toBe(ipRecord.fingerprint256);

    const dnsCert = generateSelfSignedServerCert('my-pc.tailnet.ts.net');
    expect(dnsCert.fingerprint256).toMatch(/^([0-9A-F]{2}:){31}[0-9A-F]{2}$/);
    expect(() => generateSelfSignedServerCert('127.0.0.1')).toThrow();
  });

  it('provisions managed LAN HTTPS live via POST /api/v1/remote/tls/setup and persists across restart', async () => {
    fs.mkdirSync(tmpBase, { recursive: true });
    const dir = fs.mkdtempSync(path.join(tmpBase, 'live-tls-'));
    createdDirs.push(dir);
    const bundledPluginsDir = fileURLToPath(new URL('../../../plugins/bundled/', import.meta.url));
    const tlsPort = 18440 + Math.floor(Math.random() * 500);

    const daemon1 = createDaemon({ dataDir: dir, port: 0, bundledPluginsDir });
    await daemon1.start();
    try {
      const setupRes = await daemon1.app.inject({
        method: 'POST',
        url: '/api/v1/remote/tls/setup',
        headers: { host: '127.0.0.1' },
        payload: { host: '192.168.48.212', port: tlsPort, issuePairing: true },
      });
      expect(setupRes.statusCode).toBe(200);
      const status = setupRes.json();
      expect(status.remoteTlsConfigured).toBe(true);
      expect(status.lanEnabled).toBe(true);
      expect(status.remoteUrl).toBe(`https://192.168.48.212:${tlsPort}`);
      expect(status.tlsFingerprint256).toMatch(/^([0-9A-F]{2}:){31}[0-9A-F]{2}$/);
      expect(status.activePairing?.code).toMatch(/^\d{6}$/);
      expect(status.activePairing?.qrUri).toContain('harnessmate://pair?v=2');
      expect(status.activePairing?.qrUri).toContain(encodeURIComponent(`https://192.168.48.212:${tlsPort}`));
    } finally {
      await daemon1.stop();
    }

    // Verify managed TLS automatically reloads on next startup
    const daemon2 = createDaemon({ dataDir: dir, port: 0, bundledPluginsDir });
    await daemon2.start();
    try {
      const statusRes = await daemon2.app.inject({
        method: 'GET',
        url: '/api/v1/remote/status',
        headers: { host: '127.0.0.1' },
      });
      expect(statusRes.statusCode).toBe(200);
      const status2 = statusRes.json();
      expect(status2.remoteTlsConfigured).toBe(true);
      expect(status2.remoteUrl).toBe(`https://192.168.48.212:${tlsPort}`);
    } finally {
      await daemon2.stop();
    }
  });
});

import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { inspectRemoteTlsConfig, loadRemoteTlsConfig } from '../src/server/remote-tls.js';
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
});

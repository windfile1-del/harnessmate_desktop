import { describe, expect, it } from 'vitest';
import { formatTlsExpiry, REMOTE_TLS_SETUP_SNIPPET } from '../src/plugins/remote-mobile/pairing-status';

describe('remote TLS pairing helpers', () => {
  it('formats valid ISO certificate expiration timestamps and rejects invalid inputs', () => {
    expect(formatTlsExpiry(undefined)).toBeNull();
    expect(formatTlsExpiry('not-a-date')).toBeNull();
    const formatted = formatTlsExpiry('2027-06-15T00:00:00.000Z');
    expect(formatted).toContain('2027');
  });

  it('provides an HTTPS-only setup template with all required env vars and zero plaintext HTTP', () => {
    expect(REMOTE_TLS_SETUP_SNIPPET).toContain('HARNESSMATE_LAN_HTTPS_URL');
    expect(REMOTE_TLS_SETUP_SNIPPET).toContain('HARNESSMATE_LAN_HTTPS_CERT');
    expect(REMOTE_TLS_SETUP_SNIPPET).toContain('HARNESSMATE_LAN_HTTPS_KEY');
    expect(REMOTE_TLS_SETUP_SNIPPET).toContain('https://');
    expect(REMOTE_TLS_SETUP_SNIPPET).not.toMatch(/http:\/\//i);
  });
});

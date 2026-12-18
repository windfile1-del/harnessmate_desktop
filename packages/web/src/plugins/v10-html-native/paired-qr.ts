// V10 has an independent renderer boundary. Keep paired-qr.test.ts green in both.
// The server alone mints tickets. Never turn an arbitrary plugin URI (or a
// legacy HTTP pairing link) into a QR code on the trusted desktop surface.
export function confirmedPairingQr(
  invitation: { code: string; qrUri?: string; expiresAt: number } | null | undefined,
  url: string | undefined, fingerprint: string | undefined,
): string | null {
  const pin = fingerprint?.replace(/:/g, '').toLowerCase();
  if (!invitation || !url || !pin || !/^[a-f0-9]{64}$/.test(pin) ||
      !/^\d{6}$/.test(invitation.code) || !Number.isFinite(invitation.expiresAt) ||
      invitation.expiresAt <= Date.now()) return null;
  try {
    const u = new URL(url);
    if (u.protocol !== 'https:' || u.username || u.password || u.pathname !== '/' || u.search || u.hash) return null;
    const expected = 'harnessmate://pair?' + new URLSearchParams({
      v: '2', c: invitation.code, u: u.origin, f: pin, h: 'HM',
    });
    return expected.length <= 213 && invitation.qrUri === expected ? expected : null;
  } catch { return null; }
}

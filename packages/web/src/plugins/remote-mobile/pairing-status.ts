import type { RemoteAccessStatusDto } from '@harnessmate/plugin-api';

const PAIRING_REFRESH_MS = 2_000;

export function withoutExpiredPairing(status: RemoteAccessStatusDto, now = Date.now()): RemoteAccessStatusDto {
  return status.activePairing && status.activePairing.expiresAt <= now
    ? { ...status, activePairing: null }
    : status;
}

/** Refresh while a code can be consumed, then invalidate it even if the daemon goes offline. */
export function watchActivePairing(expiresAt: number, refresh: () => void, expire: () => void): () => void {
  const poll = setInterval(() => {
    if (Date.now() < expiresAt) refresh();
  }, PAIRING_REFRESH_MS);
  const stopAtExpiry = setTimeout(() => {
    clearInterval(poll);
    expire();
  }, Math.max(0, expiresAt - Date.now()));

  return () => {
    clearInterval(poll);
    clearTimeout(stopAtExpiry);
  };
}

export function getRemoteHttpsUrl(input: string | undefined): string | null {
  if (!input) return null;
  try {
    return new URL(input).protocol === 'https:' ? input : null;
  } catch {
    return null;
  }
}

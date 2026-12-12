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

export function formatTlsExpiry(validTo: string | undefined): string | null {
  if (!validTo) return null;
  const ts = Date.parse(validTo);
  if (!Number.isFinite(ts)) return null;
  return new Date(ts).toLocaleDateString('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit' });
}

export const REMOTE_TLS_SETUP_SNIPPET = [
  '# 方式 1：使用 Tailscale 颁发的受信任证书（推荐）',
  'tailscale cert <your-machine>.ts.net',
  '$env:HARNESSMATE_LAN_HTTPS_URL = "https://<your-machine>.ts.net:8443"',
  '$env:HARNESSMATE_LAN_HTTPS_CERT = "D:\\certs\\<your-machine>.ts.net.crt"',
  '$env:HARNESSMATE_LAN_HTTPS_KEY = "D:\\certs\\<your-machine>.ts.net.key"',
  '# 启动后在「手机联动」打开局域网远程访问并重启桌面端',
].join('\n');

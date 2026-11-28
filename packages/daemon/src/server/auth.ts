import crypto from 'node:crypto';
import type { AuthPrincipalV1, AuthProviderV1, Disposer } from '@harnessmate/plugin-api';

export type AuthPrincipal = AuthPrincipalV1;

export interface AuthRevocationEvent {
  principalId?: string;
  ownerInstanceId?: string;
  reason: string;
}

interface RegisteredAuthProvider {
  ownerInstanceId: string;
  runId: string;
  provider: AuthProviderV1;
}

/**
 * Minimal kernel authentication & principal registry.
 *
 * - Owns ONLY local loopback + localToken authentication and revocable plugin auth providers.
 * - Pairing codes, paired_devices persistence, QR URIs, and remote device management
 *   are owned by peer remote plugins (e.g. `core.remote-mobile`, `hm.plugin.remote-lite`).
 * - Security invariant: when an explicit Bearer token is presented (even from loopback),
 *   invalid/revoked tokens are NEVER masked by loopback auto-local authorization.
 */
export class KernelAuthRegistry {
  private readonly providers: RegisteredAuthProvider[] = [];
  private readonly revokeListeners = new Set<(event: AuthRevocationEvent) => void>();

  constructor(private readonly localToken: string) {}

  registerProvider(ownerInstanceId: string, runId: string, provider: AuthProviderV1): Disposer {
    const entry: RegisteredAuthProvider = { ownerInstanceId, runId, provider };
    this.providers.push(entry);
    let disposed = false;
    return () => {
      if (disposed) return;
      disposed = true;
      const idx = this.providers.indexOf(entry);
      if (idx >= 0) this.providers.splice(idx, 1);
      this.emitRevocation({ ownerInstanceId, reason: 'Auth provider disabled or unloaded' });
    };
  }

  revokePrincipal(principalId: string, reason = 'Principal revoked'): void {
    this.emitRevocation({ principalId, reason });
  }

  revokeOwner(ownerInstanceId: string, reason = 'Auth provider disabled'): void {
    this.emitRevocation({ ownerInstanceId, reason });
  }

  onRevoke(listener: (event: AuthRevocationEvent) => void): Disposer {
    this.revokeListeners.add(listener);
    return () => {
      this.revokeListeners.delete(listener);
    };
  }

  listProviderOwners(): string[] {
    return [...new Set(this.providers.map((p) => p.ownerInstanceId))];
  }

  listProviders(): Array<{ ownerInstanceId: string; runId: string }> {
    return this.providers.map((p) => ({ ownerInstanceId: p.ownerInstanceId, runId: p.runId }));
  }

  private emitRevocation(event: AuthRevocationEvent): void {
    for (const listener of [...this.revokeListeners]) {
      try {
        listener(event);
      } catch {
        // Isolate revocation listener errors
      }
    }
  }

  async authenticate(
    remoteAddress: string | undefined,
    bearerToken: string | undefined,
  ): Promise<AuthPrincipalV1 | null> {
    const isLoopback = isLoopbackAddress(remoteAddress);

    if (bearerToken && bearerToken.trim().length > 0) {
      const token = bearerToken.trim();
      if (timingSafeEquals(token, this.localToken)) {
        return { kind: 'local', principalId: 'local' };
      }
      for (const entry of [...this.providers]) {
        try {
          const result = await entry.provider.authenticate(token, { remoteAddress });
          if (result) {
            const devId =
              typeof result.principalId === 'string' && result.principalId
                ? result.principalId
                : typeof (result.device as { id?: unknown } | undefined)?.id === 'string'
                  ? String((result.device as { id: string }).id)
                  : undefined;
            return {
              ...result,
              kind: result.kind === 'local' ? 'device' : result.kind,
              principalId: devId,
              ownerInstanceId: entry.ownerInstanceId,
            };
          }
        } catch {
          // Ignore individual provider errors and continue checking other providers
        }
      }
      // Explicit bearer token was rejected by localToken and all active auth providers.
      // NEVER silently fall through to loopback auto-local auth.
      return null;
    }

    // Loopback requests from local Desktop UI / Electron without an explicit Bearer header
    if (isLoopback) {
      return { kind: 'local', principalId: 'local' };
    }

    return null;
  }
}

export function hashToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

export function isLocalBrowserRequest(headers: {
  host?: string;
  origin?: string;
  'sec-fetch-site'?: string | string[];
}): boolean {
  if (!headers.host) return false;
  try {
    const host = new URL(`http://${headers.host}`);
    if (!['127.0.0.1', 'localhost', '[::1]'].includes(host.hostname)) return false;
    if (!headers.origin) return headers['sec-fetch-site'] !== 'cross-site';
    if (headers.origin === host.origin) return true;
    const devOrigin = process.env.HARNESSMATE_DEV_URL;
    return headers.origin === (devOrigin ? new URL(devOrigin).origin : 'http://127.0.0.1:5173')
      || (!devOrigin && headers.origin === 'http://localhost:5173');
  } catch {
    return false;
  }
}

export function isLoopbackAddress(addr: string | undefined): boolean {
  if (!addr) return false;
  return (
    addr === '127.0.0.1' ||
    addr === '::1' ||
    addr === '::ffff:127.0.0.1' ||
    addr === 'localhost'
  );
}

export function timingSafeEquals(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

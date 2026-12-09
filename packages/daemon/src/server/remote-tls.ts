import { X509Certificate } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { createSecureContext } from 'node:tls';
import { isLoopbackAddress } from './auth.js';

interface RemoteTlsEndpoint {
  origin: string;
  host: string;
  port: number;
}

export function parseRemoteTlsEndpoint(advertisedUrl: string, bindHost = '0.0.0.0'): RemoteTlsEndpoint {
  const url = new URL(advertisedUrl);
  const hostname = url.hostname.replace(/^\[(.+)\]$/, '$1');
  if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/'
    || url.search || url.hash || !hostname || hostname === 'localhost' || hostname.endsWith('.localhost')
    || isLoopbackAddress(hostname) || hostname === '0.0.0.0' || hostname === '::'
    || !isIP(bindHost) || url.port === '0') {
    throw new Error('Expected an HTTPS origin for remote devices and a numeric bind address');
  }
  return { origin: url.origin, host: bindHost, port: Number(url.port || 443) };
}

export interface RemoteTlsConfig extends RemoteTlsEndpoint {
  cert: Buffer;
  key: Buffer;
}

/** A missing, mismatched or invalid certificate must not enable a plaintext listener. */
export function loadRemoteTlsConfig(env = process.env): RemoteTlsConfig | undefined {
  const advertisedUrl = env.HARNESSMATE_LAN_HTTPS_URL;
  const certPath = env.HARNESSMATE_LAN_HTTPS_CERT;
  const keyPath = env.HARNESSMATE_LAN_HTTPS_KEY;
  if (!advertisedUrl || !certPath || !keyPath) return undefined;
  try {
    const endpoint = parseRemoteTlsEndpoint(advertisedUrl, env.HARNESSMATE_LAN_HTTPS_BIND);
    const cert = readFileSync(certPath);
    const key = readFileSync(keyPath);
    const leaf = new X509Certificate(cert);
    const hostname = new URL(endpoint.origin).hostname.replace(/^\[(.+)\]$/, '$1');
    const matched = isIP(hostname) ? leaf.checkIP(hostname) : leaf.checkHost(hostname);
    const now = Date.now();
    if (!matched || Date.parse(leaf.validFrom) > now || Date.parse(leaf.validTo) <= now) return undefined;
    createSecureContext({ cert, key, minVersion: 'TLSv1.2' });
    return { ...endpoint, cert, key };
  } catch {
    // Invalid configuration disables remote access without printing private key or certificate contents.
    return undefined;
  }
}

import crypto, { X509Certificate } from 'node:crypto';
import fs from 'node:fs';
import { isIP } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { isLoopbackAddress } from './auth.js';

// ── Minimal RFC 5280 ASN.1 DER Helpers ──────────────────────────────────────

function encodeLength(len: number): Buffer {
  if (len < 0x80) return Buffer.from([len]);
  const bytes: number[] = [];
  let remaining = len;
  while (remaining > 0) {
    bytes.unshift(remaining & 0xff);
    remaining >>>= 8;
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function derTag(tag: number, content: Buffer): Buffer {
  return Buffer.concat([Buffer.from([tag]), encodeLength(content.length), content]);
}

function derSequence(...items: Buffer[]): Buffer {
  return derTag(0x30, Buffer.concat(items));
}

function derSet(...items: Buffer[]): Buffer {
  return derTag(0x31, Buffer.concat(items));
}

function derExplicit(tagNumber: number, content: Buffer): Buffer {
  return derTag(0xa0 | tagNumber, content);
}

function derInteger(buf: Buffer): Buffer {
  let start = 0;
  while (start < buf.length - 1 && buf[start] === 0) start += 1;
  let trimmed = buf.subarray(start);
  if (trimmed[0]! & 0x80) {
    trimmed = Buffer.concat([Buffer.from([0x00]), trimmed]);
  }
  return derTag(0x02, trimmed);
}

function derBitString(content: Buffer, unusedBits = 0): Buffer {
  return derTag(0x03, Buffer.concat([Buffer.from([unusedBits]), content]));
}

function derOctetString(content: Buffer): Buffer {
  return derTag(0x04, content);
}

function derUtf8String(value: string): Buffer {
  return derTag(0x0c, Buffer.from(value, 'utf8'));
}

function derBoolean(value: boolean): Buffer {
  return derTag(0x01, Buffer.from([value ? 0xff : 0x00]));
}

function derOid(oid: string): Buffer {
  const parts = oid.split('.').map((n) => Number.parseInt(n, 10));
  if (parts.length < 2 || parts.some((n) => !Number.isInteger(n) || n < 0)) {
    throw new Error(`Invalid OID: ${oid}`);
  }
  const out: number[] = [parts[0]! * 40 + parts[1]!];
  for (let i = 2; i < parts.length; i += 1) {
    let val = parts[i]!;
    if (val === 0) {
      out.push(0);
      continue;
    }
    const encoded: number[] = [];
    while (val > 0) {
      encoded.unshift(val & 0x7f);
      val >>>= 7;
    }
    for (let j = 0; j < encoded.length - 1; j += 1) {
      encoded[j] = encoded[j]! | 0x80;
    }
    out.push(...encoded);
  }
  return derTag(0x06, Buffer.from(out));
}

function derUtcTime(date: Date): Buffer {
  const pad = (n: number) => String(n).padStart(2, '0');
  const yy = pad(date.getUTCFullYear() % 100);
  const mm = pad(date.getUTCMonth() + 1);
  const dd = pad(date.getUTCDate());
  const hh = pad(date.getUTCHours());
  const mi = pad(date.getUTCMinutes());
  const ss = pad(date.getUTCSeconds());
  return derTag(0x17, Buffer.from(`${yy}${mm}${dd}${hh}${mi}${ss}Z`, 'ascii'));
}

function encodeIpv4Bytes(ip: string): Buffer {
  const parts = ip.split('.').map((p) => Number.parseInt(p, 10));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    throw new Error(`Invalid IPv4 address: ${ip}`);
  }
  return Buffer.from(parts);
}

function encodeIpv6Bytes(ip: string): Buffer {
  const clean = ip.replace(/^\[(.+)\]$/, '$1');
  const [leftRaw, rightRaw] = clean.split('::');
  const parseGroup = (part: string) => (part ? part.split(':').map((h) => Number.parseInt(h, 16)) : []);
  const left = parseGroup(leftRaw ?? '');
  const right = rightRaw !== undefined ? parseGroup(rightRaw) : [];
  const missing = rightRaw !== undefined ? 8 - (left.length + right.length) : 0;
  if (missing < 0 || (rightRaw === undefined && left.length !== 8)) {
    throw new Error(`Invalid IPv6 address: ${ip}`);
  }
  const groups = [...left, ...Array<number>(missing).fill(0), ...right];
  const out = Buffer.alloc(16);
  for (let i = 0; i < 8; i += 1) {
    out.writeUInt16BE(groups[i]!, i * 2);
  }
  return out;
}

function derExtension(oid: string, critical: boolean, value: Buffer): Buffer {
  const fields = critical
    ? [derOid(oid), derBoolean(true), derOctetString(value)]
    : [derOid(oid), derOctetString(value)];
  return derSequence(...fields);
}

function derToPem(der: Buffer, label: string): string {
  const b64 = der.toString('base64');
  const lines = b64.match(/.{1,64}/g) ?? [];
  return `-----BEGIN ${label}-----\n${lines.join('\n')}\n-----END ${label}-----\n`;
}

export interface SelfSignedCertResult {
  certPem: string;
  keyPem: string;
  fingerprint256: string;
  validTo: string;
}

/**
 * Generates an ECDSA P-256 self-signed X.509 v3 server certificate using only
 * Node's built-in `node:crypto` module (zero external OpenSSL/mkcert/Tailscale dependency).
 * Sets SAN (iPAddress or dNSName), KeyUsage (digitalSignature), and ExtKeyUsage (serverAuth).
 */
export function generateSelfSignedServerCert(
  host: string,
  opts?: { commonName?: string; validityDays?: number },
): SelfSignedCertResult {
  const cleanHost = host.trim().replace(/^\[(.+)\]$/, '$1');
  if (!cleanHost || cleanHost === 'localhost' || cleanHost.endsWith('.localhost') || isLoopbackAddress(cleanHost) || cleanHost === '0.0.0.0' || cleanHost === '::') {
    throw new Error('需要有效的非本机回环局域网 IP 或域名');
  }

  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', {
    namedCurve: 'prime256v1',
  });
  const spkiDer = publicKey.export({ type: 'spki', format: 'der' }) as Buffer;
  const keyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }) as string;

  const now = Date.now();
  const validityDays = Math.max(1, Math.min(825, Math.round(opts?.validityDays ?? 365)));
  const notBefore = new Date(now - 5 * 60_000);
  const notAfter = new Date(now + validityDays * 24 * 60 * 60_000);

  // Positive 16-byte random serial number
  const serialBytes = crypto.randomBytes(16);
  serialBytes[0] = (serialBytes[0]! & 0x7f) | 0x01;

  // ecdsa-with-SHA256 = 1.2.840.10045.4.3.2
  const sigAlg = derSequence(derOid('1.2.840.10045.4.3.2'));

  // Subject & Issuer: CN=<commonName>
  const cn = (opts?.commonName?.trim() || 'HarnessMate Desktop').slice(0, 64);
  const name = derSequence(
    derSet(derSequence(derOid('2.5.4.3'), derUtf8String(cn))),
  );

  // SubjectAltName (2.5.29.17)
  const ipFamily = isIP(cleanHost);
  const sanEntry =
    ipFamily === 4
      ? derTag(0x87, encodeIpv4Bytes(cleanHost))
      : ipFamily === 6
        ? derTag(0x87, encodeIpv6Bytes(cleanHost))
        : derTag(0x82, Buffer.from(cleanHost, 'ascii'));

  const extensions = derExplicit(
    3,
    derSequence(
      // basicConstraints (2.5.29.19): CA=false
      derExtension('2.5.29.19', true, derSequence()),
      // keyUsage (2.5.29.15): digitalSignature (bit 0 = 0x80)
      derExtension('2.5.29.15', true, derBitString(Buffer.from([0x80]), 7)),
      // extKeyUsage (2.5.29.37): id-kp-serverAuth (1.3.6.1.5.5.7.3.1)
      derExtension('2.5.29.37', false, derSequence(derOid('1.3.6.1.5.5.7.3.1'))),
      // subjectAltName (2.5.29.17)
      derExtension('2.5.29.17', false, derSequence(sanEntry)),
    ),
  );

  const tbsCertificate = derSequence(
    derExplicit(0, derInteger(Buffer.from([0x02]))), // v3
    derInteger(serialBytes),
    sigAlg,
    name, // issuer
    derSequence(derUtcTime(notBefore), derUtcTime(notAfter)),
    name, // subject
    spkiDer,
    extensions,
  );

  const signer = crypto.createSign('SHA256');
  signer.update(tbsCertificate);
  signer.end();
  const signatureDer = signer.sign(privateKey);

  const certDer = derSequence(tbsCertificate, sigAlg, derBitString(signatureDer, 0));
  const certPem = derToPem(certDer, 'CERTIFICATE');

  // Self-check with Node's OpenSSL X509Certificate parser before returning
  const parsed = new X509Certificate(certPem);
  const matched = ipFamily ? parsed.checkIP(cleanHost) : parsed.checkHost(cleanHost);
  if (!matched) {
    throw new Error('生成的自签名 TLS 证书未匹配目标地址');
  }

  return {
    certPem,
    keyPem,
    fingerprint256: parsed.fingerprint256,
    validTo: new Date(Date.parse(parsed.validTo)).toISOString(),
  };
}

// ── Local LAN / Tailscale Interface Detection ───────────────────────────────

function isTailscaleCgnatIpv4(ip: string): boolean {
  const parts = ip.split('.').map((n) => Number.parseInt(n, 10));
  return parts.length === 4 && parts[0] === 100 && parts[1]! >= 64 && parts[1]! <= 127;
}

function isVirtualOrProxyIpv4(ip: string, ifaceName: string): number {
  // Lower score = higher priority
  if (/^198\.18\./.test(ip) || /^198\.19\./.test(ip)) return 100; // Clash / Mihomo fake-ip TUN
  if (/vmware|vmnet|virtualbox|vbox|vethernet|wsl|hyper-v|docker|蓝牙|bluetooth|loopback|mihomo|clash|sing-box|tun/i.test(ifaceName)) {
    return 50;
  }
  if (/wlan|wi-?fi|wireless|无线|ethernet|以太网|en0|eth0/i.test(ifaceName)) {
    return 0;
  }
  return 10;
}

export function detectLocalLanAddresses(): { lanAddresses: string[]; tailscaleAddresses: string[] } {
  const interfaces = os.networkInterfaces();
  const lanScored: Array<{ ip: string; score: number }> = [];
  const tailscale: string[] = [];
  const seen = new Set<string>();

  for (const [name, entries] of Object.entries(interfaces)) {
    if (!entries) continue;
    for (const entry of entries) {
      if (entry.internal || entry.family !== 'IPv4') continue;
      const ip = entry.address;
      if (!ip || ip.startsWith('127.') || ip.startsWith('169.254.') || seen.has(ip)) continue;
      seen.add(ip);
      if (isTailscaleCgnatIpv4(ip)) {
        tailscale.push(ip);
      } else {
        const score = isVirtualOrProxyIpv4(ip, name);
        if (score < 100) {
          lanScored.push({ ip, score });
        }
      }
    }
  }

  lanScored.sort((a, b) => a.score - b.score || a.ip.localeCompare(b.ip));
  return {
    lanAddresses: lanScored.map((item) => item.ip),
    tailscaleAddresses: tailscale,
  };
}

// ── Persisted Managed TLS Files (<dataDir>/remote-tls/) ─────────────────────

export interface ManagedRemoteTlsRecord {
  url: string;
  bindHost: string;
  certPath: string;
  keyPath: string;
  updatedAt: number;
}

export function getManagedRemoteTlsDir(dataDir: string): string {
  return path.join(dataDir, 'remote-tls');
}

export function readManagedRemoteTlsRecord(dataDir: string): ManagedRemoteTlsRecord | null {
  const dir = getManagedRemoteTlsDir(dataDir);
  const metaPath = path.join(dir, 'tls.json');
  if (!fs.existsSync(metaPath)) return null;
  try {
    const raw = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as Partial<ManagedRemoteTlsRecord>;
    if (typeof raw.url !== 'string' || !raw.url.trim()) return null;
    return {
      url: raw.url.trim(),
      bindHost: typeof raw.bindHost === 'string' && raw.bindHost.trim() ? raw.bindHost.trim() : '0.0.0.0',
      certPath: path.join(dir, 'server.crt'),
      keyPath: path.join(dir, 'server.key'),
      updatedAt: typeof raw.updatedAt === 'number' ? raw.updatedAt : 0,
    };
  } catch {
    return null;
  }
}

export function writeManagedRemoteTls(
  dataDir: string,
  host: string,
  port: number,
  opts?: { commonName?: string },
): ManagedRemoteTlsRecord & { fingerprint256: string; validTo: string } {
  const cleanHost = host.trim().replace(/^\[(.+)\]$/, '$1');
  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
    throw new Error('远程 HTTPS 端口须在 1024 到 65535 之间');
  }
  const urlHost = isIP(cleanHost) === 6 ? `[${cleanHost}]` : cleanHost;
  const origin = new URL(`https://${urlHost}:${port}`).origin;
  const generated = generateSelfSignedServerCert(cleanHost, { commonName: opts?.commonName });

  const dir = getManagedRemoteTlsDir(dataDir);
  fs.mkdirSync(dir, { recursive: true });
  const certPath = path.join(dir, 'server.crt');
  const keyPath = path.join(dir, 'server.key');
  const metaPath = path.join(dir, 'tls.json');

  fs.writeFileSync(certPath, generated.certPem, 'utf8');
  fs.writeFileSync(keyPath, generated.keyPem, { encoding: 'utf8', mode: 0o600 });
  const record: ManagedRemoteTlsRecord = {
    url: origin,
    bindHost: '0.0.0.0',
    certPath,
    keyPath,
    updatedAt: Date.now(),
  };
  fs.writeFileSync(metaPath, JSON.stringify({ url: record.url, bindHost: record.bindHost, updatedAt: record.updatedAt }, null, 2), 'utf8');
  return {
    ...record,
    fingerprint256: generated.fingerprint256,
    validTo: generated.validTo,
  };
}

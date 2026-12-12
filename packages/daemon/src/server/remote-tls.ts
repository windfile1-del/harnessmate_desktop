import { X509Certificate } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { createSecureContext } from 'node:tls';
import type { RemoteTlsDiagnosticDto } from '@harnessmate/plugin-api';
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
  fingerprint256: string;
  validTo: string;
}

export interface RemoteTlsInspectionResult {
  config?: RemoteTlsConfig;
  diagnostic?: RemoteTlsDiagnosticDto;
}

const REQUIRED_TLS_ENV_VARS = [
  'HARNESSMATE_LAN_HTTPS_URL',
  'HARNESSMATE_LAN_HTTPS_CERT',
  'HARNESSMATE_LAN_HTTPS_KEY',
] as const;

/**
 * Inspects HTTPS remote TLS settings without ever leaking file paths, private keys,
 * or raw certificate contents in diagnostics.
 */
export function inspectRemoteTlsConfig(env: NodeJS.ProcessEnv = process.env): RemoteTlsInspectionResult {
  const missingVars = REQUIRED_TLS_ENV_VARS.filter((name) => !env[name]?.trim());
  if (missingVars.length > 0) {
    return {
      diagnostic: {
        reason: 'missing_env',
        missingVars: [...missingVars],
        hint: `尚未配置远程 HTTPS 环境变量（缺少 ${missingVars.join('、')}）。`,
      },
    };
  }

  let endpoint: RemoteTlsEndpoint;
  try {
    endpoint = parseRemoteTlsEndpoint(
      env.HARNESSMATE_LAN_HTTPS_URL!.trim(),
      env.HARNESSMATE_LAN_HTTPS_BIND?.trim() || undefined,
    );
  } catch {
    return {
      diagnostic: {
        reason: 'invalid_url',
        hint: 'HARNESSMATE_LAN_HTTPS_URL 须为非本机回环的 https:// 来源（不含路径/参数），且绑定地址须为有效 IP。',
      },
    };
  }

  let cert: Buffer;
  let key: Buffer;
  try {
    cert = readFileSync(env.HARNESSMATE_LAN_HTTPS_CERT!.trim());
    key = readFileSync(env.HARNESSMATE_LAN_HTTPS_KEY!.trim());
  } catch {
    return {
      diagnostic: {
        reason: 'file_unreadable',
        hint: '无法读取证书或私钥 PEM 文件，请确认路径存在且当前用户有读取权限。',
      },
    };
  }

  let leaf: X509Certificate;
  try {
    leaf = new X509Certificate(cert);
  } catch {
    return {
      diagnostic: {
        reason: 'invalid_tls_pair',
        hint: '服务端证书不是有效的 X.509 PEM 格式。',
      },
    };
  }

  const hostname = new URL(endpoint.origin).hostname.replace(/^\[(.+)\]$/, '$1');
  const matched = isIP(hostname) ? leaf.checkIP(hostname) : leaf.checkHost(hostname);
  if (!matched) {
    return {
      diagnostic: {
        reason: 'cert_mismatch',
        hint: 'TLS 证书的主题或 SAN 未包含 HARNESSMATE_LAN_HTTPS_URL 中的主机名或 IP。',
      },
    };
  }

  const now = Date.now();
  const validFromMs = Date.parse(leaf.validFrom);
  const validToMs = Date.parse(leaf.validTo);
  if (!Number.isFinite(validFromMs) || !Number.isFinite(validToMs) || validFromMs > now || validToMs <= now) {
    return {
      diagnostic: {
        reason: 'cert_expired',
        hint: 'TLS 证书尚未生效或已过期，请续签后重启桌面端。',
      },
    };
  }

  try {
    createSecureContext({ cert, key, minVersion: 'TLSv1.2' });
  } catch {
    return {
      diagnostic: {
        reason: 'invalid_tls_pair',
        hint: 'TLS 证书与私钥不匹配或私钥格式无效，请检查 PEM 文件。',
      },
    };
  }

  return {
    config: {
      ...endpoint,
      cert,
      key,
      fingerprint256: leaf.fingerprint256,
      validTo: new Date(validToMs).toISOString(),
    },
  };
}

/** A missing, mismatched or invalid certificate must not enable a plaintext listener. */
export function loadRemoteTlsConfig(env = process.env): RemoteTlsConfig | undefined {
  return inspectRemoteTlsConfig(env).config;
}

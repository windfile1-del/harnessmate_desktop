import crypto from 'node:crypto';
import { isIP } from 'node:net';
import {
  REMOTE_ACCESS_CONTRACT,
  REMOTE_ACCESS_CONTRACT_VERSION,
  PluginApiError,
  type PluginRouteRequest,
  type RemoteAccessServiceV1,
  type RemoteAccessStatusDto,
  type RemoteDeviceDto,
  type RemoteDevicePlatform,
  type RemoteTlsDiagnosticDto,
  type ServiceMethodResult,
} from '@harnessmate/plugin-api';
import {
  PROTOCOL_VERSION,
  PairExchangeRequestSchema,
  UpdateRemoteConfigRequestSchema,
  type PairedDevice,
} from '@harnessmate/protocol';
import {
  saveConfig,
  type DaemonPersistedConfig,
  type DaemonRuntimePaths,
} from '../../config.js';
import type { HostPluginContext } from '../../plugin-host/runtime/lifecycle.js';
import { getRequestPrincipal, hashToken, isLocalBrowserRequest, isLoopbackAddress, timingSafeEquals } from '../../server/auth.js';
import { RemoteDeviceRepository } from './persistence.js';

export const REMOTE_MOBILE_PLUGIN_ID = 'core.remote-mobile';

const PAIRING_FAILURE_WINDOW_MS = 5 * 60_000;
const MAX_PAIRING_FAILURES = 5;
const MAX_TRACKED_PAIRING_SOURCES = 4096;

function pairingSource(address: string | undefined): string | undefined {
  if (!address) return undefined;
  const family = isIP(address);
  if (family === 4) return address;
  if (family !== 6 || address.includes('%')) return undefined;
  const canonical = new URL(`http://[${address}]`).hostname;
  const mapped = /^\[::ffff:([0-9a-f]+):([0-9a-f]+)\]$/.exec(canonical);
  if (!mapped) return canonical;
  const high = Number.parseInt(mapped[1]!, 16);
  const low = Number.parseInt(mapped[2]!, 16);
  return [high >> 8, high & 255, low >> 8, low & 255].join('.');
}

export interface ActivePairingCode {
  code: string;
  expiresAt: number;
}

export interface RemoteTlsRuntimeState {
  configured: boolean;
  fingerprint256?: string;
  validTo?: string;
  diagnostic?: RemoteTlsDiagnosticDto;
}

export interface RemoteMobileRuntimeContext {
  config: DaemonPersistedConfig;
  paths: DaemonRuntimePaths;
  getBoundPort(): number;
  getRemoteUrl(): string | undefined;
  getRemoteTlsState?(): RemoteTlsRuntimeState;
  remoteTlsConfigured: boolean;
  remoteTlsFingerprint256?: string;
  remoteTlsValidTo?: string;
  remoteTlsDiagnostic?: RemoteTlsDiagnosticDto;
  startRemoteAccess?(): Promise<{ started: boolean; error?: string }>;
  stopRemoteAccess(): Promise<void>;
  provisionManagedRemoteTls?(input: { host?: string; port?: number }): Promise<void>;
  detectLocalLanAddresses?(): { lanAddresses: string[]; tailscaleAddresses: string[] };
}

function peerOk<T>(value: T): ServiceMethodResult<T> {
  return { ok: true, value };
}

function peerErr<T = never>(
  code: 'invalid_request' | 'permission_denied' | 'not_found' | 'conflict' | 'plugin_disabled' | 'not_supported',
  message: string,
): ServiceMethodResult<T> {
  return { ok: false, error: { code, message } };
}

// Only advertise the already-listening TLS origin. The handset requires
// both a person-confirmed SHA-256 leaf pin and matching, current certificate.
function mobileQrUri(url: string | undefined, fingerprint: string | undefined, code: string): string {
  const pin = fingerprint?.replace(/:/g, '').toLowerCase();
  if (!url || !pin || !/^[0-9a-f]{64}$/.test(pin) || !/^\d{6}$/.test(code)) return '';
  try {
    const origin = new URL(url);
    if (origin.protocol !== 'https:' || origin.username || origin.password ||
        origin.pathname !== '/' || origin.search || origin.hash) return '';
    const args = new URLSearchParams({ v: '2', c: code, u: origin.origin, f: pin, h: 'HM' });
    const uri = 'harnessmate://pair?' + args;
    // Android scanner supports QR versions up to 10/M. Longer hosts can pair manually.
    return Buffer.byteLength(uri, 'utf8') <= 213 ? uri : '';
  } catch {
    return '';
  }
}

export class RemoteMobileService {
  private activePairing: ActivePairingCode | null = null;
  private active = true;
  private readonly pairingFailures = new Map<string, { timestamps: number[]; blockedUntil: number }>();
  private nextPairingCleanupAt = 0;

  constructor(
    private readonly repo: RemoteDeviceRepository,
    private readonly runtime: RemoteMobileRuntimeContext,
    private readonly onRevokePrincipal: (deviceId: string, reason: string) => void,
  ) {}

  dispose(): void {
    this.active = false;
    this.activePairing = null;
    this.pairingFailures.clear();
  }

  generatePairingCode(ttlMs = 5 * 60_000): ActivePairingCode {
    const code = String(crypto.randomInt(100_000, 999_999));
    this.activePairing = {
      code,
      expiresAt: Date.now() + ttlMs,
    };
    return this.activePairing;
  }

  getActivePairing(): ActivePairingCode | null {
    if (!this.activePairing) return null;
    if (Date.now() >= this.activePairing.expiresAt) {
      this.activePairing = null;
      return null;
    }
    return this.activePairing;
  }

  exchangePairingCode(
    code: string,
    deviceName: string,
    platform: RemoteDevicePlatform,
  ): { device: PairedDevice; token: string } {
    const active = this.getActivePairing();
    if (!active || !timingSafeEquals(active.code, code.trim())) {
      throw new Error('Invalid or expired pairing code');
    }
    return this.issueDevice(deviceName, platform);
  }

  private issueDevice(deviceName: string, platform: RemoteDevicePlatform): { device: PairedDevice; token: string } {
    const rawToken = `hmd_${crypto.randomBytes(24).toString('base64url')}`;
    const tokenHash = hashToken(rawToken);
    const device = this.repo.createDevice({
      id: `dev_${crypto.randomBytes(6).toString('hex')}`,
      deviceName: deviceName.trim(),
      platform,
      tokenHash,
      createdAt: Date.now(),
    });
    this.activePairing = null;
    return { device, token: rawToken };
  }

  exchangeFromRequest(
    address: string | undefined,
    headers: { host?: string; origin?: string; 'sec-fetch-site'?: string | string[] },
    body: unknown,
  ): { status: number; headers: Record<string, string>; body: unknown } {
    const responseHeaders: Record<string, string> = { 'cache-control': 'no-store' };
    if ((headers.origin !== undefined || headers['sec-fetch-site'] !== undefined)
      && (!isLoopbackAddress(address) || !isLocalBrowserRequest(headers))) {
      return { status: 403, headers: responseHeaders, body: { error: 'Pairing origin is not allowed' } };
    }
    const source = pairingSource(address);
    if (!source) return { status: 400, headers: responseHeaders, body: { error: 'Pairing source is unavailable' } };

    const now = performance.now();
    const cutoff = now - PAIRING_FAILURE_WINDOW_MS;
    if (now >= this.nextPairingCleanupAt) {
      for (const [ip, entry] of this.pairingFailures) {
        if (entry.blockedUntil <= now && (entry.timestamps.at(-1) ?? -Infinity) <= cutoff) {
          this.pairingFailures.delete(ip);
        }
      }
      this.nextPairingCleanupAt = now + PAIRING_FAILURE_WINDOW_MS;
    }

    const previous = this.pairingFailures.get(source);
    if (previous && previous.blockedUntil > now) {
      responseHeaders['retry-after'] = String(Math.ceil((previous.blockedUntil - now) / 1_000));
      return { status: 429, headers: responseHeaders, body: { error: 'Pairing temporarily rate limited' } };
    }
    if (!previous && this.pairingFailures.size >= MAX_TRACKED_PAIRING_SOURCES) {
      responseHeaders['retry-after'] = String(Math.max(1, Math.ceil((this.nextPairingCleanupAt - now) / 1_000)));
      return { status: 429, headers: responseHeaders, body: { error: 'Pairing temporarily rate limited' } };
    }

    const parsed = PairExchangeRequestSchema.safeParse(body);
    const active = this.getActivePairing();
    if (parsed.success && active && timingSafeEquals(active.code, parsed.data.pairingCode.trim())) {
      const { device, token } = this.issueDevice(parsed.data.deviceName, parsed.data.platform);
      return {
        status: 201,
        headers: responseHeaders,
        body: {
          protocolVersion: PROTOCOL_VERSION,
          desktopId: this.runtime.config.desktopId,
          desktopName: this.runtime.config.desktopName,
          device,
          token,
        },
      };
    }

    const timestamps = previous?.timestamps.filter((failure) => failure > cutoff) ?? [];
    timestamps.push(now);
    if (timestamps.length >= MAX_PAIRING_FAILURES) {
      this.activePairing = null;
      this.pairingFailures.set(source, { timestamps: [], blockedUntil: now + PAIRING_FAILURE_WINDOW_MS });
      responseHeaders['retry-after'] = String(PAIRING_FAILURE_WINDOW_MS / 1_000);
      return { status: 429, headers: responseHeaders, body: { error: 'Pairing temporarily rate limited' } };
    }
    this.pairingFailures.set(source, { timestamps, blockedUntil: 0 });
    return {
      status: parsed.success ? 401 : 400,
      headers: responseHeaders,
      body: { error: parsed.success ? 'Invalid or expired pairing code' : 'Invalid pairing payload' },
    };
  }

  listDevices(): PairedDevice[] {
    return this.repo.listDevices();
  }

  revokeDevice(deviceId: string): boolean {
    const revoked = this.repo.revokeDevice(deviceId);
    if (revoked) {
      this.onRevokePrincipal(deviceId, 'Remote device revoked');
    }
    return revoked;
  }

  authenticateDeviceToken(token: string): PairedDevice | null {
    if (!this.active || !token) return null;
    return this.repo.findActiveByTokenHash(hashToken(token));
  }

  private readTlsState(): RemoteTlsRuntimeState {
    if (this.runtime.getRemoteTlsState) {
      return this.runtime.getRemoteTlsState();
    }
    return {
      configured: this.runtime.remoteTlsConfigured,
      fingerprint256: this.runtime.remoteTlsFingerprint256,
      validTo: this.runtime.remoteTlsValidTo,
      diagnostic: this.runtime.remoteTlsDiagnostic,
    };
  }

  buildStatus(includeInvitation = false, restartRequired?: boolean): RemoteAccessStatusDto {
    const active = includeInvitation ? this.getActivePairing() : null;
    const port = this.runtime.getBoundPort();
    const { config } = this.runtime;
    const remoteUrl = this.runtime.getRemoteUrl();
    const tls = this.readTlsState();
    const detected = includeInvitation && this.runtime.detectLocalLanAddresses
      ? this.runtime.detectLocalLanAddresses()
      : { lanAddresses: [], tailscaleAddresses: [] };
    return {
      protocolVersion: PROTOCOL_VERSION,
      desktopId: config.desktopId,
      desktopName: config.desktopName,
      port,
      lanEnabled: config.lanEnabled,
      lanAddresses: detected.lanAddresses,
      tailscaleAddresses: detected.tailscaleAddresses,
      remoteTlsConfigured: tls.configured,
      ...(remoteUrl ? { remoteUrl } : {}),
      ...(tls.fingerprint256 ? { tlsFingerprint256: tls.fingerprint256 } : {}),
      ...(tls.validTo ? { tlsValidTo: tls.validTo } : {}),
      ...(tls.diagnostic ? { tlsDiagnostic: tls.diagnostic } : {}),
      activePairing: active
        ? {
            code: active.code,
            expiresAt: active.expiresAt,
            qrUri: config.lanEnabled && tls.configured
              ? mobileQrUri(remoteUrl, tls.fingerprint256, active.code)
              : '',
          }
        : null,
      pairedDevices: this.listDevices() as RemoteDeviceDto[],
      ...(restartRequired !== undefined ? { restartRequired } : {}),
    };
  }

  async updateLanEnabled(lanEnabled: boolean): Promise<RemoteAccessStatusDto> {
    const { config, paths, getRemoteUrl, startRemoteAccess, stopRemoteAccess } = this.runtime;
    const tls = this.readTlsState();
    if (lanEnabled && !tls.configured) {
      throw new PluginApiError('E_NOT_SUPPORTED', '请先配置受信任的 HTTPS 地址、证书和私钥，再开启局域网访问');
    }
    const previous = config.lanEnabled;
    config.lanEnabled = lanEnabled;
    try { saveConfig(paths.configPath, config); } catch (error) {
      config.lanEnabled = previous;
      throw error;
    }
    if (!lanEnabled) {
      this.activePairing = null;
      await stopRemoteAccess();
    } else if (startRemoteAccess && !getRemoteUrl()) {
      await startRemoteAccess();
    }
    return this.buildStatus(true, lanEnabled && !getRemoteUrl());
  }

  async setupManagedTls(input: { host?: string; port?: number; issuePairing?: boolean }): Promise<RemoteAccessStatusDto> {
    if (!this.runtime.provisionManagedRemoteTls) {
      throw new PluginApiError('E_NOT_SUPPORTED', '当前运行环境不支持一键生成本机 HTTPS 证书');
    }
    await this.runtime.provisionManagedRemoteTls({ host: input.host, port: input.port });
    if (input.issuePairing !== false) {
      this.generatePairingCode();
    }
    return this.buildStatus(true, false);
  }
}

/**
 * Ordinary package entry for `core.remote-mobile`.
 * Owns `paired_devices` DDL/queries, pairing code lifecycle, device token authentication,
 * device revocation (including immediate WS drop), remote UI, and legacy `/api/v1/remote/*`
 * & `/api/v1/pair/*` protocol compatibility routes.
 */
export function apply(ctx: HostPluginContext): void {
  if (!ctx.db) {
    throw new Error('core.remote-mobile requires kernel SQL resource (ctx.db)');
  }
  const kernel = (ctx.kernel ?? {}) as Partial<{
    config: DaemonPersistedConfig;
    paths: DaemonRuntimePaths;
    getBoundPort: () => number;
    getRemoteUrl: () => string | undefined;
    getRemoteTlsState: () => RemoteTlsRuntimeState;
    remoteTlsConfigured: boolean;
    remoteTlsFingerprint256?: string;
    remoteTlsValidTo?: string;
    remoteTlsDiagnostic?: RemoteTlsDiagnosticDto;
    startRemoteAccess: () => Promise<{ started: boolean; error?: string }>;
    stopRemoteAccess: () => Promise<void>;
    provisionManagedRemoteTls: (input: { host?: string; port?: number }) => Promise<void>;
    detectLocalLanAddresses: () => { lanAddresses: string[]; tailscaleAddresses: string[] };
  }>;
  if (!kernel.config || !kernel.paths || !kernel.getBoundPort || !kernel.getRemoteUrl || !kernel.stopRemoteAccess) {
    throw new Error('core.remote-mobile requires generic host startup config context');
  }

  const repo = new RemoteDeviceRepository(ctx.db);
  const migStatus = repo.ensureMigrated();
  if (!migStatus.compatible) {
    throw new Error(`Remote schema version ${migStatus.storedVersion} is newer than supported ${migStatus.supportedVersion}`);
  }

  const runtimeCtx: RemoteMobileRuntimeContext = {
    config: kernel.config,
    paths: kernel.paths,
    getBoundPort: kernel.getBoundPort,
    getRemoteUrl: kernel.getRemoteUrl,
    getRemoteTlsState: kernel.getRemoteTlsState,
    remoteTlsConfigured: Boolean(kernel.remoteTlsConfigured),
    remoteTlsFingerprint256: kernel.remoteTlsFingerprint256,
    remoteTlsValidTo: kernel.remoteTlsValidTo,
    remoteTlsDiagnostic: kernel.remoteTlsDiagnostic,
    startRemoteAccess: kernel.startRemoteAccess,
    stopRemoteAccess: kernel.stopRemoteAccess,
    provisionManagedRemoteTls: kernel.provisionManagedRemoteTls,
    detectLocalLanAddresses: kernel.detectLocalLanAddresses,
  };

  const svc = new RemoteMobileService(repo, runtimeCtx, (deviceId, reason) => {
    ctx.auth?.revokePrincipal(deviceId, reason);
  });

  ctx.effect(() => () => {
    svc.dispose();
  });

  // Register revocable device token authenticator with the kernel auth registry.
  // Automatically unregistered (and all device WS connections closed) when plugin is disabled.
  ctx.auth?.registerProvider({
    authenticate: (token) => {
      const device = svc.authenticateDeviceToken(token);
      if (!device) return null;
      return {
        kind: 'device',
        principalId: device.id,
        device: device as unknown as Record<string, unknown>,
      };
    },
  });

  const peerService: RemoteAccessServiceV1 = {
    async getStatus() {
      // The remote-management UI peer route is local-only and scoped to its trusted provider.
      return peerOk(svc.buildStatus(true));
    },
    async updateConfig(input) {
      return peerOk(await svc.updateLanEnabled(Boolean(input.lanEnabled)));
    },
    async createPairing(input) {
      svc.generatePairingCode(input?.ttlMs);
      return peerOk(svc.buildStatus(true));
    },
    async exchangePairing(input) {
      try {
        const { device, token } = svc.exchangePairingCode(
          input.pairingCode,
          input.deviceName,
          input.platform,
        );
        return peerOk({
          protocolVersion: PROTOCOL_VERSION,
          desktopId: runtimeCtx.config.desktopId,
          desktopName: runtimeCtx.config.desktopName,
          device: device as RemoteDeviceDto,
          token,
        });
      } catch (err) {
        return peerErr('permission_denied', err instanceof Error ? err.message : 'Pairing failed');
      }
    },
    async listDevices() {
      return peerOk({ devices: svc.listDevices() as RemoteDeviceDto[] });
    },
    async revokeDevice(input) {
      const revoked = svc.revokeDevice(input.deviceId);
      if (!revoked) return peerErr('not_found', 'Device not found');
      return peerOk({ revoked: true });
    },
    async authenticateToken(input) {
      const device = svc.authenticateDeviceToken(input.token);
      return peerOk({
        principal: device
          ? { kind: 'device', principalId: device.id, device: device as unknown as Record<string, unknown> }
          : null,
      });
    },
  };

  ctx.provide(REMOTE_ACCESS_CONTRACT, peerService, {
    version: REMOTE_ACCESS_CONTRACT_VERSION,
    metadata: { title: 'HM-Remote 移动端联动插件' },
  });
  ctx.provide('remote.internal', svc, { version: '1.0.0' });

  // Plugin-scoped public routes (`/api/v1/plugin-instances/:instanceId/routes/...`)
  // NEVER return localToken in any response!
  ctx.routes?.register(
    '/status',
    (request) => ({
      status: 200,
      headers: { 'cache-control': 'no-store' },
      body: svc.buildStatus(request.principal?.kind === 'local'),
    }),
    { auth: 'authenticated' },
  );
  ctx.routes?.register(
    '/config',
    async (req: PluginRouteRequest) => {
      if (req.principal?.kind !== 'local') {
        return { status: 403, body: { error: 'Remote config can only be changed locally from Desktop' } };
      }
      const parsed = UpdateRemoteConfigRequestSchema.safeParse(req.body);
      if (!parsed.success) return { status: 400, body: { error: 'Invalid remote config' } };
      return { status: 200, body: await svc.updateLanEnabled(parsed.data.lanEnabled) };
    },
    { auth: 'local' },
  );
  ctx.routes?.register(
    '/tls/setup',
    async (req: PluginRouteRequest) => {
      if (req.principal?.kind !== 'local') {
        return { status: 403, body: { error: 'Remote TLS can only be configured locally from Desktop' } };
      }
      const raw = (req.body && typeof req.body === 'object' ? req.body : {}) as {
        host?: unknown;
        port?: unknown;
        issuePairing?: unknown;
      };
      const host = typeof raw.host === 'string' && raw.host.trim() ? raw.host.trim() : undefined;
      const port = typeof raw.port === 'number' && Number.isInteger(raw.port) ? raw.port : undefined;
      const issuePairing = typeof raw.issuePairing === 'boolean' ? raw.issuePairing : true;
      return {
        status: 200,
        headers: { 'cache-control': 'no-store' },
        body: await svc.setupManagedTls({ host, port, issuePairing }),
      };
    },
    { auth: 'local' },
  );
  ctx.routes?.register(
    '/pair/create',
    (req: PluginRouteRequest) => {
      if (req.principal?.kind !== 'local') {
        return { status: 403, body: { error: 'Pairing codes can only be generated from Desktop' } };
      }
      svc.generatePairingCode();
      return { status: 200, headers: { 'cache-control': 'no-store' }, body: svc.buildStatus(true) };
    },
    { auth: 'local' },
  );
  ctx.routes?.register(
    '/pair/exchange',
    (req: PluginRouteRequest) => {
      return svc.exchangeFromRequest(req.remoteAddress, req.headers, req.body);
    },
    { auth: 'public' },
  );
  ctx.routes?.register(
    '/devices',
    (req: PluginRouteRequest) => {
      const match = /^\/devices\/([^/]+)$/.exec(req.path);
      if (req.method === 'DELETE' && match) {
        if (req.principal?.kind !== 'local') {
          return { status: 403, body: { error: 'Devices can only be revoked locally from Desktop' } };
        }
        const revoked = svc.revokeDevice(decodeURIComponent(match[1]!));
        if (!revoked) return { status: 404, body: { error: 'Device not found' } };
        return { status: 200, body: { revoked: true } };
      }
      return { status: 200, body: { devices: svc.listDevices() } };
    },
    { auth: 'authenticated' },
  );

  // Legacy HM-Remote v1 URL compatibility routes — automatically removed when plugin is disabled!
  ctx.http?.registerRoute(
    'GET',
    '/api/v1/remote/status',
    async (request, reply) => {
      reply.header('cache-control', 'no-store');
      return svc.buildStatus(getRequestPrincipal(request)?.kind === 'local');
    },
    { auth: 'authenticated' },
  );
  ctx.http?.registerRoute(
    'PATCH',
    '/api/v1/remote/config',
    async (request, reply) => {
      if (!isLoopbackAddress(request.socket.remoteAddress)) {
        return reply.code(403).send({ error: 'Remote config can only be changed locally from Desktop' });
      }
      const parsed = UpdateRemoteConfigRequestSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({ error: 'Invalid remote config' });
      }
      return await svc.updateLanEnabled(parsed.data.lanEnabled);
    },
    { auth: 'local' },
  );
  ctx.http?.registerRoute(
    'POST',
    '/api/v1/remote/tls/setup',
    async (request, reply) => {
      if (!isLoopbackAddress(request.socket.remoteAddress)) {
        return reply.code(403).send({ error: 'Remote TLS can only be configured locally from Desktop' });
      }
      const raw = (request.body && typeof request.body === 'object' ? request.body : {}) as {
        host?: unknown;
        port?: unknown;
        issuePairing?: unknown;
      };
      const host = typeof raw.host === 'string' && raw.host.trim() ? raw.host.trim() : undefined;
      const port = typeof raw.port === 'number' && Number.isInteger(raw.port) ? raw.port : undefined;
      const issuePairing = typeof raw.issuePairing === 'boolean' ? raw.issuePairing : true;
      reply.header('cache-control', 'no-store');
      return await svc.setupManagedTls({ host, port, issuePairing });
    },
    { auth: 'local' },
  );
  ctx.http?.registerRoute(
    'POST',
    '/api/v1/pair/create',
    async (request, reply) => {
      if (!isLoopbackAddress(request.socket.remoteAddress)) {
        return reply.code(403).send({ error: 'Pairing codes can only be generated from Desktop' });
      }
      svc.generatePairingCode();
      reply.header('cache-control', 'no-store');
      return svc.buildStatus(true);
    },
    { auth: 'local' },
  );
  ctx.http?.registerRoute(
    'POST',
    '/api/v1/pair/exchange',
    async (request, reply) => {
      const result = svc.exchangeFromRequest(request.socket.remoteAddress, request.headers, request.body);
      return reply.headers(result.headers).code(result.status).send(result.body);
    },
    { auth: 'public' },
  );
  ctx.http?.registerRoute(
    'DELETE',
    '/api/v1/remote/devices/:id',
    async (request, reply, params) => {
      if (!isLoopbackAddress(request.socket.remoteAddress)) {
        return reply.code(403).send({ error: 'Devices can only be revoked locally from Desktop' });
      }
      const revoked = svc.revokeDevice(params.id ?? '');
      if (!revoked) return reply.code(404).send({ error: 'Device not found' });
      return { revoked: true };
    },
    { auth: 'local' },
  );
}

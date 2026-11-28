import crypto from 'node:crypto';
import {
  REMOTE_ACCESS_CONTRACT,
  REMOTE_ACCESS_CONTRACT_VERSION,
  type PluginRouteRequest,
  type RemoteAccessServiceV1,
  type RemoteAccessStatusDto,
  type RemoteDeviceDto,
  type RemoteDevicePlatform,
  type ServiceMethodResult,
} from '@harnessmate/plugin-api';
import {
  PROTOCOL_VERSION,
  PairExchangeRequestSchema,
  UpdateRemoteConfigRequestSchema,
  type PairedDevice,
} from '@harnessmate/protocol';
import {
  discoverNetworkAddresses,
  saveConfig,
  type DaemonPersistedConfig,
  type DaemonRuntimePaths,
} from '../../config.js';
import type { HostPluginContext } from '../../plugin-host/runtime/lifecycle.js';
import { hashToken, isLoopbackAddress } from '../../server/auth.js';
import { RemoteDeviceRepository } from './persistence.js';

export const REMOTE_MOBILE_PLUGIN_ID = 'core.remote-mobile';

export interface ActivePairingCode {
  code: string;
  expiresAt: number;
}

export interface RemoteMobileRuntimeContext {
  config: DaemonPersistedConfig;
  paths: DaemonRuntimePaths;
  getBoundPort(): number;
  getBoundHost(): string;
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

export class RemoteMobileService {
  private activePairing: ActivePairingCode | null = null;
  private active = true;

  constructor(
    private readonly repo: RemoteDeviceRepository,
    private readonly runtime: RemoteMobileRuntimeContext,
    private readonly onRevokePrincipal: (deviceId: string, reason: string) => void,
  ) {}

  dispose(): void {
    this.active = false;
    this.activePairing = null;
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
    if (Date.now() > this.activePairing.expiresAt) {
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
    if (!active || active.code !== code.trim()) {
      throw new Error('Invalid or expired pairing code');
    }
    this.activePairing = null;
    const rawToken = `hmd_${crypto.randomBytes(24).toString('base64url')}`;
    const tokenHash = hashToken(rawToken);
    const device = this.repo.createDevice({
      id: `dev_${crypto.randomBytes(6).toString('hex')}`,
      deviceName: deviceName.trim(),
      platform,
      tokenHash,
      createdAt: Date.now(),
    });
    return { device, token: rawToken };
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

  buildStatus(restartRequired?: boolean): RemoteAccessStatusDto {
    const { lanAddresses, tailscaleAddresses } = discoverNetworkAddresses();
    const active = this.getActivePairing();
    const port = this.runtime.getBoundPort();
    const { config } = this.runtime;
    const allHosts = [...tailscaleAddresses, ...lanAddresses].map((ip) => `${ip}:${port}`);
    return {
      protocolVersion: PROTOCOL_VERSION,
      desktopId: config.desktopId,
      desktopName: config.desktopName,
      port,
      lanEnabled: config.lanEnabled,
      lanAddresses,
      tailscaleAddresses,
      activePairing: active
        ? {
            code: active.code,
            expiresAt: active.expiresAt,
            qrUri: `harnessmate://pair?hosts=${encodeURIComponent(allHosts.join(','))}&code=${active.code}&fp=${encodeURIComponent(config.desktopId)}&name=${encodeURIComponent(config.desktopName)}`,
          }
        : null,
      pairedDevices: this.listDevices() as RemoteDeviceDto[],
      ...(restartRequired !== undefined ? { restartRequired } : {}),
    };
  }

  updateLanEnabled(lanEnabled: boolean): RemoteAccessStatusDto {
    const { config, paths, getBoundHost } = this.runtime;
    config.lanEnabled = lanEnabled;
    saveConfig(paths.configPath, config);
    const restartRequired = (getBoundHost() === '127.0.0.1') === config.lanEnabled;
    return this.buildStatus(restartRequired);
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
    getBoundHost: () => string;
  }>;
  if (!kernel.config || !kernel.paths || !kernel.getBoundPort || !kernel.getBoundHost) {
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
    getBoundHost: kernel.getBoundHost,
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
      return peerOk(svc.buildStatus());
    },
    async updateConfig(input) {
      return peerOk(svc.updateLanEnabled(Boolean(input.lanEnabled)));
    },
    async createPairing(input) {
      svc.generatePairingCode(input?.ttlMs);
      return peerOk(svc.buildStatus());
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
    () => ({ status: 200, body: svc.buildStatus() }),
    { auth: 'authenticated' },
  );
  ctx.routes?.register(
    '/config',
    (req: PluginRouteRequest) => {
      if (req.principal?.kind !== 'local') {
        return { status: 403, body: { error: 'Remote config can only be changed locally from Desktop' } };
      }
      const parsed = UpdateRemoteConfigRequestSchema.safeParse(req.body);
      if (!parsed.success) return { status: 400, body: { error: 'Invalid remote config' } };
      return { status: 200, body: svc.updateLanEnabled(parsed.data.lanEnabled) };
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
      return { status: 200, body: svc.buildStatus() };
    },
    { auth: 'local' },
  );
  ctx.routes?.register(
    '/pair/exchange',
    (req: PluginRouteRequest) => {
      const parsed = PairExchangeRequestSchema.safeParse(req.body);
      if (!parsed.success) {
        return { status: 400, body: { error: parsed.error.issues[0]?.message ?? 'Invalid pairing payload' } };
      }
      try {
        const { device, token } = svc.exchangePairingCode(
          parsed.data.pairingCode,
          parsed.data.deviceName,
          parsed.data.platform,
        );
        return {
          status: 201,
          body: {
            protocolVersion: PROTOCOL_VERSION,
            desktopId: runtimeCtx.config.desktopId,
            desktopName: runtimeCtx.config.desktopName,
            device,
            token,
          },
        };
      } catch (err) {
        return { status: 401, body: { error: err instanceof Error ? err.message : 'Pairing failed' } };
      }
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
    async () => svc.buildStatus(),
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
      return svc.updateLanEnabled(parsed.data.lanEnabled);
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
      return svc.buildStatus();
    },
    { auth: 'local' },
  );
  ctx.http?.registerRoute(
    'POST',
    '/api/v1/pair/exchange',
    async (request, reply) => {
      const parsed = PairExchangeRequestSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({ error: parsed.error.issues[0]?.message ?? 'Invalid pairing payload' });
      }
      try {
        const { device, token } = svc.exchangePairingCode(
          parsed.data.pairingCode,
          parsed.data.deviceName,
          parsed.data.platform,
        );
        return reply.code(201).send({
          protocolVersion: PROTOCOL_VERSION,
          desktopId: runtimeCtx.config.desktopId,
          desktopName: runtimeCtx.config.desktopName,
          device,
          token,
        });
      } catch (err) {
        return reply.code(401).send({ error: err instanceof Error ? err.message : 'Pairing failed' });
      }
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

import type { Disposer, ServiceMethodResult } from './context.js';

export const REMOTE_ACCESS_CONTRACT = 'remote.access.v1';
export const REMOTE_ACCESS_CONTRACT_VERSION = '1.0.0';

export type RemoteDevicePlatform = 'android' | 'ios' | 'web';

export interface RemoteDeviceDto {
  id: string;
  deviceName: string;
  platform: RemoteDevicePlatform;
  createdAt: number;
  lastSeenAt: number | null;
  revokedAt: number | null;
}

export interface RemotePairingCodeDto {
  code: string;
  expiresAt: number;
  qrUri: string;
}

export interface RemoteAccessStatusDto {
  protocolVersion: string;
  desktopId: string;
  desktopName: string;
  port: number;
  lanEnabled: boolean;
  lanAddresses: string[];
  tailscaleAddresses: string[];
  activePairing: RemotePairingCodeDto | null;
  pairedDevices: RemoteDeviceDto[];
  restartRequired?: boolean;
}

export interface RemotePairExchangeResultDto {
  protocolVersion: string;
  desktopId: string;
  desktopName: string;
  device: RemoteDeviceDto;
  token: string;
}

export interface AuthPrincipalV1 {
  kind: 'local' | 'device';
  principalId?: string;
  ownerInstanceId?: string;
  device?: RemoteDeviceDto | Record<string, unknown>;
}

export interface AuthProviderContextV1 {
  remoteAddress?: string;
}

export interface AuthProviderV1 {
  authenticate(
    token: string,
    ctx?: AuthProviderContextV1,
  ): Promise<AuthPrincipalV1 | null> | AuthPrincipalV1 | null;
}

export type PluginRouteAuthMode = 'local' | 'authenticated' | 'public';

export interface PluginRouteRegisterOptions {
  /**
   * Authorization mode for this route:
   * - `'local'` (default): local desktop / loopback principal only.
   * - `'authenticated'`: any valid principal (`local` or registered `device`).
   * - `'public'`: unauthenticated route (e.g. one-time pairing code exchange).
   */
  auth?: PluginRouteAuthMode;
}

export interface PluginAuthContextV1 {
  registerProvider(provider: AuthProviderV1): Disposer;
  revokePrincipal(principalId: string, reason?: string): void;
}

export interface PluginSqlStatementResultV1 {
  changes: number;
  lastInsertRowid: number | bigint;
}

export interface PluginSqlTxV1 {
  exec(sql: string): void;
  query<T = Record<string, unknown>>(sql: string, params?: readonly unknown[]): T[];
  get<T = Record<string, unknown>>(sql: string, params?: readonly unknown[]): T | undefined;
  run(sql: string, params?: readonly unknown[]): PluginSqlStatementResultV1;
  tableExists(tableName: string): boolean;
}

export interface PluginSqlMigrationSpecV1 {
  component: string;
  targetVersion: number;
  up(tx: PluginSqlTxV1, fromVersion: number): void;
}

export interface PluginSqlMigrationStatusV1 {
  component: string;
  supportedVersion: number;
  storedVersion: number;
  compatible: boolean;
  newerThanReader: boolean;
  applied: boolean;
}

export interface PluginSqlResourceV1 {
  runMigration(spec: PluginSqlMigrationSpecV1): PluginSqlMigrationStatusV1;
  runImmediate<T>(fn: (tx: PluginSqlTxV1) => T): T;
  runRead<T>(fn: (tx: PluginSqlTxV1) => T): T;
  tableExists(tableName: string): boolean;
}

export interface RemoteAccessServiceV1 {
  getStatus(): Promise<ServiceMethodResult<RemoteAccessStatusDto>>;
  updateConfig(input: { lanEnabled: boolean }): Promise<ServiceMethodResult<RemoteAccessStatusDto>>;
  createPairing(input?: { ttlMs?: number }): Promise<ServiceMethodResult<RemoteAccessStatusDto>>;
  exchangePairing(input: {
    pairingCode: string;
    deviceName: string;
    platform: RemoteDevicePlatform;
  }): Promise<ServiceMethodResult<RemotePairExchangeResultDto>>;
  listDevices(): Promise<ServiceMethodResult<{ devices: RemoteDeviceDto[] }>>;
  revokeDevice(input: { deviceId: string }): Promise<ServiceMethodResult<{ revoked: boolean }>>;
  authenticateToken(input: {
    token: string;
    remoteAddress?: string;
  }): Promise<ServiceMethodResult<{ principal: AuthPrincipalV1 | null }>>;
}

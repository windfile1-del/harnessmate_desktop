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
  /** Empty when a legacy QR invitation is not safe to issue. */
  qrUri: string;
}

export type RemoteTlsDiagnosticReason =
  | 'missing_env'
  | 'invalid_url'
  | 'file_unreadable'
  | 'cert_mismatch'
  | 'cert_expired'
  | 'invalid_tls_pair';

export interface RemoteTlsDiagnosticDto {
  reason: RemoteTlsDiagnosticReason;
  /** Env variable names only (never values or paths). */
  missingVars?: string[];
  hint: string;
}

export interface RemoteAccessStatusDto {
  protocolVersion: string;
  desktopId: string;
  desktopName: string;
  port: number;
  lanEnabled: boolean;
  /** True when a usable HTTPS identity and advertised origin were configured. */
  remoteTlsConfigured?: boolean;
  /** HTTPS origin for remote pairing; absent until the listener is active. */
  remoteUrl?: string;
  /** Colon-separated SHA-256 fingerprint of the active leaf TLS certificate. */
  tlsFingerprint256?: string;
  /** ISO-8601 expiration timestamp of the active leaf TLS certificate. */
  tlsValidTo?: string;
  /** Non-sensitive diagnostic hint explaining why remote TLS is unavailable. */
  tlsDiagnostic?: RemoteTlsDiagnosticDto;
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

export interface PluginSqlCommitMetaV1 {
  readonly tags: readonly unknown[];
}

export interface PluginSqlTxV1 {
  exec(sql: string): void;
  query<T = Record<string, unknown>>(sql: string, params?: readonly unknown[]): T[];
  get<T = Record<string, unknown>>(sql: string, params?: readonly unknown[]): T | undefined;
  run(sql: string, params?: readonly unknown[]): PluginSqlStatementResultV1;
  tableExists(tableName: string): boolean;
  /**
   * Attaches opaque commit metadata to the enclosing outermost write transaction.
   * Delivered to `onCommit` listeners strictly AFTER the outermost transaction commits,
   * and discarded automatically if the transaction rolls back.
   */
  recordCommitMeta?(meta: unknown): void;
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
  /**
   * Subscribes to outermost write transaction commits that recorded commit metadata.
   * Automatically revoked when the owning plugin generation stops; listener exceptions
   * are isolated and never roll back committed data.
   */
  onCommit?(listener: (commit: PluginSqlCommitMetaV1) => void): Disposer;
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

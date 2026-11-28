import type { PluginSqlMigrationSpecV1, PluginSqlResourceV1, PluginSqlTxV1 } from '@harnessmate/plugin-api';
import type { PairedDevice } from '@harnessmate/protocol';

export const REMOTE_MOBILE_SCHEMA_COMPONENT = 'remote-mobile';
export const REMOTE_MOBILE_SCHEMA_VERSION = 1;

interface DeviceRow {
  id: string;
  device_name: string;
  platform: string;
  token_hash: string;
  created_at: number;
  last_seen_at: number | null;
  revoked_at: number | null;
}

function mapDevice(row: DeviceRow): PairedDevice {
  return {
    id: row.id,
    deviceName: row.device_name,
    platform: row.platform as PairedDevice['platform'],
    createdAt: row.created_at,
    lastSeenAt: row.last_seen_at,
    revokedAt: row.revoked_at,
  };
}

export function initializeRemoteMobileSchema(tx: PluginSqlTxV1): void {
  tx.exec(`
    CREATE TABLE IF NOT EXISTS paired_devices (
      id TEXT PRIMARY KEY,
      device_name TEXT NOT NULL,
      platform TEXT NOT NULL,
      token_hash TEXT NOT NULL UNIQUE,
      created_at INTEGER NOT NULL,
      last_seen_at INTEGER,
      revoked_at INTEGER
    );
  `);
}

export const remoteMobileMigration: PluginSqlMigrationSpecV1 = {
  component: REMOTE_MOBILE_SCHEMA_COMPONENT,
  targetVersion: REMOTE_MOBILE_SCHEMA_VERSION,
  up(tx) {
    initializeRemoteMobileSchema(tx);
  },
};

export class RemoteDeviceRepository {
  constructor(private readonly db: PluginSqlResourceV1) {}

  ensureMigrated() {
    return this.db.runMigration(remoteMobileMigration);
  }

  createDevice(device: {
    id: string;
    deviceName: string;
    platform: 'android' | 'ios' | 'web';
    tokenHash: string;
    createdAt: number;
  }): PairedDevice {
    return this.db.runImmediate((tx) => {
      tx.run(
        `INSERT INTO paired_devices (id, device_name, platform, token_hash, created_at, last_seen_at, revoked_at)
         VALUES (?, ?, ?, ?, ?, ?, NULL)`,
        [device.id, device.deviceName, device.platform, device.tokenHash, device.createdAt, device.createdAt],
      );
      return {
        id: device.id,
        deviceName: device.deviceName,
        platform: device.platform,
        createdAt: device.createdAt,
        lastSeenAt: device.createdAt,
        revokedAt: null,
      };
    });
  }

  listDevices(): PairedDevice[] {
    return this.db.runRead((tx) => {
      const rows = tx.query<DeviceRow>('SELECT * FROM paired_devices ORDER BY created_at DESC');
      return rows.map(mapDevice);
    });
  }

  findActiveByTokenHash(tokenHash: string): PairedDevice | null {
    return this.db.runImmediate((tx) => {
      const row = tx.get<DeviceRow>(
        'SELECT * FROM paired_devices WHERE token_hash = ? AND revoked_at IS NULL',
        [tokenHash],
      );
      if (!row) return null;
      const now = Date.now();
      tx.run('UPDATE paired_devices SET last_seen_at = ? WHERE id = ?', [now, row.id]);
      return mapDevice({ ...row, last_seen_at: now });
    });
  }

  revokeDevice(id: string): boolean {
    return this.db.runImmediate((tx) => {
      const res = tx.run(
        'UPDATE paired_devices SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL',
        [Date.now(), id],
      );
      return res.changes > 0;
    });
  }
}

import { createDaemon, type DaemonInstance, type DaemonOptions } from '../../src/server/app.js';
import { HarnessMateStore } from './compat-store.js';

export type DaemonWithTestStore = DaemonInstance & { store: HarnessMateStore };

/**
 * TEST-ONLY fixture helper: attaches a test-only `HarnessMateStore` view over
 * an already-running daemon's `kernelDb` without running extra domain DDL.
 * Production daemon (`DaemonInstance`) never exposes `.store`.
 */
export function openTestStore(daemon: Pick<DaemonInstance, 'kernelDb'>): HarnessMateStore {
  return HarnessMateStore.fromKernel(daemon.kernelDb);
}

export function withTestStore(daemon: DaemonInstance): DaemonWithTestStore {
  return Object.assign(daemon, { store: openTestStore(daemon) });
}

export function createTestDaemon(opts?: DaemonOptions): DaemonWithTestStore {
  return withTestStore(createDaemon(opts));
}

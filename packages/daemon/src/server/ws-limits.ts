import type { Disposer } from '@harnessmate/plugin-api';

export const WS_MESSAGE_BYTES = 256 * 1024;
export const WS_AUTH_FRAME_BYTES = 8 * 1024;
export const WS_AUTH_TIMEOUT_MS = 5_000;
export const WS_SERVICE_SUBSCRIPTION_LIMIT = 64;

/** Counts both asynchronous header checks and sockets waiting for the first frame. */
export class WsAuthBudget {
  private total = 0;
  private readonly sources = new Map<string, number>();

  constructor(private readonly maxTotal = 32, private readonly maxPerSource = 8) {}

  acquire(address: string | undefined): Disposer | undefined {
    const source = address?.replace(/^::ffff:(?=\d+\.)/i, '').toLowerCase() ?? '';
    const current = this.sources.get(source) ?? 0;
    if (this.total >= this.maxTotal || current >= this.maxPerSource) return undefined;
    this.total += 1;
    this.sources.set(source, current + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.total -= 1;
      const remaining = (this.sources.get(source) ?? 1) - 1;
      if (remaining > 0) this.sources.set(source, remaining);
      else this.sources.delete(source);
    };
  }
}

type Connection = { onClose(cleanup: Disposer): Disposer };
type Hook<C> = (connection: C) => Disposer | void;
type Entry<C> = { hook: Hook<C>; cleanups: Map<C, Disposer> };

/** Use the same subscription lifecycle regardless of registration and connection order. */
export class RevocableConnectionHooks<C extends Connection> {
  private readonly entries = new Set<Entry<C>>();

  add(hook: Hook<C>, current: Iterable<C>): Disposer {
    const entry: Entry<C> = { hook, cleanups: new Map() };
    this.entries.add(entry);
    for (const connection of current) this.attach(entry, connection);
    return () => {
      if (!this.entries.delete(entry)) return;
      for (const cleanup of [...entry.cleanups.values()]) cleanup();
    };
  }

  onConnect(connection: C): void {
    for (const entry of [...this.entries]) this.attach(entry, connection);
  }

  private attach(entry: Entry<C>, connection: C): void {
    if (!this.entries.has(entry) || entry.cleanups.has(connection)) return;
    try {
      const dispose = entry.hook(connection);
      if (!dispose) return;
      if (!this.entries.has(entry)) {
        dispose();
        return;
      }
      let unlisten: Disposer | undefined;
      const cleanup = () => {
        if (!entry.cleanups.delete(connection)) return;
        unlisten?.();
        try { dispose(); } catch { /* isolate plugin cleanup errors */ }
      };
      entry.cleanups.set(connection, cleanup);
      unlisten = connection.onClose(cleanup);
    } catch { /* isolate plugin connection hooks */ }
  }
}

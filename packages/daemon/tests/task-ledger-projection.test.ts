import { afterEach, expect, it, vi } from 'vitest';
import { DaemonEventBus } from '../src/core/event-bus.js';
import { SessionChangeFeedService } from '../src/core/session-change-feed.js';
import type { SessionDataClient } from '../src/core/session-data-client.js';
import { startTaskLedgerProjection } from '../src/core/task-ledger-projection.js';
import type { TaskLedgerService } from '../src/core/task-ledger-service.js';
import type { KernelDatabase } from '../src/db/kernel-db.js';

function makeFeed() {
  const unsubscribe = vi.fn();
  const latest = vi.fn(() => 0);
  const feed = new SessionChangeFeedService({
    onSessionChangeCommitted: () => unsubscribe,
    getLatestSessionChangeSeq: latest,
    listCommittedSessionChanges: () => ({ rows: [], latestSeq: 0, hasMore: false }),
    listSnapshotTurnItems: () => ({ items: [], watermarkSeq: 0 }),
  });
  return { feed, latest, unsubscribe, read: vi.spyOn(feed, 'readCommittedChanges') };
}

function projectionOptions() {
  const listActiveProviders = vi.fn<() => Array<{ service: { listSessions(): Promise<unknown> } }>>(() => []);
  return {
    kernelDb: {} as KernelDatabase,
    ledger: {} as TaskLedgerService,
    dataClient: {
      listActiveProviders,
      subscribeChanges: () => () => {},
    } as unknown as SessionDataClient,
    events: new DaemonEventBus(),
    instanceId: 'ledger-fixture',
    owns: () => true,
    publish: vi.fn(),
    report: vi.fn(),
    listActiveProviders,
  };
}

afterEach(() => {
  vi.useRealTimers();
});

it('retires an in-flight feed and ignores a queued restart after the ledger stops', async () => {
  vi.useFakeTimers();
  const retired = makeFeed();
  const replacement = makeFeed();
  const unused = makeFeed();
  const options = projectionOptions();
  let releaseSeed!: () => void;
  const seedGate = new Promise<void>((resolve) => { releaseSeed = resolve; });
  const listSessions = vi.fn(async () => {
    await seedGate;
    return { ok: true, value: { sessions: [] } };
  });
  options.listActiveProviders.mockReturnValueOnce([{ service: { listSessions } }]);
  let selected: SessionChangeFeedService | undefined = retired.feed;
  let onServiceChange!: () => void;
  const unsubscribe = vi.fn();
  const stop = startTaskLedgerProjection({
    ...options,
    changeFeed: {
      get: () => selected,
      subscribe: (listener) => {
        onServiceChange = listener;
        return unsubscribe;
      },
    },
  });

  await vi.advanceTimersByTimeAsync(1);
  expect(listSessions).toHaveBeenCalledTimes(1);
  selected = undefined;
  onServiceChange();
  expect(retired.unsubscribe).toHaveBeenCalledTimes(1);
  selected = replacement.feed;
  onServiceChange();
  releaseSeed();
  await vi.advanceTimersByTimeAsync(1);
  expect(retired.read).not.toHaveBeenCalled();
  expect(retired.latest).toHaveBeenCalledTimes(1);
  expect(replacement.read).toHaveBeenCalledTimes(1);

  selected = unused.feed;
  onServiceChange();
  stop();
  await vi.advanceTimersByTimeAsync(1);
  expect(unsubscribe).toHaveBeenCalledTimes(1);
  expect(replacement.unsubscribe).toHaveBeenCalledTimes(1);
  expect(unused.latest).not.toHaveBeenCalled();
  expect(options.report).not.toHaveBeenCalled();
});

it('schedules catch-up from the active watermark and reports unexpected read errors', async () => {
  vi.useFakeTimers();
  const { feed, read, latest } = makeFeed();
  const options = projectionOptions();
  const failure = new Error('synthetic watermark read failure');
  latest
    .mockReturnValueOnce(0)
    .mockReturnValueOnce(1)
    .mockImplementationOnce(() => { throw failure; });
  const stop = startTaskLedgerProjection({
    ...options,
    changeFeed: { get: () => feed, subscribe: () => () => {} },
  });

  await vi.advanceTimersByTimeAsync(1);
  expect(read).toHaveBeenCalledTimes(1);
  expect(options.report).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1_000);
  expect(read).toHaveBeenCalledTimes(2);
  expect(options.report).toHaveBeenCalledTimes(1);
  expect(options.report).toHaveBeenCalledWith(failure);
  stop();
});

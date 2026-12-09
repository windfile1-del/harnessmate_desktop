import { sessionDataStreamKey, type SessionRecordDto } from '@harnessmate/plugin-api';
import type {
  CanonicalEvent,
  CanonicalEventType,
  PermissionMode,
  ReasoningEffort,
  Session,
  SessionStatus,
  SessionTaskState,
} from '@harnessmate/protocol';
import type { KernelDatabase } from '../db/kernel-db.js';
import { GLOBAL_WORKSPACE_SCOPE } from '../plugin-host/permissions/permissions.js';
import type { TaskLedgerRepository } from '../plugins/task-ledger/persistence.js';
import type { DaemonEventBus } from './event-bus.js';
import type { SessionChangeFeedService } from './session-change-feed.js';
import type { SessionDataClient } from './session-data-client.js';
import type { TaskLedgerService } from './task-ledger-service.js';

const cursorKey = (id: string) => `projection:${id}`;
const streamCursorKey = (id: string) => `projection_stream:${id}`;
const terminalEvents = new Set(['turn.completed', 'turn.failed', 'turn.cancelled']);
const syncEvents = new Set(['checkpoint.reverted', 'session.harness_switched']);
const TRIGGER_LEDGER_EVENTS = new Set([
  'turn.completed',
  'turn.failed',
  'turn.cancelled',
  'checkpoint.reverted',
  'session.harness_switched',
]);

function toSessionModel(dto: SessionRecordDto): Session {
  return {
    id: dto.id,
    workspaceId: dto.workspaceId,
    harnessId: dto.harnessId,
    harnessKind: dto.harnessKind,
    nativeSessionId: dto.nativeSessionId,
    parentSessionId: dto.parentSessionId ?? null,
    forkedFromTurnSeq: dto.forkedFromTurnSeq ?? null,
    forkMode: dto.forkMode === 'clean_fork' ? 'native' : dto.forkMode === 'with_context' ? 'portable' : null,
    importMode: dto.importMode ?? null,
    importSource: dto.importSource ?? null,
    participatingHarnesses: dto.participatingHarnesses ?? [dto.harnessId],
    contextSyncMode: dto.contextSyncMode ?? 'auto',
    cwd: dto.cwd,
    worktreeBranch: dto.worktreeBranch ?? null,
    title: dto.title,
    status: dto.status as SessionStatus,
    model: dto.model,
    actualModel: dto.actualModel ?? null,
    modelReroutedReason: dto.modelReroutedReason ?? null,
    reasoningEffort: (dto.reasoningEffort as ReasoningEffort | null) ?? null,
    permissionMode: dto.permissionMode as PermissionMode,
    lastSeq: dto.lastSeq,
    usage: dto.usage ?? null,
    pendingApprovalCount: dto.pendingApprovalCount,
    createdAt: dto.createdAt,
    updatedAt: dto.updatedAt,
  };
}

async function readEventsFromClient(
  dataClient: SessionDataClient,
  sessionId: string,
  afterSeq: number,
  throughSeq: number,
  turnId?: string,
): Promise<CanonicalEvent[]> {
  const result: CanonicalEvent[] = [];
  let cursor = afterSeq;
  while (cursor < throughSeq) {
    const page = await dataClient.listEvents({
      sessionId,
      afterSeq: cursor,
      limit: 500,
    });
    if (!page.events.length) break;
    for (const ev of page.events) {
      if (ev.seq > throughSeq) break;
      const matches = turnId === undefined ? TRIGGER_LEDGER_EVENTS.has(ev.type) : ev.turnId === turnId;
      if (matches) {
        result.push({
          sessionId: ev.sessionId,
          seq: ev.seq,
          turnId: ev.turnId ?? null,
          type: ev.type as CanonicalEventType,
          payload: ev.payload,
          createdAt: ev.createdAt,
        });
      }
      cursor = ev.seq;
    }
    if (!page.hasMore || page.events[page.events.length - 1]!.seq >= throughSeq) break;
  }
  return result;
}

interface TaskLedgerProjectionOptions {
  kernelDb: KernelDatabase;
  dataClient: SessionDataClient;
  ledgerRepo?: TaskLedgerRepository;
  changeFeed?: {
    get(): SessionChangeFeedService | undefined;
    subscribe(listener: () => void): () => void;
  };
  events: DaemonEventBus;
  instanceId: string;
  ledger: TaskLedgerService;
  owns(session: Session): boolean;
  publish(state: SessionTaskState): void;
  report(error: unknown): void;
}

export function startTaskLedgerProjection(options: TaskLedgerProjectionOptions): () => void {
  const { changeFeed, report } = options;
  let changes = changeFeed?.get();
  let stopProjection: (() => void) | undefined = runProjection(options, changes);
  let disposed = false;
  const unsubscribe = changeFeed?.subscribe(() => {
    if (disposed) return;
    const current = changeFeed.get();
    if (current === changes) return;
    changes = current;
    stopProjection?.();
    stopProjection = undefined;
    // Host notifications occur during service registration and teardown.
    queueMicrotask(() => {
      if (disposed || stopProjection) return;
      try {
        stopProjection = runProjection(options, changes);
      } catch (error) {
        report(error);
      }
    });
  });

  return () => {
    disposed = true;
    unsubscribe?.();
    stopProjection?.();
  };
}

function runProjection(options: TaskLedgerProjectionOptions, changes?: SessionChangeFeedService): () => void {
  const { kernelDb, dataClient, ledgerRepo, events, instanceId, ledger, owns, publish, report } = options;
  const scope = GLOBAL_WORKSPACE_SCOPE;
  const pending = new Set<string>();
  const startupMirrors = new Set<string>();
  const deleted = new Set<string>();
  let currentStreamKey = 'hm.plugin.session-data-default::sqlite-main';
  let changeSeq = changes?.getLatestSeq() ?? 0;
  let seededInitial = false;
  let active = true;
  let running = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  async function seedAllSessions() {
    if (seededInitial) return;
    seededInitial = true;
    for (const provider of dataClient.listActiveProviders()) {
      if (!active) return;
      try {
        const res = await provider.service.listSessions({ includeArchived: true });
        if (!active) return;
        if (res.ok) {
          for (const s of res.value.sessions) {
            pending.add(s.id);
            startupMirrors.add(s.id);
          }
        }
      } catch {
        // Provider may be unavailable
      }
    }
  }

  async function project(id: string) {
    let dto: SessionRecordDto | null = null;
    try {
      dto = await dataClient.getSession(id);
    } catch {
      return;
    }
    if (!active || !dto) return;
    const session = toSessionModel(dto);
    if (!owns(session)) return;
    const rawValue = kernelDb.getPluginStorageValue(scope, instanceId, cursorKey(id));
    const storedStream = kernelDb.getPluginStorageValue(scope, instanceId, streamCursorKey(id));
    let cursor = 0;
    if (typeof storedStream === 'string' && storedStream !== currentStreamKey) {
      cursor = 0;
    } else if (typeof rawValue === 'number') {
      cursor = rawValue;
    } else if (rawValue && typeof rawValue === 'object' && 'seq' in rawValue) {
      const stored = rawValue as { streamKey?: unknown; seq?: unknown };
      if ((!stored.streamKey || stored.streamKey === currentStreamKey) && typeof stored.seq === 'number') {
        cursor = stored.seq;
      }
    }
    if (cursor > session.lastSeq) cursor = 0;
    const records = (await readEventsFromClient(dataClient, id, cursor, session.lastSeq)).filter(
      (event) => event.payload.maintenance !== true,
    );
    if (!active || !kernelDb.isOpen()) return;
    if (records.length === 0) {
      if (rawValue === undefined) {
        ledger.syncSession(session);
        kernelDb.setPluginStorageValue(scope, instanceId, streamCursorKey(id), currentStreamKey);
        kernelDb.setPluginStorageValue(scope, instanceId, cursorKey(id), 0);
      } else if (startupMirrors.has(id) && cursor > 0) {
        ledger.syncSession(session);
      }
      startupMirrors.delete(id);
      return;
    }
    let latestPublishedState: SessionTaskState | undefined;
    let shouldPublish = false;
    // Batch-read all events in (cursor, session.lastSeq] once when projecting multiple turns
    // to avoid O(N^2) rescanning from seq=0 on large histories (e.g. 10k-event sessions).
    const eventsByTurnId = new Map<string, CanonicalEvent[]>();
    if (records.length > 1) {
      let scanCursor = cursor;
      while (scanCursor < session.lastSeq) {
        const page = await dataClient.listEvents({
          sessionId: id,
          afterSeq: scanCursor,
          limit: 1000,
        });
        if (!active) return;
        if (!page.events.length) break;
        for (const ev of page.events) {
          if (ev.seq > session.lastSeq) break;
          if (ev.turnId) {
            let bucket = eventsByTurnId.get(ev.turnId);
            if (!bucket) {
              bucket = [];
              eventsByTurnId.set(ev.turnId, bucket);
            }
            bucket.push({
              sessionId: ev.sessionId,
              seq: ev.seq,
              turnId: ev.turnId,
              type: ev.type as CanonicalEventType,
              payload: ev.payload,
              createdAt: ev.createdAt,
            });
          }
          scanCursor = ev.seq;
        }
        if (!page.hasMore || page.events[page.events.length - 1]!.seq >= session.lastSeq) break;
      }
    }

    for (const event of records) {
      const git = event.turnId && terminalEvents.has(event.type) ? await ledger.readGitChanges(session) : [];
      if (!active || !kernelDb.isOpen()) return;
      const currentDto = await dataClient.getSession(id).catch(() => null);
      if (!active || !currentDto) return;
      const current = toSessionModel(currentDto);
      if (!owns(current) || current.lastSeq < event.seq) return;
      const turnEvents =
        event.turnId && terminalEvents.has(event.type)
          ? (eventsByTurnId.get(event.turnId)?.filter((ev) => ev.seq <= event.seq) ??
            (await readEventsFromClient(dataClient, id, 0, event.seq, event.turnId)))
          : [];
      if (!active || !kernelDb.isOpen()) return;
      const state = kernelDb.runInImmediateTransaction(() => {
        let updated: SessionTaskState | undefined;
        if (event.turnId && terminalEvents.has(event.type)) {
          const harnessId = typeof event.payload.harnessId === 'string' ? event.payload.harnessId : current.harnessId;
          updated = ledger.applyTurnEvents(current, event.turnId, harnessId, turnEvents, git, false);
        } else {
          ledger.syncSession(current);
        }
        kernelDb.setPluginStorageValue(scope, instanceId, streamCursorKey(id), currentStreamKey);
        kernelDb.setPluginStorageValue(scope, instanceId, cursorKey(id), event.seq);
        return updated;
      });
      if (state) {
        ledger.syncSession(current);
        if (event.payload.imported !== true) {
          latestPublishedState = ledger.getOrCreate(current);
          shouldPublish = true;
        }
      }
    }
    if (shouldPublish && latestPublishedState) {
      publish(latestPublishedState);
    }
    startupMirrors.delete(id);
  }

  function schedule(delay = 0) {
    if (!active || running || timer) return;
    timer = setTimeout(() => {
      timer = undefined;
      void drain();
    }, delay);
    timer.unref();
  }

  async function drain() {
    running = true;
    const retry = new Set<string>();
    try {
      await seedAllSessions();
      if (!active) return;
      if (changes) {
        let more = true;
        while (active && more) {
          const page = changes.readCommittedChanges({ afterSeq: changeSeq });
          for (const change of page.changes) {
            if (change.kind === 'delete_session') deleted.add(change.sessionId);
            if (change.kind === 'upsert_session') pending.add(change.sessionId);
            changeSeq = change.changeSeq;
          }
          more = page.hasMore;
        }
      }
      for (const id of deleted) {
        kernelDb.runInImmediateTransaction(() => {
          kernelDb.deletePluginStorageValue(scope, instanceId, cursorKey(id));
          kernelDb.deletePluginStorageValue(scope, instanceId, streamCursorKey(id));
          if (instanceId !== 'core.task-ledger') {
            kernelDb.deletePluginStorageValue(id, instanceId, 'task-state');
          } else {
            ledgerRepo?.deleteTaskState(id);
          }
        });
        deleted.delete(id);
      }
      for (const id of pending) {
        if (!active) break;
        pending.delete(id);
        try {
          await project(id);
        } catch (error) {
          retry.add(id);
          report(error);
        }
      }
    } catch (error) {
      report(error);
    } finally {
      running = false;
      for (const id of retry) pending.add(id);
      if (active) {
        try {
          if (pending.size || deleted.size || (changes && changes.getLatestSeq() > changeSeq)) schedule(1_000);
        } catch (error) {
          report(error);
        }
      }
    }
  }

  const unsubChanges = changes
    ? changes.onCommitted((_latestSeq, ev) => {
        if (ev?.stream) {
          const nextKey = sessionDataStreamKey(ev.stream);
          if (nextKey !== currentStreamKey) {
            currentStreamKey = nextKey;
            changeSeq = 0;
          }
          if (ev.sessionId && ev.kind === 'events_committed') {
            pending.add(ev.sessionId);
          }
        }
        schedule();
      })
    : undefined;
  const unsubDataChannel = dataClient.subscribeChanges(({ payload }) => {
    const kind = typeof payload.kind === 'string' ? payload.kind : '';
    const sessionId = typeof payload.sessionId === 'string' ? payload.sessionId : '';
    if (!sessionId) return;
    if (kind === 'session_deleted') {
      deleted.add(sessionId);
      schedule();
    } else if (kind === 'session_changed' || kind === 'events_committed') {
      pending.add(sessionId);
      schedule();
    }
  });
  const unsubEvents = events.subscribeEvents((event) => {
    if (!terminalEvents.has(event.type) && !syncEvents.has(event.type)) return;
    pending.add(event.sessionId);
    schedule();
  });
  schedule();
  return () => {
    active = false;
    clearTimeout(timer);
    unsubChanges?.();
    unsubDataChannel();
    unsubEvents();
  };
}

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  CanonicalEvent,
  DiscoveredCliSession,
  ForkSessionRequest,
  ForkSessionResult,
  SummaryForkSessionRequest,
  ImportNativeSessionRequest,
  ImportSessionBundleRequest,
  MergeBackRequest,
  MergeBackResult,
  PermissionMode,
  PortableSessionBundleV2,
  ReasoningEffort,
  Session,
  SessionSearchResponse,
  SessionStatus,
  SessionTaskState,
  SideChatContextMeta,
  SideChatMessage,
  SideChatMode,
  SideChatPromoteRequest,
  SideChatRequest,
  TurnBlockRecord,
  Workspace,
} from '@harnessmate/protocol';
import { PortableSessionBundleV2Schema, SummaryForkSessionRequestSchema } from '@harnessmate/protocol';
import type { PublicTurnBlock, SessionCanonicalEventDto, SessionRecordDto, SessionWorkspaceDto } from '@harnessmate/plugin-api';
import type { SearchFtsRepository } from '../plugins/session-search-fts/persistence.js';
import type { SessionDataClient } from './session-data-client.js';
import {
  clearScannerCache,
  findLocalSession,
  listNativeScanners,
  readJsonlHistoryDetailed,
  registerNativeScanner,
  scanLocalCliSessions,
  unregisterNativeScanner,
  type NativeSessionScanner,
} from '../harnesses/history-scanner.js';
import type { HarnessRegistry } from '../harnesses/registry.js';
import { redactHandoffTextSync } from './handoff-redactor.js';
import { isLikelyFilePath, type TaskLedgerService } from './task-ledger-service.js';

export interface SessionExplorerDataPort {
  getSession(sessionId: string): Promise<Session | null>;
  listWorkspaces(): Promise<Workspace[]>;
  getWorkspace(workspaceId: string): Promise<Workspace | null>;
  getWorkspaceByPath(rootPath: string): Promise<Workspace | null>;
  createWorkspace(ws: Workspace): Promise<Workspace>;
  createSession(session: Session): Promise<Session>;
  updateSessionForkMeta(
    sessionId: string,
    meta: { parentSessionId: string | null; forkedFromTurnSeq: number | null; forkMode: 'native' | 'portable' | null },
  ): Promise<void>;
  getEventsAfter(sessionId: string, afterSeq: number, limit?: number): Promise<CanonicalEvent[]>;
  getEventsTail?(sessionId: string, limit: number, beforeSeq?: number): Promise<CanonicalEvent[]>;
  appendEvent(
    sessionId: string,
    type: CanonicalEvent['type'],
    payload: Record<string, unknown>,
    turnId?: string | null,
  ): Promise<CanonicalEvent>;
  listTurnItems(sessionId: string, opts?: { turnId?: string; limit?: number }): Promise<TurnBlockRecord[]>;
  listTurnItemsThrough?(sessionId: string, throughSeq: number): Promise<TurnBlockRecord[]>;
  upsertTurnItem(item: TurnBlockRecord): Promise<void>;
  commitBatch?(
    sessionId: string,
    batch: {
      events?: Array<{ type: CanonicalEvent['type']; turnId?: string | null; payload: Record<string, unknown>; createdAt?: number }>;
      turnItems?: TurnBlockRecord[];
    },
  ): Promise<void>;
  getImportedSession?(
    source: NonNullable<DiscoveredCliSession['source']>,
    nativeSessionId: string,
  ): Promise<Session | null>;
  importSession?(
    session: Session,
    source: NonNullable<DiscoveredCliSession['source']>,
    sourcePath: string | undefined,
    events: Array<Omit<CanonicalEvent, 'sessionId' | 'seq'>>,
  ): Promise<Session>;
  getTaskState(sessionId: string): Promise<SessionTaskState | null>;
  upsertTaskState(state: SessionTaskState): Promise<void>;
  searchSessionFtsV2?(opts: SessionExplorerQueryOptions): { hits: SessionSearchResponse['hits']; fallbackUsed: boolean };
  indexSearchItem?(entry: {
    sessionId: string;
    itemId: string;
    turnId: string | null;
    driverId: string;
    title: string;
    body: string;
  }): void;
  listUnindexedTurnItems?(limit?: number): Array<{
    sessionId: string;
    itemId: string;
    turnId: string | null;
    driverId: string;
    sessionTitle: string;
    textBody: string;
  }>;
}

/** Narrow structural shape matching standalone unit-test compat stores without importing db/sqlite. */
export interface SessionExplorerCompatStore {
  getSession(sessionId: string): Session | null;
  listWorkspaces(): Workspace[];
  getWorkspace(workspaceId: string): Workspace | null;
  getWorkspaceByPath(rootPath: string): Workspace | null;
  createWorkspace(ws: Workspace): Workspace;
  createSession(session: Session): Session;
  updateSessionForkMeta(
    sessionId: string,
    meta: { parentSessionId: string | null; forkedFromTurnSeq: number | null; forkMode: 'native' | 'portable' | null },
  ): void;
  getEventsAfter(sessionId: string, afterSeq: number, limit?: number): CanonicalEvent[];
  appendEvent(
    sessionId: string,
    type: CanonicalEvent['type'],
    payload: Record<string, unknown>,
    turnId?: string | null,
  ): CanonicalEvent;
  listTurnItems(sessionId: string, opts?: { turnId?: string; limit?: number }): TurnBlockRecord[];
  upsertTurnItem(item: TurnBlockRecord): void;
  getImportedSession?(
    source: NonNullable<DiscoveredCliSession['source']>,
    nativeSessionId: string,
  ): Session | null;
  importSession?(
    session: Session,
    source: NonNullable<DiscoveredCliSession['source']>,
    sourcePath: string | undefined,
    events: Array<Omit<CanonicalEvent, 'sessionId' | 'seq'>>,
  ): Session;
  getTaskState(sessionId: string): SessionTaskState | null;
  upsertTaskState(state: SessionTaskState): void;
  searchSessionFtsV2?(opts: SessionExplorerQueryOptions): { hits: SessionSearchResponse['hits']; fallbackUsed: boolean };
  indexSearchItem?(entry: {
    sessionId: string;
    itemId: string;
    turnId: string | null;
    driverId: string;
    title: string;
    body: string;
  }): void;
  listUnindexedTurnItems?(limit?: number): Array<{
    sessionId: string;
    itemId: string;
    turnId: string | null;
    driverId: string;
    sessionTitle: string;
    textBody: string;
  }>;
}

function dtoToWorkspace(dto: SessionWorkspaceDto): Workspace {
  return {
    id: dto.id,
    name: dto.name,
    rootPath: dto.rootPath,
    isGitRepo: dto.isGitRepo,
    gitBranch: dto.gitBranch ?? null,
    createdAt: dto.createdAt,
  };
}

function dtoToSession(dto: SessionRecordDto): Session {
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

function dtoToEvent(dto: SessionCanonicalEventDto): CanonicalEvent {
  return {
    sessionId: dto.sessionId,
    seq: dto.seq,
    turnId: dto.turnId,
    type: dto.type as CanonicalEvent['type'],
    payload: dto.payload,
    createdAt: dto.createdAt,
  };
}

function dtoToTurnBlock(dto: PublicTurnBlock): TurnBlockRecord {
  return {
    itemId: dto.itemId,
    schemaVersion: 2,
    sessionId: dto.sessionId,
    turnId: dto.turnId,
    seq: dto.seq,
    instanceId: dto.instanceId,
    driverId: dto.driverId,
    blockType: dto.blockType as TurnBlockRecord['blockType'],
    status: dto.status as TurnBlockRecord['status'],
    title: dto.title,
    textBody: dto.textBody,
    payload: dto.payload,
    outputOmitted: dto.outputOmitted,
    omittedBytes: dto.omittedBytes,
    createdAt: dto.createdAt,
    updatedAt: dto.updatedAt,
  };
}

function turnBlockToDto(item: TurnBlockRecord): PublicTurnBlock {
  return {
    itemId: item.itemId,
    schemaVersion: item.schemaVersion,
    sessionId: item.sessionId,
    turnId: item.turnId,
    seq: item.seq,
    instanceId: item.instanceId,
    driverId: item.driverId,
    blockType: item.blockType,
    status: item.status,
    title: item.title,
    textBody: item.textBody,
    payload: item.payload,
    outputOmitted: item.outputOmitted,
    omittedBytes: item.omittedBytes,
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
  };
}

export function createSessionExplorerDataPortFromClient(
  dataClient: SessionDataClient,
  getTaskLedger?: () => TaskLedgerService | undefined,
): SessionExplorerDataPort {
  return {
    async getSession(sessionId) {
      const dto = await dataClient.getSession(sessionId);
      return dto ? dtoToSession(dto) : null;
    },
    async listWorkspaces() {
      const list = await dataClient.listAllWorkspaces();
      return list.map(dtoToWorkspace);
    },
    async getWorkspace(workspaceId) {
      const dto = await dataClient.getWorkspace(workspaceId);
      return dto ? dtoToWorkspace(dto) : null;
    },
    async getWorkspaceByPath(rootPath) {
      const dto = await dataClient.getWorkspaceByPath(rootPath).catch(() => null);
      return dto ? dtoToWorkspace(dto) : null;
    },
    async createWorkspace(ws) {
      const res = await dataClient.createWorkspace({
        id: ws.id,
        name: ws.name,
        rootPath: ws.rootPath,
        isGitRepo: ws.isGitRepo,
        gitBranch: ws.gitBranch ?? null,
        createdAt: ws.createdAt,
      });
      return dtoToWorkspace(res.workspace);
    },
    async createSession(session) {
      const res = await dataClient.createSession({
        session: {
          id: session.id,
          workspaceId: session.workspaceId,
          harnessId: session.harnessId,
          harnessKind: session.harnessKind,
          nativeSessionId: session.nativeSessionId,
          parentSessionId: session.parentSessionId ?? null,
          forkedFromTurnSeq: session.forkedFromTurnSeq ?? null,
          forkMode:
            session.forkMode === 'native'
              ? 'clean_fork'
              : session.forkMode === 'portable'
                ? 'with_context'
                : null,
          importMode: session.importMode ?? null,
          importSource: session.importSource ?? null,
          participatingHarnesses: session.participatingHarnesses,
          contextSyncMode: session.contextSyncMode,
          cwd: session.cwd,
          worktreeBranch: session.worktreeBranch ?? null,
          title: session.title,
          status: session.status,
          model: session.model,
          actualModel: session.actualModel ?? null,
          modelReroutedReason: session.modelReroutedReason ?? null,
          reasoningEffort: session.reasoningEffort ?? null,
          permissionMode: session.permissionMode,
          createdAt: session.createdAt,
          updatedAt: session.updatedAt,
        },
      });
      return dtoToSession(res.session);
    },
    async updateSessionForkMeta(sessionId, meta) {
      await dataClient.updateSessionForkMeta({
        sessionId,
        parentSessionId: meta.parentSessionId,
        forkedFromTurnSeq: meta.forkedFromTurnSeq,
        forkMode:
          meta.forkMode === 'native'
            ? 'clean_fork'
            : meta.forkMode === 'portable'
              ? 'with_context'
              : null,
      });
    },
    async getEventsAfter(sessionId, afterSeq, limit = 2000) {
      const out: CanonicalEvent[] = [];
      let cursor = afterSeq;
      while (out.length < limit) {
        const pageLimit = Math.min(1000, limit - out.length);
        const page = await dataClient.listEvents({ sessionId, afterSeq: cursor, limit: pageLimit });
        if (page.events.length === 0) break;
        for (const ev of page.events) {
          out.push(dtoToEvent(ev));
        }
        const lastSeq = page.events[page.events.length - 1]!.seq;
        if (!page.hasMore || lastSeq <= cursor) break;
        cursor = lastSeq;
      }
      return out;
    },
    async getEventsTail(sessionId, limit, beforeSeq) {
      const page = await dataClient.listEvents({
        sessionId,
        tail: true,
        limit,
        ...(beforeSeq !== undefined ? { beforeSeq } : {}),
      });
      return page.events.map(dtoToEvent);
    },
    async appendEvent(sessionId, type, payload, turnId = null) {
      const ev = await dataClient.appendEvent({ sessionId, type, payload, turnId });
      return dtoToEvent(ev);
    },
    async listTurnItems(sessionId, opts) {
      const res = await dataClient.listTurnItems({ sessionId, turnId: opts?.turnId, limit: opts?.limit });
      return res.items.map(dtoToTurnBlock);
    },
    async listTurnItemsThrough(sessionId, throughSeq) {
      const items: TurnBlockRecord[] = [];
      let afterSeq: number | undefined;
      let afterItemId: string | undefined;
      while (true) {
        const page = await dataClient.listTurnItems({ sessionId, afterSeq, afterItemId, limit: 500 });
        let previousSeq = afterSeq;
        let previousId = afterItemId;
        for (const item of page.items) {
          if (previousSeq !== undefined && (item.seq < previousSeq ||
              (item.seq === previousSeq && previousId !== undefined &&
               Buffer.compare(Buffer.from(item.itemId), Buffer.from(previousId)) <= 0))) {
            throw new Error('Session data provider did not advance its turn item cursor');
          }
          previousSeq = item.seq;
          previousId = item.itemId;
          if (item.seq > throughSeq) return items;
          items.push(dtoToTurnBlock(item));
        }
        if (page.nextSeq == null) return items;
        const last = page.items.at(-1);
        if (!last || page.nextSeq !== last.seq || !page.nextItemId || page.nextItemId !== last.itemId) {
          throw new Error('Session data provider does not supply a complete turn item cursor');
        }
        afterSeq = page.nextSeq;
        afterItemId = page.nextItemId;
      }
    },
    async upsertTurnItem(item) {
      await dataClient.upsertTurnItem(turnBlockToDto(item));
    },
    async commitBatch(sessionId, batch) {
      await dataClient.commitBatch({
        sessionId,
        events: batch.events?.map((ev) => ({
          type: ev.type,
          turnId: ev.turnId ?? null,
          payload: ev.payload,
          createdAt: ev.createdAt,
        })),
        turnItems: batch.turnItems?.map(turnBlockToDto),
      });
    },
    async getImportedSession(source, nativeSessionId) {
      const all = await dataClient.listAllSessions({ includeArchived: true }).catch(() => []);
      const hit = all.find((s) => s.importSource === source && s.nativeSessionId === nativeSessionId);
      return hit ? dtoToSession(hit) : null;
    },
    async getTaskState(sessionId) {
      return getTaskLedger?.()?.get(sessionId) ?? null;
    },
    async upsertTaskState(state) {
      const ledger = getTaskLedger?.();
      if (!ledger) return;
      ledger.upsertRaw(state);
    },
  };
}

function normalizeExplorerDataPort(
  input: SessionExplorerDataPort | SessionExplorerCompatStore,
): SessionExplorerDataPort {
  const probe = input as SessionExplorerDataPort & SessionExplorerCompatStore;
  return {
    getSession: async (id) => await probe.getSession(id),
    listWorkspaces: async () => await probe.listWorkspaces(),
    getWorkspace: async (id) => await probe.getWorkspace(id),
    getWorkspaceByPath: async (p) => await probe.getWorkspaceByPath(p),
    createWorkspace: async (ws) => await probe.createWorkspace(ws),
    createSession: async (s) => await probe.createSession(s),
    updateSessionForkMeta: async (id, meta) => { await probe.updateSessionForkMeta(id, meta); },
    getEventsAfter: async (id, afterSeq, limit) => await probe.getEventsAfter(id, afterSeq, limit),
    getEventsTail: probe.getEventsTail
      ? async (id, limit, beforeSeq) => await probe.getEventsTail!(id, limit, beforeSeq)
      : undefined,
    appendEvent: async (id, type, payload, turnId) => await probe.appendEvent(id, type, payload, turnId),
    listTurnItems: async (id, opts) => await probe.listTurnItems(id, opts),
    listTurnItemsThrough: probe.listTurnItemsThrough?.bind(probe),
    upsertTurnItem: async (item) => { await probe.upsertTurnItem(item); },
    commitBatch: probe.commitBatch ? (id, batch) => probe.commitBatch!(id, batch) : undefined,
    getImportedSession: probe.getImportedSession
      ? async (source, nativeSessionId) => await probe.getImportedSession!(source, nativeSessionId)
      : undefined,
    importSession: probe.importSession
      ? async (session, source, sourcePath, events) => await probe.importSession!(session, source, sourcePath, events)
      : undefined,
    getTaskState: async (id) => await probe.getTaskState(id),
    upsertTaskState: async (state) => { await probe.upsertTaskState(state); },
    searchSessionFtsV2: probe.searchSessionFtsV2?.bind(probe),
    indexSearchItem: probe.indexSearchItem?.bind(probe),
    listUnindexedTurnItems: probe.listUnindexedTurnItems?.bind(probe),
  };
}

export interface SessionExplorerQueryOptions {
  q: string;
  workspaceId?: string;
  driverId?: string;
  fromTs?: number;
  toTs?: number;
  limit?: number;
  offset?: number;
  forceLikeFallback?: boolean;
}

export interface SideChatModelHookOptions {
  userText: string;
  priorSideTurns: readonly SideChatMessage[];
  reasoningEffort?: ReasoningEffort | null;
  contextMeta: SideChatContextMeta;
}

export interface SideChatModelHookResult {
  text: string | null;
  mode?: SideChatMode;
  model?: string | null;
  reasoningEffort?: ReasoningEffort | null;
}

export interface SideChatStorePort {
  get(sessionId: string): SideChatMessage[];
  set(sessionId: string, messages: SideChatMessage[]): void;
  delete(sessionId: string): void;
}

export interface SessionExplorerHooks {
  emitCanonical(
    sessionId: string,
    type: CanonicalEvent['type'],
    payload: Record<string, unknown>,
    turnId?: string | null,
  ): CanonicalEvent | Promise<CanonicalEvent>;
  createSession(req: {
    workspaceId: string;
    harnessId?: string;
    title?: string;
    model?: string | null;
    reasoningEffort?: Session['reasoningEffort'];
    permissionMode: Session['permissionMode'];
    nativeSessionId?: string | null;
    createWorktree?: boolean;
    worktreeBranch?: string;
    contextSyncMode?: Session['contextSyncMode'];
  }): Promise<Session>;
  addWorkspace(rootPath: string, name?: string): Promise<{ id: string; rootPath: string; name: string }>;
  deleteSession?: (sessionId: string) => Promise<boolean>;
  tryNativeFork?: (session: Session, fromTurnSeq?: number, explicitBoundary?: boolean) => Promise<string | null>;
  getTaskLedger?: () => TaskLedgerService | undefined;
  sideChatStore?: SideChatStorePort;
  askSideChatModel?: (
    session: Session,
    prompt: string,
    harnessId?: string,
    model?: string | null,
    options?: SideChatModelHookOptions,
  ) => Promise<string | SideChatModelHookResult | null>;
  onSessionImported?: (session: Session, meta: Record<string, unknown>) => void;
}

const SECRET_RECEIPT_TEXT = '已安全提供凭据（内容已隐藏）';

/**
 * Redacts personal home paths (Windows `C:\Users\<user>\...`, macOS `/Users/<user>/...`, Linux `/home/<user>/...`)
 * in addition to secret tokens via `redactHandoffTextSync`.
 */
export function redactExportText(
  text: string,
  extraRoots?: readonly string[],
): {
  text: string;
  redactedCount: number;
  categories: string[];
} {
  if (!text) return { text, redactedCount: 0, categories: [] };
  const secretPass = redactHandoffTextSync(text);
  let out = secretPass.text;
  let count = secretPass.redactedCount;
  const categories = new Set<string>(secretPass.categories);

  const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

  if (extraRoots && extraRoots.length > 0) {
    for (const rawRoot of extraRoots) {
      const normalized = rawRoot.trim().replace(/[\\/]+$/, '');
      if (normalized.length < 4) continue;
      const forward = normalized.replace(/\\/g, '/');
      const backward = normalized.replace(/\//g, '\\');
      const variants = [...new Set([
        `/${forward}`,
        forward,
        backward,
      ])].sort((a, b) => b.length - a.length);
      for (const variant of variants) {
        const re = new RegExp(escapeRe(variant), 'gi');
        let matched = 0;
        out = out.replace(re, () => {
          matched += 1;
          return '<WORKSPACE>';
        });
        if (matched > 0) {
          count += matched;
          categories.add('workspace_path');
        }
      }
    }
  }

  const pathPatterns: RegExp[] = [
    /\/?[A-Za-z]:\\Users\\[^\\/\s"'`<>|]+/g,
    /\/?[A-Za-z]:\/Users\/[^\\/\s"'`<>|]+/g,
    /\/Users\/[^/\s"'`<>|]+/g,
    /\/home\/[^/\s"'`<>|]+/g,
  ];
  const homeDir = os.homedir();
  if (homeDir && homeDir.length >= 4) {
    const fwdHome = homeDir.replace(/\\/g, '/');
    pathPatterns.unshift(
      new RegExp(escapeRe(`/${fwdHome}`), 'gi'),
      new RegExp(escapeRe(fwdHome), 'gi'),
      new RegExp(escapeRe(homeDir), 'gi'),
    );
  }

  for (const pattern of pathPatterns) {
    pattern.lastIndex = 0;
    let matched = 0;
    out = out.replace(pattern, () => {
      matched += 1;
      return '<USER_HOME>';
    });
    if (matched > 0) {
      count += matched;
      categories.add('user_home_path');
    }
  }

  return { text: out, redactedCount: count, categories: [...categories] };
}

function redactUnknownDeep(
  value: unknown,
  stats: { count: number; categories: Set<string> },
  extraRoots?: readonly string[],
): unknown {
  if (typeof value === 'string') {
    const res = redactExportText(value, extraRoots);
    stats.count += res.redactedCount;
    for (const c of res.categories) stats.categories.add(c);
    return res.text;
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactUnknownDeep(item, stats, extraRoots));
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      // Never export any accidental secret value key
      if (/^secretValue$/i.test(k)) {
        out[k] = '[REDACTED:secret_request]';
        stats.count += 1;
        stats.categories.add('secret_request');
        continue;
      }
      out[k] = redactUnknownDeep(v, stats, extraRoots);
    }
    return out;
  }
  return value;
}

function scrubSecretPayload(payload: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(payload)) {
    if (/secretValue/i.test(k)) continue;
    if (k === 'approval' && v && typeof v === 'object') {
      const appr = { ...(v as Record<string, unknown>) };
      if (appr.kind === 'secret_request') {
        appr.comment = null;
        appr.input = {};
      }
      out[k] = appr;
    } else {
      out[k] = v;
    }
  }
  return out;
}

export class SessionExplorerService {
  private readonly sideChats = new Map<string, SideChatMessage[]>();
  private readonly indexQueue: Array<{
    sessionId: string;
    itemId: string;
    turnId: string | null;
    driverId: string;
    title: string;
    body: string;
  }> = [];
  private indexFlushScheduled = false;
  private backfillRunning = false;
  private disposed = false;

  private readonly data: SessionExplorerDataPort;

  constructor(
    dataPort: SessionExplorerDataPort | SessionExplorerCompatStore,
    private readonly registry: HarnessRegistry,
    private hooks?: SessionExplorerHooks,
  ) {
    this.data = normalizeExplorerDataPort(dataPort);
  }

  attachHooks(hooks: SessionExplorerHooks): void {
    this.hooks = hooks;
  }

  dispose(): void {
    this.disposed = true;
    this.indexQueue.length = 0;
  }

  // ── FTS5 Global Search & Low-Priority Async Indexing ─────────────────

  private searchRepo?: SearchFtsRepository;
  private dataClient?: SessionDataClient;

  attachSearchDeps(deps: { searchRepo?: SearchFtsRepository; dataClient?: SessionDataClient }): void {
    this.searchRepo = deps.searchRepo;
    this.dataClient = deps.dataClient;
  }

  query(opts: SessionExplorerQueryOptions): SessionSearchResponse {
    const start = Date.now();
    if (this.searchRepo) {
      const { hits, fallbackUsed } = this.searchRepo.searchSessionFtsV2(opts);
      return { hits, fallbackUsed, tookMs: Math.max(0, Date.now() - start) };
    }
    if (!this.data.searchSessionFtsV2) {
      return { hits: [], fallbackUsed: false, tookMs: Math.max(0, Date.now() - start) };
    }
    const { hits, fallbackUsed } = this.data.searchSessionFtsV2(opts);
    return {
      hits,
      fallbackUsed,
      tookMs: Math.max(0, Date.now() - start),
    };
  }

  /**
   * Queues an item for asynchronous FTS5 indexing on the next tick so hot streaming paths
   * (`*.delta`) and turn completion are never blocked by synchronous FTS writes.
   */
  enqueueIndexItem(entry: {
    sessionId: string;
    itemId: string;
    turnId: string | null;
    driverId: string;
    title: string;
    body: string;
  }): void {
    if (!entry.body.trim()) return;
    this.indexQueue.push(entry);
    if (!this.indexFlushScheduled && !this.disposed) {
      this.indexFlushScheduled = true;
      setImmediate(() => this.flushIndexQueue());
    }
  }

  flushIndexQueue(): number {
    this.indexFlushScheduled = false;
    let indexed = 0;
    const indexFn = this.searchRepo
      ? (entry: { sessionId: string; itemId: string; turnId: string | null; driverId: string; title: string; body: string }) =>
          this.searchRepo!.indexSearchItem(entry)
      : this.data.indexSearchItem;
    if (!indexFn) {
      this.indexQueue.length = 0;
      return 0;
    }
    while (this.indexQueue.length > 0 && !this.disposed) {
      const batch = this.indexQueue.splice(0, 20);
      for (const item of batch) {
        try {
          indexFn(item);
          indexed += 1;
        } catch {
          // FTS indexing errors are isolated
        }
      }
      if (this.indexQueue.length > 0) {
        this.indexFlushScheduled = true;
        setImmediate(() => this.flushIndexQueue());
        break;
      }
    }
    return indexed;
  }

  async indexSessionTurn(sessionId: string, turnId: string): Promise<number> {
    const session = await this.data.getSession(sessionId);
    if (!session) return 0;
    const items = await this.data.listTurnItems(sessionId, { turnId, limit: 100 });
    let queued = 0;
    for (const item of items) {
      if (item.blockType === 'secret_request') continue;
      if (
        item.blockType === 'runtime_request' &&
        (item.payload as { kind?: string })?.kind === 'secret_request'
      ) {
        continue;
      }
      const text = item.textBody?.trim();
      if (!text) continue;
      this.enqueueIndexItem({
        sessionId: session.id,
        itemId: item.itemId,
        turnId: item.turnId,
        driverId: item.driverId,
        title: session.title,
        body: text,
      });
      queued += 1;
    }
    return queued;
  }

  /**
   * Background low-priority backfill: indexes lagging `session_turn_items` in batches of 20,
   * yielding the event loop between batches so startup and active turns are never blocked.
   */
  async rebuildBacklogIndex(batchSize = 20): Promise<{ indexedCount: number }> {
    if (this.backfillRunning || this.disposed) {
      return { indexedCount: 0 };
    }
    if (this.searchRepo && this.dataClient) {
      this.backfillRunning = true;
      let totalIndexed = 0;
      try {
        for (const provider of this.dataClient.listActiveProviders()) {
          let cursor: string | undefined;
          let snapshotId: string | undefined;
          while (!this.disposed) {
            const res = await provider.service
              .readSearchSnapshot({ snapshotId, cursor, limit: Math.max(20, batchSize) })
              .catch(() => null);
            if (!res?.ok) break;
            snapshotId = res.value.snapshotId;
            for (const item of res.value.items) {
              if (!item.textBody?.trim()) continue;
              if (item.blockType === 'secret_request') continue;
              try {
                this.searchRepo.indexSearchItem({
                  sessionId: item.sessionId,
                  itemId: item.itemId,
                  turnId: item.turnId || null,
                  driverId: item.driverId,
                  title: item.sessionTitle,
                  body: item.textBody,
                });
                totalIndexed += 1;
              } catch {
                // ignore single row
              }
            }
            if (!res.value.nextCursor) break;
            cursor = res.value.nextCursor;
            await new Promise<void>((resolve) => setImmediate(resolve));
          }
        }
      } finally {
        this.backfillRunning = false;
      }
      return { indexedCount: totalIndexed };
    }
    const listUnindexed = this.data.listUnindexedTurnItems;
    const indexFn = this.data.indexSearchItem;
    if (!listUnindexed || !indexFn) {
      return { indexedCount: 0 };
    }
    this.backfillRunning = true;
    let totalIndexed = 0;
    try {
      while (!this.disposed) {
        const missing = listUnindexed(batchSize);
        if (missing.length === 0) break;
        for (const item of missing) {
          try {
            indexFn({
              sessionId: item.sessionId,
              itemId: item.itemId,
              turnId: item.turnId,
              driverId: item.driverId,
              title: item.sessionTitle,
              body: item.textBody,
            });
            totalIndexed += 1;
          } catch {
            // ignore corrupt single row
          }
        }
        // Yield event loop between batches
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
    } finally {
      this.backfillRunning = false;
    }
    return { indexedCount: totalIndexed };
  }

  // ── External CLI Discovery, Custom Scanners & Safe Import ────────────

  registerScanner(scanner: NativeSessionScanner): () => void {
    return registerNativeScanner(scanner);
  }

  unregisterScanner(scannerId: string): boolean {
    return unregisterNativeScanner(scannerId);
  }

  listScanners(): NativeSessionScanner[] {
    return listNativeScanners();
  }

  async discoverExternal(opts?: {
    limit?: number;
    forceRefresh?: boolean;
  }): Promise<{ sessions: DiscoveredCliSession[]; hasMore: boolean }> {
    const limit = Math.min(1000, Math.max(1, opts?.limit ?? 20));
    if (opts?.forceRefresh) clearScannerCache();
    const found = await scanLocalCliSessions(limit + 1, { forceRefresh: opts?.forceRefresh });
    const counts = new Map<string, number>();
    const filtered = found.filter((item) => {
      const source = item.scannerId ?? item.source ?? item.harnessKind;
      const count = (counts.get(source) ?? 0) + 1;
      counts.set(source, count);
      return count <= limit;
    });
    const sessions = await Promise.all(
      filtered.map(async (item) => {
        const imported =
          item.source && this.data.getImportedSession
            ? await this.data.getImportedSession(item.source, item.nativeSessionId)
            : null;
        return {
          ...item,
          alreadyImportedSessionId: imported?.id ?? null,
        };
      }),
    );
    return {
      sessions,
      hasMore: limit < 1000 && found.length > sessions.length,
    };
  }

  async importExternal(
    req: ImportNativeSessionRequest,
    resolvedNative?: DiscoveredCliSession,
  ): Promise<{
    session: Session;
    partial: boolean;
    lockWarning?: string;
    mode: 'mirror' | 'attach';
  }> {
    const mode = req.mode ?? 'attach';
    if (mode === 'attach' && this.data.getImportedSession) {
      const existing = await this.data.getImportedSession(req.source, req.nativeSessionId);
      if (existing) {
        return { session: existing, partial: false, mode };
      }
    }

    const kind =
      resolvedNative?.harnessKind ??
      (req.source.startsWith('codex_')
        ? 'codex'
        : req.source.startsWith('agy_')
          ? 'agy'
          : req.source.startsWith('claude_')
            ? 'claude'
            : 'acp');

    const native =
      resolvedNative ?? (await findLocalSession(kind, req.nativeSessionId, req.source, req.scannerId));
    if (!native) {
      throw new Error('找不到此原生会话');
    }

    const fallbackWs = req.workspaceId ? await this.data.getWorkspace(req.workspaceId) : null;
    let hasLocalCwd = false;
    if (native.cwd && path.isAbsolute(native.cwd)) {
      try {
        hasLocalCwd = fs.statSync(native.cwd, { throwIfNoEntry: false })?.isDirectory() ?? false;
      } catch {
        hasLocalCwd = false;
      }
    }
    const cwd = hasLocalCwd ? native.cwd! : fallbackWs?.rootPath;
    if (!cwd) throw new Error('原工作目录不可用，请选择一个本地工作区');

    const sameKind = this.registry.get(native.harnessKind);
    const matching = sameKind?.kind === native.harnessKind ? sameKind : undefined;
    if (mode === 'attach' && !matching) {
      throw new Error(`无法接管原生会话：未注册 ${native.harnessKind} 驱动。请安装对应驱动或选择镜像导入。`);
    }
    const adapter = matching ?? this.registry.listAdapters()[0];
    if (!adapter) throw new Error('原生会话对应的 Harness 尚未注册');

    const readRes = await readJsonlHistoryDetailed(native);
    if (!readRes.messages.some((m) => m.text.trim())) {
      throw new Error('此会话没有可导入的文本消息');
    }

    const workspace = hasLocalCwd
      ? await (this.hooks
          ? this.hooks.addWorkspace(cwd)
          : (async () =>
              (await this.data.getWorkspaceByPath(cwd)) ??
              (await this.data.createWorkspace({
                id: `ws_${crypto.randomBytes(6).toString('hex')}`,
                name: path.basename(cwd) || cwd,
                rootPath: cwd,
                isGitRepo: false,
                gitBranch: null,
                createdAt: Date.now(),
              })))())
      : fallbackWs!;

    const now = Date.now();
    const sessionId = `sess_${crypto.randomBytes(6).toString('hex')}`;
    const lockWarning =
      mode === 'attach' && readRes.fileLockedWarning
        ? '检测到该原生会话文件刚刚被外部 CLI 写入，接管续跑可能触发并发写入竞争，建议先确认外部终端已退出或改用只读镜像模式。'
        : undefined;

    const sessionDraft: Session = {
      id: sessionId,
      workspaceId: workspace.id,
      harnessId: adapter.id,
      harnessKind: adapter.kind,
      nativeSessionId: mode === 'attach' ? native.nativeSessionId : null,
      importMode: mode,
      importSource: native.scannerId ?? native.source ?? req.source,
      participatingHarnesses: [adapter.id],
      contextSyncMode: 'auto',
      cwd: workspace.rootPath,
      worktreeBranch: null,
      title: mode === 'mirror' ? `[镜像] ${native.title}` : native.title,
      status: 'idle',
      model: null,
      actualModel: null,
      modelReroutedReason: null,
      reasoningEffort: null,
      permissionMode: 'manual',
      lastSeq: 0,
      usage: null,
      pendingApprovalCount: 0,
      createdAt: now,
      updatedAt: now,
    };

    const attribution = {
      harnessId: adapter.id,
      harnessKind: adapter.kind,
      imported: true,
      importMode: mode,
      originalNativeSessionId: native.nativeSessionId,
    };
    const events: Array<Omit<CanonicalEvent, 'sessionId' | 'seq'>> = [];
    const itemsToPersist: Array<Omit<TurnBlockRecord, 'sessionId'>> = [];

    let user: { text: string; timestamp?: number } | undefined;
    let assistant: string[] = [];
    let assistantTs: number | undefined;
    let turn = 0;

    const flush = () => {
      if (!user && !assistant.length) return;
      const turnId = `import_${++turn}`;
      const createdAt = user?.timestamp || assistantTs || native.updatedAt || now;
      if (user) {
        events.push({
          type: 'message.user',
          turnId,
          createdAt,
          payload: { ...attribution, text: user.text },
        });
        itemsToPersist.push({
          itemId: `${sessionId}:${turnId}:user`,
          seq: events.length,
          schemaVersion: 2,
          turnId,
          instanceId: adapter.id,
          driverId: adapter.kind,
          blockType: 'user_message',
          status: 'completed',
          title: 'User',
          textBody: user.text,
          payload: { imported: true },
          outputOmitted: false,
          omittedBytes: 0,
          createdAt,
          updatedAt: createdAt,
        });
      }
      if (assistant.length) {
        const joined = assistant.join('\n\n');
        const ts = assistantTs || createdAt;
        events.push({
          type: 'message.assistant.completed',
          turnId,
          createdAt: ts,
          payload: { ...attribution, text: joined },
        });
        itemsToPersist.push({
          itemId: `${sessionId}:${turnId}:assistant`,
          seq: events.length,
          schemaVersion: 2,
          turnId,
          instanceId: adapter.id,
          driverId: adapter.kind,
          blockType: 'assistant_text',
          status: 'completed',
          title: 'Assistant',
          textBody: joined,
          payload: { imported: true },
          outputOmitted: false,
          omittedBytes: 0,
          createdAt: ts,
          updatedAt: ts,
        });
      }
      events.push({
        type: 'turn.completed',
        turnId,
        createdAt: assistantTs || createdAt,
        payload: { ...attribution, stopReason: 'imported_history' },
      });
      user = undefined;
      assistant = [];
      assistantTs = undefined;
    };

    for (const msg of readRes.messages) {
      if (!msg.text.trim()) continue;
      if (msg.role === 'user') {
        flush();
        user = msg;
      } else {
        assistant.push(msg.text);
        assistantTs = msg.timestamp || assistantTs;
      }
    }
    flush();

    let created: Session;
    if (mode === 'attach' && this.data.importSession) {
      created = await this.data.importSession(sessionDraft, req.source, native.sourcePath, events);
    } else {
      created = await this.data.createSession(sessionDraft);
      if (this.data.commitBatch) {
        if (events.length > 0) {
          await this.data.commitBatch(created.id, { events });
        }
      } else {
        for (const ev of events) {
          await this.data.appendEvent(created.id, ev.type, ev.payload, ev.turnId);
        }
      }
      created = (await this.data.getSession(created.id)) ?? created;
    }

    // Materialize TurnBlocks + FTS5 index
    const materializedRecords: TurnBlockRecord[] = [];
    for (const item of itemsToPersist) {
      const record: TurnBlockRecord = {
        ...item,
        sessionId: created.id,
      };
      materializedRecords.push(record);
      this.enqueueIndexItem({
        sessionId: created.id,
        itemId: record.itemId,
        turnId: record.turnId,
        driverId: record.driverId,
        title: created.title,
        body: record.textBody,
      });
    }

    if (readRes.partial || lockWarning) {
      const noticeParts: string[] = [];
      if (readRes.partial) {
        noticeParts.push(
          `外部历史文件存在截断或半截尾行（原因: ${readRes.truncatedReason ?? 'partial'}），已容错跳过并导入 ${readRes.messages.length} 条消息。`,
        );
      }
      if (lockWarning) noticeParts.push(lockWarning);
      const noticeText = noticeParts.join(' ');
      materializedRecords.push({
        itemId: `${created.id}:import_notice`,
        schemaVersion: 2,
        sessionId: created.id,
        turnId: 'import_notice',
        seq: Math.max(1, created.lastSeq),
        instanceId: adapter.id,
        driverId: adapter.kind,
        blockType: 'system_notice',
        status: 'completed',
        title: '导入提示',
        textBody: noticeText,
        payload: { partial: readRes.partial, truncatedReason: readRes.truncatedReason ?? null, lockWarning: lockWarning ?? null },
        outputOmitted: false,
        omittedBytes: 0,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      });
    }

    if (materializedRecords.length > 0) {
      if (this.data.commitBatch) {
        await this.data.commitBatch(created.id, { turnItems: materializedRecords });
      } else {
        for (const record of materializedRecords) {
          await this.data.upsertTurnItem(record);
        }
      }
    }

    this.hooks?.onSessionImported?.(created, {
      source: req.source,
      scannerId: native.scannerId ?? req.scannerId ?? req.source,
      originalNativeSessionId: native.nativeSessionId,
      mode,
      partial: readRes.partial,
      messageCount: readRes.messages.length,
    });

    return {
      session: (await this.data.getSession(created.id)) ?? created,
      partial: readRes.partial,
      lockWarning,
      mode,
    };
  }

  private async readEventsThrough(sessionId: string, throughSeq: number): Promise<CanonicalEvent[]> {
    const events: CanonicalEvent[] = [];
    let cursor = 0;
    while (cursor < throughSeq) {
      const page = await this.data.getEventsAfter(sessionId, cursor, 1000);
      if (page.length === 0) {
        throw new Error(`Session history ended at sequence ${cursor} before ${throughSeq}`);
      }
      for (const event of page) {
        if (event.seq <= cursor) throw new Error('Session data provider did not advance its event cursor');
        if (event.seq > throughSeq) return events;
        events.push(event);
        cursor = event.seq;
      }
    }
    return events;
  }

  private async readTurnItemsThrough(sessionId: string, throughSeq: number): Promise<TurnBlockRecord[]> {
    if (this.data.listTurnItemsThrough) return this.data.listTurnItemsThrough(sessionId, throughSeq);
    // Old in-process data stores have no keyset cursor. Do not silently claim
    // the result is complete if their capped read may have dropped items.
    const items = await this.data.listTurnItems(sessionId, { limit: 2000 });
    if (items.length >= 2000) throw new Error('Session data provider cannot paginate this conversation');
    return items.filter((item) => item.seq <= throughSeq);
  }

  // ── Session Fork & Merge Back ────────────────────────────────────────

  async forkSessionFromSummary(sessionId: string, request: SummaryForkSessionRequest): Promise<ForkSessionResult> {
    const req = SummaryForkSessionRequestSchema.parse(request);
    const source = await this.data.getSession(sessionId);
    if (!source) throw new Error('未找到来源会话。');
    // Never silently widen a worktree's working directory to its workspace root.
    if (source.worktreeBranch) throw new Error('独立工作树会话暂不支持摘要分叉。');
    const hooks = this.hooks;
    if (!hooks?.deleteSession) throw new Error('摘要分叉暂不可用。');

    const summary = redactExportText(req.summary).text;
    const notice = '已创建独立会话，只带入你提供的摘要。未复制聊天、附件、工具记录或任务账本，也未启动引擎。';
    const created = await hooks.createSession({
      workspaceId: source.workspaceId,
      harnessId: req.targetHarnessId ?? source.harnessId,
      title: req.title ?? `摘要分支 · ${source.title}`.slice(0,160),
      permissionMode: source.permissionMode === 'plan' ? 'plan' : 'manual',
      nativeSessionId: null,
      createWorktree: false,
      contextSyncMode: 'delta_only',
    });

    try {
      await this.data.updateSessionForkMeta(created.id, {
        parentSessionId: source.id,
        forkedFromTurnSeq: source.lastSeq,
        forkMode: 'portable',
      });
      await hooks.emitCanonical(created.id, 'session.forked', {
        parentSessionId: source.id,
        forkedFromTurnSeq: source.lastSeq,
        modeUsed: 'portable',
        notice,
        worktreeBranch: null,
        seedKind: 'user_summary',
        summary,
      });
      const child = await this.data.getSession(created.id);
      if (!child) throw new Error('无法读取摘要分叉的会话。');
      return { session: child, modeUsed: 'portable', notice, worktreePath: null };
    } catch (error) {
      const removed = await hooks.deleteSession(created.id).catch(() => false);
      if (!removed) throw new Error('摘要分叉失败，未能清理新会话（' + created.id + '）。请勿在其中继续工作。');
      throw error;
    }
  }

  async forkSession(sessionId: string, req: ForkSessionRequest): Promise<ForkSessionResult> {
    const source = await this.data.getSession(sessionId);
    if (!source) throw new Error(`Session not found: ${sessionId}`);

    const targetHarnessId = req.targetHarnessId || source.harnessId;
    const targetAdapter = this.registry.get(targetHarnessId);
    if (!targetAdapter) throw new Error(`Target harness not registered: ${targetHarnessId}`);

    const cutoffSeq = req.fromTurnSeq !== undefined ? Math.min(req.fromTurnSeq, source.lastSeq) : source.lastSeq;
    const sameHarness = targetAdapter.id === source.harnessId;
    const supportsNativeFork = Boolean(
      sameHarness &&
      source.nativeSessionId &&
      (targetAdapter.capabilitiesV2?.supportsNativeFork || targetAdapter.capabilities.sessionFork),
    );

    let forkedNativeId: string | null = null;
    let modeUsed: 'native' | 'portable' = 'portable';
    if (supportsNativeFork && this.hooks?.tryNativeFork) {
      try {
        forkedNativeId = await this.hooks.tryNativeFork(source, cutoffSeq, req.fromTurnSeq !== undefined);
        if (forkedNativeId) {
          modeUsed = 'native';
        }
      } catch {
        forkedNativeId = null;
        modeUsed = 'portable';
      }
    }

    const title = req.title?.trim() || `分支 · ${source.title}`;
    const notice =
      modeUsed === 'native'
        ? `已通过 ${targetAdapter.displayName} 原生分叉创建子会话（起点 seq #${cutoffSeq}）。`
        : `目标驱动 ${targetAdapter.displayName} 未启用原生分叉，已无缝降级为便携分叉（继承至 seq #${cutoffSeq} 的上下文与任务账本）。`;

    // Read before creating a child: an incomplete source snapshot must not leave an
    // apparently valid fork behind. Use the canonical event as the anchor for legacy
    // imports whose stored block sequence was a separate, dense counter.
    const history = await this.readEventsThrough(source.id, cutoffSeq);
    const sourceEvents = history.filter((event) => event.type !== 'session.status');
    const importedMessageSeq = new Map<string, number>();
    for (const event of sourceEvents) {
      if (event.turnId !== null && event.payload.imported &&
          (event.type === 'message.user' || event.type === 'message.assistant.completed')) {
        importedMessageSeq.set(`${event.turnId}:${event.type}`, event.seq);
      }
    }
    const sourceItems = (await this.readTurnItemsThrough(source.id, cutoffSeq)).flatMap((item) => {
      if (item.payload.imported && item.turnId !== null &&
          (item.blockType === 'user_message' || item.blockType === 'assistant_text')) {
        const kind = item.blockType === 'user_message' ? 'message.user' : 'message.assistant.completed';
        const anchoredSeq = importedMessageSeq.get(`${item.turnId}:${kind}`);
        return anchoredSeq === undefined ? [] : [{ ...item, seq: anchoredSeq }];
      }
      return [item];
    });

    // Create child session (reusing SessionManager.createSession for optional worktree creation!)
    const createdBase = this.hooks
      ? await this.hooks.createSession({
          workspaceId: source.workspaceId,
          harnessId: targetAdapter.id,
          title,
          model: req.targetModel !== undefined ? req.targetModel : source.model,
          reasoningEffort: source.reasoningEffort,
          permissionMode: source.permissionMode,
          nativeSessionId: forkedNativeId,
          createWorktree: req.createWorktree,
          worktreeBranch: req.worktreeBranch,
          contextSyncMode: source.contextSyncMode,
        })
      : await this.data.createSession({
          id: `sess_${crypto.randomBytes(6).toString('hex')}`,
          workspaceId: source.workspaceId,
          harnessId: targetAdapter.id,
          harnessKind: targetAdapter.kind,
          nativeSessionId: forkedNativeId,
          parentSessionId: source.id,
          forkedFromTurnSeq: cutoffSeq,
          forkMode: modeUsed,
          participatingHarnesses: [targetAdapter.id],
          contextSyncMode: source.contextSyncMode,
          cwd: source.cwd,
          worktreeBranch: null,
          title,
          status: 'idle',
          model: req.targetModel !== undefined ? req.targetModel : source.model,
          actualModel: null,
          modelReroutedReason: null,
          reasoningEffort: source.reasoningEffort,
          permissionMode: source.permissionMode,
          lastSeq: 0,
          usage: null,
          pendingApprovalCount: 0,
          createdAt: Date.now(),
          updatedAt: Date.now(),
        });

    // Persist parent linkage metadata on the child session
    await this.data.updateSessionForkMeta(createdBase.id, {
      parentSessionId: source.id,
      forkedFromTurnSeq: cutoffSeq,
      forkMode: modeUsed,
    });

    // Child events are allocated fresh sequence numbers; preserve the relative
    // position of each display block after filtering out status events.
    const remapSeq = (seq: number) => {
      let lo = 0;
      let hi = sourceEvents.length;
      while (lo < hi) {
        const mid = Math.floor((lo + hi) / 2);
        if (sourceEvents[mid]!.seq <= seq) lo = mid + 1;
        else hi = mid;
      }
      return Math.max(1, createdBase.lastSeq + lo);
    };
    const clonedItems: TurnBlockRecord[] = sourceItems.map((it) => ({
      ...it,
      seq: remapSeq(it.seq),
      itemId: `${createdBase.id}:fork:${it.itemId}`,
      sessionId: createdBase.id,
    }));

    if (this.data.commitBatch) {
      if (sourceEvents.length > 0 || clonedItems.length > 0) {
        await this.data.commitBatch(createdBase.id, {
          events: sourceEvents.map((ev) => ({
            type: ev.type,
            turnId: ev.turnId,
            payload: scrubSecretPayload(ev.payload),
            createdAt: ev.createdAt,
          })),
          turnItems: clonedItems,
        });
      }
    } else {
      for (const ev of sourceEvents) {
        await this.data.appendEvent(createdBase.id, ev.type, scrubSecretPayload(ev.payload), ev.turnId);
      }
      for (const clonedItem of clonedItems) {
        await this.data.upsertTurnItem(clonedItem);
      }
    }
    for (const clonedItem of clonedItems) {
      if (clonedItem.textBody.trim() && clonedItem.blockType !== 'secret_request') {
        this.enqueueIndexItem({
          sessionId: createdBase.id,
          itemId: clonedItem.itemId,
          turnId: clonedItem.turnId,
          driverId: clonedItem.driverId,
          title,
          body: clonedItem.textBody,
        });
      }
    }

    // Clone Task State Ledger
    const sourceLedger = await this.data.getTaskState(source.id);
    if (sourceLedger) {
      await this.data.upsertTaskState({
        ...sourceLedger,
        sessionId: createdBase.id,
        updatedAt: Date.now(),
      });
    }

    // Inject fork provenance system notice
    const forkEv = this.hooks
      ? await this.hooks.emitCanonical(createdBase.id, 'session.forked', {
          parentSessionId: source.id,
          forkedFromTurnSeq: cutoffSeq,
          modeUsed,
          notice,
          worktreeBranch: createdBase.worktreeBranch ?? null,
        })
      : await this.data.appendEvent(createdBase.id, 'session.forked', {
          parentSessionId: source.id,
          forkedFromTurnSeq: cutoffSeq,
          modeUsed,
          notice,
          worktreeBranch: createdBase.worktreeBranch ?? null,
        });

    await this.data.upsertTurnItem({
      itemId: `${createdBase.id}:fork_notice`,
      schemaVersion: 2,
      sessionId: createdBase.id,
      turnId: `fork_${forkEv.seq}`,
      seq: forkEv.seq,
      instanceId: targetAdapter.id,
      driverId: targetAdapter.kind,
      blockType: 'system_notice',
      status: 'completed',
      title: modeUsed === 'native' ? '原生会话分叉' : '便携会话分叉',
      textBody: notice,
      payload: {
        parentSessionId: source.id,
        forkedFromTurnSeq: cutoffSeq,
        modeUsed,
      },
      outputOmitted: false,
      omittedBytes: 0,
      createdAt: forkEv.createdAt,
      updatedAt: forkEv.createdAt,
    });

    const finalChild = (await this.data.getSession(createdBase.id)) ?? createdBase;
    return {
      session: finalChild,
      modeUsed,
      notice,
      worktreePath: finalChild.worktreeBranch ? finalChild.cwd : null,
    };
  }

  async mergeBack(childSessionId: string, req: MergeBackRequest): Promise<MergeBackResult> {
    const child = await this.data.getSession(childSessionId);
    if (!child) throw new Error(`Child session not found: ${childSessionId}`);
    if (!child.parentSessionId) {
      throw new Error('该会话不是分叉子会话，无法执行合并回父会话 (merge_back)');
    }
    const parent = await this.data.getSession(child.parentSessionId);
    if (!parent) {
      throw new Error(`Parent session not found: ${child.parentSessionId}`);
    }

    const forkCutoff = child.forkedFromTurnSeq ?? 0;
    const childItems = await this.readTurnItemsThrough(child.id, child.lastSeq);
    const deltaItems = childItems.filter(
      (it) =>
        !it.itemId.includes(':fork:') &&
        it.itemId !== `${child.id}:fork_notice` &&
        it.blockType !== 'system_notice',
    );

    const userPrompts: string[] = [];
    const conclusions: string[] = [];
    for (const item of deltaItems) {
      if (item.blockType === 'user_message' && item.textBody.trim()) {
        userPrompts.push(item.textBody.trim().slice(0, 240));
      } else if (item.blockType === 'assistant_text' && item.textBody.trim()) {
        conclusions.push(item.textBody.trim().slice(0, 1200));
      }
    }
    if (userPrompts.length === 0 && conclusions.length === 0) {
      // Fallback to raw events after fork_notice / forkCutoff
      const childEvents = await this.readEventsThrough(child.id, child.lastSeq);
      const forkNoticeIdx = childEvents.findIndex((e) => e.type === 'session.forked');
      const postEvents = forkNoticeIdx >= 0 ? childEvents.slice(forkNoticeIdx + 1) : childEvents.filter((e) => e.seq > forkCutoff);
      for (const ev of postEvents) {
        if (ev.type === 'message.user' && typeof ev.payload.text === 'string') {
          userPrompts.push(ev.payload.text.trim().slice(0, 240));
        } else if (ev.type === 'message.assistant.completed' && typeof ev.payload.text === 'string') {
          conclusions.push(ev.payload.text.trim().slice(0, 1200));
        }
      }
    }

    const childLedger = await this.data.getTaskState(child.id);
    const parentLedger = await this.data.getTaskState(parent.id);
    const parentFiles = new Set(parentLedger?.touchedFiles ?? []);
    const deltaTouchedFiles = (childLedger?.touchedFiles ?? []).filter((f) => !parentFiles.has(f));
    const deltaDecisions = (childLedger?.decisions ?? []).filter(
      (d) => !(parentLedger?.decisions ?? []).includes(d),
    );
    const deltaVerifications = (childLedger?.verifications ?? []).slice(-5);

    const lines: string[] = [
      `## 分叉子会话回流摘要 (fork_delta_summary)`,
      `- **来源分支**: ${child.title} (\`${child.id}\`, 引擎: \`${child.harnessId}\`)`,
      `- **分叉起点**: seq #${forkCutoff}`,
    ];
    if (req.summaryOverride?.trim()) {
      lines.push('', '### 审阅结论', req.summaryOverride.trim());
    } else {
      if (userPrompts.length > 0) {
        lines.push('', '### 分支探索目标', ...userPrompts.slice(-4).map((p) => `- ${p}`));
      }
      if (conclusions.length > 0) {
        lines.push('', '### 分支最终结论', conclusions[conclusions.length - 1]!);
      } else {
        lines.push('', '### 分支最终结论', '（子会话暂无新增助手回复）');
      }
    }
    if (req.includeTouchedFiles !== false && deltaTouchedFiles.length > 0) {
      lines.push('', '### 新增变更文件', ...deltaTouchedFiles.map((f) => `- \`${f}\``));
    }
    if (deltaDecisions.length > 0) {
      lines.push('', '### 新增决策', ...deltaDecisions.map((d) => `- ${d}`));
    }
    if (req.includeVerifications !== false && deltaVerifications.length > 0) {
      lines.push(
        '',
        '### 验证证据',
        ...deltaVerifications.map((v) => `- [${v.status}] \`${v.command}\`${v.summary ? ` — ${v.summary}` : ''}`),
      );
    }

    const forkDeltaSummary = lines.join('\n');

    const mergeEv = this.hooks
      ? await this.hooks.emitCanonical(parent.id, 'session.merged_back', {
          parentSessionId: parent.id,
          childSessionId: child.id,
          childTitle: child.title,
          forkDeltaSummary,
          touchedFiles: deltaTouchedFiles,
        })
      : await this.data.appendEvent(parent.id, 'session.merged_back', {
          parentSessionId: parent.id,
          childSessionId: child.id,
          childTitle: child.title,
          forkDeltaSummary,
          touchedFiles: deltaTouchedFiles,
        });

    const itemId = `${parent.id}:merge_back:${child.id}:${mergeEv.seq}`;
    await this.data.upsertTurnItem({
      itemId,
      schemaVersion: 2,
      sessionId: parent.id,
      turnId: `merge_${mergeEv.seq}`,
      seq: mergeEv.seq,
      instanceId: child.harnessId,
      driverId: child.harnessKind,
      blockType: 'handoff_card',
      status: 'completed',
      title: `分叉回流 · ${child.title}`,
      textBody: forkDeltaSummary,
      payload: {
        kind: 'fork_delta_summary',
        parentSessionId: parent.id,
        childSessionId: child.id,
        childTitle: child.title,
        driver: 'fork_merge_back',
        sourceHarnesses: [child.harnessId],
        touchedFiles: deltaTouchedFiles,
        accepted: true,
      },
      outputOmitted: false,
      omittedBytes: 0,
      createdAt: mergeEv.createdAt,
      updatedAt: mergeEv.createdAt,
    });

    this.enqueueIndexItem({
      sessionId: parent.id,
      itemId,
      turnId: `merge_${mergeEv.seq}`,
      driverId: child.harnessKind,
      title: parent.title,
      body: forkDeltaSummary,
    });

    // Also update parent task ledger with newly touched files & decisions
    if (parentLedger && (deltaTouchedFiles.length > 0 || deltaDecisions.length > 0)) {
      await this.data.upsertTaskState({
        ...parentLedger,
        touchedFiles: [...new Set([...parentLedger.touchedFiles, ...deltaTouchedFiles])],
        decisions: [...new Set([...parentLedger.decisions, ...deltaDecisions])],
        version: parentLedger.version + 1,
        updatedAt: Date.now(),
      });
    }

    return {
      parentSessionId: parent.id,
      childSessionId: child.id,
      forkDeltaSummary,
      itemId,
      eventSeq: mergeEv.seq,
      touchedFiles: deltaTouchedFiles,
    };
  }

  // ── Ephemeral Side Chat (Zero Main-Timeline Pollution) ───────────────

  getSideChat(sessionId: string): SideChatMessage[] {
    const cached = this.sideChats.get(sessionId);
    if (cached) return [...cached];
    const loaded = this.hooks?.sideChatStore?.get(sessionId);
    if (loaded && loaded.length > 0) {
      const bounded = loaded.slice(-40);
      this.sideChats.set(sessionId, bounded);
      return [...bounded];
    }
    return [];
  }

  clearSideChat(sessionId: string): void {
    this.sideChats.delete(sessionId);
    this.hooks?.sideChatStore?.delete(sessionId);
  }

  private async buildSideChatMainContext(
    session: Session,
    ledger: SessionTaskState | null,
  ): Promise<{
    contextMeta: SideChatContextMeta;
    earlySummaryText: string;
    recentTurnsText: string;
    recentHeading: string;
    cleanTouchedFiles: string[];
  }> {
    const PAGE_SIZE = 1000;
    const MAX_SCAN_PAGES = 60;
    const EARLY_TURN_LIMIT = 3;
    const RECENT_TURN_LIMIT = 8;
    const EARLY_SUMMARY_BUDGET_CHARS = 1_600;
    const RECENT_TURNS_BUDGET_CHARS = 7_500;

    interface CompactMainTurn {
      index: number;
      user: string;
      assistant: string;
      seq: number;
    }

    const extractFromEvents = (events: readonly CanonicalEvent[]) => {
      const turns: CompactMainTurn[] = [];
      let count = 0;
      let open: { user: string; assistant: string; delta: string; seq: number } | null = null;
      const flush = () => {
        if (!open) return;
        const user = open.user.trim();
        const assistant = (open.assistant || open.delta).trim();
        if (user || assistant) {
          count += 1;
          turns.push({
            index: count,
            user: user.slice(0, 700),
            assistant: assistant.slice(0, 1_000),
            seq: open.seq,
          });
        }
        open = null;
      };
      for (const ev of events) {
        if (ev.type === 'message.user') {
          const text = typeof ev.payload.text === 'string' ? ev.payload.text.trim() : '';
          if (!text) continue;
          flush();
          open = { user: text, assistant: '', delta: '', seq: ev.seq };
        } else if (ev.type === 'message.assistant.delta') {
          const text = typeof ev.payload.text === 'string' ? ev.payload.text : '';
          if (!text) continue;
          if (!open) open = { user: '', assistant: '', delta: '', seq: ev.seq };
          if (open.delta.length < 1_200) {
            open.delta += text.slice(0, 1_200 - open.delta.length);
          }
          open.seq = ev.seq;
        } else if (ev.type === 'message.assistant.completed') {
          const text = typeof ev.payload.text === 'string' ? ev.payload.text.trim() : '';
          if (!text) continue;
          if (!open) {
            open = { user: '', assistant: text, delta: '', seq: ev.seq };
          } else {
            if (!open.assistant || text.length >= open.assistant.length) {
              open.assistant = text;
            } else if (open.assistant.length < 1_000) {
              open.assistant = `${open.assistant}\n${text}`;
            }
            open.seq = ev.seq;
          }
        } else if (ev.type === 'turn.completed' && open && (open.assistant || open.delta)) {
          flush();
        }
      }
      flush();
      return turns;
    };

    // Bounded streaming scan through to latest lastSeq: keeps only O(1) compact turns in RAM
    let totalTurns = 0;
    const earlyTurns: CompactMainTurn[] = [];
    let recentTurns: CompactMainTurn[] = [];
    let openTurn: { user: string; assistant: string; delta: string; seq: number } | null = null;
    const flushOpen = () => {
      if (!openTurn) return;
      const user = openTurn.user.trim();
      const assistant = (openTurn.assistant || openTurn.delta).trim();
      if (user || assistant) {
        totalTurns += 1;
        const entry: CompactMainTurn = {
          index: totalTurns,
          user: user.slice(0, 700),
          assistant: assistant.slice(0, 1_000),
          seq: openTurn.seq,
        };
        if (earlyTurns.length < EARLY_TURN_LIMIT) {
          earlyTurns.push({
            index: totalTurns,
            user: user.slice(0, 220),
            assistant: assistant.slice(0, 260),
            seq: openTurn.seq,
          });
        }
        recentTurns.push(entry);
        if (recentTurns.length > RECENT_TURN_LIMIT) {
          recentTurns.shift();
        }
      }
      openTurn = null;
    };

    let cursor = 0;
    let pages = 0;
    let reachedEnd = false;
    let highestSeq = session.lastSeq;
    while (pages < MAX_SCAN_PAGES) {
      const page = await this.data.getEventsAfter(session.id, cursor, PAGE_SIZE);
      pages += 1;
      if (page.length === 0) {
        reachedEnd = true;
        break;
      }
      let advanced = false;
      for (const ev of page) {
        if (ev.seq <= cursor) continue;
        advanced = true;
        cursor = ev.seq;
        if (ev.seq > highestSeq) highestSeq = ev.seq;
        if (ev.type === 'message.user') {
          const text = typeof ev.payload.text === 'string' ? ev.payload.text.trim() : '';
          if (!text) continue;
          flushOpen();
          openTurn = { user: text, assistant: '', delta: '', seq: ev.seq };
        } else if (ev.type === 'message.assistant.delta') {
          const text = typeof ev.payload.text === 'string' ? ev.payload.text : '';
          if (!text) continue;
          if (!openTurn) openTurn = { user: '', assistant: '', delta: '', seq: ev.seq };
          if (openTurn.delta.length < 1_200) {
            openTurn.delta += text.slice(0, 1_200 - openTurn.delta.length);
          }
          openTurn.seq = ev.seq;
        } else if (ev.type === 'message.assistant.completed') {
          const text = typeof ev.payload.text === 'string' ? ev.payload.text.trim() : '';
          if (!text) continue;
          if (!openTurn) {
            openTurn = { user: '', assistant: text, delta: '', seq: ev.seq };
          } else {
            if (!openTurn.assistant || text.length >= openTurn.assistant.length) {
              openTurn.assistant = text;
            } else if (openTurn.assistant.length < 1_000) {
              openTurn.assistant = `${openTurn.assistant}\n${text}`;
            }
            openTurn.seq = ev.seq;
          }
        } else if (ev.type === 'turn.completed' && openTurn && (openTurn.assistant || openTurn.delta)) {
          flushOpen();
        }
      }
      if (!advanced || (page.length < PAGE_SIZE && cursor >= session.lastSeq)) {
        reachedEnd = true;
        break;
      }
    }
    flushOpen();

    // If an extraordinarily long session exceeded the bounded scan cap, jump straight to tail
    let approximate = false;
    if (!reachedEnd && (highestSeq > cursor || Boolean(this.data.getEventsTail))) {
      approximate = true;
      if (this.data.getEventsTail) {
        const tailEvents = await this.data.getEventsTail(session.id, 3000);
        if (tailEvents.length > 0) {
          const lastTailSeq = tailEvents[tailEvents.length - 1]!.seq;
          if (lastTailSeq > highestSeq) highestSeq = lastTailSeq;
          const tailTurns = extractFromEvents(tailEvents);
          if (tailTurns.length > 0) {
            recentTurns = tailTurns.slice(-RECENT_TURN_LIMIT);
          }
        }
      }
    }

    // Apply character budget to recent turns from newest backward so the newest turns always survive
    const formatRecentTurn = (t: CompactMainTurn): string => {
      const label = approximate ? '近期轮次' : `第 ${t.index} 轮`;
      const parts: string[] = [];
      if (t.user) parts.push(`- [${label}] 用户: ${t.user}`);
      if (t.assistant) parts.push(`- [${label}] 助手: ${t.assistant}`);
      return parts.join('\n');
    };

    const keptRecent: Array<{ turn: CompactMainTurn; text: string }> = [];
    let recentChars = 0;
    for (let i = recentTurns.length - 1; i >= 0; i--) {
      const turn = recentTurns[i]!;
      const formatted = formatRecentTurn(turn);
      if (keptRecent.length > 0 && recentChars + formatted.length + 1 > RECENT_TURNS_BUDGET_CHARS) {
        break;
      }
      const bounded = formatted.length > RECENT_TURNS_BUDGET_CHARS
        ? `${formatted.slice(0, RECENT_TURNS_BUDGET_CHARS - 1)}…`
        : formatted;
      keptRecent.push({ turn, text: bounded });
      recentChars += bounded.length + 1;
    }
    keptRecent.reverse();

    const injectedRecentStart = !approximate && keptRecent.length > 0 ? keptRecent[0]!.turn.index : null;
    const injectedRecentEnd = !approximate && keptRecent.length > 0 ? keptRecent[keptRecent.length - 1]!.turn.index : null;

    // Build early turns + task ledger milestone summary within EARLY_SUMMARY_BUDGET_CHARS
    const earlyParts: string[] = [];
    const earlierTurns = approximate
      ? earlyTurns
      : earlyTurns.filter((t) => injectedRecentStart === null || t.index < injectedRecentStart);
    for (const t of earlierTurns) {
      const userPart = t.user ? `用户: ${t.user.replace(/\s+/g, ' ').slice(0, 160)}` : '';
      const assistantPart = t.assistant ? `助手: ${t.assistant.replace(/\s+/g, ' ').slice(0, 180)}` : '';
      const combined = [userPart, assistantPart].filter(Boolean).join(' → ');
      if (combined) earlyParts.push(`- [第 ${t.index} 轮] ${combined}`);
    }
    if (ledger?.steps?.length) {
      const doneSteps = ledger.steps.filter((s) => s.status === 'done').slice(-4).map((s) => `[完成] ${s.title}`);
      const activeSteps = ledger.steps.filter((s) => s.status === 'in_progress' || s.status === 'blocked').slice(-3)
        .map((s) => `[${s.status === 'blocked' ? '阻塞' : '进行中'}] ${s.title}`);
      const stepItems = [...doneSteps, ...activeSteps];
      if (stepItems.length > 0) {
        earlyParts.push(`- 账本里程碑: ${stepItems.join('；')}`);
      }
    }
    if (ledger?.decisions?.length) {
      earlyParts.push(`- 关键决策: ${ledger.decisions.slice(-4).join(' | ')}`);
    }
    if (ledger?.rollingSummary?.trim()) {
      earlyParts.push(`- 历史摘要: ${ledger.rollingSummary.trim().replace(/\s+/g, ' ').slice(0, 480)}`);
    }
    const rawEarlySummary = earlyParts.join('\n');
    const earlySummaryText = rawEarlySummary.length > EARLY_SUMMARY_BUDGET_CHARS
      ? `${rawEarlySummary.slice(0, EARLY_SUMMARY_BUDGET_CHARS - 1)}…`
      : rawEarlySummary;

    const includedEarlySummary = earlySummaryText.length > 0;
    let summaryLabel: string;
    if (totalTurns === 0 && keptRecent.length === 0) {
      summaryLabel = '主会话尚无历史对话轮次';
    } else if (approximate) {
      summaryLabel = `会话较长（最新 seq #${highestSeq}）；已注入${includedEarlySummary ? '早期要点 + ' : ''}尾部最近 ${keptRecent.length} 轮`;
    } else if (keptRecent.length === totalTurns && injectedRecentStart !== null && injectedRecentEnd !== null) {
      summaryLabel = `共 ${totalTurns} 轮；已完整注入全部 ${keptRecent.length} 轮 [第 ${injectedRecentStart}–${injectedRecentEnd} 轮]`;
    } else if (injectedRecentStart !== null && injectedRecentEnd !== null) {
      summaryLabel = `共 ${totalTurns} 轮；已注入${includedEarlySummary ? '早期要点 + ' : ''}最近 ${keptRecent.length} 轮 [第 ${injectedRecentStart}–${injectedRecentEnd} 轮]`;
    } else {
      summaryLabel = `共 ${totalTurns} 轮`;
    }

    const recentHeading = approximate
      ? `尾部最近 ${keptRecent.length} 轮`
      : injectedRecentStart !== null && injectedRecentEnd !== null
        ? `第 ${injectedRecentStart}–${injectedRecentEnd} 轮 / 共 ${totalTurns} 轮`
        : `共 ${totalTurns} 轮`;

    const cleanTouchedFiles = (ledger?.touchedFiles ?? []).filter((f) => isLikelyFilePath(f));

    return {
      contextMeta: {
        totalTurns,
        injectedRecentStart,
        injectedRecentEnd,
        includedEarlySummary,
        sourceLastSeq: highestSeq,
        ...(approximate ? { approximate: true } : {}),
        summaryLabel,
      },
      earlySummaryText,
      recentTurnsText: keptRecent.map((item) => item.text).join('\n'),
      recentHeading,
      cleanTouchedFiles,
    };
  }

  async sendSideChat(
    sessionId: string,
    req: SideChatRequest,
  ): Promise<{ messages: SideChatMessage[]; reply: SideChatMessage }> {
    const session = await this.data.getSession(sessionId);
    if (!session) throw new Error(`Session not found: ${sessionId}`);

    const list = this.getSideChat(sessionId);
    const targetHarnessId = req.harnessId || session.harnessId;
    const isSameEngine = targetHarnessId === session.harnessId;
    const requestedModel =
      req.model !== undefined
        ? req.model
        : isSameEngine
          ? session.model
          : null;
    const requestedEffort =
      req.reasoningEffort !== undefined
        ? req.reasoningEffort
        : isSameEngine && requestedModel === session.model
          ? (session.reasoningEffort ?? null)
          : null;

    const now = Date.now();
    const userMsg: SideChatMessage = {
      id: `sc_${crypto.randomBytes(5).toString('hex')}`,
      role: 'user',
      text: req.text.trim(),
      harnessId: targetHarnessId,
      model: requestedModel,
      ...(requestedEffort ? { reasoningEffort: requestedEffort } : {}),
      createdAt: now,
    };
    const priorHistory = [...list];
    list.push(userMsg);

    const ledger = await this.data.getTaskState(sessionId);
    const {
      contextMeta,
      earlySummaryText,
      recentTurnsText,
      recentHeading,
      cleanTouchedFiles,
    } = await this.buildSideChatMainContext(session, ledger);

    const priorSideTurns = priorHistory
      .slice(-8)
      .map((m) => `- ${m.role === 'user' ? '用户' : '助手'}: ${m.text.slice(0, 600)}`)
      .join('\n')
      .slice(-3_000);

    const contextLines = [
      `[HarnessMate Side Chat — 只读旁路讨论]`,
      `你正在主会话的「侧聊」中直接回答用户问题。请勿修改任何文件或执行破坏性操作；即使当前处于只读/plan 权限模式，也请直接简明回答用户问题，无需输出 /plan 规划模板或正式实施方案，除非用户明确要求制定计划。`,
      `[主会话上下文覆盖范围] ${contextMeta.summaryLabel}${contextMeta.sourceLastSeq ? `（最新事件 seq #${contextMeta.sourceLastSeq}）` : ''}`,
      `工作区: ${session.cwd}`,
      `会话标题: ${session.title}`,
      ledger?.objective ? `当前目标: ${ledger.objective}` : '',
      cleanTouchedFiles.length ? `近期涉及文件: ${cleanTouchedFiles.slice(-8).join(', ')}` : '',
      ledger?.pinnedFacts.length ? `固定约束: ${ledger.pinnedFacts.join(' | ')}` : '',
      earlySummaryText ? `\n[主会话早期要点与里程碑]\n${earlySummaryText}` : '',
      recentTurnsText ? `\n[主会话近期对话记录（${recentHeading}）]\n${recentTurnsText}` : '',
      priorSideTurns ? `\n[侧聊历史记录]\n${priorSideTurns}` : '',
      `\n[用户最新提问]\n${userMsg.text}`,
    ].filter(Boolean);

    let replyText: string | null = null;
    let replyMode: SideChatMode = 'context_injection';
    let replyModel: string | null = requestedModel;
    let replyEffort: ReasoningEffort | null = requestedEffort;
    let modelError: string | null = null;
    if (this.hooks?.askSideChatModel) {
      try {
        const rawResult = await this.hooks.askSideChatModel(
          session,
          contextLines.join('\n'),
          targetHarnessId,
          req.model,
          {
            userText: userMsg.text,
            priorSideTurns: priorHistory.slice(-8),
            reasoningEffort: req.reasoningEffort,
            contextMeta,
          },
        );
        if (typeof rawResult === 'string' || rawResult === null) {
          replyText = rawResult;
        } else if (rawResult && typeof rawResult === 'object') {
          replyText = rawResult.text;
          if (rawResult.mode) replyMode = rawResult.mode;
          if (rawResult.model !== undefined) replyModel = rawResult.model;
          if (rawResult.reasoningEffort !== undefined) replyEffort = rawResult.reasoningEffort;
        }
      } catch (err) {
        modelError = err instanceof Error ? err.message : String(err);
        replyText = null;
      }
    }

    if (!replyText || !replyText.trim()) {
      const reason = modelError
        ? `调用引擎 ${targetHarnessId} 失败：${modelError}`
        : `引擎 ${targetHarnessId} 未返回有效文本回复`;
      replyText = `（侧聊未能从模型获取回答 · ${reason}。请确认所选引擎已就绪并已登录，或切换其他引擎重试。）`;
    }

    const effectiveContextMeta: SideChatContextMeta = replyMode === 'native'
      ? { ...contextMeta, summaryLabel: '原生侧聊 · 复用主会话原生上下文' }
      : contextMeta;

    const assistantMsg: SideChatMessage = {
      id: `sc_${crypto.randomBytes(5).toString('hex')}`,
      role: 'assistant',
      text: replyText,
      harnessId: targetHarnessId,
      model: replyModel,
      ...(replyEffort ? { reasoningEffort: replyEffort } : {}),
      mode: replyMode,
      contextMeta: effectiveContextMeta,
      createdAt: Date.now(),
    };
    list.push(assistantMsg);
    const trimmed = list.slice(-40);
    this.sideChats.set(sessionId, trimmed);
    this.hooks?.sideChatStore?.set(sessionId, trimmed);
    return { messages: [...trimmed], reply: assistantMsg };
  }

  async promoteSideChatToFork(
    sessionId: string,
    req?: SideChatPromoteRequest,
  ): Promise<ForkSessionResult> {
    const source = await this.data.getSession(sessionId);
    if (!source) throw new Error(`Session not found: ${sessionId}`);
    const history = this.getSideChat(sessionId);

    const forked = await this.forkSession(sessionId, {
      title: req?.title || `侧栏升级 · ${source.title}`,
      targetHarnessId: req?.targetHarnessId,
      createWorktree: req?.createWorktree,
    });

    // Seed the promoted fork session with the Side Chat Q&A turns
    let idx = 0;
    for (const msg of history) {
      const turnId = `sidechat_${++idx}`;
      const ev = await this.data.appendEvent(
        forked.session.id,
        msg.role === 'user' ? 'message.user' : 'message.assistant.completed',
        {
          text: msg.text,
          harnessId: msg.harnessId ?? forked.session.harnessId,
          promotedFromSideChat: true,
        },
        turnId,
      );
      await this.data.upsertTurnItem({
        itemId: `${forked.session.id}:sidechat:${msg.id}`,
        schemaVersion: 2,
        sessionId: forked.session.id,
        turnId,
        seq: ev.seq,
        instanceId: msg.harnessId ?? forked.session.harnessId,
        driverId: forked.session.harnessKind,
        blockType: msg.role === 'user' ? 'user_message' : 'assistant_text',
        status: 'completed',
        title: msg.role === 'user' ? 'Side Chat User' : 'Side Chat Assistant',
        textBody: msg.text,
        payload: { promotedFromSideChat: true },
        outputOmitted: false,
        omittedBytes: 0,
        createdAt: msg.createdAt,
        updatedAt: msg.createdAt,
      });
    }

    this.clearSideChat(sessionId);
    return {
      ...forked,
      session: (await this.data.getSession(forked.session.id)) ?? forked.session,
    };
  }

  // ── Multi-Format Export (Markdown + Portable JSON Bundle v2) & Import ─

  async exportSession(
    sessionId: string,
    format: 'markdown' | 'json_bundle',
    opts?: { redact?: boolean },
  ): Promise<
    | { format: 'markdown'; filename: string; markdown: string; redacted: boolean; redactedCount: number; redactionCategories: string[] }
    | { format: 'json_bundle'; filename: string; bundle: PortableSessionBundleV2 }
  > {
    const session = await this.data.getSession(sessionId);
    if (!session) throw new Error(`Session not found: ${sessionId}`);

    const redact = Boolean(opts?.redact);
    const redactRoots = session.cwd ? [session.cwd] : [];
    const safeTitle = session.title.replace(/[^a-zA-Z0-9\u4e00-\u9fff_-]/g, '_').slice(0, 48) || session.id;
    const events = await this.readEventsThrough(sessionId, session.lastSeq);
    const ledger = await this.data.getTaskState(sessionId);

    if (format === 'markdown') {
      const stats = { count: 0, categories: new Set<string>() };
      const maybeRedact = (s: string) => {
        if (!redact) return s;
        const r = redactExportText(s, redactRoots);
        stats.count += r.redactedCount;
        for (const c of r.categories) stats.categories.add(c);
        return r.text;
      };

      const lines: string[] = [
        `# ${maybeRedact(session.title)}`,
        '',
        `- **Active Harness**: ${session.harnessId} (${session.harnessKind})`,
        `- **Collaborating Harnesses**: ${(session.participatingHarnesses ?? [session.harnessId]).join(', ')}`,
        `- **Model**: ${session.actualModel || session.model || 'default'}`,
        `- **Workspace**: \`${maybeRedact(session.cwd)}\``,
        `- **Redacted**: ${redact ? 'yes' : 'no'}`,
        `- **Exported**: ${new Date().toISOString()}`,
        '',
      ];
      if (ledger && (ledger.objective || ledger.steps.length > 0 || ledger.pinnedFacts.length > 0)) {
        const ledgerSvc = this.hooks?.getTaskLedger?.();
        if (ledgerSvc) {
          lines.push(maybeRedact(ledgerSvc.renderLedgerMarkdown(ledger, session)), '---', '');
        } else {
          lines.push(`## Objective\n\n${maybeRedact(ledger.objective)}`, '', '---', '');
        }
      } else {
        lines.push('---', '');
      }

      let assistantBuf = '';
      let currentActor = session.harnessId;
      const flushAssistant = () => {
        if (assistantBuf.trim()) {
          lines.push(`### Assistant (${currentActor})`, '', maybeRedact(assistantBuf.trim()), '');
          assistantBuf = '';
        }
      };

      for (const ev of events) {
        if (typeof ev.payload.harnessId === 'string') {
          currentActor = ev.payload.harnessId;
        }
        if (ev.type === 'message.user') {
          flushAssistant();
          lines.push('### User', '', maybeRedact(String(ev.payload.text ?? '')), '');
        } else if (ev.type === 'message.assistant.delta') {
          assistantBuf += String(ev.payload.text ?? '');
        } else if (ev.type === 'message.assistant.completed') {
          const t = String(ev.payload.text ?? '');
          if (t.length >= assistantBuf.length) assistantBuf = t;
        } else if (ev.type === 'tool.call.started') {
          flushAssistant();
          lines.push(`> **Tool**: \`${String(ev.payload.toolName ?? 'tool')}\` — ${maybeRedact(String(ev.payload.summary ?? ''))}`, '');
        } else if (ev.type === 'approval.resolved' && ev.payload.kind === 'secret_request') {
          flushAssistant();
          lines.push(`> **Secret Request**: ${SECRET_RECEIPT_TEXT}`, '');
        } else if (ev.type === 'session.merged_back') {
          flushAssistant();
          lines.push(maybeRedact(String(ev.payload.forkDeltaSummary ?? '')), '');
        } else if (ev.type === 'turn.completed') {
          flushAssistant();
        }
      }
      flushAssistant();

      return {
        format: 'markdown',
        filename: `${safeTitle}.md`,
        markdown: lines.join('\n'),
        redacted: redact,
        redactedCount: stats.count,
        redactionCategories: [...stats.categories],
      };
    }

    // Portable JSON Bundle v2
    const items = await this.readTurnItemsThrough(sessionId, session.lastSeq);
    const stats = { count: 0, categories: new Set<string>() };
    const cleanText = (s: string) => {
      if (!redact) return s;
      const r = redactExportText(s, redactRoots);
      stats.count += r.redactedCount;
      for (const c of r.categories) stats.categories.add(c);
      return r.text;
    };

    const sanitizedEvents = events.map((ev) => {
      const scrubbed = scrubSecretPayload(ev.payload);
      return {
        seq: ev.seq,
        type: ev.type,
        turnId: ev.turnId,
        createdAt: ev.createdAt,
        payload: (redact ? redactUnknownDeep(scrubbed, stats, redactRoots) : scrubbed) as Record<string, unknown>,
      };
    });

    const sanitizedItems: TurnBlockRecord[] = items.map((item) => {
      const isSecret =
        item.blockType === 'secret_request' ||
        (item.blockType === 'runtime_request' && (item.payload as { kind?: string })?.kind === 'secret_request');
      const baseText = isSecret ? SECRET_RECEIPT_TEXT : item.textBody;
      const basePayload = scrubSecretPayload(item.payload ?? {});
      return {
        ...item,
        title: cleanText(item.title),
        textBody: cleanText(baseText),
        payload: (redact ? redactUnknownDeep(basePayload, stats, redactRoots) : basePayload) as Record<string, unknown>,
      };
    });

    const sanitizedTaskState = ledger
      ? {
          objective: cleanText(ledger.objective),
          steps: ledger.steps.map((st) => ({ ...st, title: cleanText(st.title) })),
          decisions: ledger.decisions.map(cleanText),
          touchedFiles: ledger.touchedFiles.map(cleanText),
          verifications: ledger.verifications.map((v) => ({
            ...v,
            command: cleanText(v.command),
            summary: v.summary ? cleanText(v.summary) : undefined,
          })),
          blockers: ledger.blockers.map(cleanText),
          pinnedFacts: ledger.pinnedFacts.map(cleanText),
          ...(ledger.failedAttempts
            ? {
                failedAttempts: ledger.failedAttempts.map((fa) => ({
                  ...fa,
                  summary: cleanText(fa.summary),
                  failureReason: cleanText(fa.failureReason),
                })),
              }
            : {}),
          rollingSummary: cleanText(ledger.rollingSummary),
          summarizedUpToSeq: ledger.summarizedUpToSeq,
          version: ledger.version,
          ledgerFilePath: ledger.ledgerFilePath ? cleanText(ledger.ledgerFilePath) : null,
          updatedAt: ledger.updatedAt,
        }
      : null;

    const bundle: PortableSessionBundleV2 = {
      bundleVersion: 2,
      exportedAt: Date.now(),
      redacted: redact,
      redactionCategories: [...stats.categories],
      redactedCount: stats.count,
      session: {
        originalId: session.id,
        title: cleanText(session.title),
        harnessId: session.harnessId,
        harnessKind: session.harnessKind,
        model: session.model,
        actualModel: session.actualModel ?? null,
        reasoningEffort: session.reasoningEffort,
        permissionMode: session.permissionMode,
        cwd: cleanText(session.cwd),
        participatingHarnesses: session.participatingHarnesses ?? [session.harnessId],
        createdAt: session.createdAt,
        updatedAt: session.updatedAt,
      },
      taskState: sanitizedTaskState,
      items: sanitizedItems,
      events: sanitizedEvents,
    };

    return {
      format: 'json_bundle',
      filename: `${safeTitle}.bundle.v2.json`,
      bundle,
    };
  }

  async importSessionBundle(req: ImportSessionBundleRequest): Promise<Session> {
    const parsed = PortableSessionBundleV2Schema.parse(req.bundle);
    let workspace = req.workspaceId ? await this.data.getWorkspace(req.workspaceId) : null;
    if (!workspace) {
      const existingList = await this.data.listWorkspaces();
      workspace = existingList[0] ?? null;
    }
    if (!workspace) {
      const fallbackDir =
        parsed.session.cwd &&
        !parsed.session.cwd.includes('<USER_HOME>') &&
        fs.existsSync(parsed.session.cwd)
          ? parsed.session.cwd
          : os.tmpdir();
      workspace = await this.data.createWorkspace({
        id: `ws_${crypto.randomBytes(6).toString('hex')}`,
        name: path.basename(fallbackDir) || 'imported-workspace',
        rootPath: fallbackDir,
        isGitRepo: false,
        gitBranch: null,
        createdAt: Date.now(),
      });
    }

    const adapter =
      this.registry.get(parsed.session.harnessId) ??
      this.registry.get(parsed.session.harnessKind) ??
      this.registry.listAdapters()[0];
    const harnessId = adapter?.id ?? parsed.session.harnessId;
    const harnessKind = adapter?.kind ?? parsed.session.harnessKind;
    const now = Date.now();
    const newSessionId = `sess_${crypto.randomBytes(6).toString('hex')}`;
    const title = req.titleOverride?.trim() || parsed.session.title;

    const created = await this.data.createSession({
      id: newSessionId,
      workspaceId: workspace.id,
      harnessId,
      harnessKind,
      nativeSessionId: null,
      importMode: 'mirror',
      importSource: 'json_bundle_v2',
      participatingHarnesses: parsed.session.participatingHarnesses.length
        ? parsed.session.participatingHarnesses
        : [harnessId],
      contextSyncMode: 'auto',
      cwd: workspace.rootPath,
      worktreeBranch: null,
      title,
      status: 'idle',
      model: parsed.session.model ?? null,
      actualModel: parsed.session.actualModel ?? null,
      modelReroutedReason: null,
      reasoningEffort: parsed.session.reasoningEffort ?? null,
      permissionMode: parsed.session.permissionMode ?? 'manual',
      lastSeq: 0,
      usage: null,
      pendingApprovalCount: 0,
      createdAt: parsed.session.createdAt || now,
      updatedAt: now,
    });

    // Restore events and TurnBlocks in exact order (batched when provider supports commitBatch)
    const sortedEvents = [...parsed.events].sort((a, b) => a.seq - b.seq);
    const sortedItems = [...parsed.items].sort((a, b) => a.seq - b.seq);
    const restoredItems: TurnBlockRecord[] = sortedItems.map((item) => ({
      ...item,
      itemId: `${created.id}:restored:${item.itemId}`,
      sessionId: created.id,
    }));

    if (this.data.commitBatch) {
      if (sortedEvents.length > 0 || restoredItems.length > 0) {
        await this.data.commitBatch(created.id, {
          events: sortedEvents.map((ev) => ({
            type: ev.type,
            turnId: ev.turnId,
            payload: scrubSecretPayload(ev.payload),
            createdAt: ev.createdAt,
          })),
          turnItems: restoredItems,
        });
      }
    } else {
      for (const ev of sortedEvents) {
        await this.data.appendEvent(created.id, ev.type, scrubSecretPayload(ev.payload), ev.turnId);
      }
      for (const record of restoredItems) {
        await this.data.upsertTurnItem(record);
      }
    }

    for (const record of restoredItems) {
      if (record.textBody.trim() && record.blockType !== 'secret_request') {
        this.enqueueIndexItem({
          sessionId: created.id,
          itemId: record.itemId,
          turnId: record.turnId,
          driverId: record.driverId,
          title,
          body: record.textBody,
        });
      }
    }

    if (parsed.taskState) {
      await this.data.upsertTaskState({
        ...parsed.taskState,
        sessionId: created.id,
        updatedAt: Date.now(),
      });
    }

    if (this.hooks) {
      await this.hooks.emitCanonical(created.id, 'session.imported', {
        source: 'json_bundle_v2',
        originalSessionId: parsed.session.originalId,
        redacted: parsed.redacted,
        itemCount: sortedItems.length,
      });
    }

    return (await this.data.getSession(created.id)) ?? created;
  }
}

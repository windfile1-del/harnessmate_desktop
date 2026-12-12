import fs from 'node:fs';
import path from 'node:path';

export const provides = ['session.data.v1', 'hm.session-data.v1'];

function randomId(prefix) {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

function peerOk(value) {
  return { ok: true, value };
}

function peerErr(code, message) {
  return { ok: false, error: { code, message } };
}

function emptyState() {
  return {
    version: 1,
    latestChangeSeq: 0,
    workspaces: {},
    sessions: {},
    eventsBySession: {},
    itemsBySession: {},
    bindingsBySession: {},
    runsBySession: {},
    turnReceiptsBySession: {},
    importMappings: {},
    importReceipts: {},
    changeLog: [],
  };
}

function resolveStorageFile(ctx, config) {
  const configured = typeof config?.storageFilePath === 'string' && config.storageFilePath.trim()
    ? config.storageFilePath.trim()
    : null;
  if (configured) return path.resolve(configured);
  const baseDir = ctx.runtime?.dataDirectory || process.cwd();
  return path.join(baseDir, `${ctx.instanceId || ctx.pluginId || 'session-data-json'}.store.json`);
}

function loadState(filePath) {
  try {
    if (!fs.existsSync(filePath)) return emptyState();
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    return { ...emptyState(), ...parsed };
  } catch {
    return emptyState();
  }
}

function persistStateAtomic(filePath, state) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(state, null, 2), 'utf8');
  fs.renameSync(tmpPath, filePath);
}

/**
 * External session.data.v1 / hm.session-data.v1 provider backed by its own
 * independent JSON file on disk (zero host SQLite, zero getStoreView).
 */
export async function apply(ctx, config = {}) {
  const instanceId = ctx.instanceId || ctx.pluginId || 'hm.plugin.session-data-json';
  const streamId = `json-file:${instanceId}`;
  const storageFile = resolveStorageFile(ctx, config);
  const state = loadState(storageFile);
  const snapshots = new Map();

  let active = true;
  let writable = true;
  let opQueue = Promise.resolve();

  const streamRef = () => ({
    providerInstanceId: instanceId,
    streamId,
    runId: ctx.runId,
  });

  const serialize = (fn) => {
    const next = opQueue.then(fn, fn);
    opQueue = next.then(() => undefined, () => undefined);
    return next;
  };

  const publishChannel = (event) => {
    if (!active || typeof ctx.services?.publish !== 'function') return;
    try {
      ctx.services.publish('session.data.v1', event);
    } catch {
      // Isolate channel errors from committed writes
    }
  };

  const appendChange = (change) => {
    state.latestChangeSeq += 1;
    const entry = {
      changeSeq: state.latestChangeSeq,
      kind: change.kind,
      sessionId: change.sessionId,
      workspaceId: change.workspaceId,
      itemId: change.itemId ?? null,
      committedAt: change.committedAt ?? Date.now(),
      ...(change.item !== undefined ? { item: change.item } : {}),
      ...(change.session !== undefined ? { session: change.session } : {}),
    };
    state.changeLog.push(entry);
    return entry.changeSeq;
  };

  const toSnapshotItem = (session, item) => ({
    sessionId: session.id,
    sessionTitle: session.title,
    workspaceId: session.workspaceId,
    itemId: item.itemId,
    turnId: item.turnId ?? '',
    turnSeq: item.seq ?? 0,
    driverId: item.driverId,
    blockType: item.blockType,
    textBody: item.textBody,
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
  });

  const toSessionSummary = (session) => ({
    id: session.id,
    workspaceId: session.workspaceId,
    title: session.title,
    harnessId: session.harnessId,
    harnessKind: session.harnessKind,
    status: session.status,
    updatedAt: session.updatedAt,
  });

  const dataService = {
    async getStreamInfo() {
      if (!active) return peerErr('plugin_disabled', `外部数据插件 ${instanceId} 已停用`);
      return peerOk({
        stream: streamRef(),
        latestChangeSeq: state.latestChangeSeq,
        writable,
      });
    },

    async listWorkspaces() {
      if (!active) return peerErr('plugin_disabled', `外部数据插件 ${instanceId} 已停用`);
      const workspaces = Object.values(state.workspaces).sort((a, b) => b.createdAt - a.createdAt);
      return peerOk({ workspaces, stream: streamRef() });
    },

    async getWorkspace(req) {
      if (!active) return peerErr('plugin_disabled', `外部数据插件 ${instanceId} 已停用`);
      return peerOk({ workspace: state.workspaces[req.workspaceId] ?? null });
    },

    async getWorkspaceByPath(req) {
      if (!active) return peerErr('plugin_disabled', `外部数据插件 ${instanceId} 已停用`);
      const found = Object.values(state.workspaces).find((w) => w.rootPath === req.rootPath) ?? null;
      return peerOk({ workspace: found });
    },

    async createWorkspace(req) {
      return serialize(async () => {
        if (!active || !writable) return peerErr('plugin_disabled', `外部数据插件 ${instanceId} 当前不可写入`);
        const existing = Object.values(state.workspaces).find(
          (w) => w.rootPath === req.rootPath || (req.id && w.id === req.id),
        );
        if (existing) return peerOk({ workspace: existing, created: false });
        const ws = {
          id: req.id || randomId('ws_json'),
          name: req.name,
          rootPath: req.rootPath,
          isGitRepo: Boolean(req.isGitRepo),
          gitBranch: req.gitBranch ?? null,
          createdAt: req.createdAt ?? Date.now(),
        };
        state.workspaces[ws.id] = ws;
        persistStateAtomic(storageFile, state);
        publishChannel({
          kind: 'workspace_changed',
          stream: streamRef(),
          changeSeq: state.latestChangeSeq,
          workspaceId: ws.id,
        });
        return peerOk({ workspace: ws, created: true });
      });
    },

    async updateWorkspaceGit(req) {
      return serialize(async () => {
        if (!active || !writable) return peerErr('plugin_disabled', `外部数据插件 ${instanceId} 当前不可写入`);
        const ws = state.workspaces[req.workspaceId];
        if (!ws) return peerOk({ workspace: null });
        const updated = { ...ws, isGitRepo: Boolean(req.isGitRepo), gitBranch: req.gitBranch ?? null };
        state.workspaces[req.workspaceId] = updated;
        persistStateAtomic(storageFile, state);
        return peerOk({ workspace: updated });
      });
    },

    async deleteWorkspace(req) {
      return serialize(async () => {
        if (!active || !writable) return peerErr('plugin_disabled', `外部数据插件 ${instanceId} 当前不可写入`);
        if (!state.workspaces[req.workspaceId]) return peerOk({ deleted: false });
        delete state.workspaces[req.workspaceId];
        for (const sess of Object.values(state.sessions)) {
          if (sess.workspaceId === req.workspaceId) {
            delete state.sessions[sess.id];
            delete state.eventsBySession[sess.id];
            delete state.itemsBySession[sess.id];
            delete state.bindingsBySession[sess.id];
            delete state.runsBySession[sess.id];
            delete state.turnReceiptsBySession[sess.id];
            appendChange({ kind: 'delete_session', sessionId: sess.id, workspaceId: req.workspaceId });
          }
        }
        persistStateAtomic(storageFile, state);
        publishChannel({
          kind: 'workspace_changed',
          stream: streamRef(),
          changeSeq: state.latestChangeSeq,
          workspaceId: req.workspaceId,
        });
        return peerOk({ deleted: true });
      });
    },

    async listSessions(req) {
      if (!active) return peerErr('plugin_disabled', `外部数据插件 ${instanceId} 已停用`);
      let sessions = Object.values(state.sessions);
      if (req?.workspaceId) sessions = sessions.filter((s) => s.workspaceId === req.workspaceId);
      if (req?.harnessId) sessions = sessions.filter((s) => s.harnessId === req.harnessId);
      if (!req?.includeArchived) sessions = sessions.filter((s) => s.status !== 'archived');
      sessions.sort((a, b) => b.updatedAt - a.updatedAt);
      return peerOk({ sessions, stream: streamRef() });
    },

    async getSession(req) {
      if (!active) return peerErr('plugin_disabled', `外部数据插件 ${instanceId} 已停用`);
      return peerOk({ session: state.sessions[req.sessionId] ?? null });
    },

    async createSession(req) {
      return serialize(async () => {
        if (!active || !writable) return peerErr('plugin_disabled', `外部数据插件 ${instanceId} 当前不可写入`);
        const now = Date.now();
        const s = req.session;
        const id = s.id || randomId('sess_json');
        const created = {
          id,
          workspaceId: s.workspaceId,
          harnessId: s.harnessId,
          harnessKind: s.harnessKind,
          nativeSessionId: s.nativeSessionId ?? null,
          parentSessionId: s.parentSessionId ?? null,
          forkedFromTurnSeq: s.forkedFromTurnSeq ?? null,
          forkMode: s.forkMode ?? null,
          importMode: s.importMode ?? null,
          importSource: s.importSource ?? null,
          participatingHarnesses: s.participatingHarnesses ?? [s.harnessId],
          contextSyncMode: s.contextSyncMode ?? 'auto',
          cwd: s.cwd,
          worktreeBranch: s.worktreeBranch ?? null,
          title: s.title,
          status: s.status || 'idle',
          model: s.model ?? null,
          actualModel: s.actualModel ?? null,
          modelReroutedReason: s.modelReroutedReason ?? null,
          reasoningEffort: s.reasoningEffort ?? null,
          permissionMode: s.permissionMode || 'manual',
          lastSeq: s.lastSeq ?? 0,
          usage: s.usage ?? null,
          pendingApprovalCount: s.pendingApprovalCount ?? 0,
          createdAt: s.createdAt ?? now,
          updatedAt: s.updatedAt ?? now,
        };
        state.sessions[id] = created;
        state.eventsBySession[id] = state.eventsBySession[id] ?? [];
        state.itemsBySession[id] = state.itemsBySession[id] ?? [];
        state.runsBySession[id] = state.runsBySession[id] ?? [];
        state.turnReceiptsBySession[id] = state.turnReceiptsBySession[id] ?? {};
        state.bindingsBySession[id] = [
          {
            sessionId: id,
            harnessId: created.harnessId,
            harnessKind: created.harnessKind,
            nativeSessionId: created.nativeSessionId,
            lastModel: created.model,
            lastActualModel: created.actualModel,
            lastEffort: created.reasoningEffort,
            syncedUpToSeq: created.lastSeq,
            driverUsed: null,
            updatedAt: created.updatedAt,
          },
        ];
        const changeSeq = appendChange({
          kind: 'upsert_session',
          sessionId: id,
          workspaceId: created.workspaceId,
          session: toSessionSummary(created),
        });
        persistStateAtomic(storageFile, state);
        publishChannel({
          kind: 'session_changed',
          stream: streamRef(),
          changeSeq,
          sessionId: id,
          workspaceId: created.workspaceId,
        });
        return peerOk({ session: created, stream: streamRef() });
      });
    },

    async updateSession(req) {
      return serialize(async () => {
        if (!active || !writable) return peerErr('plugin_disabled', `外部数据插件 ${instanceId} 当前不可写入`);
        const existing = state.sessions[req.sessionId];
        if (!existing) return peerOk({ session: null });
        const updated = { ...existing, ...req.patch, updatedAt: Date.now() };
        state.sessions[req.sessionId] = updated;
        const changeSeq = appendChange({
          kind: 'upsert_session',
          sessionId: updated.id,
          workspaceId: updated.workspaceId,
          session: toSessionSummary(updated),
        });
        persistStateAtomic(storageFile, state);
        publishChannel({
          kind: 'session_changed',
          stream: streamRef(),
          changeSeq,
          sessionId: updated.id,
          workspaceId: updated.workspaceId,
        });
        return peerOk({ session: updated });
      });
    },

    async deleteSession(req) {
      return serialize(async () => {
        if (!active || !writable) return peerErr('plugin_disabled', `外部数据插件 ${instanceId} 当前不可写入`);
        const existing = state.sessions[req.sessionId];
        if (!existing) return peerOk({ deleted: false });
        delete state.sessions[req.sessionId];
        delete state.eventsBySession[req.sessionId];
        delete state.itemsBySession[req.sessionId];
        delete state.bindingsBySession[req.sessionId];
        delete state.runsBySession[req.sessionId];
        delete state.turnReceiptsBySession[req.sessionId];
        const changeSeq = appendChange({
          kind: 'delete_session',
          sessionId: req.sessionId,
          workspaceId: existing.workspaceId,
        });
        persistStateAtomic(storageFile, state);
        publishChannel({
          kind: 'session_deleted',
          stream: streamRef(),
          changeSeq,
          sessionId: req.sessionId,
          workspaceId: existing.workspaceId,
        });
        return peerOk({ deleted: true });
      });
    },

    async listEvents(req) {
      if (!active) return peerErr('plugin_disabled', `外部数据插件 ${instanceId} 已停用`);
      const all = state.eventsBySession[req.sessionId] ?? [];
      const afterSeq = typeof req.afterSeq === 'number' ? Math.max(0, Math.floor(req.afterSeq)) : 0;
      const limit = typeof req.limit === 'number' ? Math.min(4000, Math.max(1, Math.floor(req.limit))) : 500;
      let filtered = all.filter((e) => e.seq > afterSeq);
      if (typeof req.throughSeq === 'number') filtered = filtered.filter((e) => e.seq <= req.throughSeq);
      if (typeof req.beforeSeq === 'number') filtered = filtered.filter((e) => e.seq < req.beforeSeq);
      if (req.turnId) filtered = filtered.filter((e) => e.turnId === req.turnId);
      if (req.tail || req.beforeSeq !== undefined) {
        const sliced = filtered.slice(-limit);
        const earliestSeq = sliced.length > 0 ? sliced[0].seq : null;
        return peerOk({
          sessionId: req.sessionId,
          stream: streamRef(),
          events: sliced,
          lastSeq: sliced.length > 0 ? sliced[sliced.length - 1].seq : afterSeq,
          nextAfterSeq: null,
          hasMore: false,
          earliestSeq,
          hasEarlier: earliestSeq !== null ? all.some((e) => e.seq > afterSeq && e.seq < earliestSeq) : false,
        });
      }
      const hasMore = filtered.length > limit;
      const sliced = hasMore ? filtered.slice(0, limit) : filtered;
      return peerOk({
        sessionId: req.sessionId,
        stream: streamRef(),
        events: sliced,
        lastSeq: sliced.length > 0 ? sliced[sliced.length - 1].seq : afterSeq,
        nextAfterSeq: hasMore && sliced.length > 0 ? sliced[sliced.length - 1].seq : null,
        hasMore,
        earliestSeq: sliced.length > 0 ? sliced[0].seq : null,
        hasEarlier: afterSeq > 0,
      });
    },

    async appendEvent(req) {
      return serialize(async () => {
        if (!active || !writable) return peerErr('plugin_disabled', `外部数据插件 ${instanceId} 当前不可写入`);
        const session = state.sessions[req.sessionId];
        if (!session) return peerErr('not_found', `会话不存在: ${req.sessionId}`);
        const now = req.createdAt ?? Date.now();
        const seq = (session.lastSeq || 0) + 1;
        const ev = {
          sessionId: req.sessionId,
          seq,
          type: req.type,
          turnId: req.turnId ?? null,
          payload: req.payload ?? {},
          createdAt: now,
        };
        session.lastSeq = seq;
        session.updatedAt = now;
        (state.eventsBySession[req.sessionId] ??= []).push(ev);
        persistStateAtomic(storageFile, state);
        publishChannel({
          kind: 'events_committed',
          stream: streamRef(),
          changeSeq: state.latestChangeSeq,
          sessionId: session.id,
          workspaceId: session.workspaceId,
          events: [ev],
        });
        return peerOk({ event: ev, stream: streamRef() });
      });
    },

    async listTurnItems(req) {
      if (!active) return peerErr('plugin_disabled', `外部数据插件 ${instanceId} 已停用`);
      let items = [...(state.itemsBySession[req.sessionId] ?? [])];
      if (req.afterSeq !== undefined) items = items.filter((i) => i.seq > req.afterSeq);
      if (req.beforeSeq !== undefined) items = items.filter((i) => i.seq < req.beforeSeq);
      if (req.turnId) items = items.filter((i) => i.turnId === req.turnId);
      if (req.blockTypes?.length) items = items.filter((i) => req.blockTypes.includes(i.blockType));
      items.sort((a, b) => a.seq - b.seq || a.createdAt - b.createdAt);
      const limit = typeof req.limit === 'number' ? Math.min(2000, Math.max(1, Math.floor(req.limit))) : 50;
      const sliced = items.slice(0, limit);
      const nextSeq = items.length > limit && sliced.length > 0 ? sliced[sliced.length - 1].seq : null;
      return peerOk({ items: sliced, nextSeq, stream: streamRef() });
    },

    async getTurnItem(req) {
      if (!active) return peerErr('plugin_disabled', `外部数据插件 ${instanceId} 已停用`);
      const item = (state.itemsBySession[req.sessionId] ?? []).find((i) => i.itemId === req.itemId);
      if (!item) return peerOk(null);
      const offset = typeof req.textOffset === 'number' ? Math.max(0, Math.floor(req.textOffset)) : 0;
      const maxChars = typeof req.maxChars === 'number' ? Math.min(64_000, Math.max(1, Math.floor(req.maxChars))) : Math.max(1, item.textBody.length || 1);
      const text = item.textBody.slice(offset, offset + maxChars);
      const nextTextOffset = offset + maxChars < item.textBody.length ? offset + maxChars : null;
      return peerOk({
        item,
        text,
        totalChars: item.textBody.length,
        textOffset: offset,
        nextTextOffset,
        hasMore: nextTextOffset !== null,
      });
    },

    async upsertTurnItem(req) {
      return serialize(async () => {
        if (!active || !writable) return peerErr('plugin_disabled', `外部数据插件 ${instanceId} 当前不可写入`);
        const item = req.item;
        const list = (state.itemsBySession[item.sessionId] ??= []);
        const idx = list.findIndex((i) => i.itemId === item.itemId);
        if (idx >= 0) list[idx] = item;
        else list.push(item);
        const sess = state.sessions[item.sessionId];
        if (sess && item.blockType !== 'secret_request' && (item.textBody || '').trim()) {
          appendChange({
            kind: 'upsert_item',
            sessionId: sess.id,
            workspaceId: sess.workspaceId,
            itemId: item.itemId,
            item: toSnapshotItem(sess, item),
            committedAt: item.updatedAt,
          });
        }
        persistStateAtomic(storageFile, state);
        return peerOk({ item });
      });
    },

    async settleRunningTurnItems(req) {
      return serialize(async () => {
        if (!active || !writable) return peerErr('plugin_disabled', `外部数据插件 ${instanceId} 当前不可写入`);
        const now = Date.now();
        let settledCount = 0;
        const targetIds = req.sessionId ? [req.sessionId] : Object.keys(state.itemsBySession);
        for (const sid of targetIds) {
          for (const item of state.itemsBySession[sid] ?? []) {
            if (item.status === 'pending' || item.status === 'running') {
              item.status = req.status;
              item.updatedAt = now;
              settledCount += 1;
            }
          }
        }
        persistStateAtomic(storageFile, state);
        return peerOk({ settledCount });
      });
    },

    async commitBatch(req) {
      return serialize(async () => {
        if (!active || !writable) return peerErr('plugin_disabled', `外部数据插件 ${instanceId} 当前不可写入`);
        const session = state.sessions[req.sessionId];
        if (!session) return peerErr('not_found', `会话不存在: ${req.sessionId}`);
        const now = Date.now();

        if (req.sessionPatch) {
          Object.assign(session, req.sessionPatch, { updatedAt: now });
        }
        if (req.runStart) {
          (state.runsBySession[req.sessionId] ??= []).unshift(req.runStart);
        }
        if (req.runFinish) {
          const runs = state.runsBySession[req.sessionId] ?? [];
          const target = runs.find((r) => r.runId === req.runFinish.runId);
          if (target) {
            target.status = req.runFinish.status;
            if (req.runFinish.failureClass !== undefined) target.failureClass = req.runFinish.failureClass;
            if (req.runFinish.usage !== undefined) target.usage = req.runFinish.usage;
            target.endedAt = req.runFinish.endedAt ?? now;
          }
        }
        if (req.bindingUpsert) {
          const list = (state.bindingsBySession[req.sessionId] ??= []);
          const idx = list.findIndex((b) => b.harnessId === req.bindingUpsert.harnessId);
          if (idx >= 0) list[idx] = req.bindingUpsert;
          else list.push(req.bindingUpsert);
        }
        if (req.settleRunningItemsStatus) {
          for (const item of state.itemsBySession[req.sessionId] ?? []) {
            if (item.status === 'pending' || item.status === 'running') {
              item.status = req.settleRunningItemsStatus;
              item.updatedAt = now;
            }
          }
        }

        const committedEvents = [];
        const evList = (state.eventsBySession[req.sessionId] ??= []);
        for (const evInput of req.events ?? []) {
          const seq = (session.lastSeq || 0) + 1;
          session.lastSeq = seq;
          const ev = {
            sessionId: req.sessionId,
            seq,
            type: evInput.type,
            turnId: evInput.turnId ?? null,
            payload: evInput.payload ?? {},
            createdAt: evInput.createdAt ?? now,
          };
          evList.push(ev);
          committedEvents.push(ev);
        }

        const fallbackSeq = committedEvents.length > 0 ? committedEvents[committedEvents.length - 1].seq : session.lastSeq;
        const itemList = (state.itemsBySession[req.sessionId] ??= []);
        for (const itemInput of req.turnItems ?? []) {
          const item = {
            ...itemInput,
            sessionId: req.sessionId,
            seq: typeof itemInput.seq === 'number' ? itemInput.seq : fallbackSeq,
          };
          const idx = itemList.findIndex((i) => i.itemId === item.itemId);
          if (idx >= 0) itemList[idx] = item;
          else itemList.push(item);
          if (item.blockType !== 'secret_request' && (item.textBody || '').trim()) {
            appendChange({
              kind: 'upsert_item',
              sessionId: session.id,
              workspaceId: session.workspaceId,
              itemId: item.itemId,
              item: toSnapshotItem(session, item),
              committedAt: item.updatedAt,
            });
          }
        }

        if (req.turnReceipt) {
          (state.turnReceiptsBySession[req.sessionId] ??= {})[req.turnReceipt.requestId] = req.turnReceipt;
        }

        const changeSeq = appendChange({
          kind: 'upsert_session',
          sessionId: session.id,
          workspaceId: session.workspaceId,
          session: toSessionSummary(session),
          committedAt: now,
        });

        persistStateAtomic(storageFile, state);
        const committedAt = Date.now();
        const trace = {
          ...(req.trace?.runtimeReceivedAt !== undefined ? { runtimeReceivedAt: req.trace.runtimeReceivedAt } : {}),
          committedAt,
        };
        publishChannel({
          kind: committedEvents.length > 0 ? 'events_committed' : 'session_changed',
          stream: streamRef(),
          changeSeq,
          sessionId: session.id,
          workspaceId: session.workspaceId,
          ...(committedEvents.length > 0 ? { events: committedEvents } : {}),
          trace,
        });

        return peerOk({
          stream: streamRef(),
          session,
          committedEvents,
          latestSeq: session.lastSeq,
          changeSeq,
          trace,
        });
      });
    },

    async listSessionRuns(req) {
      if (!active) return peerErr('plugin_disabled', `外部数据插件 ${instanceId} 已停用`);
      const runs = (state.runsBySession[req.sessionId] ?? []).slice(0, req.limit ?? 100);
      return peerOk({ runs });
    },

    async startSessionRun(req) {
      return serialize(async () => {
        if (!active || !writable) return peerErr('plugin_disabled', `外部数据插件 ${instanceId} 当前不可写入`);
        (state.runsBySession[req.run.sessionId] ??= []).unshift(req.run);
        persistStateAtomic(storageFile, state);
        return peerOk({ run: req.run });
      });
    },

    async finishSessionRun(req) {
      return serialize(async () => {
        if (!active || !writable) return peerErr('plugin_disabled', `外部数据插件 ${instanceId} 当前不可写入`);
        for (const list of Object.values(state.runsBySession)) {
          const target = list.find((r) => r.runId === req.runId);
          if (target) {
            target.status = req.status;
            if (req.failureClass !== undefined) target.failureClass = req.failureClass;
            if (req.usage !== undefined) target.usage = req.usage;
            target.endedAt = req.endedAt ?? Date.now();
          }
        }
        persistStateAtomic(storageFile, state);
        return peerOk({ updated: true });
      });
    },

    async getTurnReceipt(req) {
      if (!active) return peerErr('plugin_disabled', `外部数据插件 ${instanceId} 已停用`);
      return peerOk({ receipt: state.turnReceiptsBySession[req.sessionId]?.[req.requestId] ?? null });
    },

    async recordTurnReceipt(req) {
      return serialize(async () => {
        if (!active || !writable) return peerErr('plugin_disabled', `外部数据插件 ${instanceId} 当前不可写入`);
        const map = (state.turnReceiptsBySession[req.receipt.sessionId] ??= {});
        const existing = map[req.receipt.requestId];
        if (existing && existing.requestHash && req.receipt.requestHash && existing.requestHash !== req.receipt.requestHash) {
          return peerOk({ receipt: existing, conflict: true });
        }
        map[req.receipt.requestId] = req.receipt;
        persistStateAtomic(storageFile, state);
        return peerOk({ receipt: req.receipt, conflict: false });
      });
    },

    async getHarnessBinding(req) {
      if (!active) return peerErr('plugin_disabled', `外部数据插件 ${instanceId} 已停用`);
      const binding = (state.bindingsBySession[req.sessionId] ?? []).find((b) => b.harnessId === req.harnessId) ?? null;
      return peerOk({ binding });
    },

    async listHarnessBindings(req) {
      if (!active) return peerErr('plugin_disabled', `外部数据插件 ${instanceId} 已停用`);
      return peerOk({ bindings: state.bindingsBySession[req.sessionId] ?? [] });
    },

    async upsertHarnessBinding(req) {
      return serialize(async () => {
        if (!active || !writable) return peerErr('plugin_disabled', `外部数据插件 ${instanceId} 当前不可写入`);
        const list = (state.bindingsBySession[req.binding.sessionId] ??= []);
        const idx = list.findIndex((b) => b.harnessId === req.binding.harnessId);
        if (idx >= 0) list[idx] = req.binding;
        else list.push(req.binding);
        persistStateAtomic(storageFile, state);
        return peerOk({ binding: req.binding });
      });
    },

    async readSearchSnapshot(req = {}) {
      if (!active) return peerErr('plugin_disabled', `外部数据插件 ${instanceId} 已停用`);
      const limit = typeof req.limit === 'number' ? Math.min(1000, Math.max(1, Math.floor(req.limit))) : 200;
      let snapshotId = req.snapshotId;
      let snap = snapshotId ? snapshots.get(snapshotId) : undefined;
      if (!snap) {
        const items = [];
        for (const sess of Object.values(state.sessions)) {
          if (req.workspaceId && sess.workspaceId !== req.workspaceId) continue;
          for (const item of state.itemsBySession[sess.id] ?? []) {
            if (item.blockType !== 'secret_request' && (item.textBody || '').trim()) {
              items.push(toSnapshotItem(sess, item));
            }
          }
        }
        snapshotId = randomId('snap_json');
        snap = { watermarkSeq: state.latestChangeSeq, items };
        snapshots.set(snapshotId, snap);
      }
      const offset = req.cursor ? Number.parseInt(req.cursor, 10) : 0;
      const sliced = snap.items.slice(offset, offset + limit);
      const nextCursor = offset + sliced.length < snap.items.length ? String(offset + sliced.length) : null;
      return peerOk({
        snapshotId,
        stream: streamRef(),
        watermarkSeq: snap.watermarkSeq,
        cursor: { providerInstanceId: instanceId, streamId, seq: snap.watermarkSeq },
        items: sliced,
        nextCursor,
      });
    },

    async readCommittedChanges(req = {}) {
      if (!active) return peerErr('plugin_disabled', `外部数据插件 ${instanceId} 已停用`);
      const afterSeq = typeof req.afterSeq === 'number' ? Math.max(0, Math.floor(req.afterSeq)) : 0;
      const limit = typeof req.limit === 'number' ? Math.min(1000, Math.max(1, Math.floor(req.limit))) : 200;
      let filtered = state.changeLog.filter((c) => c.changeSeq > afterSeq);
      if (req.workspaceId) filtered = filtered.filter((c) => c.workspaceId === req.workspaceId);
      const hasMore = filtered.length > limit;
      const changes = hasMore ? filtered.slice(0, limit) : filtered;
      return peerOk({
        stream: streamRef(),
        changes,
        latestSeq: state.latestChangeSeq,
        cursor: { providerInstanceId: instanceId, streamId, seq: state.latestChangeSeq },
        hasMore,
      });
    },

    async getUsageAggregatesByInstance() {
      if (!active) return peerErr('plugin_disabled', `外部数据插件 ${instanceId} 已停用`);
      return peerOk({ aggregates: [] });
    },

    async getLatestCompletedTurnSeq(req) {
      if (!active) return peerErr('plugin_disabled', `外部数据插件 ${instanceId} 已停用`);
      const events = state.eventsBySession[req.sessionId] ?? [];
      for (let i = events.length - 1; i >= 0; i -= 1) {
        if (events[i].type === 'turn.completed' && events[i].turnId) {
          return peerOk({ seq: events[i].seq });
        }
      }
      return peerOk({ seq: 0 });
    },

    async lookupNativeMapping(req) {
      if (!active) return peerErr('plugin_disabled', `外部数据插件 ${instanceId} 已停用`);
      const sid = state.importMappings[`${req.sourceId}::${req.nativeSessionId}`] ?? null;
      return peerOk({ existingSessionId: sid, matchedVia: sid ? 'mapping' : null });
    },

    async lookupReceipt(req) {
      if (!active) return peerErr('plugin_disabled', `外部数据插件 ${instanceId} 已停用`);
      const rec = state.importReceipts[req.requestId];
      if (!rec) return peerOk({ found: false });
      if (rec.requestHash !== req.requestHash) return peerOk({ found: true, conflict: true });
      return peerOk({ found: true, conflict: false, result: rec.result });
    },

    async resolveTargetWorkspace(req) {
      if (!active) return peerErr('plugin_disabled', `外部数据插件 ${instanceId} 已停用`);
      const ws = req.workspaceId ? state.workspaces[req.workspaceId] : Object.values(state.workspaces)[0];
      if (!ws) {
        return peerOk({
          targetWorkspaceId: null,
          targetWorkspacePath: req.cwd ?? null,
          hasLocalCwd: Boolean(req.cwd),
          importable: Boolean(req.cwd),
        });
      }
      return peerOk({
        targetWorkspaceId: ws.id,
        targetWorkspacePath: ws.rootPath,
        hasLocalCwd: Boolean(req.cwd),
        importable: true,
      });
    },

    async commitNativeImport(req) {
      return serialize(async () => {
        if (!active || !writable) return peerErr('plugin_disabled', `外部数据插件 ${instanceId} 当前不可写入`);
        const existingRec = state.importReceipts[req.requestId];
        if (existingRec) {
          if (existingRec.requestHash !== req.requestHash) {
            return peerErr('conflict', `requestId ${req.requestId} 已绑定到不同的导入请求`);
          }
          return peerOk({ ...existingRec.result, disposition: 'reused' });
        }
        const mapKey = `${req.ref.sourceId}::${req.ref.nativeSessionId}`;
        if (req.mode === 'attach' && state.importMappings[mapKey]) {
          const result = {
            sessionId: state.importMappings[mapKey],
            disposition: 'reused',
            partial: false,
            warnings: [],
            mode: 'attach',
          };
          state.importReceipts[req.requestId] = { requestHash: req.requestHash, result };
          persistStateAtomic(storageFile, state);
          return peerOk(result);
        }
        const ws = (req.workspaceId && state.workspaces[req.workspaceId]) || Object.values(state.workspaces)[0];
        if (!ws) return peerErr('not_importable', '外部数据插件中无目标工作区');
        const createdRes = await dataService.createSession({
          session: {
            workspaceId: ws.id,
            harnessId: req.harnessKind || 'acp',
            harnessKind: req.harnessKind || 'acp',
            nativeSessionId: req.mode === 'attach' ? req.ref.nativeSessionId : null,
            importMode: req.mode,
            importSource: req.ref.sourceId,
            cwd: ws.rootPath,
            title: req.title || `Imported ${req.ref.nativeSessionId.slice(0, 8)}`,
            status: 'idle',
            model: null,
            reasoningEffort: null,
            permissionMode: 'manual',
          },
        });
        if (!createdRes.ok) return createdRes;
        const sid = createdRes.value.session.id;
        for (const item of req.items ?? []) {
          await dataService.appendEvent({
            sessionId: sid,
            type: item.role === 'user' ? 'message.user' : 'message.assistant.completed',
            turnId: 'import_1',
            payload: { text: item.text, imported: true },
            createdAt: item.timestamp ?? Date.now(),
          });
        }
        if (req.mode === 'attach') state.importMappings[mapKey] = sid;
        const result = {
          sessionId: sid,
          disposition: 'created',
          partial: Boolean(req.partial),
          warnings: req.warnings ?? [],
          mode: req.mode,
        };
        state.importReceipts[req.requestId] = { requestHash: req.requestHash, result };
        persistStateAtomic(storageFile, state);
        return peerOk(result);
      });
    },

    async commitBundleImport() {
      return peerErr('not_supported', 'JSON 样本暂不实现 bundle 导入');
    },

    async recoverCrashState() {
      return serialize(async () => {
        if (!active || !writable) return peerErr('plugin_disabled', `外部数据插件 ${instanceId} 当前不可写入`);
        const now = Date.now();
        let recoveredRuns = 0;
        let recoveredItems = 0;
        for (const receipts of Object.values(state.turnReceiptsBySession)) {
          for (const receipt of Object.values(receipts)) {
            if (receipt.status === 'running') Object.assign(receipt, { status: 'unknown', updatedAt: now });
          }
        }
        for (const session of Object.values(state.sessions)) {
          if (session.status === 'running' || (session.status === 'awaiting_approval' &&
              state.runsBySession[session.id]?.some(run => run.status === 'running'))) {
            Object.assign(session, { status: 'error', updatedAt: now });
          }
        }
        for (const list of Object.values(state.runsBySession)) {
          for (const run of list) {
            if (run.status === 'running') {
              run.status = 'interrupted';
              run.failureClass = 'process_exit';
              run.endedAt = now;
              recoveredRuns += 1;
            }
          }
        }
        for (const list of Object.values(state.itemsBySession)) {
          for (const item of list) {
            if (item.status === 'pending' || item.status === 'running') {
              item.status = 'interrupted';
              item.updatedAt = now;
              recoveredItems += 1;
            }
          }
        }
        persistStateAtomic(storageFile, state);
        return peerOk({ recoveredRuns, recoveredItems });
      });
    },

    async updateSessionForkMeta(req) {
      return serialize(async () => {
        if (!active || !writable) return peerErr('plugin_disabled', `外部数据插件 ${instanceId} 当前不可写入`);
        const s = state.sessions[req.sessionId];
        if (!s) return peerErr('not_found', `会话不存在: ${req.sessionId}`);
        s.parentSessionId = req.parentSessionId ?? null;
        s.forkedFromTurnSeq = req.forkedFromTurnSeq ?? null;
        s.forkMode = req.forkMode ?? null;
        s.updatedAt = Date.now();
        persistStateAtomic(storageFile, state);
        return peerOk({ ok: true });
      });
    },

    async getNativeHistory() {
      if (!active) return peerErr('plugin_disabled', `外部数据插件 ${instanceId} 已停用`);
      return peerOk(null);
    },
  };

  const legacyCompatService = {
    lookupNativeMapping: async (p) => (await dataService.lookupNativeMapping(p)).value,
    lookupReceipt: async (p) => (await dataService.lookupReceipt(p)).value,
    resolveTargetWorkspace: async (p) => (await dataService.resolveTargetWorkspace(p)).value,
    listWorkspaces: async () => (await dataService.listWorkspaces()).value.workspaces,
    commitNativeImport: (p) => dataService.commitNativeImport(p),
    commitBundleImport: (p) => dataService.commitBundleImport(p),
    readSearchSnapshot: async (r) => (await dataService.readSearchSnapshot(r)).value,
    readCommittedChanges: async (r) => (await dataService.readCommittedChanges(r)).value,
  };

  ctx.provide('session.data.v1', dataService, {
    version: '1.0.0',
    metadata: { role: 'session-data', engine: 'json-file', streamId, storageFile },
  });
  ctx.provide('hm.session-data.v1', legacyCompatService, {
    version: '1.0.0',
    metadata: { role: 'session-data-adapter', engine: 'json-file', compatFor: 'session.data.v1' },
  });

  ctx.effect(() => () => {
    writable = false;
    active = false;
  });
}

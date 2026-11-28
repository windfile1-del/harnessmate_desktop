import crypto from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { PROTOCOL_VERSION } from '@harnessmate/protocol';
import { WebSocket, WebSocketServer } from 'ws';
import {
  isReservedServiceName,
  type AuthPrincipalV1,
  type Disposer,
} from '@harnessmate/plugin-api';
import { perfDiagnostics } from '../core/perf-diagnostics.js';
import type { PluginManager } from '../plugins/plugin-manager.js';
import {
  isLocalBrowserRequest,
  isLoopbackAddress,
  type KernelAuthRegistry,
} from './auth.js';

export interface WsConnectionContext {
  readonly id: string;
  readonly ws: WebSocket;
  readonly principal: AuthPrincipalV1;
  readonly isLocal: boolean;
  send(frame: Record<string, unknown>): void;
  onClose(cleanup: () => void): Disposer;
}

export type WsPluginFrameHandler = (
  conn: WsConnectionContext,
  frame: Record<string, unknown>,
) => Promise<void> | void;

export type WsUpgradeMatcher = (url: URL, request: IncomingMessage) => boolean;
export type WsUpgradeHandler = (request: IncomingMessage, socket: Duplex, head: Buffer) => void;
export type WsConnectionHook = (conn: WsConnectionContext) => Disposer | void;

export interface WsGatewayDeps {
  desktopId: string;
  desktopName: string;
  auth: KernelAuthRegistry;
  pluginManager?: PluginManager;
}

interface ActiveWsConnection {
  ctx: WsConnectionContext;
  closeListeners: Set<() => void>;
}

/**
 * Minimal kernel WebSocket transport gateway.
 *
 * Handles ONLY:
 * - Generic connection authentication via `KernelAuthRegistry`
 * - Immediate connection termination on principal/auth-owner revocation
 * - Generic transport frames: `hello`, `ping`/`pong`, `plugins_changed` (local),
 *   `subscribe_service`/`unsubscribe_service`/`service_batch` (with bounded queue & optional sessionId filter)
 * - Revocable plugin-registered WS frame handlers, upgrade handlers, and connection hooks
 *
 * Zero hardcoded domain/remote frames or business service imports live here.
 */
export class WsGateway {
  private readonly wss: WebSocketServer;
  private readonly connections = new Map<WebSocket, ActiveWsConnection>();
  private readonly localSockets = new Set<WebSocket>();
  private readonly frameHandlers = new Map<string, { ownerInstanceId: string; handler: WsPluginFrameHandler }>();
  private readonly upgradeHandlers: Array<{
    ownerInstanceId: string;
    matcher: WsUpgradeMatcher;
    handler: WsUpgradeHandler;
  }> = [];
  private readonly connectionHooks: Array<{ ownerInstanceId: string; hook: WsConnectionHook }> = [];
  private readonly revokeUnsub: Disposer;

  constructor(private readonly deps: WsGatewayDeps) {
    this.wss = new WebSocketServer({ noServer: true });
    this.revokeUnsub = this.deps.auth.onRevoke((event) => {
      for (const [ws, entry] of [...this.connections.entries()]) {
        const matchPrincipal =
          event.principalId !== undefined && entry.ctx.principal.principalId === event.principalId;
        const matchOwner =
          event.ownerInstanceId !== undefined && entry.ctx.principal.ownerInstanceId === event.ownerInstanceId;
        if (matchPrincipal || matchOwner) {
          const code = matchPrincipal ? 4001 : 4002;
          try {
            ws.close(code, event.reason.slice(0, 120));
          } catch {
            ws.terminate();
          }
        }
      }
    });
  }

  registerFrameHandler(
    ownerInstanceId: string,
    ops: readonly string[],
    handler: WsPluginFrameHandler,
  ): Disposer {
    const entry = { ownerInstanceId, handler };
    for (const op of ops) {
      this.frameHandlers.set(op, entry);
    }
    return () => {
      for (const op of ops) {
        if (this.frameHandlers.get(op) === entry) {
          this.frameHandlers.delete(op);
        }
      }
    };
  }

  registerUpgradeHandler(
    ownerInstanceId: string,
    matcher: WsUpgradeMatcher,
    handler: WsUpgradeHandler,
  ): Disposer {
    const entry = { ownerInstanceId, matcher, handler };
    this.upgradeHandlers.push(entry);
    return () => {
      const idx = this.upgradeHandlers.indexOf(entry);
      if (idx >= 0) this.upgradeHandlers.splice(idx, 1);
    };
  }

  registerConnectionHook(ownerInstanceId: string, hook: WsConnectionHook): Disposer {
    const entry = { ownerInstanceId, hook };
    this.connectionHooks.push(entry);
    const activeCleanups = new Set<() => void>();
    for (const conn of this.connections.values()) {
      try {
        const cleanup = hook(conn.ctx);
        if (typeof cleanup === 'function') {
          const wrapped = () => {
            if (activeCleanups.delete(wrapped)) cleanup();
          };
          activeCleanups.add(wrapped);
          conn.ctx.onClose(wrapped);
        }
      } catch {
        // isolate hook error
      }
    }
    return () => {
      const idx = this.connectionHooks.indexOf(entry);
      if (idx >= 0) this.connectionHooks.splice(idx, 1);
      for (const cleanup of [...activeCleanups]) {
        try {
          cleanup();
        } catch {
          // ignore
        }
      }
      activeCleanups.clear();
    };
  }

  broadcastLocal(frame: Record<string, unknown>): void {
    for (const ws of this.localSockets) {
      this.send(ws, frame);
    }
  }

  notifyPluginsChanged(): void {
    this.broadcastLocal({ op: 'plugins_changed' });
  }

  handleUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer): void {
    const url = new URL(request.url ?? '/', 'http://localhost');

    for (const candidate of [...this.upgradeHandlers]) {
      try {
        if (candidate.matcher(url, request)) {
          candidate.handler(request, socket, head);
          return;
        }
      } catch {
        // ignore failing matcher
      }
    }

    if (url.pathname !== '/api/v1/ws') {
      socket.destroy();
      return;
    }

    const authHeader = request.headers.authorization;
    const headerToken = authHeader?.startsWith('Bearer ') ? authHeader.slice(7).trim() : undefined;
    const queryToken = url.searchParams.get('token') ?? undefined;

    void this.deps.auth
      .authenticate(request.socket.remoteAddress, headerToken ?? queryToken)
      .then((principal) => {
        if (!principal) {
          socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
          socket.destroy();
          return;
        }
        if (principal.kind === 'local' && !isLocalBrowserRequest(request.headers)) {
          socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
          socket.destroy();
          return;
        }

        const isLocal = principal.kind === 'local' && isLoopbackAddress(request.socket.remoteAddress);
        this.wss.handleUpgrade(request, socket, head, (ws) => {
          this.handleConnection(ws, principal, isLocal);
        });
      })
      .catch(() => {
        socket.write('HTTP/1.1 500 Internal Server Error\r\n\r\n');
        socket.destroy();
      });
  }

  close(): void {
    this.revokeUnsub();
    for (const client of this.wss.clients) {
      client.close(1001, 'Daemon shutting down');
    }
    this.wss.close();
  }

  private handleConnection(ws: WebSocket, principal: AuthPrincipalV1, isLocal: boolean): void {
    const closeListeners = new Set<() => void>();
    const connId = crypto.randomUUID();
    const ctx: WsConnectionContext = {
      id: connId,
      ws,
      principal,
      isLocal,
      send: (frame) => this.send(ws, frame),
      onClose: (cleanup) => {
        closeListeners.add(cleanup);
        return () => {
          closeListeners.delete(cleanup);
        };
      },
    };
    const record: ActiveWsConnection = { ctx, closeListeners };
    this.connections.set(ws, record);
    if (isLocal) {
      this.localSockets.add(ws);
    }

    for (const { hook } of [...this.connectionHooks]) {
      try {
        const cleanup = hook(ctx);
        if (typeof cleanup === 'function') closeListeners.add(cleanup);
      } catch {
        // isolate plugin connection hooks
      }
    }

    const serviceUnsubs = new Map<string, () => void>();
    closeListeners.add(() => {
      for (const unsub of [...serviceUnsubs.values()]) unsub();
      serviceUnsubs.clear();
    });

    this.send(ws, {
      op: 'hello',
      protocolVersion: PROTOCOL_VERSION,
      desktopId: this.deps.desktopId,
      desktopName: this.deps.desktopName,
    });

    ws.on('message', async (raw) => {
      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(raw.toString('utf8'));
      } catch {
        this.send(ws, { op: 'error', code: 'INVALID_JSON', message: 'Expected valid JSON frame' });
        return;
      }

      if (!parsedJson || typeof parsedJson !== 'object' || typeof (parsedJson as { op?: unknown }).op !== 'string') {
        this.send(ws, { op: 'error', code: 'INVALID_FRAME', message: 'Frame must contain string op' });
        return;
      }

      const frame = parsedJson as Record<string, unknown>;
      const op = String(frame.op);

      if (op === 'ping') {
        this.send(ws, { op: 'pong', ts: typeof frame.ts === 'number' ? frame.ts : Date.now() });
        return;
      }

      if (op === 'unsubscribe_service') {
        const subId = typeof frame.subscriptionId === 'string' ? frame.subscriptionId : '';
        if (subId) {
          serviceUnsubs.get(subId)?.();
          serviceUnsubs.delete(subId);
        }
        return;
      }

      if (op === 'subscribe_service') {
        const subscriptionId = typeof frame.subscriptionId === 'string' ? frame.subscriptionId : '';
        const contract = typeof frame.contract === 'string' ? frame.contract : '';
        const instanceId = typeof frame.instanceId === 'string' ? frame.instanceId : '';
        const runId = typeof frame.runId === 'string' ? frame.runId : undefined;
        const filter =
          frame.filter && typeof frame.filter === 'object'
            ? (frame.filter as { sessionId?: string })
            : undefined;
        const filterSessionId =
          typeof filter?.sessionId === 'string' && filter.sessionId.trim()
            ? filter.sessionId.trim()
            : undefined;

        if (!subscriptionId || !contract || !instanceId) {
          this.send(ws, { op: 'error', code: 'INVALID_FRAME', message: 'Invalid subscribe_service frame' });
          return;
        }

        serviceUnsubs.get(subscriptionId)?.();
        serviceUnsubs.delete(subscriptionId);
        const pm = this.deps.pluginManager;
        const provider = pm?.host.getServiceRecordByInstance(instanceId, contract);
        const sendBatch = (
          events: Array<{ seq: number; emittedAt: number; payload: Record<string, unknown> }>,
          reset = false,
          meta?: { serverFlushedAt?: number; queueDepth?: number; backlogMs?: number },
        ) =>
          this.send(ws, {
            op: 'service_batch',
            subscriptionId,
            instanceId,
            runId: provider?.runId,
            events,
            ...(reset ? { reset: true } : {}),
            ...(meta?.serverFlushedAt !== undefined ? { serverFlushedAt: meta.serverFlushedAt } : {}),
            ...(meta?.queueDepth !== undefined ? { queueDepth: meta.queueDepth } : {}),
            ...(meta?.backlogMs !== undefined ? { backlogMs: meta.backlogMs } : {}),
          });

        if (
          !pm ||
          !provider ||
          isReservedServiceName(contract) ||
          (runId && provider.runId !== runId) ||
          !pm.isInstanceEnabled(instanceId)
        ) {
          sendBatch([], true);
          return;
        }

        let queue: Array<{ seq: number; emittedAt: number; payload: Record<string, unknown> }> = [];
        let oldestEnqueuedAt = 0;
        let lastFlushAt = 0;
        let timer: ReturnType<typeof setTimeout> | undefined;
        let released = false;
        perfDiagnostics.adjustSubscription('wsService', 1);

        const clearFlushTimer = () => {
          if (timer) {
            clearTimeout(timer);
            timer = undefined;
            perfDiagnostics.adjustTimer('wsServiceFlush', -1);
          }
        };

        const flush = () => {
          if (timer) {
            timer = undefined;
            perfDiagnostics.adjustTimer('wsServiceFlush', -1);
          }
          if (released || !queue.length) return;
          const batch = queue;
          const batchSize = batch.length;
          const enqueuedAt = oldestEnqueuedAt || Date.now();
          queue = [];
          oldestEnqueuedAt = 0;
          const flushedAt = Date.now();
          lastFlushAt = flushedAt;
          const backlogMs = Math.max(0, flushedAt - enqueuedAt);
          const depthAfter = perfDiagnostics.adjustQueueDepth('wsService', -batchSize);
          if (ws.bufferedAmount > 2 * 1024 * 1024) {
            sendBatch([], true);
            release();
            return;
          }
          const firstPayload = batch[0]?.payload as
            | { sessionId?: string; trace?: { runtimeReceivedAt?: number; committedAt?: number } }
            | undefined;
          perfDiagnostics.recordBatchFlush('wsService', {
            batchSize,
            backlogMs,
            queueDepthAfter: depthAfter,
            trace: {
              sessionId: firstPayload?.sessionId,
              contract,
              runtimeReceivedAt: firstPayload?.trace?.runtimeReceivedAt,
              postCommitAt: firstPayload?.trace?.committedAt,
              wsEnqueuedAt: enqueuedAt,
              wsFlushedAt: flushedAt,
            },
          });
          sendBatch(batch, false, { serverFlushedAt: flushedAt, queueDepth: depthAfter, backlogMs });
        };

        const unsub = pm.host.subscribeServiceChannel(contract, (event) => {
          if (event.instanceId !== instanceId || released) return;
          if (filterSessionId) {
            const payloadSessionId =
              typeof event.payload.sessionId === 'string'
                ? event.payload.sessionId
                : Array.isArray(event.payload.events) &&
                    typeof (event.payload.events[0] as { sessionId?: unknown } | undefined)?.sessionId === 'string'
                  ? String((event.payload.events[0] as { sessionId: string }).sessionId)
                  : undefined;
            if (payloadSessionId && payloadSessionId !== filterSessionId) return;
          }
          const now = Date.now();
          if (!queue.length) oldestEnqueuedAt = now;
          queue.push({ seq: event.seq, emittedAt: event.emittedAt, payload: event.payload });
          perfDiagnostics.adjustQueueDepth('wsService', 1);
          const hasPriorityDelta =
            Array.isArray(event.payload.events) &&
            (event.payload.events as Array<{ type?: string }>).some((e) => e?.type === 'message.assistant.delta');
          if (queue.length >= 256 || (!timer && (now - lastFlushAt >= 12 || hasPriorityDelta))) {
            clearFlushTimer();
            flush();
          } else if (!timer) {
            perfDiagnostics.adjustTimer('wsServiceFlush', 1);
            timer = setTimeout(flush, 12);
          }
        });

        const changed = pm.host.onServicesChanged(() => {
          const current = pm.host.getServiceRecordByInstance(instanceId, contract);
          if (!current || current.runId !== provider.runId || !pm.isInstanceEnabled(instanceId)) {
            sendBatch([], true);
            release();
          }
        });

        const release = () => {
          if (released) return;
          released = true;
          unsub();
          changed();
          clearFlushTimer();
          if (queue.length) {
            perfDiagnostics.adjustQueueDepth('wsService', -queue.length);
            queue = [];
          }
          perfDiagnostics.adjustSubscription('wsService', -1);
          serviceUnsubs.delete(subscriptionId);
        };
        serviceUnsubs.set(subscriptionId, release);
        sendBatch([], true);
        return;
      }

      const registered = this.frameHandlers.get(op);
      if (registered) {
        try {
          await registered.handler(ctx, frame);
        } catch (err) {
          this.send(ws, {
            op: 'error',
            code: 'PLUGIN_WS_ERROR',
            message: err instanceof Error ? err.message : String(err),
          });
        }
        return;
      }

      this.send(ws, {
        op: 'error',
        code: 'UNSUPPORTED_OP',
        message: `WebSocket op "${op}" is not registered by any active plugin`,
      });
    });

    ws.on('close', () => {
      this.localSockets.delete(ws);
      this.connections.delete(ws);
      for (const cleanup of [...closeListeners]) {
        try {
          cleanup();
        } catch {
          // ignore cleanup errors
        }
      }
      closeListeners.clear();
    });
  }

  private send(ws: WebSocket, frame: Record<string, unknown>): void {
    if (ws.readyState !== WebSocket.OPEN) return;
    ws.send(JSON.stringify(frame));
  }
}

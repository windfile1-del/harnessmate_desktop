import crypto from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { PROTOCOL_VERSION, WsAuthenticateFrameSchema } from '@harnessmate/protocol';
import { WebSocket, WebSocketServer } from 'ws';
import {
  type AuthPrincipalV1,
  type Disposer,
} from '@harnessmate/plugin-api';
import { perfDiagnostics } from '../core/perf-diagnostics.js';
import type { PluginManager } from '../plugins/plugin-manager.js';
import { isHostPrivateService } from '../plugin-host/service-access.js';
import {
  isAllowedDesktopTransport,
  isEncryptedSocket,
  isLocalBrowserRequest,
  isLoopbackAddress,
  readBearerHeader,
  type KernelAuthRegistry,
} from './auth.js';
import {
  RevocableConnectionHooks,
  WsAuthBudget,
  WS_AUTH_FRAME_BYTES,
  WS_AUTH_TIMEOUT_MS,
  WS_MESSAGE_BYTES,
  WS_SERVICE_SUBSCRIPTION_LIMIT,
} from './ws-limits.js';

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
  allowTransport?: (request: IncomingMessage) => boolean;
}

interface ActiveWsConnection {
  ctx: WsConnectionContext;
  closeListeners: Set<() => void>;
  remoteTransport: boolean;
}

interface PendingAuthentication {
  active(): boolean;
  finish(): void;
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
  private readonly connectionHooks = new RevocableConnectionHooks<WsConnectionContext>();
  private readonly authBudget = new WsAuthBudget();
  private readonly pendingAuth = new Set<{ request: IncomingMessage; abort: Disposer }>();
  private readonly revokeUnsub: Disposer;

  constructor(private readonly deps: WsGatewayDeps) {
    this.wss = new WebSocketServer({ noServer: true, maxPayload: WS_MESSAGE_BYTES, perMessageDeflate: false });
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

  registerConnectionHook(_ownerInstanceId: string, hook: WsConnectionHook): Disposer {
    return this.connectionHooks.add(hook, [...this.connections.values()].map(({ ctx }) => ctx));
  }

  broadcastLocal(frame: Record<string, unknown>): void {
    for (const ws of this.localSockets) {
      this.send(ws, frame);
    }
  }

  notifyPluginsChanged(): void {
    this.broadcastLocal({ op: 'plugins_changed' });
  }

  private isTransportAllowed(request: IncomingMessage): boolean {
    return this.deps.allowTransport?.(request)
      ?? isAllowedDesktopTransport(request.socket.remoteAddress, isEncryptedSocket(request.socket));
  }

  handleUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer): void {
    if (!this.isTransportAllowed(request)) {
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      return;
    }
    let url: URL;
    try {
      url = new URL(request.url ?? '/', 'http://localhost');
    } catch {
      socket.destroy();
      return;
    }

    if ([...url.searchParams.keys()].some((key) => key.toLowerCase() === 'token')) {
      socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      return;
    }

    const address = request.socket.remoteAddress;
    const remoteTransport = isEncryptedSocket(request.socket);
    const localControl = !remoteTransport && isLoopbackAddress(address) && isLocalBrowserRequest(request.headers);
    if (request.headers.origin !== undefined && !localControl) {
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      return;
    }

    // Plugin-specific upgrade paths are part of the local control plane, not the LAN listener.
    if (localControl) {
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
    }

    if (url.pathname !== '/api/v1/ws') {
      socket.destroy();
      return;
    }

    const pending = this.beginAuthentication(request, socket);
    if (!pending) {
      socket.end('HTTP/1.1 429 Too Many Requests\r\nRetry-After: 5\r\nConnection: close\r\n\r\n');
      return;
    }
    const headerToken = readBearerHeader(request.headers.authorization);
    if (headerToken === undefined) {
      this.wss.handleUpgrade(request, socket, head, (ws) => this.waitForAuthentication(ws, request, localControl, pending));
      return;
    }

    void this.deps.auth.authenticate(address, headerToken).then((principal) => {
      if (!pending.active()) return;
      if (!principal || (principal.kind === 'local' && !localControl) || !this.isTransportAllowed(request)) {
        socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
        return;
      }
      pending.finish();
      this.wss.handleUpgrade(request, socket, head, (ws) => {
        this.handleConnection(ws, principal, remoteTransport);
      });
    }).catch(() => socket.destroy());
  }

  private beginAuthentication(request: IncomingMessage, socket: Duplex): PendingAuthentication | undefined {
    const release = this.authBudget.acquire(request.socket.remoteAddress);
    if (!release) return undefined;
    const pending = { request, abort: () => socket.destroy() };
    const timeout = setTimeout(pending.abort, WS_AUTH_TIMEOUT_MS).unref();
    const finish = () => {
      if (!this.pendingAuth.delete(pending)) return;
      clearTimeout(timeout);
      socket.off('close', finish);
      socket.off('error', pending.abort);
      release();
    };
    this.pendingAuth.add(pending);
    socket.once('close', finish);
    socket.once('error', pending.abort);
    return { active: () => this.pendingAuth.has(pending) && !socket.destroyed, finish };
  }

  private waitForAuthentication(
    ws: WebSocket, request: IncomingMessage, localControl: boolean, pending: PendingAuthentication,
  ): void {
    const abort = () => ws.terminate();
    ws.once('error', abort);
    ws.once('message', (raw, isBinary) => {
      let frame: unknown;
      if (!isBinary && Buffer.isBuffer(raw) && raw.length <= WS_AUTH_FRAME_BYTES) {
        try { frame = JSON.parse(raw.toString('utf8')); } catch { /* invalid authentication frame */ }
      }
      const parsed = WsAuthenticateFrameSchema.safeParse(frame);
      if (!parsed.success || (parsed.data.token === undefined && !localControl)) {
        ws.close(1008, 'Authentication required');
        return;
      }
      // Install domain handlers only after the credential has been accepted.
      void this.deps.auth.authenticate(request.socket.remoteAddress, parsed.data.token).then((principal) => {
        if (!pending.active() || ws.readyState !== WebSocket.OPEN) return;
        if (!principal || (principal.kind === 'local' && !localControl) || !this.isTransportAllowed(request)) {
          ws.close(1008, 'Authentication failed');
          return;
        }
        pending.finish();
        ws.off('error', abort);
        this.handleConnection(ws, principal, isEncryptedSocket(request.socket));
      }).catch(abort);
    });
  }

  closeRemote(): void {
    for (const entry of this.pendingAuth) {
      if (isEncryptedSocket(entry.request.socket)) entry.abort();
    }
    for (const [ws, entry] of this.connections) {
      if (entry.remoteTransport) ws.terminate();
    }
  }

  close(): void {
    this.revokeUnsub();
    for (const entry of this.pendingAuth) entry.abort();
    for (const client of this.wss.clients) {
      client.close(1001, 'Daemon shutting down');
    }
    this.wss.close();
  }

  private handleConnection(ws: WebSocket, principal: AuthPrincipalV1, remoteTransport: boolean): void {
    const isLocal = principal.kind === 'local';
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
    const record: ActiveWsConnection = { ctx, closeListeners, remoteTransport };
    this.connections.set(ws, record);
    if (isLocal) {
      this.localSockets.add(ws);
    }

    this.connectionHooks.onConnect(ctx);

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

    ws.on('error', () => ws.terminate());
    ws.on('message', async (raw, isBinary) => {
      let parsedJson: unknown;
      try {
        if (isBinary) throw new Error('Binary JSON frames are not supported');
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

        if (!serviceUnsubs.has(subscriptionId) && serviceUnsubs.size >= WS_SERVICE_SUBSCRIPTION_LIMIT) {
          this.send(ws, { op: 'error', code: 'E_LIMIT_EXCEEDED', message: 'Too many service subscriptions' });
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
          isHostPrivateService(contract) ||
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

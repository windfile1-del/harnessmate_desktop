import type { CanonicalEvent } from '@harnessmate/protocol';
import { publicDaemonOrigin } from './desk-api';

export interface SessionStreamCallbacks {
  getAfterSeq: () => number;
  onEvents: (events: readonly CanonicalEvent[], highPriority: boolean) => void;
  onConnectionChange?: (live: boolean) => void;
  onStreamReset?: () => void;
}

export interface SessionStreamHandle {
  close(): void;
}

const HIGH_PRIORITY_EVENTS = new Set<string>([
  'message.user',
  'message.assistant.completed',
  'thinking.completed',
  'tool.call.started',
  'tool.call.completed',
  'approval.requested',
  'approval.resolved',
  'session.status',
  'turn.started',
  'turn.completed',
  'turn.failed',
  'turn.cancelled',
  'session.harness_switched',
]);

const DELTA_BATCH_MS = 80;
const RECONNECT_DELAYS_MS = [1000, 2000, 4000, 8000] as const;

function resolveLocalWsUrl(): string | null {
  try {
    const origin = publicDaemonOrigin();
    return `${origin.replace(/^http/i, 'ws')}/api/v1/ws`;
  } catch {
    return null;
  }
}

/**
 * Real-time WebSocket stream for a single active session with frame-paced batching.
 * Structural events (user messages, tool starts/completions, approvals, status changes)
 * flush on the next animation frame (~16ms); high-frequency text/thinking/tool deltas
 * coalesce on an ~80ms cadence aligned to rAF so streaming feels instant without React stutter.
 */
export function subscribeSessionStream(
  sessionId: string,
  callbacks: SessionStreamCallbacks,
): SessionStreamHandle {
  if (typeof WebSocket !== 'function' || typeof window === 'undefined') {
    return { close() {} };
  }
  const wsUrl = resolveLocalWsUrl();
  if (!wsUrl) {
    return { close() {} };
  }

  let closed = false;
  let socket: WebSocket | null = null;
  let reconnectAttempt = 0;
  let reconnectTimer: number | null = null;
  let batchTimer: number | null = null;
  let rafHandle: number | null = null;
  let pendingHighPriority = false;
  const queued: CanonicalEvent[] = [];

  const clearFlushTimers = () => {
    if (batchTimer !== null) {
      window.clearTimeout(batchTimer);
      batchTimer = null;
    }
    if (rafHandle !== null && typeof window.cancelAnimationFrame === 'function') {
      window.cancelAnimationFrame(rafHandle);
      rafHandle = null;
    }
  };

  const flushNow = () => {
    clearFlushTimers();
    if (closed || queued.length === 0) return;
    const batch = queued.splice(0, queued.length);
    const high = pendingHighPriority;
    pendingHighPriority = false;
    callbacks.onEvents(batch, high);
  };

  const scheduleFlush = (highPriority: boolean) => {
    if (closed) return;
    if (highPriority) {
      pendingHighPriority = true;
      if (batchTimer !== null) {
        window.clearTimeout(batchTimer);
        batchTimer = null;
      }
      if (rafHandle === null) {
        if (typeof window.requestAnimationFrame === 'function') {
          rafHandle = window.requestAnimationFrame(() => {
            rafHandle = null;
            flushNow();
          });
        } else {
          batchTimer = window.setTimeout(flushNow, 0);
        }
      }
      return;
    }

    if (pendingHighPriority || batchTimer !== null || rafHandle !== null) return;
    batchTimer = window.setTimeout(() => {
      batchTimer = null;
      if (closed) return;
      if (typeof window.requestAnimationFrame === 'function') {
        rafHandle = window.requestAnimationFrame(() => {
          rafHandle = null;
          flushNow();
        });
      } else {
        flushNow();
      }
    }, DELTA_BATCH_MS);
  };

  const scheduleReconnect = () => {
    if (closed || reconnectTimer !== null) return;
    const delay = RECONNECT_DELAYS_MS[Math.min(reconnectAttempt, RECONNECT_DELAYS_MS.length - 1)] ?? 8000;
    reconnectAttempt += 1;
    reconnectTimer = window.setTimeout(() => {
      reconnectTimer = null;
      connect();
    }, delay);
  };

  const connect = () => {
    if (closed) return;
    let ws: WebSocket;
    try {
      ws = new WebSocket(wsUrl);
    } catch {
      scheduleReconnect();
      return;
    }
    socket = ws;
    let subscribed = false;

    ws.onopen = () => {
      if (closed || socket !== ws || ws.readyState !== WebSocket.OPEN) return;
      try {
        ws.send(JSON.stringify({ op: 'authenticate' }));
      } catch {
        // onclose will handle reconnect
      }
    };

    ws.onmessage = (msgEvent) => {
      if (closed || socket !== ws || typeof msgEvent.data !== 'string') return;
      let frame: Record<string, unknown>;
      try {
        frame = JSON.parse(msgEvent.data) as Record<string, unknown>;
      } catch {
        return;
      }
      if (frame.op === 'hello') {
        reconnectAttempt = 0;
        if (!subscribed && ws.readyState === WebSocket.OPEN) {
          subscribed = true;
          try {
            ws.send(
              JSON.stringify({
                op: 'subscribe',
                sessionId,
                afterSeq: callbacks.getAfterSeq(),
              }),
            );
          } catch {
            // Reconnect handler will recover
          }
        }
        return;
      }
      if (frame.op === 'replay_complete') {
        if (frame.streamMismatch === true) {
          queued.length = 0;
          callbacks.onStreamReset?.();
        }
        callbacks.onConnectionChange?.(true);
        return;
      }
      if (frame.op === 'error') {
        callbacks.onConnectionChange?.(false);
        return;
      }
      if (frame.op === 'event' && frame.event && typeof frame.event === 'object') {
        const ev = frame.event as CanonicalEvent;
        if (ev.sessionId === sessionId && Number.isSafeInteger(ev.seq) && ev.seq > 0) {
          queued.push(ev);
          scheduleFlush(HIGH_PRIORITY_EVENTS.has(ev.type));
        }
      }
    };

    ws.onclose = () => {
      if (socket !== ws) return;
      socket = null;
      callbacks.onConnectionChange?.(false);
      scheduleReconnect();
    };

    ws.onerror = () => {
      // onclose handles cleanup and reconnect
    };
  };

  connect();

  return {
    close() {
      if (closed) return;
      closed = true;
      clearFlushTimers();
      if (reconnectTimer !== null) {
        window.clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      queued.length = 0;
      const current = socket;
      socket = null;
      if (current) {
        try {
          if (current.readyState === WebSocket.OPEN) {
            current.send(JSON.stringify({ op: 'unsubscribe', sessionId }));
          }
          current.close();
        } catch {
          // ignore teardown errors
        }
      }
      callbacks.onConnectionChange?.(false);
    },
  };
}

import crypto from 'node:crypto';
import type { ChildProcess } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import type { NativeTransportFrame } from './agy/native/wiring/types.js';
import { ResilientJsonLineParser, killProcessTree } from './process.js';

export class JsonRpcResponseError extends Error {
  readonly code?: number;
  readonly data?: unknown;
  readonly method: string;

  constructor(message: string, code?: number, data?: unknown, method = '') {
    super(message);
    this.name = 'JsonRpcResponseError';
    this.code = code;
    this.data = data;
    this.method = method;
  }
}

export interface JsonRpcServerRequest {
  id: string | number;
  method: string;
  params: unknown;
  connectionId?: string;
  ingressOrdinal?: number;
}

export interface JsonRpcHandlers {
  onNotification: (method: string, params: unknown, meta?: { connectionId: string; ingressOrdinal: number }) => void;
  onServerRequest: (req: JsonRpcServerRequest) => void;
  onDiagnostic: (stream: 'stdout' | 'stderr' | 'protocol', message: string) => void;
  onExit: (code: number | null, signal: NodeJS.Signals | null, stderrHint?: string) => void;
  onMessageActivity?: (msg: Record<string, unknown>) => void;
  onTransportFrame?: (frame: NativeTransportFrame) => void;
}

export interface JsonRpcRequestOptions {
  /** Fixed wall-clock timeout in ms (used when idleTimeoutMs is not specified). */
  timeoutMs?: number;
  /** Activity-renewed idle timeout in ms; resets on any incoming CLI message, stdout, or stderr activity. */
  idleTimeoutMs?: number;
  /** Optional absolute wall-clock ceiling in ms when idleTimeoutMs is used (0 or undefined = unlimited). */
  maxDurationMs?: number;
  /** Optional hook invoked right before rejecting a timed-out request (e.g. send session/cancel). */
  onTimeout?: () => void;
}

interface PendingRequest {
  rpcId: string | number;
  resolve: (value: unknown) => void;
  reject: (reason: Error) => void;
  timer: NodeJS.Timeout | null;
  maxTimer: NodeJS.Timeout | null;
  idleTimeoutMs?: number;
  method: string;
  onTimeout?: () => void;
  resetIdle: () => void;
  clearTimers: () => void;
}

function rpcPendingKey(id: string | number): string {
  return `${typeof id}:${String(id)}`;
}

export class StdioJsonRpcClient {
  readonly connectionId: string;
  private nextId = 1;
  private ingressOrdinal = 0;
  private egressOrdinal = 0;
  private readonly pending = new Map<string, PendingRequest>();
  private readonly parser: ResilientJsonLineParser;
  private disposed = false;
  private _lastIncomingMessageAt = Date.now();
  private readonly recentStderr: string[] = [];

  private formatStderrHint(): string {
    if (this.recentStderr.length === 0) return '';
    const summary = this.recentStderr.join(' | ').slice(0, 360);
    return summary ? ` — ${summary}` : '';
  }

  constructor(
    private readonly child: ChildProcess,
    private readonly handlers: JsonRpcHandlers,
  ) {
    this.connectionId = `conn_${crypto.randomBytes(6).toString('hex')}`;
    this.parser = new ResilientJsonLineParser(
      (msg) => this.handleMessage(msg),
      (noise) => {
        this.emitTransportFrame({
          direction: 'in',
          ordinal: ++this.ingressOrdinal,
          messageKind: 'noise',
          diagnosticText: noise,
        });
        this.handlers.onDiagnostic('stdout', noise);
      },
    );

    child.stdin?.on('error', (err) => {
      this.handlers.onDiagnostic('protocol', `CLI stdin error: ${err.message}`);
    });

    child.stdout?.on('data', (chunk: Buffer) => {
      this._lastIncomingMessageAt = Date.now();
      this.resetIdleTimers();
      this.parser.feed(chunk);
    });

    child.stderr?.on('data', (chunk: Buffer) => {
      this._lastIncomingMessageAt = Date.now();
      this.resetIdleTimers();
      const text = chunk.toString('utf8').trim();
      if (text) {
        for (const line of text.split(/\r?\n/)) {
          if (line.trim()) {
            const trimmed = line.trim();
            this.recentStderr.push(trimmed);
            if (this.recentStderr.length > 6) this.recentStderr.shift();
            this.emitTransportFrame({
              direction: 'in',
              ordinal: ++this.ingressOrdinal,
              messageKind: 'stderr',
              diagnosticText: trimmed,
            });
            this.handlers.onDiagnostic('stderr', trimmed);
          }
        }
      }
    });

    child.on('error', (err) => {
      this.handlers.onDiagnostic('protocol', `Process error: ${err.message}`);
      this.rejectAllPending(err);
    });

    child.on('close', (code, signal) => {
      this.parser.flush();
      this.emitTransportFrame({
        direction: 'internal',
        ordinal: ++this.ingressOrdinal,
        messageKind: 'exit',
        exitCode: code,
        exitSignal: signal,
      });
      const stderrHint = this.formatStderrHint();
      this.rejectAllPending(new Error(`CLI process exited (code=${code}, signal=${signal})${stderrHint}`));
      this.handlers.onExit(code, signal, stderrHint);
    });
  }

  get lastIncomingMessageAt(): number {
    return this._lastIncomingMessageAt;
  }

  get currentIngressOrdinal(): number {
    return this.ingressOrdinal;
  }

  private resetIdleTimers(): void {
    for (const entry of this.pending.values()) {
      if (entry.idleTimeoutMs !== undefined) {
        entry.resetIdle();
      }
    }
  }

  requestWithMeta<T = unknown>(
    method: string,
    params?: unknown,
    timeoutOrOptions: number | JsonRpcRequestOptions = 60_000,
  ): { rpcId: number; requestOrdinal: number; promise: Promise<T> } {
    const opts: JsonRpcRequestOptions =
      typeof timeoutOrOptions === 'number'
        ? { timeoutMs: timeoutOrOptions }
        : timeoutOrOptions;
    const id = this.nextId++;
    const requestOrdinal = ++this.egressOrdinal;
    if (this.disposed) {
      return {
        rpcId: id,
        requestOrdinal,
        promise: Promise.reject(new Error(`JSON-RPC client disposed before calling ${method}`)),
      };
    }
    const key = rpcPendingKey(id);
    const promise = new Promise<T>((resolve, reject) => {
      const clearTimers = () => {
        if (entry.timer) {
          clearTimeout(entry.timer);
          entry.timer = null;
        }
        if (entry.maxTimer) {
          clearTimeout(entry.maxTimer);
          entry.maxTimer = null;
        }
      };

      const failTimeout = (reason: string) => {
        if (!this.pending.has(key)) return;
        this.pending.delete(key);
        clearTimers();
        try {
          entry.onTimeout?.();
        } catch {
          // timeout notification hook must not mask the timeout error
        }
        reject(new Error(reason));
      };

      const resetIdle = () => {
        if (!this.pending.has(key) || opts.idleTimeoutMs === undefined) return;
        if (entry.timer) clearTimeout(entry.timer);
        entry.timer = setTimeout(() => {
          failTimeout(
            `JSON-RPC request "${method}" idle-timed out after ${opts.idleTimeoutMs}ms with no CLI activity`,
          );
        }, opts.idleTimeoutMs);
      };

      const entry: PendingRequest = {
        rpcId: id,
        resolve: resolve as (v: unknown) => void,
        reject,
        timer: null,
        maxTimer: null,
        idleTimeoutMs: opts.idleTimeoutMs,
        method,
        onTimeout: opts.onTimeout,
        resetIdle,
        clearTimers,
      };

      this.pending.set(key, entry);

      if (opts.idleTimeoutMs !== undefined) {
        resetIdle();
        if (opts.maxDurationMs !== undefined && opts.maxDurationMs > 0) {
          entry.maxTimer = setTimeout(() => {
            failTimeout(`JSON-RPC request "${method}" exceeded max duration ${opts.maxDurationMs}ms`);
          }, opts.maxDurationMs);
        }
      } else {
        const timeoutMs = opts.timeoutMs ?? 60_000;
        entry.timer = setTimeout(() => {
          failTimeout(`JSON-RPC request "${method}" timed out after ${timeoutMs}ms`);
        }, timeoutMs);
      }

      const wirePayload = {
        jsonrpc: '2.0',
        id,
        method,
        ...(params !== undefined ? { params } : {}),
      };
      this.emitTransportFrame({
        direction: 'out',
        ordinal: requestOrdinal,
        messageKind: 'request',
        rpcId: id,
        method,
        wire: wirePayload,
      });

      const ok = this.writeLine(wirePayload);
      if (!ok) {
        clearTimers();
        this.pending.delete(key);
        reject(new Error(`Cannot send JSON-RPC request "${method}": CLI stdin is closed${this.formatStderrHint()}`));
      }
    });
    return { rpcId: id, requestOrdinal, promise };
  }

  request<T = unknown>(
    method: string,
    params?: unknown,
    timeoutOrOptions: number | JsonRpcRequestOptions = 60_000,
  ): Promise<T> {
    return this.requestWithMeta<T>(method, params, timeoutOrOptions).promise;
  }

  notify(method: string, params?: unknown): boolean {
    if (this.disposed) return false;
    const wirePayload = {
      jsonrpc: '2.0',
      method,
      ...(params !== undefined ? { params } : {}),
    };
    this.emitTransportFrame({
      direction: 'out',
      ordinal: ++this.egressOrdinal,
      messageKind: 'notification',
      method,
      wire: wirePayload,
    });
    return this.writeLine(wirePayload);
  }

  respond(id: string | number, result: unknown): boolean {
    if (this.disposed) return false;
    const wirePayload = {
      jsonrpc: '2.0',
      id,
      result,
    };
    this.emitTransportFrame({
      direction: 'out',
      ordinal: ++this.egressOrdinal,
      messageKind: 'response',
      rpcId: id,
      wire: wirePayload,
    });
    return this.writeLine(wirePayload);
  }

  respondError(id: string | number, code: number, message: string): boolean {
    if (this.disposed) return false;
    const wirePayload = {
      jsonrpc: '2.0',
      id,
      error: { code, message },
    };
    this.emitTransportFrame({
      direction: 'out',
      ordinal: ++this.egressOrdinal,
      messageKind: 'response',
      rpcId: id,
      wire: wirePayload,
    });
    return this.writeLine(wirePayload);
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.rejectAllPending(new Error('JSON-RPC client disposed'));
    try {
      this.child.stdin?.end();
    } catch {
      // ignore
    }
    await killProcessTree(this.child);
  }

  private emitTransportFrame(
    frame: Omit<NativeTransportFrame, 'connectionId' | 'monotonicMs' | 'observedAt'>,
  ): void {
    if (!this.handlers.onTransportFrame) return;
    try {
      this.handlers.onTransportFrame({
        connectionId: this.connectionId,
        monotonicMs: performance.now(),
        observedAt: Date.now(),
        ...frame,
      });
    } catch {
      // observatory tap must never interfere with transport
    }
  }

  private writeLine(payload: Record<string, unknown>): boolean {
    const stdin = this.child.stdin;
    if (!stdin || stdin.destroyed || stdin.writableEnded) {
      this.handlers.onDiagnostic('protocol', 'Cannot write to CLI stdin (stream closed)');
      return false;
    }
    try {
      stdin.write(`${JSON.stringify(payload)}\n`, 'utf8');
      return true;
    } catch (err) {
      this.handlers.onDiagnostic(
        'protocol',
        `Cannot write to CLI stdin: ${err instanceof Error ? err.message : String(err)}`,
      );
      return false;
    }
  }

  private handleMessage(msg: Record<string, unknown>): void {
    this._lastIncomingMessageAt = Date.now();
    this.resetIdleTimers();
    const ordinal = ++this.ingressOrdinal;
    this.handlers.onMessageActivity?.(msg);

    const hasId = msg.id !== undefined && msg.id !== null;
    const hasMethod = typeof msg.method === 'string';

    // Response to our outgoing request
    if (hasId && !hasMethod) {
      const id = msg.id as string | number;
      this.emitTransportFrame({
        direction: 'in',
        ordinal,
        messageKind: 'response',
        rpcId: id,
        wire: msg,
      });
      const key = rpcPendingKey(id);
      const entry = this.pending.get(key);
      if (!entry) return;
      this.pending.delete(key);
      entry.clearTimers();

      if (msg.error && typeof msg.error === 'object') {
        const errObj = msg.error as { message?: string; code?: number; data?: unknown };
        entry.reject(
          new JsonRpcResponseError(
            errObj.message || `JSON-RPC error (${errObj.code ?? 'unknown'}) on ${entry.method}`,
            typeof errObj.code === 'number' ? errObj.code : undefined,
            errObj.data,
            entry.method,
          ),
        );
      } else {
        entry.resolve(msg.result);
      }
      return;
    }

    // Incoming Server Request (needs response, e.g., tool permission approval)
    if (hasId && hasMethod) {
      const id = msg.id as string | number;
      this.emitTransportFrame({
        direction: 'in',
        ordinal,
        messageKind: 'server_request',
        rpcId: id,
        method: msg.method as string,
        wire: msg,
      });
      this.handlers.onServerRequest({
        id,
        method: msg.method as string,
        params: msg.params,
        connectionId: this.connectionId,
        ingressOrdinal: ordinal,
      });
      return;
    }

    // Incoming Server Notification
    if (hasMethod) {
      this.emitTransportFrame({
        direction: 'in',
        ordinal,
        messageKind: 'notification',
        method: msg.method as string,
        wire: msg,
      });
      this.handlers.onNotification(msg.method as string, msg.params, {
        connectionId: this.connectionId,
        ingressOrdinal: ordinal,
      });
    }
  }

  private rejectAllPending(err: Error): void {
    for (const [key, entry] of this.pending.entries()) {
      entry.clearTimers();
      entry.reject(err);
      this.pending.delete(key);
    }
  }
}

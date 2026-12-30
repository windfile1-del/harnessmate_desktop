import http from 'node:http';
import type { ApprovalDecision, PermissionMode } from '@harnessmate/protocol';
import {
  boundOrchestratorResultText,
  isKnownOrchestratorTool,
  isMutatingOrchestratorTool,
  isReadOnlyOrchestratorTool,
  normalizeOrchestratorDescriptors,
  sanitizeOrchestratorText,
  validateOrchestratorArgs,
  type OrchestratorToolName,
} from '../../../hm-cli/src/orchestrator-tools.mjs';
import type { JsonRpcServerRequest } from './jsonrpc.js';
import type { PluginMcpConnection } from './types.js';

const PLUGIN_MCP_URL_RE = /^http:\/\/127\.0\.0\.1:(\d{1,5})\/api\/v1\/plugin-tools$/;
const ORCH_RPC_ID_RE = /^hm-orch-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TOKEN_VALUE_RE = /^[\x21-\x7e]{1,2048}$/;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const ALLOWED_REVERSE_PARAM_KEYS = new Set(['turnId', 'toolCallId', 'name', 'arguments']);

export const DEFAULT_ORCHESTRATOR_DISCOVERY_TIMEOUT_MS = 5_000;
export const DEFAULT_ORCHESTRATOR_CALL_TIMEOUT_MS = 60_000;
const MIN_BRIDGE_TIMEOUT_MS = 50;
const MAX_BRIDGE_TIMEOUT_MS = 300_000;
const MAX_MCP_REQUEST_BYTES = 64 * 1024;
const DEFAULT_MAX_DISCOVERY_RESPONSE_BYTES = 256 * 1024;
const DEFAULT_MAX_CALL_RESPONSE_BYTES = 256 * 1024;
const MAX_DISCOVERY_TOOL_COUNT = 256;
const MAX_SEEN_RPC_IDS = 2_000;

const REQUIRED_PROPERTIES_BY_TOOL: Readonly<Record<OrchestratorToolName, readonly string[]>> = {
  hm_plugin_project:['action'],
  hm_list_harnesses: [],
  hm_list_subagents: [],
  hm_get_subagent_result: ['subagentId'],
  hm_delegate_task: ['targetInstanceId', 'roleTitle', 'prompt'],
  hm_send_to_subagent: ['subagentId', 'text'],
  hm_stop_subagent: ['subagentId'],
};

const ALLOWED_PROPERTIES_BY_TOOL: Readonly<Record<OrchestratorToolName, ReadonlySet<string>>> = {
  hm_plugin_project:new Set(['action','directory','id','projects','version']),
  hm_list_harnesses: new Set(['harnessId', 'includeModels']),
  hm_list_subagents: new Set(['cohortId', 'status']),
  hm_get_subagent_result: new Set(['subagentId']),
  hm_delegate_task: new Set([
    'targetInstanceId',
    'roleTitle',
    'prompt',
    'isolation',
    'cohortId',
    'requestedApprovalPolicy',
    'model',
    'reasoningEffort',
    'timeoutMs',
    'failFast',
    'baseBranch',
  ]),
  hm_send_to_subagent: new Set(['subagentId', 'text']),
  hm_stop_subagent: new Set(['subagentId', 'reason']),
};

export interface ValidatedPluginMcpLease {
  readonly port: number;
  readonly path: '/api/v1/plugin-tools';
  readonly token: string;
}

export interface WorkerOrchestratorDescriptor {
  readonly name: OrchestratorToolName;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
}

export interface HmOrchestratorCallContext {
  isSessionDisposed: () => boolean;
  isStrictReadOnly: () => boolean;
  isRecoveryReadOnly: () => boolean;
  getEffectiveMode: () => PermissionMode;
  getActiveTurn: () =>
    | {
        turnId: string;
        workerPermissionMode: 'manual' | 'plan';
        settled: boolean;
        approvalsRevoked: boolean;
        stopping: boolean;
      }
    | undefined;
}

export type HmOrchestratorReverseReply =
  | {
      kind: 'result';
      result: { text: string } | { isError: true; text: string } | { outcome: 'unknown'; text: string };
    }
  | {
      kind: 'error';
      code: number;
      message: string;
    };

export interface PrepareHmOrchestratorBridgeOptions {
  pluginMcp?: PluginMcpConnection;
  apiKey?: string;
  discoveryTimeoutMs?: number;
  callTimeoutMs?: number;
  maxDiscoveryResponseBytes?: number;
  maxCallResponseBytes?: number;
}

type LocalMcpPostResult =
  | { kind: 'ok'; result: unknown }
  | { kind: 'rpc_error'; code: number | null; message: string }
  | { kind: 'redirect'; statusCode: number }
  | { kind: 'http_error'; statusCode: number }
  | { kind: 'timeout' }
  | { kind: 'aborted' }
  | { kind: 'network_error' }
  | { kind: 'response_too_large' }
  | { kind: 'malformed_json' }
  | { kind: 'id_mismatch' }
  | { kind: 'request_too_large' };

interface StartedToolState {
  readonly toolCallId: string;
  readonly toolName: OrchestratorToolName;
  dispatched: boolean;
  completed: boolean;
  approvalNativeRequestId?: string;
}

interface PendingApprovalBinding {
  readonly turnId: string;
  readonly nativeRequestId: string;
  readonly toolCallId: string;
  readonly toolName: OrchestratorToolName;
  readonly canonicalInput: string;
}

interface ApprovedToolGrant {
  readonly turnId: string;
  readonly nativeRequestId: string;
  readonly toolCallId: string;
  readonly toolName: OrchestratorToolName;
  readonly canonicalInput: string;
  consumed: boolean;
}

interface BridgeTurnState {
  readonly turnId: string;
  revoked: boolean;
  readonly startedCalls: Map<string, StartedToolState>;
  readonly pendingApprovals: Map<string, PendingApprovalBinding>;
  readonly approvedGrants: Map<string, ApprovedToolGrant>;
  readonly deniedToolCallIds: Set<string>;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function resolveBridgeTimeoutMs(raw: number | undefined, fallback: number): number {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    const floored = Math.floor(raw);
    if (floored >= MIN_BRIDGE_TIMEOUT_MS && floored <= MAX_BRIDGE_TIMEOUT_MS) {
      return floored;
    }
  }
  return fallback;
}

function resolveMaxBytes(raw: number | undefined, fallback: number): number {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 1024 && raw <= 2 * 1024 * 1024) {
    return Math.floor(raw);
  }
  return fallback;
}

export function parseValidatedPluginMcpLease(connection?: PluginMcpConnection): ValidatedPluginMcpLease | null {
  if (!connection || typeof connection !== 'object') return null;
  if (typeof connection.url !== 'string' || typeof connection.token !== 'string') return null;
  if (!TOKEN_VALUE_RE.test(connection.token)) return null;

  const match = PLUGIN_MCP_URL_RE.exec(connection.url);
  if (!match) return null;
  const port = Number(match[1]);
  if (!Number.isInteger(port) || port < 1 || port > 65535 || String(port) !== match[1]) {
    return null;
  }

  let parsed: URL;
  try {
    parsed = new URL(connection.url);
  } catch {
    return null;
  }
  if (
    parsed.protocol !== 'http:' ||
    parsed.hostname !== '127.0.0.1' ||
    parsed.port !== String(port) ||
    parsed.pathname !== '/api/v1/plugin-tools' ||
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash
  ) {
    return null;
  }

  return {
    port,
    path: '/api/v1/plugin-tools',
    token: connection.token,
  };
}

export function scrubOrchestratorSecretText(text: unknown, token: string, apiKey?: string): string {
  let out = String(text ?? '');
  if (token) {
    out = out.split(token).join('[REDACTED]');
    try {
      const encoded = encodeURIComponent(token);
      if (encoded && encoded !== token && encoded.length >= 6) {
        out = out.split(encoded).join('[REDACTED]');
      }
    } catch {
      // ignore
    }
  }
  out = sanitizeOrchestratorText(out, apiKey);
  if (token) {
    out = out.split(token).join('[REDACTED]');
  }
  return out;
}

function scrubSchemaStrings(value: unknown, token: string, apiKey?: string, depth = 0): unknown {
  if (depth > 6) return undefined;
  if (typeof value === 'string') {
    return scrubOrchestratorSecretText(value, token, apiKey);
  }
  if (value === null || typeof value === 'boolean' || typeof value === 'number') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.slice(0, 32).map((item) => scrubSchemaStrings(item, token, apiKey, depth + 1));
  }
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      if (FORBIDDEN_KEYS.has(k)) continue;
      const cleaned = scrubSchemaStrings(v, token, apiKey, depth + 1);
      if (cleaned !== undefined) out[k] = cleaned;
    }
    return out;
  }
  return undefined;
}

export function canonicalizeOrchestratorArgs(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalizeOrchestratorArgs(item)).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => !FORBIDDEN_KEYS.has(k) && obj[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalizeOrchestratorArgs(obj[k])}`).join(',')}}`;
}

function isValidOrchestratorRawDescriptor(item: Record<string, unknown>, name: OrchestratorToolName): boolean {
  if (typeof item.description !== 'string' || !item.description.trim()) {
    return false;
  }
  const schema = item.inputSchema;
  if (!isPlainObject(schema) || schema.type !== 'object') {
    return false;
  }
  if (schema.additionalProperties !== false) {
    return false;
  }
  if (!isPlainObject(schema.properties)) {
    return false;
  }
  const allowedProps = ALLOWED_PROPERTIES_BY_TOOL[name];
  for (const key of Object.keys(schema.properties)) {
    if (FORBIDDEN_KEYS.has(key) || !allowedProps.has(key)) {
      return false;
    }
    if (!isPlainObject(schema.properties[key])) {
      return false;
    }
  }

  const requiredKeys = REQUIRED_PROPERTIES_BY_TOOL[name];
  for (const reqKey of requiredKeys) {
    if (!Object.prototype.hasOwnProperty.call(schema.properties, reqKey)) {
      return false;
    }
  }

  if (schema.required !== undefined) {
    if (!Array.isArray(schema.required)) return false;
    const seenReq = new Set<string>();
    for (const entry of schema.required) {
      if (typeof entry !== 'string' || !allowedProps.has(entry) || !Object.prototype.hasOwnProperty.call(schema.properties, entry)) {
        return false;
      }
      if (seenReq.has(entry)) return false;
      seenReq.add(entry);
    }
    for (const reqKey of requiredKeys) {
      if (!seenReq.has(reqKey)) return false;
    }
  } else if (requiredKeys.length > 0) {
    return false;
  }

  return true;
}

export function filterDiscoveredOrchestratorTools(
  rawTools: unknown,
  token: string,
  apiKey?: string,
): WorkerOrchestratorDescriptor[] {
  if (!Array.isArray(rawTools) || rawTools.length > MAX_DISCOVERY_TOOL_COUNT) {
    return [];
  }

  const seenOrchestrator = new Map<OrchestratorToolName, Record<string, unknown> | null>();
  const duplicated = new Set<OrchestratorToolName>();

  for (const item of rawTools) {
    if (!isPlainObject(item) || typeof item.name !== 'string') {
      continue;
    }
    if (!isKnownOrchestratorTool(item.name)) {
      // Ignore non-orchestrator session tools (e.g. hm_session_read, hm_browser_open, plugin tools).
      continue;
    }
    const name = item.name;
    if (seenOrchestrator.has(name)) {
      // Fail-closed: reject any orchestrator tool name duplicated in tools/list.
      duplicated.add(name);
      continue;
    }
    if (!isValidOrchestratorRawDescriptor(item, name)) {
      seenOrchestrator.set(name, null);
      continue;
    }
    seenOrchestrator.set(name, {
      name,
      description: scrubOrchestratorSecretText(item.description, token, apiKey),
      inputSchema: scrubSchemaStrings(item.inputSchema, token, apiKey),
    });
  }

  const candidates: Record<string, unknown>[] = [];
  for (const [name, candidate] of seenOrchestrator.entries()) {
    if (duplicated.has(name) || !candidate) continue;
    candidates.push(candidate);
  }
  if (candidates.length === 0) {
    return [];
  }

  const normalized = normalizeOrchestratorDescriptors(candidates, apiKey);
  return normalized.map((desc) => ({
    name: desc.name,
    description: scrubOrchestratorSecretText(desc.description, token, apiKey),
    inputSchema: scrubSchemaStrings(desc.parameters, token, apiKey) as Record<string, unknown>,
  }));
}

async function postLocalPluginMcp(
  lease: ValidatedPluginMcpLease,
  reqId: number,
  method: 'tools/list' | 'tools/call',
  params: Record<string, unknown>,
  options: {
    timeoutMs: number;
    maxResponseBytes: number;
    signal?: AbortSignal;
  },
): Promise<LocalMcpPostResult> {
  if (options.signal?.aborted) {
    return { kind: 'aborted' };
  }

  const payload = JSON.stringify({
    jsonrpc: '2.0',
    id: reqId,
    method,
    params,
  });
  const bodyBuf = Buffer.from(payload, 'utf8');
  if (bodyBuf.byteLength > MAX_MCP_REQUEST_BYTES) {
    return { kind: 'request_too_large' };
  }

  return await new Promise<LocalMcpPostResult>((resolve) => {
    let settled = false;
    let timedOut = false;
    let aborted = false;
    let oversized = false;
    let timer: NodeJS.Timeout | null = null;
    let activeRes: http.IncomingMessage | null = null;

    const cleanup = () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      if (options.signal && onAbort) {
        options.signal.removeEventListener('abort', onAbort);
      }
    };

    const finish = (outcome: LocalMcpPostResult) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(outcome);
    };

    const req = http.request(
      {
        host: '127.0.0.1',
        hostname: '127.0.0.1',
        family: 4,
        port: lease.port,
        path: lease.path,
        method: 'POST',
        agent: false,
        headers: {
          'content-type': 'application/json',
          accept: 'application/json',
          authorization: `Bearer ${lease.token}`,
          'content-length': String(bodyBuf.byteLength),
          connection: 'close',
        },
      },
      (res) => {
        activeRes = res;
        const statusCode = res.statusCode ?? 0;

        // Never follow redirects.
        if (statusCode >= 300 && statusCode < 400) {
          res.resume();
          req.destroy();
          finish({ kind: 'redirect', statusCode });
          return;
        }

        const chunks: Buffer[] = [];
        let totalBytes = 0;

        res.on('data', (chunk: Buffer | string) => {
          if (settled) return;
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
          totalBytes += buf.byteLength;
          if (totalBytes > options.maxResponseBytes) {
            oversized = true;
            res.destroy();
            req.destroy();
            finish({ kind: 'response_too_large' });
            return;
          }
          chunks.push(buf);
        });

        res.on('aborted', () => {
          if (settled) return;
          if (aborted) finish({ kind: 'aborted' });
          else if (timedOut) finish({ kind: 'timeout' });
          else if (oversized) finish({ kind: 'response_too_large' });
          else finish({ kind: 'network_error' });
        });

        res.on('error', () => {
          if (settled) return;
          if (aborted) finish({ kind: 'aborted' });
          else if (timedOut) finish({ kind: 'timeout' });
          else if (oversized) finish({ kind: 'response_too_large' });
          else finish({ kind: 'network_error' });
        });

        res.on('end', () => {
          if (settled) return;
          if (statusCode !== 200) {
            finish({ kind: 'http_error', statusCode });
            return;
          }
          const rawText = Buffer.concat(chunks, totalBytes).toString('utf8');
          let parsed: unknown;
          try {
            parsed = JSON.parse(rawText);
          } catch {
            finish({ kind: 'malformed_json' });
            return;
          }
          if (!isPlainObject(parsed) || parsed.jsonrpc !== '2.0') {
            finish({ kind: 'malformed_json' });
            return;
          }
          if (parsed.id !== reqId) {
            finish({ kind: 'id_mismatch' });
            return;
          }
          if ('error' in parsed && parsed.error !== undefined && parsed.error !== null) {
            const errObj = isPlainObject(parsed.error) ? parsed.error : {};
            const code = typeof errObj.code === 'number' && Number.isFinite(errObj.code) ? errObj.code : null;
            const message = typeof errObj.message === 'string' ? errObj.message : '';
            finish({ kind: 'rpc_error', code, message });
            return;
          }
          if (!('result' in parsed)) {
            finish({ kind: 'malformed_json' });
            return;
          }
          finish({ kind: 'ok', result: parsed.result });
        });
      },
    );

    const onAbort = () => {
      aborted = true;
      activeRes?.destroy();
      req.destroy();
      finish({ kind: 'aborted' });
    };

    if (options.signal) {
      options.signal.addEventListener('abort', onAbort, { once: true });
    }

    timer = setTimeout(() => {
      timedOut = true;
      activeRes?.destroy();
      req.destroy();
      finish({ kind: 'timeout' });
    }, options.timeoutMs);
    timer.unref?.();

    req.on('error', () => {
      if (settled) return;
      if (aborted) finish({ kind: 'aborted' });
      else if (timedOut) finish({ kind: 'timeout' });
      else if (oversized) finish({ kind: 'response_too_large' });
      else finish({ kind: 'network_error' });
    });

    req.end(bodyBuf);
  });
}

function interpretMcpCallResponse(
  postResult: LocalMcpPostResult,
  token: string,
  apiKey?: string,
): HmOrchestratorReverseReply {
  switch (postResult.kind) {
    case 'aborted':
      return {
        kind: 'result',
        result: {
          outcome: 'unknown',
          text: '轮次已取消或切换只读，在途子代理调用已中止，结果未知；不会自动重试，未宣称已撤销在外运行的子任务',
        },
      };
    case 'timeout':
      return {
        kind: 'result',
        result: {
          outcome: 'unknown',
          text: '本地编排工具调用超时，结果未知；不会自动重试，未宣称已撤销在外运行的子任务',
        },
      };
    case 'network_error':
      return {
        kind: 'result',
        result: {
          outcome: 'unknown',
          text: '本地编排工具连接中断，结果未知；不会自动重试，未宣称已撤销在外运行的子任务',
        },
      };
    case 'response_too_large':
      return {
        kind: 'result',
        result: {
          outcome: 'unknown',
          text: '本地编排工具响应超出字节上限，结果未知；不会自动重试',
        },
      };
    case 'malformed_json':
    case 'id_mismatch':
      return {
        kind: 'result',
        result: {
          outcome: 'unknown',
          text: '本地编排工具响应格式或请求 ID 不匹配，结果未知；不会自动重试',
        },
      };
    case 'request_too_large':
      return {
        kind: 'result',
        result: {
          isError: true,
          text: '子代理工具请求超出体积上限',
        },
      };
    case 'redirect':
      return {
        kind: 'result',
        result: {
          isError: true,
          text: `本地编排工具端点返回重定向（HTTP ${postResult.statusCode}），已拒绝跟随`,
        },
      };
    case 'http_error':
      if (postResult.statusCode >= 400 && postResult.statusCode < 500) {
        return {
          kind: 'result',
          result: {
            isError: true,
            text:
              postResult.statusCode === 403
                ? '本地编排工具会话租约无效或已失效'
                : `本地编排工具拒绝请求（HTTP ${postResult.statusCode}）`,
          },
        };
      }
      return {
        kind: 'result',
        result: {
          outcome: 'unknown',
          text: `本地编排工具返回异常状态（HTTP ${postResult.statusCode}），结果未知；不会自动重试`,
        },
      };
    case 'rpc_error': {
      const safeMsg = scrubOrchestratorSecretText(postResult.message, token, apiKey).trim();
      if (postResult.code === -32603 || postResult.code === -32001) {
        return {
          kind: 'result',
          result: {
            outcome: 'unknown',
            text: safeMsg || '本地编排工具内部异常，结果未知；不会自动重试',
          },
        };
      }
      return {
        kind: 'result',
        result: {
          isError: true,
          text: safeMsg || '本地编排工具返回参数或方法错误',
        },
      };
    }
    case 'ok': {
      const rawResult = postResult.result;
      if (!isPlainObject(rawResult) || !Array.isArray(rawResult.content)) {
        return {
          kind: 'result',
          result: {
            outcome: 'unknown',
            text: '本地编排工具返回了无效的 MCP 结果结构，结果未知；不会自动重试',
          },
        };
      }
      if (rawResult.isError !== undefined && typeof rawResult.isError !== 'boolean') {
        return {
          kind: 'result',
          result: {
            outcome: 'unknown',
            text: '本地编排工具返回了无效的错误状态标记，结果未知；不会自动重试',
          },
        };
      }
      const isError = rawResult.isError === true;
      if (rawResult.content.length === 0) {
        if (isError) {
          return {
            kind: 'result',
            result: {
              isError: true,
              text: '本地编排工具执行失败',
            },
          };
        }
        return {
          kind: 'result',
          result: {
            outcome: 'unknown',
            text: '本地编排工具返回了空内容，结果未知；不会自动重试',
          },
        };
      }

      const textParts: string[] = [];
      for (const part of rawResult.content) {
        if (!isPlainObject(part) || part.type !== 'text' || typeof part.text !== 'string') {
          return {
            kind: 'result',
            result: {
              outcome: 'unknown',
              text: '本地编排工具返回了非文本内容，已拒绝并标记结果未知；不会自动重试',
            },
          };
        }
        textParts.push(part.text);
      }

      const scrubbed = scrubOrchestratorSecretText(textParts.join('\n'), token, apiKey);
      const bounded = boundOrchestratorResultText(scrubbed, apiKey);
      const finalText = scrubOrchestratorSecretText(bounded.text, token, apiKey);

      if (isError) {
        return {
          kind: 'result',
          result: { isError: true, text: finalText },
        };
      }
      return {
        kind: 'result',
        result: { text: finalText },
      };
    }
  }
}

export class HmOrchestratorBridge {
  readonly workerDescriptors: readonly WorkerOrchestratorDescriptor[];
  private readonly allowedTools: ReadonlySet<OrchestratorToolName>;
  private readonly lease: ValidatedPluginMcpLease;
  private readonly apiKey?: string;
  private readonly callTimeoutMs: number;
  private readonly maxCallResponseBytes: number;
  private readonly turns = new Map<string, BridgeTurnState>();
  private readonly inFlightControllers = new Map<string, Set<AbortController>>();
  private readonly seenRpcIds = new Set<string>();
  private activeTurnId: string | null = null;
  private nextMcpReqId = 2;
  private armed = false;
  private disposed = false;

  constructor(params: {
    lease: ValidatedPluginMcpLease;
    descriptors: WorkerOrchestratorDescriptor[];
    apiKey?: string;
    callTimeoutMs?: number;
    maxCallResponseBytes?: number;
  }) {
    this.lease = params.lease;
    this.workerDescriptors = Object.freeze(params.descriptors.map((d) => structuredClone(d)));
    this.allowedTools = new Set(params.descriptors.map((d) => d.name));
    this.apiKey = params.apiKey;
    this.callTimeoutMs = resolveBridgeTimeoutMs(params.callTimeoutMs, DEFAULT_ORCHESTRATOR_CALL_TIMEOUT_MS);
    this.maxCallResponseBytes = resolveMaxBytes(params.maxCallResponseBytes, DEFAULT_MAX_CALL_RESPONSE_BYTES);
  }

  get isArmed(): boolean {
    return this.armed && !this.disposed;
  }

  activate(): void {
    if (this.disposed || this.workerDescriptors.length === 0) return;
    this.armed = true;
  }

  beginTurn(turnId: string): void {
    if (this.disposed || !this.armed) return;
    if (this.activeTurnId && this.activeTurnId !== turnId) {
      this.revokeTurn(this.activeTurnId);
    }
    this.activeTurnId = turnId;
    this.turns.set(turnId, {
      turnId,
      revoked: false,
      startedCalls: new Map(),
      pendingApprovals: new Map(),
      approvedGrants: new Map(),
      deniedToolCallIds: new Set(),
    });
  }

  recordToolCallStarted(
    turnId: string,
    event: { toolCallId?: unknown; toolName?: unknown; toolKind?: unknown },
  ): void {
    if (this.disposed || !this.armed) return;
    if (this.activeTurnId !== turnId) return;
    const turn = this.turns.get(turnId);
    if (!turn || turn.revoked) return;
    if (event.toolKind !== (event.toolName==='hm_plugin_project'?'mcp':'subagent')) return;
    if (typeof event.toolCallId !== 'string' || !event.toolCallId.trim() || event.toolCallId.length > 200) return;
    if (typeof event.toolName !== 'string' || !isKnownOrchestratorTool(event.toolName)) return;
    if (!this.allowedTools.has(event.toolName)) return;
    if (turn.startedCalls.has(event.toolCallId)) return;

    turn.startedCalls.set(event.toolCallId, {
      toolCallId: event.toolCallId,
      toolName: event.toolName,
      dispatched: false,
      completed: false,
    });
  }

  recordToolCallCompleted(turnId: string, toolCallId: string): void {
    const turn = this.turns.get(turnId);
    if (!turn) return;
    const started = turn.startedCalls.get(toolCallId);
    if (started) {
      started.completed = true;
    }
    turn.approvedGrants.delete(toolCallId);
  }

  registerApprovalRequested(
    turnId: string,
    event: {
      nativeRequestId: string;
      toolCallId?: string;
      toolName: string;
      toolKind: string;
      input: unknown;
    },
  ): boolean {
    if (this.disposed || !this.armed) return false;
    if (this.activeTurnId !== turnId) return false;
    const turn = this.turns.get(turnId);
    if (!turn || turn.revoked) return false;
    if (!isMutatingOrchestratorTool(event.toolName) || !this.allowedTools.has(event.toolName)) return false;
    if (event.toolKind !== (event.toolName==='hm_plugin_project'?'mcp':'subagent')) return false;
    if (typeof event.toolCallId !== 'string' || !event.toolCallId.trim()) return false;
    if (typeof event.nativeRequestId !== 'string' || !event.nativeRequestId.trim()) return false;
    if (turn.pendingApprovals.has(event.nativeRequestId)) return false;

    const started = turn.startedCalls.get(event.toolCallId);
    if (
      !started ||
      started.toolName !== event.toolName ||
      started.completed ||
      started.dispatched ||
      started.approvalNativeRequestId !== undefined ||
      turn.deniedToolCallIds.has(event.toolCallId)
    ) {
      return false;
    }

    const validation = validateOrchestratorArgs(event.toolName, event.input);
    if (!validation.ok) {
      return false;
    }

    const canonicalInput = canonicalizeOrchestratorArgs(validation.args);
    started.approvalNativeRequestId = event.nativeRequestId;
    turn.pendingApprovals.set(event.nativeRequestId, {
      turnId,
      nativeRequestId: event.nativeRequestId,
      toolCallId: event.toolCallId,
      toolName: event.toolName,
      canonicalInput,
    });
    return true;
  }

  withdrawApproval(turnId: string, nativeRequestId: string): void {
    const turn = this.turns.get(turnId);
    if (!turn) return;
    turn.pendingApprovals.delete(nativeRequestId);
    for (const [toolCallId, grant] of turn.approvedGrants.entries()) {
      if (grant.nativeRequestId === nativeRequestId && !grant.consumed) {
        turn.approvedGrants.delete(toolCallId);
      }
    }
  }

  /**
   * Must be invoked synchronously BEFORE sending `approval/resolve` to the worker,
   * so that if the worker emits a reverse `orchestrator/call` before or concurrently
   * with the `approval/resolve` response, no deadlock or race rejection occurs.
   */
  prepareApprovalDecision(
    turnId: string,
    nativeRequestId: string,
    decision: ApprovalDecision,
  ): { rollback: () => void } {
    const noop = { rollback: () => {} };
    const turn = this.turns.get(turnId);
    if (!turn) return noop;
    const binding = turn.pendingApprovals.get(nativeRequestId);
    if (!binding) return noop;
    turn.pendingApprovals.delete(nativeRequestId);

    if (this.disposed || !this.armed || turn.revoked || this.activeTurnId !== turnId) {
      return noop;
    }

    if (decision !== 'allow_once') {
      turn.deniedToolCallIds.add(binding.toolCallId);
      turn.approvedGrants.delete(binding.toolCallId);
      return noop;
    }

    const started = turn.startedCalls.get(binding.toolCallId);
    if (
      !started ||
      started.completed ||
      started.dispatched ||
      started.approvalNativeRequestId !== nativeRequestId ||
      turn.deniedToolCallIds.has(binding.toolCallId)
    ) {
      return noop;
    }

    const grant: ApprovedToolGrant = {
      turnId,
      nativeRequestId,
      toolCallId: binding.toolCallId,
      toolName: binding.toolName,
      canonicalInput: binding.canonicalInput,
      consumed: false,
    };
    turn.approvedGrants.set(binding.toolCallId, grant);

    return {
      rollback: () => {
        const current = turn.approvedGrants.get(binding.toolCallId);
        if (current === grant && !current.consumed) {
          turn.approvedGrants.delete(binding.toolCallId);
        }
      },
    };
  }

  revokeTurn(turnId: string): void {
    const turn = this.turns.get(turnId);
    if (turn) {
      turn.revoked = true;
      turn.pendingApprovals.clear();
      turn.approvedGrants.clear();
      this.turns.delete(turnId);
    }
    if (this.activeTurnId === turnId) {
      this.activeTurnId = null;
    }
    const controllers = this.inFlightControllers.get(turnId);
    if (controllers) {
      this.inFlightControllers.delete(turnId);
      for (const controller of controllers) {
        controller.abort();
      }
    }
  }

  dispose(): void {
    this.disposed = true;
    this.armed = false;
    const turnIds = new Set<string>([...this.turns.keys(), ...this.inFlightControllers.keys()]);
    for (const turnId of turnIds) {
      this.revokeTurn(turnId);
    }
    this.activeTurnId = null;
  }

  private rememberRpcId(id: string): boolean {
    if (this.seenRpcIds.has(id)) return false;
    if (this.seenRpcIds.size >= MAX_SEEN_RPC_IDS) {
      const oldest = this.seenRpcIds.values().next().value;
      if (oldest !== undefined) {
        this.seenRpcIds.delete(oldest);
      }
    }
    this.seenRpcIds.add(id);
    return true;
  }

  async handleReverseCall(
    req: JsonRpcServerRequest,
    context: HmOrchestratorCallContext,
  ): Promise<HmOrchestratorReverseReply> {
    if (req.method !== 'orchestrator/call') {
      return { kind: 'error', code: -32601, message: 'Unsupported method' };
    }
    if (typeof req.id !== 'string' || !ORCH_RPC_ID_RE.test(req.id)) {
      return { kind: 'error', code: -32602, message: '子代理调用请求 ID 格式无效' };
    }
    if (!this.rememberRpcId(req.id)) {
      return { kind: 'error', code: -32602, message: '检测到重复的子代理调用请求 ID，已拒绝' };
    }
    if (!this.armed || this.disposed || context.isSessionDisposed()) {
      return { kind: 'error', code: -32602, message: '当前会话未启用子代理编排桥接' };
    }
    if (context.isStrictReadOnly() || context.isRecoveryReadOnly() || context.getEffectiveMode() === 'plan') {
      return { kind: 'error', code: -32602, message: '当前只读或恢复核查模式下禁止调用子代理工具' };
    }

    const active = context.getActiveTurn();
    if (!active || active.settled || active.approvalsRevoked || active.stopping || active.workerPermissionMode !== 'manual') {
      return { kind: 'error', code: -32602, message: '当前没有可执行的活动轮次或权限已撤销' };
    }

    if (!isPlainObject(req.params)) {
      return { kind: 'error', code: -32602, message: '子代理调用参数结构无效' };
    }
    for (const key of Object.keys(req.params)) {
      if (FORBIDDEN_KEYS.has(key) || !ALLOWED_REVERSE_PARAM_KEYS.has(key)) {
        return { kind: 'error', code: -32602, message: '子代理调用包含未声明字段' };
      }
    }

    const { turnId, toolCallId, name, arguments: rawArgs } = req.params;
    if (typeof turnId !== 'string' || turnId !== active.turnId || this.activeTurnId !== turnId) {
      return { kind: 'error', code: -32602, message: '子代理调用轮次不匹配或已结束' };
    }
    const turn = this.turns.get(turnId);
    if (!turn || turn.revoked) {
      return { kind: 'error', code: -32602, message: '当前轮次的子代理调用权限已撤销' };
    }

    if (typeof toolCallId !== 'string' || !toolCallId.trim() || toolCallId.length > 200) {
      return { kind: 'error', code: -32602, message: '子代理调用缺少有效的 toolCallId' };
    }
    if (typeof name !== 'string' || !isKnownOrchestratorTool(name) || !this.allowedTools.has(name)) {
      return { kind: 'error', code: -32602, message: '子代理工具不在当前会话允许白名单内' };
    }

    const started = turn.startedCalls.get(toolCallId);
    if (!started || started.toolName !== name || started.completed || started.dispatched) {
      return { kind: 'error', code: -32602, message: '子代理调用未关联有效活动工具调用或已重复提交' };
    }

    const validation = validateOrchestratorArgs(name, rawArgs);
    if (!validation.ok) {
      return {
        kind: 'error',
        code: -32602,
        message: scrubOrchestratorSecretText(validation.error, this.lease.token, this.apiKey),
      };
    }

    if (isReadOnlyOrchestratorTool(name)) {
      started.dispatched = true;
    } else if (isMutatingOrchestratorTool(name)) {
      if (turn.deniedToolCallIds.has(toolCallId)) {
        return { kind: 'error', code: -32602, message: '该子代理变更操作已被拒绝' };
      }
      const grant = turn.approvedGrants.get(toolCallId);
      if (
        !grant ||
        grant.consumed ||
        grant.turnId !== turnId ||
        grant.toolCallId !== toolCallId ||
        grant.toolName !== name ||
        grant.nativeRequestId !== started.approvalNativeRequestId
      ) {
        return { kind: 'error', code: -32602, message: '变更类子代理操作缺少有效的宿主单次审批授权' };
      }
      const canonicalArgs = canonicalizeOrchestratorArgs(validation.args);
      if (canonicalArgs !== grant.canonicalInput) {
        // Burn the grant on tampering attempt so it cannot be replayed.
        grant.consumed = true;
        turn.approvedGrants.delete(toolCallId);
        return { kind: 'error', code: -32602, message: '子代理调用参数与已批准内容不一致，已拒绝执行' };
      }
      grant.consumed = true;
      turn.approvedGrants.delete(toolCallId);
      started.dispatched = true;
    } else {
      return { kind: 'error', code: -32602, message: '不支持的子代理工具类别' };
    }

    const controller = new AbortController();
    let controllerSet = this.inFlightControllers.get(turnId);
    if (!controllerSet) {
      controllerSet = new Set();
      this.inFlightControllers.set(turnId, controllerSet);
    }
    controllerSet.add(controller);

    const mcpReqId = this.nextMcpReqId++;
    try {
      const postResult = await postLocalPluginMcp(
        this.lease,
        mcpReqId,
        'tools/call',
        { name, arguments: validation.args },
        {
          timeoutMs: this.callTimeoutMs,
          maxResponseBytes: this.maxCallResponseBytes,
          signal: controller.signal,
        },
      );
      return interpretMcpCallResponse(postResult, this.lease.token, this.apiKey);
    } finally {
      controllerSet.delete(controller);
      if (controllerSet.size === 0 && this.inFlightControllers.get(turnId) === controllerSet) {
        this.inFlightControllers.delete(turnId);
      }
    }
  }
}

export async function prepareHmOrchestratorBridge(
  options: PrepareHmOrchestratorBridgeOptions,
): Promise<HmOrchestratorBridge | null> {
  const lease = parseValidatedPluginMcpLease(options.pluginMcp);
  if (!lease) return null;

  const discoveryTimeoutMs = resolveBridgeTimeoutMs(
    options.discoveryTimeoutMs,
    DEFAULT_ORCHESTRATOR_DISCOVERY_TIMEOUT_MS,
  );
  const maxDiscoveryResponseBytes = resolveMaxBytes(
    options.maxDiscoveryResponseBytes,
    DEFAULT_MAX_DISCOVERY_RESPONSE_BYTES,
  );

  let postResult: LocalMcpPostResult;
  try {
    postResult = await postLocalPluginMcp(
      lease,
      1,
      'tools/list',
      {},
      {
        timeoutMs: discoveryTimeoutMs,
        maxResponseBytes: maxDiscoveryResponseBytes,
      },
    );
  } catch {
    return null;
  }

  if (postResult.kind !== 'ok' || !isPlainObject(postResult.result)) {
    return null;
  }

  const descriptors = filterDiscoveredOrchestratorTools(
    postResult.result.tools,
    lease.token,
    options.apiKey,
  );
  if (descriptors.length === 0) {
    return null;
  }

  return new HmOrchestratorBridge({
    lease,
    descriptors,
    apiKey: options.apiKey,
    callTimeoutMs: options.callTimeoutMs,
    maxCallResponseBytes: options.maxCallResponseBytes,
  });
}

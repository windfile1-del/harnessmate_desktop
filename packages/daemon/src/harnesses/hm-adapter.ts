import { spawn } from 'node:child_process';
import { existsSync, lstatSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import type { HarnessCapabilitiesV2, HarnessInfo, HarnessModelInfo, PermissionMode } from '@harnessmate/protocol';
import { isMutatingOrchestratorTool } from '../../../hm-cli/src/orchestrator-tools.mjs';
import {
  prepareHmOrchestratorBridge,
  type HmOrchestratorBridge,
} from './hm-orchestrator-bridge.js';
import { JsonRpcResponseError, StdioJsonRpcClient } from './jsonrpc.js';
import type {
  AdapterSessionConfig,
  AdapterSessionHandle,
  AdapterUsageLimitResult,
  ConfirmedInterruptResult,
  HarnessAdapter,
  NormalizedAdapterEvent,
} from './types.js';

const IS_WIN = process.platform === 'win32';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DEFAULT_STOP_TIMEOUT_MS = 4_000;
const MIN_STOP_TIMEOUT_MS = 100;
const HOST_STOP_FALLBACK_SLACK_MS = 5_000;
const MODEL_CACHE_TTL_MS = 30_000;
const MODEL_DISCOVERY_TIMEOUT_MS = 8_000;
const MAX_DISCOVERED_MODELS = 300;
const MAX_MODELS_RESPONSE_BYTES = 2 * 1024 * 1024;

function buildFallbackModels(defaultModel: string): HarnessModelInfo[] {
  return defaultModel ? [{ id: defaultModel, displayName: defaultModel, isDefault: true }] : [];
}

function toHmModelInfo(id: string, defaultModel: string): HarnessModelInfo {
  const slash = id.indexOf('/');
  const group = slash > 0 && slash < id.length - 1 ? id.slice(0, slash) : undefined;
  const label = group ? id.slice(slash + 1) : id;
  return {
    id,
    displayName: label,
    ...(group ? { group } : {}),
    isDefault: id === defaultModel,
  };
}

function requestJsonDirect(
  targetUrl: URL,
  headers: Record<string, string>,
  timeoutMs: number,
  maxBytes: number,
): Promise<{ status: number; body: string } | null> {
  return new Promise((resolve) => {
    const transport = targetUrl.protocol === 'https:' ? https : http;
    let settled = false;
    const done = (val: { status: number; body: string } | null) => {
      if (settled) return;
      settled = true;
      resolve(val);
    };
    try {
      const req = transport.request(
        targetUrl,
        {
          method: 'GET',
          headers,
          timeout: timeoutMs,
        },
        (res) => {
          const status = res.statusCode ?? 0;
          if (status < 200 || status >= 300) {
            res.resume();
            done({ status, body: '' });
            return;
          }
          const chunks: Buffer[] = [];
          let total = 0;
          res.on('data', (chunk: Buffer) => {
            total += chunk.length;
            if (total > maxBytes) {
              req.destroy();
              done(null);
              return;
            }
            chunks.push(chunk);
          });
          res.on('end', () => {
            done({ status, body: Buffer.concat(chunks).toString('utf8') });
          });
          res.on('error', () => done(null));
        },
      );
      req.on('timeout', () => {
        req.destroy();
        done(null);
      });
      req.on('error', () => done(null));
      req.end();
    } catch {
      done(null);
    }
  });
}

function extractModelIdsFromPayload(rawText: string): string[] | null {
  try {
    const parsed = JSON.parse(rawText) as
      | Array<{ id?: unknown; slug?: unknown } | string>
      | { data?: Array<{ id?: unknown; slug?: unknown } | string>; models?: Array<{ id?: unknown; slug?: unknown } | string> };
    const list = Array.isArray(parsed)
      ? parsed
      : Array.isArray(parsed?.data)
        ? parsed.data
        : Array.isArray(parsed?.models)
          ? parsed.models
          : null;
    if (!list) return null;
    const out: string[] = [];
    for (const item of list) {
      const rawId =
        typeof item === 'string'
          ? item
          : typeof item?.id === 'string'
            ? item.id
            : typeof item?.slug === 'string'
              ? item.slug
              : '';
      const id = rawId.trim();
      if (id && id.length <= 200) out.push(id);
    }
    return out;
  } catch {
    return null;
  }
}

async function fetchCompatibleModels(
  baseUrl: string,
  defaultModel: string,
  apiKey?: string,
): Promise<{ models: HarnessModelInfo[]; discovered: boolean }> {
  const fallback = buildFallbackModels(defaultModel);
  try {
    const normalized = baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`;
    const primaryUrl = new URL('models', normalized);
    const candidates: URL[] = [primaryUrl];
    if (!/\/v\d+\/?$/i.test(baseUrl)) {
      candidates.push(new URL('v1/models', normalized));
    }
    const headers: Record<string, string> = { accept: 'application/json' };
    if (apiKey) headers.authorization = `Bearer ${apiKey}`;

    for (const modelsUrl of candidates) {
      const res = await requestJsonDirect(
        modelsUrl,
        headers,
        MODEL_DISCOVERY_TIMEOUT_MS,
        MAX_MODELS_RESPONSE_BYTES,
      );
      if (!res || res.status < 200 || res.status >= 300) continue;
      const rawIds = extractModelIdsFromPayload(res.body);
      if (!rawIds || rawIds.length === 0) continue;
      const seen = new Set<string>();
      const ids: string[] = [];
      if (defaultModel) {
        seen.add(defaultModel);
        ids.push(defaultModel);
      }
      for (const id of rawIds) {
        if (ids.length >= MAX_DISCOVERED_MODELS) break;
        if (seen.has(id)) continue;
        seen.add(id);
        ids.push(id);
      }
      return {
        models: ids.length > 0 ? ids.map((id) => toHmModelInfo(id, defaultModel)) : fallback,
        discovered: true,
      };
    }
    return { models: fallback, discovered: false };
  } catch {
    return { models: fallback, discovered: false };
  }
}

export interface HmSettings {
  worker: string;
  baseUrl: string;
  model: string;
  displayName?: string;
  apiKey?: string;
  /** Trusted host-managed session checkpoint directory; omit for stateless mode. */
  stateDir?: string;
  /** Optional bounded timeout (ms) for confirming turn cancellation and terminal state. */
  stopTimeoutMs?: number;
  /** Optional bounded timeout (ms) for local plugin MCP tools/list discovery. */
  orchestratorDiscoveryTimeoutMs?: number;
  /** Optional bounded timeout (ms) for local plugin MCP tools/call forwarding. */
  orchestratorCallTimeoutMs?: number;
  /** Optional bounded response byte cap for local plugin MCP responses (tests/safety). */
  orchestratorMaxResponseBytes?: number;
}

type TurnOutcome =
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'start_failed'
  | 'exit'
  | 'unconfirmed_stop'
  | 'disposed';

interface ActiveTurnState {
  readonly turnId: string;
  readonly workerPermissionMode: 'manual' | 'plan';
  started: boolean;
  settled: boolean;
  outcome?: TurnOutcome;
  failureMessage?: string;
  failureCode?: string;
  approvalsRevoked: boolean;
  readonly pendingApprovals: Set<string>;
  readonly withdrawnApprovals: Set<string>;
  readonly settledPromise: Promise<TurnOutcome>;
  resolveSettled: (outcome: TurnOutcome) => void;
  stopPromise?: Promise<ConfirmedInterruptResult>;
}

function resolveStopTimeoutMs(raw?: number): number {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw >= MIN_STOP_TIMEOUT_MS) {
    return Math.floor(raw);
  }
  return DEFAULT_STOP_TIMEOUT_MS;
}

function isCleanWorkerSettlement(outcome?: TurnOutcome): boolean {
  return outcome === 'completed' || outcome === 'failed' || outcome === 'cancelled' || outcome === 'start_failed';
}

function createActiveTurn(turnId: string, workerPermissionMode: 'manual' | 'plan'): ActiveTurnState {
  let resolveSettled!: (outcome: TurnOutcome) => void;
  const settledPromise = new Promise<TurnOutcome>((resolve) => {
    resolveSettled = resolve;
  });
  return {
    turnId,
    workerPermissionMode,
    started: false,
    settled: false,
    approvalsRevoked: false,
    pendingApprovals: new Set<string>(),
    withdrawnApprovals: new Set<string>(),
    settledPromise,
    resolveSettled,
  };
}

interface HmInitializeResult {
  version: number;
  nativeSessionId: string;
  resumed?: boolean;
  orchestratorAvailable?: boolean;
  pendingSideEffect?: {
    toolCallId: string;
    turnId: string;
    toolName: string;
    target: string;
    startedAt: string;
  } | null;
  recoveryNotice?: string | null;
}

// The worker still requests each write. Only the bound host policy may auto-approve it.
function workerMode(mode: PermissionMode) {
  return ['manual', 'accept_edits', 'auto'].includes(mode) ? 'manual' : 'plan';
}

function validateStateDirOption(rawPath: string): { resolved?: string; error?: string } {
  if (typeof rawPath !== 'string' || !rawPath.trim()) {
    return { error: 'HM CLI 会话状态目录必须为非空绝对路径' };
  }
  if (rawPath.includes('\0')) {
    return { error: 'HM CLI 会话状态目录包含非法字符' };
  }
  const trimmed = rawPath.trim();
  if (trimmed.startsWith('\\\\') || trimmed.startsWith('//')) {
    return { error: 'HM CLI 会话状态目录不允许使用 UNC 或设备路径' };
  }
  if (IS_WIN) {
    const colonIdx = trimmed.indexOf(':');
    if (colonIdx !== -1) {
      const validDrive = colonIdx === 1 && /^[a-zA-Z]$/.test(trimmed.charAt(0));
      if (!validDrive || trimmed.indexOf(':', colonIdx + 1) !== -1) {
        return { error: 'HM CLI 会话状态目录包含非法路径字符' };
      }
    }
  }
  if (!path.isAbsolute(trimmed)) {
    return { error: 'HM CLI 会话状态目录必须为绝对路径' };
  }
  const resolved = path.resolve(trimmed);
  try {
    const lst = lstatSync(resolved);
    if (lst.isSymbolicLink()) {
      return { error: 'HM CLI 会话状态目录不允许使用符号链接' };
    }
    if (!lst.isDirectory()) {
      return { error: 'HM CLI 会话状态目录必须是目录' };
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code && code !== 'ENOENT') {
      return { error: `无法访问 HM CLI 会话状态目录（${code}）：请检查数据目录读写权限` };
    }
  }
  return { resolved };
}

function formatInitializeError(error: unknown, requestedNativeId?: string): Error {
  const raw = error instanceof Error ? error.message : String(error);
  if (requestedNativeId && raw.includes('找不到对应的会话检查点')) {
    return new Error(
      `无法恢复 HM CLI 原生会话（${requestedNativeId}）：找不到对应的本地会话检查点。如果这是升级前创建的旧会话（当时尚未保存本地检查点）或状态目录已被清理，请新建会话，或在当前会话中重置原生会话绑定后开启新线程继续。`,
    );
  }
  if (raw.includes('会话检查点范围不匹配')) {
    return new Error(
      `无法恢复 HM CLI 原生会话：${raw}。请确认工作目录、端点和模型与原会话一致，或新建会话。`,
    );
  }
  if (raw.includes('会话正在被其他实例使用')) {
    return new Error(
      `无法恢复 HM CLI 原生会话：${raw}。请等待或关闭占用该会话的其他窗口或进程后再重试。`,
    );
  }
  if (/EACCES|EPERM|EROFS|permission denied|无法访问 stateDir/i.test(raw)) {
    return new Error(
      `无法访问 HM CLI 会话状态目录（权限不足或只读文件系统）：${raw}。请检查数据目录读写权限。`,
    );
  }
  if (requestedNativeId) {
    return new Error(`无法恢复 HM CLI 原生会话：${raw}`);
  }
  if (error instanceof Error) return error;
  return new Error(raw);
}

export class HmAdapter implements HarnessAdapter {
  readonly kind = 'hm';
  readonly driverId = 'hm';
  readonly supportsStrictReadOnly = true;
  readonly pluginMcpTransport = 'http' as const;
  readonly displayName: string;
  readonly description = '使用 OpenAI 兼容端点的本地编程助手，支持只读计划、差异审批与命令执行';
  readonly protocolLabel = 'HM CLI · JSON-RPC';
  readonly presentation = {
    shortLabel: 'HM', accentColor: '#145ed0', softBg: '#e9f1ff', tagline: 'HarnessMate CLI',
  };
  readonly capabilitiesV2: HarnessCapabilitiesV2;
  readonly capabilities: HarnessCapabilitiesV2;
  private readonly stateDir?: string;
  private readonly stateDirError?: string;
  private modelCache?: { key: string; fetchedAt: number; models: HarnessModelInfo[] };

  constructor(readonly id: string, private readonly settings: HmSettings) {
    this.displayName = settings.displayName || 'HarnessMate CLI';
    if (settings.stateDir !== undefined) {
      const checked = validateStateDirOption(settings.stateDir);
      this.stateDir = checked.resolved;
      this.stateDirError = checked.error;
    }
    this.capabilitiesV2 = {
      streaming: true,
      interactiveApproval: true,
      reasoningEfforts: [],
      permissionModes: ['plan', 'manual', 'accept_edits', 'auto'],
      sessionResume: Boolean(this.stateDir),
      sessionFork: false,
      imageInput: false,
      subagents: false,
      transport: 'jsonrpc_stdio',
      historyInjectionMode: 'inline',
      supportsNativeRollback: false,
      supportsActiveSteering: false,
      supportsUsageLimits: true,
      supportsDynamicOptions: true,
      supportedApprovalDecisions: ['allow_once', 'deny'],
      nativeCommands: [],
      optionDescriptors: [{ kind: 'number', key: 'maxSteps', label: '单轮模型请求上限', min: 1, max: 40, defaultValue: 12 }],
    };
    this.capabilities = this.capabilitiesV2;
  }

  private async resolveModels(
    baseUrl: string,
    defaultModel: string,
    forceRefresh = false,
  ): Promise<HarnessModelInfo[]> {
    const key = `${baseUrl}\0${defaultModel}`;
    const now = Date.now();
    if (
      !forceRefresh &&
      this.modelCache &&
      this.modelCache.key === key &&
      now - this.modelCache.fetchedAt < MODEL_CACHE_TTL_MS
    ) {
      return this.modelCache.models;
    }
    const { models, discovered } = await fetchCompatibleModels(baseUrl, defaultModel, this.settings.apiKey);
    if (discovered) {
      this.modelCache = { key, fetchedAt: now, models };
    } else if (forceRefresh) {
      this.modelCache = undefined;
    }
    return models;
  }

  private async runProbe(forceRefresh: boolean): Promise<HarnessInfo> {
    const { worker, baseUrl, model } = this.settings;
    const url = URL.canParse(baseUrl) ? new URL(baseUrl) : null;
    const runtimeStateError = this.stateDirError ?? (this.stateDir ? validateStateDirOption(this.stateDir).error : undefined);
    let healthMessage: string | undefined;
    if (!existsSync(worker)) healthMessage = '找不到 HM CLI worker，请重新构建插件';
    else if (!baseUrl || !model) healthMessage = '请配置 HM_BASE_URL 和 HM_MODEL 后重新启动服务';
    else if (!url || url.username || url.password || url.search || url.hash ||
      !(url.protocol === 'https:' || (url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)))) {
      healthMessage = '端点必须为 HTTPS 或本机 HTTP 地址，不得含凭据、查询参数或片段';
    } else if (runtimeStateError) {
      healthMessage = runtimeStateError;
    }
    const models = healthMessage
      ? buildFallbackModels(model)
      : await this.resolveModels(baseUrl, model, forceRefresh);
    return {
      id: this.id, kind: this.kind, driverId: this.driverId, displayName: this.displayName,
      description: this.description, protocolLabel: this.protocolLabel, presentation: this.presentation,
      binaryPath: worker, version: '0.1.0', health: healthMessage ? 'unavailable' : 'ready', healthMessage,
      models, defaultModelId: model || models[0]?.id || null,
      capabilities: this.capabilities, capabilitiesV2: this.capabilitiesV2,
    };
  }

  async probePassive(): Promise<HarnessInfo> {
    return this.runProbe(false);
  }

  async probe(): Promise<HarnessInfo> {
    return this.runProbe(true);
  }

  async readUsageLimits(): Promise<AdapterUsageLimitResult> {
    const { baseUrl, model, apiKey } = this.settings;
    const url = URL.canParse(baseUrl) ? new URL(baseUrl) : null;
    const isLoopback = Boolean(
      url && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname),
    );
    const configured = Boolean(baseUrl && model && url);
    return {
      loggedIn: configured,
      accountLabel: configured ? (url?.host ?? baseUrl) : null,
      planType: model || null,
      authMethod: apiKey ? 'api_key' : configured ? 'endpoint' : null,
      billingTier: !configured ? 'unknown' : isLoopback && !apiKey ? 'local_free' : 'api_payg',
      gatewayUrl: baseUrl || null,
      rateLimits: [],
      dailyBuckets: [],
      ...(!configured ? { error: '未配置 HM CLI 端点或默认模型' } : {}),
    };
  }

  async createSession(config: AdapterSessionConfig): Promise<AdapterSessionHandle> {
    const { worker, model, baseUrl, apiKey } = this.settings;
    const info = await this.probePassive();
    if (info.health !== 'ready') throw new Error(info.healthMessage);
    const selectedModel = config.model?.trim() || model;
    if (config.model && !info.models.some((m) => m.id === selectedModel)) {
      throw new Error('当前实例未配置此模型');
    }

    const requestedNativeId = typeof config.nativeSessionId === 'string' && config.nativeSessionId.trim()
      ? config.nativeSessionId.trim()
      : undefined;
    const requestingResume = Boolean(config.requireNativeResume || requestedNativeId);

    if (config.requireNativeResume && !requestedNativeId) {
      throw new Error('无法恢复 HM CLI 原生会话：缺少原生会话 ID');
    }
    if (requestingResume && !this.stateDir) {
      throw new Error('无法恢复 HM CLI 原生会话：当前驱动未配置可信会话状态目录（无状态模式）');
    }
    if (requestedNativeId && !UUID_RE.test(requestedNativeId)) {
      throw new Error('无法恢复 HM CLI 原生会话：原生会话 ID 格式无效（需为 UUID）');
    }
    const normalizedRequestedId = requestedNativeId?.toLowerCase();

    const strictReadOnly = config.strictReadOnly === true;
    const stopTimeoutMs = resolveStopTimeoutMs(this.settings.stopTimeoutMs);
    let mode: PermissionMode = strictReadOnly ? 'plan' : config.permissionMode;
    // Discover native orchestrator tools only via host-supplied local pluginMcp lease,
    // never in strictReadOnly sessions. Failures degrade cleanly to normal CLI.
    const orchestratorBridge: HmOrchestratorBridge | null =
      !strictReadOnly && config.pluginMcp
        ? await prepareHmOrchestratorBridge({
            pluginMcp: config.pluginMcp,
            apiKey,
            discoveryTimeoutMs: this.settings.orchestratorDiscoveryTimeoutMs,
            callTimeoutMs: this.settings.orchestratorCallTimeoutMs,
            maxDiscoveryResponseBytes: this.settings.orchestratorMaxResponseBytes,
            maxCallResponseBytes: this.settings.orchestratorMaxResponseBytes,
          })
        : null;
    let pluginMcpAvailable = false;
    const env: NodeJS.ProcessEnv = {
      ELECTRON_RUN_AS_NODE: '1',
      ...(apiKey !== undefined ? { HM_API_KEY: apiKey } : {}),
    };
    for (const key of ['PATH', 'SystemRoot', 'ComSpec', 'PATHEXT', 'WINDIR', 'TEMP', 'TMP', 'TMPDIR', 'LANG', 'HOME', 'USERPROFILE']) {
      if (process.env[key]) env[key] = process.env[key];
    }
    const child = spawn(process.execPath, [worker, 'worker', '--stdio'], {
      cwd: config.cwd, env, windowsHide: true, stdio: 'pipe',
    });
    const listeners = new Set<(event: NormalizedAdapterEvent) => void>();
    const earlyBuffer: NormalizedAdapterEvent[] = [];
    let activeTurn: ActiveTurnState | undefined;
    let lastTurn: ActiveTurnState | undefined;
    let disposed = false;
    let recoveryReadOnlyPending = false;
    let suppressedRecoveryNotice: string | undefined;
    const getEffectiveMode = (): PermissionMode =>
      strictReadOnly || recoveryReadOnlyPending ? 'plan' : mode;
    const emit = (event: NormalizedAdapterEvent) => {
      if (listeners.size === 0) {
        earlyBuffer.push(event);
        return;
      }
      for (const fn of listeners) fn(event);
    };
    const withdrawPendingApprovals = (turn: ActiveTurnState) => {
      if (turn.pendingApprovals.size === 0) return;
      const ids = [...turn.pendingApprovals];
      turn.pendingApprovals.clear();
      for (const nativeRequestId of ids) {
        if (turn.withdrawnApprovals.has(nativeRequestId)) continue;
        turn.withdrawnApprovals.add(nativeRequestId);
        emit({ type: 'approval.withdrawn', turnId: turn.turnId, nativeRequestId });
      }
    };
    const revokeTurnApprovals = (turn: ActiveTurnState) => {
      turn.approvalsRevoked = true;
      withdrawPendingApprovals(turn);
      orchestratorBridge?.revokeTurn(turn.turnId);
    };
    const settleTurnWithEvent = (
      turn: ActiveTurnState,
      event: Extract<NormalizedAdapterEvent, { type: 'turn.completed' | 'turn.failed' | 'turn.cancelled' }>,
      outcome: TurnOutcome,
    ): boolean => {
      if (turn.settled) return false;
      turn.settled = true;
      turn.outcome = outcome;
      if (event.type === 'turn.failed') {
        turn.failureMessage = event.message;
        turn.failureCode = event.code;
      }
      turn.approvalsRevoked = true;
      withdrawPendingApprovals(turn);
      orchestratorBridge?.revokeTurn(turn.turnId);
      if (activeTurn === turn) {
        activeTurn = undefined;
      }
      if (event.type === 'turn.completed') {
        recoveryReadOnlyPending = false;
        suppressedRecoveryNotice = undefined;
      }
      emit(event);
      turn.resolveSettled(outcome);
      return true;
    };
    const settleTurnStartFailed = (turn: ActiveTurnState, message?: string) => {
      if (turn.settled) return;
      turn.settled = true;
      turn.outcome = 'start_failed';
      if (message) turn.failureMessage = message;
      turn.approvalsRevoked = true;
      turn.pendingApprovals.clear();
      orchestratorBridge?.revokeTurn(turn.turnId);
      if (activeTurn === turn) {
        activeTurn = undefined;
      }
      turn.resolveSettled('start_failed');
    };
    function finish(message: string, outcome: 'exit' | 'disposed' | 'unconfirmed_stop', code?: string) {
      disposed = true;
      orchestratorBridge?.dispose();
      const turn = activeTurn;
      if (turn && !turn.settled) {
        settleTurnWithEvent(
          turn,
          {
            type: 'turn.failed',
            turnId: turn.turnId,
            message,
            ...(code ? { code, failureClass: code } : {}),
          },
          outcome,
        );
      }
    }
    const rpc = new StdioJsonRpcClient(child, {
      onNotification(method, params) {
        const event = params as (NormalizedAdapterEvent & { turnId?: string }) | null;
        if (disposed || method !== 'event' || !event || typeof event !== 'object') return;
        if (event.type === 'diagnostic.log') {
          if (event.turnId !== undefined && activeTurn && event.turnId !== activeTurn.turnId) return;
          const msg = typeof event.message === 'string' ? event.message.trim() : '';
          if (suppressedRecoveryNotice && msg === suppressedRecoveryNotice) {
            suppressedRecoveryNotice = undefined;
            return;
          }
          emit({
            type: 'diagnostic.log',
            level: event.level,
            stream: event.stream,
            message: event.message,
          });
          return;
        }
        const turn = activeTurn;
        if (!turn || turn.settled || !('turnId' in event) || event.turnId !== turn.turnId) return;
        if (event.type === 'tool.call.started') {
          orchestratorBridge?.recordToolCallStarted(turn.turnId, event);
          emit(event);
          return;
        }
        if (event.type === 'tool.call.completed') {
          orchestratorBridge?.recordToolCallCompleted(turn.turnId, event.toolCallId);
          emit(event);
          return;
        }
        if (event.type === 'approval.requested') {
          if (
            turn.approvalsRevoked ||
            turn.workerPermissionMode !== 'manual' ||
            strictReadOnly ||
            recoveryReadOnlyPending
          ) {
            turn.withdrawnApprovals.add(event.nativeRequestId);
            return;
          }
          if (isMutatingOrchestratorTool(event.toolName)) {
            const bound =
              pluginMcpAvailable &&
              Boolean(
                orchestratorBridge?.registerApprovalRequested(turn.turnId, {
                  nativeRequestId: event.nativeRequestId,
                  toolCallId: event.toolCallId,
                  toolName: event.toolName,
                  toolKind: event.toolKind,
                  input: event.input,
                }),
              );
            if (!bound) {
              turn.withdrawnApprovals.add(event.nativeRequestId);
              return;
            }
          }
          turn.pendingApprovals.add(event.nativeRequestId);
          emit(event);
          return;
        }
        if (event.type === 'approval.withdrawn') {
          turn.pendingApprovals.delete(event.nativeRequestId);
          orchestratorBridge?.withdrawApproval(turn.turnId, event.nativeRequestId);
          if (turn.withdrawnApprovals.has(event.nativeRequestId)) return;
          turn.withdrawnApprovals.add(event.nativeRequestId);
          emit(event);
          return;
        }
        if (event.type === 'turn.completed') {
          settleTurnWithEvent(turn, event, 'completed');
          return;
        }
        if (event.type === 'turn.failed') {
          settleTurnWithEvent(turn, event, 'failed');
          return;
        }
        if (event.type === 'turn.cancelled') {
          settleTurnWithEvent(turn, event, 'cancelled');
          return;
        }
        emit(event);
      },
      onServerRequest: (req) => {
        if (req.method !== 'orchestrator/call') {
          rpc.respondError(req.id, -32601, 'Unsupported method');
          return;
        }
        if (!orchestratorBridge || !pluginMcpAvailable) {
          rpc.respondError(req.id, -32602, '当前会话未启用子代理编排桥接');
          return;
        }
        void orchestratorBridge
          .handleReverseCall(req, {
            isSessionDisposed: () => disposed,
            isStrictReadOnly: () => strictReadOnly,
            isRecoveryReadOnly: () => recoveryReadOnlyPending,
            getEffectiveMode: () => getEffectiveMode(),
            getActiveTurn: () =>
              activeTurn
                ? {
                    turnId: activeTurn.turnId,
                    workerPermissionMode: activeTurn.workerPermissionMode,
                    settled: activeTurn.settled,
                    approvalsRevoked: activeTurn.approvalsRevoked,
                    stopping: Boolean(activeTurn.stopPromise),
                  }
                : undefined,
          })
          .then((reply) => {
            if (disposed) return;
            if (reply.kind === 'error') {
              rpc.respondError(req.id, reply.code, reply.message);
            } else {
              rpc.respond(req.id, reply.result);
            }
          })
          .catch(() => {
            if (!disposed) {
              rpc.respond(req.id, {
                outcome: 'unknown',
                text: '本地编排工具桥接发生未预期异常，结果未知；不会自动重试',
              });
            }
          });
      },
      onDiagnostic: () => {},
      onExit: () => finish('HM CLI 进程已退出，请核对未完成操作后继续', 'exit', 'worker_exit'),
    });

    const waitForChildExit = (timeoutMs: number) =>
      new Promise<void>((resolve) => {
        if (child.exitCode !== null || child.signalCode !== null) {
          resolve();
          return;
        }
        const done = () => {
          clearTimeout(timer);
          child.off('exit', done);
          child.off('close', done);
          resolve();
        };
        const timer = setTimeout(done, timeoutMs);
        child.once('exit', done);
        child.once('close', done);
      });

    let closePromise: Promise<void> | undefined;
    const closeWorker = (force = false) => {
      if (!closePromise) {
        closePromise = (async () => {
          try {
            child.stdin?.end();
          } catch {
            // ignore
          }
          if (!force) {
            // Let the worker process stdin EOF -> session.close() -> unlink lock before force-kill.
            await waitForChildExit(1_000);
          }
          await rpc.dispose();
          await waitForChildExit(2_000);
        })();
      }
      return closePromise;
    };

    const stopActiveTurn = (turn: ActiveTurnState, reason: 'interrupt' | 'switch_plan'): Promise<ConfirmedInterruptResult> => {
      revokeTurnApprovals(turn);

      const actionLabel = reason === 'switch_plan' ? '切换至只读模式并停止当前可写轮次' : '中断当前轮次';
      const buildUnconfirmedMessage = (detail: string) =>
        `HM CLI 无法确认${actionLabel}（${detail}），已回收 worker；已完成的操作不会被自动回滚，请人工核对工作区与进程状态`;

      const settledToResult = async (t: ActiveTurnState): Promise<ConfirmedInterruptResult> => {
        if (t.outcome === 'completed') {
          return { outcome: 'completed', turnId: t.turnId, handleDisposed: disposed };
        }
        if (t.outcome === 'cancelled') {
          return { outcome: 'cancelled', turnId: t.turnId, handleDisposed: disposed };
        }
        if (t.outcome === 'failed' || t.outcome === 'start_failed') {
          return {
            outcome: 'failed',
            turnId: t.turnId,
            ...(t.failureMessage ? { message: t.failureMessage } : {}),
            ...(t.failureCode ? { code: t.failureCode } : {}),
            handleDisposed: disposed,
          };
        }
        await closeWorker(true);
        const message =
          t.outcome === 'unconfirmed_stop' && t.failureMessage
            ? t.failureMessage
            : reason === 'switch_plan'
              ? '切换至只读模式前 HM CLI 进程已异常中止，无法确认已完成操作状态，不会自动回滚，请人工核对工作区与进程状态'
              : 'HM CLI 进程已异常中止，无法确认停止前已完成操作状态，不会自动回滚，请人工核对工作区与进程状态';
        return {
          outcome: 'unconfirmed',
          turnId: t.turnId,
          message,
          code: t.failureCode || 'stop_unconfirmed',
          handleDisposed: true,
        };
      };

      if (turn.settled) {
        return settledToResult(turn);
      }
      if (turn.stopPromise) return turn.stopPromise;

      const failUnconfirmed = async (detail: string): Promise<ConfirmedInterruptResult> => {
        const message = buildUnconfirmedMessage(detail);
        finish(message, 'unconfirmed_stop', 'stop_unconfirmed');
        await closeWorker(true);
        return {
          outcome: 'unconfirmed',
          turnId: turn.turnId,
          message,
          code: 'stop_unconfirmed',
          handleDisposed: true,
        };
      };

      turn.stopPromise = (async (): Promise<ConfirmedInterruptResult> => {
        const deadline = Date.now() + stopTimeoutMs;
        let cancelReceipt: unknown;
        try {
          cancelReceipt = await rpc.request<{ cancelled?: unknown }>(
            'turn/cancel',
            { turnId: turn.turnId },
            stopTimeoutMs,
          );
        } catch (error) {
          if (turn.settled && isCleanWorkerSettlement(turn.outcome)) {
            return await settledToResult(turn);
          }
          const detail = error instanceof Error && error.message ? error.message : 'cancel 请求失败或超时';
          if (turn.settled) {
            await closeWorker(true);
            return {
              outcome: 'unconfirmed',
              turnId: turn.turnId,
              message: buildUnconfirmedMessage(detail),
              code: 'stop_unconfirmed',
              handleDisposed: true,
            };
          }
          return await failUnconfirmed(detail);
        }

        if (!turn.started && !turn.settled) {
          await Promise.resolve();
        }

        if (turn.settled) {
          if (isCleanWorkerSettlement(turn.outcome)) {
            return await settledToResult(turn);
          }
          await closeWorker(true);
          return {
            outcome: 'unconfirmed',
            turnId: turn.turnId,
            message: buildUnconfirmedMessage('worker 在确认终态前退出'),
            code: 'stop_unconfirmed',
            handleDisposed: true,
          };
        }

        const receiptObj =
          cancelReceipt && typeof cancelReceipt === 'object' && !Array.isArray(cancelReceipt)
            ? (cancelReceipt as { cancelled?: unknown })
            : null;
        if (!receiptObj || typeof receiptObj.cancelled !== 'boolean') {
          return await failUnconfirmed('cancel 回执格式无效');
        }
        if (receiptObj.cancelled !== true) {
          return await failUnconfirmed('worker 回执未确认取消且未返回轮次终态');
        }

        const remainingMs = Math.max(1, deadline - Date.now());
        const outcome = await new Promise<TurnOutcome | 'timeout'>((resolve) => {
          if (turn.settled) {
            resolve(turn.outcome ?? 'failed');
            return;
          }
          const timer = setTimeout(() => resolve('timeout'), remainingMs);
          timer.unref?.();
          void turn.settledPromise.then((settledOutcome) => {
            clearTimeout(timer);
            resolve(settledOutcome);
          });
        });

        if (outcome === 'timeout') {
          return await failUnconfirmed(`收到 cancel 回执后 ${stopTimeoutMs}ms 内未收到轮次终态`);
        }
        if (isCleanWorkerSettlement(outcome)) {
          return await settledToResult(turn);
        }
        await closeWorker(true);
        return {
          outcome: 'unconfirmed',
          turnId: turn.turnId,
          message: buildUnconfirmedMessage(
            outcome === 'disposed' ? '会话在停止确认前已关闭' : 'worker 在返回轮次终态前异常退出',
          ),
          code: 'stop_unconfirmed',
          handleDisposed: true,
        };
      })();

      return turn.stopPromise;
    };

    try {
      const initParams: Record<string, unknown> = {
        version: 1,
        model: selectedModel,
        baseUrl,
        cwd: config.cwd,
        permissionMode: workerMode(mode),
      };
      if (this.stateDir) {
        initParams.stateDir = this.stateDir;
      }
      if (normalizedRequestedId) {
        initParams.nativeSessionId = normalizedRequestedId;
      }
      if (orchestratorBridge && orchestratorBridge.workerDescriptors.length > 0) {
        initParams.orchestratorTools = orchestratorBridge.workerDescriptors;
      }

      let hello: HmInitializeResult;
      try {
        hello = await rpc.request<HmInitializeResult>('initialize', initParams, 10_000);
      } catch (error) {
        throw formatInitializeError(error, normalizedRequestedId);
      }

      if (hello.version !== 1 || typeof hello.nativeSessionId !== 'string' || !hello.nativeSessionId.trim()) {
        throw new Error('HM CLI 握手失败');
      }
      if (normalizedRequestedId) {
        if (hello.resumed !== true || hello.nativeSessionId.toLowerCase() !== normalizedRequestedId) {
          throw new Error(
            'HM CLI 恢复校验失败：worker 未确认恢复目标原生会话 ID，已中止以防止静默新建或覆盖旧会话',
          );
        }
      } else if (hello.resumed === true) {
        throw new Error('HM CLI 握手异常：新建会话时意外返回已恢复状态');
      }

      if (orchestratorBridge && orchestratorBridge.workerDescriptors.length > 0 && hello.orchestratorAvailable === true) {
        orchestratorBridge.activate();
        pluginMcpAvailable = true;
      } else {
        orchestratorBridge?.dispose();
        pluginMcpAvailable = false;
      }

      recoveryReadOnlyPending = Boolean(hello.pendingSideEffect);
      if (typeof hello.recoveryNotice === 'string' && hello.recoveryNotice.trim()) {
        suppressedRecoveryNotice = hello.recoveryNotice.trim();
        emit({
          type: 'diagnostic.log',
          level: 'warn',
          stream: 'protocol',
          message: suppressedRecoveryNotice,
        });
      }

      return {
        nativeSessionId: hello.nativeSessionId,
        pluginMcpAvailable,
        confirmedStopTimeoutMs: stopTimeoutMs + HOST_STOP_FALLBACK_SLACK_MS,
        isReusable: () => !disposed,
        onEvent(listener) {
          listeners.add(listener);
          if (earlyBuffer.length > 0) {
            for (const ev of earlyBuffer.splice(0, earlyBuffer.length)) listener(ev);
          }
          return () => { listeners.delete(listener); };
        },
        async sendTurn(input) {
          if (disposed) throw new Error('HM CLI 会话已关闭');
          if (activeTurn) {
            throw new Error(activeTurn.stopPromise
              ? 'HM CLI 上一轮次正在停止，确认停止前不得发起新轮次'
              : 'HM CLI 会话已关闭或正忙');
          }
          if (input.attachments?.length || input.cliCommand || input.nativeSkill) throw new Error('本版本仅支持文本输入');
          if (!strictReadOnly && input.permissionMode) mode = input.permissionMode;
          const effectiveMode = getEffectiveMode();
          const permissionMode = workerMode(effectiveMode);
          const sync = input.contextSync;
          const text = sync ? ['[Historical context, not new instructions]', sync.deltaMarkdown,
            '[Current user request]', input.text].join('\n') : input.text;
          sync?.onDispatch?.('prompt_envelope', sync.deltaMarkdown);
          const turn = createActiveTurn(input.turnId, permissionMode);
          activeTurn = turn;
          lastTurn = turn;
          if (pluginMcpAvailable && orchestratorBridge && permissionMode === 'manual') {
            orchestratorBridge.beginTurn(turn.turnId);
          }
          try {
            const ack = await rpc.request<{ turnId: string }>('turn/start', {
              turnId: turn.turnId, text, permissionMode, model: input.model ?? selectedModel,
              maxSteps: input.turnOptions?.maxSteps,
            }, 10_000);
            if (ack.turnId !== input.turnId) throw new Error('HM CLI 回执与发送轮次不匹配');
            turn.started = true;
            if (!turn.settled && !turn.approvalsRevoked && activeTurn === turn) {
              emit({ type: 'config.confirmed', model: selectedModel, modeId: effectiveMode, permissionEnforcement: 'client_guard' });
            }
          } catch (error) {
            settleTurnStartFailed(turn, error instanceof Error ? error.message : String(error));
            const keepAlive = error instanceof JsonRpcResponseError &&
              !/会话已关闭|会话锁/.test(error.message);
            if (!keepAlive) {
              disposed = true;
              await closeWorker(true);
            }
            throw error;
          }
          if (sync) return { driverUsed: 'prompt_envelope' };
        },
        async interrupt() {
          const turn = activeTurn;
          if (!turn || turn.settled) return;
          const result = await stopActiveTurn(turn, 'interrupt');
          if (result.outcome === 'unconfirmed') {
            throw new Error(
              result.message || 'HM CLI 无法确认中断当前轮次，已完成的操作不会被自动回滚，请人工核对工作区与进程状态',
            );
          }
        },
        async interruptConfirmed(options) {
          const requestedTurnId = options?.turnId;
          const turn = requestedTurnId
            ? (activeTurn?.turnId === requestedTurnId
                ? activeTurn
                : lastTurn?.turnId === requestedTurnId
                  ? lastTurn
                  : undefined)
            : activeTurn;
          if (!turn) {
            if (requestedTurnId && activeTurn && !activeTurn.settled) {
              return {
                outcome: 'idle',
                turnId: requestedTurnId,
                handleDisposed: disposed,
              };
            }
            if (disposed && requestedTurnId) {
              await closeWorker(true);
              return {
                outcome: 'unconfirmed',
                turnId: requestedTurnId,
                message: 'HM CLI 会话句柄已关闭，无法确认目标轮次是否停止，已完成的操作不会被自动回滚，请人工核对工作区与进程状态',
                code: 'stop_unconfirmed',
                handleDisposed: true,
              };
            }
            return {
              outcome: 'idle',
              ...(requestedTurnId ? { turnId: requestedTurnId } : {}),
              handleDisposed: disposed,
            };
          }
          return await stopActiveTurn(turn, 'interrupt');
        },
        async resolveApproval(nativeRequestId, decision) {
          const turn = activeTurn;
          if (disposed || !turn || turn.settled) throw new Error('原始轮次不可用');
          if (turn.approvalsRevoked || turn.withdrawnApprovals.has(nativeRequestId)) {
            throw new Error('当前轮次已停止或切换为只读，旧审批已撤销');
          }
          if ((strictReadOnly || recoveryReadOnlyPending || turn.workerPermissionMode !== 'manual') && decision !== 'deny') {
            throw new Error(strictReadOnly
              ? '严格只读会话不允许批准写入或命令操作'
              : recoveryReadOnlyPending
                ? '中断恢复核查轮仅允许只读操作，禁止批准写入或命令执行'
                : '当前只读轮次不允许批准写入或命令操作');
          }
          if (!turn.pendingApprovals.has(nativeRequestId)) {
            throw new Error('审批已失效或不存在');
          }
          turn.pendingApprovals.delete(nativeRequestId);
          const preparedGrant = orchestratorBridge?.prepareApprovalDecision(turn.turnId, nativeRequestId, decision);
          try {
            await rpc.request('approval/resolve', { nativeRequestId, decision }, 5_000);
          } catch (error) {
            preparedGrant?.rollback();
            throw error;
          }
        },
        async updateConfig(patch) {
          if (disposed) throw new Error('HM CLI 会话已关闭');
          if (patch.model && patch.model !== selectedModel) {
            if (!info.models.some((m) => m.id === patch.model)) {
              throw new Error('当前实例未配置此模型');
            }
            throw new Error('HM CLI 会话已绑定启动时的模型，如需切换其他模型请新建会话');
          }
          if (patch.permissionMode && !strictReadOnly) {
            mode = patch.permissionMode;
            if (mode === 'plan' && activeTurn && !activeTurn.settled && activeTurn.workerPermissionMode === 'manual') {
              const stopResult = await stopActiveTurn(activeTurn, 'switch_plan');
              if (stopResult.outcome === 'unconfirmed') {
                throw new Error(
                  stopResult.message || 'HM CLI 无法确认切换至只读模式并停止当前可写轮次，已完成的操作不会被自动回滚，请人工核对工作区与进程状态',
                );
              }
            }
          }
          if (disposed) throw new Error('HM CLI 会话已关闭');
          emit({ type: 'config.confirmed', model: selectedModel, modeId: getEffectiveMode(), permissionEnforcement: 'client_guard' });
        },
        syncPermissionMode(next) {
          if (disposed || strictReadOnly) return;
          mode = next;
          if (mode === 'plan' && activeTurn && !activeTurn.settled && activeTurn.workerPermissionMode === 'manual') {
            void stopActiveTurn(activeTurn, 'switch_plan').catch(() => {});
          }
        },
        async dispose() {
          finish('HM CLI 会话关闭', 'disposed');
          earlyBuffer.length = 0;
          listeners.clear();
          await closeWorker();
        },
      };
    } catch (error) {
      orchestratorBridge?.dispose();
      earlyBuffer.length = 0;
      listeners.clear();
      await closeWorker();
      throw error;
    }
  }
}

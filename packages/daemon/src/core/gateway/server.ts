import crypto from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import type { AddressInfo } from 'node:net';
import { estimateOfficialCostUsd, formatCanonicalModelName } from '../model-pricing.js';
import {
  GatewayStore,
  providerEffectiveModels,
  providerSupportedProtocols,
} from './store.js';
import {
  buildUpstreamRequest,
  extractUsageFromObject,
  formatClientResponseAsSse,
  formatClientResponseJson,
  parseIncomingRequest,
  parseUpstreamResponse,
  SseUsageSniffer,
  type ExtractedUsage,
} from './translator.js';
import type {
  GatewayCallRecord,
  GatewayModelEntry,
  GatewayProtocol,
  GatewayRuntimeStats,
  ProviderApiKey,
  ProviderConfig,
  ProviderTestResult,
} from './types.js';

const MAX_REQUEST_BODY_BYTES = 24 * 1024 * 1024;
const MAX_MODELS_RESPONSE_BYTES = 4 * 1024 * 1024;
const DEFAULT_COOLDOWN_MS = 30_000;
const MAX_COOLDOWN_MS = 300_000;

interface CandidateRoute {
  provider: ProviderConfig;
  key: ProviderApiKey | null;
  model: string;
  upstreamProtocol: GatewayProtocol;
}

interface CooldownEntry {
  providerId: string;
  keyId: string;
  untilMs: number;
  reason: string;
}

function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 429 || status === 500 || status === 502 || status === 503 || status === 504 || status === 529;
}

function isBothAuthRefusal(status: number, bodyText: string): boolean {
  if (status !== 401 && status !== 400) return false;
  const lower = bodyText.toLowerCase();
  return (
    (lower.includes('x-api-key') && lower.includes('authorization')) ||
    lower.includes('both auth') ||
    lower.includes('不可以同时存在')
  );
}

function parseRetryAfterMs(headerVal?: string | string[]): number | null {
  const raw = Array.isArray(headerVal) ? headerVal[0] : headerVal;
  if (!raw) return null;
  const sec = Number(raw);
  if (Number.isFinite(sec) && sec > 0) return Math.min(MAX_COOLDOWN_MS, Math.ceil(sec * 1000));
  const dt = Date.parse(raw);
  if (Number.isFinite(dt) && dt > Date.now()) return Math.min(MAX_COOLDOWN_MS, dt - Date.now());
  return null;
}

function isAnthropicOfficialHost(baseUrl: string): boolean {
  try {
    return new URL(baseUrl).hostname.toLowerCase() === 'api.anthropic.com';
  } catch {
    return false;
  }
}

function chooseUpstreamProtocol(
  provider: ProviderConfig,
  inbound: GatewayProtocol,
): GatewayProtocol | null {
  // Prefer direct passthrough (zero translation loss) whenever the provider supports the inbound protocol.
  if (inbound === 'chat' && provider.chat) return 'chat';
  if (inbound === 'responses' && provider.responses) return 'responses';
  if (inbound === 'anthropic' && provider.anthropic) return 'anthropic';
  if (inbound === 'gemini' && provider.gemini) return 'gemini';

  // Otherwise pick the best available protocol to translate into.
  if (provider.chat) return 'chat';
  if (provider.anthropic) return 'anthropic';
  if (provider.responses) return 'responses';
  if (provider.gemini) return 'gemini';
  return null;
}

function buildUpstreamEndpoint(
  provider: ProviderConfig,
  protocol: GatewayProtocol,
  model: string,
  stream: boolean,
): string {
  if (protocol === 'chat') {
    return `${provider.chat!.replace(/\/+$/, '')}/chat/completions`;
  }
  if (protocol === 'responses') {
    return `${provider.responses!.replace(/\/+$/, '')}/responses`;
  }
  if (protocol === 'anthropic') {
    const base = provider.anthropic!.replace(/\/+$/, '');
    return base.endsWith('/v1') ? `${base}/messages` : `${base}/v1/messages`;
  }
  // Gemini
  const base = provider.gemini!.replace(/\/+$/, '');
  const encodedModel = model
    .split('/')
    .map((seg) => encodeURIComponent(seg))
    .join('/');
  return stream
    ? `${base}/models/${encodedModel}:streamGenerateContent?alt=sse`
    : `${base}/models/${encodedModel}:generateContent`;
}

function buildUpstreamHeaders(
  provider: ProviderConfig,
  protocol: GatewayProtocol,
  key: ProviderApiKey | null,
  authOverride?: 'bearer' | 'x-api-key',
): Record<string, string> {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    'user-agent': 'HarnessMate-Gateway/1.0',
  };

  if (provider.customHeaders) {
    for (const [k, v] of Object.entries(provider.customHeaders)) {
      if (k && v) headers[k.toLowerCase()] = v;
    }
  }

  const secret = key?.key?.trim() ?? '';
  if (protocol === 'anthropic') {
    headers['anthropic-version'] = headers['anthropic-version'] || '2023-06-01';
    if (secret) {
      const mode = authOverride ?? provider.authHeader ?? 'auto';
      if (mode === 'x-api-key' || isAnthropicOfficialHost(provider.anthropic || '')) {
        headers['x-api-key'] = secret;
      } else if (mode === 'bearer') {
        headers['authorization'] = `Bearer ${secret}`;
      } else {
        headers['x-api-key'] = secret;
        headers['authorization'] = `Bearer ${secret}`;
      }
    }
  } else if (protocol === 'gemini') {
    if (secret) headers['x-goog-api-key'] = secret;
  } else {
    if (secret) headers['authorization'] = `Bearer ${secret}`;
  }

  return headers;
}

function extractCallerToken(req: http.IncomingMessage): string {
  const auth = req.headers.authorization;
  if (typeof auth === 'string' && auth.toLowerCase().startsWith('bearer ')) {
    return auth.slice(7).trim();
  }
  const xApiKey = req.headers['x-api-key'];
  if (typeof xApiKey === 'string' && xApiKey.trim()) return xApiKey.trim();
  const xGoog = req.headers['x-goog-api-key'];
  if (typeof xGoog === 'string' && xGoog.trim()) return xGoog.trim();
  try {
    const u = new URL(req.url || '/', 'http://127.0.0.1');
    const qk = u.searchParams.get('key');
    if (qk) return qk.trim();
  } catch {
    // ignore
  }
  return '';
}

function detectAgentName(req: http.IncomingMessage, token: string): string {
  for (const prefix of ['hm-gateway-', 'magpie-']) {
    if (token.startsWith(prefix) && token.length > prefix.length) {
      return token.slice(prefix.length).trim().toLowerCase();
    }
  }
  const ua = String(req.headers['user-agent'] ?? '').toLowerCase();
  if (ua.includes('claude')) return 'claude';
  if (ua.includes('codex')) return 'codex';
  if (ua.includes('deepseek')) return 'deepseekharness';
  if (ua.includes('opencode')) return 'opencode';
  if (ua.includes('harnessmate') || ua.includes('hm-cli')) return 'hm';
  if (req.headers['x-deepseek-harness-session-id']) return 'deepseekharness';
  if (req.headers['x-claude-code-session-id']) return 'claude';
  if (req.headers['x-codex-window-id']) return 'codex';
  return 'gateway';
}

function detectSessionId(req: http.IncomingMessage): string {
  const headerKeys = [
    'x-harnessmate-session',
    'x-magpie-session',
    'x-claude-code-session-id',
    'x-deepseek-harness-session-id',
    'x-codex-window-id',
    'x-conversation-id',
    'x-session-id',
    'x-session-affinity',
  ];
  for (const key of headerKeys) {
    const v = req.headers[key];
    if (typeof v === 'string' && v.trim()) return v.trim();
  }
  return '';
}

function readRequestBody(req: http.IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > MAX_REQUEST_BODY_BYTES) {
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function httpRequestSimple(
  urlStr: string,
  opts: {
    method: 'GET' | 'POST';
    headers: Record<string, string>;
    body?: Buffer;
    timeoutMs: number;
    maxBytes?: number;
  },
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }> {
  return new Promise((resolve, reject) => {
    let target: URL;
    try {
      target = new URL(urlStr);
    } catch (err) {
      reject(err);
      return;
    }
    const transport = target.protocol === 'https:' ? https : http;
    const req = transport.request(
      target,
      {
        method: opts.method,
        headers: opts.headers,
        timeout: opts.timeoutMs,
      },
      (res) => {
        const chunks: Buffer[] = [];
        let total = 0;
        const cap = opts.maxBytes ?? MAX_REQUEST_BODY_BYTES;
        res.on('data', (chunk: Buffer) => {
          total += chunk.length;
          if (total > cap) {
            req.destroy(new Error('Upstream response exceeded size limit'));
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks),
          });
        });
        res.on('error', reject);
      },
    );
    req.on('timeout', () => req.destroy(new Error('Upstream request timed out')));
    req.on('error', reject);
    if (opts.body) req.write(opts.body);
    req.end();
  });
}

function sendJson(res: http.ServerResponse, status: number, payload: unknown): void {
  if (res.headersSent) return;
  const text = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text),
  });
  res.end(text);
}

function sendProtocolError(
  res: http.ServerResponse,
  protocol: GatewayProtocol,
  status: number,
  message: string,
  type = 'gateway_error',
): void {
  if (protocol === 'anthropic') {
    sendJson(res, status, {
      type: 'error',
      error: { type, message },
    });
    return;
  }
  sendJson(res, status, {
    error: { message, type, code: String(status) },
  });
}

const GLOBAL_GATEWAY_KEY = Symbol.for('harnessmate.gateway.activeServer');

export class LocalGatewayServer {
  private server: http.Server | null = null;
  private pendingServer: http.Server | null = null;
  private stopped = false;
  private boundHost = '127.0.0.1';
  private boundPort = 0;
  private startedAt: number | null = null;
  private lastError: string | null = null;
  private totalRequests = 0;
  private failedRequests = 0;
  private activeRequests = 0;
  private readonly cooldowns = new Map<string, CooldownEntry>();
  private readonly rotateCounters = new Map<string, number>();
  private readonly sessionAffinity = new Map<string, { target: string; updatedAt: number }>();

  constructor(private readonly store: GatewayStore) {}

  isRunning(): boolean {
    return Boolean(this.server && this.server.listening);
  }

  getBoundBaseUrl(): string {
    const cfg = this.store.getServerConfig();
    const host = this.isRunning() ? this.boundHost : cfg.host;
    const port = this.isRunning() ? this.boundPort : cfg.port;
    const displayHost = host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host;
    return `http://${displayHost}:${port}`;
  }

  getStats(): GatewayRuntimeStats {
    const cfg = this.store.getServerConfig();
    const baseUrl = this.getBoundBaseUrl();
    const now = Date.now();
    for (const [k, v] of this.cooldowns) {
      if (v.untilMs <= now) this.cooldowns.delete(k);
    }
    const providers = this.store.listProviders().filter((p) => p.enabled);
    const groups = this.store.listGroups().filter((g) => g.enabled);
    const models = this.listExposedModels();
    return {
      running: this.isRunning(),
      host: this.isRunning() ? this.boundHost : cfg.host,
      port: this.isRunning() ? this.boundPort : cfg.port,
      baseUrl,
      openaiBaseUrl: `${baseUrl}/v1`,
      anthropicBaseUrl: baseUrl,
      geminiBaseUrl: `${baseUrl}/v1beta`,
      lastError: this.lastError,
      startedAt: this.startedAt,
      totalRequests: this.totalRequests,
      failedRequests: this.failedRequests,
      activeRequests: this.activeRequests,
      enabledProviders: providers.length,
      exposedModels: models.length,
      enabledGroups: groups.length,
      cooldowns: [...this.cooldowns.values()],
    };
  }

  listExposedModels(): GatewayModelEntry[] {
    const out: GatewayModelEntry[] = [];
    const seen = new Set<string>();
    const nowSec = Math.floor(Date.now() / 1000);

    for (const group of this.store.listGroups()) {
      if (!group.enabled || group.targets.length === 0) continue;
      const id = `group/${group.id}`;
      if (seen.has(id)) continue;
      seen.add(id);
      out.push({
        id,
        object: 'model',
        created: Math.floor(group.createdAt / 1000) || nowSec,
        owned_by: `group:${group.name}`,
        provider_id: 'group',
        model_id: group.id,
        is_group: true,
        protocols: ['chat', 'responses', 'anthropic', 'gemini'],
      });
    }

    for (const p of this.store.listProviders()) {
      if (!p.enabled) continue;
      const protocols = providerSupportedProtocols(p);
      if (protocols.length === 0) continue;
      const models = providerEffectiveModels(p);
      for (const m of models) {
        const id = `${p.id}/${m}`;
        if (seen.has(id)) continue;
        seen.add(id);
        out.push({
          id,
          object: 'model',
          created: Math.floor(p.createdAt / 1000) || nowSec,
          owned_by: p.name,
          provider_id: p.id,
          model_id: m,
          is_group: false,
          protocols,
        });
      }
    }

    return out;
  }

  async start(): Promise<GatewayRuntimeStats> {
    if (this.isRunning()) return this.getStats();
    this.stopped = false;

    // Close any prior in-process instance from a previous hot-reload so the configured port is freed cleanly
    const g = globalThis as Record<symbol, unknown>;
    const prev = g[GLOBAL_GATEWAY_KEY] as { stop?: () => Promise<void> } | undefined;
    if (prev && prev !== this && typeof prev.stop === 'function') {
      await prev.stop().catch(() => undefined);
    }

    const cfg = this.store.getServerConfig();
    const tryListen = (port: number): Promise<http.Server> =>
      new Promise((resolve, reject) => {
        const server = http.createServer((req, res) => {
          void this.handleRequest(req, res).catch((err) => {
            if (!res.headersSent) {
              sendJson(res, 500, {
                error: { message: err instanceof Error ? err.message : String(err), type: 'internal_error' },
              });
            } else {
              res.end();
            }
          });
        });
        this.pendingServer = server;
        const onError = (err: NodeJS.ErrnoException) => {
          if (this.pendingServer === server) this.pendingServer = null;
          reject(err);
        };
        server.once('error', onError);
        server.listen(port, cfg.host, () => {
          server.off('error', onError);
          if (this.pendingServer === server) this.pendingServer = null;
          if (this.stopped) {
            server.close(() => reject(new Error('Gateway stopped before listen completed')));
            return;
          }
          resolve(server);
        });
      });

    // If configured port is occupied (e.g. by another service or orphaned pre-fix socket), fall back to next free port
    const maxAttempts = cfg.port === 0 ? 1 : 10;
    let lastErr: Error | null = null;
    for (let i = 0; i < maxAttempts; i++) {
      const candidatePort = cfg.port === 0 ? 0 : cfg.port + i;
      if (candidatePort > 65535) break;
      try {
        const server = await tryListen(candidatePort);
        const addr = server.address() as AddressInfo | null;
        this.server = server;
        this.boundHost = addr?.address || cfg.host;
        this.boundPort = addr?.port ?? candidatePort;
        this.startedAt = Date.now();
        this.lastError = null;
        g[GLOBAL_GATEWAY_KEY] = this;
        return this.getStats();
      } catch (err) {
        const e = err as NodeJS.ErrnoException;
        lastErr = e;
        if (e.code !== 'EADDRINUSE' || cfg.port === 0) break;
      }
    }

    this.lastError = lastErr?.message ?? 'Failed to start gateway server';
    throw lastErr ?? new Error(this.lastError);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    const g = globalThis as Record<symbol, unknown>;
    if (g[GLOBAL_GATEWAY_KEY] === this) {
      delete g[GLOBAL_GATEWAY_KEY];
    }
    const pending = this.pendingServer;
    this.pendingServer = null;
    if (pending) {
      try {
        pending.close();
      } catch {
        // ignore
      }
    }
    const srv = this.server;
    this.server = null;
    this.startedAt = null;
    if (!srv) return;
    await new Promise<void>((resolve) => {
      srv.close(() => resolve());
      // Node 18.2+ fast close idle keep-alive sockets
      if (typeof (srv as { closeIdleConnections?: () => void }).closeIdleConnections === 'function') {
        (srv as { closeIdleConnections: () => void }).closeIdleConnections();
      }
    });
  }

  async restart(): Promise<GatewayRuntimeStats> {
    await this.stop();
    if (!this.store.getServerConfig().enabled) {
      return this.getStats();
    }
    return this.start();
  }

  private isCoolingDown(providerId: string, keyId: string): boolean {
    const entry = this.cooldowns.get(`${providerId}:${keyId}`);
    if (!entry) return false;
    if (entry.untilMs <= Date.now()) {
      this.cooldowns.delete(`${providerId}:${keyId}`);
      return false;
    }
    return true;
  }

  private markCooldown(providerId: string, keyId: string, durationMs: number, reason: string): void {
    this.cooldowns.set(`${providerId}:${keyId}`, {
      providerId,
      keyId,
      untilMs: Date.now() + Math.max(5_000, Math.min(MAX_COOLDOWN_MS, durationMs)),
      reason,
    });
  }

  private expandTargetToCandidates(
    ref: string,
    inbound: GatewayProtocol,
    visited: Set<string>,
  ): CandidateRoute[] {
    const trimmed = ref.trim();
    if (!trimmed || visited.has(trimmed)) return [];
    visited.add(trimmed);

    const slash = trimmed.indexOf('/');
    let provider: ProviderConfig | undefined;
    let modelId = trimmed;

    if (slash > 0) {
      const prefix = trimmed.slice(0, slash);
      const rest = trimmed.slice(slash + 1);
      if (prefix === 'group') {
        const group = this.store.getGroup(rest);
        if (!group || !group.enabled) return [];
        const out: CandidateRoute[] = [];
        for (const t of group.targets) {
          out.push(...this.expandTargetToCandidates(t, inbound, visited));
        }
        return out;
      }
      provider = this.store.getProvider(prefix);
      modelId = rest;
    }

    // If no explicit provider prefix matched, try finding an enabled provider that serves this bare model ID.
    if (!provider) {
      for (const p of this.store.listProviders()) {
        if (!p.enabled) continue;
        const models = providerEffectiveModels(p);
        if (models.includes(trimmed)) {
          provider = p;
          modelId = trimmed;
          break;
        }
      }
    }

    // Last resort: if only one enabled provider exists and no explicit prefix was given, try it.
    if (!provider && slash === -1) {
      const enabled = this.store.listProviders().filter((p) => p.enabled && providerSupportedProtocols(p).length > 0);
      if (enabled.length === 1) {
        provider = enabled[0];
        modelId = trimmed;
      }
    }

    if (!provider || !provider.enabled) return [];
    const upstreamProtocol = chooseUpstreamProtocol(provider, inbound);
    if (!upstreamProtocol) return [];

    const enabledKeys = provider.keys.filter((k) => k.enabled && k.key.trim().length > 0);
    const candidates: CandidateRoute[] = [];
    if (enabledKeys.length > 0) {
      for (const key of enabledKeys) {
        candidates.push({ provider, key, model: modelId, upstreamProtocol });
      }
    } else {
      // Keyless provider (e.g. Ollama, LM Studio, OpenCode Zen free tier)
      candidates.push({ provider, key: null, model: modelId, upstreamProtocol });
    }

    // Append provider-level fallbacks
    for (const fb of provider.fallback ?? []) {
      candidates.push(...this.expandTargetToCandidates(fb, inbound, visited));
    }

    return candidates;
  }

  resolveCandidates(
    requestedModel: string,
    inbound: GatewayProtocol,
    sessionId: string,
  ): CandidateRoute[] {
    const trimmed = requestedModel.trim();
    if (!trimmed) return [];

    if (trimmed.startsWith('group/')) {
      const groupId = trimmed.slice('group/'.length);
      const group = this.store.getGroup(groupId);
      if (!group || !group.enabled || group.targets.length === 0) return [];

      let orderedTargets = [...group.targets];
      if (group.strategy === 'cheapest') {
        orderedTargets.sort((a, b) => {
          const priceA = this.estimateTargetUnitPrice(a);
          const priceB = this.estimateTargetUnitPrice(b);
          return priceA - priceB;
        });
      } else if (group.strategy === 'rotate' && orderedTargets.length > 1) {
        const count = this.rotateCounters.get(group.id) ?? 0;
        this.rotateCounters.set(group.id, (count + 1) % orderedTargets.length);
        const offset = count % orderedTargets.length;
        orderedTargets = [...orderedTargets.slice(offset), ...orderedTargets.slice(0, offset)];
      }

      // Sticky session affinity keeps a multi-turn conversation on the same healthy member for prompt cache hits
      if (group.stickySession && sessionId) {
        const affinityKey = `${group.id}:${sessionId}`;
        const sticky = this.sessionAffinity.get(affinityKey);
        if (sticky && Date.now() - sticky.updatedAt < 30 * 60_000) {
          const idx = orderedTargets.indexOf(sticky.target);
          if (idx > 0) {
            orderedTargets = [sticky.target, ...orderedTargets.slice(0, idx), ...orderedTargets.slice(idx + 1)];
          }
        }
      }

      const visited = new Set<string>([trimmed]);
      const all: CandidateRoute[] = [];
      for (const target of orderedTargets) {
        all.push(...this.expandTargetToCandidates(target, inbound, visited));
      }
      return this.sinkCoolingDownCandidates(all);
    }

    return this.sinkCoolingDownCandidates(this.expandTargetToCandidates(trimmed, inbound, new Set()));
  }

  private estimateTargetUnitPrice(ref: string): number {
    const slash = ref.indexOf('/');
    const provider = slash > 0 ? this.store.getProvider(ref.slice(0, slash)) : undefined;
    const model = slash > 0 ? ref.slice(slash + 1) : ref;
    const mult = provider?.priceRate ?? 1;
    const est = estimateOfficialCostUsd({
      model,
      inputTokens: 1_000_000,
      outputTokens: 200_000,
      cachedTokens: 0,
      inputIncludesCache: false,
    });
    return est != null ? est * mult : 9999;
  }

  private sinkCoolingDownCandidates(candidates: CandidateRoute[]): CandidateRoute[] {
    const ready: CandidateRoute[] = [];
    const cooling: CandidateRoute[] = [];
    for (const c of candidates) {
      const keyId = c.key?.id ?? 'nokey';
      if (this.isCoolingDown(c.provider.id, keyId)) cooling.push(c);
      else ready.push(c);
    }
    return [...ready, ...cooling];
  }

  private recordAffinity(requestedModel: string, sessionId: string, candidate: CandidateRoute): void {
    if (!requestedModel.startsWith('group/') || !sessionId) return;
    const groupId = requestedModel.slice('group/'.length);
    if (this.sessionAffinity.size > 2000) {
      const oldestKey = this.sessionAffinity.keys().next().value;
      if (oldestKey) this.sessionAffinity.delete(oldestKey);
    }
    this.sessionAffinity.set(`${groupId}:${sessionId}`, {
      target: `${candidate.provider.id}/${candidate.model}`,
      updatedAt: Date.now(),
    });
  }

  private async handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
    const pathname = url.pathname.replace(/\/+$/, '') || '/';
    const method = (req.method || 'GET').toUpperCase();

    // CORS preflight for local tooling
    if (method === 'OPTIONS') {
      res.writeHead(204, {
        'access-control-allow-origin': '*',
        'access-control-allow-methods': 'GET, POST, OPTIONS',
        'access-control-allow-headers': '*',
      });
      res.end();
      return;
    }

    if (method === 'GET' && (pathname === '/' || pathname === '/health' || pathname === '/v1')) {
      sendJson(res, 200, { ok: true, service: 'harnessmate-gateway', ...this.getStats() });
      return;
    }

    const token = extractCallerToken(req);
    const serverCfg = this.store.getServerConfig();
    if (serverCfg.requireKey && token !== serverCfg.apiKey && !token.startsWith(`${serverCfg.apiKey}-`)) {
      sendJson(res, 401, { error: { message: 'Invalid or missing gateway API key', type: 'authentication_error' } });
      return;
    }

    if (method === 'GET' && (pathname === '/v1/models' || pathname === '/models')) {
      const data = this.listExposedModels();
      sendJson(res, 200, { object: 'list', data });
      return;
    }

    if (method === 'POST' && (pathname === '/v1/messages/count_tokens' || pathname === '/messages/count_tokens')) {
      const rawBuf = await readRequestBody(req);
      const approxTokens = Math.max(1, Math.ceil(rawBuf.length / 4));
      sendJson(res, 200, { input_tokens: approxTokens });
      return;
    }

    if (method === 'POST' && (pathname === '/v1/chat/completions' || pathname === '/chat/completions')) {
      await this.handleModelInvocation(req, res, 'chat', token);
      return;
    }
    if (method === 'POST' && (pathname === '/v1/responses' || pathname === '/responses')) {
      await this.handleModelInvocation(req, res, 'responses', token);
      return;
    }
    if (method === 'POST' && (pathname === '/v1/messages' || pathname === '/messages')) {
      await this.handleModelInvocation(req, res, 'anthropic', token);
      return;
    }

    const geminiMatch = /^\/v1beta\/models\/(.+):(generateContent|streamGenerateContent)$/.exec(pathname);
    if (method === 'POST' && geminiMatch) {
      const modelFromPath = decodeURIComponent(geminiMatch[1]!);
      const isStream = geminiMatch[2] === 'streamGenerateContent';
      await this.handleModelInvocation(req, res, 'gemini', token, { modelFromPath, isStream });
      return;
    }

    sendJson(res, 404, { error: { message: `Unsupported gateway route: ${method} ${pathname}`, type: 'not_found' } });
  }

  private async handleModelInvocation(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    inboundProtocol: GatewayProtocol,
    token: string,
    geminiHint?: { modelFromPath: string; isStream: boolean },
  ): Promise<void> {
    const startedAt = Date.now();
    this.totalRequests++;
    this.activeRequests++;

    const agent = detectAgentName(req, token);
    const sessionId = detectSessionId(req);

    try {
      const rawBuf = await readRequestBody(req);
      let body: Record<string, unknown>;
      try {
        body = JSON.parse(rawBuf.toString('utf8')) as Record<string, unknown>;
      } catch {
        this.failedRequests++;
        sendProtocolError(res, inboundProtocol, 400, 'Invalid JSON request body', 'invalid_request_error');
        return;
      }

      const requestedModel = geminiHint?.modelFromPath || String(body.model ?? '').trim();
      const clientStream = geminiHint ? geminiHint.isStream : Boolean(body.stream);
      if (!requestedModel) {
        this.failedRequests++;
        sendProtocolError(res, inboundProtocol, 400, 'Missing required "model" field', 'invalid_request_error');
        return;
      }

      const candidates = this.resolveCandidates(requestedModel, inboundProtocol, sessionId);
      if (candidates.length === 0) {
        this.failedRequests++;
        sendProtocolError(
          res,
          inboundProtocol,
          404,
          `Gateway has no enabled provider or routing group serving model "${requestedModel}".`,
          'model_not_found',
        );
        return;
      }

      let lastStatus = 502;
      let lastErrorText = 'All upstream candidates failed';
      let lastCandidate = candidates[0]!;
      let attempts = 0;

      for (const candidate of candidates) {
        attempts++;
        lastCandidate = candidate;
        const keyId = candidate.key?.id ?? 'nokey';
        const timeoutMs = candidate.provider.timeoutMs ?? this.store.getServerConfig().requestTimeoutMs;
        const isPassthrough = candidate.upstreamProtocol === inboundProtocol;

        try {
          if (isPassthrough) {
            const result = await this.executePassthrough({
              candidate,
              inboundProtocol,
              rawBody: body,
              stream: clientStream,
              timeoutMs,
              res,
              startedAt,
            });

            if (result.succeeded) {
              this.recordAffinity(requestedModel, sessionId, candidate);
              this.logCall({
                startedAt,
                agent,
                sessionId,
                requestedModel,
                candidate,
                inboundProtocol,
                status: 'completed',
                statusCode: result.statusCode,
                failoverAttempts: attempts - 1,
                firstOutputMs: result.firstOutputMs,
                usage: result.usage,
              });
              return;
            }

            lastStatus = result.statusCode;
            lastErrorText = result.errorText;
            if (isRetryableStatus(result.statusCode)) {
              this.markCooldown(candidate.provider.id, keyId, result.retryAfterMs ?? DEFAULT_COOLDOWN_MS, `HTTP ${result.statusCode}`);
              continue;
            }
            // Non-retryable 4xx (e.g. 400 bad request): forward directly to client
            break;
          } else {
            const result = await this.executeTranslated({
              candidate,
              inboundProtocol,
              rawBody: body,
              requestedModel,
              clientStream,
              timeoutMs,
              res,
              startedAt,
            });

            if (result.succeeded) {
              this.recordAffinity(requestedModel, sessionId, candidate);
              this.logCall({
                startedAt,
                agent,
                sessionId,
                requestedModel,
                candidate,
                inboundProtocol,
                status: 'completed',
                statusCode: result.statusCode,
                failoverAttempts: attempts - 1,
                firstOutputMs: result.firstOutputMs,
                usage: result.usage,
              });
              return;
            }

            lastStatus = result.statusCode;
            lastErrorText = result.errorText;
            if (isRetryableStatus(result.statusCode)) {
              this.markCooldown(candidate.provider.id, keyId, result.retryAfterMs ?? DEFAULT_COOLDOWN_MS, `HTTP ${result.statusCode}`);
              continue;
            }
            break;
          }
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          lastStatus = 502;
          lastErrorText = message;
          this.markCooldown(candidate.provider.id, keyId, DEFAULT_COOLDOWN_MS, message);
          if (res.headersSent) {
            // Stream already started; cannot failover cleanly
            res.end();
            this.failedRequests++;
            this.logCall({
              startedAt,
              agent,
              sessionId,
              requestedModel,
              candidate,
              inboundProtocol,
              status: 'failed',
              statusCode: 502,
              failoverAttempts: attempts - 1,
              firstOutputMs: null,
              usage: { inputTokens: 0, outputTokens: 0, cachedTokens: 0, cacheWriteTokens: 0 },
              error: message,
            });
            return;
          }
        }
      }

      this.failedRequests++;
      this.logCall({
        startedAt,
        agent,
        sessionId,
        requestedModel,
        candidate: lastCandidate,
        inboundProtocol,
        status: 'failed',
        statusCode: lastStatus,
        failoverAttempts: Math.max(0, attempts - 1),
        firstOutputMs: null,
        usage: { inputTokens: 0, outputTokens: 0, cachedTokens: 0, cacheWriteTokens: 0 },
        error: lastErrorText.slice(0, 300),
      });
      sendProtocolError(res, inboundProtocol, lastStatus, lastErrorText);
    } finally {
      this.activeRequests = Math.max(0, this.activeRequests - 1);
    }
  }

  private async executePassthrough(params: {
    candidate: CandidateRoute;
    inboundProtocol: GatewayProtocol;
    rawBody: Record<string, unknown>;
    stream: boolean;
    timeoutMs: number;
    res: http.ServerResponse;
    startedAt: number;
  }): Promise<
    | { succeeded: true; statusCode: number; usage: ExtractedUsage; firstOutputMs: number | null }
    | { succeeded: false; statusCode: number; errorText: string; retryAfterMs?: number | null }
  > {
    const { candidate, inboundProtocol, rawBody, stream, timeoutMs, res, startedAt } = params;
    const outboundBody: Record<string, unknown> = { ...rawBody };
    if (inboundProtocol !== 'gemini') {
      outboundBody.model = candidate.model;
    }
    if (inboundProtocol === 'chat' && stream && !outboundBody.stream_options) {
      outboundBody.stream_options = { include_usage: true };
    }

    const endpoint = buildUpstreamEndpoint(candidate.provider, candidate.upstreamProtocol, candidate.model, stream);
    const payload = Buffer.from(JSON.stringify(outboundBody), 'utf8');

    const tryOnce = async (authOverride?: 'bearer' | 'x-api-key') => {
      const headers = buildUpstreamHeaders(candidate.provider, candidate.upstreamProtocol, candidate.key, authOverride);
      headers['content-length'] = String(payload.length);
      return this.streamUpstreamRequest(endpoint, headers, payload, timeoutMs, inboundProtocol, res, startedAt);
    };

    let result = await tryOnce();
    if (
      !result.succeeded &&
      candidate.upstreamProtocol === 'anthropic' &&
      !candidate.provider.authHeader &&
      isBothAuthRefusal(result.statusCode, result.errorText)
    ) {
      // Auto-retry with single auth header (just like Magpie's RetryOneAuth)
      result = await tryOnce('x-api-key');
      if (!result.succeeded && (result.statusCode === 401 || result.statusCode === 403)) {
        result = await tryOnce('bearer');
      }
    }
    return result;
  }

  private streamUpstreamRequest(
    endpoint: string,
    headers: Record<string, string>,
    payload: Buffer,
    timeoutMs: number,
    protocol: GatewayProtocol,
    clientRes: http.ServerResponse,
    startedAt: number,
  ): Promise<
    | { succeeded: true; statusCode: number; usage: ExtractedUsage; firstOutputMs: number | null }
    | { succeeded: false; statusCode: number; errorText: string; retryAfterMs?: number | null }
  > {
    return new Promise((resolve, reject) => {
      const target = new URL(endpoint);
      const transport = target.protocol === 'https:' ? https : http;
      const upstreamReq = transport.request(
        target,
        {
          method: 'POST',
          headers,
          timeout: timeoutMs,
        },
        (upstreamRes) => {
          const status = upstreamRes.statusCode ?? 502;
          const contentType = String(upstreamRes.headers['content-type'] ?? 'application/json');

          if (status < 200 || status >= 300) {
            const errChunks: Buffer[] = [];
            let errLen = 0;
            upstreamRes.on('data', (c: Buffer) => {
              if (errLen < 65_536) {
                errChunks.push(c);
                errLen += c.length;
              }
            });
            upstreamRes.on('end', () => {
              resolve({
                succeeded: false,
                statusCode: status,
                errorText: Buffer.concat(errChunks).toString('utf8') || `Upstream HTTP ${status}`,
                retryAfterMs: parseRetryAfterMs(upstreamRes.headers['retry-after']),
              });
            });
            upstreamRes.on('error', reject);
            return;
          }

          const isSse = contentType.toLowerCase().includes('text/event-stream');
          if (isSse) {
            clientRes.writeHead(status, {
              'content-type': 'text/event-stream; charset=utf-8',
              'cache-control': 'no-cache, no-transform',
              connection: 'keep-alive',
              'x-harnessmate-gateway': '1',
            });
            const sniffer = new SseUsageSniffer(protocol);
            upstreamRes.on('data', (chunk: Buffer) => {
              const now = Date.now();
              sniffer.feed(chunk.toString('utf8'), now);
              clientRes.write(chunk);
            });
            upstreamRes.on('end', () => {
              clientRes.end();
              resolve({
                succeeded: true,
                statusCode: status,
                usage: sniffer.usage,
                firstOutputMs: sniffer.firstTokenAt != null ? Math.max(0, sniffer.firstTokenAt - startedAt) : null,
              });
            });
            upstreamRes.on('error', reject);
          } else {
            const chunks: Buffer[] = [];
            upstreamRes.on('data', (c: Buffer) => chunks.push(c));
            upstreamRes.on('end', () => {
              const fullBuf = Buffer.concat(chunks);
              const usage: ExtractedUsage = {
                inputTokens: 0,
                outputTokens: 0,
                cachedTokens: 0,
                cacheWriteTokens: 0,
              };
              try {
                const parsed = JSON.parse(fullBuf.toString('utf8')) as Record<string, unknown>;
                extractUsageFromObject(protocol, parsed, usage);
              } catch {
                // non-JSON response
              }
              clientRes.writeHead(status, {
                'content-type': contentType,
                'content-length': fullBuf.length,
                'x-harnessmate-gateway': '1',
              });
              clientRes.end(fullBuf);
              resolve({
                succeeded: true,
                statusCode: status,
                usage,
                firstOutputMs: Date.now() - startedAt,
              });
            });
            upstreamRes.on('error', reject);
          }
        },
      );

      upstreamReq.on('timeout', () => upstreamReq.destroy(new Error('Upstream request timed out')));
      upstreamReq.on('error', reject);
      upstreamReq.write(payload);
      upstreamReq.end();
    });
  }

  private async executeTranslated(params: {
    candidate: CandidateRoute;
    inboundProtocol: GatewayProtocol;
    rawBody: Record<string, unknown>;
    requestedModel: string;
    clientStream: boolean;
    timeoutMs: number;
    res: http.ServerResponse;
    startedAt: number;
  }): Promise<
    | { succeeded: true; statusCode: number; usage: ExtractedUsage; firstOutputMs: number | null }
    | { succeeded: false; statusCode: number; errorText: string; retryAfterMs?: number | null }
  > {
    const { candidate, inboundProtocol, rawBody, requestedModel, clientStream, timeoutMs, res, startedAt } = params;
    const canonical = parseIncomingRequest(inboundProtocol, rawBody, {
      modelOverride: requestedModel,
      streamOverride: clientStream,
    });
    // Request non-streaming from upstream for lossless cross-protocol tool_call/thinking translation,
    // then emit either JSON or properly framed SSE events to the downstream harness.
    const upstreamReqObj = buildUpstreamRequest(
      candidate.upstreamProtocol,
      { ...canonical, stream: false },
      candidate.model,
    );
    const endpoint = buildUpstreamEndpoint(candidate.provider, candidate.upstreamProtocol, candidate.model, false);
    const payload = Buffer.from(JSON.stringify(upstreamReqObj), 'utf8');

    const sendOnce = async (authOverride?: 'bearer' | 'x-api-key') => {
      const headers = buildUpstreamHeaders(candidate.provider, candidate.upstreamProtocol, candidate.key, authOverride);
      headers['content-length'] = String(payload.length);
      return httpRequestSimple(endpoint, { method: 'POST', headers, body: payload, timeoutMs });
    };

    let up = await sendOnce();
    if (
      (up.status === 401 || up.status === 400) &&
      candidate.upstreamProtocol === 'anthropic' &&
      !candidate.provider.authHeader &&
      isBothAuthRefusal(up.status, up.body.toString('utf8'))
    ) {
      up = await sendOnce('x-api-key');
      if (up.status === 401 || up.status === 403) {
        up = await sendOnce('bearer');
      }
    }

    if (up.status < 200 || up.status >= 300) {
      return {
        succeeded: false,
        statusCode: up.status,
        errorText: up.body.toString('utf8') || `Upstream HTTP ${up.status}`,
        retryAfterMs: parseRetryAfterMs(up.headers['retry-after']),
      };
    }

    const parsedUp = JSON.parse(up.body.toString('utf8')) as Record<string, unknown>;
    const canonicalResp = parseUpstreamResponse(candidate.upstreamProtocol, parsedUp, candidate.model);
    const firstOutputMs = Date.now() - startedAt;

    if (clientStream) {
      const ssePayload = formatClientResponseAsSse(inboundProtocol, canonicalResp, requestedModel);
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        connection: 'keep-alive',
        'x-harnessmate-gateway': '1',
        'x-harnessmate-translated': `${inboundProtocol}->${candidate.upstreamProtocol}`,
      });
      res.end(ssePayload);
    } else {
      const jsonPayload = formatClientResponseJson(inboundProtocol, canonicalResp, requestedModel);
      const text = JSON.stringify(jsonPayload);
      res.writeHead(200, {
        'content-type': 'application/json; charset=utf-8',
        'content-length': Buffer.byteLength(text),
        'x-harnessmate-gateway': '1',
        'x-harnessmate-translated': `${inboundProtocol}->${candidate.upstreamProtocol}`,
      });
      res.end(text);
    }

    return {
      succeeded: true,
      statusCode: 200,
      usage: canonicalResp.usage,
      firstOutputMs,
    };
  }

  private logCall(params: {
    startedAt: number;
    agent: string;
    sessionId: string;
    requestedModel: string;
    candidate: CandidateRoute;
    inboundProtocol: GatewayProtocol;
    status: GatewayCallRecord['status'];
    statusCode: number;
    failoverAttempts: number;
    firstOutputMs: number | null;
    usage: ExtractedUsage;
    error?: string;
  }): void {
    const endedAt = Date.now();
    const effectiveModel = params.usage.actualModel || params.candidate.model;
    const rawCost = estimateOfficialCostUsd({
      model: effectiveModel,
      inputTokens: params.usage.inputTokens,
      outputTokens: params.usage.outputTokens,
      cachedTokens: params.usage.cachedTokens,
      cacheWriteTokens: params.usage.cacheWriteTokens,
      inputIncludesCache: false,
    });
    const mult = params.candidate.provider.priceRate ?? 1;
    const costUsd = rawCost !== undefined ? Number((rawCost * mult).toFixed(6)) : undefined;

    this.store.appendUsageCall({
      id: crypto.randomUUID(),
      startedAt: params.startedAt,
      endedAt,
      durationMs: Math.max(0, endedAt - params.startedAt),
      firstOutputMs: params.firstOutputMs,
      agent: params.agent,
      sessionId: params.sessionId,
      requestedModel: params.requestedModel,
      providerId: params.candidate.provider.id,
      providerName: params.candidate.provider.name,
      model: params.candidate.model,
      canonicalModel: formatCanonicalModelName(effectiveModel),
      inboundProtocol: params.inboundProtocol,
      upstreamProtocol: params.candidate.upstreamProtocol,
      status: params.status,
      statusCode: params.statusCode,
      failoverAttempts: params.failoverAttempts,
      inputTokens: params.usage.inputTokens,
      outputTokens: params.usage.outputTokens,
      cachedTokens: params.usage.cachedTokens,
      cacheWriteTokens: params.usage.cacheWriteTokens,
      ...(costUsd !== undefined ? { costUsd } : {}),
      ...(params.error ? { error: params.error } : {}),
    });
  }

  /**
   * Discovers available models from a provider's `/models` endpoint (OpenAI, Anthropic, or Gemini).
   */
  async fetchProviderModels(providerId: string): Promise<{ models: string[]; endpoint: string }> {
    const provider = this.store.getProvider(providerId);
    if (!provider) throw new Error(`供应商 ${providerId} 不存在`);
    const activeKey = provider.keys.find((k) => k.enabled && k.key.trim()) ?? null;

    const attempts: Array<{ protocol: GatewayProtocol; url: string }> = [];
    if (provider.chat) attempts.push({ protocol: 'chat', url: `${provider.chat.replace(/\/+$/, '')}/models` });
    if (provider.responses && provider.responses !== provider.chat) {
      attempts.push({ protocol: 'responses', url: `${provider.responses.replace(/\/+$/, '')}/models` });
    }
    if (provider.anthropic) {
      const base = provider.anthropic.replace(/\/+$/, '');
      attempts.push({
        protocol: 'anthropic',
        url: base.endsWith('/v1') ? `${base}/models` : `${base}/v1/models`,
      });
    }
    if (provider.gemini) {
      attempts.push({ protocol: 'gemini', url: `${provider.gemini.replace(/\/+$/, '')}/models?pageSize=100` });
    }

    if (attempts.length === 0) {
      throw new Error('该供应商未配置任何协议的 Base URL');
    }

    let lastError = '无法获取模型列表';
    for (const attempt of attempts) {
      try {
        const headers = buildUpstreamHeaders(provider, attempt.protocol, activeKey);
        delete headers['content-type'];
        const res = await httpRequestSimple(attempt.url, {
          method: 'GET',
          headers,
          timeoutMs: 12_000,
          maxBytes: MAX_MODELS_RESPONSE_BYTES,
        });
        if (res.status < 200 || res.status >= 300) {
          lastError = `HTTP ${res.status}: ${res.body.toString('utf8').slice(0, 160)}`;
          continue;
        }
        const parsed = JSON.parse(res.body.toString('utf8')) as
          | { data?: Array<{ id?: string; name?: string }>; models?: Array<{ id?: string; name?: string }> }
          | Array<{ id?: string; name?: string }>;
        const list = Array.isArray(parsed)
          ? parsed
          : Array.isArray(parsed?.data)
            ? parsed.data
            : Array.isArray(parsed?.models)
              ? parsed.models
              : [];
        const ids = list
          .map((item) => {
            const raw = typeof item?.id === 'string' ? item.id : typeof item?.name === 'string' ? item.name : '';
            return raw.replace(/^models\//, '').trim();
          })
          .filter(Boolean);
        if (ids.length > 0) {
          const unique = [...new Set(ids)];
          this.store.setProviderDiscoveredModels(providerId, unique);
          return { models: unique, endpoint: attempt.url };
        }
        lastError = '接口返回了空的模型列表';
      } catch (err) {
        lastError = err instanceof Error ? err.message : String(err);
      }
    }

    throw new Error(lastError);
  }

  /**
   * Tests provider connectivity via `/models` (or minimal probe) and reports latency.
   */
  async testProvider(providerId: string): Promise<ProviderTestResult> {
    const started = Date.now();
    try {
      const { models, endpoint } = await this.fetchProviderModels(providerId);
      return {
        ok: true,
        latencyMs: Date.now() - started,
        statusCode: 200,
        endpoint,
        discoveredCount: models.length,
        sampleModels: models.slice(0, 8),
      };
    } catch (err) {
      return {
        ok: false,
        latencyMs: Date.now() - started,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }
}

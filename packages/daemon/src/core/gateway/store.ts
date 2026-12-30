import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { LocalModelCallRecord } from '../local-usage-scanner.js';
import {
  findPreset,
  normalizeAnthropicBase,
  normalizeGeminiBase,
  normalizeOpenAIBase,
} from './presets.js';
import type {
  AuthHeaderMode,
  GatewayCallRecord,
  GatewayPersistedState,
  GatewayProtocol,
  GatewayServerConfig,
  ProviderApiKey,
  ProviderConfig,
  RoutingGroupConfig,
  RoutingStrategy,
  SanitizedProviderConfig,
  WiredHarnessStash,
} from './types.js';

export const DEFAULT_GATEWAY_PORT = 4795;
export const DEFAULT_GATEWAY_HOST = '127.0.0.1';
const MAX_USAGE_LINES_READ = 50_000;

export function sanitizeId(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return cleaned || `p-${crypto.randomBytes(3).toString('hex')}`;
}

export function maskApiKey(key: string): string {
  const trimmed = key.trim();
  if (!trimmed) return '';
  if (trimmed.length <= 8) return `${trimmed.slice(0, 2)}••••`;
  return `${trimmed.slice(0, 4)}••••${trimmed.slice(-4)}`;
}

export function providerSupportedProtocols(p: ProviderConfig): GatewayProtocol[] {
  const out: GatewayProtocol[] = [];
  if (p.chat) out.push('chat');
  if (p.responses) out.push('responses');
  if (p.anthropic) out.push('anthropic');
  if (p.gemini) out.push('gemini');
  return out;
}

export function providerEffectiveModels(p: ProviderConfig): string[] {
  if (p.models.length > 0) return [...p.models];
  if (p.discoveredModels && p.discoveredModels.length > 0) return [...p.discoveredModels];
  const preset = findPreset(p.preset);
  if (preset?.models && preset.models.length > 0) return [...preset.models];
  return [];
}

export function sanitizeProvider(p: ProviderConfig): SanitizedProviderConfig {
  return {
    id: p.id,
    name: p.name,
    ...(p.preset ? { preset: p.preset } : {}),
    enabled: p.enabled,
    keys: p.keys.map((k) => ({
      id: k.id,
      ...(k.label ? { label: k.label } : {}),
      keyPreview: maskApiKey(k.key),
      hasKey: k.key.trim().length > 0,
      enabled: k.enabled,
    })),
    ...(p.chat ? { chat: p.chat } : {}),
    ...(p.responses ? { responses: p.responses } : {}),
    ...(p.anthropic ? { anthropic: p.anthropic } : {}),
    ...(p.gemini ? { gemini: p.gemini } : {}),
    models: [...p.models],
    ...(p.discoveredModels ? { discoveredModels: [...p.discoveredModels] } : {}),
    ...(p.customHeaders ? { customHeaders: { ...p.customHeaders } } : {}),
    ...(p.authHeader ? { authHeader: p.authHeader } : {}),
    ...(p.fallback ? { fallback: [...p.fallback] } : {}),
    ...(p.priceRate != null ? { priceRate: p.priceRate } : {}),
    ...(p.timeoutMs != null ? { timeoutMs: p.timeoutMs } : {}),
    createdAt: p.createdAt,
    updatedAt: p.updatedAt,
    effectiveModels: providerEffectiveModels(p),
  };
}

export interface UpsertProviderInput {
  id?: string;
  name: string;
  preset?: string;
  enabled?: boolean;
  /** Convenience single-key field (used when keys[] not explicitly passed) */
  apiKey?: string;
  keys?: Array<{ id?: string; label?: string; key?: string; enabled?: boolean }>;
  chat?: string;
  responses?: string;
  anthropic?: string;
  gemini?: string;
  models?: string[];
  discoveredModels?: string[];
  customHeaders?: Record<string, string>;
  authHeader?: AuthHeaderMode;
  fallback?: string[];
  priceRate?: number;
  timeoutMs?: number;
}

export interface UpsertGroupInput {
  id?: string;
  name: string;
  enabled?: boolean;
  strategy?: RoutingStrategy;
  stickySession?: boolean;
  targets: string[];
}

export interface MagpieImportResult {
  importedProviders: number;
  updatedProviders: number;
  skippedProviders: number;
  importedGroups: number;
  sourcePath: string;
}

export class GatewayStore {
  readonly dirPath: string;
  readonly configPath: string;
  readonly usageLogPath: string;
  private state: GatewayPersistedState;
  private usageCache: { mtimeMs: number; size: number; records: GatewayCallRecord[] } | null = null;

  constructor(dataDir: string) {
    this.dirPath = path.join(dataDir, 'plugin-data', 'core.account-usage');
    this.configPath = path.join(this.dirPath, 'gateway.json');
    this.usageLogPath = path.join(this.dirPath, 'gateway-usage.jsonl');
    this.state = this.load();
  }

  private defaultState(): GatewayPersistedState {
    return {
      version: 1,
      server: {
        enabled: true,
        host: DEFAULT_GATEWAY_HOST,
        port: DEFAULT_GATEWAY_PORT,
        requireKey: false,
        apiKey: `hm-gw-${crypto.randomBytes(18).toString('hex')}`,
        requestTimeoutMs: 300_000,
      },
      providers: [],
      groups: [],
      wiredHarnesses: {},
    };
  }

  private load(): GatewayPersistedState {
    const def = this.defaultState();
    try {
      if (!fs.existsSync(this.configPath)) {
        this.persist(def);
        return def;
      }
      const raw = JSON.parse(fs.readFileSync(this.configPath, 'utf8')) as Partial<GatewayPersistedState>;
      const server: GatewayServerConfig = {
        enabled: typeof raw.server?.enabled === 'boolean' ? raw.server.enabled : def.server.enabled,
        host: typeof raw.server?.host === 'string' && raw.server.host.trim() ? raw.server.host.trim() : def.server.host,
        port:
          typeof raw.server?.port === 'number' && Number.isInteger(raw.server.port) && raw.server.port >= 0 && raw.server.port <= 65535
            ? raw.server.port
            : def.server.port,
        requireKey: typeof raw.server?.requireKey === 'boolean' ? raw.server.requireKey : def.server.requireKey,
        apiKey:
          typeof raw.server?.apiKey === 'string' && raw.server.apiKey.trim()
            ? raw.server.apiKey.trim()
            : def.server.apiKey,
        requestTimeoutMs:
          typeof raw.server?.requestTimeoutMs === 'number' && raw.server.requestTimeoutMs >= 5_000
            ? raw.server.requestTimeoutMs
            : def.server.requestTimeoutMs,
      };
      const providers = Array.isArray(raw.providers) ? raw.providers.filter(Boolean) : [];
      const groups = Array.isArray(raw.groups) ? raw.groups.filter(Boolean) : [];
      const wiredHarnesses =
        raw.wiredHarnesses && typeof raw.wiredHarnesses === 'object' ? raw.wiredHarnesses : {};
      return {
        version: 1,
        server,
        providers,
        groups,
        wiredHarnesses,
      };
    } catch {
      return def;
    }
  }

  private persist(next: GatewayPersistedState): void {
    fs.mkdirSync(this.dirPath, { recursive: true });
    const tmp = `${this.configPath}.${process.pid}.${crypto.randomUUID()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(next, null, 2), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, this.configPath);
  }

  getState(): Readonly<GatewayPersistedState> {
    return this.state;
  }

  getServerConfig(): GatewayServerConfig {
    return { ...this.state.server };
  }

  updateServerConfig(patch: Partial<GatewayServerConfig>): GatewayServerConfig {
    const cur = this.state.server;
    const host =
      typeof patch.host === 'string' && patch.host.trim() ? patch.host.trim() : cur.host;
    const port =
      patch.port !== undefined && Number.isInteger(patch.port) && patch.port >= 0 && patch.port <= 65535
        ? patch.port
        : cur.port;
    const next: GatewayServerConfig = {
      enabled: typeof patch.enabled === 'boolean' ? patch.enabled : cur.enabled,
      host,
      port,
      requireKey: typeof patch.requireKey === 'boolean' ? patch.requireKey : cur.requireKey,
      apiKey: typeof patch.apiKey === 'string' && patch.apiKey.trim() ? patch.apiKey.trim() : cur.apiKey,
      requestTimeoutMs:
        typeof patch.requestTimeoutMs === 'number' && patch.requestTimeoutMs >= 5_000 && patch.requestTimeoutMs <= 1_800_000
          ? Math.floor(patch.requestTimeoutMs)
          : cur.requestTimeoutMs,
    };
    this.state = { ...this.state, server: next };
    this.persist(this.state);
    return { ...next };
  }

  rotateApiKey(): string {
    const nextKey = `hm-gw-${crypto.randomBytes(18).toString('hex')}`;
    this.updateServerConfig({ apiKey: nextKey });
    return nextKey;
  }

  listProviders(): ProviderConfig[] {
    return this.state.providers;
  }

  listSanitizedProviders(): SanitizedProviderConfig[] {
    return this.state.providers.map(sanitizeProvider);
  }

  getProvider(id: string): ProviderConfig | undefined {
    return this.state.providers.find((p) => p.id === id);
  }

  upsertProvider(input: UpsertProviderInput): ProviderConfig {
    const now = Date.now();
    const id = input.id?.trim() ? sanitizeId(input.id) : sanitizeId(input.name || input.preset || 'provider');
    const existing = this.getProvider(id);

    let keys: ProviderApiKey[] = existing ? existing.keys.map((k) => ({ ...k })) : [];
    if (Array.isArray(input.keys)) {
      const prevById = new Map(keys.map((k) => [k.id, k]));
      keys = input.keys.map((item, idx) => {
        const keyId = item.id?.trim() || `key-${idx + 1}`;
        const prev = prevById.get(keyId);
        // Preserve previously saved secret if the UI omitted or passed blank key for an existing key ID
        const rawKey = typeof item.key === 'string' && item.key.trim() ? item.key.trim() : prev?.key ?? '';
        return {
          id: keyId,
          ...(item.label?.trim() ? { label: item.label.trim() } : prev?.label ? { label: prev.label } : {}),
          key: rawKey,
          enabled: typeof item.enabled === 'boolean' ? item.enabled : prev?.enabled ?? true,
        };
      });
    } else if (typeof input.apiKey === 'string') {
      const trimmed = input.apiKey.trim();
      if (trimmed) {
        if (keys.length === 0) {
          keys = [{ id: 'primary', label: '主密钥', key: trimmed, enabled: true }];
        } else {
          keys[0] = { ...keys[0]!, key: trimmed, enabled: true };
        }
      }
    }

    const cleanHeaders: Record<string, string> | undefined =
      input.customHeaders !== undefined
        ? Object.fromEntries(
            Object.entries(input.customHeaders)
              .map(([k, v]) => [k.trim(), String(v ?? '').trim()] as const)
              .filter(([k, v]) => k.length > 0 && v.length > 0),
          )
        : existing?.customHeaders;

    const cleanModels =
      input.models !== undefined
        ? [...new Set(input.models.map((m) => m.trim()).filter(Boolean))]
        : existing?.models ?? [];

    const cleanDiscovered =
      input.discoveredModels !== undefined
        ? [...new Set(input.discoveredModels.map((m) => m.trim()).filter(Boolean))]
        : existing?.discoveredModels;

    const cleanFallback =
      input.fallback !== undefined
        ? [...new Set(input.fallback.map((m) => m.trim()).filter(Boolean))]
        : existing?.fallback;

    const chat = input.chat !== undefined ? normalizeOpenAIBase(input.chat) : existing?.chat;
    const responses = input.responses !== undefined ? normalizeOpenAIBase(input.responses) : existing?.responses;
    const anthropic = input.anthropic !== undefined ? normalizeAnthropicBase(input.anthropic) : existing?.anthropic;
    const gemini = input.gemini !== undefined ? normalizeGeminiBase(input.gemini) : existing?.gemini;

    const next: ProviderConfig = {
      id,
      name: input.name.trim() || existing?.name || id,
      ...(input.preset !== undefined ? (input.preset ? { preset: input.preset } : {}) : existing?.preset ? { preset: existing.preset } : {}),
      enabled: typeof input.enabled === 'boolean' ? input.enabled : existing?.enabled ?? true,
      keys,
      ...(chat ? { chat } : {}),
      ...(responses ? { responses } : {}),
      ...(anthropic ? { anthropic } : {}),
      ...(gemini ? { gemini } : {}),
      models: cleanModels,
      ...(cleanDiscovered && cleanDiscovered.length > 0 ? { discoveredModels: cleanDiscovered } : {}),
      ...(cleanHeaders && Object.keys(cleanHeaders).length > 0 ? { customHeaders: cleanHeaders } : {}),
      ...(input.authHeader ? { authHeader: input.authHeader } : existing?.authHeader ? { authHeader: existing.authHeader } : {}),
      ...(cleanFallback && cleanFallback.length > 0 ? { fallback: cleanFallback } : {}),
      ...(typeof input.priceRate === 'number' && Number.isFinite(input.priceRate) && input.priceRate > 0
        ? { priceRate: input.priceRate }
        : existing?.priceRate != null
          ? { priceRate: existing.priceRate }
          : {}),
      ...(typeof input.timeoutMs === 'number' && input.timeoutMs >= 5_000
        ? { timeoutMs: Math.floor(input.timeoutMs) }
        : existing?.timeoutMs != null
          ? { timeoutMs: existing.timeoutMs }
          : {}),
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };

    const providers = existing
      ? this.state.providers.map((p) => (p.id === id ? next : p))
      : [...this.state.providers, next];
    this.state = { ...this.state, providers };
    this.persist(this.state);
    return next;
  }

  deleteProvider(id: string): boolean {
    const before = this.state.providers.length;
    const providers = this.state.providers.filter((p) => p.id !== id);
    if (providers.length === before) return false;
    this.state = { ...this.state, providers };
    this.persist(this.state);
    return true;
  }

  setProviderDiscoveredModels(id: string, discovered: string[]): ProviderConfig | undefined {
    const existing = this.getProvider(id);
    if (!existing) return undefined;
    const deduped = [...new Set(discovered.map((m) => m.trim()).filter(Boolean))];
    return this.upsertProvider({
      id: existing.id,
      name: existing.name,
      discoveredModels: deduped,
    });
  }

  listGroups(): RoutingGroupConfig[] {
    return this.state.groups;
  }

  getGroup(id: string): RoutingGroupConfig | undefined {
    return this.state.groups.find((g) => g.id === id);
  }

  upsertGroup(input: UpsertGroupInput): RoutingGroupConfig {
    const now = Date.now();
    const id = input.id?.trim() ? sanitizeId(input.id) : sanitizeId(input.name || 'group');
    const existing = this.getGroup(id);
    const strategy: RoutingStrategy =
      input.strategy === 'rotate' || input.strategy === 'cheapest' || input.strategy === 'order'
        ? input.strategy
        : existing?.strategy ?? 'order';
    const next: RoutingGroupConfig = {
      id,
      name: input.name.trim() || existing?.name || id,
      enabled: typeof input.enabled === 'boolean' ? input.enabled : existing?.enabled ?? true,
      strategy,
      stickySession: typeof input.stickySession === 'boolean' ? input.stickySession : existing?.stickySession ?? true,
      targets: [...new Set((input.targets ?? []).map((t) => t.trim()).filter(Boolean))],
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };
    const groups = existing
      ? this.state.groups.map((g) => (g.id === id ? next : g))
      : [...this.state.groups, next];
    this.state = { ...this.state, groups };
    this.persist(this.state);
    return next;
  }

  deleteGroup(id: string): boolean {
    const before = this.state.groups.length;
    const groups = this.state.groups.filter((g) => g.id !== id);
    if (groups.length === before) return false;
    this.state = { ...this.state, groups };
    this.persist(this.state);
    return true;
  }

  getWiredHarness(target: string): WiredHarnessStash | undefined {
    return this.state.wiredHarnesses[target];
  }

  setWiredHarness(target: string, stash: WiredHarnessStash | null): void {
    const next = { ...this.state.wiredHarnesses };
    if (stash === null) delete next[target];
    else next[target] = stash;
    this.state = { ...this.state, wiredHarnesses: next };
    this.persist(this.state);
  }

  /**
   * Read-only import from local Magpie `~/.config/magpie/providers.json`.
   * Never mutates Magpie's config files.
   */
  importFromMagpie(customPath?: string): MagpieImportResult {
    const sourcePath = customPath?.trim() || path.join(os.homedir(), '.config', 'magpie', 'providers.json');
    if (!fs.existsSync(sourcePath)) {
      throw new Error(`未找到本机 Magpie 配置文件：${sourcePath}`);
    }
    const raw = JSON.parse(fs.readFileSync(sourcePath, 'utf8')) as {
      providers?: Array<{
        id?: string;
        name?: string;
        preset?: string;
        key?: string;
        keyName?: string;
        keys?: Array<{ id?: string; name?: string; key?: string; off?: boolean }>;
        chat?: string;
        responses?: string;
        anthropic?: string;
        gemini?: string;
        models?: string[];
        pickedFrom?: string[];
        headers?: Record<string, string>;
        authHeader?: string;
        fallback?: string[];
        priceRate?: number;
        off?: boolean;
      }>;
      groups?: Array<{
        id?: string;
        name?: string;
        routing?: string;
        members?: string[];
        disabled?: boolean;
        hidden?: boolean;
      }>;
    };

    let importedProviders = 0;
    let updatedProviders = 0;
    let skippedProviders = 0;
    let importedGroups = 0;

    for (const mp of raw.providers ?? []) {
      const chat = normalizeOpenAIBase(mp.chat);
      const responses = normalizeOpenAIBase(mp.responses);
      const anthropic = normalizeAnthropicBase(mp.anthropic);
      const gemini = normalizeGeminiBase(mp.gemini);
      if (!chat && !responses && !anthropic && !gemini) {
        skippedProviders++;
        continue;
      }

      const id = sanitizeId(mp.id || mp.name || 'magpie-provider');
      const existed = Boolean(this.getProvider(id));
      const keys: Array<{ id: string; label?: string; key: string; enabled: boolean }> = [];
      if (typeof mp.key === 'string' && mp.key.trim()) {
        keys.push({
          id: 'primary',
          label: mp.keyName?.trim() || '主密钥',
          key: mp.key.trim(),
          enabled: true,
        });
      }
      for (let i = 0; i < (mp.keys ?? []).length; i++) {
        const extra = mp.keys![i]!;
        if (typeof extra.key === 'string' && extra.key.trim()) {
          keys.push({
            id: extra.id?.trim() || `key-${i + 2}`,
            label: extra.name?.trim() || `密钥 ${i + 2}`,
            key: extra.key.trim(),
            enabled: !extra.off,
          });
        }
      }

      const authHeader: AuthHeaderMode | undefined =
        mp.authHeader === 'bearer' || mp.authHeader === 'x-api-key' ? mp.authHeader : undefined;

      this.upsertProvider({
        id,
        name: mp.name?.trim() || id,
        preset: mp.preset,
        enabled: !mp.off,
        keys,
        chat,
        responses,
        anthropic,
        gemini,
        models: Array.isArray(mp.models) ? mp.models : [],
        discoveredModels: Array.isArray(mp.pickedFrom) ? mp.pickedFrom : undefined,
        customHeaders: mp.headers,
        authHeader,
        fallback: Array.isArray(mp.fallback) ? mp.fallback : undefined,
        priceRate: typeof mp.priceRate === 'number' && mp.priceRate > 0 ? mp.priceRate : undefined,
      });

      if (existed) updatedProviders++;
      else importedProviders++;
    }

    for (const mg of raw.groups ?? []) {
      if (mg.hidden || !mg.id || !Array.isArray(mg.members) || mg.members.length === 0) continue;
      const strategy: RoutingStrategy =
        mg.routing === 'rotate' ? 'rotate' : mg.routing === 'price' || mg.routing === 'cheapest' ? 'cheapest' : 'order';
      this.upsertGroup({
        id: mg.id,
        name: mg.name?.trim() || mg.id,
        enabled: !mg.disabled,
        strategy,
        stickySession: true,
        targets: mg.members,
      });
      importedGroups++;
    }

    return {
      importedProviders,
      updatedProviders,
      skippedProviders,
      importedGroups,
      sourcePath,
    };
  }

  appendUsageCall(record: GatewayCallRecord): void {
    try {
      fs.mkdirSync(this.dirPath, { recursive: true });
      fs.appendFileSync(this.usageLogPath, `${JSON.stringify(record)}\n`, 'utf8');
      this.usageCache = null;
    } catch {
      // Never fail a proxied request due to telemetry log I/O.
    }
  }

  readUsageCalls(sinceMs = 0): GatewayCallRecord[] {
    try {
      const stat = fs.statSync(this.usageLogPath);
      if (
        this.usageCache &&
        this.usageCache.mtimeMs === stat.mtimeMs &&
        this.usageCache.size === stat.size
      ) {
        return sinceMs > 0
          ? this.usageCache.records.filter((r) => r.startedAt >= sinceMs || r.endedAt >= sinceMs)
          : this.usageCache.records;
      }
      const raw = fs.readFileSync(this.usageLogPath, 'utf8');
      const lines = raw.split('\n');
      const start = Math.max(0, lines.length - MAX_USAGE_LINES_READ);
      const records: GatewayCallRecord[] = [];
      for (let i = start; i < lines.length; i++) {
        const line = lines[i];
        if (!line || line.charCodeAt(0) !== 123) continue;
        try {
          const parsed = JSON.parse(line) as GatewayCallRecord;
          if (parsed && typeof parsed.id === 'string' && typeof parsed.startedAt === 'number') {
            records.push(parsed);
          }
        } catch {
          continue;
        }
      }
      this.usageCache = { mtimeMs: stat.mtimeMs, size: stat.size, records };
      return sinceMs > 0
        ? records.filter((r) => r.startedAt >= sinceMs || r.endedAt >= sinceMs)
        : records;
    } catch {
      return [];
    }
  }

  readUsageAsLocalCalls(sinceMs = 0): LocalModelCallRecord[] {
    return this.readUsageCalls(sinceMs).map((r) => ({
      id: `gw:${r.id}`,
      source: 'hm-run',
      driverId: r.agent || 'gateway',
      instanceId: `gateway:${r.providerId}`,
      sessionId: r.sessionId || `gw-${r.id}`,
      title: `网关 · ${r.providerName} (${r.requestedModel})`,
      project: `网关 · ${r.providerName}`,
      model: `${r.providerId}/${r.model}`,
      canonicalModel: r.canonicalModel,
      status: r.status,
      startedAt: r.startedAt,
      endedAt: r.endedAt,
      durationMs: r.durationMs,
      firstOutputMs: r.firstOutputMs,
      inputTokens: r.inputTokens,
      outputTokens: r.outputTokens,
      cachedTokens: r.cachedTokens,
      cacheWriteTokens: r.cacheWriteTokens,
      costUsd: r.costUsd,
      costSource: r.costUsd != null ? 'official_pricing' : 'unknown',
    }));
  }
}

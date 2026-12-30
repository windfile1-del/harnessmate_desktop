export type GatewayProtocol = 'chat' | 'responses' | 'anthropic' | 'gemini';

export type ProviderKind = 'vendor' | 'relay' | 'local';

export type AuthHeaderMode = 'auto' | 'bearer' | 'x-api-key';

export type RoutingStrategy = 'order' | 'rotate' | 'cheapest';

export interface PresetRegion {
  id: string;
  name: string;
  chat?: string;
  responses?: string;
  anthropic?: string;
  gemini?: string;
  models?: string[];
  website?: string;
  keysUrl?: string;
}

export interface ProviderPreset {
  id: string;
  name: string;
  kind: ProviderKind;
  note?: string;
  chat?: string;
  responses?: string;
  anthropic?: string;
  gemini?: string;
  models?: string[];
  noKey?: boolean;
  noList?: boolean;
  website?: string;
  keysUrl?: string;
  regionLabel?: string;
  regions?: PresetRegion[];
  headerHints?: string[];
}

export interface ProviderApiKey {
  id: string;
  label?: string;
  key: string;
  enabled: boolean;
}

export interface ProviderConfig {
  id: string;
  name: string;
  preset?: string;
  enabled: boolean;
  /** Primary & pooled API keys */
  keys: ProviderApiKey[];
  /** Base URLs per protocol (normalized without trailing endpoint path) */
  chat?: string;
  responses?: string;
  anthropic?: string;
  gemini?: string;
  /** Enabled model IDs exposed by this provider (empty means expose all discoveredModels) */
  models: string[];
  /** Last discovered model IDs from /models endpoint or preset defaults */
  discoveredModels?: string[];
  /** Optional extra headers sent to upstream */
  customHeaders?: Record<string, string>;
  /** Anthropic key header preference for relays that reject sending both x-api-key & Bearer */
  authHeader?: AuthHeaderMode;
  /** Ordered provider/model fallback targets if this provider fails */
  fallback?: string[];
  /** Price multiplier (e.g. 0.5 for discounted relay, default 1.0) */
  priceRate?: number;
  timeoutMs?: number;
  createdAt: number;
  updatedAt: number;
}

export interface RoutingGroupConfig {
  id: string;
  name: string;
  enabled: boolean;
  strategy: RoutingStrategy;
  /** Keep a conversation sticky on the same healthy target to preserve prompt caching */
  stickySession: boolean;
  /** Ordered list of "providerId/modelId" targets */
  targets: string[];
  createdAt: number;
  updatedAt: number;
}

export interface GatewayServerConfig {
  enabled: boolean;
  host: string;
  port: number;
  /** When false (default, matching Magpie), loopback requests accept any bearer token */
  requireKey: boolean;
  /** Auto-generated bearer token for authenticating harnesses & local clients */
  apiKey: string;
  requestTimeoutMs: number;
}

export interface WiredHarnessStash {
  target: string;
  harnessId: string;
  mode: 'primary' | 'dedicated';
  wiredAt: number;
  model?: string;
  gatewayUrl: string;
  previousPluginConfig?: Record<string, unknown> | null;
  hadPreviousPluginConfig?: boolean;
}

export interface GatewayPersistedState {
  version: 1;
  server: GatewayServerConfig;
  providers: ProviderConfig[];
  groups: RoutingGroupConfig[];
  wiredHarnesses: Record<string, WiredHarnessStash>;
}

export interface SanitizedProviderApiKey {
  id: string;
  label?: string;
  keyPreview: string;
  hasKey: boolean;
  enabled: boolean;
}

export interface SanitizedProviderConfig extends Omit<ProviderConfig, 'keys'> {
  keys: SanitizedProviderApiKey[];
  effectiveModels: string[];
}

export interface GatewayCallRecord {
  id: string;
  startedAt: number;
  endedAt: number;
  durationMs: number;
  firstOutputMs: number | null;
  agent: string;
  sessionId: string;
  requestedModel: string;
  providerId: string;
  providerName: string;
  model: string;
  canonicalModel: string;
  inboundProtocol: GatewayProtocol;
  upstreamProtocol: GatewayProtocol;
  status: 'completed' | 'failed' | 'cancelled';
  statusCode: number;
  failoverAttempts: number;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  cacheWriteTokens: number;
  costUsd?: number;
  error?: string;
}

export interface GatewayRuntimeStats {
  running: boolean;
  host: string;
  port: number;
  baseUrl: string;
  openaiBaseUrl: string;
  anthropicBaseUrl: string;
  geminiBaseUrl: string;
  lastError: string | null;
  startedAt: number | null;
  totalRequests: number;
  failedRequests: number;
  activeRequests: number;
  enabledProviders: number;
  exposedModels: number;
  enabledGroups: number;
  cooldowns: Array<{ providerId: string; keyId: string; untilMs: number; reason: string }>;
}

export interface GatewayModelEntry {
  /** Full exposed model ID: "provider/model" or "group/<id>" */
  id: string;
  object: 'model';
  created: number;
  owned_by: string;
  provider_id: string;
  model_id: string;
  is_group: boolean;
  protocols: GatewayProtocol[];
}

export interface ProviderTestResult {
  ok: boolean;
  latencyMs: number;
  statusCode?: number;
  protocol?: GatewayProtocol;
  endpoint?: string;
  discoveredCount?: number;
  sampleModels?: string[];
  error?: string;
}

export interface HarnessWiringTargetStatus {
  target: 'hm' | 'claude' | 'deepseekharness' | 'codex';
  label: string;
  description: string;
  available: boolean;
  wired: boolean;
  mode?: 'primary' | 'dedicated';
  instanceId?: string;
  wiredModel?: string;
  wiredUrl?: string;
  supportsPrimary: boolean;
  supportsDedicated: boolean;
  endpointLabel: string;
  configSnippet: string;
}

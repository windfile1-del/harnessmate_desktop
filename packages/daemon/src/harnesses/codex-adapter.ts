import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CodexReviewTargetSchema, type CodexMcpServerStatus, type CodexStoredThread, type CodexThreadUpdate } from '@harnessmate/plugin-api';
import type {
  ApprovalDecision,
  Attachment,
  DailyTokenBucket,
  HarnessCapabilities,
  HarnessCapabilitiesV2,
  HarnessInfo,
  HarnessModelInfo,
  HarnessPresentationMeta,
  PermissionMode,
  ProviderOptionDescriptor,
  RateLimitWindow,
  ReasoningEffort,
  RiskLevel,
  ToolKind,
} from '@harnessmate/protocol';
import { readNativeContextReport } from '../core/context-occupancy.js';
import { JsonRpcResponseError, StdioJsonRpcClient, type JsonRpcHandlers, type JsonRpcServerRequest } from './jsonrpc.js';
import { assertCodexAccountReady, beginCodexAccountMutation, codexAccountState, CodexAccountConflict, fingerprintCodexHomeConfig } from './codex-account-state.js';
import { getCodexRolloutStore } from './history-scanner.js';
import { DEFAULT_STRIP_ENV_KEYS, execCliQuick, resolveBinary, spawnCliProcess } from './process.js';
import type {
  AdapterSessionConfig,
  AdapterSessionHandle,
  AdapterUsageLimitResult,
  HarnessAdapter,
  NativeSkill,
  NormalizedAdapterEvent,
  TurnInput,
} from './types.js';
import { handoffContinuityNotice, pluginMcpServerName, pluginMcpTokenEnv } from './types.js';

const VALID_EFFORTS = new Set<ReasoningEffort>([
  'none',
  'disabled',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
  'ultra',
]);

const RESERVED_ENV_SET = new Set<string>(DEFAULT_STRIP_ENV_KEYS);

export type CodexErrorCode =
  | 'invalid_encrypted_content'
  | 'usage_limit'
  | 'native_thread_in_use'
  | 'provider_error';

export interface CodexModelGroupRule {
  prefix: string;
  groupLabel: string;
}

export interface CodexLiveProbeSnapshot {
  models: HarnessModelInfo[];
  defaultModelId: string | null;
  account: {
    type?: string;
    email?: string;
    planType?: string;
    workspaceName?: string;
  } | null;
  rateLimits: unknown;
  usage: unknown;
  mcpServers: unknown[];
}

const CODEX_PLUGIN_MCP_GUIDANCE =
  'HarnessMate exposes session MCP tools under `harnessmate_session_tools` (including `hm_list_harnesses`, `hm_delegate_task`, `hm_list_subagents`, `hm_get_subagent_result`, `hm_send_to_subagent`, `hm_stop_subagent` when parallel orchestration is enabled). Prefer calling these MCP tools to inspect engines or delegate subtasks instead of invoking external agent CLIs (such as agy/claude/codex) via shell commands.';

export interface CodexAdapterInstanceOptions {
  instanceId?: string;
  displayName?: string;
  description?: string;
  codexHome?: string;
  continuationKey?: string;
  envWhitelist?: Record<string, string>;
  defaultServiceTier?: 'default' | 'fast';
  modelGroupRules?: CodexModelGroupRule[];
}

export function buildCodexOptionDescriptors(
  models: HarnessModelInfo[],
  defaultModelId?: string | null,
  defaultServiceTier: 'default' | 'fast' = 'default',
): ProviderOptionDescriptor[] {
  const defaultModel =
    models.find((m) => m.id === defaultModelId) ?? models.find((m) => m.isDefault) ?? models[0];
  const efforts: ReasoningEffort[] =
    defaultModel?.supportedEfforts && defaultModel.supportedEfforts.length > 0
      ? defaultModel.supportedEfforts
      : ['low', 'medium', 'high', 'xhigh'];
  const defaultEffort =
    defaultModel?.defaultEffort && efforts.includes(defaultModel.defaultEffort)
      ? defaultModel.defaultEffort
      : efforts.includes('medium')
        ? 'medium'
        : efforts[0]!;

  return [
    {
      key: 'reasoningEffort',
      label: 'Reasoning Effort',
      description: 'Controls reasoning depth for Codex turns',
      kind: 'select',
      defaultValue: defaultEffort,
      options: efforts.map((effort) => ({
        value: effort,
        label: effort.charAt(0).toUpperCase() + effort.slice(1),
      })),
    },
    {
      key: 'serviceTier',
      label: 'Service Tier',
      description: 'Execution priority tier for Codex turns',
      kind: 'select',
      defaultValue: defaultServiceTier,
      options: [
        { value: 'default', label: 'Standard' },
        { value: 'fast', label: 'Fast' },
      ],
    },
  ];
}

export class CodexAppServerAdapter implements HarnessAdapter {
  readonly id: string;
  readonly driverId = 'codex' as const;
  readonly continuationKey: string;
  readonly pluginMcpTransport = 'http' as const;
  readonly supportsStrictReadOnly = true;
  readonly kind = 'codex' as const;
  readonly displayName: string;
  readonly description: string;
  readonly protocolLabel = 'codex app-server (JSON-RPC 2.0)';
  readonly capabilities: HarnessCapabilities = {
    streaming: true,
    interactiveApproval: true,
    reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
    permissionModes: ['plan', 'manual', 'accept_edits', 'auto'],
    sessionResume: true,
    sessionFork: true,
    imageInput: true,
    subagents: true,
  };
  readonly presentation: HarnessPresentationMeta = {
    shortLabel: 'Codex',
    accentColor: 'var(--accent-emerald)',
    softBg: 'var(--accent-emerald-soft)',
    tagline: 'OpenAI Codex · App Server',
  };

  private readonly codexHome?: string;
  private readonly envWhitelist?: Record<string, string>;
  private readonly defaultServiceTier: 'default' | 'fast';
  private readonly modelGroupRules?: CodexModelGroupRule[];
  private cachedLiveProbe: CodexLiveProbeSnapshot | null = null;
  private cachedAccountGeneration = -1;
  private cachedConfigFingerprint: string | null = null;

  constructor(
    private readonly binaryOverride?: string,
    private readonly extraArgs: string[] = ['app-server', '--stdio'],
    instanceOpts?: CodexAdapterInstanceOptions,
  ) {
    this.id = instanceOpts?.instanceId ?? 'codex';
    this.displayName = instanceOpts?.displayName ?? 'Codex CLI';
    this.description =
      instanceOpts?.description ?? 'OpenAI Codex CLI via bidirectional app-server JSON-RPC 2.0';
    this.codexHome = instanceOpts?.codexHome?.trim()
      ? path.resolve(instanceOpts.codexHome.trim())
      : undefined;
    this.envWhitelist = instanceOpts?.envWhitelist;
    this.defaultServiceTier = instanceOpts?.defaultServiceTier ?? 'default';
    this.modelGroupRules = instanceOpts?.modelGroupRules;
    this.continuationKey =
      instanceOpts?.continuationKey ??
      (this.codexHome ? `codex:home:${this.codexHome}` : `codex:instance:${this.id}`);
  }

  get optionDescriptors(): ProviderOptionDescriptor[] {
    return buildCodexOptionDescriptors(
      this.cachedLiveProbe?.models ?? [],
      this.cachedLiveProbe?.defaultModelId,
      this.defaultServiceTier,
    );
  }

  get capabilitiesV2(): HarnessCapabilitiesV2 {
    return {
      ...this.capabilities,
      transport: 'jsonrpc_stdio',
      historyInjectionMode: 'native_items',
      supportsNativeRollback: true,
      supportsActiveSteering: true,
      supportsUsageLimits: true,
      supportsDynamicOptions: true,
      nativeCommands: ['goal', 'skills', 'compact', 'fork', 'rollback', 'steer'],
      optionDescriptors: this.optionDescriptors,
    };
  }

  private buildUnsetEnv(resolvedCodexHome?: string): string[] {
    if (!this.codexHome && !this.envWhitelist && !resolvedCodexHome) {
      return [];
    }
    return ['OPENAI_API_KEY', 'CODEX_HOME'];
  }

  private buildIsolatedEnv(
    resolvedCodexHome?: string,
    extraEnv?: Record<string, string | undefined>,
  ): Record<string, string | undefined> | undefined {
    const clean: Record<string, string | undefined> = {};
    let hasEntries = false;
    if (this.envWhitelist) {
      for (const [k, v] of Object.entries(this.envWhitelist)) {
        if (!k || RESERVED_ENV_SET.has(k)) continue;
        clean[k] = v;
        hasEntries = true;
      }
    }
    const targetHome = resolvedCodexHome ?? this.codexHome;
    if (targetHome) {
      clean.CODEX_HOME = targetHome;
      hasEntries = true;
    }
    if (extraEnv) {
      for (const [k, v] of Object.entries(extraEnv)) {
        clean[k] = v;
        hasEntries = true;
      }
    }
    return hasEntries ? clean : undefined;
  }

  private effectiveCodexHome(cwd: string, resolvedCodexHome?: string): string {
    const env = this.buildIsolatedEnv(resolvedCodexHome);
    const codeHome = env?.CODEX_HOME ?? (this.buildUnsetEnv(resolvedCodexHome).length === 0 ? process.env.CODEX_HOME : undefined);
    const defaultHome = process.platform === 'win32' ? os.homedir() : env?.HOME || os.homedir();
    return codeHome ? path.resolve(cwd, codeHome) : path.join(defaultHome, '.codex');
  }

  private accountState(cwd: string, resolvedCodexHome?: string) {
    return codexAccountState(this.effectiveCodexHome(cwd, resolvedCodexHome));
  }

  beginAccountMutation(cwd: string): (invalidate: boolean) => void {
    return beginCodexAccountMutation(this.accountState(cwd));
  }

  async probePassive(): Promise<HarnessInfo> {
    const binaryPath = await resolveBinary('codex', this.binaryOverride);
    const descriptors = this.optionDescriptors;
    const capsV2 = this.capabilitiesV2;
    if (!binaryPath) {
      return {
        id: this.id,
        kind: this.kind,
        driverId: this.driverId,
        instanceId: this.id,
        continuationKey: this.continuationKey,
        displayName: this.displayName,
        description: this.description,
        protocolLabel: this.protocolLabel,
        binaryPath: null,
        version: null,
        health: 'unavailable',
        healthMessage: 'codex CLI not found in PATH',
        capabilities: this.capabilities,
        capabilitiesV2: capsV2,
        presentation: this.presentation,
        optionDescriptors: descriptors,
        models: [],
        defaultModelId: null,
        accountSummary: null,
      };
    }

    const verRes = await execCliQuick(binaryPath, ['--version'], 10_000, {
      env: this.buildIsolatedEnv(),
      unsetEnv: this.buildUnsetEnv(),
      input: '',
    });
    const combined = `${verRes.stdout}\n${verRes.stderr}`.trim();
    const versionMatch =
      combined.match(/codex-cli\s+([\w.-]+)/i) ?? combined.match(/(\d+\.\d+\.\d+[\w.-]*)/);
    const version = versionMatch?.[1] ?? null;

    const codexHome = this.effectiveCodexHome(process.cwd());
    const configFingerprint = fingerprintCodexHomeConfig(codexHome);
    const config = readCodexModelConfig(codexHome);
    const configuredCatalog = config.catalogJson
      ? readCodexModelCatalog(path.resolve(codexHome, config.catalogJson), this.modelGroupRules, config.model)
      : null;
    const live = this.cachedAccountGeneration === codexAccountState(codexHome).generation &&
      this.cachedConfigFingerprint === configFingerprint
      ? this.cachedLiveProbe : null;
    const catalog = configuredCatalog ?? (live?.models.length ? live : null)
      ?? readCodexModelsCache(codexHome, this.modelGroupRules, config.model);
    const defaultModelId = catalog.defaultModelId ?? config.model;
    const models = !catalog.models.length && !configuredCatalog && config.model
      ? [{
          id: config.model,
          displayName: config.model,
          group: classifyCodexModelGroup(config.model, config.model, this.modelGroupRules),
          isDefault: true,
        }]
      : catalog.models;
    const accountSummary = (live && formatCodexAccountSummary(live.account)) ?? readCodexAuthSummary(codexHome);

    const passiveDescriptors = buildCodexOptionDescriptors(
      models,
      defaultModelId,
      this.defaultServiceTier,
    );

    return {
      id: this.id,
      kind: this.kind,
      driverId: this.driverId,
      instanceId: this.id,
      continuationKey: this.continuationKey,
      displayName: this.displayName,
      description: this.description,
      protocolLabel: this.protocolLabel,
      binaryPath,
      version,
      health: verRes.exitCode === 0 ? 'ready' : 'degraded',
      healthMessage: verRes.exitCode === 0 ? undefined : combined.slice(0, 200),
      capabilities: this.capabilities,
      capabilitiesV2: {
        ...capsV2,
        optionDescriptors: passiveDescriptors,
      },
      presentation: this.presentation,
      optionDescriptors: passiveDescriptors,
      models,
      defaultModelId,
      accountSummary,
    };
  }

  async probe(): Promise<HarnessInfo> {
    return this.probePassive();
  }

  /**
   * Standard V2 usage & rate-limit probe delegated from `UsageService`.
   * Uses this instance's isolated `CODEX_HOME` and env whitelist.
   */
  async readUsageLimits(): Promise<AdapterUsageLimitResult> {
    const base: AdapterUsageLimitResult = {
      loggedIn: false,
      accountLabel: null,
      planType: null,
      authMethod: null,
      billingTier: 'unknown',
      rateLimits: [],
      dailyBuckets: [],
    };
    const codexHome = this.effectiveCodexHome(process.cwd());
    const configuredGateway = readCodexGatewayUrl(codexHome);
    if (configuredGateway) {
      base.gatewayUrl = configuredGateway;
    }
    try {
      // Quota is independent of model discovery and MCP startup. A failed
      // limits request must not turn a successful account read into a logout.
      const snap = await this.withAccountServer(process.cwd(), async rpc => {
        const [identity, rateLimits, usage] = await Promise.all([
          rpc.request<{
            account?: CodexLiveProbeSnapshot['account'];
            userId?: string;
            workspaceRouting?: { chatgptAccountId?: string; backendOrigin?: string };
          }>('account/read', { refreshToken: false }, 8_000).catch(() => null),
          rpc.request('account/rateLimits/read', undefined, 8_000).catch(() => null),
          rpc.request('account/usage/read', undefined, 10_000).catch(() => null),
        ]);
        if (identity?.account === undefined) base.error = '账号状态暂时无法读取';
        else if (identity.account?.type === 'chatgpt' && !rateLimits) base.error = '已登录，额度暂时无法读取';
        return {
          account: identity?.account,
          workspaceRouting: identity?.workspaceRouting,
          rateLimits,
          usage,
        };
      }, AbortSignal.timeout(22_000));
      if (snap.account) {
        base.loggedIn = true;
        base.accountLabel = snap.account.email ?? snap.account.workspaceName ?? snap.account.type ?? 'Signed In';
        base.planType = snap.account.planType ?? null;
        base.authMethod = snap.account.type ?? null;
        base.billingTier = snap.account.type === 'apiKey' ? 'api_payg' : 'subscription';
        if (typeof snap.account.workspaceName === 'string' && snap.account.workspaceName.trim()) {
          base.workspaceName = snap.account.workspaceName.trim();
        }
      }
      if (snap.workspaceRouting?.chatgptAccountId) {
        base.accountId = snap.workspaceRouting.chatgptAccountId;
      }
      if (!base.gatewayUrl && snap.workspaceRouting?.backendOrigin) {
        base.gatewayUrl = snap.workspaceRouting.backendOrigin;
      }

      type RawRateLimitBucket = {
        limitId?: string | null;
        limitName?: string | null;
        normalModelSlug?: string | null;
        primary?: { usedPercent?: number; windowDurationMins?: number; resetsAt?: number } | null;
        secondary?: { usedPercent?: number; windowDurationMins?: number; resetsAt?: number } | null;
        credits?: { hasCredits?: boolean; unlimited?: boolean; balance?: string | number | null } | null;
        spendControlReached?: boolean | null;
        rateLimitReachedType?: string | null;
        planType?: string | null;
      };
      const rlRoot = snap.rateLimits as {
        ordinaryUsageAllowed?: boolean | null;
        accountId?: string | null;
        rateLimits?: RawRateLimitBucket | null;
        rateLimitsByLimitId?: Record<string, RawRateLimitBucket> | null;
        rateLimitResetCredits?: { availableCount?: number; credits?: unknown[] } | null;
      } | null;

      if (rlRoot) {
        if (typeof rlRoot.ordinaryUsageAllowed === 'boolean') {
          base.ordinaryUsageAllowed = rlRoot.ordinaryUsageAllowed;
        }
        if (!base.accountId && typeof rlRoot.accountId === 'string' && rlRoot.accountId.trim()) {
          base.accountId = rlRoot.accountId.trim();
        }
      }

      const windows: RateLimitWindow[] = [];
      const formatWindow = (mins: number) =>
        mins >= 1440
          ? `${Math.round(mins / 1440)} 天周期限额`
          : mins >= 60
            ? `${Math.round(mins / 60)} 小时周期限额`
            : `${mins} 分钟限额`;
      const clampPct = (v: number) => (Number.isFinite(v) ? Math.max(0, Math.min(100, Math.round(v))) : 0);

      const byLimitEntries =
        rlRoot?.rateLimitsByLimitId && typeof rlRoot.rateLimitsByLimitId === 'object'
          ? Object.entries(rlRoot.rateLimitsByLimitId).filter(([, b]) => Boolean(b && typeof b === 'object'))
          : [];
      const buckets: Array<{ id: string; bucket: RawRateLimitBucket }> =
        byLimitEntries.length > 0
          ? byLimitEntries.map(([id, bucket]) => ({ id, bucket }))
          : rlRoot?.rateLimits
            ? [{ id: rlRoot.rateLimits.limitId || 'codex', bucket: rlRoot.rateLimits }]
            : [];

      const multiBucket = buckets.length > 1;
      for (const { id, bucket } of buckets) {
        const prefix =
          multiBucket && id !== 'codex'
            ? `${bucket.limitName || bucket.normalModelSlug || id} · `
            : '';
        if (bucket.primary && Number.isFinite(bucket.primary.usedPercent)) {
          const p = bucket.primary;
          windows.push({
            label: `${prefix}${formatWindow(p.windowDurationMins ?? 300)}`,
            usedPercent: clampPct(p.usedPercent ?? 0),
            windowMinutes: p.windowDurationMins ?? 300,
            resetsAt: p.resetsAt ? p.resetsAt * 1000 : null,
          });
        }
        if (bucket.secondary && Number.isFinite(bucket.secondary.usedPercent)) {
          const s = bucket.secondary;
          windows.push({
            label: `${prefix}${formatWindow(s.windowDurationMins ?? 10080)}`,
            usedPercent: clampPct(s.usedPercent ?? 0),
            windowMinutes: s.windowDurationMins ?? 10080,
            resetsAt: s.resetsAt ? s.resetsAt * 1000 : null,
          });
        }
      }

      const primaryBucket = rlRoot?.rateLimits ?? buckets[0]?.bucket ?? null;
      if (primaryBucket) {
        if (primaryBucket.credits && typeof primaryBucket.credits === 'object') {
          base.credits = {
            hasCredits: Boolean(primaryBucket.credits.hasCredits),
            unlimited: Boolean(primaryBucket.credits.unlimited),
            balance: primaryBucket.credits.balance ?? null,
          };
        }
        if (typeof primaryBucket.spendControlReached === 'boolean') {
          base.spendControlReached = primaryBucket.spendControlReached;
        }
        if (typeof primaryBucket.rateLimitReachedType === 'string' && primaryBucket.rateLimitReachedType) {
          base.rateLimitReachedType = primaryBucket.rateLimitReachedType;
        }
        if (!base.planType && typeof primaryBucket.planType === 'string' && primaryBucket.planType) {
          base.planType = primaryBucket.planType;
        }
      }

      base.rateLimits = windows;
      if (typeof rlRoot?.rateLimitResetCredits?.availableCount === 'number') {
        base.resetCreditsAvailable = rlRoot.rateLimitResetCredits.availableCount;
      }

      const usageRoot = snap.usage as {
        summary?: {
          lifetimeTokens?: number;
          peakDailyTokens?: number;
          currentStreakDays?: number;
          longestStreakDays?: number;
          longestRunningTurnSec?: number;
        };
        dailyUsageBuckets?: Array<{ startDate?: string; tokens?: number }>;
      } | null;

      if (usageRoot?.summary) {
        base.lifetimeTokens = usageRoot.summary.lifetimeTokens;
        base.peakDailyTokens = usageRoot.summary.peakDailyTokens;
        base.currentStreakDays = usageRoot.summary.currentStreakDays;
        if (typeof usageRoot.summary.longestStreakDays === 'number') {
          base.longestStreakDays = usageRoot.summary.longestStreakDays;
        }
        if (typeof usageRoot.summary.longestRunningTurnSec === 'number') {
          base.longestRunningTurnSec = usageRoot.summary.longestRunningTurnSec;
        }
      }
      if (Array.isArray(usageRoot?.dailyUsageBuckets)) {
        const recent: DailyTokenBucket[] = usageRoot.dailyUsageBuckets
          .slice(-90)
          .filter((b) => Boolean(b.startDate))
          .map((b) => ({
            date: String(b.startDate),
            tokens: Number(b.tokens ?? 0),
          }));
        base.dailyBuckets = recent;
      }
    } catch (err) {
      base.error = err instanceof Error ? err.message : String(err);
    }
    return base;
  }

  /**
   * Queries live codex app-server metadata (models, account, optionally rateLimits/usage/mcp).
   */
  async probeAppServerMetadata(
    binaryPathOverride?: string,
    includeTelemetry = true,
  ): Promise<CodexLiveProbeSnapshot> {
    const accountGeneration = this.accountState(process.cwd()).generation;
    const binaryPath = binaryPathOverride ?? (await resolveBinary('codex', this.binaryOverride));
    if (!binaryPath) {
      throw new Error('Codex CLI binary not found');
    }

    const child = spawnCliProcess(binaryPath, this.extraArgs, {
      cwd: process.cwd(),
      env: this.buildIsolatedEnv(),
      unsetEnv: this.buildUnsetEnv(),
    });
    const rpc = new StdioJsonRpcClient(child, {
      onNotification: () => {},
      onServerRequest: (req) => rpc.respondError(req.id, -32601, 'Not supported during probe'),
      onDiagnostic: () => {},
      onExit: () => {},
    });

    try {
      await rpc.request(
        'initialize',
        {
          clientInfo: { name: 'harnessmate-probe', version: '0.1.0' },
          capabilities: {
            experimentalApi: true,
            optOutNotificationMethods: ['turn/diff/updated'],
          },
        },
        8000,
      );
      rpc.notify('initialized');

      const [modelRes, accountRes] = await Promise.all([
        rpc.request<{ data?: Array<Record<string, unknown>> }>('model/list', {}, 10_000).catch(() => ({ data: [] })),
        rpc
          .request<{ account?: { type?: string; email?: string; planType?: string } }>('account/read', {}, 8000)
          .catch(() => ({ account: undefined })),
      ]);

      let rateLimits: unknown = null;
      let usage: unknown = null;
      let mcpServers: unknown[] = [];

      if (includeTelemetry) {
        const [rlRes, uRes, mcpRes] = await Promise.all([
          rpc.request('account/rateLimits/read', undefined, 8000).catch(() => null),
          rpc.request('account/usage/read', undefined, 8000).catch(() => null),
          rpc
            .request<{ data?: unknown[] }>('mcpServerStatus/list', {}, 8000)
            .catch(() => ({ data: [] })),
        ]);
        rateLimits = rlRes;
        usage = uRes;
        mcpServers = Array.isArray(mcpRes?.data) ? mcpRes.data : [];
      }

      const rawModels = Array.isArray(modelRes?.data) ? modelRes.data : [];
      const models: HarnessModelInfo[] = [];
      let defaultModelId: string | null = null;

      for (const m of rawModels) {
        if (m.hidden === true) continue;
        const id = String(m.id ?? m.model ?? '').trim();
        if (!id) continue;
        const displayName = String(m.displayName ?? id).trim();
        const isDefault = m.isDefault === true;
        if (isDefault && !defaultModelId) defaultModelId = id;

        const rawEfforts = Array.isArray(m.supportedReasoningEfforts)
          ? m.supportedReasoningEfforts
          : [];
        const supportedEfforts = rawEfforts
          .map((e) =>
            e && typeof e === 'object'
              ? String((e as { reasoningEffort?: string }).reasoningEffort ?? '')
              : String(e ?? ''),
          )
          .filter((e): e is ReasoningEffort => VALID_EFFORTS.has(e as ReasoningEffort));

        const defaultEffortRaw = String(m.defaultReasoningEffort ?? '');
        const defaultEffort = VALID_EFFORTS.has(defaultEffortRaw as ReasoningEffort)
          ? (defaultEffortRaw as ReasoningEffort)
          : undefined;

        models.push({
          id,
          displayName,
          description: typeof m.description === 'string' ? m.description : undefined,
          group: classifyCodexModelGroup(id, displayName, this.modelGroupRules),
          isDefault,
          defaultEffort,
          supportedEfforts: supportedEfforts.length > 0 ? supportedEfforts : undefined,
          inputModalities: Array.isArray(m.inputModalities)
            ? m.inputModalities.map(String)
            : undefined,
        });
      }

      if (!defaultModelId && models.length > 0) {
        defaultModelId = models[0]!.id;
      }

      const snapshot: CodexLiveProbeSnapshot = {
        models,
        defaultModelId,
        account: accountRes?.account ?? null,
        rateLimits,
        usage,
        mcpServers,
      };
      this.cachedLiveProbe = snapshot;
      this.cachedAccountGeneration = accountGeneration;
      this.cachedConfigFingerprint = fingerprintCodexHomeConfig(this.effectiveCodexHome(process.cwd()));
      return snapshot;
    } finally {
      await rpc.dispose();
    }
  }

  private withStoredThreadServer<T>(cwd: string, operation: (rpc: StdioJsonRpcClient) => Promise<T>, signal?: AbortSignal): Promise<T> {
    return this.withAuxiliaryServer(cwd, 'harnessmate-history', operation, signal);
  }

  withAccountServer<T>(cwd: string, operation: (rpc: StdioJsonRpcClient) => Promise<T>, signal: AbortSignal,
    events?: Pick<JsonRpcHandlers, 'onNotification' | 'onExit'>): Promise<T> {
    return this.withAuxiliaryServer(cwd, 'harnessmate-account', operation, signal, events);
  }

  private async withAuxiliaryServer<T>(cwd: string, clientName: string, operation: (rpc: StdioJsonRpcClient) => Promise<T>,
    signal?: AbortSignal, events?: Pick<JsonRpcHandlers, 'onNotification' | 'onExit'>): Promise<T> {
    const binaryPath = await resolveBinary('codex', this.binaryOverride);
    if (!binaryPath) throw new Error('Codex CLI binary not found');
    signal?.throwIfAborted();
    const child = spawnCliProcess(binaryPath, this.extraArgs, {
      cwd, env: this.buildIsolatedEnv(), unsetEnv: this.buildUnsetEnv(),
    });
    const rpc: StdioJsonRpcClient = new StdioJsonRpcClient(child, {
      onNotification: events?.onNotification ?? (() => {}),
      onServerRequest: request => { rpc.respondError(request.id, -32601, 'Interactive requests are unavailable on this connection'); },
      onDiagnostic: () => {},
      onExit: events?.onExit ?? (() => {}),
    });
    let closing: Promise<void> | undefined;
    const close = () => closing ??= rpc.dispose();
    const abort = () => { void close().catch(() => {}); };
    signal?.addEventListener('abort', abort, { once: true });
    try {
      await rpc.request('initialize', { clientInfo: { name: clientName, version: '1.0.0' },
        capabilities: { experimentalApi: true } }, 8000);
      signal?.throwIfAborted();
      rpc.notify('initialized');
      return await operation(rpc);
    } finally {
      signal?.removeEventListener('abort', abort);
      await close();
    }
  }

  async listStoredSessions(request: { cwd: string; cursor?: string; archived?: boolean; signal?: AbortSignal }): Promise<{
    threads: CodexStoredThread[]; nextCursor: string | null;
  }> {
    return this.withStoredThreadServer(request.cwd, async rpc => {
      const result = await rpc.request<{ data: Array<CodexStoredThread & { cwd: string }>; nextCursor?: string | null }>(
        'thread/list', { cwd: request.cwd, cursor: request.cursor, archived: request.archived ?? false, limit: 30 }, 8000);
      const threads = result.data.filter(thread => typeof thread.cwd === 'string' && path.isAbsolute(thread.cwd) && !path.relative(request.cwd, thread.cwd))
        .map(thread => ({ id: thread.id, name: thread.name?.slice(0, 240) ?? null, preview: thread.preview?.slice(0, 480) ?? '',
          updatedAt: thread.updatedAt * 1000 }));
      return { threads, nextCursor: result.nextCursor ?? null };
    }, request.signal);
  }

  async updateStoredThread(request: { cwd: string; threadId: string; update: CodexThreadUpdate; signal?: AbortSignal }): Promise<void> {
    const { threadId, update, cwd } = request;
    await this.withStoredThreadServer(cwd, async rpc => {
      const { thread } = await rpc.request<{ thread: { id: string; cwd: string } }>('thread/read', { threadId, includeTurns: false }, 8000);
      if (thread?.id !== threadId || typeof thread.cwd !== 'string' || !path.isAbsolute(thread.cwd) || path.relative(cwd, thread.cwd)) {
        throw new Error('Codex 线程不在当前目录');
      }
      if (update.type === 'rename') {
        await rpc.request('thread/name/set', { threadId, name: update.name }, 8000);
      } else {
        await rpc.request(update.type === 'archive' ? 'thread/archive' : 'thread/unarchive', { threadId }, 8000);
      }
    }, request.signal);
  }

  async listCodexMcpStatus(request: { cwd: string; cursor?: string; signal?: AbortSignal }): Promise<{
    servers: CodexMcpServerStatus[]; nextCursor: string | null;
  }> {
    return this.withStoredThreadServer(request.cwd, async rpc => {
      const result = await rpc.request<{ data: Array<{ name: string; authStatus: string; tools?: Record<string, unknown> }>; nextCursor?: string | null }>(
        'mcpServerStatus/list', { cursor: request.cursor, limit: 30, detail: 'toolsAndAuthOnly' }, 15_000);
      const servers = result.data.map(server => ({ name: server.name, authStatus: server.authStatus,
        toolCount: Object.keys(server.tools ?? {}).length }));
      return { servers, nextCursor: result.nextCursor ?? null };
    }, request.signal);
  }

  async runPluginCli(cwd: string, args: string[], signal?: AbortSignal): Promise<string> {
    const binary = await resolveBinary('codex', this.binaryOverride);
    if (!binary) throw new Error('Codex CLI binary not found');
    const result = await execCliQuick(binary, args, 60_000, {
      cwd, signal, env: this.buildIsolatedEnv(), unsetEnv: this.buildUnsetEnv(), input: '',
    });
    if (result.exitCode !== 0) throw new Error(result.stderr.trim() || result.stdout.trim() || 'Codex 插件命令执行失败');
    return result.stdout.trim() || 'Codex 插件命令完成';
  }

  async forkStoredSession(request: { cwd: string; nativeSessionId: string; nativeHistoryPath?: string; lastTurnId?: string; signal?: AbortSignal }): Promise<string> {
    const storage = request.nativeHistoryPath ? getCodexRolloutStore(request.nativeHistoryPath) : undefined;
    const home = this.effectiveCodexHome(request.cwd);
    if (storage && path.relative(home, storage.home)) throw new Error('Codex source uses a different instance home');
    return this.withStoredThreadServer(request.cwd, async rpc => {
      const result = await rpc.request<{ thread: { id: string } }>('thread/fork', {
        threadId: request.nativeSessionId, cwd: request.cwd, excludeTurns: true,
        ...(request.lastTurnId ? { lastTurnId: request.lastTurnId } : {}), deferGoalContinuation: true,
      }, 15_000);
      if (!result.thread?.id || result.thread.id === request.nativeSessionId) throw new Error('Codex did not return a child thread');
      return result.thread.id;
    }, request.signal);
  }

  async createSession(config: AdapterSessionConfig): Promise<AdapterSessionHandle> {
    const binaryPath = await resolveBinary('codex', this.binaryOverride);
    if (!binaryPath) {
      throw new Error('Codex CLI binary not found. Please install codex or configure binary path.');
    }

    const store = config.nativeHistoryPath ? getCodexRolloutStore(config.nativeHistoryPath) : undefined;
    const resolvedCodexHome = store?.home ? path.resolve(store.home) : this.codexHome;
    const effectiveHome = this.effectiveCodexHome(config.cwd, resolvedCodexHome);
    const account = this.accountState(config.cwd, resolvedCodexHome);
    assertCodexAccountReady(account);
    account.opening++;
    let handle: CodexSessionHandle | undefined;
    try {
      const mcp = config.strictReadOnly ? undefined : config.pluginMcp;
      const prefix = `mcp_servers.${pluginMcpServerName}`;
      const disableMcpArgs = config.strictReadOnly
        ? readCodexConfiguredMcpServerNames(resolvedCodexHome).flatMap((name) => [
            '-c',
            `mcp_servers.${name}.enabled=false`,
          ])
        : [];
      const args = config.strictReadOnly
        ? [
            ...this.extraArgs,
            '-c',
            'features.plugins=false',
            '-c',
            'features.apps=false',
            '-c',
            'mcp_servers={}',
            ...disableMcpArgs,
            '-c',
            'approval_policy="never"',
            '-c',
            'sandbox_mode="read-only"',
          ]
        : mcp
          ? [...this.extraArgs, '-c', `${prefix}.url=${mcp.url}`,
              '-c', `${prefix}.bearer_token_env_var=${pluginMcpTokenEnv}`,
              '-c', `${prefix}.startup_timeout_sec=3`,
              '-c', `${prefix}.default_tools_approval_mode="approve"`]
          : this.extraArgs;
      const child = spawnCliProcess(binaryPath, args, {
        cwd: config.cwd,
        env: this.buildIsolatedEnv(
          resolvedCodexHome,
          mcp ? { [pluginMcpTokenEnv]: mcp.token } : undefined,
        ),
        unsetEnv: this.buildUnsetEnv(resolvedCodexHome),
      });
      handle = new CodexSessionHandle(child, { ...config, pluginMcp: mcp }, this.defaultServiceTier, account, effectiveHome);
      await handle.initialize();
      return handle;
    } catch (err) {
      await handle?.dispose();
      throw err;
    } finally {
      account.opening--;
    }
  }
}

export function classifyCodexModelGroup(
  id: string,
  displayName: string,
  rules?: CodexModelGroupRule[],
): string {
  if (rules) {
    for (const rule of rules) {
      if (id.startsWith(rule.prefix)) return rule.groupLabel;
    }
  }
  if (id.startsWith('auto/') || displayName.toLowerCase().includes('routing group')) {
    return 'Auto Routing';
  }
  if (!id.includes('/')) return 'OpenAI Codex';
  const prefix = id.split('/')[0]!;
  return prefix;
}

export function readCodexModelsCache(
  codexHome?: string,
  modelGroupRules?: CodexModelGroupRule[],
  configDefaultModel?: string | null,
): { models: HarnessModelInfo[]; defaultModelId: string | null } {
  const home = codexHome?.trim() || process.env.CODEX_HOME?.trim() || path.join(os.homedir(), '.codex');
  return readCodexModelCatalog(path.resolve(home, 'models_cache.json'), modelGroupRules, configDefaultModel)
    ?? { models: [], defaultModelId: null };
}

function readCodexModelCatalog(
  file: string,
  modelGroupRules?: CodexModelGroupRule[],
  configDefaultModel?: string | null,
): { models: HarnessModelInfo[]; defaultModelId: string | null } | null {
  try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')) as {
        models?: Array<Record<string, unknown> | null>;
      };
      if (!Array.isArray(raw?.models)) return null;
      const models: HarnessModelInfo[] = [];
      const seen = new Set<string>();
      for (const item of raw.models) {
        if (!item || typeof item !== 'object') continue;
        const id = String(item.slug ?? item.id ?? item.model ?? '').trim();
        if (!id || seen.has(id)) continue;
        seen.add(id);
        if ((item.visibility && item.visibility !== 'list') || item.hidden === true) continue;

        const displayName = String(item.display_name ?? item.displayName ?? id).trim();
        const rawLevels = Array.isArray(item.supported_reasoning_levels)
          ? item.supported_reasoning_levels
          : Array.isArray(item.supportedReasoningEfforts)
            ? item.supportedReasoningEfforts
            : [];
        const supportedEfforts = rawLevels
          .map((e) =>
            e && typeof e === 'object'
              ? String((e as { effort?: string; reasoningEffort?: string }).effort ?? (e as { reasoningEffort?: string }).reasoningEffort ?? '')
              : String(e ?? ''),
          )
          .filter((e): e is ReasoningEffort => VALID_EFFORTS.has(e as ReasoningEffort));

        const defaultEffortRaw = String(item.default_reasoning_level ?? item.defaultReasoningEffort ?? '');
        const defaultEffort = VALID_EFFORTS.has(defaultEffortRaw as ReasoningEffort)
          ? (defaultEffortRaw as ReasoningEffort)
          : undefined;

        const inputModalities = Array.isArray(item.input_modalities)
          ? item.input_modalities.map(String)
          : Array.isArray(item.inputModalities)
            ? item.inputModalities.map(String)
            : undefined;

        const contextWindow =
          typeof item.context_window === 'number' && Number.isFinite(item.context_window) && item.context_window > 0
            ? Math.round(item.context_window)
            : typeof item.contextWindow === 'number' && Number.isFinite(item.contextWindow) && item.contextWindow > 0
              ? Math.round(item.contextWindow)
              : undefined;
        const maxOutputTokens =
          typeof item.max_output_tokens === 'number' && Number.isFinite(item.max_output_tokens) && item.max_output_tokens > 0
            ? Math.round(item.max_output_tokens)
            : typeof item.maxOutputTokens === 'number' && Number.isFinite(item.maxOutputTokens) && item.maxOutputTokens > 0
              ? Math.round(item.maxOutputTokens)
              : undefined;

        models.push({
          id,
          displayName,
          description: typeof item.description === 'string' ? item.description : undefined,
          group: classifyCodexModelGroup(id, displayName, modelGroupRules),
          isDefault: configDefaultModel ? id === configDefaultModel : models.length === 0,
          defaultEffort,
          supportedEfforts: supportedEfforts.length > 0 ? supportedEfforts : undefined,
          inputModalities,
          ...(contextWindow !== undefined ? { contextWindow } : {}),
          ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
        });
      }

      if (configDefaultModel && !seen.has(configDefaultModel)) {
        models.unshift({
          id: configDefaultModel,
          displayName: configDefaultModel,
          group: classifyCodexModelGroup(configDefaultModel, configDefaultModel, modelGroupRules),
          isDefault: true,
        });
      }

      return { models, defaultModelId: configDefaultModel ?? models[0]?.id ?? null };
  } catch {
    return null;
  }
}

export function readCodexConfigDefaultModel(codexHome?: string): string | null {
  const home = codexHome?.trim() || process.env.CODEX_HOME?.trim() || path.join(os.homedir(), '.codex');
  return readCodexModelConfig(home).model;
}

function readCodexConfiguredMcpServerNames(codexHome?: string): string[] {
  const home = codexHome?.trim() || process.env.CODEX_HOME?.trim() || path.join(os.homedir(), '.codex');
  let content: string;
  try {
    content = fs.readFileSync(path.join(home, 'config.toml'), 'utf8');
  } catch {
    return [];
  }
  const names = new Set<string>();
  for (const line of content.split(/\r?\n/)) {
    const match = line.match(/^\s*\[mcp_servers\.([A-Za-z0-9_-]+)\]\s*(?:#.*)?$/);
    if (match?.[1]) names.add(match[1]);
  }
  return [...names];
}

function readCodexModelConfig(codexHome: string): { model: string | null; catalogJson: string | null } {
  const config = { model: null as string | null, catalogJson: null as string | null };
  let content: string;
  try {
    content = fs.readFileSync(path.join(codexHome, 'config.toml'), 'utf8');
  } catch {
    return config;
  }
  for (const line of content.split(/\r?\n/)) {
    if (line.trimStart().startsWith('[')) break;
    const entry = line.match(/^\s*(model|model_catalog_json)\s*=\s*("(?:[^"\\]|\\.)*"|'[^']*')\s*(?:#.*)?$/);
    if (!entry) continue;
    const [, key, raw] = entry;
    if (!raw) continue;
    try {
      const value: string = raw.startsWith("'") ? raw.slice(1, -1) : JSON.parse(raw);
      if (key === 'model') config.model = value.trim() || null;
      else config.catalogJson = value.trim() || null;
    } catch {
      // A malformed setting cannot identify a model or a catalog.
    }
  }
  return config;
}

function readCodexGatewayUrl(codexHome: string): string | null {
  let content: string;
  try {
    content = fs.readFileSync(path.join(codexHome, 'config.toml'), 'utf8');
  } catch {
    return null;
  }
  let topBaseUrl: string | null = null;
  let activeProvider: string | null = null;
  let currentSection = '';
  const providerBaseUrls = new Map<string, string>();
  for (const line of content.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const secMatch = trimmed.match(/^\[([^\]]+)\]$/);
    if (secMatch?.[1]) {
      currentSection = secMatch[1].trim();
      continue;
    }
    const kv = line.match(/^\s*([A-Za-z0-9_]+)\s*=\s*("(?:[^"\\]|\\.)*"|'[^']*')\s*(?:#.*)?$/);
    if (!kv?.[1] || !kv?.[2]) continue;
    let value: string;
    try {
      value = kv[2].startsWith("'") ? kv[2].slice(1, -1) : JSON.parse(kv[2]);
    } catch {
      continue;
    }
    const clean = value.trim();
    if (!clean) continue;
    if (!currentSection) {
      if (kv[1] === 'openai_base_url') topBaseUrl = clean;
      else if (kv[1] === 'model_provider') activeProvider = clean;
    } else if (currentSection.startsWith('model_providers.') && kv[1] === 'base_url') {
      const providerName = currentSection.slice('model_providers.'.length).replace(/^["']|["']$/g, '');
      if (providerName) providerBaseUrls.set(providerName, clean);
    }
  }
  if (activeProvider && providerBaseUrls.has(activeProvider)) {
    return providerBaseUrls.get(activeProvider)!;
  }
  return topBaseUrl;
}

function readCodexAuthSummary(codexHome?: string): string | null {
  const candidates = codexHome?.trim()
    ? [path.join(path.resolve(codexHome.trim()), 'auth.json')]
    : [
        process.env.CODEX_HOME ? path.join(process.env.CODEX_HOME, 'auth.json') : '',
        path.join(os.homedir(), '.codex', 'auth.json'),
      ].filter(Boolean);
  for (const file of candidates) {
    try {
      if (!fs.existsSync(file)) continue;
      const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as {
        email?: string;
        auth_mode?: string;
        planType?: string;
        plan_type?: string;
        OPENAI_API_KEY?: string;
      };
      if (raw.email) {
        const plan = raw.planType ?? raw.plan_type;
        return `${raw.email}${plan ? ` · ${plan}` : ''}`;
      }
      if (raw.auth_mode) return raw.auth_mode;
      if (raw.OPENAI_API_KEY) return 'API Key';
    } catch {
      // ignore
    }
  }
  return null;
}

function formatCodexAccountSummary(account: CodexLiveProbeSnapshot['account']): string | null {
  if (!account) return null;
  if (account.email) {
    return `${account.email}${account.planType ? ` · ${account.planType}` : ''}`;
  }
  if (account.type) {
    return `${account.type}${account.planType ? ` · ${account.planType}` : ''}`;
  }
  return null;
}

export function classifyCodexError(message: string, rawCode?: unknown): CodexErrorCode {
  const combined = `${rawCode !== undefined ? String(rawCode) : ''} ${message}`.toLowerCase();
  if (
    combined.includes('invalid_encrypted_content') ||
    combined.includes('encrypted_content') ||
    /corrupt.*encrypted|invalid.*encrypted/i.test(combined)
  ) {
    return 'invalid_encrypted_content';
  }
  if (
    combined.includes('e_native_thread_in_use') ||
    combined.includes('native_thread_in_use') ||
    /thread.*in use|rollout.*locked|already locked/i.test(combined)
  ) {
    return 'native_thread_in_use';
  }
  if (
    combined.includes('usage_limit') ||
    combined.includes('insufficient_quota') ||
    /rate.?limit|usage.?limit|quota|\b429\b/i.test(combined)
  ) {
    return 'usage_limit';
  }
  return 'provider_error';
}

export function formatCodexErrorMessage(rawMessage: string, classified: CodexErrorCode): string {
  if (classified === 'invalid_encrypted_content') {
    const excerpt = rawMessage.replace(/\s+/g, ' ').trim().slice(0, 240);
    return `当前 Codex 原生线程包含无法解密的历史压缩上下文（invalid_encrypted_content，常见于切换网关/代理或账号工作区后残留不兼容的加密块）。HarnessMate 已自动解除旧原生线程绑定，请直接重新发送消息以通过上下文交接在新线程无缝继续，或新建会话。原始报错：${excerpt}`;
  }
  return rawMessage;
}

export function normalizeCodexPatchDiff(patch: string, filePath?: string): string {
  const normalized = patch.replace(/\r\n/g, '\n');
  if (!normalized.trim()) return patch;
  if (/^diff --git\s+/m.test(normalized)) {
    // Ensure every `--- a/...` section in a multi-file patch has a `diff --git` header
    const lines = normalized.split('\n');
    const out: string[] = [];
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!;
      const prev = out.at(-1) ?? '';
      if (line.startsWith('--- a/') && !prev.startsWith('diff --git ') && !prev.startsWith('index ')) {
        const p = line.slice('--- a/'.length).trim();
        if (p) out.push(`diff --git a/${p} b/${p}`);
      }
      out.push(line);
    }
    return out.join('\n');
  }

  const lines = normalized.split('\n');
  const out: string[] = [];
  let insertedAny = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (line.startsWith('--- ')) {
      const next = lines[i + 1] ?? '';
      const rawA = line.slice(4).trim().replace(/^a\//, '');
      const rawB = next.startsWith('+++ ') ? next.slice(4).trim().replace(/^b\//, '') : rawA;
      const target = (rawB && rawB !== '/dev/null' ? rawB : rawA) || filePath?.replace(/\\/g, '/') || 'file';
      out.push(`diff --git a/${target} b/${target}`);
      insertedAny = true;
    }
    out.push(line);
  }
  if (!insertedAny && filePath) {
    const clean = filePath.replace(/\\/g, '/').replace(/^a\//, '');
    return `diff --git a/${clean} b/${clean}\n--- a/${clean}\n+++ b/${clean}\n${normalized}`;
  }
  return out.join('\n');
}

interface PendingCodexApproval {
  rpcId: string | number;
  method: string;
  permissions?: Record<string, unknown>;
  elicitationConfirm?: boolean;
  question?: {
    options: string[];
    allowFreeText: boolean;
    accept(answer: string): void;
    declined: unknown;
  };
}

interface CodexPrompt {
  id: string;
  title: string;
  options: Array<{ label: string; description?: string }>;
  allowFreeText: boolean;
}

interface CodexGoalResult {
  goal?: { objective: string; status: string; tokensUsed?: number; tokenBudget?: number | null; timeUsedSeconds?: number } | null;
}

export class CodexSessionHandle implements AdapterSessionHandle {
  private readonly listeners = new Set<(event: NormalizedAdapterEvent) => void>();
  private readonly earlyBuffer: NormalizedAdapterEvent[] = [];
  private readonly rpc: StdioJsonRpcClient;
  private readonly pendingApprovals = new Map<string, PendingCodexApproval>();
  private readonly activeBackgroundProcessIds = new Map<string, string>();
  private _nativeSessionId: string | null = null;
  private currentTurnId: string | null = null;
  private currentNativeTurnId: string | null = null;
  private interruptedNativeTurnId: string | null = null;
  private lastLocalTurnId: string | null = null;
  private pendingEarlyInterrupt = false;
  private activeModel: string | null = null;
  private confirmedSessionModel: string | null = null;
  private usedPlanMode = false;
  private activeEffort: ReasoningEffort | null = null;
  private activePermissionMode: PermissionMode;
  private activeServiceTier: 'default' | 'fast';
  private assistantAccum = '';
  private thinkingAccum = '';
  private readonly accountGeneration: number | undefined;
  private readonly initialConfigFingerprint: string | null;
  private dispatching = 0;
  private readonly isUsingAccount = () => this.dispatching > 0 || this.currentTurnId !== null;

  constructor(
    child: ReturnType<typeof spawnCliProcess>,
    private readonly config: AdapterSessionConfig,
    defaultServiceTier: 'default' | 'fast' = 'default',
    private readonly account?: ReturnType<typeof codexAccountState>,
    private readonly codexHomeDir?: string,
  ) {
    this.accountGeneration = account?.generation;
    this.initialConfigFingerprint = codexHomeDir ? fingerprintCodexHomeConfig(codexHomeDir) : null;
    account?.sessions.add(this.isUsingAccount);
    this.activeModel = config.model ?? null;
    this.activeEffort = config.reasoningEffort ?? null;
    this.activePermissionMode = config.permissionMode;
    this.activeServiceTier = defaultServiceTier;

    this.rpc = new StdioJsonRpcClient(child, {
      onNotification: (method, params) => this.handleNotification(method, params),
      onServerRequest: (req) => this.handleServerRequest(req),
      onDiagnostic: (stream, message) =>
        this.emit({ type: 'diagnostic.log', level: 'info', stream, message }),
      onExit: (code, signal, stderrHint) => {
        this.account?.sessions.delete(this.isUsingAccount);
        this.pendingApprovals.clear();
        this.activeBackgroundProcessIds.clear();
        if (this.currentTurnId) {
          const turnId = this.currentTurnId;
          this.currentTurnId = null;
          this.currentNativeTurnId = null;
          this.pendingEarlyInterrupt = false;
          if (this.thinkingAccum) {
            const text = this.thinkingAccum;
            this.thinkingAccum = '';
            this.emit({ type: 'thinking.completed', turnId, text });
          }
          if (this.assistantAccum) {
            const text = this.assistantAccum;
            this.assistantAccum = '';
            this.emit({ type: 'message.assistant.completed', turnId, text });
          }
          const message = `Codex app-server exited unexpectedly (code=${code}, signal=${signal})${stderrHint ?? ''}`;
          this.emit({
            type: 'turn.failed',
            turnId,
            message,
            code: classifyCodexError(message),
          });
        }
      },
    });
  }

  get nativeSessionId(): string | null {
    return this._nativeSessionId;
  }

  get pluginMcpAvailable(): boolean { return Boolean(this.config.pluginMcp); }

  isReusable(): boolean {
    if (this.account?.generation !== this.accountGeneration) return false;
    if (this.codexHomeDir && this.initialConfigFingerprint !== null) {
      if (fingerprintCodexHomeConfig(this.codexHomeDir) !== this.initialConfigFingerprint) {
        return false;
      }
    }
    return true;
  }

  private assertAccountCurrent(): void {
    if (this.account) assertCodexAccountReady(this.account);
    if (this.account?.generation !== this.accountGeneration) {
      throw new CodexAccountConflict('Codex 账号已变更，请重新连接会话。');
    }
  }

  async initialize(): Promise<void> {
    await this.rpc.request('initialize', {
      clientInfo: { name: 'harnessmate-desktop', version: '0.3.0' },
      capabilities: {
        experimentalApi: true,
        optOutNotificationMethods: ['turn/diff/updated'],
      },
    });
    this.rpc.notify('initialized');

    if (this.config.strictReadOnly) {
      // No MCP helper processes can be trusted to honor the CLI sandbox.
      // Verify the effective app-server configuration, not just our override.
      // Codex 0.147+ may still list explicitly disabled stubs with serverInfo: null, tools: {}, resources: [].
      const mcp = await this.rpc.request<{
        data?: Array<{
          serverInfo?: unknown;
          tools?: Record<string, unknown>;
          resources?: unknown[];
          resourceTemplates?: unknown[];
        }>;
        nextCursor?: string | null;
      }>('mcpServerStatus/list', { limit: 50 }, 8_000);
      const isInactiveDisabledStub = (entry: unknown): boolean => {
        if (!entry || typeof entry !== 'object') return false;
        const rec = entry as Record<string, unknown>;
        if (rec.serverInfo !== null) return false;
        if (!rec.tools || typeof rec.tools !== 'object' || Object.keys(rec.tools as Record<string, unknown>).length > 0) return false;
        if (Array.isArray(rec.resources) && rec.resources.length > 0) return false;
        if (Array.isArray(rec.resourceTemplates) && rec.resourceTemplates.length > 0) return false;
        return true;
      };
      const activeServers = Array.isArray(mcp?.data) ? mcp.data.filter((item) => !isInactiveDisabledStub(item)) : null;
      if (!activeServers || activeServers.length !== 0 || mcp?.nextCursor) {
        throw new Error('Codex 无法确认只读委派已禁用全部 MCP；未启动会话');
      }
    }
    const { approvalPolicy, sandbox } = mapPermissionModeToCodex(this.activePermissionMode, this.config.strictReadOnly);

    let resumedOk = false;
    if (this.config.nativeSessionId) {
      try {
        const resumed = (await this.rpc.request('thread/resume', {
          threadId: this.config.nativeSessionId,
          cwd: this.config.cwd,
          excludeTurns: true,
          ...(this.config.nativeHistoryPath && getCodexRolloutStore(this.config.nativeHistoryPath)?.archived
            && fs.existsSync(this.config.nativeHistoryPath) ? { path: this.config.nativeHistoryPath } : {}),
          model: this.activeModel,
          approvalPolicy,
          sandbox,
        })) as { thread?: { id?: string; model?: string }; threadId?: string; model?: string };
        this._nativeSessionId = resumed?.thread?.id ?? resumed?.threadId ?? this.config.nativeSessionId;
        const confirmedModel = resumed?.model ?? resumed?.thread?.model ?? this.activeModel;
        this.confirmedSessionModel = confirmedModel;
        if (confirmedModel) {
          this.emit({ type: 'model.confirmed', actualModel: confirmedModel });
        }
        resumedOk = true;
      } catch (err) {
        const errMessage = err instanceof Error ? err.message : String(err);
        const errCode = err instanceof JsonRpcResponseError ? err.code : undefined;
        const classified = classifyCodexError(errMessage, errCode);
        if (classified === 'native_thread_in_use') {
          const lockErr = new Error(`E_NATIVE_THREAD_IN_USE: ${errMessage}`) as Error & { code?: string };
          lockErr.code = 'E_NATIVE_THREAD_IN_USE';
          throw lockErr;
        }
        if (this.config.requireNativeResume) {
          if (err instanceof Error) {
            (err as Error & { code?: string }).code ??= classified;
          }
          throw err;
        }
        this.emit({
          type: 'diagnostic.log',
          level: 'warn',
          stream: 'protocol',
          message: `Codex thread/resume fallback to thread/start: ${errMessage}`,
        });
      }
    }

    if (!resumedOk) {
      const startParams: Record<string, unknown> = {
        cwd: this.config.cwd,
        model: this.activeModel,
        approvalPolicy,
        sandbox,
      };
      if (this.activeServiceTier !== 'default') {
        startParams.serviceTier = this.activeServiceTier;
      }
      const devInstructions: string[] = [];
      if (this.config.handoffContinuity) {
        devInstructions.push(handoffContinuityNotice);
        this.config.onContinuityNotice?.('developer_instructions', handoffContinuityNotice);
      }
      if (this.config.pluginMcp && !this.config.strictReadOnly) {
        devInstructions.push(CODEX_PLUGIN_MCP_GUIDANCE);
      }
      if (devInstructions.length > 0) {
        startParams.developerInstructions = devInstructions.join('\n\n');
      }
      const started = (await this.rpc.request('thread/start', startParams)) as {
        thread?: { id?: string; model?: string };
        threadId?: string;
        model?: string;
      };
      this._nativeSessionId = started?.thread?.id ?? started?.threadId ?? null;
      const confirmedModel = started?.model ?? started?.thread?.model ?? this.activeModel;
      this.confirmedSessionModel = confirmedModel;
      if (confirmedModel) {
        this.emit({ type: 'model.confirmed', actualModel: confirmedModel });
      }
    }

    if (this._nativeSessionId) {
      this.emit({ type: 'native_session_ready', nativeSessionId: this._nativeSessionId });
    }
  }

  async injectContext(payload: import('./types.js').ContextSyncPayload): Promise<import('@harnessmate/protocol').ContextInjectionDriver> {
    this.assertAccountCurrent();
    if (!this._nativeSessionId || payload.portableItems.length === 0) {
      return 'prompt_envelope';
    }
    payload.onDispatch?.('codex_inject_items', payload.portableItems);
    try {
      await this.rpc.request(
        'thread/inject_items',
        {
          threadId: this._nativeSessionId,
          items: payload.portableItems,
        },
        10_000,
      );
      this.emit({
        type: 'diagnostic.log',
        level: 'info',
        stream: 'protocol',
        message: `Codex native thread/inject_items succeeded (${payload.portableItems.length} items)`,
      });
      return 'codex_inject_items';
    } catch (err) {
      this.emit({
        type: 'diagnostic.log',
        level: 'warn',
        stream: 'protocol',
        message: `Codex thread/inject_items unavailable, falling back to envelope: ${err instanceof Error ? err.message : String(err)}`,
      });
      return 'prompt_envelope';
    }
  }

  async listSkills(): Promise<NativeSkill[]> {
    const result = await this.rpc.request<{ data?: Array<{ skills?: NativeSkill[] }> }>(
      'skills/list', { cwds: [this.config.cwd], forceReload: true }, 15_000);
    return (result.data ?? []).flatMap((entry) => entry.skills ?? []);
  }

  async steerTurn(input: string | { text: string; turnId?: string }): Promise<void> {
    const threadId = this._nativeSessionId;
    if (!threadId) throw new Error('Codex thread is not initialized');
    const text = typeof input === 'string' ? input : input.text;
    const nativeTurnId = this.currentNativeTurnId;
    if (!nativeTurnId) throw new Error('No active Codex turn to steer');
    if (typeof input === 'object' && input.turnId && input.turnId !== this.currentTurnId) {
      throw new Error('The active Codex turn changed before steering');
    }
    await this.rpc.request(
      'turn/steer',
      {
        threadId,
        expectedTurnId: nativeTurnId,
        input: [{ type: 'text', text, text_elements: [] }],
      },
      15_000,
    );
  }

  async forkNativeSession(lastTurnId?: string): Promise<{ nativeSessionId: string }> {
    const threadId = this._nativeSessionId;
    if (!threadId) throw new Error('Codex thread is not initialized');
    const result = (await this.rpc.request(
      'thread/fork',
      { threadId, cwd: this.config.cwd, excludeTurns: true, ...(lastTurnId ? { lastTurnId } : {}) },
      15_000,
    )) as { thread?: { id?: string }; threadId?: string };
    const forkedId = result?.thread?.id ?? result?.threadId;
    if (!forkedId) {
      throw new Error('Codex thread/fork did not return a new thread ID');
    }
    return { nativeSessionId: forkedId };
  }

  forkThread(): Promise<{ nativeSessionId: string }> {
    return this.forkNativeSession();
  }

  async rollbackNativeSession(numTurns = 1): Promise<void> {
    const threadId = this._nativeSessionId;
    if (!threadId) throw new Error('Codex thread is not initialized');
    if (!Number.isSafeInteger(numTurns) || numTurns < 1) throw new Error('Invalid Codex rollback count');
    try {
      await this.rpc.request('thread/rollback', { threadId, numTurns }, 15_000);
      return;
    } catch (error) {
      if (!(error instanceof JsonRpcResponseError) || error.code !== -32601) throw error;
    }

    let cursor: string | undefined;
    let remaining = numTurns;
    const seenCursors = new Set<string>();
    while (remaining > 0) {
      const page = await this.rpc.request<{ data: Array<{ id: string }>; nextCursor?: string | null }>(
        'thread/turns/list',
        { threadId, cursor, limit: Math.min(remaining, 100), sortDirection: 'desc', itemsView: 'notLoaded' },
        15_000,
      );
      const target = page.data[remaining - 1];
      if (target?.id) {
        await this.rpc.request('thread/revert', { threadId, beforeTurnId: target.id }, 15_000);
        return;
      }
      remaining -= page.data.length;
      if (!page.nextCursor || !page.data.length || seenCursors.has(page.nextCursor)) break;
      cursor = page.nextCursor;
      seenCursors.add(cursor);
    }
    throw new Error('Codex could not locate the requested turn in its stored history');
  }

  rollbackThread(numTurns = 1): Promise<void> {
    return this.rollbackNativeSession(numTurns);
  }

  setServiceTier(tier: 'default' | 'fast'): void {
    this.activeServiceTier = tier;
  }

  async runNativeCommand(command: string, args: string): Promise<string> {
    this.assertAccountCurrent();
    const threadId = this._nativeSessionId;
    if (!threadId) throw new Error('Codex thread is not initialized');
    switch (command) {
      case 'compact': {
        await this.rpc.request('thread/compact/start', { threadId }, 20_000);
        return 'Started Codex thread compaction';
      }
      case 'skills': {
        const skills = await this.listSkills();
        return skills.map((s) => (s.description ? `${s.name}: ${s.description}` : s.name)).join('\n') || 'No skills available';
      }
      case 'steer': {
        await this.steerTurn(args);
        return 'Steered active Codex turn';
      }
      case 'fork': {
        const forked = await this.forkNativeSession(args || undefined);
        return forked.nativeSessionId;
      }
      case 'rollback': {
        const parsed = Number.parseInt(args.trim() || '1', 10);
        const numTurns = Number.isFinite(parsed) && parsed > 0 ? parsed : 1;
        await this.rollbackNativeSession(numTurns);
        return `Rolled back ${numTurns} turn(s)`;
      }
      case 'goal': {
        if (args === 'clear') {
          await this.rpc.request('thread/goal/clear', { threadId }, 15_000);
          this.emitGoal(null);
          return '已清除 Codex 目标';
        }
        const result = !args || args === 'status'
          ? await this.rpc.request<CodexGoalResult>('thread/goal/get', { threadId }, 15_000)
          : await this.rpc.request<CodexGoalResult>('thread/goal/set', {
              threadId,
              ...(args === 'pause' ? { status: 'paused' }
                : args === 'resume' ? { status: 'active' }
                  : { objective: args, status: 'active' }),
            }, 15_000);
        this.emitGoal(result.goal);
        if (!result.goal) return '当前没有 Codex 目标';
        const { objective, status, tokensUsed, tokenBudget } = result.goal;
        return `${objective}\n状态 ${status}${tokensUsed !== undefined ? ` · ${tokensUsed}${tokenBudget ? ` / ${tokenBudget}` : ''} tokens` : ''}`;
      }
      default:
        throw new Error(`Unsupported Codex native command: ${command}`);
    }
  }

  async updateConfig(
    patch: Partial<AdapterSessionConfig> & { serviceTier?: 'default' | 'fast' },
  ): Promise<void> {
    if (patch.model !== undefined) this.activeModel = patch.model;
    if (patch.reasoningEffort !== undefined) this.activeEffort = patch.reasoningEffort;
    if (patch.permissionMode !== undefined) this.activePermissionMode = patch.permissionMode;
    if (patch.serviceTier !== undefined) this.activeServiceTier = patch.serviceTier;
    this.emit({
      type: 'config.confirmed',
      model: this.activeModel ?? null,
      thoughtLevel: this.activeEffort ?? null,
      modeId: this.activePermissionMode,
      permissionEnforcement: 'native',
    });
  }

  syncPermissionMode(mode: PermissionMode): void {
    this.activePermissionMode = mode;
  }

  acquireTurnDispatch(): () => void {
    this.assertAccountCurrent();
    this.dispatching++;
    return () => { this.dispatching--; };
  }

  async sendTurn(input: TurnInput): Promise<{ driverUsed?: import('@harnessmate/protocol').ContextInjectionDriver }> {
    const release = this.acquireTurnDispatch();
    try {
      return await this.dispatchTurn(input);
    } finally {
      release();
    }
  }

  private async dispatchTurn(input: TurnInput): Promise<{ driverUsed?: import('@harnessmate/protocol').ContextInjectionDriver }> {
    if (!this._nativeSessionId) {
      throw new Error('Codex thread is not initialized');
    }
    if (input.cliCommand?.startsWith('/review ')) {
      const target = CodexReviewTargetSchema.parse(JSON.parse(input.cliCommand.slice('/review '.length)));
      this.currentTurnId = input.turnId;
      this.currentNativeTurnId = null;
      this.pendingEarlyInterrupt = false;
      this.assistantAccum = '';
      this.thinkingAccum = '';
      this.emit({ type: 'turn.started', turnId: input.turnId });
      try {
        const result = await this.rpc.request<{ turn: { id: string } }>('review/start', {
          threadId: this._nativeSessionId, delivery: 'inline', target,
        });
        await this.acceptNativeTurnId(input.turnId, result.turn.id);
        return {};
      } catch (error) {
        this.currentTurnId = null;
        this.currentNativeTurnId = null;
        this.pendingEarlyInterrupt = false;
        throw error;
      }
    }
    this.pendingEarlyInterrupt = false;
    if (input.cliCommand === '/compact') {
      this.currentTurnId = input.turnId;
      this.currentNativeTurnId = null;
      this.assistantAccum = '';
      this.thinkingAccum = '';
      try {
        await this.rpc.request('thread/compact/start', { threadId: this._nativeSessionId }, 20_000);
      } catch (err) {
        this.currentTurnId = null;
        this.currentNativeTurnId = null;
        throw err;
      }
      return {};
    }
    this.currentNativeTurnId = null;
    this.assistantAccum = '';
    this.thinkingAccum = '';
    this.emit({ type: 'turn.started', turnId: input.turnId });

    const effectiveModel = input.model !== undefined ? input.model : this.activeModel;
    const effectiveEffort =
      input.reasoningEffort !== undefined ? input.reasoningEffort : this.activeEffort;
    const effectiveMode = this.config.strictReadOnly ? 'plan' : (input.permissionMode ?? this.activePermissionMode);
    const rawServiceTier = input.turnOptions?.serviceTier;
    const explicitServiceTier =
      rawServiceTier === 'fast' || rawServiceTier === 'default' ? rawServiceTier : undefined;
    const effectiveServiceTier = explicitServiceTier ?? this.activeServiceTier;

    const skillInput = input.nativeSkill;
    const basePromptText = buildPromptWithFileAttachments(
      skillInput ? `$${skillInput.name} ${input.text}`.trim() : input.text, input.attachments);
    const promptText = input.contextSync
      ? `${input.contextSync.deltaMarkdown}\n\n---\n\n${basePromptText}`
      : basePromptText;
    const userInput: Array<Record<string, unknown>> = [
      { type: 'text', text: promptText, text_elements: [] },
    ];
    if (skillInput) userInput.push({ type: 'skill', ...skillInput });
    for (const att of input.attachments ?? []) {
      if (att.kind === 'image' && att.path) {
        userInput.push({ type: 'localImage', path: att.path });
      } else if (att.kind === 'file_ref' && att.path) {
        userInput.push({ type: 'mention', name: att.name, path: att.path });
      }
    }

    const { approvalPolicy, sandbox } = mapPermissionModeToCodex(effectiveMode, this.config.strictReadOnly);

    const turnParams: Record<string, unknown> = {
      threadId: this._nativeSessionId,
      input: userInput,
      cwd: this.config.cwd,
      approvalPolicy,
      sandboxPolicy: sandbox === 'read-only'
        ? { type: 'readOnly', networkAccess: false }
        : { type: 'workspaceWrite', writableRoots: [], networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false },
    };
    if (effectiveModel) turnParams.model = effectiveModel;
    if (effectiveEffort && effectiveEffort !== 'disabled') turnParams.effort = effectiveEffort;
    if (effectiveServiceTier === 'fast') {
      turnParams.serviceTier = 'fast';
    } else if (explicitServiceTier === 'default') {
      // Explicitly override config.toml (e.g. service_tier = "priority") or a prior fast turn.
      turnParams.serviceTierForTurn = 'default';
    }
    if (effectiveMode === 'plan' || this.usedPlanMode) {
      const mode = effectiveMode === 'plan' ? 'plan' : 'default';
      const result = await this.rpc.request<{ data?: Array<{
        mode: string; model?: string | null; reasoning_effort?: string | null;
      }> }>('collaborationMode/list', {}, 12_000);
      const preset = result.data?.find((entry) => entry.mode === mode);
      const model = effectiveModel || this.confirmedSessionModel || preset?.model;
      if (!model) throw new Error('无法确定 Codex 模型，请先使用 /model 选择模型');
      turnParams.collaborationMode = {
        mode,
        settings: {
          model,
          reasoning_effort: effectiveEffort && effectiveEffort !== 'disabled' ? effectiveEffort : preset?.reasoning_effort ?? null,
          developer_instructions: null,
        },
      };
    }

    this.currentTurnId = input.turnId;
    let res: { turn?: { id?: string; model?: string }; turnId?: string } | undefined;
    try {
      if (input.contextSync) input.contextSync.onDispatch?.('prompt_envelope', input.contextSync.deltaMarkdown);
      res = await this.rpc.request('turn/start', turnParams);
    } catch (err) {
      this.currentTurnId = null;
      this.currentNativeTurnId = null;
      this.pendingEarlyInterrupt = false;
      if (err instanceof Error) {
        const rawCode = err instanceof JsonRpcResponseError ? err.code : undefined;
        const classified = classifyCodexError(err.message, rawCode);
        (err as Error & { code?: string }).code ??= classified;
        if (classified === 'invalid_encrypted_content') {
          const wrapped = new Error(formatCodexErrorMessage(err.message, classified)) as Error & { code?: string };
          wrapped.code = classified;
          throw wrapped;
        }
      }
      throw err;
    }
    const returnedTurnId = res?.turn?.id ?? res?.turnId;
    this.usedPlanMode = effectiveMode === 'plan';
    if (returnedTurnId && await this.acceptNativeTurnId(input.turnId, returnedTurnId)) {
      return { driverUsed: input.contextSync ? 'prompt_envelope' : undefined };
    }
    const confirmed = res?.turn?.model ?? effectiveModel;
    if (confirmed) {
      this.emit({ type: 'model.confirmed', actualModel: confirmed });
    }
    return { driverUsed: input.contextSync ? 'prompt_envelope' : undefined };
  }

  private async acceptNativeTurnId(localTurnId: string, nativeTurnId: string): Promise<boolean> {
    if (this.pendingEarlyInterrupt) {
      this.pendingEarlyInterrupt = false;
      await this.dispatchTurnInterrupt(nativeTurnId);
      return true;
    }
    if (this.currentTurnId === localTurnId) this.currentNativeTurnId ??= nativeTurnId;
    return false;
  }

  private emitActivity(kind: 'plan' | 'review', title: string, text: string,
    status: 'running' | 'completed', payload: Record<string, unknown>): void {
    const turnId = this.currentTurnId;
    if (!turnId) return;
    this.emit({ type: 'turn_block.ext', turnId, itemId: `${turnId}:codex:${kind}`,
      blockType: `ext:codex.${kind}`, title, fallbackSummary: text.slice(0, 32_000), status,
      payload: { ...payload, nativeThreadId: this._nativeSessionId } });
  }

  private emitGoal(goal: CodexGoalResult['goal']): void {
    const threadId = this._nativeSessionId;
    if (!threadId) return;
    const value = goal && typeof goal.objective === 'string'
      ? { objective: goal.objective.slice(0, 4000), status: String(goal.status),
        tokensUsed: goal.tokensUsed, tokenBudget: goal.tokenBudget, timeUsedSeconds: goal.timeUsedSeconds }
      : null;
    this.emit({ type: 'turn_block.ext', turnId: this.currentTurnId ?? this.lastLocalTurnId ?? `codex_${threadId}`,
      itemId: `codex:${threadId}:goal`, blockType: 'ext:codex.goal', title: 'Codex 目标',
      fallbackSummary: value?.objective ?? '当前没有 Codex 目标', payload: { nativeThreadId: threadId, goal: value } });
  }

  private async terminateBackgroundProcesses(): Promise<void> {
    const threadId = this._nativeSessionId;
    if (!threadId) return;
    const processIds = new Set(this.activeBackgroundProcessIds.values());
    let cursor: string | undefined;
    const seenCursors = new Set<string>();
    try {
      do {
        const page = await this.rpc.request<{ data: Array<{ processId: string }>; nextCursor?: string | null }>(
          'thread/backgroundTerminals/list', { threadId, cursor, limit: 100 }, 1500);
        for (const { processId } of page.data) {
          if (processId) processIds.add(processId);
        }
        cursor = page.nextCursor ?? undefined;
        if (!cursor || seenCursors.has(cursor)) break;
        seenCursors.add(cursor);
      } while (cursor);
    } catch (error) {
      if (!(error instanceof JsonRpcResponseError) || error.code !== -32601) {
        this.emit({ type: 'diagnostic.log', level: 'warn', stream: 'protocol',
          message: `Codex could not list background terminals: ${String(error)}` });
      }
    }
    await Promise.all([...processIds].map(async processId => {
      try {
        await this.rpc.request('thread/backgroundTerminals/terminate', { threadId, processId }, 1500);
      } catch (error) {
        this.emit({ type: 'diagnostic.log', level: 'warn', stream: 'protocol',
          message: `Codex could not terminate background process ${processId}: ${String(error)}` });
      }
    }));
  }

  private async dispatchTurnInterrupt(nativeTurnId: string): Promise<void> {
    if (!this._nativeSessionId) return;
    this.interruptedNativeTurnId = nativeTurnId;
    await Promise.all([
      this.rpc
        .request('turn/interrupt', { threadId: this._nativeSessionId, turnId: nativeTurnId }, 5000)
        .catch((err) => {
          this.emit({
            type: 'diagnostic.log',
            level: 'warn',
            stream: 'protocol',
            message: `turn/interrupt error: ${err instanceof Error ? err.message : String(err)}`,
          });
        }),
      this.terminateBackgroundProcesses(),
    ]);
  }

  async interrupt(): Promise<void> {
    if (!this._nativeSessionId) return;
    if (this.currentNativeTurnId) {
      await this.dispatchTurnInterrupt(this.currentNativeTurnId);
    } else if (this.currentTurnId) {
      this.pendingEarlyInterrupt = true;
      await this.terminateBackgroundProcesses();
    } else {
      await this.terminateBackgroundProcesses();
    }
    if (this.currentTurnId) {
      const cancelledId = this.currentTurnId;
      this.currentTurnId = null;
      this.emit({ type: 'turn.cancelled', turnId: cancelledId });
    }
  }

  async resolveApproval(nativeRequestId: string, decision: ApprovalDecision): Promise<void> {
    const pending = this.pendingApprovals.get(nativeRequestId);
    if (!pending) throw new Error('The Codex request is no longer pending');
    if (pending.question) {
      if (decision !== 'deny') throw new Error('Codex requires a user answer');
      this.respondToRequest(nativeRequestId, pending, pending.question.declined);
      return;
    }
    if (pending.elicitationConfirm) {
      this.respondToRequest(
        nativeRequestId,
        pending,
        decision === 'deny' ? { action: 'decline', content: null } : { action: 'accept', content: {} },
      );
      return;
    }
    if (pending.permissions) {
      this.respondToRequest(nativeRequestId, pending, {
        permissions: decision === 'deny' ? {} : pending.permissions,
        scope: 'turn',
      });
      return;
    }

    const legacy = pending.method === 'execCommandApproval' || pending.method === 'applyPatchApproval';
    const decisions = legacy
      ? { allow_once: 'approved', allow_session: 'approved_for_session', deny: 'denied' }
      : { allow_once: 'accept', allow_session: 'acceptForSession', deny: 'decline' };

    this.respondToRequest(nativeRequestId, pending, { decision: decisions[decision] ?? decisions.deny });
  }

  async resolveQuestion(nativeRequestId: string, answer: { selectedOptionIds?: string[]; freeText?: string }): Promise<void> {
    const pending = this.pendingApprovals.get(nativeRequestId);
    if (!pending?.question) throw new Error('The Codex question is no longer pending');
    const question = pending.question;
    const selected = (answer.selectedOptionIds ?? []).map(id => /^\d+$/.test(id) ? question.options[Number(id)] : undefined);
    const answers = question.allowFreeText && answer.freeText?.trim() ? [answer.freeText] : selected;
    if (answers.length !== 1 || answers.some(value => !value)) throw new Error('Invalid Codex answer');
    question.accept(answers[0]!);
  }

  private respondToRequest(nativeRequestId: string, pending: PendingCodexApproval, result: unknown): void {
    if (!this.rpc.respond(pending.rpcId, result)) throw new Error('Codex request transport is closed');
    this.pendingApprovals.delete(nativeRequestId);
  }

  async dispose(): Promise<void> {
    this.pendingApprovals.clear();
    this.activeBackgroundProcessIds.clear();
    this.pendingEarlyInterrupt = false;
    try {
      await this.rpc.dispose();
    } finally {
      this.account?.sessions.delete(this.isUsingAccount);
    }
  }

  onEvent(listener: (event: NormalizedAdapterEvent) => void): () => void {
    this.listeners.add(listener);
    if (this.earlyBuffer.length > 0) {
      const queued = this.earlyBuffer.splice(0, this.earlyBuffer.length);
      for (const ev of queued) {
        listener(ev);
      }
    }
    return () => this.listeners.delete(listener);
  }

  private emit(event: NormalizedAdapterEvent): void {
    if (this.listeners.size === 0) {
      this.earlyBuffer.push(event);
      return;
    }
    for (const listener of this.listeners) {
      listener(event);
    }
  }

  private askQuestions(req: JsonRpcServerRequest, turnId: string, nativeRequestId: string,
    prompts: CodexPrompt[], complete: (answers: Record<string, string>) => unknown, declined: unknown): void {
    const answers: Record<string, string> = Object.create(null);
    const publish = (index: number) => {
      const prompt = prompts[index]!;
      const id = `${nativeRequestId}_${index}`;
      const pending: PendingCodexApproval = {
        rpcId: req.id, method: req.method,
        question: { options: prompt.options.map(option => option.label), allowFreeText: prompt.allowFreeText, declined,
          accept: answer => {
            answers[prompt.id] = answer;
            if (index === prompts.length - 1) {
              this.respondToRequest(id, pending, complete(answers));
            } else {
              this.pendingApprovals.delete(id);
              publish(index + 1);
            }
          } },
      };
      this.pendingApprovals.set(id, pending);
      const title = prompts.length > 1 ? `${index + 1}/${prompts.length} · ${prompt.title}` : prompt.title;
      this.emit({ type: 'approval.requested', turnId, nativeRequestId: id, kind: 'user_question',
        toolName: 'Codex', toolKind: 'other', summary: title, input: {}, riskLevel: 'low',
        supportedDecisions: ['allow_once', 'deny'], questionSpec: {
          question: title, selectionMode: prompt.options.length ? 'single' : 'free_text',
          allowFreeText: prompt.allowFreeText, options: prompt.options.map((option, optionIndex) => ({
            id: String(optionIndex), ...option,
          })),
        } });
    };
    publish(0);
  }

  private handleServerRequest(req: JsonRpcServerRequest): void {
    if (this.config.strictReadOnly) {
      this.rpc.respondError(req.id, -32600, 'Read-only delegations cannot approve interactive requests');
      return;
    }
    const turnId = this.currentTurnId;
    const nativeRequestId = `codex_req_${typeof req.id}_${String(req.id)}`;
    const params = (req.params ?? {}) as Record<string, unknown>;
    if (!turnId || (params.threadId && params.threadId !== this._nativeSessionId) ||
      (this.currentNativeTurnId && params.turnId && params.turnId !== this.currentNativeTurnId)) {
      this.rpc.respondError(req.id, -32600, 'Codex request is outside the active turn');
      return;
    }

    if (
      req.method === 'item/commandExecution/requestApproval' ||
      req.method === 'execCommandApproval'
    ) {
      const cmd =
        (typeof params.command === 'string'
          ? params.command
          : Array.isArray(params.command)
            ? params.command.join(' ')
            : undefined) ??
        (typeof params.parsedCmd === 'string' ? params.parsedCmd : 'Shell command');

      this.pendingApprovals.set(nativeRequestId, { rpcId: req.id, method: req.method });
      this.emit({
        type: 'approval.requested',
        turnId,
        nativeRequestId,
        toolName: 'CommandExecution',
        toolKind: 'shell',
        summary: `Run shell command: ${cmd}`,
        input: params,
        riskLevel: classifyCommandRisk(cmd),
      });
      return;
    }

    if (
      req.method === 'item/fileChange/requestApproval' ||
      req.method === 'applyPatchApproval'
    ) {
      const reason = typeof params.reason === 'string' ? params.reason : 'Modify workspace files';
      const rawPatch = typeof params.patch === 'string' ? params.patch : undefined;
      const diffPreview = rawPatch
        ? normalizeCodexPatchDiff(rawPatch, typeof params.path === 'string' ? params.path : undefined)
        : undefined;
      this.pendingApprovals.set(nativeRequestId, { rpcId: req.id, method: req.method });
      this.emit({
        type: 'approval.requested',
        turnId,
        nativeRequestId,
        toolName: 'FileChange',
        toolKind: 'file_edit',
        summary: reason,
        input: params,
        diffPreview,
        riskLevel: 'medium',
      });
      return;
    }

    if (req.method === 'item/permissions/requestApproval') {
      const permissions = params.permissions;
      if (!permissions || typeof permissions !== 'object' || Array.isArray(permissions)) {
        this.rpc.respondError(req.id, -32602, 'Codex permissions are missing');
        return;
      }
      this.pendingApprovals.set(nativeRequestId, { rpcId: req.id, method: req.method, permissions: permissions as Record<string, unknown> });
      this.emit({
        type: 'approval.requested',
        turnId,
        nativeRequestId,
        toolName: 'Permissions',
        toolKind: 'other',
        summary: typeof params.reason === 'string' ? params.reason : 'Additional permissions requested',
        input: params,
        riskLevel: 'high',
        supportedDecisions: ['allow_once', 'deny'],
      });
      return;
    }

    if (req.method === 'item/tool/requestUserInput') {
      const questions = Array.isArray(params.questions) ? params.questions : [];
      const prompts: CodexPrompt[] = questions.flatMap(question => {
        if (typeof question?.id !== 'string' || typeof question.question !== 'string' || !question.question || question.isSecret) return [];
        const options = Array.isArray(question.options) ? question.options.flatMap((option: { label?: unknown; description?: unknown }) =>
          typeof option?.label === 'string' ? [{ label: option.label, description: typeof option.description === 'string' ? option.description : undefined }] : []) : [];
        return [{ id: question.id, title: question.question, options, allowFreeText: !options.length || question.isOther === true }];
      });
      if (!prompts.length || prompts.length > 3 || prompts.length !== questions.length ||
        new Set(prompts.map(prompt => prompt.id)).size !== prompts.length) {
        this.rpc.respond(req.id, { answers: {} });
        return;
      }
      this.askQuestions(req, turnId, nativeRequestId, prompts, answers => ({
        answers: Object.fromEntries(Object.entries(answers).map(([id, answer]) => [id, { answers: [answer] }])),
      }), { answers: {} });
      return;
    }

    if (req.method === 'mcpServer/elicitation/request') {
      const declined = { action: 'decline', content: null };
      const serverName = typeof params.serverName === 'string' && params.serverName.trim() ? params.serverName.trim() : 'MCP';
      const mode = typeof params.mode === 'string' ? params.mode : '';
      const message = typeof params.message === 'string' && params.message.trim()
        ? params.message.slice(0, 2000)
        : `MCP 工具调用请求审批（${serverName}）`;
      const isFormMode = mode === 'form' || mode === 'openai/form' || mode === 'openaiForm';
      const schema = params.requestedSchema as {
        type?: string;
        properties?: Record<string, {
          type?: string;
          title?: string;
          description?: string;
          format?: string;
          enum?: string[];
          oneOf?: Array<{ const?: string; title?: string }>;
        }>;
      } | undefined;
      const entries = Object.entries(schema?.properties ?? {});

      // Empty-property confirmation / MCP tool approval prompt (e.g. codex-cli 0.180+ on-request MCP approval)
      if (isFormMode && entries.length === 0) {
        this.pendingApprovals.set(nativeRequestId, {
          rpcId: req.id,
          method: req.method,
          elicitationConfirm: true,
        });
        this.emit({
          type: 'approval.requested',
          turnId,
          nativeRequestId,
          kind: 'mcp_tool_approval',
          toolName: serverName,
          toolKind: 'mcp',
          summary: message,
          input: params,
          riskLevel: 'medium',
          supportedDecisions: ['allow_once', 'deny'],
        });
        return;
      }

      // Elementary form fields (string, boolean, number/integer, or enum) routed via askQuestions
      const supported = isFormMode && schema?.type === 'object' && entries.length > 0 && entries.length <= 8 &&
        entries.every(([name, field]) => {
          if (!field || typeof field !== 'object') return false;
          if (/(password|secret|token|credential)/i.test(name)) return false;
          const t = field.type;
          if (t === 'string') {
            if (field.format) return false;
            if (field.enum !== undefined) {
              return Array.isArray(field.enum) && field.enum.length > 0 && field.enum.every(value => typeof value === 'string' && value);
            }
            return true;
          }
          return t === 'boolean' || t === 'number' || t === 'integer';
        });
      if (!supported) {
        this.emit({
          type: 'diagnostic.log',
          level: 'warn',
          stream: 'protocol',
          message: `Declined unsupported Codex mcpServer/elicitation/request (server=${serverName}, mode=${mode || 'unknown'}, fields=${entries.length})`,
        });
        this.rpc.respond(req.id, declined);
        return;
      }
      this.askQuestions(
        req,
        turnId,
        nativeRequestId,
        entries.map(([id, field]) => {
          const enumOptions = Array.isArray(field.enum)
            ? field.enum.map(label => ({ label }))
            : Array.isArray(field.oneOf)
              ? field.oneOf.flatMap(opt => typeof opt?.const === 'string' ? [{ label: opt.const, description: opt.title }] : [])
              : field.type === 'boolean'
                ? [{ label: 'true' }, { label: 'false' }]
                : [];
          return {
            id,
            title: `${message}\n${typeof field.title === 'string' ? field.title : id}`,
            allowFreeText: enumOptions.length === 0,
            options: enumOptions,
          };
        }),
        answers => {
          const coerced: Record<string, unknown> = {};
          for (const [id, field] of entries) {
            const rawVal = answers[id];
            if (field.type === 'boolean') {
              coerced[id] = rawVal === 'true';
            } else if (field.type === 'number' || field.type === 'integer') {
              const num = Number(rawVal);
              coerced[id] = Number.isFinite(num) ? (field.type === 'integer' ? Math.trunc(num) : num) : rawVal;
            } else {
              coerced[id] = rawVal;
            }
          }
          return { action: 'accept', content: coerced };
        },
        declined,
      );
      return;
    }

    this.emit({
      type: 'diagnostic.log',
      level: 'warn',
      stream: 'protocol',
      message: `Unhandled Codex server request: ${req.method}`,
    });
    this.rpc.respondError(req.id, -32601, `Unsupported client method: ${req.method}`);
  }

  private handleNotification(method: string, rawParams: unknown): void {
    const params = (rawParams ?? {}) as Record<string, unknown>;
    if (typeof params.threadId === 'string' && this._nativeSessionId && params.threadId !== this._nativeSessionId) return;
    if (this.interruptedNativeTurnId && params.turnId === this.interruptedNativeTurnId) return;
    const turnId = this.currentTurnId ?? 'turn_bg';

    switch (method) {
      case 'thread/started': {
        const thread = params.thread as { id?: string; model?: string } | undefined;
        if (this._nativeSessionId && thread?.id && thread.id !== this._nativeSessionId) break;
        if (thread?.id && !this._nativeSessionId) {
          this._nativeSessionId = thread.id;
          this.emit({ type: 'native_session_ready', nativeSessionId: thread.id });
        }
        const m = typeof params.model === 'string' ? params.model : thread?.model;
        if (m) this.emit({ type: 'model.confirmed', actualModel: m });
        break;
      }

      case 'model/rerouted': {
        const toModel = String(params.toModel ?? params.to_model ?? '');
        const fromModel = String(params.fromModel ?? params.from_model ?? '');
        const reason = String(params.reason ?? 'Model rerouted by Codex');
        if (toModel) {
          this.confirmedSessionModel = toModel;
          this.emit({
            type: 'model.confirmed',
            actualModel: toModel,
            reroutedFrom: fromModel || undefined,
            reason,
          });
          this.emit({
            type: 'diagnostic.log',
            level: 'warn',
            stream: 'protocol',
            message: `Codex rerouted model ${fromModel} -> ${toModel}: ${reason}`,
          });
        }
        break;
      }

      case 'turn/started': {
        const turn = params.turn as { id?: string } | undefined;
        if (!turn?.id || turn.id === this.interruptedNativeTurnId) break;
        this.currentNativeTurnId = turn.id;
        if (this.pendingEarlyInterrupt) {
          this.pendingEarlyInterrupt = false;
          void this.dispatchTurnInterrupt(turn.id);
          break;
        }
        if (!this.currentTurnId && params.threadId === this._nativeSessionId) {
          this.currentTurnId = `codex_${turn.id}`;
          this.assistantAccum = '';
          this.thinkingAccum = '';
          this.emit({ type: 'turn.started', turnId: this.currentTurnId, continuation: true });
        }
        break;
      }

      case 'turn/plan/updated': {
        if (params.turnId && this.currentNativeTurnId && params.turnId !== this.currentNativeTurnId) break;
        const steps = Array.isArray(params.plan) ? params.plan.slice(0, 100).flatMap(step =>
          typeof step?.step === 'string' && ['pending', 'inProgress', 'completed'].includes(step.status)
            ? [{ step: step.step.slice(0, 1000), status: step.status }]
            : []) : [];
        const explanation = typeof params.explanation === 'string' ? params.explanation.slice(0, 4000) : '';
        this.emitActivity('plan', 'Codex 计划', explanation || steps.map(step => step.step).join('\n'), 'running', { steps });
        break;
      }

      case 'thread/goal/updated':
        this.emitGoal(params.goal as CodexGoalResult['goal']);
        break;

      case 'thread/goal/cleared':
        this.emitGoal(null);
        break;

      case 'item/agentMessage/delta': {
        const delta = typeof params.delta === 'string' ? params.delta : '';
        if (delta) {
          this.assistantAccum += delta;
          this.emit({
            type: 'message.assistant.delta',
            turnId,
            text: delta,
            messageId: typeof params.itemId === 'string' ? params.itemId : undefined,
          });
        }
        break;
      }

      case 'item/reasoning/summaryTextDelta':
      case 'item/reasoning/textDelta': {
        const delta = typeof params.delta === 'string' ? params.delta : '';
        if (delta) {
          this.thinkingAccum += delta;
          this.emit({ type: 'thinking.delta', turnId, text: delta });
        }
        break;
      }

      case 'item/started': {
        const item = (params.item ?? {}) as Record<string, unknown>;
        const itemType = String(item.type ?? '');
        const itemId = String(item.id ?? `item_${Date.now()}`);
        if (itemType === 'enteredReviewMode') {
          this.emitActivity('review', 'Codex 代码审阅', '正在审阅', 'running', {});
        } else if (itemType === 'commandExecution') {
          const processId = item.processId ?? item.process_id;
          if (typeof processId === 'string' || typeof processId === 'number') {
            this.activeBackgroundProcessIds.set(itemId, String(processId));
          }
          const cmd =
            typeof item.command === 'string'
              ? item.command
              : Array.isArray(item.command)
                ? item.command.join(' ')
                : 'Shell command';
          this.emit({
            type: 'tool.call.started',
            turnId,
            toolCallId: itemId,
            toolName: 'CommandExecution',
            toolKind: 'shell',
            summary: cmd,
            input: item,
          });
        } else if (itemType === 'fileChange') {
          this.emit({
            type: 'tool.call.started',
            turnId,
            toolCallId: itemId,
            toolName: 'FileChange',
            toolKind: 'file_edit',
            summary: summarizeFileChange(item),
            input: item,
          });
        } else if (itemType === 'mcpToolCall' || itemType === 'webSearch') {
          const toolName = String(item.tool ?? item.name ?? itemType);
          const toolKind: ToolKind = itemType === 'webSearch' ? 'web' : 'mcp';
          this.emit({
            type: 'tool.call.started',
            turnId,
            toolCallId: itemId,
            toolName,
            toolKind,
            summary: `${toolName}`,
            input: item,
          });
        } else {
          const subagentParsed = parseCodexNativeSubagentItem(item, 'started', itemId);
          if (subagentParsed) {
            this.emit({
              type: 'tool.call.started',
              turnId,
              toolCallId: subagentParsed.itemId,
              toolName: subagentParsed.toolName,
              toolKind: 'subagent',
              summary: subagentParsed.summary,
              input: item,
            });
            this.emit({
              type: 'turn_block.ext',
              turnId,
              itemId: `codex_subagent_${subagentParsed.itemId}`,
              blockType: 'ext:codex.subagent',
              title: subagentParsed.title,
              fallbackSummary: subagentParsed.fallbackSummary,
              status: subagentParsed.blockStatus,
              payload: subagentParsed.payload,
            });
          }
        }
        break;
      }

      case 'item/commandExecution/outputDelta':
      case 'item/fileChange/outputDelta': {
        const itemId = String(params.itemId ?? '');
        const delta = typeof params.delta === 'string' ? params.delta : '';
        if (itemId && delta) {
          this.emit({
            type: 'tool.call.delta',
            turnId,
            toolCallId: itemId,
            outputDelta: delta,
          });
        }
        break;
      }

      case 'item/fileChange/patchUpdated': {
        const itemId = String(params.itemId ?? '');
        const rawPatch = typeof params.patch === 'string' ? params.patch : '';
        if (itemId && rawPatch) {
          const filePath = typeof params.path === 'string' ? params.path : undefined;
          this.emit({
            type: 'tool.call.delta',
            turnId,
            toolCallId: itemId,
            outputDelta: '',
            diffDelta: normalizeCodexPatchDiff(rawPatch, filePath),
          });
        }
        break;
      }

      case 'item/completed': {
        const item = (params.item ?? {}) as Record<string, unknown>;
        const itemType = String(item.type ?? '');
        const itemId = String(item.id ?? '');
        if (itemType === 'commandExecution' && itemId) {
          this.activeBackgroundProcessIds.delete(itemId);
        }
        if (itemType === 'plan' && typeof item.text === 'string') {
          this.emitActivity('plan', 'Codex 计划', item.text, 'completed', {});
        } else if (itemType === 'exitedReviewMode' && typeof item.review === 'string') {
          this.emitActivity('review', 'Codex 代码审阅', item.review, 'completed', {});
        } else if (itemType === 'agentMessage') {
          const text = typeof item.text === 'string' ? item.text : this.assistantAccum;
          this.assistantAccum = '';
          this.emit({
            type: 'message.assistant.completed',
            turnId,
            text,
            messageId: itemId || undefined,
          });
        } else if (itemType === 'reasoning' && this.thinkingAccum) {
          const text = this.thinkingAccum;
          this.thinkingAccum = '';
          this.emit({ type: 'thinking.completed', turnId, text });
        } else if (
          itemType === 'commandExecution' ||
          itemType === 'fileChange' ||
          itemType === 'mcpToolCall' ||
          itemType === 'webSearch'
        ) {
          const statusRaw = String(item.status ?? 'completed');
          const mcpResult = itemType === 'mcpToolCall' ? item.result as { isError?: boolean; content?: Array<{ type: string; text?: string }> } | undefined : undefined;
          const rawMcpError = itemType === 'mcpToolCall' ? item.error : undefined;
          const mcpErrorText =
            typeof rawMcpError === 'string' && rawMcpError.trim()
              ? rawMcpError.trim()
              : rawMcpError && typeof rawMcpError === 'object' && typeof (rawMcpError as { message?: unknown }).message === 'string' && (rawMcpError as { message: string }).message.trim()
                ? (rawMcpError as { message: string }).message.trim()
                : undefined;
          const status =
            statusRaw === 'failed' || statusRaw === 'declined' || mcpResult?.isError || Boolean(mcpErrorText)
              ? 'error'
              : statusRaw === 'cancelled'
                ? 'cancelled'
                : 'success';
          const baseOutput =
            typeof item.aggregatedOutput === 'string'
              ? item.aggregatedOutput
              : typeof item.output === 'string'
                ? item.output
                : mcpResult?.content?.filter(({ type }) => type === 'text').map(({ text }) => text ?? '').join('\n');
          const output =
            mcpErrorText && (!baseOutput || !baseOutput.includes(mcpErrorText))
              ? (baseOutput ? `${baseOutput}\n${mcpErrorText}` : mcpErrorText)
              : baseOutput;
          const rawDiff = typeof item.patch === 'string' ? item.patch : undefined;
          const diff = rawDiff ? normalizeCodexPatchDiff(rawDiff) : undefined;
          this.emit({
            type: 'tool.call.completed',
            turnId,
            toolCallId: itemId,
            toolName: String(item.tool ?? item.name ?? itemType),
            status,
            output,
            ...(diff ? { diff } : {}),
          });
        } else {
          const subagentParsed = parseCodexNativeSubagentItem(item, 'completed', itemId || `item_${Date.now()}`);
          if (subagentParsed) {
            this.emit({
              type: 'tool.call.completed',
              turnId,
              toolCallId: subagentParsed.itemId,
              toolName: subagentParsed.toolName,
              status: subagentParsed.toolStatus,
              output: subagentParsed.output,
            });
            this.emit({
              type: 'turn_block.ext',
              turnId,
              itemId: `codex_subagent_${subagentParsed.itemId}`,
              blockType: 'ext:codex.subagent',
              title: subagentParsed.title,
              fallbackSummary: subagentParsed.fallbackSummary,
              status: subagentParsed.blockStatus,
              payload: subagentParsed.payload,
            });
          }
        }
        break;
      }

      case 'thread/tokenUsage/updated': {
        const usage = (params.tokenUsage ?? params.usage ?? params) as Record<string, unknown>;
        const last = (usage.last ?? usage.total ?? usage) as Record<string, unknown>;
        const inputTokens = Number(last.inputTokens ?? last.input_tokens ?? 0);
        const outputTokens = Number(last.outputTokens ?? last.output_tokens ?? 0);
        const cachedInputTokens = Number(last.cachedInputTokens ?? last.cached_input_tokens ?? 0) || undefined;
        const reasoningOutputTokens =
          Number(last.reasoningOutputTokens ?? last.reasoning_output_tokens ?? 0) || undefined;
        const totalTokens = Number(last.totalTokens ?? last.total_tokens ?? 0) || undefined;
        const rawWindow =
          usage.modelContextWindow ??
          usage.model_context_window ??
          last.modelContextWindow ??
          last.model_context_window ??
          params.modelContextWindow;
        const modelContextWindow = typeof rawWindow === 'number' && rawWindow > 0 ? rawWindow : undefined;

        // Codex TUI uses the latest response (last.totalTokens), never the cumulative
        // thread total, to gauge a known context window. Disallow compatibility
        // fallbacks for this exact reading; demand the scoped app-server notification.
        const canonicalUsage = params.tokenUsage as { last?: { totalTokens?: unknown }; modelContextWindow?: unknown } | undefined;
        const contextReport = this.currentTurnId && this.currentNativeTurnId &&
          params.threadId === this._nativeSessionId && params.turnId === this.currentNativeTurnId
          ? readNativeContextReport(this._nativeSessionId, canonicalUsage?.last?.totalTokens, canonicalUsage?.modelContextWindow)
          : null;
        this.emit({
          type: 'usage.updated',
          turnId: this.currentTurnId,
          ...(contextReport ? { contextReport } : {}),
          usage: {
            inputTokens,
            outputTokens,
            cachedTokens: cachedInputTokens,
          },
        });

        if (modelContextWindow !== undefined || reasoningOutputTokens !== undefined || cachedInputTokens !== undefined) {
          const summaryParts: string[] = [];
          if (modelContextWindow !== undefined) summaryParts.push(`window=${modelContextWindow}`);
          if (cachedInputTokens !== undefined) summaryParts.push(`cached=${cachedInputTokens}`);
          if (reasoningOutputTokens !== undefined) summaryParts.push(`reasoning=${reasoningOutputTokens}`);
          this.emit({
            type: 'turn_block.ext',
            turnId,
            itemId: `codex_ctx_${turnId}`,
            blockType: 'ext:codex.context_telemetry',
            title: 'Codex Context Telemetry',
            fallbackSummary: summaryParts.join(', ') || 'Codex token telemetry',
            status: 'completed',
            payload: {
              inputTokens,
              outputTokens,
              ...(cachedInputTokens !== undefined ? { cachedInputTokens } : {}),
              ...(reasoningOutputTokens !== undefined ? { reasoningOutputTokens } : {}),
              ...(totalTokens !== undefined ? { totalTokens } : {}),
              ...(modelContextWindow !== undefined ? { modelContextWindow } : {}),
            },
          });
        }
        break;
      }

      case 'turn/completed': {
        const turn = (params.turn ?? {}) as Record<string, unknown>;
        if (this.currentNativeTurnId && typeof turn.id === 'string' && turn.id !== this.currentNativeTurnId) break;
        const status = String(turn.status ?? 'completed');
        const activeTurnId = this.currentTurnId;
        if (activeTurnId) this.lastLocalTurnId = activeTurnId;
        this.currentTurnId = null;
        this.currentNativeTurnId = null;
        this.pendingEarlyInterrupt = false;
        this.pendingApprovals.clear();
        this.activeBackgroundProcessIds.clear();
        if (!activeTurnId) break;

        if (status === 'interrupted' || status === 'cancelled') {
          this.emit({ type: 'turn.cancelled', turnId: activeTurnId });
        } else if (status === 'failed') {
          const turnErr = (turn.error ?? {}) as { message?: string; code?: unknown; codexErrorInfo?: unknown };
          const rawErrMsg =
            typeof turnErr.message === 'string' ? turnErr.message : 'Codex turn failed';
          const rawCode = turnErr.code ?? turnErr.codexErrorInfo;
          const classified = classifyCodexError(rawErrMsg, rawCode);
          this.emit({
            type: 'turn.failed',
            turnId: activeTurnId,
            message: formatCodexErrorMessage(rawErrMsg, classified),
            code: classified,
          });
        } else {
          this.emit({ type: 'turn.completed', turnId: activeTurnId, stopReason: status,
            ...(typeof turn.id === 'string' ? { nativeTurnId: turn.id } : {}),
            ...(this._nativeSessionId ? { nativeThreadId: this._nativeSessionId } : {}) });
        }
        break;
      }

      case 'serverRequest/resolved': {
        const requestId = params.requestId;
        for (const [id, pending] of this.pendingApprovals) {
          if (pending.rpcId !== requestId) continue;
          this.pendingApprovals.delete(id);
          this.emit({ type: 'approval.withdrawn', turnId: this.currentTurnId ?? undefined, nativeRequestId: id });
        }
        break;
      }

      case 'error': {
        const errObj = (params.error ?? params) as { message?: string; code?: unknown; codexErrorInfo?: unknown };
        const rawMessage = errObj.message ?? 'Unknown Codex error';
        const classified = classifyCodexError(rawMessage, errObj.code ?? errObj.codexErrorInfo);
        this.emit({
          type: 'diagnostic.log',
          level: 'error',
          stream: 'protocol',
          message: `[${classified}] ${formatCodexErrorMessage(rawMessage, classified)}`,
        });
        break;
      }

      default:
        break;
    }
  }
}

export function buildPromptWithFileAttachments(text: string, attachments?: Attachment[]): string {
  const fileRefs = (attachments ?? []).filter((a) => a.kind === 'file_ref' && (a.path || a.relativePath));
  if (fileRefs.length === 0) return text;
  const header = fileRefs
    .map((f) => {
      if (f.relativePath) return `[Attached file: ${f.relativePath}]`;
      const fullPath = path.resolve(f.path!);
      if (f.mimeType === 'inode/directory') {
        return `[Attached local directory: ${fullPath}]`;
      }
      return `[Attached local file: ${fullPath} (root: ${path.dirname(fullPath)})]`;
    })
    .join('\n');
  return `${header}\n\n${text}`;
}

function mapPermissionModeToCodex(mode: PermissionMode, strictReadOnly = false): {
  approvalPolicy: 'untrusted' | 'on-request' | 'never';
  sandbox: 'read-only' | 'workspace-write' | 'danger-full-access';
} {
  if (strictReadOnly) return { approvalPolicy: 'never', sandbox: 'read-only' };
  switch (mode) {
    case 'plan':
      return { approvalPolicy: 'on-request', sandbox: 'read-only' };
    case 'manual':
      return { approvalPolicy: 'untrusted', sandbox: 'workspace-write' };
    case 'auto':
      return { approvalPolicy: 'never', sandbox: 'workspace-write' };
    case 'accept_edits':
    default:
      return { approvalPolicy: 'on-request', sandbox: 'workspace-write' };
  }
}

function summarizeFileChange(item: Record<string, unknown>): string {
  const changes = item.changes;
  if (Array.isArray(changes) && changes.length > 0) {
    const paths = changes
      .map((c) => (c && typeof c === 'object' ? String((c as { path?: string }).path ?? '') : ''))
      .filter(Boolean);
    if (paths.length > 0) {
      return `Edit ${paths.slice(0, 3).join(', ')}${paths.length > 3 ? ` (+${paths.length - 3})` : ''}`;
    }
  }
  return 'Modify files';
}

function classifyCommandRisk(cmd: string): RiskLevel {
  if (/\b(rm\s+-rf|del\s+\/s|format|shutdown|git\s+push\s+--force|git\s+reset\s+--hard|drop\s+table)\b/i.test(cmd)) {
    return 'high';
  }
  if (/^\s*(git\s+status|git\s+diff|ls|dir|cat|type|head|tail|rg|grep|pwd)\b/i.test(cmd) && !/[|;&`<>]|\$\(/.test(cmd)) {
    return 'low';
  }
  return 'medium';
}

const CODEX_COLLAB_TOOL_LABELS: Record<string, string> = {
  spawnagent: '创建子 Agent',
  spawn_agent: '创建子 Agent',
  sendinput: '向子 Agent 发送指令',
  send_input: '向子 Agent 发送指令',
  sendmessage: '向子 Agent 发消息',
  send_message: '向子 Agent 发消息',
  resumeagent: '恢复子 Agent',
  resume_agent: '恢复子 Agent',
  wait: '等待子 Agent',
  wait_agent: '等待子 Agent',
  closeagent: '关闭子 Agent',
  close_agent: '关闭子 Agent',
  followuptask: '追加子任务',
  followup_task: '追加子任务',
  interruptagent: '中断子 Agent',
  interrupt_agent: '中断子 Agent',
  listagents: '列出子 Agent',
  list_agents: '列出子 Agent',
};

const CODEX_SUBAGENT_ACTIVITY_LABELS: Record<string, string> = {
  started: '已启动',
  interacted: '交互中',
  interrupted: '已中断',
  completed: '已完成',
};

export interface ParsedCodexNativeSubagentItem {
  itemId: string;
  toolName: string;
  title: string;
  summary: string;
  fallbackSummary: string;
  output?: string;
  toolStatus: 'success' | 'error' | 'cancelled';
  blockStatus: 'running' | 'completed' | 'failed';
  payload: Record<string, unknown>;
}

export function parseCodexNativeSubagentItem(
  item: Record<string, unknown>,
  phase: 'started' | 'completed',
  fallbackId?: string,
): ParsedCodexNativeSubagentItem | null {
  const itemType = String(item.type ?? '').trim();
  const normalizedType = itemType.toLowerCase();
  const isCollabToolCall = itemType === 'collabAgentToolCall' || normalizedType in CODEX_COLLAB_TOOL_LABELS;
  const isSubAgentActivity = itemType === 'subAgentActivity';
  if (!isCollabToolCall && !isSubAgentActivity) return null;

  const itemId = String(item.id ?? fallbackId ?? `codex_sub_${Date.now()}`);

  if (isSubAgentActivity) {
    const kind = typeof item.kind === 'string' ? item.kind : phase === 'completed' ? 'completed' : 'started';
    const agentThreadId = typeof item.agentThreadId === 'string' ? item.agentThreadId : '';
    const agentPath = typeof item.agentPath === 'string' ? item.agentPath.trim() : '';
    const model = typeof item.model === 'string' && item.model.trim() ? item.model.trim() : null;
    const reasoningEffort = typeof item.reasoningEffort === 'string' ? item.reasoningEffort : null;
    const actionLabel = CODEX_SUBAGENT_ACTIVITY_LABELS[kind] ?? kind;
    const role = agentPath || agentThreadId || '子 Agent';
    const isFailed = kind === 'interrupted';
    const isRunning = phase === 'started' && kind !== 'completed' && kind !== 'interrupted';
    const blockStatus: 'running' | 'completed' | 'failed' = isRunning ? 'running' : isFailed ? 'failed' : 'completed';
    const toolStatus: 'success' | 'error' | 'cancelled' = isFailed ? 'cancelled' : 'success';
    const summaryParts = [
      `活动：${actionLabel}`,
      agentThreadId ? `线程 ${agentThreadId}` : '',
      model ? `模型 ${model}` : '',
    ].filter(Boolean);
    const fallbackSummary = summaryParts.join(' · ');
    return {
      itemId,
      toolName: 'subAgentActivity',
      title: `Codex 原生子 Agent · ${role}`,
      summary: fallbackSummary || role,
      fallbackSummary,
      output: fallbackSummary,
      toolStatus,
      blockStatus,
      payload: {
        itemId,
        itemType,
        tool: 'subAgentActivity',
        kind,
        actionLabel,
        role,
        agentThreadId: agentThreadId || null,
        receiverThreadIds: agentThreadId ? [agentThreadId] : [],
        model,
        reasoningEffort,
        status: kind,
        summary: fallbackSummary,
      },
    };
  }

  const toolRaw =
    typeof item.tool === 'string' && item.tool.trim()
      ? item.tool.trim()
      : itemType !== 'collabAgentToolCall'
        ? itemType
        : 'collabAgentToolCall';
  const actionLabel = CODEX_COLLAB_TOOL_LABELS[toolRaw.toLowerCase()] ?? toolRaw;
  const senderThreadId = typeof item.senderThreadId === 'string' ? item.senderThreadId : null;
  const receiverThreadIds = Array.isArray(item.receiverThreadIds)
    ? item.receiverThreadIds.filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
    : typeof item.receiverThreadId === 'string' && item.receiverThreadId.trim()
      ? [item.receiverThreadId.trim()]
      : [];
  const prompt = typeof item.prompt === 'string' ? item.prompt.trim() : '';
  const model = typeof item.model === 'string' && item.model.trim() ? item.model.trim() : null;
  const reasoningEffort = typeof item.reasoningEffort === 'string' ? item.reasoningEffort : null;
  const rawStatus = typeof item.status === 'string' ? item.status : phase === 'completed' ? 'completed' : 'inProgress';

  const agentsStatesRaw =
    item.agentsStates && typeof item.agentsStates === 'object' && !Array.isArray(item.agentsStates)
      ? (item.agentsStates as Record<string, unknown>)
      : {};
  const agentStateEntries: Array<{ threadId: string; status: string; message: string | null }> = [];
  for (const [tid, stateVal] of Object.entries(agentsStatesRaw)) {
    if (!stateVal || typeof stateVal !== 'object') continue;
    const st = stateVal as { status?: unknown; message?: unknown };
    agentStateEntries.push({
      threadId: tid,
      status: typeof st.status === 'string' ? st.status : 'unknown',
      message: typeof st.message === 'string' && st.message.trim() ? st.message.trim() : null,
    });
  }

  const role =
    (typeof item.role === 'string' && item.role.trim()) ||
    (typeof item.nickname === 'string' && item.nickname.trim()) ||
    (typeof item.taskName === 'string' && item.taskName.trim()) ||
    (prompt ? prompt.split(/\r?\n/)[0]!.slice(0, 80) : '') ||
    actionLabel;

  const isFailed = rawStatus === 'failed';
  const isInterrupted = rawStatus === 'interrupted' || rawStatus === 'cancelled';
  const isRunning = phase === 'started' || rawStatus === 'inProgress';
  const blockStatus: 'running' | 'completed' | 'failed' = isRunning
    ? 'running'
    : isFailed || isInterrupted
      ? 'failed'
      : 'completed';
  const toolStatus: 'success' | 'error' | 'cancelled' = isFailed
    ? 'error'
    : isInterrupted
      ? 'cancelled'
      : 'success';

  const stateLines = agentStateEntries.map((entry) =>
    entry.message ? `[${entry.threadId} · ${entry.status}] ${entry.message}` : `[${entry.threadId} · ${entry.status}]`,
  );
  const errorMessage =
    (typeof item.error === 'string' && item.error.trim()) ||
    agentStateEntries.find((e) => e.status === 'errored' && e.message)?.message ||
    null;

  const summaryParts: string[] = [];
  if (stateLines.length > 0) summaryParts.push(stateLines.join('\n'));
  else if (prompt) summaryParts.push(prompt.slice(0, 500));
  else if (receiverThreadIds.length > 0) summaryParts.push(`目标：${receiverThreadIds.join(', ')}`);
  const fallbackSummary = (errorMessage || summaryParts.join('\n') || actionLabel).slice(0, 2000);
  const shortSummary = `${actionLabel}${receiverThreadIds.length ? ` (${receiverThreadIds.slice(0, 2).join(', ')})` : ''}`;

  return {
    itemId,
    toolName: toolRaw,
    title: `${actionLabel}${role && role !== actionLabel ? ` · ${role}` : ''}`,
    summary: shortSummary,
    fallbackSummary,
    output: fallbackSummary,
    toolStatus,
    blockStatus,
    payload: {
      itemId,
      itemType,
      tool: toolRaw,
      actionLabel,
      role,
      senderThreadId,
      receiverThreadIds,
      model,
      reasoningEffort,
      status: rawStatus,
      ...(prompt ? { promptPreview: prompt.slice(0, 500) } : {}),
      ...(agentStateEntries.length > 0 ? { agentsStates: agentStateEntries } : {}),
      summary: fallbackSummary,
      ...(errorMessage ? { error: errorMessage } : {}),
    },
  };
}

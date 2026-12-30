import { readAgyGenerations } from './agy-local-generations.js';
import { summarizeAgyLocalTranscripts } from '../../core/local-usage-scanner.js';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { stat } from 'node:fs/promises';
import type {
  AgyAccountIdentity,
  AgyProfileConfig,
  DiscoveredCliSession,
  HarnessModelInfo,
  HarnessPresentationMeta,
  PermissionMode,
  ReasoningEffort,
} from '@harnessmate/protocol';
import {
  AcpAdapter,
  type AcpAdapterOptions,
  type AcpConfigOption,
  type AcpFlavorPolicy,
  type AcpPermissionOption,
  type AcpSessionNewResult,
  pickAcpOption,
} from '../acp/strict-acp-adapter.js';
import { runAgyCommand } from '../agy-commands.js';
import {
  agyDataDirectory,
  type HistoryMessage,
  readAgyIndexedHistory,
  readAgyIndexedHistoryFromRoot,
} from '../history-scanner.js';
import { execCliQuick, resolveBinary } from '../process.js';
import type { HarnessDriverFactory } from '../registry.js';
import type { AdapterSessionConfig, AdapterUsageLimitResult, NormalizedAdapterEvent } from '../types.js';
import { AgyModelEffortCache, resolveAgyTurnConfig } from './agy-config-scope.js';
import {
  AGY_STRIP_ENV_KEYS,
  type AgyLaunchContext,
  createAgyLaunchContext,
  DEFAULT_AGY_APP_DATA_DIR_NAME,
} from './agy-launch-context.js';
import { prepareAgyProfile, resolveAgyProfileDirectories } from './agy-profile-manager.js';
import {
  parseAgyBackgroundOrSubagentUpdate,
  parseAgyInteractionPermission,
  parseAgySessionInfoUpdate,
  parseAgyUpdateStepsToolCall,
  parseAgyUsageUpdate,
  supportsAgyActiveSteering,
} from './agy-protocol.js';
import {
  detectSilentAgyTurnError,
  readAgyConversationMaxStepIdx,
} from './agy-turn-outcome.js';
import { probeAgyUsageViaCli } from './agy-usage.js';

const EFFORT_SORT_ORDER: readonly ReasoningEffort[] = [
  'none',
  'disabled',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
  'ultra',
];
const EFFORT_SUFFIX_RE = /^(.+)-(none|disabled|low|medium|high|xhigh|max|ultra)$/i;
const DISPLAY_EFFORT_TAG_RE = /\s*\((?:none|off|disabled|low|medium|high|xhigh|max|ultra)\)\s*$/i;

function splitAgyEffortVariantId(modelId: string): { baseId: string; effort: ReasoningEffort } | null {
  const match = EFFORT_SUFFIX_RE.exec(modelId.trim());
  if (!match) return null;
  const baseId = match[1]?.trim();
  const effort = match[2]?.toLowerCase() as ReasoningEffort;
  if (!baseId || !EFFORT_SORT_ORDER.includes(effort)) return null;
  return { baseId, effort };
}

/**
 * Collapses flat AGY effort-suffixed model variants (e.g. `gemini-4-neon-low`,
 * `gemini-4-neon-medium`, `gemini-4-neon-high`, `gemini-4-neon-xhigh`) into a
 * single base model entry (`gemini-4-neon`) with `supportedEfforts` and
 * `defaultEffort`. Singletons without sibling effort variants are left intact.
 */
export function collapseAgyEffortModels(models: readonly HarnessModelInfo[]): HarnessModelInfo[] {
  const variantCounts = new Map<string, number>();
  for (const m of models) {
    const parsed = splitAgyEffortVariantId(m.id);
    if (parsed) {
      variantCounts.set(parsed.baseId, (variantCounts.get(parsed.baseId) ?? 0) + 1);
    }
  }

  const collapsed: HarnessModelInfo[] = [];
  const groupedByBase = new Map<
    string,
    {
      index: number;
      efforts: Set<ReasoningEffort>;
      defaultEffort?: ReasoningEffort;
      firstEffort?: ReasoningEffort;
      isDefault: boolean;
    }
  >();

  for (const m of models) {
    const parsed = splitAgyEffortVariantId(m.id);
    if (!parsed || (variantCounts.get(parsed.baseId) ?? 0) < 2) {
      collapsed.push(m);
      continue;
    }

    const existing = groupedByBase.get(parsed.baseId);
    if (!existing) {
      const cleanName = m.displayName.replace(DISPLAY_EFFORT_TAG_RE, '').trim() || parsed.baseId;
      const entry: HarnessModelInfo = {
        ...m,
        id: parsed.baseId,
        displayName: cleanName,
        group: m.group ?? classifyAgyModelGroup(parsed.baseId),
      };
      const index = collapsed.push(entry) - 1;
      groupedByBase.set(parsed.baseId, {
        index,
        efforts: new Set([parsed.effort]),
        defaultEffort: m.isDefault ? parsed.effort : undefined,
        firstEffort: parsed.effort,
        isDefault: Boolean(m.isDefault),
      });
    } else {
      existing.efforts.add(parsed.effort);
      if (m.isDefault) {
        existing.isDefault = true;
        existing.defaultEffort = parsed.effort;
      }
      const target = collapsed[existing.index]!;
      if (!target.contextWindow && m.contextWindow) {
        collapsed[existing.index] = { ...target, contextWindow: m.contextWindow };
      }
    }
  }

  for (const group of groupedByBase.values()) {
    const sortedEfforts = EFFORT_SORT_ORDER.filter((e) => group.efforts.has(e));
    const current = collapsed[group.index]!;
    const mergedEfforts = current.supportedEfforts?.length
      ? EFFORT_SORT_ORDER.filter(
          (e) => group.efforts.has(e) || current.supportedEfforts!.includes(e),
        )
      : sortedEfforts;
    const preferredDefault =
      group.defaultEffort ??
      (mergedEfforts.includes('high')
        ? 'high'
        : mergedEfforts.includes('medium')
          ? 'medium'
          : group.firstEffort ?? mergedEfforts[0]);
    collapsed[group.index] = {
      ...current,
      isDefault: group.isDefault,
      supportedEfforts: mergedEfforts,
      ...(preferredDefault ? { defaultEffort: preferredDefault } : {}),
    };
  }

  return collapsed;
}

export function classifyAgyModelGroup(modelId: string): string {
  if (modelId.startsWith('gemini-pro-orchestrator')) return 'Orchestrator (Planner + Executor)';
  if (modelId.startsWith('gemini-')) return 'Google Gemini';
  if (modelId.startsWith('claude-')) return 'Anthropic Claude (via AGY)';
  if (modelId.startsWith('gpt-')) return 'OpenAI (via AGY)';
  return 'Other Models';
}

const agyModelsCache = new Map<string, { models: HarnessModelInfo[]; expiresAt: number }>();
const agyModelsInflight = new Map<string, Promise<HarnessModelInfo[]>>();

export async function probeAgyModelsCli(
  binaryPath: string,
  env?: Record<string, string | undefined>,
  unsetEnv?: readonly string[],
  opts?: { profileKey?: string; forceRefresh?: boolean },
): Promise<HarnessModelInfo[]> {
  const cacheKey = [
    path.resolve(binaryPath).toLowerCase(),
    opts?.profileKey ?? '',
    env?.GEMINI_HOME ?? '',
    env?.ANTIGRAVITY_CLI_HOME ?? '',
    env?.GEMINI_CLI_HOME ?? '',
    env?.HOME ?? '',
    env?.USERPROFILE ?? '',
  ].join('::');
  if (opts?.forceRefresh) {
    agyModelsCache.delete(cacheKey);
  }
  const cached = agyModelsCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.models;
  }
  const inflight = agyModelsInflight.get(cacheKey);
  if (inflight) {
    return inflight;
  }
  const task = execCliQuick(binaryPath, ['models'], 15_000, { env, unsetEnv, input: '' })
    .then((res) => {
      const models: HarnessModelInfo[] = [];
      for (const rawLine of res.stdout.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line || line.startsWith('Fetching')) continue;
        const parts = line.split('\t');
        if (parts.length >= 2 && parts[0] && parts[1]) {
          const id = parts[0].trim();
          models.push({
            id,
            displayName: parts[1].trim(),
            group: classifyAgyModelGroup(id),
            isDefault: models.length === 0,
          });
        }
      }
      const collapsedModels = collapseAgyEffortModels(models);
      if (collapsedModels.length > 0) {
        agyModelsCache.set(cacheKey, { models: collapsedModels, expiresAt: Date.now() + 5 * 60_000 });
      }
      return collapsedModels;
    })
    .finally(() => {
      agyModelsInflight.delete(cacheKey);
    });
  agyModelsInflight.set(cacheKey, task);
  return task;
}

export class AntigravityAcpFlavorPolicy implements AcpFlavorPolicy {
  readonly flavor = 'antigravity' as const;
  readonly defaultDriverId = 'agy' as const;
  readonly permissionModes: PermissionMode[] = ['plan', 'manual', 'accept_edits', 'auto'];
  readonly presentation: HarnessPresentationMeta = {
    shortLabel: 'AGY',
    accentColor: 'var(--accent-indigo)',
    softBg: 'var(--accent-indigo-soft)',
    tagline: 'Antigravity · Native ACP',
  };
  readonly defaultNativeCommands: string[] = ['compact', 'usage', 'skills', 'goal'];

  constructor(private readonly getLaunchContextFn?: () => AgyLaunchContext | undefined) {}

  resolveContinuationKey(opts: AcpAdapterOptions): string | undefined {
    const appDataDir = opts.appDataDir?.trim();
    return appDataDir ? `agy:home:${path.resolve(appDataDir)}` : undefined;
  }

  buildLaunchArgs(
    baseArgs: readonly string[],
    source?: DiscoveredCliSession['source'],
    appDataDir?: string,
  ): string[] {
    const ctx = this.getLaunchContextFn?.();
    if (ctx) {
      return ctx.buildAcpArgs({ baseArgs, source });
    }
    const args = [...baseArgs];
    const resolvedDir = appDataDir?.trim() || (source ? agyDataDirectory(source) : undefined);
    if (resolvedDir) {
      args.push('--app-data-dir', resolvedDir);
    }
    return args;
  }

  async probeCliModels(
    binaryPath: string,
    env?: Record<string, string | undefined>,
    unsetEnv?: readonly string[],
  ): Promise<HarnessModelInfo[]> {
    const ctx = this.getLaunchContextFn?.();
    if (ctx) {
      if (
        ctx.isolationMode === 'profile_isolated' &&
        ctx.authMethod === 'oauth-personal' &&
        !ctx.hasLocalTokenFile()
      ) {
        return [];
      }
      const built = ctx.buildEnv({ extraEnv: env });
      return probeAgyModelsCli(binaryPath, built.env, built.unsetEnv, {
        profileKey: `${ctx.instanceId}::${ctx.appDataPath}`,
      });
    }
    return probeAgyModelsCli(binaryPath, env, unsetEnv);
  }

  readIndexedHistory(session: DiscoveredCliSession): HistoryMessage[] {
    const ctx = this.getLaunchContextFn?.();
    if (ctx && ctx.isolationMode === 'profile_isolated') {
      return readAgyIndexedHistoryFromRoot(ctx.appDataPath, session.nativeSessionId);
    }
    return readAgyIndexedHistory(session);
  }

  classifyModelGroup(modelId: string): string {
    return classifyAgyModelGroup(modelId);
  }

  extractTierName(sessRes: AcpSessionNewResult): string | null {
    const meta = sessRes?._meta as { antigravity?: { tier?: { name?: string } } } | undefined;
    return meta?.antigravity?.tier?.name ?? null;
  }

  resolveModeId(
    requested: string,
    advertised: Array<{ id: string; name?: string }> | undefined,
    permissionMode: PermissionMode,
  ): string {
    return this.resolveModeWithEnforcement(requested, advertised, permissionMode).modeId;
  }

  resolveModeWithEnforcement(
    requested: string,
    advertised: Array<{ id: string; name?: string }> | undefined,
    permissionMode: PermissionMode,
  ): { modeId: string; enforcement: 'native' | 'client_guard' } {
    const exact = advertised?.find(({ id }) => id === requested)?.id;
    if (exact) {
      return { modeId: exact, enforcement: 'native' };
    }
    if (permissionMode === 'auto') {
      // Never fake native 'auto' support if the backend does not advertise it
      return {
        modeId: advertised?.find(({ id }) => id === 'default')?.id ?? 'default',
        enforcement: 'client_guard',
      };
    }
    if (permissionMode === 'accept_edits') {
      const acceptEdits = advertised?.find(({ id }) => id === 'accept-edits')?.id;
      if (acceptEdits) return { modeId: acceptEdits, enforcement: 'native' };
    }
    return {
      modeId: requested,
      enforcement: permissionMode === 'plan' ? 'native' : 'client_guard',
    };
  }

  shouldThrowOnModeError(permissionMode: PermissionMode, appliedModeId?: string): boolean {
    return permissionMode === 'plan' || appliedModeId === 'plan' || appliedModeId === 'auto';
  }

  shouldEmitAvailableCommandsAsBlock(): boolean {
    return false;
  }

  extractPermissionSecurityWarning(options: AcpPermissionOption[]): string | undefined {
    for (const opt of options) {
      const warning = opt?._meta?.['agy.security.warning'];
      if (typeof warning === 'string' && warning.trim()) {
        return warning.trim();
      }
    }
    return undefined;
  }

  onSessionUpdate(
    update: Record<string, unknown>,
    ctx: {
      turnId: string;
      emit: (ev: NormalizedAdapterEvent) => void;
      markBackgroundWork?: (active: boolean) => void;
    },
  ): boolean {
    const usageEv = parseAgyUsageUpdate(update, ctx.turnId);
    if (usageEv) {
      ctx.emit(usageEv);
      return true;
    }
    const infoEv = parseAgySessionInfoUpdate(update);
    if (infoEv) {
      ctx.emit(infoEv);
      return true;
    }
    const planEv = parseAgyUpdateStepsToolCall(update, ctx.turnId);
    if (planEv) {
      ctx.emit(planEv);
      return true;
    }
    const extra = parseAgyBackgroundOrSubagentUpdate(update, ctx.turnId);
    if (extra) {
      if (extra.keepsBackgroundAlive !== undefined) {
        ctx.markBackgroundWork?.(extra.keepsBackgroundAlive);
      }
      ctx.emit(extra.event);
    }
    return false;
  }

  onPermissionRequest(
    reqId: string | number,
    params: Record<string, unknown>,
    options: AcpPermissionOption[],
    ctx: {
      turnId: string;
      nativeRequestId: string;
      emit: (ev: NormalizedAdapterEvent) => void;
      registerPending: (nativeRequestId: string, rpcId: string | number, options: AcpPermissionOption[]) => void;
    },
  ): boolean {
    const parsed = parseAgyInteractionPermission(params, options);
    if (!parsed) return false;
    ctx.registerPending(ctx.nativeRequestId, reqId, options);
    ctx.emit({
      type: 'approval.requested',
      turnId: ctx.turnId,
      nativeRequestId: ctx.nativeRequestId,
      kind: 'user_question',
      toolName: 'interaction',
      toolKind: 'other',
      summary: parsed.summary,
      input: (params.toolCall as Record<string, unknown> | undefined)?.rawInput ?? params,
      riskLevel: 'low',
      questionSpec: parsed.questionSpec,
    });
    return true;
  }

  beforeTurnPrompt(nativeSessionId: string): number | null {
    const launchCtx = this.getLaunchContextFn?.();
    if (!launchCtx) return null;
    return readAgyConversationMaxStepIdx(launchCtx.appDataPath, nativeSessionId);
  }

  afterTurnPrompt(nativeSessionId: string, beforeToken: unknown) {
    const launchCtx = this.getLaunchContextFn?.();
    if (!launchCtx) return null;
    const baseline = typeof beforeToken === 'number' ? beforeToken : null;
    return detectSilentAgyTurnError(launchCtx.appDataPath, nativeSessionId, baseline);
  }

  canRunNativeCliCommand(): boolean {
    return true;
  }

  executeNativeCliCommand(
    binaryPath: string,
    config: AdapterSessionConfig,
    command: string,
    nativeSessionId: string | null,
    signal: AbortSignal,
    envOpts?: { env?: Record<string, string | undefined>; unsetEnv?: readonly string[]; appDataDir?: string },
  ): Promise<{ conversation_id?: string; response?: string }> {
    const ctx = this.getLaunchContextFn?.();
    return runAgyCommand(binaryPath, config, command, nativeSessionId, signal, {
      ...envOpts,
      launchContext: ctx,
    });
  }

  evaluatePermissionPolicy(
    params: Record<string, unknown>,
    options: AcpPermissionOption[],
    permissionMode: PermissionMode,
    currentTurnId: string | null,
    nativeSessionId: string | null,
    opts?: { nativePermissionsActive?: boolean },
  ): { outcome: { outcome: 'selected'; optionId: string } | { outcome: 'cancelled' } } | null {
    const outOfTurnOrForeignSession =
      !currentTurnId || (typeof params.sessionId === 'string' && params.sessionId !== nativeSessionId);
    if (outOfTurnOrForeignSession) {
      // When NP-07 NativePermissionPort is active, defer detached/child requests to the native router;
      // when feature gate is off, preserve legacy AGY behavior unchanged.
      if (opts?.nativePermissionsActive) {
        return null;
      }
      return { outcome: { outcome: 'cancelled' } };
    }
    return null;
  }
}

export interface AgyAdapterOptions {
  readonly profile: AgyProfileConfig;
  readonly profilesRootDir: string;
  readonly binaryOverride?: string;
  readonly envWhitelist?: Record<string, string>;
  readonly continuationKey?: string;
  readonly applyWindowsAcl?: boolean;
  readonly userHome?: string;
}

function resolveInitialGeminiDir(profile: AgyProfileConfig, profilesRootDir: string, userHome: string): string {
  if (profile.geminiDir?.trim()) {
    return path.resolve(profile.geminiDir.trim());
  }
  if (profile.isolationMode === 'profile_isolated') {
    return resolveAgyProfileDirectories(profilesRootDir, profile.instanceId).geminiDir;
  }
  return path.join(userHome, '.gemini');
}

function resolveInitialTempDir(profile: AgyProfileConfig, profilesRootDir: string): string {
  return resolveAgyProfileDirectories(profilesRootDir, profile.instanceId).runtimeTempDir;
}

function buildAgyAdapterOptions(opts: AgyAdapterOptions): {
  acpOpts: AcpAdapterOptions;
  initialContext: AgyLaunchContext;
} {
  const userHome = opts.userHome ?? os.homedir();
  const geminiDir = resolveInitialGeminiDir(opts.profile, opts.profilesRootDir, userHome);
  const appDataDirName = opts.profile.appDataDirName?.trim() || DEFAULT_AGY_APP_DATA_DIR_NAME;
  const runtimeTempDir = resolveInitialTempDir(opts.profile, opts.profilesRootDir);

  const initialContext = createAgyLaunchContext({
    instanceId: opts.profile.instanceId,
    isolationMode: opts.profile.isolationMode,
    authMethod: opts.profile.authMethod,
    binaryPath: opts.binaryOverride || 'agy',
    geminiDir,
    appDataDirName,
    runtimeTempDir,
    extraEnv: opts.envWhitelist,
  });

  const continuationKey =
    opts.continuationKey ??
    (opts.profile.isolationMode === 'profile_isolated'
      ? `agy:profile:${path.resolve(geminiDir)}`
      : `agy:default:${path.resolve(initialContext.appDataPath)}`);

  const acpOpts: AcpAdapterOptions = {
    id: opts.profile.instanceId,
    kind: 'agy',
    driverId: 'agy',
    continuationKey,
    displayName: opts.profile.displayName,
    description:
      opts.profile.description ?? 'Google Antigravity CLI via native Agent Client Protocol (ACP)',
    command: 'agy',
    args: ['acp', '--stdio'],
    binaryOverride: opts.binaryOverride ?? opts.profile.binaryPath,
    appDataDir: appDataDirName,
    authMethodId: opts.profile.authMethod,
    envWhitelist: opts.envWhitelist,
    unsetEnv: AGY_STRIP_ENV_KEYS,
    flavor: 'antigravity',
  };

  return { acpOpts, initialContext };
}

export interface AgyAdvertisedCommand {
  name: string;
  description?: string;
  argumentHint?: string;
}

// Each bundled peer has its own module copy, but must recognize host-created AGY adapters.
export type OfficialAcpWorkerStatus =
  | { allowed: true }
  | {
      allowed: false;
      reason:
        | 'non_windows'
        | 'disabled'
        | 'non_consumer'
        | 'missing_binary'
        | 'unsigned_or_invalid'
        | 'verification_timeout'
        | 'verification_error';
      detail?: string;
    };

const AGY_SIGNATURE_TTL_MS = 30 * 60_000;
const AGY_SIGNATURE_REFRESH_LEAD_MS = 60_000;
const AGY_SIGNATURE_NEGATIVE_TTL_MS = 5_000;
const AGY_SIGNATURE_TIMEOUT_MS = 45_000;
const AGY_SIGNATURE_MAX_CACHE = 32;
type SignatureCheck = { status: OfficialAcpWorkerStatus; expiresAt?: number };
const agySignatureCache = new Map<string, SignatureCheck>();
const agySignatureInFlight = new Map<string, Promise<SignatureCheck>>();
async function agyBinaryIdentity(binary: string): Promise<string> {
  const info = await stat(binary, { bigint: true });
  if (!info.isFile()) throw new Error('AGY executable is not a regular file');
  return JSON.stringify([binary.toLowerCase(), ...[
    info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs,
  ].map(String)]);
}
const AGY_ADAPTERS_KEY = Symbol.for('hm.agy.adapter.instances.v1');
const adapterGlobals = globalThis as Record<symbol, unknown>;
const AGY_ADAPTERS = (adapterGlobals[AGY_ADAPTERS_KEY] as WeakSet<object> | undefined) ??
  (adapterGlobals[AGY_ADAPTERS_KEY] = new WeakSet<object>());

export class AgyAdapter extends AcpAdapter {
  readLocalGenerations(nativeSessionId: string) {
    return readAgyGenerations(this.launchContext.appDataPath, nativeSessionId);
  }

  static [Symbol.hasInstance](value: unknown): boolean {
    if (this !== AgyAdapter || Function.prototype[Symbol.hasInstance].call(this, value)) {
      return Function.prototype[Symbol.hasInstance].call(this, value);
    }
    return typeof value === 'object' && value !== null && AGY_ADAPTERS.has(value);
  }
  private profileConfig: AgyProfileConfig;
  private readonly profilesRootDir: string;
  private readonly applyWindowsAcl?: boolean;
  private readonly userHome?: string;
  private launchContext: AgyLaunchContext;
  private profilePrepared = false;
  private readonly effortCache = new AgyModelEffortCache();
  private liveDetailedCommands: AgyAdvertisedCommand[] = [];
  protected lastObservedVersion: string | null = null;
  protected override readonly onConfigOptionsObserved?: (opts: AcpConfigOption[]) => void;
  protected override readonly onDetailedCommandsObserved?: (cmds: AgyAdvertisedCommand[]) => void;
  protected override readonly onVersionObservedCallback?: (version: string) => void;

  constructor(opts: AgyAdapterOptions) {
    const { acpOpts, initialContext } = buildAgyAdapterOptions(opts);
    const policy = new AntigravityAcpFlavorPolicy(() => this.launchContext);
    super({ ...acpOpts, flavorPolicy: policy });
    AGY_ADAPTERS.add(this);
    this.profileConfig = opts.profile;
    this.profilesRootDir = opts.profilesRootDir;
    this.applyWindowsAcl = opts.applyWindowsAcl;
    this.userHome = opts.userHome;
    this.launchContext = initialContext;
    this.onConfigOptionsObserved = (configOpts) => {
      const modelOpt = configOpts.find((c) => c.id === 'model' || c.category === 'model');
      if (modelOpt?.currentValue) {
        this.effortCache.recordFromConfigOptions(modelOpt.currentValue, configOpts);
      }
    };
    this.onDetailedCommandsObserved = (cmds) => {
      this.liveDetailedCommands = cmds;
    };
    this.onVersionObservedCallback = (ver) => {
      this.lastObservedVersion = ver;
    };
  }

  getAdvertisedCommands(): AgyAdvertisedCommand[] {
    return this.liveDetailedCommands;
  }

  override get capabilitiesV2() {
    return {
      ...super.capabilitiesV2,
      supportsActiveSteering: supportsAgyActiveSteering(this.lastObservedVersion),
      // Verified on local agy.exe 1.6.3: /btw is TUI/Remote-Control only and is NOT advertised
      // in ACP available_commands_update or agentCapabilities; keep honest fallback until exposed.
      supportsNativeSideChat: false,
    };
  }

  getObservedEffortsForModel(modelId: string): ReasoningEffort[] | undefined {
    return this.effortCache.get(modelId);
  }

  private enrichModelsWithObservedEfforts(models: HarnessModelInfo[]): HarnessModelInfo[] {
    const collapsed = collapseAgyEffortModels(models);
    return collapsed.map((m) => {
      const cachedEfforts = this.effortCache.get(m.id);
      return {
        ...m,
        group: classifyAgyModelGroup(m.id),
        ...(cachedEfforts && cachedEfforts.length > 0 ? { supportedEfforts: cachedEfforts } : {}),
      };
    });
  }

  private resolveCollapsedDefaultModelId(
    rawDefaultId: string | null | undefined,
    models: readonly HarnessModelInfo[],
  ): string | null {
    if (!rawDefaultId) return models[0]?.id ?? null;
    if (models.some((m) => m.id === rawDefaultId)) return rawDefaultId;
    const parsed = splitAgyEffortVariantId(rawDefaultId);
    if (parsed && models.some((m) => m.id === parsed.baseId)) {
      return parsed.baseId;
    }
    return rawDefaultId;
  }

  // Official Google-signed Antigravity ACP worker is enabled by default on Windows;
  // set HM_ENABLE_AGY_ACP_WORKER=0 to disable explicitly.
  async getOfficialAcpWorkerStatus(): Promise<OfficialAcpWorkerStatus> {
    return (await this.checkWorkerSignature(false)).status;
  }

  // Registration must never wait on PowerShell. A simultaneous dispatch still
  // waits on the same verification. Retire timers with the owning registration.
  startOfficialAcpWorkerWarmup(): () => void {
    if (process.platform !== 'win32' || process.env.HM_ENABLE_AGY_ACP_WORKER === '0' ||
        this.profileConfig.authMethod !== 'oauth-personal' || !this.profileConfig.enabled ||
        process.env.HM_AGY_SIGNATURE_PREWARM === '0') return () => {};
    let stopped = false;
    const warm = async () => {
      if (stopped) return;
      const { status, expiresAt } = await this.checkWorkerSignature(true);
      if (stopped || !status.allowed || !expiresAt) return;
      const delay = Math.max(1_000, expiresAt - Date.now() - AGY_SIGNATURE_REFRESH_LEAD_MS);
      timer = setTimeout(warm, delay);
      timer.unref();
    };
    let timer = setTimeout(warm, 0);
    timer.unref();
    return () => { stopped = true; clearTimeout(timer); };
  }

  private async checkWorkerSignature(background: boolean): Promise<SignatureCheck> {
    if (process.platform !== 'win32') return { status: { allowed: false, reason: 'non_windows' } };
    if (process.env.HM_ENABLE_AGY_ACP_WORKER === '0') return { status: { allowed: false, reason: 'disabled' } };
    if (this.profileConfig.authMethod !== 'oauth-personal') return { status: { allowed: false, reason: 'non_consumer' } };
    try {
      const binary = await resolveBinary(this.command, this.binaryOverride);
      if (!binary || !path.isAbsolute(binary) || path.basename(binary).toLowerCase() !== 'agy.exe') {
        return { status: { allowed: false, reason: 'missing_binary' } };
      }
      const identity = await agyBinaryIdentity(binary);
      const cached = agySignatureCache.get(identity);
      const lead = background && cached?.status.allowed ? AGY_SIGNATURE_REFRESH_LEAD_MS : 0;
      if (cached?.expiresAt && cached.expiresAt > Date.now() + lead) return cached;
      const existing = agySignatureInFlight.get(identity);
      if (existing) return await existing;
      const verifying = this.verifyOfficialAgySignature(binary, identity).then(status => {
        agySignatureCache.delete(identity);
        if (!status.allowed && status.reason !== 'unsigned_or_invalid') return { status };
        const entry = {
          status,
          expiresAt: Date.now() + (status.allowed ? AGY_SIGNATURE_TTL_MS : AGY_SIGNATURE_NEGATIVE_TTL_MS),
        };
        agySignatureCache.set(identity, entry);
        while (agySignatureCache.size > AGY_SIGNATURE_MAX_CACHE) {
          const oldest = agySignatureCache.keys().next();
          if (oldest.done) break;
          agySignatureCache.delete(oldest.value);
        }
        return entry;
      });
      agySignatureInFlight.set(identity, verifying);
      return await verifying.finally(() => agySignatureInFlight.delete(identity));
    } catch (err) {
      return { status: {
        allowed: false,
        reason: 'missing_binary',
        detail: err instanceof Error ? err.message : String(err),
      } };
    }
  }

  async canUseOfficialAcpWorker(): Promise<boolean> {
    return (await this.getOfficialAcpWorkerStatus()).allowed;
  }

  private async verifyOfficialAgySignature(binary: string, identity: string): Promise<OfficialAcpWorkerStatus> {
    try {
      const ps = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell\\v1.0', 'powershell.exe');
      const { stdout } = await promisify(execFile)(ps, ['-NoProfile', '-NonInteractive', '-Command',
        "$ErrorActionPreference = 'Stop'; Import-Module (Join-Path $PSHOME 'Modules\\Microsoft.PowerShell.Security\\Microsoft.PowerShell.Security.psd1'); $s = Get-AuthenticodeSignature -LiteralPath $env:HM_AGY_SIGNATURE_FILE; if ($s.Status -eq 'Valid' -and $s.SignerCertificate.GetNameInfo([System.Security.Cryptography.X509Certificates.X509NameType]::SimpleName, $false) -eq 'Google LLC') { 'valid-google' }"
      ], { env: { ...process.env, HM_AGY_SIGNATURE_FILE: binary }, timeout: AGY_SIGNATURE_TIMEOUT_MS, windowsHide: true });
      if (await agyBinaryIdentity(binary) !== identity) {
        return { allowed: false, reason: 'verification_error', detail: 'AGY executable changed during signature verification' };
      }
      const verified = stdout.trim() === 'valid-google';
      return verified
        ? { allowed: true }
        : { allowed: false, reason: 'unsigned_or_invalid' };
    } catch (err) {
      const e = err as { killed?: boolean; signal?: string; code?: string | number; message?: string };
      const timedOut = Boolean(e?.killed) || e?.signal === 'SIGTERM' || /timed?\s*out/i.test(String(e?.message ?? ''));
      return {
        allowed: false,
        reason: timedOut ? 'verification_timeout' : 'verification_error',
        detail: timedOut
          ? `Signature check timed out after ${AGY_SIGNATURE_TIMEOUT_MS}ms`
          : (e?.message ?? String(err)),
      };
    }
  }

  getProfile(): AgyProfileConfig {
    return this.profileConfig;
  }

  updateProfileIdentity(identity: AgyAccountIdentity): void {
    this.profileConfig = {
      ...this.profileConfig,
      identity,
    };
  }

  invalidateProbeCache(): void {
    this.cachedSessionProbe = null;
    this.authRequired = false;
  }

  getLaunchContextSync(binaryPathOverride?: string): AgyLaunchContext {
    if (binaryPathOverride && binaryPathOverride !== this.launchContext.binaryPath) {
      this.launchContext = createAgyLaunchContext({
        instanceId: this.launchContext.instanceId,
        isolationMode: this.launchContext.isolationMode,
        authMethod: this.launchContext.authMethod,
        binaryPath: binaryPathOverride,
        geminiDir: this.launchContext.geminiDir,
        appDataDirName: this.launchContext.appDataDirName,
        runtimeTempDir: this.launchContext.runtimeTempDir,
        extraEnv: this.envWhitelist,
      });
    }
    return this.launchContext;
  }

  ensureProfilePrepared(): void {
    if (this.profilePrepared) return;
    const prepared = prepareAgyProfile(this.profileConfig, {
      profilesRootDir: this.profilesRootDir,
      userHome: this.userHome,
      applyWindowsAcl: this.applyWindowsAcl,
    });
    this.launchContext = createAgyLaunchContext({
      instanceId: this.profileConfig.instanceId,
      isolationMode: this.profileConfig.isolationMode,
      authMethod: this.profileConfig.authMethod,
      binaryPath: this.launchContext.binaryPath,
      geminiDir: prepared.geminiDir,
      appDataDirName: prepared.appDataDirName,
      runtimeTempDir: prepared.runtimeTempDir,
      extraEnv: this.envWhitelist,
    });
    this.profilePrepared = true;
  }

  async getLaunchContext(binaryPathOverride?: string): Promise<AgyLaunchContext> {
    this.ensureProfilePrepared();
    const binaryPath =
      binaryPathOverride ?? (await resolveBinary(this.command, this.binaryOverride));
    return this.getLaunchContextSync(binaryPath ?? this.launchContext.binaryPath);
  }

  protected override buildSpawnEnv(): Record<string, string | undefined> | undefined {
    return this.launchContext.buildEnv({ extraEnv: this.envWhitelist }).env;
  }

  protected override getUnsetEnv(): readonly string[] | undefined {
    return this.launchContext.buildEnv({ extraEnv: this.envWhitelist }).unsetEnv;
  }

  protected override buildLaunchArgs(source?: DiscoveredCliSession['source']): string[] {
    return this.launchContext.buildAcpArgs({ baseArgs: this.args, source });
  }

  override async probePassive() {
    const info = await super.probePassive();
    const enrichedModels = this.enrichModelsWithObservedEfforts(info.models);
    const defaultModelId = this.resolveCollapsedDefaultModelId(info.defaultModelId, enrichedModels);
    if (
      info.health === 'ready' &&
      this.profileConfig.isolationMode === 'profile_isolated' &&
      this.profileConfig.authMethod === 'oauth-personal' &&
      !this.launchContext.hasLocalTokenFile()
    ) {
      return {
        ...info,
        models: enrichedModels,
        defaultModelId,
        health: 'unauthenticated' as const,
        healthMessage: 'AGY 隔离账号尚未登录，请在设置中完成官方 Google 登录',
      };
    }
    return {
      ...info,
      models: enrichedModels,
      defaultModelId,
    };
  }

  override async probe() {
    const canProbeAcp =
      this.profileConfig.isolationMode !== 'profile_isolated' ||
      this.profileConfig.authMethod !== 'oauth-personal' ||
      this.launchContext.hasLocalTokenFile();
    if (canProbeAcp) {
      try {
        await this.probeAcpSessionMetadata(undefined, true);
      } catch {
        // Fall back to passive CLI probe when ACP session metadata probe fails
      }
    }
    return this.probePassive();
  }

  override async readUsageLimits(): Promise<AdapterUsageLimitResult> {
    const ctx = this.getLaunchContextSync();
    const loggedIn = !this.authRequired && (Boolean(this.cachedSessionProbe) || ctx.hasLocalTokenFile());
    const base = await probeAgyUsageViaCli(ctx, {
      loggedIn,
      accountLabel: this.profileConfig.identity?.emailLabel ?? null,
      fallbackTierName:
        this.cachedSessionProbe?.snapshot.tierName ?? this.profileConfig.identity?.tierName ?? null,
    });
    const local = summarizeAgyLocalTranscripts(ctx.appDataPath, this.id);
    if (local.callCount > 0) {
      base.lifetimeTokens = local.lifetimeTokens;
      base.peakDailyTokens = local.peakDailyTokens;
      base.currentStreakDays = local.currentStreakDays;
      base.longestStreakDays = local.longestStreakDays;
      base.dailyBuckets = local.dailyBuckets;
      base.loggedIn = true;
      base.error = null;
    }
    return base;
  }

  override async createSession(config: AdapterSessionConfig) {
    this.ensureProfilePrepared();
    const resolved = resolveAgyTurnConfig({
      accountDefaults: this.profileConfig.defaults,
      session: {
        ...(config.model !== undefined ? { model: config.model } : {}),
        ...(config.reasoningEffort !== undefined ? { reasoningEffort: config.reasoningEffort } : {}),
        permissionMode: config.permissionMode,
      },
      fallbackPermissionMode: config.permissionMode,
    });
    return super.createSession({
      ...config,
      model: resolved.effectiveRequested.model,
      reasoningEffort: resolved.effectiveRequested.reasoningEffort,
      permissionMode: resolved.effectiveRequested.permissionMode,
    });
  }

  override async probeAcpSessionMetadata(binaryPathOverride?: string, forceRefresh = false) {
    this.ensureProfilePrepared();
    const snap = await super.probeAcpSessionMetadata(binaryPathOverride, forceRefresh);
    const models = this.enrichModelsWithObservedEfforts(snap.models);
    return {
      ...snap,
      models,
      defaultModelId: this.resolveCollapsedDefaultModelId(snap.defaultModelId, models),
    };
  }

  override async readHistory(session: DiscoveredCliSession, cwd: string): Promise<HistoryMessage[]> {
    this.ensureProfilePrepared();
    return super.readHistory(session, cwd);
  }
}

export function createAgyDriverFactory(opts: {
  readonly profilesRootDir: string;
  readonly binaryOverride?: string;
  readonly getProfileConfig?: (instanceId: string) => AgyProfileConfig | undefined;
}): HarnessDriverFactory {
  return (instance) => {
    const storedProfile = opts.getProfileConfig?.(instance.instanceId);
    const hasCustomHome = Boolean(instance.homeDir?.trim());
    const profile: AgyProfileConfig = storedProfile ?? {
      instanceId: instance.instanceId,
      displayName: instance.displayName,
      description: instance.description,
      isolationMode:
        instance.instanceId === 'agy' && !hasCustomHome ? 'official_default' : 'profile_isolated',
      authMethod: 'oauth-personal',
      geminiDir: instance.homeDir?.trim() || undefined,
      appDataDirName: DEFAULT_AGY_APP_DATA_DIR_NAME,
      binaryPath: instance.binaryPath ?? opts.binaryOverride,
      defaults: {
        linkGlobalSkills: true,
        syncGlobalRules: true,
        additionalDirectories: [],
      },
      enabled: instance.enabled,
    };

    return new AgyAdapter({
      profile,
      profilesRootDir: opts.profilesRootDir,
      binaryOverride: instance.binaryPath ?? opts.binaryOverride,
      envWhitelist: instance.sanitizedEnv,
      continuationKey: instance.continuationKey,
    });
  };
}

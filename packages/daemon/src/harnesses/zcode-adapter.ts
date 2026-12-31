import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  ApprovalDecision,
  HarnessCapabilities,
  HarnessCapabilitiesV2,
  HarnessDriverId,
  HarnessInfo,
  HarnessKind,
  HarnessModelInfo,
  HarnessPresentationMeta,
  PermissionMode,
  ToolKind,
} from '@harnessmate/protocol';
import {
  AcpAdapter,
  type AcpAdapterOptions,
  type AcpFlavorPolicy,
  type AcpPermissionOption,
  type AcpSessionNewResult,
  classifyAcpRisk,
  evaluateClientGuardPermissionPolicy,
  mapAcpToolKind,
  matchAdvertisedAcpMode,
} from './acp/strict-acp-adapter.js';
import { buildPromptWithFileAttachments } from './codex-adapter.js';
import type { HistoryMessage } from './history-scanner.js';
import { StdioJsonRpcClient, type JsonRpcServerRequest } from './jsonrpc.js';
import { DEFAULT_STRIP_ENV_KEYS, execCliQuick, resolveBinary, spawnCliProcess } from './process.js';
import type {
  AdapterSessionConfig,
  AdapterSessionHandle,
  HarnessAdapter,
  NormalizedAdapterEvent,
  TurnInput,
} from './types.js';

export const ZCODE_PRESENTATION: HarnessPresentationMeta = {
  shortLabel: 'ZCode',
  accentColor: '#0F766E',
  softBg: 'rgba(15, 118, 110, 0.12)',
  tagline: 'ZCode · GLM Coding Agent',
};

const RESERVED_ENV_SET = new Set<string>(DEFAULT_STRIP_ENV_KEYS);

export type ZCodeTransportMode = 'auto' | 'acp' | 'app-server';

export function classifyZCodeModelGroup(modelId: string): string {
  const lower = modelId.toLowerCase();
  if (lower.includes('glm') || lower.includes('z.ai') || lower.includes('zhipu')) return 'Zhipu GLM';
  if (lower.includes('deepseek')) return 'DeepSeek';
  if (lower.includes('claude')) return 'Anthropic Claude';
  if (lower.includes('gpt') || lower.includes('codex')) return 'OpenAI';
  return 'ZCode';
}

export function readZCodeConfigModels(homeDir?: string): {
  models: HarnessModelInfo[];
  defaultModelId: string | null;
  accountSummary: string | null;
} {
  const roots = [
    homeDir?.trim(),
    process.env.ZCODE_HOME?.trim(),
    path.join(os.homedir(), '.zcode'),
  ].filter((v): v is string => Boolean(v));

  const seen = new Set<string>();
  const models: HarnessModelInfo[] = [];
  let defaultModelId: string | null = null;
  let accountSummary: string | null = null;

  for (const root of roots) {
    const candidates = [
      path.join(root, 'v2', 'config.json'),
      path.join(root, 'config.json'),
    ];
    for (const file of candidates) {
      if (!fs.existsSync(file)) continue;
      try {
        const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
        const activeModel =
          (typeof raw.model === 'string' && raw.model.trim()) ||
          (typeof raw.defaultModel === 'string' && raw.defaultModel.trim()) ||
          (typeof raw.default_model === 'string' && raw.default_model.trim()) ||
          null;
        if (activeModel) {
          defaultModelId = activeModel;
        }
        if (typeof raw.account === 'string' && raw.account.trim()) {
          accountSummary = raw.account.trim();
        } else if (raw.auth && typeof raw.auth === 'object') {
          const authRec = raw.auth as Record<string, unknown>;
          if (typeof authRec.email === 'string' && authRec.email.trim()) {
            accountSummary = authRec.email.trim();
          } else if (typeof authRec.plan === 'string' && authRec.plan.trim()) {
            accountSummary = `Z.ai (${authRec.plan.trim()})`;
          }
        }
        const rawModels = Array.isArray(raw.models)
          ? raw.models
          : raw.providers && typeof raw.providers === 'object'
            ? Object.values(raw.providers as Record<string, Record<string, unknown>>).flatMap((p) =>
                Array.isArray(p?.models) ? p.models : [],
              )
            : [];
        for (const item of rawModels) {
          const id =
            typeof item === 'string'
              ? item.trim()
              : item && typeof item === 'object'
                ? String((item as Record<string, unknown>).id ?? (item as Record<string, unknown>).model ?? '').trim()
                : '';
          if (!id || seen.has(id)) continue;
          seen.add(id);
          const displayName =
            item && typeof item === 'object' && typeof (item as Record<string, unknown>).name === 'string'
              ? String((item as Record<string, unknown>).name).trim()
              : id;
          models.push({
            id,
            displayName,
            group: classifyZCodeModelGroup(id),
            isDefault: defaultModelId ? id === defaultModelId : models.length === 0,
            inputModalities: ['text', 'image'],
          });
        }
        if (defaultModelId && !seen.has(defaultModelId)) {
          seen.add(defaultModelId);
          models.unshift({
            id: defaultModelId,
            displayName: defaultModelId,
            group: classifyZCodeModelGroup(defaultModelId),
            isDefault: true,
            inputModalities: ['text', 'image'],
          });
        }
        if (models.length > 0) {
          return { models, defaultModelId: defaultModelId ?? models[0]!.id, accountSummary };
        }
      } catch {
        // Ignore malformed optional ZCode config
      }
    }
  }

  return { models, defaultModelId, accountSummary };
}

function findBundledZCodeDesktopScript(): string | null {
  const candidates: string[] = [];
  if (process.env.ZCODE_BIN?.trim()) {
    candidates.push(process.env.ZCODE_BIN.trim());
  }
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || '';
    const programFiles = process.env.ProgramFiles || '';
    if (localAppData) {
      candidates.push(
        path.join(localAppData, 'Programs', 'ZCode', 'resources', 'glm', 'zcode.cjs'),
        path.join(localAppData, 'ZCode', 'resources', 'glm', 'zcode.cjs'),
      );
    }
    if (programFiles) {
      candidates.push(path.join(programFiles, 'ZCode', 'resources', 'glm', 'zcode.cjs'));
    }
  } else if (process.platform === 'darwin') {
    candidates.push(
      '/Applications/ZCode.app/Contents/Resources/glm/zcode.cjs',
      path.join(os.homedir(), 'Applications', 'ZCode.app', 'Contents', 'Resources', 'glm', 'zcode.cjs'),
    );
  } else {
    candidates.push(
      '/opt/ZCode/resources/glm/zcode.cjs',
      path.join(os.homedir(), '.local', 'share', 'zcode', 'resources', 'glm', 'zcode.cjs'),
    );
  }
  for (const candidate of candidates) {
    try {
      if (fs.statSync(candidate).isFile()) {
        return candidate;
      }
    } catch {
      // continue
    }
  }
  return null;
}

export class ZCodeAcpFlavorPolicy implements AcpFlavorPolicy {
  readonly flavor = 'zcode' as const;
  readonly defaultDriverId = 'zcode' as const;
  readonly permissionModes: PermissionMode[] = ['plan', 'manual', 'accept_edits', 'auto'];
  readonly presentation: HarnessPresentationMeta = ZCODE_PRESENTATION;
  readonly defaultNativeCommands: string[] = [];

  constructor(private readonly homeDir?: string) {}

  resolveContinuationKey(opts: AcpAdapterOptions): string | undefined {
    const home = opts.env?.ZCODE_HOME?.trim() || opts.appDataDir?.trim();
    return home ? `zcode:home:${path.resolve(home)}` : undefined;
  }

  buildLaunchArgs(baseArgs: readonly string[]): string[] {
    return [...baseArgs];
  }

  async probeCliModels(): Promise<HarnessModelInfo[]> {
    return readZCodeConfigModels(this.homeDir).models;
  }

  readIndexedHistory(): HistoryMessage[] {
    return [];
  }

  classifyModelGroup(modelId: string): string {
    return classifyZCodeModelGroup(modelId);
  }

  extractTierName(_sessRes: AcpSessionNewResult): string | null {
    return null;
  }

  resolveModeWithEnforcement(
    requested: string,
    advertised: Array<{ id: string; name?: string }> | undefined,
    permissionMode: PermissionMode,
  ): { modeId: string; enforcement: 'native' | 'client_guard' } {
    return matchAdvertisedAcpMode(requested, advertised, permissionMode);
  }

  resolveModeId(
    requested: string,
    advertised: Array<{ id: string; name?: string }> | undefined,
    permissionMode: PermissionMode,
  ): string {
    return matchAdvertisedAcpMode(requested, advertised, permissionMode).modeId;
  }

  shouldThrowOnModeError(): boolean {
    return false;
  }

  canRunNativeCliCommand(): boolean {
    return false;
  }

  async executeNativeCliCommand(
    _binaryPath: string,
    _config: AdapterSessionConfig,
    _command: string,
  ): Promise<{ conversation_id?: string; response?: string }> {
    throw new Error('ZCode adapter does not support vendor CLI slash subcommands');
  }

  evaluatePermissionPolicy(
    params: Record<string, unknown>,
    options: AcpPermissionOption[],
    permissionMode: PermissionMode,
  ): { outcome: { outcome: 'selected'; optionId: string } | { outcome: 'cancelled' } } | null {
    return evaluateClientGuardPermissionPolicy(params, options, permissionMode);
  }
}

interface ResolvedZCodeLaunch {
  mode: 'acp' | 'app-server';
  executable: string;
  args: string[];
  displayBinaryPath: string;
}

export interface ZCodeAdapterOptions {
  instanceId?: string;
  displayName?: string;
  description?: string;
  binaryPath?: string;
  transport?: ZCodeTransportMode;
  extraArgs?: string[];
  homeDir?: string;
  continuationKey?: string;
  apiBaseUrl?: string;
  authToken?: string;
  envWhitelist?: Record<string, string>;
}

/**
 * ZCode adapter supporting both:
 * 1) Standard ACP over stdio (`zcode-acp-server` / `zcode-acp`, or explicit `transport: 'acp'`)
 * 2) Native ZCode app-server over stdio (`zcode app-server --stdio` or Desktop `zcode.cjs app-server --stdio`)
 */
export class ZCodeAdapter implements HarnessAdapter {
  readonly id: string;
  readonly kind: HarnessKind = 'zcode';
  readonly driverId: HarnessDriverId = 'zcode';
  readonly continuationKey: string;
  readonly displayName: string;
  readonly description: string;
  readonly protocolLabel = 'ZCode (ACP / App-Server Stdio)';
  readonly presentation: HarnessPresentationMeta = ZCODE_PRESENTATION;
  readonly capabilities: HarnessCapabilities = {
    streaming: true,
    interactiveApproval: true,
    reasoningEfforts: ['low', 'medium', 'high'],
    permissionModes: ['plan', 'manual', 'accept_edits', 'auto'],
    sessionResume: true,
    sessionFork: false,
    imageInput: true,
    subagents: true,
  };
  get pluginMcpTransport(): 'acp' | undefined {
    // The native app-server has no session MCP injection. For auto mode the
    // actual live handle is the final authority after protocol selection.
    return this.transportPreference === 'app-server' ? undefined : 'acp';
  }

  private readonly binaryOverride?: string;
  private readonly transportPreference: ZCodeTransportMode;
  private readonly extraArgs: string[];
  private readonly homeDir?: string;
  private readonly apiBaseUrl?: string;
  private readonly authToken?: string;
  private readonly envWhitelist?: Record<string, string>;
  private cachedAcpAdapter: AcpAdapter | null = null;
  private cachedAcpKey: string | null = null;
  private lastResolvedMode: 'acp' | 'app-server' = 'acp';

  constructor(binaryOverride?: string, opts: ZCodeAdapterOptions = {}) {
    this.id = opts.instanceId?.trim() || 'zcode';
    this.homeDir = opts.homeDir?.trim() ? path.resolve(opts.homeDir.trim()) : undefined;
    this.continuationKey =
      opts.continuationKey?.trim() ||
      (this.homeDir ? `zcode:home:${this.homeDir}` : `zcode:instance:${this.id}`);
    this.displayName = opts.displayName?.trim() || 'ZCode';
    this.description =
      opts.description?.trim() ||
      '接入本机 ZCode (支持 zcode-acp-server ACP 协议与 zcode app-server --stdio 原生协议)，驱动 GLM 编程智能体。';
    this.binaryOverride = opts.binaryPath?.trim() || binaryOverride?.trim() || undefined;
    this.transportPreference = opts.transport ?? 'auto';
    this.extraArgs = opts.extraArgs ?? [];
    this.apiBaseUrl = opts.apiBaseUrl?.trim() || undefined;
    this.authToken = opts.authToken?.trim() || undefined;
    this.envWhitelist = opts.envWhitelist;
  }

  get capabilitiesV2(): HarnessCapabilitiesV2 {
    if (this.lastResolvedMode === 'acp' && this.cachedAcpAdapter) {
      return this.cachedAcpAdapter.capabilitiesV2;
    }
    return {
      ...this.capabilities,
      transport: this.lastResolvedMode === 'acp' ? 'acp_stdio' : 'jsonrpc_stdio',
      historyInjectionMode: 'inline',
      supportsNativeRollback: false,
      supportsActiveSteering: false,
      supportsUsageLimits: false,
      supportsDynamicOptions: this.lastResolvedMode === 'acp',
      nativeCommands: [],
      optionDescriptors: this.lastResolvedMode === 'acp' && this.cachedAcpAdapter
        ? this.cachedAcpAdapter.optionDescriptors
        : [],
    };
  }

  private buildSpawnEnv(): Record<string, string> {
    const merged: Record<string, string> = {};
    if (this.homeDir) {
      merged.ZCODE_HOME = this.homeDir;
    }
    if (this.apiBaseUrl) {
      merged.ZAI_BASE_URL = this.apiBaseUrl;
    }
    if (this.authToken) {
      merged.ZAI_API_KEY = this.authToken;
      merged.ZHIPU_API_KEY = this.authToken;
    }
    if (this.envWhitelist) {
      for (const [k, v] of Object.entries(this.envWhitelist)) {
        if (!k || RESERVED_ENV_SET.has(k)) continue;
        merged[k] = v;
      }
    }
    return merged;
  }

  async resolveLaunch(): Promise<ResolvedZCodeLaunch | null> {
    if (this.binaryOverride) {
      const candidate = this.binaryOverride;
      const isJsBundle = /\.(cjs|mjs|js)$/i.test(candidate);
      const existsAsScript = isJsBundle && fs.existsSync(candidate);
      const resolved = existsAsScript ? path.resolve(candidate) : await resolveBinary(candidate);
      if (!resolved) return null;

      const baseName = path.basename(resolved).toLowerCase();
      const wantsAcp =
        this.transportPreference === 'acp' ||
        (this.transportPreference === 'auto' && baseName.includes('acp'));

      if (wantsAcp) {
        return {
          mode: 'acp',
          executable: existsAsScript ? process.execPath : resolved,
          args: existsAsScript ? [resolved, ...this.extraArgs] : [...this.extraArgs],
          displayBinaryPath: resolved,
        };
      }
      return {
        mode: 'app-server',
        executable: existsAsScript ? process.execPath : resolved,
        args: existsAsScript
          ? [resolved, 'app-server', '--stdio', ...this.extraArgs]
          : ['app-server', '--stdio', ...this.extraArgs],
        displayBinaryPath: resolved,
      };
    }

    if (this.transportPreference !== 'app-server') {
      const acpBin =
        (await resolveBinary('zcode-acp-server')) ?? (await resolveBinary('zcode-acp'));
      if (acpBin) {
        return {
          mode: 'acp',
          executable: acpBin,
          args: [...this.extraArgs],
          displayBinaryPath: acpBin,
        };
      }
      if (this.transportPreference === 'acp') {
        return null;
      }
    }

    const cliBin = await resolveBinary('zcode');
    if (cliBin) {
      return {
        mode: 'app-server',
        executable: cliBin,
        args: ['app-server', '--stdio', ...this.extraArgs],
        displayBinaryPath: cliBin,
      };
    }

    const bundledScript = findBundledZCodeDesktopScript();
    if (bundledScript) {
      return {
        mode: 'app-server',
        executable: process.execPath,
        args: [bundledScript, 'app-server', '--stdio', ...this.extraArgs],
        displayBinaryPath: bundledScript,
      };
    }

    return null;
  }

  private getOrCreateAcpAdapter(launch: ResolvedZCodeLaunch): AcpAdapter {
    const cacheKey = `${launch.executable}::${launch.args.join('\0')}`;
    if (this.cachedAcpAdapter && this.cachedAcpKey === cacheKey) {
      return this.cachedAcpAdapter;
    }
    const env = this.buildSpawnEnv();
    const adapter = new AcpAdapter({
      id: this.id,
      kind: 'zcode',
      driverId: 'zcode',
      displayName: this.displayName,
      description: this.description,
      command: launch.executable,
      args: launch.args,
      binaryOverride: launch.executable,
      ...(Object.keys(env).length > 0 ? { env } : {}),
      ...(this.homeDir ? { appDataDir: this.homeDir } : {}),
      continuationKey: this.continuationKey,
      flavor: 'zcode',
      flavorPolicy: new ZCodeAcpFlavorPolicy(this.homeDir),
      presentation: ZCODE_PRESENTATION,
    });
    this.cachedAcpAdapter = adapter;
    this.cachedAcpKey = cacheKey;
    return adapter;
  }

  async probePassive(): Promise<HarnessInfo> {
    const launch = await this.resolveLaunch();
    if (!launch) {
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
        healthMessage: 'zcode / zcode-acp-server not found in PATH or ZCode Desktop bundle',
        capabilities: this.capabilities,
        capabilitiesV2: this.capabilitiesV2,
        presentation: this.presentation,
        models: [],
        defaultModelId: null,
        accountSummary: null,
      };
    }

    this.lastResolvedMode = launch.mode;
    if (launch.mode === 'acp') {
      const acp = this.getOrCreateAcpAdapter(launch);
      const info = await acp.probePassive();
      return {
        ...info,
        binaryPath: launch.displayBinaryPath,
        protocolLabel: 'ZCode ACP (JSON-RPC 2.0)',
      };
    }

    const env = this.buildSpawnEnv();
    const versionArgs =
      launch.executable === process.execPath && launch.args[0]?.endsWith('.cjs')
        ? [launch.args[0]!, '--version']
        : ['--version'];
    const verRes = await execCliQuick(launch.executable, versionArgs, 10_000, {
      env: Object.keys(env).length > 0 ? env : undefined,
      input: '',
    });
    const verText = `${verRes.stdout}\n${verRes.stderr}`.trim();
    const version =
      verText.match(/(\d+\.\d+\.\d+[\w.-]*)/)?.[1] ?? (verText.split(/\r?\n/)[0] || null);
    const localCfg = readZCodeConfigModels(this.homeDir);

    return {
      id: this.id,
      kind: this.kind,
      driverId: this.driverId,
      instanceId: this.id,
      continuationKey: this.continuationKey,
      displayName: this.displayName,
      description: this.description,
      protocolLabel: 'ZCode App-Server (NDJSON Stdio)',
      binaryPath: launch.displayBinaryPath,
      version,
      health: verRes.exitCode === 0 ? 'ready' : 'degraded',
      ...(verRes.exitCode !== 0 ? { healthMessage: verText.slice(0, 200) } : {}),
      capabilities: this.capabilities,
      capabilitiesV2: this.capabilitiesV2,
      presentation: this.presentation,
      models: localCfg.models,
      defaultModelId: localCfg.defaultModelId,
      accountSummary: localCfg.accountSummary,
    };
  }

  async probe(): Promise<HarnessInfo> {
    const launch = await this.resolveLaunch();
    if (!launch) {
      return this.probePassive();
    }
    this.lastResolvedMode = launch.mode;
    if (launch.mode === 'acp') {
      const acp = this.getOrCreateAcpAdapter(launch);
      try {
        await acp.probeAcpSessionMetadata(launch.executable, true);
      } catch {
        // Fall back to passive probe metadata
      }
      const info = await acp.probePassive();
      return {
        ...info,
        binaryPath: launch.displayBinaryPath,
        protocolLabel: 'ZCode ACP (JSON-RPC 2.0)',
      };
    }
    return this.probePassive();
  }

  async createSession(config: AdapterSessionConfig): Promise<AdapterSessionHandle> {
    const launch = await this.resolveLaunch();
    if (!launch) {
      throw new Error('ZCode binary (zcode-acp-server / zcode) not found.');
    }
    this.lastResolvedMode = launch.mode;
    if (launch.mode === 'acp') {
      return this.getOrCreateAcpAdapter(launch).createSession(config);
    }

    const env = this.buildSpawnEnv();
    const child = spawnCliProcess(launch.executable, launch.args, {
      cwd: config.cwd,
      env: Object.keys(env).length > 0 ? env : undefined,
    });
    const handle = new ZCodeAppServerSessionHandle(child, config);
    try {
      await handle.initialize();
      return handle;
    } catch (err) {
      await handle.dispose();
      throw err;
    }
  }
}

interface PendingZCodeApproval {
  rpcId?: string | number;
  requestId: string;
}

class ZCodeAppServerSessionHandle implements AdapterSessionHandle {
  private readonly listeners = new Set<(event: NormalizedAdapterEvent) => void>();
  private readonly earlyBuffer: NormalizedAdapterEvent[] = [];
  private readonly rpc: StdioJsonRpcClient;
  private readonly pendingApprovals = new Map<string, PendingZCodeApproval>();
  private _nativeSessionId: string | null = null;
  private currentTurnId: string | null = null;
  private currentModel: string | null;
  private currentPermissionMode: PermissionMode;
  private assistantAccum = '';
  private thinkingAccum = '';
  private disposed = false;

  constructor(
    child: ReturnType<typeof spawnCliProcess>,
    private readonly config: AdapterSessionConfig,
  ) {
    this.currentModel = config.model ?? null;
    this.currentPermissionMode = config.permissionMode;
    this.rpc = new StdioJsonRpcClient(child, {
      onNotification: (method, params) => this.handleNotification(method, params),
      onServerRequest: (req) => this.handleServerRequest(req),
      onDiagnostic: (stream, message) =>
        this.emit({ type: 'diagnostic.log', level: 'info', stream, message }),
      onExit: (code, signal) => {
        if (this.currentTurnId) {
          const turnId = this.currentTurnId;
          this.currentTurnId = null;
          this.emit({
            type: 'turn.failed',
            turnId,
            message: `ZCode app-server exited unexpectedly (code=${code}, signal=${signal})`,
          });
        }
      },
    });
  }

  get nativeSessionId(): string | null {
    return this._nativeSessionId;
  }

  async initialize(): Promise<void> {
    try {
      await this.rpc.request(
        'initialize',
        {
          clientInfo: { name: 'harnessmate-desktop', version: '0.3.0' },
        },
        10_000,
      );
    } catch {
      // Some zcode app-server builds start directly at session/create without requiring initialize
    }

    const createFresh = async (): Promise<string> => {
      const res = (await this.rpc.request(
        'session/create',
        {
          cwd: this.config.cwd,
          workspace: this.config.cwd,
          ...(this.currentModel ? { model: this.currentModel } : {}),
          permissionMode: mapZCodePermissionMode(this.currentPermissionMode),
        },
        20_000,
      )) as { sessionId?: string; id?: string; session?: { id?: string } };
      const sid = res?.sessionId ?? res?.id ?? res?.session?.id;
      if (!sid) {
        throw new Error('ZCode app-server session/create did not return a sessionId');
      }
      return sid;
    };

    if (this.config.nativeSessionId) {
      try {
        const res = (await this.rpc.request(
          'session/resume',
          {
            sessionId: this.config.nativeSessionId,
            cwd: this.config.cwd,
          },
          20_000,
        )) as { sessionId?: string; id?: string };
        this._nativeSessionId = res?.sessionId ?? res?.id ?? this.config.nativeSessionId;
      } catch (err) {
        if (this.config.requireNativeResume) throw err;
        this._nativeSessionId = await createFresh();
      }
    } else {
      this._nativeSessionId = await createFresh();
    }

    try {
      await this.rpc.request('session/subscribe', { sessionId: this._nativeSessionId }, 5_000);
    } catch {
      // Optional depending on app-server version
    }

    this.emit({ type: 'native_session_ready', nativeSessionId: this._nativeSessionId });
    if (this.currentModel) {
      this.emit({ type: 'model.confirmed', actualModel: this.currentModel });
    }
  }

  syncPermissionMode(mode: PermissionMode): void {
    this.currentPermissionMode = mode;
  }

  async updateConfig(patch: Partial<AdapterSessionConfig>): Promise<void> {
    if (patch.permissionMode) {
      this.currentPermissionMode = patch.permissionMode;
    }
    if (patch.model && patch.model !== this.currentModel && this._nativeSessionId) {
      try {
        await this.rpc.request(
          'session/setModel',
          { sessionId: this._nativeSessionId, model: patch.model },
          6_000,
        );
        this.currentModel = patch.model;
        this.emit({ type: 'model.confirmed', actualModel: patch.model });
      } catch (err) {
        this.emit({
          type: 'diagnostic.log',
          level: 'warn',
          stream: 'protocol',
          message: `ZCode session/setModel failed: ${err instanceof Error ? err.message : String(err)}`,
        });
      }
    }
  }

  async sendTurn(
    input: TurnInput,
  ): Promise<{ driverUsed?: import('@harnessmate/protocol').ContextInjectionDriver }> {
    if (!this._nativeSessionId || this.disposed) {
      throw new Error('ZCode session is not initialized');
    }
    if (input.model || input.permissionMode) {
      await this.updateConfig({
        model: input.model,
        permissionMode: input.permissionMode,
      });
    }

    this.currentTurnId = input.turnId;
    this.assistantAccum = '';
    this.thinkingAccum = '';
    this.emit({ type: 'turn.started', turnId: input.turnId });

    const baseText = buildPromptWithFileAttachments(input.text, input.attachments);
    const promptText = input.contextSync
      ? `${input.contextSync.deltaMarkdown}\n\n---\n\n${baseText}`
      : baseText;
    const driverUsed = input.contextSync ? ('prompt_envelope' as const) : undefined;
    if (driverUsed && input.contextSync) {
      input.contextSync.onDispatch?.(driverUsed, input.contextSync.deltaMarkdown);
    }

    const turnId = input.turnId;
    void this.rpc
      .request<{ stopReason?: string; text?: string }>(
        'session/send',
        {
          sessionId: this._nativeSessionId,
          content: promptText,
          text: promptText,
          ...(this.currentModel ? { model: this.currentModel } : {}),
          permissionMode: mapZCodePermissionMode(this.currentPermissionMode),
        },
        15 * 60_000,
      )
      .then(
        (res) => {
          // Some app-server implementations settle on session/send response rather than a separate turn.completed event.
          if (this.currentTurnId !== turnId) return;
          if (typeof res?.text === 'string' && res.text && !this.assistantAccum) {
            this.assistantAccum = res.text;
            this.emit({ type: 'message.assistant.delta', turnId, text: res.text });
          }
          if (res?.stopReason) {
            this.settleTurnCompleted(turnId, res.stopReason);
          }
        },
        (err: Error) => {
          if (this.currentTurnId !== turnId) return;
          this.currentTurnId = null;
          this.emit({ type: 'turn.failed', turnId, message: err.message });
        },
      );

    return { driverUsed };
  }

  async interrupt(): Promise<void> {
    if (!this._nativeSessionId) return;
    try {
      await this.rpc.request('session/cancel', { sessionId: this._nativeSessionId }, 3_000);
    } catch {
      this.rpc.notify('session/cancel', { sessionId: this._nativeSessionId });
    }
    if (this.currentTurnId) {
      const turnId = this.currentTurnId;
      this.currentTurnId = null;
      this.emit({ type: 'turn.cancelled', turnId });
    }
  }

  async resolveApproval(nativeRequestId: string, decision: ApprovalDecision, comment?: string): Promise<void> {
    const pending = this.pendingApprovals.get(nativeRequestId);
    if (!pending) return;
    this.pendingApprovals.delete(nativeRequestId);
    const approved = decision === 'allow_once' || decision === 'allow_session';
    const payload = {
      sessionId: this._nativeSessionId,
      requestId: pending.requestId,
      decision: decision === 'allow_session' ? 'allow_always' : approved ? 'allow' : 'deny',
      approved,
      ...(comment ? { comment } : {}),
    };
    if (pending.rpcId !== undefined) {
      this.rpc.respond(pending.rpcId, payload);
    } else {
      this.rpc.notify('permission/respond', payload);
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.pendingApprovals.clear();
    await this.rpc.dispose();
  }

  onEvent(listener: (event: NormalizedAdapterEvent) => void): () => void {
    this.listeners.add(listener);
    if (this.earlyBuffer.length > 0) {
      const queued = this.earlyBuffer.splice(0, this.earlyBuffer.length);
      for (const ev of queued) listener(ev);
    }
    return () => this.listeners.delete(listener);
  }

  private emit(event: NormalizedAdapterEvent): void {
    if (this.listeners.size === 0) {
      this.earlyBuffer.push(event);
      return;
    }
    for (const listener of this.listeners) listener(event);
  }

  private settleTurnCompleted(turnId: string, stopReason = 'end_turn'): void {
    if (this.currentTurnId !== turnId) return;
    this.currentTurnId = null;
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
    if (stopReason === 'cancelled') {
      this.emit({ type: 'turn.cancelled', turnId });
    } else {
      this.emit({ type: 'turn.completed', turnId, stopReason });
    }
  }

  private handleServerRequest(req: JsonRpcServerRequest): void {
    const params = (req.params ?? {}) as Record<string, unknown>;
    if (req.method === 'permission/request' || req.method === 'approval/request') {
      const requestId = String(params.requestId ?? req.id);
      this.handlePermissionRequest(requestId, params, req.id);
      return;
    }
    this.rpc.respondError(req.id, -32601, `Unsupported ZCode client method: ${req.method}`);
  }

  private handlePermissionRequest(
    requestId: string,
    params: Record<string, unknown>,
    rpcId?: string | number,
  ): void {
    const toolName = String(params.toolName ?? params.tool ?? params.title ?? 'Tool Permission');
    const toolKind: ToolKind = mapAcpToolKind(String(params.toolKind ?? params.kind ?? toolName));
    if (this.currentPermissionMode === 'auto') {
      const resp = { sessionId: this._nativeSessionId, requestId, decision: 'allow_always', approved: true };
      if (rpcId !== undefined) this.rpc.respond(rpcId, resp);
      else this.rpc.notify('permission/respond', resp);
      return;
    }
    if (
      this.currentPermissionMode === 'accept_edits' &&
      (toolKind === 'file_read' || toolKind === 'file_edit' || toolKind === 'search')
    ) {
      const resp = { sessionId: this._nativeSessionId, requestId, decision: 'allow', approved: true };
      if (rpcId !== undefined) this.rpc.respond(rpcId, resp);
      else this.rpc.notify('permission/respond', resp);
      return;
    }
    if (this.currentPermissionMode === 'plan' && (toolKind === 'file_edit' || toolKind === 'shell')) {
      const resp = { sessionId: this._nativeSessionId, requestId, decision: 'deny', approved: false };
      if (rpcId !== undefined) this.rpc.respond(rpcId, resp);
      else this.rpc.notify('permission/respond', resp);
      return;
    }

    const summary = String(params.summary ?? params.title ?? `ZCode 请求执行 ${toolName}`);
    const nativeRequestId = `zcode_req_${requestId}`;
    this.pendingApprovals.set(nativeRequestId, { rpcId, requestId });
    this.emit({
      type: 'approval.requested',
      turnId: this.currentTurnId ?? 'turn_unknown',
      nativeRequestId,
      toolName,
      toolKind,
      summary,
      input: params.input ?? params.arguments ?? params,
      ...(typeof params.diffPreview === 'string' ? { diffPreview: params.diffPreview } : {}),
      riskLevel: classifyAcpRisk(toolKind, summary),
    });
  }

  private handleNotification(method: string, rawParams: unknown): void {
    const params = (rawParams && typeof rawParams === 'object' ? rawParams : {}) as Record<string, unknown>;
    const payload =
      method === 'session/event' && params.event && typeof params.event === 'object'
        ? (params.event as Record<string, unknown>)
        : params;
    const eventType = String(payload.type ?? method);
    const turnId = this.currentTurnId ?? 'turn_bg';

    switch (eventType) {
      case 'model.streaming': {
        const deltaType = String(payload.deltaType ?? payload.kind ?? '');
        const text =
          typeof payload.text_delta === 'string'
            ? payload.text_delta
            : typeof payload.textDelta === 'string'
              ? payload.textDelta
              : typeof payload.text === 'string'
                ? payload.text
                : '';
        const thinking =
          typeof payload.thinking_delta === 'string'
            ? payload.thinking_delta
            : typeof payload.reasoning_delta === 'string'
              ? payload.reasoning_delta
              : deltaType === 'thinking' || deltaType === 'reasoning'
                ? text
                : '';
        if (thinking) {
          this.thinkingAccum += thinking;
          this.emit({ type: 'thinking.delta', turnId, text: thinking });
        } else if (text) {
          this.assistantAccum += text;
          this.emit({ type: 'message.assistant.delta', turnId, text });
        }
        break;
      }

      case 'tool.started':
      case 'tool.call': {
        const toolCallId = String(payload.toolCallId ?? payload.callId ?? payload.id ?? `zcode_tc_${Date.now()}`);
        const toolName = String(payload.toolName ?? payload.name ?? 'tool');
        const toolKind = mapAcpToolKind(String(payload.toolKind ?? payload.kind ?? toolName));
        this.emit({
          type: 'tool.call.started',
          turnId,
          toolCallId,
          toolName,
          toolKind,
          summary: String(payload.summary ?? payload.title ?? toolName),
          input: payload.input ?? payload.arguments,
        });
        break;
      }

      case 'tool.updated':
      case 'tool.delta': {
        const toolCallId = String(payload.toolCallId ?? payload.callId ?? payload.id ?? '');
        const status = String(payload.status ?? '');
        const output =
          typeof payload.output === 'string'
            ? payload.output
            : typeof payload.outputDelta === 'string'
              ? payload.outputDelta
              : undefined;
        const diff = typeof payload.diff === 'string' ? payload.diff : undefined;
        if (status === 'completed' || status === 'success' || status === 'failed' || status === 'error' || status === 'cancelled') {
          this.emit({
            type: 'tool.call.completed',
            turnId,
            toolCallId,
            toolName: String(payload.toolName ?? payload.name ?? 'tool'),
            status: status === 'completed' || status === 'success' ? 'success' : status === 'cancelled' ? 'cancelled' : 'error',
            output,
            diff,
          });
        } else if (output || diff) {
          this.emit({
            type: 'tool.call.delta',
            turnId,
            toolCallId,
            outputDelta: output ?? '',
            diffDelta: diff,
          });
        }
        break;
      }

      case 'tool.completed':
      case 'tool.failed': {
        this.emit({
          type: 'tool.call.completed',
          turnId,
          toolCallId: String(payload.toolCallId ?? payload.callId ?? payload.id ?? ''),
          toolName: String(payload.toolName ?? payload.name ?? 'tool'),
          status: eventType === 'tool.failed' || payload.isError ? 'error' : 'success',
          output: typeof payload.output === 'string' ? payload.output : undefined,
          diff: typeof payload.diff === 'string' ? payload.diff : undefined,
        });
        break;
      }

      case 'permission.requested':
      case 'approval.requested': {
        const requestId = String(payload.requestId ?? payload.id ?? `perm_${Date.now()}`);
        this.handlePermissionRequest(requestId, payload);
        break;
      }

      case 'session.titleUpdated': {
        if (typeof payload.title === 'string' && payload.title.trim()) {
          this.emit({ type: 'session.title_updated', title: payload.title.trim() });
        }
        break;
      }

      case 'usage.updated': {
        const u = (payload.usage && typeof payload.usage === 'object' ? payload.usage : payload) as Record<string, unknown>;
        const inputTokens = Number(u.inputTokens ?? u.input_tokens ?? 0) || 0;
        const outputTokens = Number(u.outputTokens ?? u.output_tokens ?? 0) || 0;
        const contextTokens = typeof u.contextTokens === 'number' ? u.contextTokens : undefined;
        const modelContextWindow = typeof u.modelContextWindow === 'number' ? u.modelContextWindow : undefined;
        if (inputTokens > 0 || outputTokens > 0 || contextTokens !== undefined) {
          this.emit({
            type: 'usage.updated',
            turnId: this.currentTurnId,
            usage: {
              inputTokens,
              outputTokens,
              ...(contextTokens !== undefined ? { contextTokens } : {}),
              ...(modelContextWindow !== undefined ? { modelContextWindow } : {}),
            },
          });
        }
        break;
      }

      case 'turn.completed': {
        this.settleTurnCompleted(turnId, String(payload.stopReason ?? 'end_turn'));
        break;
      }

      case 'turn.failed': {
        if (this.currentTurnId === turnId) {
          this.currentTurnId = null;
          this.emit({
            type: 'turn.failed',
            turnId,
            message: String(payload.message ?? payload.error ?? 'ZCode turn failed'),
          });
        }
        break;
      }

      case 'turn.cancelled': {
        if (this.currentTurnId === turnId) {
          this.currentTurnId = null;
          this.emit({ type: 'turn.cancelled', turnId });
        }
        break;
      }

      default:
        break;
    }
  }
}

function mapZCodePermissionMode(mode: PermissionMode): string {
  switch (mode) {
    case 'plan':
      return 'plan';
    case 'accept_edits':
      return 'autonomous';
    case 'auto':
      return 'yolo';
    case 'manual':
      return 'ask';
  }
}

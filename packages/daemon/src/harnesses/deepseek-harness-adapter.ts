import path from 'node:path';
import type {
  HarnessInfo,
  HarnessModelInfo,
  HarnessPresentationMeta,
  PermissionMode,
} from '@harnessmate/protocol';
import {
  AcpAdapter,
  type AcpAdapterOptions,
  type AcpFlavorPolicy,
  type AcpPermissionOption,
  type AcpSessionNewResult,
  type FlattenedAcpConfigChoice,
  evaluateClientGuardPermissionPolicy,
} from './acp/strict-acp-adapter.js';
import type { HistoryMessage } from './history-scanner.js';
import type { AdapterSessionConfig } from './types.js';

export const DEEPSEEK_HARNESS_PRESENTATION: HarnessPresentationMeta = {
  shortLabel: 'DSH',
  accentColor: '#2B6291',
  softBg: 'rgba(43, 98, 145, 0.12)',
  tagline: 'DeepSeek Harness · Native ACP',
};

export function parseDeepSeekHarnessModelValue(
  value: string,
): { provider?: string; model: string } {
  const trimmed = value.trim();
  if (trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (
        Array.isArray(parsed) &&
        parsed.length >= 2 &&
        typeof parsed[0] === 'string' &&
        typeof parsed[1] === 'string'
      ) {
        return { provider: parsed[0], model: parsed[1] };
      }
    } catch {
      // fall through to plain model string
    }
  }
  const slash = trimmed.indexOf('/');
  if (slash > 0) {
    return {
      provider: trimmed.slice(0, slash),
      model: trimmed.slice(slash + 1),
    };
  }
  return { model: trimmed };
}

export function classifyDeepSeekHarnessModelGroup(modelId: string): string {
  const { provider, model } = parseDeepSeekHarnessModelValue(modelId);
  if (provider) {
    if (/deepseek/i.test(provider)) return 'DeepSeek';
    return provider;
  }
  if (/deepseek/i.test(model)) return 'DeepSeek';
  if (/claude/i.test(model)) return 'Anthropic Claude';
  if (/gpt|o[134]/i.test(model)) return 'OpenAI';
  if (/gemini/i.test(model)) return 'Google Gemini';
  return 'DeepSeek Harness';
}

export function formatDeepSeekHarnessError(
  err: unknown,
): { message: string; authRequired?: boolean } | null {
  const raw = err instanceof Error ? err.message : typeof err === 'string' ? err : String(err ?? '');
  if (!raw.trim()) return null;
  if (/ACCOUNT_SIGN_IN_REQUIRED/i.test(raw)) {
    return {
      authRequired: true,
      message:
        'DeepSeek 账号未登录（ACCOUNT_SIGN_IN_REQUIRED）：上游 dsh --profile acp 不提供浏览器登录入口，请运行 dsh web（Settings → Account）或在 DSH Desktop 中登录同一 DSH_HOME 目录（注意 DSH_HOME 环境变量会覆盖 ~/.dsh），或在引擎设置中配置有效的 DEEPSEEK_API_KEY。',
    };
  }
  if (
    /401\s*AUTH/i.test(raw) ||
    /\b401\b.*(?:auth|unauthorized|invalid.*key|api[_ -]?key)/i.test(raw) ||
    /(?:invalid|incorrect|expired).*(?:api[_ -]?key|deepseek_api_key)/i.test(raw)
  ) {
    return {
      authRequired: true,
      message:
        'DeepSeek 认证失败（401 AUTH）：请检查并替换引擎设置或环境变量中的无效 DEEPSEEK_API_KEY，或通过 dsh web（Settings → Account）重新登录 DeepSeek 账号。',
    };
  }
  return null;
}

export class DeepSeekHarnessAcpFlavorPolicy implements AcpFlavorPolicy {
  readonly flavor = 'deepseekharness' as const;
  readonly defaultDriverId = 'deepseekharness' as const;
  readonly supportsModes = false;
  readonly permissionModes: PermissionMode[] = ['plan', 'manual', 'accept_edits', 'auto'];
  readonly presentation: HarnessPresentationMeta = DEEPSEEK_HARNESS_PRESENTATION;
  readonly defaultNativeCommands: string[] = [];

  resolveContinuationKey(opts: AcpAdapterOptions): string | undefined {
    const dshHome = opts.env?.DSH_HOME?.trim() || opts.appDataDir?.trim();
    return dshHome ? `deepseekharness:home:${path.resolve(dshHome)}` : undefined;
  }

  resolveModelSelection(
    requestedModel: string,
    advertisedChoices: readonly FlattenedAcpConfigChoice[],
  ): string | undefined {
    const req = requestedModel.trim();
    if (!req) return undefined;
    if (advertisedChoices.some((c) => c.value === req)) {
      return req;
    }
    const lowerReq = req.toLowerCase();
    const byName = advertisedChoices.find((c) => c.name?.trim().toLowerCase() === lowerReq);
    if (byName) return byName.value;

    for (const choice of advertisedChoices) {
      const parsed = parseDeepSeekHarnessModelValue(choice.value);
      if (parsed.model.toLowerCase() === lowerReq) {
        return choice.value;
      }
      if (parsed.provider && `${parsed.provider}/${parsed.model}`.toLowerCase() === lowerReq) {
        return choice.value;
      }
    }
    return undefined;
  }

  buildLaunchArgs(baseArgs: readonly string[]): string[] {
    return [...baseArgs];
  }

  async probeCliModels(): Promise<HarnessModelInfo[]> {
    return [];
  }

  readIndexedHistory(): HistoryMessage[] {
    return [];
  }

  classifyModelGroup(modelId: string): string {
    return classifyDeepSeekHarnessModelGroup(modelId);
  }

  extractTierName(_sessRes: AcpSessionNewResult): string | null {
    return null;
  }

  resolveModeId(requested: string): string {
    return requested;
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
    throw new Error('DeepSeek Harness ACP profile does not expose vendor CLI slash subcommands');
  }

  formatTurnError(err: unknown): { message: string; authRequired?: boolean } | null {
    return formatDeepSeekHarnessError(err);
  }

  evaluatePermissionPolicy(
    params: Record<string, unknown>,
    options: AcpPermissionOption[],
    permissionMode: PermissionMode,
  ): { outcome: { outcome: 'selected'; optionId: string } | { outcome: 'cancelled' } } | null {
    return evaluateClientGuardPermissionPolicy(params, options, permissionMode);
  }
}

export interface DeepSeekHarnessAdapterOptions {
  instanceId?: string;
  displayName?: string;
  description?: string;
  binaryPath?: string;
  profile?: string;
  patchPaths?: string[];
  extraArgs?: string[];
  homeDir?: string;
  continuationKey?: string;
  apiBaseUrl?: string;
  authToken?: string;
  envWhitelist?: Record<string, string>;
}

export class DeepSeekHarnessAdapter extends AcpAdapter {
  constructor(binaryOverride?: string, opts: DeepSeekHarnessAdapterOptions = {}) {
    const profile = opts.profile?.trim() || 'acp';
    const patchArgs = (opts.patchPaths ?? [])
      .map((p) => p.trim())
      .filter(Boolean)
      .flatMap((p) => ['--patch', p]);
    const launchArgs = ['--profile', profile, ...patchArgs, ...(opts.extraArgs ?? [])];
    const env: Record<string, string> = {};
    if (opts.homeDir?.trim()) {
      env.DSH_HOME = path.resolve(opts.homeDir.trim());
    }
    if (opts.apiBaseUrl?.trim()) {
      env.DEEPSEEK_BASE_URL = opts.apiBaseUrl.trim();
    }
    if (opts.authToken?.trim()) {
      env.DEEPSEEK_API_KEY = opts.authToken.trim();
    }

    super({
      id: opts.instanceId?.trim() || 'deepseekharness',
      kind: 'deepseekharness',
      driverId: 'deepseekharness',
      displayName: opts.displayName?.trim() || 'DeepSeek Harness',
      description:
        opts.description?.trim() ||
        '接入本机 DeepSeek Harness (dsh --profile acp)，支持 ACP v1 模型路由、推理强度、工具调用与持久化恢复。',
      command: 'dsh',
      args: launchArgs,
      binaryOverride: opts.binaryPath?.trim() || binaryOverride,
      ...(Object.keys(env).length > 0 ? { env } : {}),
      ...(opts.envWhitelist ? { envWhitelist: opts.envWhitelist } : {}),
      ...(opts.homeDir?.trim() ? { appDataDir: path.resolve(opts.homeDir.trim()) } : {}),
      ...(opts.continuationKey?.trim() ? { continuationKey: opts.continuationKey.trim() } : {}),
      flavor: 'deepseekharness',
      flavorPolicy: new DeepSeekHarnessAcpFlavorPolicy(),
      presentation: DEEPSEEK_HARNESS_PRESENTATION,
    });
  }

  override async probe(): Promise<HarnessInfo> {
    const passive = await this.probePassive();
    if (!passive.binaryPath || passive.health === 'unavailable') {
      return passive;
    }
    try {
      await this.probeAcpSessionMetadata(passive.binaryPath, true);
      return await this.probePassive();
    } catch {
      return passive;
    }
  }
}

import fs from 'node:fs';
import os from 'node:os';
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
  evaluateClientGuardPermissionPolicy,
  matchAdvertisedAcpMode,
} from './acp/strict-acp-adapter.js';
import type { HistoryMessage } from './history-scanner.js';
import type { AdapterSessionConfig } from './types.js';

export const CODEBUDDY_PRESENTATION: HarnessPresentationMeta = {
  shortLabel: 'Buddy',
  accentColor: '#35599C',
  softBg: 'rgba(53, 89, 156, 0.12)',
  tagline: 'CodeBuddy Code · Native ACP',
};

export function classifyCodeBuddyModelGroup(modelId: string): string {
  const lower = modelId.toLowerCase();
  if (lower.includes('hunyuan')) return 'Tencent Hunyuan';
  if (lower.includes('deepseek')) return 'DeepSeek';
  if (lower.includes('glm')) return 'Zhipu GLM';
  if (lower.includes('kimi') || lower.includes('moonshot')) return 'Moonshot Kimi';
  if (lower.includes('claude')) return 'Anthropic Claude';
  if (lower.includes('gpt') || lower.includes('codex')) return 'OpenAI';
  if (lower.includes('gemini')) return 'Google Gemini';
  return 'CodeBuddy';
}

export function readCodeBuddyModelsFile(configDir?: string): HarnessModelInfo[] {
  const roots = [
    configDir?.trim(),
    process.env.CODEBUDDY_CONFIG_DIR?.trim(),
    path.join(os.homedir(), '.codebuddy'),
  ].filter((v): v is string => Boolean(v));

  const seen = new Set<string>();
  const models: HarnessModelInfo[] = [];

  for (const root of roots) {
    const modelsFile = path.join(root, 'models.json');
    if (!fs.existsSync(modelsFile)) continue;
    try {
      const parsed = JSON.parse(fs.readFileSync(modelsFile, 'utf8')) as unknown;
      const list = Array.isArray(parsed)
        ? parsed
        : parsed && typeof parsed === 'object' && Array.isArray((parsed as { models?: unknown }).models)
          ? (parsed as { models: unknown[] }).models
          : [];
      for (const item of list) {
        if (!item || typeof item !== 'object') continue;
        const rec = item as Record<string, unknown>;
        const id =
          (typeof rec.id === 'string' && rec.id.trim()) ||
          (typeof rec.model === 'string' && rec.model.trim()) ||
          (typeof rec.name === 'string' && rec.name.trim()) ||
          '';
        if (!id || seen.has(id)) continue;
        seen.add(id);
        const displayName =
          (typeof rec.displayName === 'string' && rec.displayName.trim()) ||
          (typeof rec.name === 'string' && rec.name.trim()) ||
          id;
        models.push({
          id,
          displayName,
          ...(typeof rec.description === 'string' && rec.description.trim()
            ? { description: rec.description.trim() }
            : {}),
          group: classifyCodeBuddyModelGroup(id),
          isDefault: Boolean(rec.isDefault ?? rec.default) || models.length === 0,
          inputModalities: ['text', 'image'],
        });
      }
      if (models.length > 0) break;
    } catch {
      // Ignore malformed optional models.json
    }
  }

  return models;
}

export class CodeBuddyAcpFlavorPolicy implements AcpFlavorPolicy {
  readonly flavor = 'codebuddy' as const;
  readonly defaultDriverId = 'codebuddy' as const;
  readonly permissionModes: PermissionMode[] = ['plan', 'manual', 'accept_edits', 'auto'];
  readonly presentation: HarnessPresentationMeta = CODEBUDDY_PRESENTATION;
  readonly defaultNativeCommands: string[] = [];

  constructor(private readonly configDir?: string) {}

  resolveContinuationKey(opts: AcpAdapterOptions): string | undefined {
    const dir = opts.env?.CODEBUDDY_CONFIG_DIR?.trim() || opts.appDataDir?.trim();
    return dir ? `codebuddy:home:${path.resolve(dir)}` : undefined;
  }

  buildLaunchArgs(baseArgs: readonly string[]): string[] {
    return [...baseArgs];
  }

  async probeCliModels(): Promise<HarnessModelInfo[]> {
    return readCodeBuddyModelsFile(this.configDir);
  }

  readIndexedHistory(): HistoryMessage[] {
    return [];
  }

  classifyModelGroup(modelId: string): string {
    return classifyCodeBuddyModelGroup(modelId);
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
    if (advertised && advertised.length > 0) {
      return matchAdvertisedAcpMode(requested, advertised, permissionMode).modeId;
    }
    if (permissionMode === 'accept_edits') return 'acceptEdits';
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
    throw new Error('CodeBuddy ACP adapter does not support vendor CLI slash subcommands');
  }

  evaluatePermissionPolicy(
    params: Record<string, unknown>,
    options: AcpPermissionOption[],
    permissionMode: PermissionMode,
  ): { outcome: { outcome: 'selected'; optionId: string } | { outcome: 'cancelled' } } | null {
    return evaluateClientGuardPermissionPolicy(params, options, permissionMode);
  }
}

export interface CodeBuddyAdapterOptions {
  instanceId?: string;
  displayName?: string;
  description?: string;
  binaryPath?: string;
  extraArgs?: string[];
  homeDir?: string;
  continuationKey?: string;
  apiBaseUrl?: string;
  authToken?: string;
  envWhitelist?: Record<string, string>;
}

export class CodeBuddyAdapter extends AcpAdapter {
  constructor(binaryOverride?: string, opts: CodeBuddyAdapterOptions = {}) {
    const configDir = opts.homeDir?.trim() ? path.resolve(opts.homeDir.trim()) : undefined;
    const env: Record<string, string> = {};
    if (configDir) {
      env.CODEBUDDY_CONFIG_DIR = configDir;
    }
    if (opts.apiBaseUrl?.trim()) {
      env.CODEBUDDY_BASE_URL = opts.apiBaseUrl.trim();
    }
    if (opts.authToken?.trim()) {
      env.CODEBUDDY_API_KEY = opts.authToken.trim();
    }

    super({
      id: opts.instanceId?.trim() || 'codebuddy',
      kind: 'codebuddy',
      driverId: 'codebuddy',
      displayName: opts.displayName?.trim() || 'CodeBuddy',
      description:
        opts.description?.trim() ||
        '接入本机 Tencent CodeBuddy Code CLI (codebuddy --acp)，支持 ACP v1 多模型切换、权限模式与会话恢复。',
      command: 'codebuddy',
      args: ['--acp', ...(opts.extraArgs ?? [])],
      binaryOverride: opts.binaryPath?.trim() || binaryOverride,
      ...(Object.keys(env).length > 0 ? { env } : {}),
      ...(opts.envWhitelist ? { envWhitelist: opts.envWhitelist } : {}),
      ...(configDir ? { appDataDir: configDir } : {}),
      ...(opts.continuationKey?.trim() ? { continuationKey: opts.continuationKey.trim() } : {}),
      flavor: 'codebuddy',
      flavorPolicy: new CodeBuddyAcpFlavorPolicy(configDir),
      presentation: CODEBUDDY_PRESENTATION,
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

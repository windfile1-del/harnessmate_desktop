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
import { resolveBinary } from './process.js';
import type { AdapterSessionConfig } from './types.js';

export const KIMICODE_PRESENTATION: HarnessPresentationMeta = {
  shortLabel: 'Kimi',
  accentColor: '#0C6E8F',
  softBg: 'rgba(12, 110, 143, 0.12)',
  tagline: 'Kimi Code · Native ACP',
};

export function classifyKimiModelGroup(modelId: string): string {
  const lower = modelId.toLowerCase();
  if (lower.includes('kimi') || lower.includes('moonshot')) return 'Moonshot Kimi';
  if (lower.includes('claude')) return 'Anthropic Claude';
  if (lower.includes('gpt') || lower.includes('codex')) return 'OpenAI';
  if (lower.includes('deepseek')) return 'DeepSeek';
  return 'Kimi Code';
}

export function readKimiConfigModels(homeDir?: string): HarnessModelInfo[] {
  const roots = [
    homeDir?.trim(),
    process.env.KIMI_HOME?.trim(),
    process.env.KIMI_SHARE_DIR?.trim(),
    path.join(os.homedir(), '.kimi'),
  ].filter((v): v is string => Boolean(v));

  const seen = new Set<string>();
  const models: HarnessModelInfo[] = [];

  for (const root of roots) {
    // 1. config.json (if present)
    const jsonPath = path.join(root, 'config.json');
    if (fs.existsSync(jsonPath)) {
      try {
        const raw = JSON.parse(fs.readFileSync(jsonPath, 'utf8')) as Record<string, unknown>;
        const defaultModel = typeof raw.default_model === 'string'
          ? raw.default_model
          : typeof raw.defaultModel === 'string'
            ? raw.defaultModel
            : undefined;
        const modelsObj = raw.models && typeof raw.models === 'object' && !Array.isArray(raw.models)
          ? (raw.models as Record<string, Record<string, unknown>>)
          : undefined;
        if (modelsObj) {
          for (const [alias, spec] of Object.entries(modelsObj)) {
            const id = typeof spec?.model === 'string' && spec.model.trim() ? spec.model.trim() : alias;
            if (!id || seen.has(id)) continue;
            seen.add(id);
            models.push({
              id,
              displayName: alias !== id ? `${alias} (${id})` : id,
              group: classifyKimiModelGroup(id),
              isDefault: defaultModel ? (alias === defaultModel || id === defaultModel) : models.length === 0,
              inputModalities: ['text', 'image'],
            });
          }
        } else if (defaultModel && !seen.has(defaultModel)) {
          seen.add(defaultModel);
          models.push({
            id: defaultModel,
            displayName: defaultModel,
            group: classifyKimiModelGroup(defaultModel),
            isDefault: true,
            inputModalities: ['text', 'image'],
          });
        }
      } catch {
        // Ignore malformed optional config
      }
    }

    // 2. config.toml (standard Kimi Code CLI config)
    const tomlPath = path.join(root, 'config.toml');
    if (fs.existsSync(tomlPath)) {
      try {
        const text = fs.readFileSync(tomlPath, 'utf8');
        const defaultMatch = text.match(/^\s*default_model\s*=\s*["']([^"']+)["']/m);
        const defaultAlias = defaultMatch?.[1]?.trim();
        let currentAlias: string | null = null;
        let currentModelId: string | null = null;
        const flushSection = () => {
          if (!currentAlias) return;
          const id = currentModelId || currentAlias;
          if (!seen.has(id)) {
            seen.add(id);
            models.push({
              id,
              displayName: currentAlias !== id ? `${currentAlias} (${id})` : id,
              group: classifyKimiModelGroup(id),
              isDefault: defaultAlias
                ? (currentAlias === defaultAlias || id === defaultAlias)
                : models.length === 0,
              inputModalities: ['text', 'image'],
            });
          }
          currentAlias = null;
          currentModelId = null;
        };
        for (const rawLine of text.split(/\r?\n/)) {
          const line = rawLine.trim();
          if (!line || line.startsWith('#')) continue;
          const header = line.match(/^\[(.+)\]$/);
          if (header) {
            flushSection();
            const sec = header[1]!.trim();
            if (sec.startsWith('models.')) {
              currentAlias = sec.slice('models.'.length).trim().replace(/^["']|["']$/g, '');
            }
            continue;
          }
          if (currentAlias) {
            const modelLine = line.match(/^model\s*=\s*["']([^"']+)["']/);
            if (modelLine?.[1]?.trim()) {
              currentModelId = modelLine[1].trim();
            }
          }
        }
        flushSection();
        if (models.length === 0 && defaultAlias && !seen.has(defaultAlias)) {
          seen.add(defaultAlias);
          models.push({
            id: defaultAlias,
            displayName: defaultAlias,
            group: classifyKimiModelGroup(defaultAlias),
            isDefault: true,
            inputModalities: ['text', 'image'],
          });
        }
      } catch {
        // Ignore unreadable optional config
      }
    }

    if (models.length > 0) break;
  }

  return models;
}

export class KimiCodeAcpFlavorPolicy implements AcpFlavorPolicy {
  readonly flavor = 'kimicode' as const;
  readonly defaultDriverId = 'kimicode' as const;
  readonly permissionModes: PermissionMode[] = ['plan', 'manual', 'accept_edits', 'auto'];
  readonly presentation: HarnessPresentationMeta = KIMICODE_PRESENTATION;
  readonly defaultNativeCommands: string[] = [];

  constructor(private readonly homeDir?: string) {}

  resolveContinuationKey(opts: AcpAdapterOptions): string | undefined {
    const kimiHome = opts.env?.KIMI_HOME?.trim() || opts.appDataDir?.trim();
    return kimiHome ? `kimicode:home:${path.resolve(kimiHome)}` : undefined;
  }

  buildLaunchArgs(baseArgs: readonly string[]): string[] {
    return [...baseArgs];
  }

  async probeCliModels(): Promise<HarnessModelInfo[]> {
    return readKimiConfigModels(this.homeDir);
  }

  readIndexedHistory(): HistoryMessage[] {
    return [];
  }

  classifyModelGroup(modelId: string): string {
    return classifyKimiModelGroup(modelId);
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
    throw new Error('Kimi Code ACP adapter does not support vendor CLI slash subcommands');
  }

  evaluatePermissionPolicy(
    params: Record<string, unknown>,
    options: AcpPermissionOption[],
    permissionMode: PermissionMode,
  ): { outcome: { outcome: 'selected'; optionId: string } | { outcome: 'cancelled' } } | null {
    return evaluateClientGuardPermissionPolicy(params, options, permissionMode);
  }
}

export interface KimiCodeAdapterOptions {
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

export class KimiCodeAdapter extends AcpAdapter {
  private readonly explicitBinary?: string;

  constructor(binaryOverride?: string, opts: KimiCodeAdapterOptions = {}) {
    const resolvedBinary = opts.binaryPath?.trim() || binaryOverride?.trim() || undefined;
    const homeDir = opts.homeDir?.trim() ? path.resolve(opts.homeDir.trim()) : undefined;
    const env: Record<string, string> = {};
    if (homeDir) {
      env.KIMI_HOME = homeDir;
      env.KIMI_SHARE_DIR = homeDir;
    }
    if (opts.apiBaseUrl?.trim()) {
      env.KIMI_BASE_URL = opts.apiBaseUrl.trim();
    }
    if (opts.authToken?.trim()) {
      env.KIMI_API_KEY = opts.authToken.trim();
      env.MOONSHOT_API_KEY = opts.authToken.trim();
    }

    super({
      id: opts.instanceId?.trim() || 'kimicode',
      kind: 'kimicode',
      driverId: 'kimicode',
      displayName: opts.displayName?.trim() || 'Kimi Code',
      description:
        opts.description?.trim() ||
        '接入本机 Kimi Code CLI (kimi acp)，支持 ACP v1 会话、模型与思考强度切换、会话恢复与工具审批。',
      command: 'kimi',
      args: ['acp', ...(opts.extraArgs ?? [])],
      binaryOverride: resolvedBinary,
      ...(Object.keys(env).length > 0 ? { env } : {}),
      ...(opts.envWhitelist ? { envWhitelist: opts.envWhitelist } : {}),
      ...(homeDir ? { appDataDir: homeDir } : {}),
      ...(opts.continuationKey?.trim() ? { continuationKey: opts.continuationKey.trim() } : {}),
      flavor: 'kimicode',
      flavorPolicy: new KimiCodeAcpFlavorPolicy(homeDir),
      presentation: KIMICODE_PRESENTATION,
    });
    this.explicitBinary = resolvedBinary;
  }

  private async resolveKimiBinaryFallback(): Promise<string | null> {
    if (this.explicitBinary) {
      return resolveBinary(this.command, this.explicitBinary);
    }
    return (await resolveBinary('kimi')) ?? (await resolveBinary('kimi-cli'));
  }

  override async probePassive(): Promise<HarnessInfo> {
    const fallback = await this.resolveKimiBinaryFallback();
    if (fallback && !this.binaryOverride) {
      // Allow fallback to kimi-cli if kimi is not installed under that exact name
      (this as unknown as { binaryOverride?: string }).binaryOverride = fallback;
    }
    return super.probePassive();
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

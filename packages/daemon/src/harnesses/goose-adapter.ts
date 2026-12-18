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
  type FlattenedAcpConfigChoice,
  evaluateClientGuardPermissionPolicy,
  matchAdvertisedAcpMode,
} from './acp/strict-acp-adapter.js';
import type { HistoryMessage } from './history-scanner.js';
import type { AdapterSessionConfig } from './types.js';

export const GOOSE_PRESENTATION: HarnessPresentationMeta = {
  shortLabel: 'Goose',
  accentColor: '#3F6B4B',
  softBg: 'rgba(63, 107, 75, 0.12)',
  tagline: 'Goose · Open-Source ACP Agent',
};

export function classifyGooseModelGroup(modelId: string, provider?: string): string {
  const hint = `${provider ?? ''} ${modelId}`.toLowerCase();
  if (hint.includes('anthropic') || hint.includes('claude')) return 'Anthropic Claude';
  if (hint.includes('openai') || hint.includes('gpt') || hint.includes('codex')) return 'OpenAI';
  if (hint.includes('google') || hint.includes('gemini')) return 'Google Gemini';
  if (hint.includes('deepseek')) return 'DeepSeek';
  if (hint.includes('ollama')) return 'Ollama';
  if (provider?.trim()) return provider.trim();
  return 'Goose';
}

export function readGooseConfigCatalog(configDir?: string): {
  models: HarnessModelInfo[];
  defaultModelId: string | null;
  providerSummary: string | null;
} {
  const dirs = configDir?.trim()
    ? [configDir.trim()]
    : [
        process.env.GOOSE_CONFIG_DIR?.trim(),
        process.env.XDG_CONFIG_HOME ? path.join(process.env.XDG_CONFIG_HOME, 'goose') : undefined,
        path.join(os.homedir(), '.config', 'goose'),
      ].filter((v): v is string => Boolean(v));

  const seen = new Set<string>();
  const models: HarnessModelInfo[] = [];
  let defaultModelId: string | null = null;
  let providerSummary: string | null = null;

  const pushModel = (id: string, provider?: string, isDefault = false) => {
    const cleanId = id.trim();
    if (!cleanId || seen.has(cleanId)) return;
    seen.add(cleanId);
    models.push({
      id: cleanId,
      displayName: cleanId,
      group: classifyGooseModelGroup(cleanId, provider),
      isDefault,
      inputModalities: ['text', 'image'],
    });
  };

  for (const dir of dirs) {
    const yamlPath = path.join(dir, 'config.yaml');
    if (!fs.existsSync(yamlPath)) continue;
    try {
      const lines = fs.readFileSync(yamlPath, 'utf8').split(/\r?\n/);
      let provider: string | undefined;
      let model: string | undefined;
      let leadModel: string | undefined;
      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line || line.startsWith('#')) continue;
        const match = /^([A-Za-z0-9_]+)\s*:\s*(.+?)\s*$/.exec(line);
        if (!match) continue;
        const key = match[1]!;
        const val = match[2]!.replace(/^['"]|['"]$/g, '').trim();
        if (!val) continue;
        if (key === 'GOOSE_PROVIDER') provider = val;
        else if (key === 'GOOSE_MODEL') model = val;
        else if (key === 'GOOSE_LEAD_MODEL') leadModel = val;
      }
      if (provider && !providerSummary) providerSummary = provider;
      if (model) {
        if (!defaultModelId) defaultModelId = model;
        pushModel(model, provider, model === defaultModelId);
      }
      if (leadModel) {
        pushModel(leadModel, provider, leadModel === defaultModelId);
      }
    } catch {
      // ignore malformed config.yaml
    }
  }

  if (models.length > 0 && !models.some((m) => m.isDefault)) {
    models[0]!.isDefault = true;
    defaultModelId = models[0]!.id;
  }

  return { models, defaultModelId, providerSummary };
}

export class GooseAcpFlavorPolicy implements AcpFlavorPolicy {
  readonly flavor = 'goose' as const;
  readonly defaultDriverId = 'goose' as const;
  readonly permissionModes: PermissionMode[] = ['plan', 'manual', 'accept_edits', 'auto'];
  readonly presentation: HarnessPresentationMeta = GOOSE_PRESENTATION;
  readonly defaultNativeCommands: string[] = [];

  constructor(private readonly configDir?: string) {}

  resolveContinuationKey(opts: AcpAdapterOptions): string | undefined {
    const dir = opts.env?.GOOSE_CONFIG_DIR?.trim() || opts.appDataDir?.trim() || this.configDir?.trim();
    return dir ? `goose:cfg:${path.resolve(dir)}` : undefined;
  }

  resolveModelSelection(
    requestedModel: string,
    advertisedChoices: readonly FlattenedAcpConfigChoice[],
  ): string | undefined {
    const req = requestedModel.trim();
    if (!req) return undefined;
    const exact = advertisedChoices.find((c) => c.value === req);
    if (exact) return exact.value;
    const lower = req.toLowerCase();
    return advertisedChoices.find((c) => c.name?.trim().toLowerCase() === lower)?.value;
  }

  buildLaunchArgs(baseArgs: readonly string[]): string[] {
    return [...baseArgs];
  }

  async probeCliModels(): Promise<HarnessModelInfo[]> {
    return readGooseConfigCatalog(this.configDir).models;
  }

  readIndexedHistory(): HistoryMessage[] {
    return [];
  }

  classifyModelGroup(modelId: string): string {
    return classifyGooseModelGroup(modelId);
  }

  extractTierName(_sessRes: AcpSessionNewResult): string | null {
    return readGooseConfigCatalog(this.configDir).providerSummary;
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
    return requested;
  }

  shouldThrowOnModeError(): boolean {
    return false;
  }

  canRunNativeCliCommand(): boolean {
    return false;
  }

  async executeNativeCliCommand(): Promise<{ conversation_id?: string; response?: string }> {
    throw new Error('Goose ACP adapter does not support vendor CLI slash subcommands');
  }

  evaluatePermissionPolicy(
    params: Record<string, unknown>,
    options: AcpPermissionOption[],
    permissionMode: PermissionMode,
  ): { outcome: { outcome: 'selected'; optionId: string } | { outcome: 'cancelled' } } | null {
    return evaluateClientGuardPermissionPolicy(params, options, permissionMode);
  }
}

export interface GooseAdapterOptions {
  instanceId?: string;
  displayName?: string;
  description?: string;
  binaryPath?: string;
  configDir?: string;
  provider?: string;
  defaultModel?: string;
  extraArgs?: string[];
  homeDir?: string;
  continuationKey?: string;
  envWhitelist?: Record<string, string>;
}

export class GooseAdapter extends AcpAdapter {
  private readonly gooseConfigDir?: string;

  constructor(binaryOverride?: string, opts: GooseAdapterOptions = {}) {
    const configDir = opts.configDir?.trim()
      ? path.resolve(opts.configDir.trim())
      : opts.homeDir?.trim()
        ? path.resolve(opts.homeDir.trim())
        : undefined;
    const env: Record<string, string> = {};
    if (configDir) env.GOOSE_CONFIG_DIR = configDir;
    if (opts.provider?.trim()) env.GOOSE_PROVIDER = opts.provider.trim();
    if (opts.defaultModel?.trim()) env.GOOSE_MODEL = opts.defaultModel.trim();

    super({
      id: opts.instanceId?.trim() || 'goose',
      kind: 'goose',
      driverId: 'goose',
      displayName: opts.displayName?.trim() || 'Goose',
      description:
        opts.description?.trim() ||
        '接入本机 Block Goose CLI (goose acp)，支持多模型提供商、MCP 扩展与 ACP 会话。',
      command: 'goose',
      args: ['acp', ...(opts.extraArgs ?? [])],
      binaryOverride: opts.binaryPath?.trim() || binaryOverride,
      ...(Object.keys(env).length > 0 ? { env } : {}),
      ...(opts.envWhitelist ? { envWhitelist: opts.envWhitelist } : {}),
      ...(configDir ? { appDataDir: configDir } : {}),
      ...(opts.continuationKey?.trim() ? { continuationKey: opts.continuationKey.trim() } : {}),
      flavor: 'goose',
      flavorPolicy: new GooseAcpFlavorPolicy(configDir),
      presentation: GOOSE_PRESENTATION,
    });
    this.gooseConfigDir = configDir;
  }

  override async probePassive(): Promise<HarnessInfo> {
    const base = await super.probePassive();
    if (!base.accountSummary && base.health !== 'unavailable') {
      const catalog = readGooseConfigCatalog(this.gooseConfigDir);
      if (catalog.providerSummary) {
        return { ...base, accountSummary: catalog.providerSummary };
      }
    }
    return base;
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

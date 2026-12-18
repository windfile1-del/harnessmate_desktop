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

export const GEMINI_CLI_PRESENTATION: HarnessPresentationMeta = {
  shortLabel: 'Gemini',
  accentColor: '#29609A',
  softBg: 'rgba(41, 96, 154, 0.12)',
  tagline: 'Gemini CLI · Native ACP',
};

export function classifyGeminiModelGroup(modelId: string): string {
  const lower = modelId.toLowerCase();
  if (lower.includes('gemini')) return 'Google Gemini';
  if (lower.includes('gemma')) return 'Google Gemma';
  if (lower.includes('claude')) return 'Anthropic Claude';
  if (lower.includes('gpt') || lower.includes('o1') || lower.includes('o3')) return 'OpenAI';
  return 'Gemini CLI';
}

export function readGeminiSettingsCatalog(homeDir?: string): {
  models: HarnessModelInfo[];
  defaultModelId: string | null;
  authSummary: string | null;
} {
  const roots = homeDir?.trim()
    ? [homeDir.trim()]
    : [
        process.env.GEMINI_CLI_HOME?.trim(),
        path.join(os.homedir(), '.gemini'),
      ].filter((v): v is string => Boolean(v));

  const seen = new Set<string>();
  const models: HarnessModelInfo[] = [];
  let defaultModelId: string | null = null;
  let authSummary: string | null = null;

  const pushModel = (id: string, displayName?: string, isDefault = false) => {
    const cleanId = id.trim();
    if (!cleanId || seen.has(cleanId)) return;
    seen.add(cleanId);
    models.push({
      id: cleanId,
      displayName: displayName?.trim() || cleanId,
      group: classifyGeminiModelGroup(cleanId),
      isDefault,
      inputModalities: ['text', 'image'],
    });
  };

  for (const root of roots) {
    const candidates = [
      path.join(root, 'settings.json'),
      path.join(root, '.gemini', 'settings.json'),
    ];
    for (const settingsPath of candidates) {
      if (!fs.existsSync(settingsPath)) continue;
      try {
        const raw = JSON.parse(fs.readFileSync(settingsPath, 'utf8')) as Record<string, unknown>;
        const modelField = raw.model;
        let selected: string | undefined;
        if (typeof modelField === 'string' && modelField.trim()) {
          selected = modelField.trim();
        } else if (modelField && typeof modelField === 'object') {
          const rec = modelField as Record<string, unknown>;
          if (typeof rec.name === 'string' && rec.name.trim()) selected = rec.name.trim();
          else if (typeof rec.default === 'string' && rec.default.trim()) selected = rec.default.trim();
        }
        if (!selected && typeof raw.selectedModel === 'string' && raw.selectedModel.trim()) {
          selected = raw.selectedModel.trim();
        }
        if (selected) {
          if (!defaultModelId) defaultModelId = selected;
          pushModel(selected, selected, selected === defaultModelId);
        }

        const customModels = raw.models ?? (modelField && typeof modelField === 'object' ? (modelField as Record<string, unknown>).available : undefined);
        if (Array.isArray(customModels)) {
          for (const item of customModels) {
            if (typeof item === 'string') {
              pushModel(item, item, item === defaultModelId);
            } else if (item && typeof item === 'object') {
              const rec = item as Record<string, unknown>;
              const id = typeof rec.id === 'string' ? rec.id : typeof rec.name === 'string' ? rec.name : '';
              if (id) {
                const label = typeof rec.displayName === 'string' ? rec.displayName : typeof rec.name === 'string' ? rec.name : id;
                pushModel(id, label, id === defaultModelId);
              }
            }
          }
        }

        if (!authSummary && raw.security && typeof raw.security === 'object') {
          const auth = (raw.security as { auth?: { selectedType?: unknown } }).auth;
          if (typeof auth?.selectedType === 'string' && auth.selectedType.trim()) {
            authSummary = auth.selectedType.trim();
          }
        }
      } catch {
        // ignore unreadable settings
      }
    }
  }

  if (models.length > 0 && !models.some((m) => m.isDefault)) {
    models[0]!.isDefault = true;
    defaultModelId = models[0]!.id;
  }

  return { models, defaultModelId, authSummary };
}

export class GeminiCliAcpFlavorPolicy implements AcpFlavorPolicy {
  readonly flavor = 'gemini' as const;
  readonly defaultDriverId = 'gemini' as const;
  readonly permissionModes: PermissionMode[] = ['plan', 'manual', 'accept_edits', 'auto'];
  readonly presentation: HarnessPresentationMeta = GEMINI_CLI_PRESENTATION;
  readonly defaultNativeCommands: string[] = [];

  constructor(private readonly homeDir?: string) {}

  resolveContinuationKey(opts: AcpAdapterOptions): string | undefined {
    const dir = opts.env?.GEMINI_CLI_HOME?.trim() || opts.appDataDir?.trim() || this.homeDir?.trim();
    return dir ? `gemini:home:${path.resolve(dir)}` : undefined;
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
    const byName = advertisedChoices.find((c) => c.name?.trim().toLowerCase() === lower);
    return byName?.value;
  }

  buildLaunchArgs(baseArgs: readonly string[]): string[] {
    return [...baseArgs];
  }

  async probeCliModels(): Promise<HarnessModelInfo[]> {
    return readGeminiSettingsCatalog(this.homeDir).models;
  }

  readIndexedHistory(): HistoryMessage[] {
    return [];
  }

  classifyModelGroup(modelId: string): string {
    return classifyGeminiModelGroup(modelId);
  }

  extractTierName(_sessRes: AcpSessionNewResult): string | null {
    return readGeminiSettingsCatalog(this.homeDir).authSummary;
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
    if (permissionMode === 'accept_edits') return 'autoEdit';
    if (permissionMode === 'auto') return 'yolo';
    return requested;
  }

  shouldThrowOnModeError(): boolean {
    return false;
  }

  canRunNativeCliCommand(): boolean {
    return false;
  }

  async executeNativeCliCommand(): Promise<{ conversation_id?: string; response?: string }> {
    throw new Error('Gemini CLI ACP adapter does not support vendor CLI slash subcommands');
  }

  evaluatePermissionPolicy(
    params: Record<string, unknown>,
    options: AcpPermissionOption[],
    permissionMode: PermissionMode,
  ): { outcome: { outcome: 'selected'; optionId: string } | { outcome: 'cancelled' } } | null {
    return evaluateClientGuardPermissionPolicy(params, options, permissionMode);
  }
}

export interface GeminiCliAdapterOptions {
  instanceId?: string;
  displayName?: string;
  description?: string;
  binaryPath?: string;
  acpFlagMode?: 'acp' | 'experimental-acp';
  defaultModel?: string;
  extraArgs?: string[];
  homeDir?: string;
  continuationKey?: string;
  apiBaseUrl?: string;
  authToken?: string;
  envWhitelist?: Record<string, string>;
}

export class GeminiCliAdapter extends AcpAdapter {
  private readonly geminiHomeDir?: string;

  constructor(binaryOverride?: string, opts: GeminiCliAdapterOptions = {}) {
    const homeDir = opts.homeDir?.trim() ? path.resolve(opts.homeDir.trim()) : undefined;
    const acpFlag = opts.acpFlagMode === 'experimental-acp' ? '--experimental-acp' : '--acp';
    const launchArgs = [
      acpFlag,
      ...(opts.defaultModel?.trim() ? ['--model', opts.defaultModel.trim()] : []),
      ...(opts.extraArgs ?? []),
    ];
    const env: Record<string, string> = {};
    if (homeDir) {
      env.GEMINI_CLI_HOME = homeDir;
    }
    if (opts.apiBaseUrl?.trim()) {
      env.GOOGLE_GEMINI_BASE_URL = opts.apiBaseUrl.trim();
    }
    if (opts.authToken?.trim()) {
      env.GEMINI_API_KEY = opts.authToken.trim();
    }

    super({
      id: opts.instanceId?.trim() || 'gemini',
      kind: 'gemini',
      driverId: 'gemini',
      displayName: opts.displayName?.trim() || 'Gemini CLI',
      description:
        opts.description?.trim() ||
        '接入本机 Google Gemini CLI (gemini --acp)，支持 ACP v1 动态模型路由、审批模式与多轮会话。',
      command: 'gemini',
      args: launchArgs,
      binaryOverride: opts.binaryPath?.trim() || binaryOverride,
      ...(Object.keys(env).length > 0 ? { env } : {}),
      ...(opts.envWhitelist ? { envWhitelist: opts.envWhitelist } : {}),
      ...(homeDir ? { appDataDir: homeDir } : {}),
      ...(opts.continuationKey?.trim() ? { continuationKey: opts.continuationKey.trim() } : {}),
      flavor: 'gemini',
      flavorPolicy: new GeminiCliAcpFlavorPolicy(homeDir),
      presentation: GEMINI_CLI_PRESENTATION,
    });
    this.geminiHomeDir = homeDir;
  }

  override async probePassive(): Promise<HarnessInfo> {
    const base = await super.probePassive();
    if (!base.accountSummary && base.health !== 'unavailable') {
      const catalog = readGeminiSettingsCatalog(this.geminiHomeDir);
      if (catalog.authSummary) {
        return { ...base, accountSummary: catalog.authSummary };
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

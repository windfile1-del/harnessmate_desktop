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

export const QWEN_CODE_PRESENTATION: HarnessPresentationMeta = {
  shortLabel: 'Qwen',
  accentColor: '#5A4C92',
  softBg: 'rgba(90, 76, 146, 0.12)',
  tagline: 'Qwen Code · Native ACP',
};

export function classifyQwenModelGroup(modelId: string): string {
  const lower = modelId.toLowerCase();
  if (lower.includes('qwen') || lower.includes('qwq')) return 'Alibaba Qwen';
  if (lower.includes('deepseek')) return 'DeepSeek';
  if (lower.includes('claude')) return 'Anthropic Claude';
  if (lower.includes('gpt') || lower.includes('codex')) return 'OpenAI';
  if (lower.includes('glm')) return 'Zhipu GLM';
  return 'Qwen Code';
}

export function readQwenSettingsCatalog(homeDir?: string): {
  models: HarnessModelInfo[];
  defaultModelId: string | null;
  authSummary: string | null;
} {
  const roots = homeDir?.trim()
    ? [homeDir.trim()]
    : [
        process.env.QWEN_HOME?.trim(),
        path.join(os.homedir(), '.qwen'),
      ].filter((v): v is string => Boolean(v));

  const seen = new Set<string>();
  const models: HarnessModelInfo[] = [];
  let defaultModelId: string | null = null;
  let authSummary: string | null = null;

  const pushModel = (id: string, displayName?: string, group?: string, isDefault = false) => {
    const cleanId = id.trim();
    if (!cleanId || seen.has(cleanId)) return;
    seen.add(cleanId);
    models.push({
      id: cleanId,
      displayName: displayName?.trim() || cleanId,
      group: group?.trim() || classifyQwenModelGroup(cleanId),
      isDefault,
      inputModalities: ['text', 'image'],
    });
  };

  for (const root of roots) {
    const candidates = [
      path.join(root, 'settings.json'),
      path.join(root, '.qwen', 'settings.json'),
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
        }
        if (selected) {
          if (!defaultModelId) defaultModelId = selected;
          pushModel(selected, selected, undefined, selected === defaultModelId);
        }

        if (raw.modelProviders && typeof raw.modelProviders === 'object') {
          for (const [providerName, list] of Object.entries(raw.modelProviders as Record<string, unknown>)) {
            if (!Array.isArray(list)) continue;
            for (const entry of list) {
              if (typeof entry === 'string') {
                pushModel(entry, entry, providerName, entry === defaultModelId);
              } else if (entry && typeof entry === 'object') {
                const rec = entry as Record<string, unknown>;
                const id = typeof rec.id === 'string' ? rec.id : typeof rec.name === 'string' ? rec.name : '';
                if (id) {
                  const displayName = typeof rec.name === 'string' ? rec.name : id;
                  pushModel(id, displayName, classifyQwenModelGroup(id), id === defaultModelId);
                }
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

export class QwenCodeAcpFlavorPolicy implements AcpFlavorPolicy {
  readonly flavor = 'qwen' as const;
  readonly defaultDriverId = 'qwen' as const;
  readonly permissionModes: PermissionMode[] = ['plan', 'manual', 'accept_edits', 'auto'];
  readonly presentation: HarnessPresentationMeta = QWEN_CODE_PRESENTATION;
  readonly defaultNativeCommands: string[] = [];

  constructor(private readonly homeDir?: string) {}

  resolveContinuationKey(opts: AcpAdapterOptions): string | undefined {
    const dir = opts.env?.QWEN_HOME?.trim() || opts.appDataDir?.trim() || this.homeDir?.trim();
    return dir ? `qwen:home:${path.resolve(dir)}` : undefined;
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
    return readQwenSettingsCatalog(this.homeDir).models;
  }

  readIndexedHistory(): HistoryMessage[] {
    return [];
  }

  classifyModelGroup(modelId: string): string {
    return classifyQwenModelGroup(modelId);
  }

  extractTierName(_sessRes: AcpSessionNewResult): string | null {
    return readQwenSettingsCatalog(this.homeDir).authSummary;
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
    throw new Error('Qwen Code ACP adapter does not support vendor CLI slash subcommands');
  }

  evaluatePermissionPolicy(
    params: Record<string, unknown>,
    options: AcpPermissionOption[],
    permissionMode: PermissionMode,
  ): { outcome: { outcome: 'selected'; optionId: string } | { outcome: 'cancelled' } } | null {
    return evaluateClientGuardPermissionPolicy(params, options, permissionMode);
  }
}

export interface QwenCodeAdapterOptions {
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

export class QwenCodeAdapter extends AcpAdapter {
  private readonly qwenHomeDir?: string;

  constructor(binaryOverride?: string, opts: QwenCodeAdapterOptions = {}) {
    const homeDir = opts.homeDir?.trim() ? path.resolve(opts.homeDir.trim()) : undefined;
    const acpFlag = opts.acpFlagMode === 'experimental-acp' ? '--experimental-acp' : '--acp';
    const launchArgs = [
      acpFlag,
      ...(opts.defaultModel?.trim() ? ['--model', opts.defaultModel.trim()] : []),
      ...(opts.extraArgs ?? []),
    ];
    const env: Record<string, string> = {};
    if (homeDir) {
      env.QWEN_HOME = homeDir;
    }
    if (opts.apiBaseUrl?.trim()) {
      env.OPENAI_BASE_URL = opts.apiBaseUrl.trim();
    }
    if (opts.authToken?.trim()) {
      env.OPENAI_API_KEY = opts.authToken.trim();
    }

    super({
      id: opts.instanceId?.trim() || 'qwen',
      kind: 'qwen',
      driverId: 'qwen',
      displayName: opts.displayName?.trim() || 'Qwen Code',
      description:
        opts.description?.trim() ||
        '接入本机 Alibaba Qwen Code CLI (qwen --acp)，支持通义千问与自定义 OpenAI 兼容模型提供商及 ACP 会话。',
      command: 'qwen',
      args: launchArgs,
      binaryOverride: opts.binaryPath?.trim() || binaryOverride,
      ...(Object.keys(env).length > 0 ? { env } : {}),
      ...(opts.envWhitelist ? { envWhitelist: opts.envWhitelist } : {}),
      ...(homeDir ? { appDataDir: homeDir } : {}),
      ...(opts.continuationKey?.trim() ? { continuationKey: opts.continuationKey.trim() } : {}),
      flavor: 'qwen',
      flavorPolicy: new QwenCodeAcpFlavorPolicy(homeDir),
      presentation: QWEN_CODE_PRESENTATION,
    });
    this.qwenHomeDir = homeDir;
  }

  override async probePassive(): Promise<HarnessInfo> {
    const base = await super.probePassive();
    if (!base.accountSummary && base.health !== 'unavailable') {
      const catalog = readQwenSettingsCatalog(this.qwenHomeDir);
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

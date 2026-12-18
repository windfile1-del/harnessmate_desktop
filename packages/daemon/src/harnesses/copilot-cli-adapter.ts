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

export const COPILOT_CLI_PRESENTATION: HarnessPresentationMeta = {
  shortLabel: 'Copilot',
  accentColor: '#2B5C78',
  softBg: 'rgba(43, 92, 120, 0.12)',
  tagline: 'GitHub Copilot CLI · Native ACP',
};

export function classifyCopilotModelGroup(modelId: string): string {
  const lower = modelId.toLowerCase();
  if (lower.includes('claude')) return 'Anthropic Claude';
  if (lower.includes('gpt') || lower.includes('o1') || lower.includes('o3') || lower.includes('o4') || lower.includes('codex')) {
    return 'OpenAI';
  }
  if (lower.includes('gemini')) return 'Google Gemini';
  if (lower.includes('grok')) return 'xAI Grok';
  return 'GitHub Copilot';
}

export function readCopilotConfigCatalog(homeDir?: string): {
  models: HarnessModelInfo[];
  defaultModelId: string | null;
  accountSummary: string | null;
} {
  const roots = homeDir?.trim()
    ? [homeDir.trim()]
    : [
        process.env.COPILOT_HOME?.trim(),
        path.join(os.homedir(), '.copilot'),
      ].filter((v): v is string => Boolean(v));

  const seen = new Set<string>();
  const models: HarnessModelInfo[] = [];
  let defaultModelId: string | null = null;
  let accountSummary: string | null = null;

  const pushModel = (id: string, displayName?: string, group?: string, isDefault = false) => {
    const cleanId = id.trim();
    if (!cleanId || seen.has(cleanId)) return;
    seen.add(cleanId);
    models.push({
      id: cleanId,
      displayName: displayName?.trim() || cleanId,
      group: group?.trim() || classifyCopilotModelGroup(cleanId),
      isDefault,
      inputModalities: ['text', 'image'],
    });
  };

  for (const root of roots) {
    for (const fileName of ['settings.json', 'config.json']) {
      const filePath = path.join(root, fileName);
      if (!fs.existsSync(filePath)) continue;
      try {
        const raw = JSON.parse(fs.readFileSync(filePath, 'utf8')) as Record<string, unknown>;
        const selected =
          (typeof raw.model === 'string' && raw.model.trim()) ||
          (typeof raw.defaultModel === 'string' && raw.defaultModel.trim()) ||
          (typeof raw.default_model === 'string' && raw.default_model.trim()) ||
          undefined;
        if (selected) {
          if (!defaultModelId) defaultModelId = selected;
          pushModel(selected, selected, undefined, selected === defaultModelId);
        }
        if (!accountSummary) {
          if (typeof raw.login === 'string' && raw.login.trim()) {
            accountSummary = raw.login.trim();
          } else if (Array.isArray(raw.logged_in_users) && raw.logged_in_users.length > 0) {
            const first = raw.logged_in_users[0] as Record<string, unknown> | string;
            if (typeof first === 'string' && first.trim()) accountSummary = first.trim();
            else if (first && typeof first === 'object' && typeof first.login === 'string' && first.login.trim()) {
              accountSummary = first.login.trim();
            }
          }
        }
      } catch {
        // ignore unreadable files
      }
    }

    const providersPath = path.join(root, 'providers.json');
    if (fs.existsSync(providersPath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(providersPath, 'utf8')) as unknown;
        const providersObj =
          parsed && typeof parsed === 'object' && 'providers' in parsed && typeof (parsed as { providers?: unknown }).providers === 'object'
            ? ((parsed as { providers: Record<string, unknown> }).providers ?? {})
            : parsed && typeof parsed === 'object'
              ? (parsed as Record<string, unknown>)
              : {};
        for (const [providerName, entry] of Object.entries(providersObj)) {
          if (!entry || typeof entry !== 'object') continue;
          const rec = entry as Record<string, unknown>;
          const list = Array.isArray(rec.models)
            ? rec.models
            : rec.models && typeof rec.models === 'object'
              ? Object.entries(rec.models as Record<string, unknown>).map(([k, v]) =>
                  v && typeof v === 'object' ? { id: k, ...(v as Record<string, unknown>) } : k,
                )
              : [];
          for (const item of list) {
            if (typeof item === 'string') {
              pushModel(item, item, providerName, item === defaultModelId);
            } else if (item && typeof item === 'object') {
              const mRec = item as Record<string, unknown>;
              const id = typeof mRec.id === 'string' ? mRec.id : typeof mRec.name === 'string' ? mRec.name : '';
              if (id) {
                const label = typeof mRec.name === 'string' ? mRec.name : id;
                pushModel(id, label, providerName, id === defaultModelId);
              }
            }
          }
        }
      } catch {
        // ignore malformed providers.json
      }
    }
  }

  if (models.length > 0 && !models.some((m) => m.isDefault)) {
    models[0]!.isDefault = true;
    defaultModelId = models[0]!.id;
  }

  return { models, defaultModelId, accountSummary };
}

export class CopilotCliAcpFlavorPolicy implements AcpFlavorPolicy {
  readonly flavor = 'copilot' as const;
  readonly defaultDriverId = 'copilot' as const;
  readonly permissionModes: PermissionMode[] = ['plan', 'manual', 'accept_edits', 'auto'];
  readonly presentation: HarnessPresentationMeta = COPILOT_CLI_PRESENTATION;
  readonly defaultNativeCommands: string[] = [];

  constructor(private readonly homeDir?: string) {}

  resolveContinuationKey(opts: AcpAdapterOptions): string | undefined {
    const dir = opts.env?.COPILOT_HOME?.trim() || opts.appDataDir?.trim() || this.homeDir?.trim();
    return dir ? `copilot:home:${path.resolve(dir)}` : undefined;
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
    return readCopilotConfigCatalog(this.homeDir).models;
  }

  readIndexedHistory(): HistoryMessage[] {
    return [];
  }

  classifyModelGroup(modelId: string): string {
    return classifyCopilotModelGroup(modelId);
  }

  extractTierName(_sessRes: AcpSessionNewResult): string | null {
    return readCopilotConfigCatalog(this.homeDir).accountSummary;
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
    throw new Error('GitHub Copilot CLI ACP adapter does not support vendor CLI slash subcommands');
  }

  evaluatePermissionPolicy(
    params: Record<string, unknown>,
    options: AcpPermissionOption[],
    permissionMode: PermissionMode,
  ): { outcome: { outcome: 'selected'; optionId: string } | { outcome: 'cancelled' } } | null {
    return evaluateClientGuardPermissionPolicy(params, options, permissionMode);
  }
}

export interface CopilotCliAdapterOptions {
  instanceId?: string;
  displayName?: string;
  description?: string;
  binaryPath?: string;
  defaultModel?: string;
  extraArgs?: string[];
  homeDir?: string;
  continuationKey?: string;
  envWhitelist?: Record<string, string>;
}

export class CopilotCliAdapter extends AcpAdapter {
  private readonly copilotHomeDir?: string;

  constructor(binaryOverride?: string, opts: CopilotCliAdapterOptions = {}) {
    const homeDir = opts.homeDir?.trim() ? path.resolve(opts.homeDir.trim()) : undefined;
    const launchArgs = [
      '--acp',
      '--stdio',
      ...(opts.defaultModel?.trim() ? ['--model', opts.defaultModel.trim()] : []),
      ...(opts.extraArgs ?? []),
    ];
    const env: Record<string, string> = {};
    if (homeDir) {
      env.COPILOT_HOME = homeDir;
    }

    super({
      id: opts.instanceId?.trim() || 'copilot',
      kind: 'copilot',
      driverId: 'copilot',
      displayName: opts.displayName?.trim() || 'GitHub Copilot CLI',
      description:
        opts.description?.trim() ||
        '接入本机 GitHub Copilot CLI (copilot --acp --stdio)，支持 Copilot 账号与 BYOK 提供方模型及 ACP 交互审批。',
      command: 'copilot',
      args: launchArgs,
      binaryOverride: opts.binaryPath?.trim() || binaryOverride,
      ...(Object.keys(env).length > 0 ? { env } : {}),
      ...(opts.envWhitelist ? { envWhitelist: opts.envWhitelist } : {}),
      ...(homeDir ? { appDataDir: homeDir } : {}),
      ...(opts.continuationKey?.trim() ? { continuationKey: opts.continuationKey.trim() } : {}),
      flavor: 'copilot',
      flavorPolicy: new CopilotCliAcpFlavorPolicy(homeDir),
      presentation: COPILOT_CLI_PRESENTATION,
    });
    this.copilotHomeDir = homeDir;
  }

  override async probePassive(): Promise<HarnessInfo> {
    const base = await super.probePassive();
    if (!base.accountSummary && base.health !== 'unavailable') {
      const catalog = readCopilotConfigCatalog(this.copilotHomeDir);
      if (catalog.accountSummary) {
        return { ...base, accountSummary: catalog.accountSummary };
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

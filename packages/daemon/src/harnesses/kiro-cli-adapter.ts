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

export const KIRO_CLI_PRESENTATION: HarnessPresentationMeta = {
  shortLabel: 'Kiro',
  accentColor: '#664E8A',
  softBg: 'rgba(102, 78, 138, 0.12)',
  tagline: 'Kiro CLI · Native ACP',
};

export function classifyKiroModelGroup(modelId: string): string {
  const lower = modelId.toLowerCase();
  if (lower.includes('claude')) return 'Anthropic Claude';
  if (lower.includes('nova') || lower.includes('titan')) return 'Amazon Bedrock';
  if (lower.includes('deepseek')) return 'DeepSeek';
  return 'Kiro';
}

export function readKiroConfigCatalog(homeDir?: string): {
  models: HarnessModelInfo[];
  defaultModelId: string | null;
} {
  const roots = homeDir?.trim()
    ? [homeDir.trim()]
    : [
        process.env.KIRO_HOME?.trim(),
        path.join(os.homedir(), '.kiro'),
      ].filter((v): v is string => Boolean(v));

  const seen = new Set<string>();
  const models: HarnessModelInfo[] = [];
  let defaultModelId: string | null = null;

  const pushModel = (id: string, displayName?: string, isDefault = false) => {
    const cleanId = id.trim();
    if (!cleanId || seen.has(cleanId)) return;
    seen.add(cleanId);
    models.push({
      id: cleanId,
      displayName: displayName?.trim() || cleanId,
      group: classifyKiroModelGroup(cleanId),
      isDefault,
      inputModalities: ['text', 'image'],
    });
  };

  for (const root of roots) {
    for (const rel of ['settings/cli.json', 'settings.json', 'config.json']) {
      const filePath = path.join(root, rel);
      if (!fs.existsSync(filePath)) continue;
      try {
        const raw = JSON.parse(fs.readFileSync(filePath, 'utf8')) as Record<string, unknown>;
        const selected =
          (typeof raw.model === 'string' && raw.model.trim()) ||
          (typeof raw.defaultModel === 'string' && raw.defaultModel.trim()) ||
          (typeof raw.chatModel === 'string' && raw.chatModel.trim()) ||
          undefined;
        if (selected) {
          if (!defaultModelId) defaultModelId = selected;
          pushModel(selected, selected, selected === defaultModelId);
        }
        if (Array.isArray(raw.models)) {
          for (const item of raw.models) {
            if (typeof item === 'string') pushModel(item, item, item === defaultModelId);
            else if (item && typeof item === 'object') {
              const rec = item as Record<string, unknown>;
              const id = typeof rec.id === 'string' ? rec.id : typeof rec.name === 'string' ? rec.name : '';
              if (id) pushModel(id, typeof rec.name === 'string' ? rec.name : id, id === defaultModelId);
            }
          }
        }
      } catch {
        // ignore unreadable settings
      }
    }

    const agentsDir = path.join(root, 'agents');
    if (fs.existsSync(agentsDir)) {
      try {
        for (const name of fs.readdirSync(agentsDir)) {
          if (!name.endsWith('.json')) continue;
          const raw = JSON.parse(fs.readFileSync(path.join(agentsDir, name), 'utf8')) as Record<string, unknown>;
          if (typeof raw.model === 'string' && raw.model.trim()) {
            pushModel(raw.model.trim(), raw.model.trim(), raw.model.trim() === defaultModelId);
          }
        }
      } catch {
        // ignore unreadable agent files
      }
    }
  }

  if (models.length > 0 && !models.some((m) => m.isDefault)) {
    models[0]!.isDefault = true;
    defaultModelId = models[0]!.id;
  }

  return { models, defaultModelId };
}

export class KiroCliAcpFlavorPolicy implements AcpFlavorPolicy {
  readonly flavor = 'kiro' as const;
  readonly defaultDriverId = 'kiro' as const;
  readonly permissionModes: PermissionMode[] = ['plan', 'manual', 'accept_edits', 'auto'];
  readonly presentation: HarnessPresentationMeta = KIRO_CLI_PRESENTATION;
  readonly defaultNativeCommands: string[] = [];

  constructor(private readonly homeDir?: string) {}

  resolveContinuationKey(opts: AcpAdapterOptions): string | undefined {
    const dir = opts.env?.KIRO_HOME?.trim() || opts.appDataDir?.trim() || this.homeDir?.trim();
    return dir ? `kiro:home:${path.resolve(dir)}` : undefined;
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
    return readKiroConfigCatalog(this.homeDir).models;
  }

  readIndexedHistory(): HistoryMessage[] {
    return [];
  }

  classifyModelGroup(modelId: string): string {
    return classifyKiroModelGroup(modelId);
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
    return requested;
  }

  shouldThrowOnModeError(): boolean {
    return false;
  }

  canRunNativeCliCommand(): boolean {
    return false;
  }

  async executeNativeCliCommand(): Promise<{ conversation_id?: string; response?: string }> {
    throw new Error('Kiro CLI ACP adapter does not support vendor CLI slash subcommands');
  }

  evaluatePermissionPolicy(
    params: Record<string, unknown>,
    options: AcpPermissionOption[],
    permissionMode: PermissionMode,
  ): { outcome: { outcome: 'selected'; optionId: string } | { outcome: 'cancelled' } } | null {
    return evaluateClientGuardPermissionPolicy(params, options, permissionMode);
  }
}

export interface KiroCliAdapterOptions {
  instanceId?: string;
  displayName?: string;
  description?: string;
  binaryPath?: string;
  agentEngine?: 'auto' | 'v3' | 'v2';
  agentName?: string;
  extraArgs?: string[];
  homeDir?: string;
  continuationKey?: string;
  envWhitelist?: Record<string, string>;
}

export class KiroCliAdapter extends AcpAdapter {
  constructor(binaryOverride?: string, opts: KiroCliAdapterOptions = {}) {
    const homeDir = opts.homeDir?.trim() ? path.resolve(opts.homeDir.trim()) : undefined;
    const launchArgs = [
      'acp',
      ...(opts.agentEngine && opts.agentEngine !== 'auto' ? ['--agent-engine', opts.agentEngine] : []),
      ...(opts.agentName?.trim() ? ['--agent', opts.agentName.trim()] : []),
      ...(opts.extraArgs ?? []),
    ];
    const env: Record<string, string> = {};
    if (homeDir) {
      env.KIRO_HOME = homeDir;
    }

    super({
      id: opts.instanceId?.trim() || 'kiro',
      kind: 'kiro',
      driverId: 'kiro',
      displayName: opts.displayName?.trim() || 'Kiro CLI',
      description:
        opts.description?.trim() ||
        '接入本机 AWS Kiro CLI (kiro-cli acp)，支持自定义 Agent 档案、引擎版本切换与 ACP 会话。',
      command: 'kiro-cli',
      args: launchArgs,
      binaryOverride: opts.binaryPath?.trim() || binaryOverride,
      ...(Object.keys(env).length > 0 ? { env } : {}),
      ...(opts.envWhitelist ? { envWhitelist: opts.envWhitelist } : {}),
      ...(homeDir ? { appDataDir: homeDir } : {}),
      ...(opts.continuationKey?.trim() ? { continuationKey: opts.continuationKey.trim() } : {}),
      flavor: 'kiro',
      flavorPolicy: new KiroCliAcpFlavorPolicy(homeDir),
      presentation: KIRO_CLI_PRESENTATION,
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

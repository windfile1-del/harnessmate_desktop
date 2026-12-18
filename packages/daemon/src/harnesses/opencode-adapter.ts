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

export const OPENCODE_PRESENTATION: HarnessPresentationMeta = {
  shortLabel: 'OpenCode',
  accentColor: '#3B5B66',
  softBg: 'rgba(59, 91, 102, 0.12)',
  tagline: 'OpenCode · Multi-Provider ACP',
};

export function classifyOpenCodeModelGroup(modelId: string): string {
  const slash = modelId.indexOf('/');
  const prefix = slash > 0 ? modelId.slice(0, slash).toLowerCase() : modelId.toLowerCase();
  if (prefix.includes('anthropic') || prefix.includes('claude')) return 'Anthropic Claude';
  if (prefix.includes('openai') || prefix.includes('gpt') || prefix.includes('codex')) return 'OpenAI';
  if (prefix.includes('google') || prefix.includes('gemini')) return 'Google Gemini';
  if (prefix.includes('deepseek')) return 'DeepSeek';
  if (prefix.includes('qwen')) return 'Alibaba Qwen';
  if (prefix.includes('glm') || prefix.includes('zhipu') || prefix.includes('zai')) return 'Zhipu GLM';
  if (prefix.includes('moonshot') || prefix.includes('kimi')) return 'Moonshot Kimi';
  if (slash > 0) return modelId.slice(0, slash);
  return 'OpenCode';
}

function stripJsonComments(input: string): string {
  let out = '';
  let inString = false;
  let escape = false;
  let i = 0;
  while (i < input.length) {
    const ch = input[i]!;
    const next = input[i + 1];
    if (inString) {
      out += ch;
      if (escape) escape = false;
      else if (ch === '\\') escape = true;
      else if (ch === '"') inString = false;
      i += 1;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === '/' && next === '/') {
      i += 2;
      while (i < input.length && input[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < input.length && !(input[i] === '*' && input[i + 1] === '/')) i += 1;
      i += 2;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out.replace(/,\s*([}\]])/g, '$1');
}

export function readOpenCodeConfigModels(opts?: {
  configFile?: string;
  configDir?: string;
}): { models: HarnessModelInfo[]; defaultModelId: string | null } {
  const candidates: string[] = [];
  const hasExplicit = Boolean(opts?.configFile?.trim() || opts?.configDir?.trim());
  if (opts?.configFile?.trim()) candidates.push(path.resolve(opts.configFile.trim()));
  if (!hasExplicit && process.env.OPENCODE_CONFIG?.trim()) {
    candidates.push(path.resolve(process.env.OPENCODE_CONFIG.trim()));
  }

  const dirs = hasExplicit
    ? [opts?.configDir?.trim()].filter((v): v is string => Boolean(v))
    : [
        process.env.OPENCODE_CONFIG_DIR?.trim(),
        process.env.XDG_CONFIG_HOME ? path.join(process.env.XDG_CONFIG_HOME, 'opencode') : undefined,
        path.join(os.homedir(), '.config', 'opencode'),
      ].filter((v): v is string => Boolean(v));

  for (const dir of dirs) {
    candidates.push(path.join(dir, 'opencode.json'));
    candidates.push(path.join(dir, 'opencode.jsonc'));
  }

  const seen = new Set<string>();
  const models: HarnessModelInfo[] = [];
  let defaultModelId: string | null = null;

  const pushModel = (id: string, displayName?: string, group?: string, isDefault = false) => {
    const cleanId = id.trim();
    if (!cleanId || seen.has(cleanId)) return;
    seen.add(cleanId);
    models.push({
      id: cleanId,
      displayName: displayName?.trim() || (cleanId.includes('/') ? cleanId.slice(cleanId.indexOf('/') + 1) : cleanId),
      group: group?.trim() || classifyOpenCodeModelGroup(cleanId),
      isDefault,
      inputModalities: ['text', 'image'],
    });
  };

  for (const filePath of candidates) {
    if (!fs.existsSync(filePath)) continue;
    try {
      const parsed = JSON.parse(stripJsonComments(fs.readFileSync(filePath, 'utf8'))) as Record<string, unknown>;
      if (typeof parsed.model === 'string' && parsed.model.trim()) {
        const m = parsed.model.trim();
        if (!defaultModelId) defaultModelId = m;
        pushModel(m, undefined, undefined, m === defaultModelId);
      }
      if (typeof parsed.small_model === 'string' && parsed.small_model.trim()) {
        const sm = parsed.small_model.trim();
        pushModel(sm, undefined, undefined, sm === defaultModelId);
      }
      if (parsed.provider && typeof parsed.provider === 'object') {
        for (const [providerKey, providerVal] of Object.entries(parsed.provider as Record<string, unknown>)) {
          if (!providerVal || typeof providerVal !== 'object') continue;
          const pRec = providerVal as Record<string, unknown>;
          const providerLabel = typeof pRec.name === 'string' && pRec.name.trim() ? pRec.name.trim() : providerKey;
          const pModels = pRec.models;
          if (pModels && typeof pModels === 'object' && !Array.isArray(pModels)) {
            for (const [modelKey, modelVal] of Object.entries(pModels as Record<string, unknown>)) {
              const fullId = modelKey.includes('/') ? modelKey : `${providerKey}/${modelKey}`;
              const displayName =
                modelVal && typeof modelVal === 'object' && typeof (modelVal as { name?: unknown }).name === 'string'
                  ? (modelVal as { name: string }).name
                  : modelKey;
              pushModel(fullId, displayName, providerLabel, fullId === defaultModelId);
            }
          }
        }
      }
      if (parsed.agent && typeof parsed.agent === 'object') {
        for (const agentVal of Object.values(parsed.agent as Record<string, unknown>)) {
          if (agentVal && typeof agentVal === 'object' && typeof (agentVal as { model?: unknown }).model === 'string') {
            const m = (agentVal as { model: string }).model.trim();
            if (m) pushModel(m, undefined, undefined, m === defaultModelId);
          }
        }
      }
    } catch {
      // ignore malformed config
    }
  }

  if (models.length > 0 && !models.some((m) => m.isDefault)) {
    models[0]!.isDefault = true;
    defaultModelId = models[0]!.id;
  }

  return { models, defaultModelId };
}

export class OpenCodeAcpFlavorPolicy implements AcpFlavorPolicy {
  readonly flavor = 'opencode' as const;
  readonly defaultDriverId = 'opencode' as const;
  readonly permissionModes: PermissionMode[] = ['plan', 'manual', 'accept_edits', 'auto'];
  readonly presentation: HarnessPresentationMeta = OPENCODE_PRESENTATION;
  readonly defaultNativeCommands: string[] = [];

  constructor(private readonly configOpts?: { configFile?: string; configDir?: string }) {}

  resolveContinuationKey(opts: AcpAdapterOptions): string | undefined {
    const key =
      opts.env?.OPENCODE_CONFIG?.trim() ||
      opts.env?.OPENCODE_CONFIG_DIR?.trim() ||
      opts.appDataDir?.trim();
    return key ? `opencode:cfg:${path.resolve(key)}` : undefined;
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
    if (byName) return byName.value;
    const bySuffix = advertisedChoices.find((c) => {
      const slash = c.value.indexOf('/');
      return slash > 0 && c.value.slice(slash + 1).toLowerCase() === lower;
    });
    return bySuffix?.value;
  }

  buildLaunchArgs(baseArgs: readonly string[]): string[] {
    return [...baseArgs];
  }

  async probeCliModels(): Promise<HarnessModelInfo[]> {
    return readOpenCodeConfigModels(this.configOpts).models;
  }

  readIndexedHistory(): HistoryMessage[] {
    return [];
  }

  classifyModelGroup(modelId: string): string {
    return classifyOpenCodeModelGroup(modelId);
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
    throw new Error('OpenCode ACP adapter does not support vendor CLI slash subcommands');
  }

  evaluatePermissionPolicy(
    params: Record<string, unknown>,
    options: AcpPermissionOption[],
    permissionMode: PermissionMode,
  ): { outcome: { outcome: 'selected'; optionId: string } | { outcome: 'cancelled' } } | null {
    return evaluateClientGuardPermissionPolicy(params, options, permissionMode);
  }
}

export interface OpenCodeAdapterOptions {
  instanceId?: string;
  displayName?: string;
  description?: string;
  binaryPath?: string;
  configFile?: string;
  configDir?: string;
  extraArgs?: string[];
  homeDir?: string;
  continuationKey?: string;
  envWhitelist?: Record<string, string>;
}

export class OpenCodeAdapter extends AcpAdapter {
  constructor(binaryOverride?: string, opts: OpenCodeAdapterOptions = {}) {
    const configFile = opts.configFile?.trim() ? path.resolve(opts.configFile.trim()) : undefined;
    const configDir = opts.configDir?.trim()
      ? path.resolve(opts.configDir.trim())
      : opts.homeDir?.trim()
        ? path.resolve(opts.homeDir.trim())
        : undefined;
    const env: Record<string, string> = {};
    if (configFile) env.OPENCODE_CONFIG = configFile;
    if (configDir) env.OPENCODE_CONFIG_DIR = configDir;

    super({
      id: opts.instanceId?.trim() || 'opencode',
      kind: 'opencode',
      driverId: 'opencode',
      displayName: opts.displayName?.trim() || 'OpenCode',
      description:
        opts.description?.trim() ||
        '接入本机 OpenCode (opencode acp)，支持 opencode.json 多提供方模型路由、子代理与 ACP 协议会话。',
      command: 'opencode',
      args: ['acp', ...(opts.extraArgs ?? [])],
      binaryOverride: opts.binaryPath?.trim() || binaryOverride,
      ...(Object.keys(env).length > 0 ? { env } : {}),
      ...(opts.envWhitelist ? { envWhitelist: opts.envWhitelist } : {}),
      ...(configDir ? { appDataDir: configDir } : {}),
      ...(opts.continuationKey?.trim() ? { continuationKey: opts.continuationKey.trim() } : {}),
      flavor: 'opencode',
      flavorPolicy: new OpenCodeAcpFlavorPolicy({ configFile, configDir }),
      presentation: OPENCODE_PRESENTATION,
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

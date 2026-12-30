import fs from 'node:fs';
import path from 'node:path';
import type { HarnessInstanceConfig } from '@harnessmate/protocol';
import { saveConfig } from '../../config.js';
import type { KernelRuntimeBag } from '../../plugins/bundled-entries/_kernel-runtime.js';
import type { LocalGatewayServer } from './server.js';
import type { GatewayStore } from './store.js';
import type { HarnessWiringTargetStatus, WiredHarnessStash } from './types.js';

export type WiringTargetId = 'hm' | 'claude' | 'deepseekharness' | 'codex';

interface TargetMeta {
  target: WiringTargetId;
  label: string;
  description: string;
  pluginId: string;
  primaryInstanceId: string;
  dedicatedInstanceId: string;
  dedicatedDisplayName: string;
  supportsPrimary: boolean;
  supportsDedicated: boolean;
}

const TARGET_METAS: readonly TargetMeta[] = [
  {
    target: 'hm',
    label: 'HM CLI (HarnessMate 内置)',
    description: '通过 OpenAI 兼容协议直连本机网关，支持自动拉取全部供应商与路由分组模型。',
    pluginId: 'core.harness.hm',
    primaryInstanceId: 'harness-hm',
    dedicatedInstanceId: 'hm-gateway',
    dedicatedDisplayName: 'HM CLI · 网关中转',
    supportsPrimary: true,
    supportsDedicated: false,
  },
  {
    target: 'claude',
    label: 'Claude Code',
    description: '通过 Anthropic Messages 协议接入网关，可使用任意 OpenAI/Anthropic/Gemini 供应商及容灾分组。',
    pluginId: 'core.harness.claude',
    primaryInstanceId: 'harness-claude',
    dedicatedInstanceId: 'claude-gateway',
    dedicatedDisplayName: 'Claude Code · 网关中转',
    supportsPrimary: true,
    supportsDedicated: true,
  },
  {
    target: 'deepseekharness',
    label: 'DeepSeek Harness (DSH)',
    description: '将 DEEPSEEK_BASE_URL 指向本机网关，聚合任意供应商模型在 DSH 中使用。',
    pluginId: 'core.harness.deepseekharness',
    primaryInstanceId: 'harness-deepseekharness',
    dedicatedInstanceId: 'dsh-gateway',
    dedicatedDisplayName: 'DSH · 网关中转',
    supportsPrimary: true,
    supportsDedicated: true,
  },
  {
    target: 'codex',
    label: 'Codex CLI',
    description: '创建独立隔离的 Codex 网关实例（不改动本机 ~/.codex 登录态），通过 Responses API 协议中转调用。',
    pluginId: 'core.harness.codex',
    primaryInstanceId: 'harness-codex',
    dedicatedInstanceId: 'codex-gateway',
    dedicatedDisplayName: 'Codex · 网关中转',
    supportsPrimary: false,
    supportsDedicated: true,
  },
];

function cloneRecord(obj: Record<string, unknown> | undefined | null): Record<string, unknown> | null {
  if (!obj || typeof obj !== 'object') return null;
  return JSON.parse(JSON.stringify(obj)) as Record<string, unknown>;
}

export class HarnessWiringService {
  constructor(
    private readonly kernel: KernelRuntimeBag,
    private readonly store: GatewayStore,
    private readonly gateway: LocalGatewayServer,
  ) {}

  private buildTokenFor(target: WiringTargetId): string {
    const cfg = this.store.getServerConfig();
    if (cfg.requireKey) return `${cfg.apiKey}-${target}`;
    return `hm-gateway-${target}`;
  }

  private buildSnippet(target: WiringTargetId, model?: string): string {
    const stats = this.gateway.getStats();
    const token = this.buildTokenFor(target);
    const sampleModel = model || this.gateway.listExposedModels()[0]?.id || 'group/coding';
    if (target === 'claude') {
      return [
        '# Claude Code 环境变量 / settings.json env',
        `ANTHROPIC_BASE_URL="${stats.anthropicBaseUrl}"`,
        `ANTHROPIC_AUTH_TOKEN="${token}"`,
        `ANTHROPIC_MODEL="${sampleModel}"`,
      ].join('\n');
    }
    if (target === 'codex') {
      return [
        '# ~/.codex/config.toml',
        'model_provider = "harnessmate"',
        `model = "${sampleModel}"`,
        '',
        '[model_providers.harnessmate]',
        'name = "HarnessMate Gateway"',
        `base_url = "${stats.openaiBaseUrl}"`,
        'wire_api = "responses"',
        `experimental_bearer_token = "${token}"`,
      ].join('\n');
    }
    if (target === 'deepseekharness') {
      return [
        '# DeepSeek Harness 环境变量',
        `DEEPSEEK_BASE_URL="${stats.openaiBaseUrl}"`,
        `DEEPSEEK_API_KEY="${token}"`,
      ].join('\n');
    }
    return [
      '# HM CLI / OpenAI 兼容客户端',
      `HM_BASE_URL="${stats.openaiBaseUrl}"`,
      `HM_API_KEY="${token}"`,
      `HM_MODEL="${sampleModel}"`,
    ].join('\n');
  }

  listTargets(): HarnessWiringTargetStatus[] {
    const installed = new Set(this.kernel.pluginManager.listInstalled().map((p) => p.id));
    const stats = this.gateway.getStats();

    return TARGET_METAS.map((meta) => {
      const stash = this.store.getWiredHarness(meta.target);
      const primaryCfg = this.kernel.config.pluginConfig?.[meta.primaryInstanceId];
      const instances = Array.isArray(primaryCfg?.instances)
        ? (primaryCfg.instances as HarnessInstanceConfig[])
        : [];
      const dedicated = instances.find((i) => i.instanceId === meta.dedicatedInstanceId);

      let wired = false;
      let mode: 'primary' | 'dedicated' | undefined = stash?.mode;
      let instanceId: string | undefined = stash?.harnessId;
      let wiredUrl: string | undefined = stash?.gatewayUrl;
      let wiredModel: string | undefined = stash?.model;

      if (dedicated) {
        wired = true;
        mode = 'dedicated';
        instanceId = dedicated.instanceId;
        wiredUrl = dedicated.apiBaseUrl ?? stats.openaiBaseUrl;
      } else if (
        typeof primaryCfg?.apiBaseUrl === 'string' &&
        (primaryCfg.apiBaseUrl.startsWith(stats.baseUrl) || (stash?.gatewayUrl && primaryCfg.apiBaseUrl === stash.gatewayUrl))
      ) {
        wired = true;
        mode = 'primary';
        instanceId = meta.primaryInstanceId;
        wiredUrl = primaryCfg.apiBaseUrl;
        if (typeof primaryCfg.model === 'string' && primaryCfg.model) wiredModel = primaryCfg.model;
      }

      const endpointLabel =
        meta.target === 'claude' ? stats.anthropicBaseUrl : stats.openaiBaseUrl;

      return {
        target: meta.target,
        label: meta.label,
        description: meta.description,
        available: installed.has(meta.pluginId),
        wired,
        ...(mode ? { mode } : {}),
        ...(instanceId ? { instanceId } : {}),
        ...(wiredModel ? { wiredModel } : {}),
        ...(wiredUrl ? { wiredUrl } : {}),
        supportsPrimary: meta.supportsPrimary,
        supportsDedicated: meta.supportsDedicated,
        endpointLabel,
        configSnippet: this.buildSnippet(meta.target, wiredModel),
      };
    });
  }

  private async reloadPluginInstance(pluginId: string, instanceId: string): Promise<void> {
    const existing = this.kernel.pluginManager
      .getComposition()
      .entries.find((e) => e.id === instanceId);
    await this.kernel.pluginManager.upsertCompositionInstance({
      id: instanceId,
      name: pluginId,
      disabled: existing?.disabled,
      bindings: existing?.bindings,
      config: {},
    });
    saveConfig(this.kernel.paths.configPath, this.kernel.config);
    this.kernel.onConfigSave();
  }

  async wire(opts: {
    target: WiringTargetId;
    mode?: 'primary' | 'dedicated';
    model?: string;
  }): Promise<HarnessWiringTargetStatus> {
    const meta = TARGET_METAS.find((m) => m.target === opts.target);
    if (!meta) throw new Error(`不支持的 Harness 目标：${opts.target}`);

    const installed = this.kernel.pluginManager.listInstalled().some((p) => p.id === meta.pluginId);
    if (!installed) throw new Error(`插件 ${meta.pluginId} 未安装`);

    const mode: 'primary' | 'dedicated' =
      opts.mode === 'primary' && meta.supportsPrimary
        ? 'primary'
        : opts.mode === 'dedicated' && meta.supportsDedicated
          ? 'dedicated'
          : meta.supportsDedicated
            ? 'dedicated'
            : 'primary';

    const stats = this.gateway.getStats();
    const token = this.buildTokenFor(meta.target);
    const chosenModel = opts.model?.trim() || this.gateway.listExposedModels()[0]?.id || '';
    const owned = (this.kernel.config.pluginConfig ??= {});
    const prevRaw = owned[meta.primaryInstanceId];
    const existingStash = this.store.getWiredHarness(meta.target);

    if (mode === 'primary') {
      if (!existingStash) {
        this.store.setWiredHarness(meta.target, {
          target: meta.target,
          harnessId: meta.primaryInstanceId,
          mode: 'primary',
          wiredAt: Date.now(),
          model: chosenModel || undefined,
          gatewayUrl: meta.target === 'claude' ? stats.anthropicBaseUrl : stats.openaiBaseUrl,
          previousPluginConfig: cloneRecord(prevRaw),
          hadPreviousPluginConfig: prevRaw !== undefined,
        });
      } else {
        this.store.setWiredHarness(meta.target, {
          ...existingStash,
          mode: 'primary',
          harnessId: meta.primaryInstanceId,
          wiredAt: Date.now(),
          model: chosenModel || undefined,
          gatewayUrl: meta.target === 'claude' ? stats.anthropicBaseUrl : stats.openaiBaseUrl,
        });
      }

      const nextCfg: Record<string, unknown> = { ...(prevRaw ?? {}) };
      nextCfg.apiBaseUrl = meta.target === 'claude' ? stats.anthropicBaseUrl : stats.openaiBaseUrl;
      nextCfg.authToken = token;
      if (meta.target === 'hm' && chosenModel) {
        nextCfg.model = chosenModel;
      }
      if (meta.target === 'claude' && chosenModel) {
        const prevEnv =
          nextCfg.envWhitelist && typeof nextCfg.envWhitelist === 'object'
            ? (nextCfg.envWhitelist as Record<string, string>)
            : {};
        nextCfg.envWhitelist = {
          ...prevEnv,
          ANTHROPIC_MODEL: chosenModel,
          ANTHROPIC_DEFAULT_SONNET_MODEL: chosenModel,
          ANTHROPIC_DEFAULT_OPUS_MODEL: chosenModel,
          ANTHROPIC_DEFAULT_HAIKU_MODEL: chosenModel,
        };
      }
      owned[meta.primaryInstanceId] = nextCfg;
      await this.reloadPluginInstance(meta.pluginId, meta.primaryInstanceId);
      await this.kernel.registry.probeInstance(meta.target === 'hm' ? 'hm' : meta.target, true).catch(() => null);
    } else {
      // Dedicated secondary instance — never disturbs the user's primary login or ~/.codex / ~/.claude
      const nextCfg: Record<string, unknown> = { ...(prevRaw ?? {}) };
      const existingInstances = Array.isArray(nextCfg.instances)
        ? [...(nextCfg.instances as HarnessInstanceConfig[])]
        : [];
      const filtered = existingInstances.filter((i) => i.instanceId !== meta.dedicatedInstanceId);

      let dedicatedEntry: HarnessInstanceConfig;
      if (meta.target === 'codex') {
        const codexHome = path.join(this.store.dirPath, 'codex-gateway-home');
        fs.mkdirSync(codexHome, { recursive: true });
        const tomlLines = [
          '# Managed by HarnessMate Gateway (isolated instance)',
          'model_provider = "harnessmate"',
          ...(chosenModel ? [`model = ${JSON.stringify(chosenModel)}`] : []),
          '',
          '[model_providers.harnessmate]',
          'name = "HarnessMate Gateway"',
          `base_url = ${JSON.stringify(stats.openaiBaseUrl)}`,
          'wire_api = "responses"',
          `experimental_bearer_token = ${JSON.stringify(token)}`,
          '',
        ];
        fs.writeFileSync(path.join(codexHome, 'config.toml'), tomlLines.join('\n'), { encoding: 'utf8', mode: 0o600 });
        dedicatedEntry = {
          instanceId: meta.dedicatedInstanceId,
          driverId: 'codex',
          displayName: meta.dedicatedDisplayName,
          description: `指向本机 HarnessMate 网关 (${stats.openaiBaseUrl})`,
          homeDir: codexHome,
          enabled: true,
        };
      } else if (meta.target === 'claude') {
        const claudeHome = path.join(this.store.dirPath, 'claude-gateway-home');
        fs.mkdirSync(claudeHome, { recursive: true });
        dedicatedEntry = {
          instanceId: meta.dedicatedInstanceId,
          driverId: 'claude',
          displayName: meta.dedicatedDisplayName,
          description: `指向本机 HarnessMate 网关 (${stats.anthropicBaseUrl})`,
          homeDir: claudeHome,
          apiBaseUrl: stats.anthropicBaseUrl,
          authToken: token,
          ...(chosenModel
            ? {
                envWhitelist: {
                  ANTHROPIC_MODEL: chosenModel,
                  ANTHROPIC_DEFAULT_SONNET_MODEL: chosenModel,
                  ANTHROPIC_DEFAULT_OPUS_MODEL: chosenModel,
                  ANTHROPIC_DEFAULT_HAIKU_MODEL: chosenModel,
                },
              }
            : {}),
          enabled: true,
        };
      } else {
        dedicatedEntry = {
          instanceId: meta.dedicatedInstanceId,
          driverId: 'deepseekharness',
          displayName: meta.dedicatedDisplayName,
          description: `指向本机 HarnessMate 网关 (${stats.openaiBaseUrl})`,
          apiBaseUrl: stats.openaiBaseUrl,
          authToken: token,
          enabled: true,
        };
      }

      nextCfg.instances = [...filtered, dedicatedEntry];
      owned[meta.primaryInstanceId] = nextCfg;
      const stash: WiredHarnessStash = {
        target: meta.target,
        harnessId: meta.dedicatedInstanceId,
        mode: 'dedicated',
        wiredAt: Date.now(),
        model: chosenModel || undefined,
        gatewayUrl: meta.target === 'claude' ? stats.anthropicBaseUrl : stats.openaiBaseUrl,
      };
      this.store.setWiredHarness(meta.target, stash);
      await this.reloadPluginInstance(meta.pluginId, meta.primaryInstanceId);
      await this.kernel.registry.probeInstance(meta.dedicatedInstanceId, true).catch(() => null);
    }

    return this.listTargets().find((t) => t.target === meta.target)!;
  }

  async unwire(target: WiringTargetId): Promise<HarnessWiringTargetStatus> {
    const meta = TARGET_METAS.find((m) => m.target === target);
    if (!meta) throw new Error(`不支持的 Harness 目标：${target}`);

    const stash = this.store.getWiredHarness(target);
    const owned = (this.kernel.config.pluginConfig ??= {});
    const cur = owned[meta.primaryInstanceId];

    // Remove dedicated instance if present
    if (cur && Array.isArray(cur.instances)) {
      cur.instances = (cur.instances as HarnessInstanceConfig[]).filter(
        (i) => i.instanceId !== meta.dedicatedInstanceId,
      );
    }

    if (stash?.mode === 'primary') {
      if (stash.hadPreviousPluginConfig && stash.previousPluginConfig) {
        owned[meta.primaryInstanceId] = cloneRecord(stash.previousPluginConfig) ?? {};
      } else {
        const next: Record<string, unknown> = { ...(cur ?? {}) };
        delete next.apiBaseUrl;
        delete next.authToken;
        if (meta.target === 'hm') delete next.model;
        owned[meta.primaryInstanceId] = next;
      }
    }

    this.store.setWiredHarness(target, null);
    await this.reloadPluginInstance(meta.pluginId, meta.primaryInstanceId);
    return this.listTargets().find((t) => t.target === meta.target)!;
  }
}

import { useCallback, useEffect, useState } from 'react';
import type { DeskApp } from './desk-types';
import { compact, money } from './usage-metrics';

interface PresetRegionDto {
  id: string;
  name: string;
  chat?: string;
  responses?: string;
  anthropic?: string;
  gemini?: string;
  models?: string[];
}

interface ProviderPresetDto {
  id: string;
  name: string;
  kind: 'vendor' | 'relay' | 'local';
  note?: string;
  chat?: string;
  responses?: string;
  anthropic?: string;
  gemini?: string;
  models?: string[];
  noKey?: boolean;
  website?: string;
  keysUrl?: string;
  regionLabel?: string;
  regions?: PresetRegionDto[];
}

interface SanitizedKeyDto {
  id: string;
  label?: string;
  keyPreview: string;
  hasKey: boolean;
  enabled: boolean;
}

interface SanitizedProviderDto {
  id: string;
  name: string;
  preset?: string;
  enabled: boolean;
  keys: SanitizedKeyDto[];
  chat?: string;
  responses?: string;
  anthropic?: string;
  gemini?: string;
  models: string[];
  discoveredModels?: string[];
  effectiveModels: string[];
  customHeaders?: Record<string, string>;
  authHeader?: 'auto' | 'bearer' | 'x-api-key';
  fallback?: string[];
  priceRate?: number;
}

interface RoutingGroupDto {
  id: string;
  name: string;
  enabled: boolean;
  strategy: 'order' | 'rotate' | 'cheapest';
  stickySession: boolean;
  targets: string[];
}

interface GatewayModelDto {
  id: string;
  owned_by: string;
  provider_id: string;
  model_id: string;
  is_group: boolean;
  protocols: string[];
}

interface HarnessWiringDto {
  target: 'hm' | 'claude' | 'deepseekharness' | 'codex';
  label: string;
  description: string;
  available: boolean;
  wired: boolean;
  mode?: 'primary' | 'dedicated';
  instanceId?: string;
  wiredModel?: string;
  wiredUrl?: string;
  supportsPrimary: boolean;
  supportsDedicated: boolean;
  endpointLabel: string;
  configSnippet: string;
}

interface GatewayCallDto {
  id: string;
  startedAt: number;
  durationMs: number;
  firstOutputMs: number | null;
  agent: string;
  requestedModel: string;
  providerId: string;
  providerName: string;
  model: string;
  inboundProtocol: string;
  upstreamProtocol: string;
  status: string;
  statusCode: number;
  failoverAttempts: number;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  costUsd?: number;
  error?: string;
}

interface GatewayOverviewDto {
  status: {
    running: boolean;
    host: string;
    port: number;
    baseUrl: string;
    openaiBaseUrl: string;
    anthropicBaseUrl: string;
    geminiBaseUrl: string;
    lastError: string | null;
    totalRequests: number;
    failedRequests: number;
    activeRequests: number;
    enabledProviders: number;
    exposedModels: number;
    enabledGroups: number;
    cooldowns: Array<{ providerId: string; keyId: string; untilMs: number; reason: string }>;
  };
  config: {
    enabled: boolean;
    host: string;
    port: number;
    requireKey: boolean;
    apiKey: string;
    requestTimeoutMs: number;
  };
  presets: ProviderPresetDto[];
  providers: SanitizedProviderDto[];
  groups: RoutingGroupDto[];
  models: GatewayModelDto[];
  harnesses: HarnessWiringDto[];
  recentCalls: GatewayCallDto[];
}

interface ProviderFormState {
  isEdit: boolean;
  id: string;
  name: string;
  preset: string;
  enabled: boolean;
  apiKey: string;
  extraKeysText: string;
  chat: string;
  responses: string;
  anthropic: string;
  gemini: string;
  modelsText: string;
  authHeader: 'auto' | 'bearer' | 'x-api-key';
  priceRate: string;
  fallbackText: string;
  headersText: string;
}

interface GroupFormState {
  isEdit: boolean;
  id: string;
  name: string;
  enabled: boolean;
  strategy: 'order' | 'rotate' | 'cheapest';
  stickySession: boolean;
  targets: string[];
}

const EMPTY_PROVIDER_FORM: ProviderFormState = {
  isEdit: false,
  id: '',
  name: '',
  preset: 'custom-openai',
  enabled: true,
  apiKey: '',
  extraKeysText: '',
  chat: '',
  responses: '',
  anthropic: '',
  gemini: '',
  modelsText: '',
  authHeader: 'auto',
  priceRate: '1',
  fallbackText: '',
  headersText: '',
};

const EMPTY_GROUP_FORM: GroupFormState = {
  isEdit: false,
  id: '',
  name: '',
  enabled: true,
  strategy: 'order',
  stickySession: true,
  targets: [],
};

const STRATEGY_LABELS: Record<string, string> = {
  order: '顺序容灾（按顺序优先，429/5xx 自动切换下一个）',
  rotate: '轮询均衡（按会话粘性轮流分摊配额）',
  cheapest: '低价优先（按官方单价与倍率优先选最便宜）',
};

function copyText(app: DeskApp, text: string, label: string) {
  if (navigator.clipboard?.writeText) {
    void navigator.clipboard.writeText(text).then(
      () => app.notify(`已复制 ${label}`, 'ok'),
      () => app.notify('复制失败，请手动选中复制', 'error'),
    );
  } else {
    app.notify('当前环境不支持自动剪贴板，请手动复制', 'info');
  }
}

export function GatewayHub({ app }: { app: DeskApp }) {
  const [instanceId, setInstanceId] = useState<string>('');
  const [data, setData] = useState<GatewayOverviewDto | null>(null);
  const [loading, setLoading] = useState(true);
  const [busyAction, setBusyAction] = useState('');
  const [error, setError] = useState('');
  const [section, setSection] = useState<'providers' | 'groups' | 'harnesses' | 'logs'>('providers');

  // Server settings inline controls
  const [portInput, setPortInput] = useState('4795');
  const [requireKeyInput, setRequireKeyInput] = useState(false);

  // Provider editor state
  const [showProviderForm, setShowProviderForm] = useState(false);
  const [pForm, setPForm] = useState<ProviderFormState>(EMPTY_PROVIDER_FORM);
  const [testResults, setTestResults] = useState<Record<string, { ok: boolean; latencyMs: number; message: string }>>({});

  // Group editor state
  const [showGroupForm, setShowGroupForm] = useState(false);
  const [gForm, setGForm] = useState<GroupFormState>(EMPTY_GROUP_FORM);
  const [targetPicker, setTargetPicker] = useState('');

  // Harness default model picker
  const [wireModel, setWireModel] = useState('');

  const resolveBase = useCallback(async (): Promise<string> => {
    if (instanceId) return `/api/v1/plugin-instances/${encodeURIComponent(instanceId)}/routes/gateway`;
    const sel = await app.api.get<{ status: string; instanceId: string }>(
      '/api/v1/plugins/services/resolve?contract=harness.usage.v1',
    );
    if (sel.status !== 'ready' || !sel.instanceId) {
      throw new Error('用量与网关插件未就绪');
    }
    setInstanceId(sel.instanceId);
    return `/api/v1/plugin-instances/${encodeURIComponent(sel.instanceId)}/routes/gateway`;
  }, [app.api, instanceId]);

  const loadOverview = useCallback(async () => {
    setLoading(true);
    try {
      const base = await resolveBase();
      const res = await app.api.get<GatewayOverviewDto>(`${base}/overview`);
      setData(res);
      setPortInput(String(res.config.port));
      setRequireKeyInput(Boolean(res.config.requireKey));
      if (!wireModel && res.models.length > 0) {
        setWireModel(res.models[0]!.id);
      }
      setError('');
    } catch (err) {
      setError(err instanceof Error ? err.message : '加载网关状态失败');
    } finally {
      setLoading(false);
    }
  }, [app.api, resolveBase, wireModel]);

  useEffect(() => {
    void loadOverview();
  }, [loadOverview]);

  async function callGateway<T>(
    path: string,
    method: 'POST' | 'PUT' | 'DELETE',
    body?: unknown,
    actionKey = path,
  ): Promise<T | null> {
    setBusyAction(actionKey);
    try {
      const base = await resolveBase();
      const res = await app.api.request<T>(`${base}${path}`, { method, body });
      await loadOverview();
      return res;
    } catch (err) {
      app.notify(err instanceof Error ? err.message : '操作失败', 'error');
      return null;
    } finally {
      setBusyAction('');
    }
  }

  function openNewProvider(preset?: ProviderPresetDto) {
    if (!preset) {
      setPForm({ ...EMPTY_PROVIDER_FORM });
    } else {
      setPForm({
        ...EMPTY_PROVIDER_FORM,
        id: preset.id.startsWith('custom-') ? '' : preset.id,
        name: preset.name,
        preset: preset.id,
        chat: preset.chat ?? '',
        responses: preset.responses ?? '',
        anthropic: preset.anthropic ?? '',
        gemini: preset.gemini ?? '',
        modelsText: (preset.models ?? []).join(', '),
      });
    }
    setShowProviderForm(true);
  }

  function openEditProvider(p: SanitizedProviderDto) {
    const headersText = p.customHeaders
      ? Object.entries(p.customHeaders)
          .map(([k, v]) => `${k}: ${v}`)
          .join('\n')
      : '';
    setPForm({
      isEdit: true,
      id: p.id,
      name: p.name,
      preset: p.preset ?? 'custom-openai',
      enabled: p.enabled,
      apiKey: '',
      extraKeysText: '',
      chat: p.chat ?? '',
      responses: p.responses ?? '',
      anthropic: p.anthropic ?? '',
      gemini: p.gemini ?? '',
      modelsText: p.models.join(', '),
      authHeader: p.authHeader ?? 'auto',
      priceRate: p.priceRate != null ? String(p.priceRate) : '1',
      fallbackText: (p.fallback ?? []).join(', '),
      headersText,
    });
    setShowProviderForm(true);
  }

  function applyPresetRegion(region: PresetRegionDto) {
    setPForm((prev) => ({
      ...prev,
      chat: region.chat ?? '',
      responses: region.responses ?? '',
      anthropic: region.anthropic ?? '',
      gemini: region.gemini ?? '',
      ...(region.models ? { modelsText: region.models.join(', ') } : {}),
    }));
  }

  async function submitProvider() {
    if (!pForm.name.trim()) {
      app.notify('请填写供应商名称', 'error');
      return;
    }
    if (!pForm.chat.trim() && !pForm.responses.trim() && !pForm.anthropic.trim() && !pForm.gemini.trim()) {
      app.notify('请至少填写一个协议的 Base URL', 'error');
      return;
    }
    const customHeaders: Record<string, string> = {};
    for (const line of pForm.headersText.split('\n')) {
      const idx = line.indexOf(':');
      if (idx > 0) {
        const k = line.slice(0, idx).trim();
        const v = line.slice(idx + 1).trim();
        if (k && v) customHeaders[k] = v;
      }
    }
    const models = pForm.modelsText
      .split(/[\n,]/)
      .map((s) => s.trim())
      .filter(Boolean);
    const fallback = pForm.fallbackText
      .split(/[\n,]/)
      .map((s) => s.trim())
      .filter(Boolean);

    const extraKeys = pForm.extraKeysText
      .split('\n')
      .map((s) => s.trim())
      .filter(Boolean);

    const payload: Record<string, unknown> = {
      ...(pForm.id.trim() ? { id: pForm.id.trim() } : {}),
      name: pForm.name.trim(),
      preset: pForm.preset || undefined,
      enabled: pForm.enabled,
      chat: pForm.chat.trim(),
      responses: pForm.responses.trim(),
      anthropic: pForm.anthropic.trim(),
      gemini: pForm.gemini.trim(),
      models,
      authHeader: pForm.authHeader,
      fallback,
      customHeaders,
      priceRate: Number(pForm.priceRate) > 0 ? Number(pForm.priceRate) : 1,
    };

    if (extraKeys.length > 0) {
      const existing = pForm.isEdit ? data?.providers.find((x) => x.id === pForm.id) : undefined;
      const keysList: Array<{ id?: string; label?: string; key?: string; enabled: boolean }> = [];
      if (pForm.apiKey.trim()) {
        keysList.push({ id: 'primary', label: '主密钥', key: pForm.apiKey.trim(), enabled: true });
      } else if (existing?.keys[0]) {
        keysList.push({ id: existing.keys[0].id, label: existing.keys[0].label, enabled: existing.keys[0].enabled });
      }
      extraKeys.forEach((k, i) => {
        keysList.push({ id: `key-${Date.now()}-${i + 1}`, label: `备用密钥 ${i + 1}`, key: k, enabled: true });
      });
      payload.keys = keysList;
    } else if (pForm.apiKey.trim()) {
      payload.apiKey = pForm.apiKey.trim();
    }

    const res = await callGateway('/providers', 'POST', payload, 'save-provider');
    if (res) {
      app.notify(`供应商「${pForm.name.trim()}」已保存`, 'ok');
      setShowProviderForm(false);
    }
  }

  async function handleTestProvider(p: SanitizedProviderDto) {
    setBusyAction(`test:${p.id}`);
    try {
      const base = await resolveBase();
      const res = await app.api.request<{
        result: { ok: boolean; latencyMs: number; discoveredCount?: number; error?: string };
      }>(`${base}/providers/${encodeURIComponent(p.id)}/test`, { method: 'POST' });
      const r = res.result;
      setTestResults((prev) => ({
        ...prev,
        [p.id]: {
          ok: r.ok,
          latencyMs: r.latencyMs,
          message: r.ok
            ? `连通正常 · ${r.latencyMs}ms · 发现 ${r.discoveredCount ?? 0} 个模型`
            : `连通失败 · ${r.latencyMs}ms · ${r.error ?? '未知错误'}`,
        },
      }));
      await loadOverview();
    } catch (err) {
      app.notify(err instanceof Error ? err.message : '测试失败', 'error');
    } finally {
      setBusyAction('');
    }
  }

  async function handleFetchModels(p: SanitizedProviderDto) {
    setBusyAction(`models:${p.id}`);
    try {
      const base = await resolveBase();
      const res = await app.api.request<{ models: string[]; endpoint: string }>(
        `${base}/providers/${encodeURIComponent(p.id)}/models`,
        { method: 'POST' },
      );
      app.notify(`已从 ${p.name} 拉取 ${res.models.length} 个模型`, 'ok');
      await loadOverview();
    } catch (err) {
      app.notify(err instanceof Error ? err.message : '拉取模型失败', 'error');
    } finally {
      setBusyAction('');
    }
  }

  async function handleImportMagpie() {
    const res = await callGateway<{
      result: { importedProviders: number; updatedProviders: number; importedGroups: number };
    }>('/import-magpie', 'POST', {}, 'import-magpie');
    if (res?.result) {
      const { importedProviders, updatedProviders, importedGroups } = res.result;
      app.notify(
        `已从本机 Magpie 导入：新增 ${importedProviders} 个供应商、更新 ${updatedProviders} 个、路由分组 ${importedGroups} 个`,
        'ok',
      );
    }
  }

  async function submitGroup() {
    if (!gForm.name.trim()) {
      app.notify('请填写分组名称', 'error');
      return;
    }
    if (gForm.targets.length === 0) {
      app.notify('请至少添加一个目标模型（provider/model）', 'error');
      return;
    }
    const res = await callGateway(
      '/groups',
      'POST',
      {
        ...(gForm.id.trim() ? { id: gForm.id.trim() } : {}),
        name: gForm.name.trim(),
        enabled: gForm.enabled,
        strategy: gForm.strategy,
        stickySession: gForm.stickySession,
        targets: gForm.targets,
      },
      'save-group',
    );
    if (res) {
      app.notify(`路由分组「${gForm.name.trim()}」已保存`, 'ok');
      setShowGroupForm(false);
    }
  }

  async function handleWire(target: HarnessWiringDto['target'], mode: 'primary' | 'dedicated') {
    const res = await callGateway(
      '/harnesses/wire',
      'POST',
      { target, mode, model: wireModel || undefined },
      `wire:${target}:${mode}`,
    );
    if (res) {
      await app.refresh();
      app.notify(`已将 ${target} 接入本机网关`, 'ok');
    }
  }

  async function handleUnwire(target: HarnessWiringDto['target']) {
    const res = await callGateway('/harnesses/unwire', 'POST', { target }, `unwire:${target}`);
    if (res) {
      await app.refresh();
      app.notify(`已断开 ${target} 并恢复原配置`, 'ok');
    }
  }

  if (loading && !data) {
    return <section className="uc-box">正在加载本机网关与供应商配置…</section>;
  }

  if (error && !data) {
    return (
      <section className="uc-box">
        <p role="alert">{error}</p>
        <div className="uc-row">
          <button onClick={() => void loadOverview()}>重试</button>
        </div>
      </section>
    );
  }

  if (!data) return null;
  const { status, config, presets, providers, groups, models, harnesses, recentCalls } = data;
  const activePreset = presets.find((x) => x.id === pForm.preset);
  const nonGroupModels = models.filter((m) => !m.is_group);

  return (
    <div className="gw-wrap">
      {/* 1. Gateway Status & Endpoint Banner */}
      <section className="uc-box">
        <div className="uc-row">
          <span className={`gw-badge ${status.running ? 'gw-badge-on' : 'gw-badge-off'}`}>
            {status.running ? '● 网关运行中' : '○ 网关已停止'}
          </span>
          <strong>HarnessMate 本机聚合中转站</strong>
          <small style={{ display: 'inline' }}>
            兼容 OpenAI Chat / Responses · Anthropic Messages · Gemini 跨协议自动转换
          </small>
          <span className="uc-push" />
          <button
            disabled={Boolean(busyAction)}
            onClick={() => void callGateway(status.running ? '/stop' : '/start', 'POST', undefined, 'toggle-gw')}
          >
            {status.running ? '停止网关' : '启动网关'}
          </button>
          <button disabled={loading} onClick={() => void loadOverview()}>
            刷新
          </button>
        </div>

        {status.lastError && <p role="alert">网关错误：{status.lastError}</p>}

        <div className="uc-kpis">
          <div>
            供应商
            <strong>{status.enabledProviders} / {providers.length}</strong>
            <small>已启用 / 总配置</small>
          </div>
          <div>
            聚合模型
            <strong>{status.exposedModels}</strong>
            <small>{status.enabledGroups} 个路由分组</small>
          </div>
          <div>
            中转请求
            <strong>{compact(status.totalRequests)}</strong>
            <small>
              {status.activeRequests > 0 ? `${status.activeRequests} 进行中 · ` : ''}
              {status.failedRequests > 0 ? `${status.failedRequests} 失败` : '全部正常'}
            </small>
          </div>
          <div>
            监听地址
            <strong style={{ fontSize: 16 }}>{status.host}:{status.port}</strong>
            <small>{config.requireKey ? '已开启密钥校验' : '本机回环免密模式'}</small>
          </div>
        </div>

        <div className="gw-endpoints">
          <div className="uc-row">
            <small>OpenAI / Responses：</small>
            <code>{status.openaiBaseUrl}</code>
            <button onClick={() => copyText(app, status.openaiBaseUrl, 'OpenAI 端点')}>复制</button>
            <small style={{ marginLeft: 8 }}>Anthropic：</small>
            <code>{status.anthropicBaseUrl}</code>
            <button onClick={() => copyText(app, status.anthropicBaseUrl, 'Anthropic 端点')}>复制</button>
            <small style={{ marginLeft: 8 }}>密钥：</small>
            <code>{config.apiKey.slice(0, 12)}••••</code>
            <button onClick={() => copyText(app, config.apiKey, '网关密钥')}>复制</button>
            <button
              disabled={Boolean(busyAction)}
              onClick={() => void callGateway('/rotate-key', 'POST', undefined, 'rotate-key')}
            >
              重置密钥
            </button>
          </div>

          <div className="uc-row">
            <label className="gw-inline-field">
              端口
              <input
                type="number"
                min={1024}
                max={65535}
                style={{ width: 88 }}
                value={portInput}
                onChange={(e) => setPortInput(e.target.value)}
              />
            </label>
            <label className="gw-inline-field">
              <input
                type="checkbox"
                checked={requireKeyInput}
                onChange={(e) => setRequireKeyInput(e.target.checked)}
              />
              本机调用强制校验密钥
            </label>
            <button
              disabled={Boolean(busyAction)}
              onClick={() =>
                void callGateway(
                  '/config',
                  'PUT',
                  { port: Number(portInput) || 4795, requireKey: requireKeyInput },
                  'save-gw-config',
                ).then((ok) => ok && app.notify('网关监听配置已更新', 'ok'))
              }
            >
              保存监听配置
            </button>
          </div>
        </div>
      </section>

      {/* 2. Sub-navigation */}
      <div className="uc-row">
        <button aria-pressed={section === 'providers'} onClick={() => setSection('providers')}>
          供应商管理 ({providers.length})
        </button>
        <button aria-pressed={section === 'groups'} onClick={() => setSection('groups')}>
          路由与容灾分组 ({groups.length})
        </button>
        <button aria-pressed={section === 'harnesses'} onClick={() => setSection('harnesses')}>
          一键接入 Harness ({harnesses.filter((h) => h.wired).length}/{harnesses.length})
        </button>
        <button aria-pressed={section === 'logs'} onClick={() => setSection('logs')}>
          中转调用记录 ({recentCalls.length})
        </button>
      </div>

      {/* 3A. Providers Management */}
      {section === 'providers' && (
        <>
          <section className="uc-box">
            <div className="uc-row">
              <strong>快速添加供应商预设</strong>
              <span className="uc-push" />
              <button
                disabled={Boolean(busyAction)}
                onClick={() => void handleImportMagpie()}
                title="只读读取 ~/.config/magpie/providers.json 并导入供应商与分组"
              >
                {busyAction === 'import-magpie' ? '导入中…' : '从本机 Magpie 一键导入'}
              </button>
              <button className="uc-primary" onClick={() => openNewProvider()}>
                + 自定义供应商
              </button>
            </div>
            <div className="gw-presets">
              {presets.map((preset) => (
                <button
                  key={preset.id}
                  className="gw-preset-chip"
                  onClick={() => openNewProvider(preset)}
                  title={preset.note || preset.chat || preset.anthropic}
                >
                  <span>{preset.name}</span>
                  <small>{preset.kind === 'vendor' ? '官方' : preset.kind === 'relay' ? '中转' : '本地'}</small>
                </button>
              ))}
            </div>
          </section>

          {showProviderForm && (
            <section className="uc-box gw-editor">
              <div className="uc-row">
                <strong>{pForm.isEdit ? `编辑供应商 · ${pForm.id}` : '新增供应商'}</strong>
                <span className="uc-push" />
                <button onClick={() => setShowProviderForm(false)}>取消</button>
              </div>

              {activePreset?.regions && activePreset.regions.length > 0 && (
                <div className="uc-row">
                  <small>{activePreset.regionLabel || '套餐/区域'}：</small>
                  {activePreset.regions.map((r) => (
                    <button key={r.id} onClick={() => applyPresetRegion(r)}>
                      {r.name}
                    </button>
                  ))}
                </div>
              )}

              <div className="gw-form-grid">
                <label>
                  供应商名称 *
                  <input
                    value={pForm.name}
                    onChange={(e) => setPForm({ ...pForm, name: e.target.value })}
                    placeholder="例如 DeepSeek / 我的中转站"
                  />
                </label>
                <label>
                  标识 ID（模型前缀 provider/model）
                  <input
                    value={pForm.id}
                    disabled={pForm.isEdit}
                    onChange={(e) => setPForm({ ...pForm, id: e.target.value })}
                    placeholder="留空自动生成，如 deepseek"
                  />
                </label>
                <label>
                  API Key（{pForm.isEdit ? '留空保留已保存密钥' : '本地服务可留空'}）
                  <input
                    type="password"
                    value={pForm.apiKey}
                    onChange={(e) => setPForm({ ...pForm, apiKey: e.target.value })}
                    placeholder={pForm.isEdit ? '••••••••（重新输入将覆盖主密钥）' : 'sk-...'}
                  />
                </label>
                <label>
                  价格倍率（如中转 0.5 折填 0.5）
                  <input
                    type="number"
                    step="0.05"
                    min="0.01"
                    value={pForm.priceRate}
                    onChange={(e) => setPForm({ ...pForm, priceRate: e.target.value })}
                  />
                </label>
                <label>
                  OpenAI Chat Base URL
                  <input
                    value={pForm.chat}
                    onChange={(e) => setPForm({ ...pForm, chat: e.target.value })}
                    placeholder="https://api.example.com/v1"
                  />
                </label>
                <label>
                  OpenAI Responses Base URL
                  <input
                    value={pForm.responses}
                    onChange={(e) => setPForm({ ...pForm, responses: e.target.value })}
                    placeholder="https://api.example.com/v1"
                  />
                </label>
                <label>
                  Anthropic Base URL
                  <input
                    value={pForm.anthropic}
                    onChange={(e) => setPForm({ ...pForm, anthropic: e.target.value })}
                    placeholder="https://api.example.com"
                  />
                </label>
                <label>
                  Google Gemini Base URL
                  <input
                    value={pForm.gemini}
                    onChange={(e) => setPForm({ ...pForm, gemini: e.target.value })}
                    placeholder="https://generativelanguage.googleapis.com/v1beta"
                  />
                </label>
              </div>

              <div className="gw-form-grid">
                <label>
                  暴露的模型列表（逗号或换行分隔；留空则暴露全部拉取到的模型）
                  <textarea
                    rows={3}
                    value={pForm.modelsText}
                    onChange={(e) => setPForm({ ...pForm, modelsText: e.target.value })}
                    placeholder="deepseek-chat, deepseek-reasoner"
                  />
                </label>
                <label>
                  故障降级备选（逗号分隔 provider/model）
                  <textarea
                    rows={3}
                    value={pForm.fallbackText}
                    onChange={(e) => setPForm({ ...pForm, fallbackText: e.target.value })}
                    placeholder="openrouter/deepseek/deepseek-chat"
                  />
                </label>
                <label>
                  备用 API Key 池（可选，每行一个，429 时自动轮换）
                  <textarea
                    rows={2}
                    value={pForm.extraKeysText}
                    onChange={(e) => setPForm({ ...pForm, extraKeysText: e.target.value })}
                    placeholder="每行填入一个额外 API Key"
                  />
                </label>
                <label>
                  自定义请求头（每行 Key: Value）
                  <textarea
                    rows={2}
                    value={pForm.headersText}
                    onChange={(e) => setPForm({ ...pForm, headersText: e.target.value })}
                    placeholder="HTTP-Referer: https://harnessmate.local"
                  />
                </label>
              </div>

              <div className="uc-row">
                <label className="gw-inline-field">
                  Anthropic 鉴权头
                  <select
                    value={pForm.authHeader}
                    onChange={(e) => setPForm({ ...pForm, authHeader: e.target.value as ProviderFormState['authHeader'] })}
                  >
                    <option value="auto">自动兼容（冲突自动重试）</option>
                    <option value="x-api-key">仅 x-api-key</option>
                    <option value="bearer">仅 Authorization Bearer</option>
                  </select>
                </label>
                <label className="gw-inline-field">
                  <input
                    type="checkbox"
                    checked={pForm.enabled}
                    onChange={(e) => setPForm({ ...pForm, enabled: e.target.checked })}
                  />
                  启用该供应商
                </label>
                <span className="uc-push" />
                <button className="uc-primary" disabled={Boolean(busyAction)} onClick={() => void submitProvider()}>
                  {busyAction === 'save-provider' ? '保存中…' : '保存供应商'}
                </button>
              </div>
            </section>
          )}

          {providers.length === 0 ? (
            <section className="uc-box">
              尚未添加任何供应商。点击上方预设快速添加，或点击「从本机 Magpie 一键导入」直接复用已有供应商配置。
            </section>
          ) : (
            <div className="uc-cards">
              {providers.map((p) => {
                const protocols = [
                  p.chat ? 'Chat' : '',
                  p.responses ? 'Responses' : '',
                  p.anthropic ? 'Anthropic' : '',
                  p.gemini ? 'Gemini' : '',
                ].filter(Boolean);
                const test = testResults[p.id];
                return (
                  <section key={p.id} className="uc-box">
                    <div className="uc-row">
                      <strong>{p.name}</strong>
                      <em>{p.id}</em>
                      {!p.enabled && <span className="uc-warn">已停用</span>}
                      {p.priceRate != null && p.priceRate !== 1 && <em>{p.priceRate}×</em>}
                      <span className="uc-push" />
                      <button
                        disabled={Boolean(busyAction)}
                        onClick={() =>
                          void callGateway('/providers', 'POST', { id: p.id, name: p.name, enabled: !p.enabled }, `toggle:${p.id}`)
                        }
                      >
                        {p.enabled ? '停用' : '启用'}
                      </button>
                    </div>

                    <small>
                      协议：{protocols.join(' · ') || '未配置'} · 密钥：{p.keys.length} 个
                      {p.keys[0]?.keyPreview ? ` (${p.keys[0].keyPreview})` : ' (免密)'}
                    </small>
                    <small>
                      端点：{p.chat || p.anthropic || p.responses || p.gemini || '—'}
                    </small>
                    <small>
                      可用模型 ({p.effectiveModels.length})：
                      {p.effectiveModels.slice(0, 6).join(', ') || '点击「拉取模型」自动发现'}
                      {p.effectiveModels.length > 6 ? ` 等 ${p.effectiveModels.length} 个` : ''}
                    </small>

                    {test && (
                      <small className={test.ok ? 'uc-money' : 'uc-warn'}>{test.message}</small>
                    )}

                    <div className="uc-row">
                      <button disabled={Boolean(busyAction)} onClick={() => void handleFetchModels(p)}>
                        {busyAction === `models:${p.id}` ? '拉取中…' : '拉取模型'}
                      </button>
                      <button disabled={Boolean(busyAction)} onClick={() => void handleTestProvider(p)}>
                        {busyAction === `test:${p.id}` ? '测试中…' : '测试连通'}
                      </button>
                      <button onClick={() => openEditProvider(p)}>编辑</button>
                      <button
                        className="uc-warn"
                        disabled={Boolean(busyAction)}
                        onClick={() =>
                          void app
                            .confirm(`删除供应商「${p.name}」`, '删除后通过该供应商的路由将不可用，确认删除？')
                            .then((ok) => ok && callGateway(`/providers/${encodeURIComponent(p.id)}`, 'DELETE', undefined, `del:${p.id}`))
                        }
                      >
                        删除
                      </button>
                    </div>
                  </section>
                );
              })}
            </div>
          )}
        </>
      )}

      {/* 3B. Routing Groups */}
      {section === 'groups' && (
        <>
          <section className="uc-box">
            <div className="uc-row">
              <strong>虚拟模型与容灾路由分组</strong>
              <small style={{ display: 'inline' }}>
                对外暴露为 <code>group/&lt;id&gt;</code>，某个供应商触发 429 限流或 5xx 故障时自动切换下一个目标。
              </small>
              <span className="uc-push" />
              <button
                className="uc-primary"
                onClick={() => {
                  setGForm({ ...EMPTY_GROUP_FORM });
                  setShowGroupForm(true);
                }}
              >
                + 新建路由分组
              </button>
            </div>

            {status.cooldowns.length > 0 && (
              <div className="gw-cooldown-bar">
                <small className="uc-warn">
                  当前冷却中的上游：
                  {status.cooldowns
                    .map((c) => `${c.providerId}/${c.keyId} (${c.reason}, 剩余 ${Math.max(1, Math.ceil((c.untilMs - Date.now()) / 1000))}s)`)
                    .join(' · ')}
                </small>
              </div>
            )}
          </section>

          {showGroupForm && (
            <section className="uc-box gw-editor">
              <div className="uc-row">
                <strong>{gForm.isEdit ? `编辑分组 · group/${gForm.id}` : '新建路由分组'}</strong>
                <span className="uc-push" />
                <button onClick={() => setShowGroupForm(false)}>取消</button>
              </div>
              <div className="gw-form-grid">
                <label>
                  分组名称 *
                  <input
                    value={gForm.name}
                    onChange={(e) => setGForm({ ...gForm, name: e.target.value })}
                    placeholder="例如 日常编码 / 便宜快速"
                  />
                </label>
                <label>
                  分组 ID（暴露为 group/ID）
                  <input
                    value={gForm.id}
                    disabled={gForm.isEdit}
                    onChange={(e) => setGForm({ ...gForm, id: e.target.value })}
                    placeholder="如 coding"
                  />
                </label>
                <label>
                  路由策略
                  <select
                    value={gForm.strategy}
                    onChange={(e) => setGForm({ ...gForm, strategy: e.target.value as GroupFormState['strategy'] })}
                  >
                    <option value="order">顺序容灾 (order)</option>
                    <option value="rotate">轮询均衡 (rotate)</option>
                    <option value="cheapest">低价优先 (cheapest)</option>
                  </select>
                </label>
                <label className="gw-inline-field" style={{ alignSelf: 'end' }}>
                  <input
                    type="checkbox"
                    checked={gForm.stickySession}
                    onChange={(e) => setGForm({ ...gForm, stickySession: e.target.checked })}
                  />
                  会话粘性（保持 Prompt Cache 命中）
                </label>
              </div>

              <div className="uc-row">
                <select
                  value={targetPicker}
                  onChange={(e) => setTargetPicker(e.target.value)}
                  style={{ minWidth: 260 }}
                >
                  <option value="">选择已聚合的 provider/model…</option>
                  {nonGroupModels.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.id}
                    </option>
                  ))}
                </select>
                <button
                  disabled={!targetPicker}
                  onClick={() => {
                    if (targetPicker && !gForm.targets.includes(targetPicker)) {
                      setGForm({ ...gForm, targets: [...gForm.targets, targetPicker] });
                    }
                  }}
                >
                  加入目标列表
                </button>
              </div>

              <div className="gw-target-list">
                {gForm.targets.map((t, idx) => (
                  <div key={t} className="uc-row">
                    <em>#{idx + 1}</em>
                    <code>{t}</code>
                    <span className="uc-push" />
                    <button
                      disabled={idx === 0}
                      onClick={() => {
                        const arr = [...gForm.targets];
                        [arr[idx - 1], arr[idx]] = [arr[idx]!, arr[idx - 1]!];
                        setGForm({ ...gForm, targets: arr });
                      }}
                    >
                      上移
                    </button>
                    <button
                      disabled={idx === gForm.targets.length - 1}
                      onClick={() => {
                        const arr = [...gForm.targets];
                        [arr[idx], arr[idx + 1]] = [arr[idx + 1]!, arr[idx]!];
                        setGForm({ ...gForm, targets: arr });
                      }}
                    >
                      下移
                    </button>
                    <button
                      className="uc-warn"
                      onClick={() => setGForm({ ...gForm, targets: gForm.targets.filter((x) => x !== t) })}
                    >
                      移除
                    </button>
                  </div>
                ))}
                {gForm.targets.length === 0 && <small>尚未添加任何路由目标。</small>}
              </div>

              <div className="uc-row">
                <span className="uc-push" />
                <button className="uc-primary" disabled={Boolean(busyAction)} onClick={() => void submitGroup()}>
                  保存分组
                </button>
              </div>
            </section>
          )}

          {groups.length === 0 ? (
            <section className="uc-box">
              尚未创建路由分组。可将多个供应商的同类模型加入同一个分组（如 <code>group/coding</code>），实现自动容灾与限流切换。
            </section>
          ) : (
            <div className="uc-cards">
              {groups.map((g) => (
                <section key={g.id} className="uc-box">
                  <div className="uc-row">
                    <strong>{g.name}</strong>
                    <code>group/{g.id}</code>
                    {!g.enabled && <span className="uc-warn">已停用</span>}
                  </div>
                  <small>{STRATEGY_LABELS[g.strategy] ?? g.strategy}</small>
                  <small>
                    候选链路 ({g.targets.length})：{g.targets.join(' → ')}
                  </small>
                  <div className="uc-row">
                    <button onClick={() => copyText(app, `group/${g.id}`, '分组模型 ID')}>复制模型 ID</button>
                    <button
                      onClick={() => {
                        setGForm({
                          isEdit: true,
                          id: g.id,
                          name: g.name,
                          enabled: g.enabled,
                          strategy: g.strategy,
                          stickySession: g.stickySession,
                          targets: [...g.targets],
                        });
                        setShowGroupForm(true);
                      }}
                    >
                      编辑
                    </button>
                    <button
                      className="uc-warn"
                      onClick={() =>
                        void callGateway(`/groups/${encodeURIComponent(g.id)}`, 'DELETE', undefined, `del-group:${g.id}`)
                      }
                    >
                      删除
                    </button>
                  </div>
                </section>
              ))}
            </div>
          )}
        </>
      )}

      {/* 3C. One-Click Harness Wiring */}
      {section === 'harnesses' && (
        <>
          <section className="uc-box">
            <div className="uc-row">
              <strong>默认接入模型</strong>
              <select
                value={wireModel}
                onChange={(e) => setWireModel(e.target.value)}
                style={{ minWidth: 280 }}
              >
                <option value="">（不指定默认模型，由引擎自选）</option>
                {models.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.is_group ? `[分组] ${m.id}` : m.id}
                  </option>
                ))}
              </select>
              <small style={{ display: 'inline' }}>
                接入后即可在对应 Harness 内直接使用所有已配置的供应商和路由分组模型；断开可无损恢复原配置。
              </small>
            </div>
          </section>

          <div className="uc-cards">
            {harnesses.map((h) => (
              <section key={h.target} className="uc-box">
                <div className="uc-row">
                  <strong>{h.label}</strong>
                  <span className={`gw-badge ${h.wired ? 'gw-badge-on' : 'gw-badge-off'}`}>
                    {h.wired ? (h.mode === 'dedicated' ? '已创建独立网关实例' : '主实例已接入') : '未接入'}
                  </span>
                </div>
                <small>{h.description}</small>
                <small>
                  协议入口：<code>{h.endpointLabel}</code>
                  {h.instanceId ? ` · 实例 ID：${h.instanceId}` : ''}
                  {h.wiredModel ? ` · 模型：${h.wiredModel}` : ''}
                </small>

                <div className="uc-row">
                  {h.supportsDedicated && (
                    <button
                      className="uc-primary"
                      disabled={!h.available || Boolean(busyAction)}
                      onClick={() => void handleWire(h.target, 'dedicated')}
                    >
                      {h.wired && h.mode === 'dedicated' ? '更新独立网关实例' : '一键创建独立网关实例'}
                    </button>
                  )}
                  {h.supportsPrimary && (
                    <button
                      className={!h.supportsDedicated ? 'uc-primary' : ''}
                      disabled={!h.available || Boolean(busyAction)}
                      onClick={() => void handleWire(h.target, 'primary')}
                    >
                      {h.wired && h.mode === 'primary' ? '更新主实例接入' : '接入主实例'}
                    </button>
                  )}
                  {h.wired && (
                    <button
                      className="uc-warn"
                      disabled={Boolean(busyAction)}
                      onClick={() => void handleUnwire(h.target)}
                    >
                      断开并恢复
                    </button>
                  )}
                  <button onClick={() => copyText(app, h.configSnippet, `${h.label} 配置片段`)}>
                    复制 CLI 配置
                  </button>
                </div>

                <details>
                  <summary>查看手动接入配置片段</summary>
                  <pre className="gw-snippet">{h.configSnippet}</pre>
                </details>
              </section>
            ))}
          </div>
        </>
      )}

      {/* 3D. Recent Gateway Calls */}
      {section === 'logs' && (
        <section className="uc-box">
          <div className="uc-row">
            <strong>最近网关中转调用 · {recentCalls.length}</strong>
            <small style={{ display: 'inline' }}>所有经由网关的调用也会自动汇总到「概览」和「调用日志」统计中。</small>
          </div>
          {recentCalls.length === 0 ? (
            <small>暂无中转记录。接入任意 Harness 发起对话后，此处将实时展示请求耗时、协议转换、容灾重试与费用。</small>
          ) : (
            <div className="uc-scroll">
              <table>
                <thead>
                  <tr>
                    <th>时间</th>
                    <th>来源</th>
                    <th>请求模型 → 实际供应商</th>
                    <th>协议</th>
                    <th>输入</th>
                    <th>输出</th>
                    <th>缓存</th>
                    <th>费用</th>
                    <th>首字 / 总耗时</th>
                    <th>状态</th>
                  </tr>
                </thead>
                <tbody>
                  {recentCalls.map((c) => (
                    <tr key={c.id}>
                      <td>{new Date(c.startedAt).toLocaleString()}</td>
                      <td>{c.agent}</td>
                      <td>
                        {c.requestedModel}
                        <small>
                          → {c.providerName} / {c.model}
                          {c.failoverAttempts > 0 ? ` (容灾切换 ${c.failoverAttempts} 次)` : ''}
                        </small>
                      </td>
                      <td>
                        {c.inboundProtocol === c.upstreamProtocol
                          ? `${c.inboundProtocol} 直通`
                          : `${c.inboundProtocol} → ${c.upstreamProtocol}`}
                      </td>
                      <td>{c.inputTokens.toLocaleString()}</td>
                      <td>{c.outputTokens.toLocaleString()}</td>
                      <td>{c.cachedTokens.toLocaleString()}</td>
                      <td>{money(c.costUsd)}</td>
                      <td>
                        {c.firstOutputMs != null ? `${(c.firstOutputMs / 1000).toFixed(1)}s` : '—'} /{' '}
                        {(c.durationMs / 1000).toFixed(1)}s
                      </td>
                      <td className={c.status !== 'completed' ? 'uc-warn' : ''}>
                        {c.status === 'completed' ? `成功 (${c.statusCode})` : `失败 (${c.statusCode})`}
                        {c.error && <small>{c.error.slice(0, 60)}</small>}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      )}
    </div>
  );
}

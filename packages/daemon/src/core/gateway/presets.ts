import type { ProviderPreset } from './types.js';

/**
 * Normalizes an OpenAI-compatible base URL (Chat or Responses), stripping accidental
 * endpoint suffixes like `/chat/completions`, `/responses`, or `/models` so users who
 * paste a full endpoint URL never trigger 404 double-path errors.
 */
export function normalizeOpenAIBase(raw?: string): string | undefined {
  if (!raw || typeof raw !== 'string') return undefined;
  let s = raw.trim();
  if (!s) return undefined;
  s = s.replace(/\/+$/, '');
  const lower = s.toLowerCase();
  for (const suffix of ['/chat/completions', '/responses', '/models']) {
    if (lower.endsWith(suffix)) {
      s = s.slice(0, -suffix.length).replace(/\/+$/, '');
      break;
    }
  }
  return s || undefined;
}

/**
 * Normalizes an Anthropic base URL (what `ANTHROPIC_BASE_URL` accepts: root without `/v1/messages`).
 */
export function normalizeAnthropicBase(raw?: string): string | undefined {
  if (!raw || typeof raw !== 'string') return undefined;
  let s = raw.trim();
  if (!s) return undefined;
  s = s.replace(/\/+$/, '');
  const lower = s.toLowerCase();
  if (lower.endsWith('/v1/messages')) {
    s = s.slice(0, -'/v1/messages'.length).replace(/\/+$/, '');
  } else if (lower.endsWith('/messages')) {
    s = s.slice(0, -'/messages'.length).replace(/\/+$/, '');
  } else if (lower.endsWith('/v1')) {
    s = s.slice(0, -'/v1'.length).replace(/\/+$/, '');
  }
  return s || undefined;
}

/**
 * Normalizes a Google Gemini API base URL (e.g. `https://generativelanguage.googleapis.com/v1beta`).
 */
export function normalizeGeminiBase(raw?: string): string | undefined {
  if (!raw || typeof raw !== 'string') return undefined;
  let s = raw.trim();
  if (!s) return undefined;
  s = s.replace(/\/+$/, '');
  const idx = s.toLowerCase().indexOf('/models/');
  if (idx > 0) {
    s = s.slice(0, idx).replace(/\/+$/, '');
  }
  return s || undefined;
}

/**
 * Built-in provider presets modeled directly after yetone/magpie's preset catalog.
 */
export const PROVIDER_PRESETS: readonly ProviderPreset[] = [
  // ── Official Vendors ───────────────────────────────────────────────────
  {
    id: 'openai',
    name: 'OpenAI',
    kind: 'vendor',
    chat: 'https://api.openai.com/v1',
    responses: 'https://api.openai.com/v1',
    website: 'https://platform.openai.com',
    keysUrl: 'https://platform.openai.com/api-keys',
    models: ['gpt-6.3-astra', 'gpt-6-sol', 'gpt-5.4', 'gpt-5.4-mini', 'gpt-5.3-codex', 'o3', 'o4-mini'],
  },
  {
    id: 'anthropic',
    name: 'Anthropic',
    kind: 'vendor',
    anthropic: 'https://api.anthropic.com',
    website: 'https://console.anthropic.com',
    keysUrl: 'https://console.anthropic.com/settings/keys',
    headerHints: ['anthropic-workspace-id'],
    models: ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-opus-4-6', 'claude-sonnet-4-6', 'claude-haiku-4-5'],
  },
  {
    id: 'google',
    name: 'Google Gemini',
    kind: 'vendor',
    note: 'Gemini Developer API',
    chat: 'https://generativelanguage.googleapis.com/v1beta/openai',
    gemini: 'https://generativelanguage.googleapis.com/v1beta',
    website: 'https://aistudio.google.com',
    keysUrl: 'https://aistudio.google.com/apikey',
    models: ['gemini-4-neon', 'gemini-3.5-flash', 'gemini-3.1-pro-preview', 'gemini-2.5-pro', 'gemini-2.5-flash'],
  },
  {
    id: 'deepseek',
    name: 'DeepSeek',
    kind: 'vendor',
    chat: 'https://api.deepseek.com/v1',
    responses: 'https://api.deepseek.com/v1',
    anthropic: 'https://api.deepseek.com/anthropic',
    website: 'https://platform.deepseek.com',
    keysUrl: 'https://platform.deepseek.com/api_keys',
    models: ['deepseek-chat', 'deepseek-reasoner', 'deepseek-v4-pro', 'deepseek-v4.1-flash'],
  },
  {
    id: 'xai',
    name: 'xAI (Grok)',
    kind: 'vendor',
    chat: 'https://api.x.ai/v1',
    responses: 'https://api.x.ai/v1',
    anthropic: 'https://api.x.ai',
    website: 'https://console.x.ai',
    keysUrl: 'https://console.x.ai',
    models: ['grok-4.7', 'grok-4.6', 'grok-4.5'],
  },
  {
    id: 'zhipu',
    name: '智谱 GLM',
    kind: 'vendor',
    note: '按量付费 / Coding Plan',
    chat: 'https://open.bigmodel.cn/api/paas/v4',
    anthropic: 'https://open.bigmodel.cn/api/anthropic',
    website: 'https://open.bigmodel.cn',
    keysUrl: 'https://open.bigmodel.cn/usercenter/proj-mgmt/apikeys',
    regionLabel: '套餐类型',
    regions: [
      {
        id: 'api',
        name: '按量付费 (Pay as you go)',
        chat: 'https://open.bigmodel.cn/api/paas/v4',
        anthropic: 'https://open.bigmodel.cn/api/anthropic',
      },
      {
        id: 'coding',
        name: 'Coding Plan',
        chat: 'https://open.bigmodel.cn/api/coding/paas/v4',
        responses: 'https://open.bigmodel.cn/api/v1',
        anthropic: 'https://open.bigmodel.cn/api/anthropic',
      },
    ],
    models: ['glm-5.4', 'glm-5.3', 'glm-5.3-flash', 'glm-5.2', 'glm-4.7'],
  },
  {
    id: 'moonshot-cn',
    name: 'Moonshot Kimi (中国)',
    kind: 'vendor',
    chat: 'https://api.moonshot.cn/v1',
    anthropic: 'https://api.moonshot.cn/anthropic',
    website: 'https://platform.moonshot.cn',
    keysUrl: 'https://platform.moonshot.cn/console/api-keys',
    regionLabel: '站点',
    regions: [
      { id: 'cn', name: '中国站', chat: 'https://api.moonshot.cn/v1', anthropic: 'https://api.moonshot.cn/anthropic' },
      { id: 'global', name: '国际站', chat: 'https://api.moonshot.ai/v1', anthropic: 'https://api.moonshot.ai/anthropic' },
      { id: 'code-cn', name: 'Kimi Code (中国)', chat: 'https://api.kimi.com/coding/v1', anthropic: 'https://api.kimi.com/coding' },
      { id: 'code-global', name: 'Kimi Code (国际)', chat: 'https://api.kimi.ai/coding/v1', anthropic: 'https://api.kimi.ai/coding' },
    ],
    models: ['kimi-k3.1-pro', 'kimi-k3', 'kimi-k2.5', 'kimi-for-coding'],
  },
  {
    id: 'minimax-cn',
    name: 'MiniMax',
    kind: 'vendor',
    chat: 'https://api.minimaxi.com/v1',
    anthropic: 'https://api.minimaxi.com/anthropic',
    website: 'https://platform.minimaxi.com',
    keysUrl: 'https://platform.minimaxi.com/user-center/basic-information/interface-key',
    regionLabel: '站点',
    regions: [
      { id: 'cn', name: '中国站', chat: 'https://api.minimaxi.com/v1', anthropic: 'https://api.minimaxi.com/anthropic' },
      { id: 'global', name: '国际站', chat: 'https://api.minimax.io/v1', anthropic: 'https://api.minimax.io/anthropic' },
    ],
    models: ['minimax-m4', 'minimax-m3.1-flash', 'minimax-m3', 'minimax-m2.7'],
  },
  {
    id: 'qwen-cn',
    name: '通义千问 / 阿里云百炼',
    kind: 'vendor',
    note: 'DashScope / Token Plan',
    chat: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    anthropic: 'https://dashscope.aliyuncs.com/apps/anthropic',
    website: 'https://bailian.console.aliyun.com',
    keysUrl: 'https://bailian.console.aliyun.com/?tab=model#/api-key',
    regionLabel: '区域 / 套餐',
    regions: [
      {
        id: 'cn',
        name: 'DashScope 中国站',
        chat: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
        anthropic: 'https://dashscope.aliyuncs.com/apps/anthropic',
      },
      {
        id: 'bailian-plan',
        name: '百炼 Token Plan',
        chat: 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
        responses: 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
        anthropic: 'https://token-plan.cn-beijing.maas.aliyuncs.com/apps/anthropic',
      },
      {
        id: 'intl',
        name: 'DashScope 国际站',
        chat: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1',
        anthropic: 'https://dashscope-intl.aliyuncs.com/apps/anthropic',
      },
    ],
    models: ['qwen4-max', 'qwen3.8-max', 'qwen3.8-flash', 'qwen3-coder-plus', 'qwen3.5-plus'],
  },
  {
    id: 'volcengine',
    name: '火山方舟 (Volcengine Ark)',
    kind: 'vendor',
    note: 'Coding Plan / Agent Plan / 按量',
    chat: 'https://ark.cn-beijing.volces.com/api/coding/v3',
    responses: 'https://ark.cn-beijing.volces.com/api/coding/v3',
    anthropic: 'https://ark.cn-beijing.volces.com/api/coding',
    website: 'https://www.volcengine.com/docs/82379/1925114',
    keysUrl: 'https://ark.volcengine.com/region:cn-beijing/apikey',
    regionLabel: '套餐',
    regions: [
      {
        id: 'coding',
        name: 'Coding Plan',
        chat: 'https://ark.cn-beijing.volces.com/api/coding/v3',
        responses: 'https://ark.cn-beijing.volces.com/api/coding/v3',
        anthropic: 'https://ark.cn-beijing.volces.com/api/coding',
      },
      {
        id: 'agent',
        name: 'Agent Plan',
        chat: 'https://ark.cn-beijing.volces.com/api/plan/v3',
        responses: 'https://ark.cn-beijing.volces.com/api/plan/v3',
        anthropic: 'https://ark.cn-beijing.volces.com/api/plan',
      },
      {
        id: 'api',
        name: '按量付费',
        chat: 'https://ark.cn-beijing.volces.com/api/v3',
        responses: 'https://ark.cn-beijing.volces.com/api/v3',
      },
    ],
    models: ['ark-code-latest', 'doubao-seed-2.2-turbo', 'glm-5.4', 'deepseek-v4.1-flash-1214', 'kimi-k3.1-pro'],
  },
  {
    id: 'tencent-cloud',
    name: '腾讯云 TokenHub',
    kind: 'vendor',
    note: 'Token Plan / 按量付费',
    chat: 'https://tokenhub.tencentmaas.com/plan/v3',
    responses: 'https://tokenhub.tencentmaas.com/plan/v3',
    anthropic: 'https://tokenhub.tencentmaas.com/plan/anthropic',
    website: 'https://cloud.tencent.com/document/product/1823/130060',
    keysUrl: 'https://console.cloud.tencent.com/tokenhub/tokenplan',
    regionLabel: '套餐',
    regions: [
      {
        id: 'plan',
        name: 'Token Plan (中国)',
        chat: 'https://tokenhub.tencentmaas.com/plan/v3',
        responses: 'https://tokenhub.tencentmaas.com/plan/v3',
        anthropic: 'https://tokenhub.tencentmaas.com/plan/anthropic',
      },
      {
        id: 'cn',
        name: '按量付费 (中国)',
        chat: 'https://tokenhub.tencentmaas.com/v1',
        responses: 'https://tokenhub.tencentmaas.com/v1',
        anthropic: 'https://tokenhub.tencentmaas.com',
      },
      {
        id: 'intl',
        name: '按量付费 (国际)',
        chat: 'https://tokenhub-intl.tencentmaas.com/v1',
        responses: 'https://tokenhub-intl.tencentmaas.com/v1',
        anthropic: 'https://tokenhub-intl.tencentmaas.com',
      },
    ],
    models: ['tc-code-latest', 'hy4', 'glm-5.4', 'deepseek-v4-pro', 'kimi-k3.1-pro'],
  },
  {
    id: 'groq',
    name: 'Groq',
    kind: 'vendor',
    chat: 'https://api.groq.com/openai/v1',
    responses: 'https://api.groq.com/openai/v1',
    website: 'https://console.groq.com',
    keysUrl: 'https://console.groq.com/keys',
  },
  {
    id: 'mistral',
    name: 'Mistral',
    kind: 'vendor',
    chat: 'https://api.mistral.ai/v1',
    website: 'https://console.mistral.ai',
    keysUrl: 'https://console.mistral.ai/api-keys',
  },

  // ── Relays & Aggregators ───────────────────────────────────────────────
  {
    id: 'openrouter',
    name: 'OpenRouter',
    kind: 'relay',
    note: '聚合全网主流模型',
    chat: 'https://openrouter.ai/api/v1',
    anthropic: 'https://openrouter.ai/api',
    website: 'https://openrouter.ai',
    keysUrl: 'https://openrouter.ai/keys',
    headerHints: ['HTTP-Referer', 'X-Title'],
  },
  {
    id: 'vercel',
    name: 'Vercel AI Gateway',
    kind: 'relay',
    chat: 'https://ai-gateway.vercel.sh/v1',
    responses: 'https://ai-gateway.vercel.sh/v1',
    anthropic: 'https://ai-gateway.vercel.sh',
    website: 'https://vercel.com/docs/ai-gateway',
  },
  {
    id: 'siliconflow',
    name: '硅基流动 (SiliconFlow)',
    kind: 'relay',
    chat: 'https://api.siliconflow.cn/v1',
    website: 'https://cloud.siliconflow.cn',
    keysUrl: 'https://cloud.siliconflow.cn/account/ak',
    regionLabel: '区域',
    regions: [
      { id: 'cn', name: '中国站', chat: 'https://api.siliconflow.cn/v1' },
      { id: 'intl', name: '国际站', chat: 'https://api.siliconflow.com/v1' },
    ],
  },
  {
    id: 'modelscope',
    name: '魔搭 (ModelScope)',
    kind: 'relay',
    note: 'API-Inference',
    chat: 'https://api-inference.modelscope.cn/v1',
    responses: 'https://api-inference.modelscope.cn/v1',
    website: 'https://modelscope.cn',
    keysUrl: 'https://modelscope.cn/my/myaccesstoken',
  },
  {
    id: 'opencode-zen',
    name: 'OpenCode Zen',
    kind: 'relay',
    note: '免费模型可免 Key 使用',
    noKey: true,
    chat: 'https://opencode.ai/zen/v1',
    responses: 'https://opencode.ai/zen/v1',
    anthropic: 'https://opencode.ai/zen',
    gemini: 'https://opencode.ai/zen/v1',
    website: 'https://opencode.ai/docs/zen',
    keysUrl: 'https://opencode.ai/auth',
  },
  {
    id: 'aihubmix',
    name: 'AiHubMix',
    kind: 'relay',
    chat: 'https://aihubmix.com/v1',
    anthropic: 'https://aihubmix.com',
    website: 'https://aihubmix.com',
    keysUrl: 'https://console.aihubmix.com/token',
  },
  {
    id: '302ai',
    name: '302.AI',
    kind: 'relay',
    chat: 'https://api.302.ai/v1',
    anthropic: 'https://api.302.ai',
    website: 'https://302.ai',
  },
  {
    id: 'together',
    name: 'Together AI',
    kind: 'relay',
    chat: 'https://api.together.xyz/v1',
    website: 'https://api.together.ai',
    keysUrl: 'https://api.together.ai/settings/api-keys',
  },
  {
    id: 'fireworks',
    name: 'Fireworks AI',
    kind: 'relay',
    chat: 'https://api.fireworks.ai/inference/v1',
    website: 'https://fireworks.ai',
    keysUrl: 'https://app.fireworks.ai/settings/users/api-keys',
  },
  {
    id: 'nvidia',
    name: 'NVIDIA NIM',
    kind: 'relay',
    chat: 'https://integrate.api.nvidia.com/v1',
    website: 'https://build.nvidia.com',
  },

  // ── Local & Custom ─────────────────────────────────────────────────────
  {
    id: 'ollama',
    name: 'Ollama (本机)',
    kind: 'local',
    noKey: true,
    note: '本机 Ollama 服务',
    chat: 'http://127.0.0.1:11434/v1',
    anthropic: 'http://127.0.0.1:11434',
    website: 'https://ollama.com',
  },
  {
    id: 'lmstudio',
    name: 'LM Studio (本机)',
    kind: 'local',
    noKey: true,
    note: '本机 LM Studio 服务',
    chat: 'http://127.0.0.1:1234/v1',
    website: 'https://lmstudio.ai',
  },
  {
    id: 'custom-openai',
    name: '自定义 OpenAI 兼容中转站',
    kind: 'relay',
    note: 'NewAPI / OneAPI / Sub2API / vLLM 等',
    chat: 'https://api.example.com/v1',
  },
  {
    id: 'custom-anthropic',
    name: '自定义 Anthropic 兼容中转站',
    kind: 'relay',
    note: '支持 /v1/messages 的中转站',
    anthropic: 'https://api.example.com',
  },
];

export function findPreset(presetId?: string): ProviderPreset | undefined {
  if (!presetId) return undefined;
  return PROVIDER_PRESETS.find((p) => p.id === presetId);
}

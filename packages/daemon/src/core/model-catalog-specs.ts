import type { HarnessModelInfo, ModelContextWindowSource } from '@harnessmate/protocol';

export interface ModelContextSpec {
  contextWindow: number;
  defaultContextWindow: number;
  maxOutputTokens?: number;
  contextWindowSource: ModelContextWindowSource;
}

interface CatalogRule {
  pattern: RegExp;
  contextWindow: number;
  maxOutputTokens?: number;
}

const MODEL_CONTEXT_CATALOG: readonly CatalogRule[] = [
  // Explicit 1M context variants (e.g. claude-sonnet-4[1m], gpt-4.1, gemini-2.5/3/4, deepseek-v4, kimi-k3)
  { pattern: /(?:\[1m\]|[-_.]1m(?:$|[-_]))/i, contextWindow: 1_000_000, maxOutputTokens: 65_536 },
  { pattern: /gemini[-_.\s]*(?:2(?:\.\d+)?|3(?:\.\d+)?|4(?:\.\d+)?)/i, contextWindow: 1_048_576, maxOutputTokens: 65_536 },
  { pattern: /gemini/i, contextWindow: 1_048_576, maxOutputTokens: 65_536 },
  { pattern: /gpt[-_.]?4\.1/i, contextWindow: 1_047_576, maxOutputTokens: 32_768 },
  { pattern: /deepseek[-_.]?v4/i, contextWindow: 1_048_576, maxOutputTokens: 65_536 },
  { pattern: /deepseek[-_.]?(?:v3|r1|chat|reasoner)/i, contextWindow: 131_072, maxOutputTokens: 16_384 },
  { pattern: /kimi[-_.]?k3/i, contextWindow: 1_048_576, maxOutputTokens: 65_536 },
  { pattern: /kimi[-_.]?k2/i, contextWindow: 262_144, maxOutputTokens: 32_768 },
  { pattern: /kimi|moonshot/i, contextWindow: 262_144, maxOutputTokens: 32_768 },
  // OpenAI GPT-5 / GPT-6 / Codex / o-series
  { pattern: /gpt[-_.]?(?:5|6)(?:\.\d+)?[-_.\s]*(?:pro|astra|sol|codex|max)?/i, contextWindow: 400_000, maxOutputTokens: 128_000 },
  { pattern: /codex/i, contextWindow: 272_000, maxOutputTokens: 128_000 },
  { pattern: /(?:^|[/_-])o[134](?:[-_.]|$)/i, contextWindow: 200_000, maxOutputTokens: 100_000 },
  { pattern: /gpt[-_.]?4o/i, contextWindow: 128_000, maxOutputTokens: 16_384 },
  // Anthropic Claude
  { pattern: /claude[-_.]?(?:4|5)|(?:sonnet|opus|haiku)[-_.]?(?:4|5)/i, contextWindow: 200_000, maxOutputTokens: 64_000 },
  { pattern: /claude|sonnet|opus|haiku/i, contextWindow: 200_000, maxOutputTokens: 32_768 },
  // Alibaba Qwen
  { pattern: /qwen[-_.]?3[-_.]?coder/i, contextWindow: 262_144, maxOutputTokens: 65_536 },
  { pattern: /qwen[-_.]?3|qwq/i, contextWindow: 131_072, maxOutputTokens: 32_768 },
  { pattern: /qwen/i, contextWindow: 131_072, maxOutputTokens: 16_384 },
  // Zhipu GLM / ZCode
  { pattern: /glm[-_.]?5/i, contextWindow: 200_000, maxOutputTokens: 32_768 },
  { pattern: /glm[-_.]?4/i, contextWindow: 128_000, maxOutputTokens: 16_384 },
  // Tencent Hunyuan
  { pattern: /hunyuan/i, contextWindow: 256_000, maxOutputTokens: 32_768 },
  // Amazon Nova / Llama / Grok
  { pattern: /nova/i, contextWindow: 300_000, maxOutputTokens: 16_384 },
  { pattern: /grok/i, contextWindow: 256_000, maxOutputTokens: 32_768 },
  { pattern: /llama[-_.]?4/i, contextWindow: 1_048_576, maxOutputTokens: 32_768 },
  { pattern: /llama/i, contextWindow: 131_072, maxOutputTokens: 16_384 },
];

const DRIVER_DEFAULT_CONTEXT: Record<string, number> = {
  claude: 200_000,
  codex: 272_000,
  agy: 1_000_000,
  gemini: 1_048_576,
  deepseekharness: 131_072,
  zcode: 200_000,
  kimicode: 262_144,
  codebuddy: 256_000,
  opencode: 200_000,
  qwen: 262_144,
  copilot: 200_000,
  goose: 128_000,
  kiro: 200_000,
};

function unwrapModelName(modelId: string): string {
  const trimmed = modelId.trim();
  if (trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (Array.isArray(parsed) && typeof parsed[1] === 'string') {
        return parsed[1];
      }
    } catch {
      // fall through
    }
  }
  const slash = trimmed.indexOf('/');
  return slash > 0 ? trimmed.slice(slash + 1) : trimmed;
}

export function inferCatalogModelContextSpec(
  modelId?: string | null,
  driverId?: string | null,
): { contextWindow: number; maxOutputTokens?: number } {
  const candidate = modelId ? unwrapModelName(modelId) : '';
  if (candidate) {
    for (const rule of MODEL_CONTEXT_CATALOG) {
      if (rule.pattern.test(candidate)) {
        return {
          contextWindow: rule.contextWindow,
          ...(rule.maxOutputTokens ? { maxOutputTokens: rule.maxOutputTokens } : {}),
        };
      }
    }
  }
  const driverKey = (driverId ?? '').trim().toLowerCase();
  return {
    contextWindow: DRIVER_DEFAULT_CONTEXT[driverKey] ?? 128_000,
  };
}

export function resolveModelContextSpec(opts: {
  modelId?: string | null;
  driverId?: string | null;
  liveContextWindow?: number | null;
  nativeContextWindow?: number | null;
  nativeMaxOutputTokens?: number | null;
  userOverrideContextWindow?: number | null;
}): ModelContextSpec {
  const catalog = inferCatalogModelContextSpec(opts.modelId, opts.driverId);

  let defaultContextWindow = catalog.contextWindow;
  let defaultSource: ModelContextWindowSource = 'catalog_default';

  if (typeof opts.liveContextWindow === 'number' && Number.isFinite(opts.liveContextWindow) && opts.liveContextWindow >= 4096) {
    defaultContextWindow = Math.round(opts.liveContextWindow);
    defaultSource = 'live_probe';
  } else if (typeof opts.nativeContextWindow === 'number' && Number.isFinite(opts.nativeContextWindow) && opts.nativeContextWindow >= 4096) {
    defaultContextWindow = Math.round(opts.nativeContextWindow);
    defaultSource = 'native_config';
  }

  const hasUserOverride =
    typeof opts.userOverrideContextWindow === 'number' &&
    Number.isFinite(opts.userOverrideContextWindow) &&
    opts.userOverrideContextWindow >= 4096;

  return {
    contextWindow: hasUserOverride ? Math.round(opts.userOverrideContextWindow!) : defaultContextWindow,
    defaultContextWindow,
    maxOutputTokens:
      typeof opts.nativeMaxOutputTokens === 'number' && opts.nativeMaxOutputTokens > 0
        ? Math.round(opts.nativeMaxOutputTokens)
        : catalog.maxOutputTokens,
    contextWindowSource: hasUserOverride ? 'user_override' : defaultSource,
  };
}

export function enrichHarnessModelsWithContext(
  models: readonly HarnessModelInfo[],
  opts?: {
    driverId?: string | null;
    nativeGlobalContextWindow?: number | null;
    nativeGlobalMaxOutputTokens?: number | null;
    perModelNativeSpecs?: ReadonlyMap<string, { contextWindow?: number; maxOutputTokens?: number }>;
  },
): HarnessModelInfo[] {
  return models.map((m) => {
    const perModel = opts?.perModelNativeSpecs?.get(m.id) ?? opts?.perModelNativeSpecs?.get(unwrapModelName(m.id));
    const existingWindow =
      typeof m.contextWindow === 'number' && Number.isFinite(m.contextWindow) && m.contextWindow >= 4096
        ? m.contextWindow
        : undefined;
    const spec = resolveModelContextSpec({
      modelId: m.id,
      driverId: opts?.driverId,
      liveContextWindow: m.contextWindowSource === 'live_probe' ? existingWindow : undefined,
      nativeContextWindow:
        perModel?.contextWindow ??
        (m.contextWindowSource === 'native_config' ? existingWindow : existingWindow) ??
        opts?.nativeGlobalContextWindow,
      nativeMaxOutputTokens: perModel?.maxOutputTokens ?? m.maxOutputTokens ?? opts?.nativeGlobalMaxOutputTokens,
    });
    return {
      ...m,
      contextWindow: spec.contextWindow,
      ...(spec.maxOutputTokens ? { maxOutputTokens: spec.maxOutputTokens } : {}),
      contextWindowSource: m.contextWindowSource ?? spec.contextWindowSource,
    };
  });
}

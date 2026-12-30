export interface ModelPriceRate {
  /** USD per 1M uncached input tokens */
  inputPerM: number;
  /** USD per 1M cached input (cache read) tokens */
  cachedInputPerM: number;
  /** USD per 1M cache creation (cache write) tokens, optional */
  cacheWritePerM?: number;
  /** USD per 1M output tokens (including reasoning tokens) */
  outputPerM: number;
  /** Optional long-context threshold (total input tokens) for tiered pricing */
  longContextThreshold?: number;
  longContextInputPerM?: number;
  longContextCachedInputPerM?: number;
  longContextOutputPerM?: number;
  /** Official display group / vendor label */
  vendor: string;
}

interface PricingRule {
  pattern: RegExp;
  rate: ModelPriceRate;
}

/**
 * Official API pricing catalog (USD per 1M tokens) covering OpenAI GPT-6/5/4/o-series,
 * Google Gemini 4/3/2.5, Anthropic Claude 5/4/3.5, DeepSeek V4/V3/R1, Qwen, GLM, Kimi.
 */
const OFFICIAL_MODEL_PRICING: readonly PricingRule[] = [
  // ── OpenAI GPT-6 / Astra / Sol / Luna / Terra ────────────────────────
  {
    pattern: /^gpt[-_.]?6(?:\.\d+)?[-_.]?astra/i,
    rate: {
      vendor: 'OpenAI',
      inputPerM: 8.0,
      cachedInputPerM: 0.4,
      outputPerM: 40.0,
      longContextThreshold: 272_000,
      longContextInputPerM: 16.0,
      longContextCachedInputPerM: 0.8,
      longContextOutputPerM: 60.0,
    },
  },
  {
    pattern: /^gpt[-_.]?6(?:\.\d+)?[-_.]?sol/i,
    rate: {
      vendor: 'OpenAI',
      inputPerM: 5.0,
      cachedInputPerM: 0.25,
      outputPerM: 25.0,
      longContextThreshold: 272_000,
      longContextInputPerM: 10.0,
      longContextCachedInputPerM: 0.5,
      longContextOutputPerM: 37.5,
    },
  },
  {
    pattern: /^gpt[-_.]?6(?:\.\d+)?[-_.]?(?:luna|terra|mini)/i,
    rate: {
      vendor: 'OpenAI',
      inputPerM: 2.0,
      cachedInputPerM: 0.1,
      outputPerM: 10.0,
    },
  },
  {
    pattern: /^gpt[-_.]?6(?:\.\d+)?$/i,
    rate: {
      vendor: 'OpenAI',
      inputPerM: 5.0,
      cachedInputPerM: 0.25,
      outputPerM: 25.0,
    },
  },

  // ── OpenAI GPT-5 / Codex / o-series / GPT-4 ──────────────────────────
  {
    pattern: /^gpt[-_.]?5\.4[-_.]?pro/i,
    rate: { vendor: 'OpenAI', inputPerM: 15.0, cachedInputPerM: 1.5, outputPerM: 120.0 },
  },
  {
    pattern: /^gpt[-_.]?5\.4[-_.]?mini/i,
    rate: { vendor: 'OpenAI', inputPerM: 0.75, cachedInputPerM: 0.075, outputPerM: 4.5 },
  },
  {
    pattern: /^gpt[-_.]?5\.4[-_.]?nano/i,
    rate: { vendor: 'OpenAI', inputPerM: 0.2, cachedInputPerM: 0.02, outputPerM: 1.25 },
  },
  {
    pattern: /^gpt[-_.]?5\.4/i,
    rate: {
      vendor: 'OpenAI',
      inputPerM: 2.5,
      cachedInputPerM: 0.25,
      outputPerM: 15.0,
      longContextThreshold: 272_000,
      longContextInputPerM: 5.0,
      longContextCachedInputPerM: 0.5,
      longContextOutputPerM: 22.5,
    },
  },
  {
    pattern: /^gpt[-_.]?5(?:\.\d+)?[-_.]?codex[-_.]?mini/i,
    rate: { vendor: 'OpenAI', inputPerM: 0.25, cachedInputPerM: 0.025, outputPerM: 2.0 },
  },
  {
    pattern: /^gpt[-_.]?5(?:\.\d+)?[-_.]?codex/i,
    rate: { vendor: 'OpenAI', inputPerM: 1.75, cachedInputPerM: 0.175, outputPerM: 14.0 },
  },
  {
    pattern: /^gpt[-_.]?5(?:\.\d+)?[-_.]?pro/i,
    rate: { vendor: 'OpenAI', inputPerM: 15.0, cachedInputPerM: 1.5, outputPerM: 120.0 },
  },
  {
    pattern: /^gpt[-_.]?5(?:\.\d+)?[-_.]?mini/i,
    rate: { vendor: 'OpenAI', inputPerM: 0.25, cachedInputPerM: 0.025, outputPerM: 2.0 },
  },
  {
    pattern: /^gpt[-_.]?5(?:\.\d+)?[-_.]?nano/i,
    rate: { vendor: 'OpenAI', inputPerM: 0.05, cachedInputPerM: 0.005, outputPerM: 0.4 },
  },
  {
    pattern: /^gpt[-_.]?5/i,
    rate: { vendor: 'OpenAI', inputPerM: 1.25, cachedInputPerM: 0.125, outputPerM: 10.0 },
  },
  {
    pattern: /^gpt[-_.]?4\.1[-_.]?mini/i,
    rate: { vendor: 'OpenAI', inputPerM: 0.4, cachedInputPerM: 0.1, outputPerM: 1.6 },
  },
  {
    pattern: /^gpt[-_.]?4\.1[-_.]?nano/i,
    rate: { vendor: 'OpenAI', inputPerM: 0.1, cachedInputPerM: 0.025, outputPerM: 0.4 },
  },
  {
    pattern: /^gpt[-_.]?4\.1/i,
    rate: { vendor: 'OpenAI', inputPerM: 2.0, cachedInputPerM: 0.5, outputPerM: 8.0 },
  },
  {
    pattern: /^gpt[-_.]?4o[-_.]?mini/i,
    rate: { vendor: 'OpenAI', inputPerM: 0.15, cachedInputPerM: 0.075, outputPerM: 0.6 },
  },
  {
    pattern: /^gpt[-_.]?4o/i,
    rate: { vendor: 'OpenAI', inputPerM: 2.5, cachedInputPerM: 1.25, outputPerM: 10.0 },
  },
  {
    pattern: /^o3[-_.]?pro/i,
    rate: { vendor: 'OpenAI', inputPerM: 20.0, cachedInputPerM: 5.0, outputPerM: 80.0 },
  },
  {
    pattern: /^o3[-_.]?mini|^o4[-_.]?mini/i,
    rate: { vendor: 'OpenAI', inputPerM: 1.1, cachedInputPerM: 0.275, outputPerM: 4.4 },
  },
  {
    pattern: /^o3\b/i,
    rate: { vendor: 'OpenAI', inputPerM: 2.0, cachedInputPerM: 0.5, outputPerM: 8.0 },
  },
  {
    pattern: /^codex/i,
    rate: { vendor: 'OpenAI', inputPerM: 1.75, cachedInputPerM: 0.175, outputPerM: 14.0 },
  },

  // ── Google Gemini 4 (Neon / Helium / Carbon / Hydrogen / Argon) ──────
  {
    pattern: /^gemini[-_.]?(?:4[-_.]?)?neon/i,
    rate: {
      vendor: 'Google',
      inputPerM: 3.0,
      cachedInputPerM: 0.15,
      outputPerM: 15.0,
    },
  },
  {
    pattern: /^gemini[-_.]?(?:4[-_.]?)?helium/i,
    rate: {
      vendor: 'Google',
      inputPerM: 1.5,
      cachedInputPerM: 0.075,
      outputPerM: 7.5,
    },
  },
  {
    pattern: /^gemini[-_.]?(?:4[-_.]?)?carbon/i,
    rate: {
      vendor: 'Google',
      inputPerM: 1.25,
      cachedInputPerM: 0.0625,
      outputPerM: 6.25,
    },
  },
  {
    pattern: /^gemini[-_.]?(?:4[-_.]?)?(?:hydrogen|argon)/i,
    rate: {
      vendor: 'Google',
      inputPerM: 0.5,
      cachedInputPerM: 0.025,
      outputPerM: 2.5,
    },
  },

  // ── Google Gemini 3 / 2.5 ────────────────────────────────────────────
  {
    pattern: /^gemini[-_.]?3(?:\.\d+)?[-_.]?pro/i,
    rate: {
      vendor: 'Google',
      inputPerM: 2.0,
      cachedInputPerM: 0.2,
      outputPerM: 12.0,
      longContextThreshold: 200_000,
      longContextInputPerM: 4.0,
      longContextCachedInputPerM: 0.4,
      longContextOutputPerM: 18.0,
    },
  },
  {
    pattern: /^gemini[-_.]?3(?:\.\d+)?[-_.]?flash[-_.]?lite/i,
    rate: { vendor: 'Google', inputPerM: 0.15, cachedInputPerM: 0.015, outputPerM: 0.6 },
  },
  {
    pattern: /^gemini[-_.]?3(?:\.\d+)?[-_.]?flash/i,
    rate: { vendor: 'Google', inputPerM: 0.5, cachedInputPerM: 0.05, outputPerM: 3.0 },
  },
  {
    pattern: /^gemini[-_.]?2\.5[-_.]?pro/i,
    rate: {
      vendor: 'Google',
      inputPerM: 1.25,
      cachedInputPerM: 0.125,
      outputPerM: 10.0,
      longContextThreshold: 200_000,
      longContextInputPerM: 2.5,
      longContextCachedInputPerM: 0.25,
      longContextOutputPerM: 15.0,
    },
  },
  {
    pattern: /^gemini[-_.]?2\.5[-_.]?flash[-_.]?lite/i,
    rate: { vendor: 'Google', inputPerM: 0.1, cachedInputPerM: 0.01, outputPerM: 0.4 },
  },
  {
    pattern: /^gemini[-_.]?2\.5[-_.]?flash/i,
    rate: { vendor: 'Google', inputPerM: 0.3, cachedInputPerM: 0.03, outputPerM: 2.5 },
  },
  {
    pattern: /^gemini/i,
    rate: { vendor: 'Google', inputPerM: 1.25, cachedInputPerM: 0.125, outputPerM: 10.0 },
  },

  // ── Anthropic Claude 5 / 4 / 3.5 ─────────────────────────────────────
  {
    pattern: /^claude[-_.]?fable/i,
    rate: { vendor: 'Anthropic', inputPerM: 8.0, cachedInputPerM: 0.8, cacheWritePerM: 10.0, outputPerM: 40.0 },
  },
  {
    pattern: /^claude[-_.]?opus[-_.]?5|^opus[-_.]?5/i,
    rate: { vendor: 'Anthropic', inputPerM: 4.0, cachedInputPerM: 0.4, cacheWritePerM: 5.0, outputPerM: 20.0 },
  },
  {
    pattern: /^claude[-_.]?sonnet[-_.]?5|^sonnet[-_.]?5/i,
    rate: { vendor: 'Anthropic', inputPerM: 2.0, cachedInputPerM: 0.2, cacheWritePerM: 2.5, outputPerM: 10.0 },
  },
  {
    pattern: /^claude[-_.]?haiku[-_.]?5|^haiku[-_.]?5/i,
    rate: { vendor: 'Anthropic', inputPerM: 0.25, cachedInputPerM: 0.025, cacheWritePerM: 0.3, outputPerM: 1.25 },
  },
  {
    pattern: /^claude[-_.]?opus[-_.]?4[-_.]?[5678]|^opus[-_.]?4[-_.]?[5678]/i,
    rate: { vendor: 'Anthropic', inputPerM: 5.0, cachedInputPerM: 0.5, cacheWritePerM: 6.25, outputPerM: 25.0 },
  },
  {
    pattern: /^claude[-_.]?opus|^opus/i,
    rate: { vendor: 'Anthropic', inputPerM: 15.0, cachedInputPerM: 1.5, cacheWritePerM: 18.75, outputPerM: 75.0 },
  },
  {
    pattern: /^claude[-_.]?sonnet|^sonnet/i,
    rate: { vendor: 'Anthropic', inputPerM: 3.0, cachedInputPerM: 0.3, cacheWritePerM: 3.75, outputPerM: 15.0 },
  },
  {
    pattern: /^claude[-_.]?haiku[-_.]?4|^haiku[-_.]?4/i,
    rate: { vendor: 'Anthropic', inputPerM: 1.0, cachedInputPerM: 0.1, cacheWritePerM: 1.25, outputPerM: 5.0 },
  },
  {
    pattern: /^claude[-_.]?haiku|^haiku/i,
    rate: { vendor: 'Anthropic', inputPerM: 0.8, cachedInputPerM: 0.08, cacheWritePerM: 1.0, outputPerM: 4.0 },
  },

  // ── DeepSeek / Qwen / GLM / Kimi ─────────────────────────────────────
  {
    pattern: /^deepseek[-_.]?v4[-_.]?pro/i,
    rate: { vendor: 'DeepSeek', inputPerM: 1.32, cachedInputPerM: 0.044, outputPerM: 3.96 },
  },
  {
    pattern: /^deepseek[-_.]?(?:v4(?:\.\d+)?[-_.]?)?flash/i,
    rate: { vendor: 'DeepSeek', inputPerM: 0.3, cachedInputPerM: 0.006, outputPerM: 1.2 },
  },
  {
    pattern: /^deepseek[-_.]?(?:r1|reasoner)/i,
    rate: { vendor: 'DeepSeek', inputPerM: 0.55, cachedInputPerM: 0.14, outputPerM: 2.19 },
  },
  {
    pattern: /^deepseek/i,
    rate: { vendor: 'DeepSeek', inputPerM: 0.27, cachedInputPerM: 0.07, outputPerM: 1.1 },
  },
  {
    pattern: /^qwen/i,
    rate: { vendor: 'Alibaba', inputPerM: 0.3, cachedInputPerM: 0.06, outputPerM: 1.2 },
  },
  {
    pattern: /^glm/i,
    rate: { vendor: 'Zhipu', inputPerM: 0.6, cachedInputPerM: 0.12, outputPerM: 2.2 },
  },
  {
    pattern: /^kimi|^moonshot/i,
    rate: { vendor: 'Moonshot', inputPerM: 0.6, cachedInputPerM: 0.15, outputPerM: 2.5 },
  },
];

/**
 * Normalizes a raw model identifier for grouping and pricing lookup:
 * - strips provider prefixes (`codex/`, `gpt/`, `agy-cli/`, `auto/`, `openai/`, etc.)
 * - strips effort/thinking suffixes (`-high`, `-xhigh`, `-medium`, `-low`, `-minimal`, `-max`, ` (high)`)
 */
export function normalizeModelForPricing(rawModel?: string | null): string {
  if (!rawModel || typeof rawModel !== 'string') return '';
  let s = rawModel.trim();
  if (!s) return '';
  if (s.startsWith('[')) {
    try {
      const parsed = JSON.parse(s) as unknown;
      if (Array.isArray(parsed) && typeof parsed[1] === 'string') s = parsed[1].trim();
    } catch {
      // ignore
    }
  }
  const slash = s.lastIndexOf('/');
  if (slash >= 0 && slash < s.length - 1) {
    s = s.slice(slash + 1).trim();
  }
  // Remove parenthetical effort annotations e.g. "Gemini 4 Neon (High)"
  s = s.replace(/\s*\((?:low|medium|high|xhigh|max|ultra|minimal|none|disabled)\)\s*$/i, '').trim();
  // Normalize spaces to hyphens for lookup
  s = s.replace(/\s+/g, '-');
  // Remove trailing reasoning effort suffix
  s = s.replace(/[-_](?:xhigh|high|medium|low|minimal|max|ultra)$/i, '');
  return s.toLowerCase();
}

export function formatCanonicalModelName(rawModel?: string | null): string {
  const norm = normalizeModelForPricing(rawModel);
  if (!norm) return rawModel?.trim() || '未报告';
  if (norm === 'gpt-6.3-astra') return 'GPT-6.3 Astra';
  if (norm === 'gpt-6.2-astra') return 'GPT-6.2 Astra';
  if (norm === 'gpt-6-astra') return 'GPT-6 Astra';
  if (norm === 'gpt-6-luna') return 'GPT-6 Luna';
  if (norm === 'gpt-6-sol') return 'GPT-6 Sol';
  if (norm === 'gpt-6.2-sol') return 'GPT-6.2 Sol';
  if (norm === 'gemini-4-neon') return 'Gemini 4 Neon';
  if (norm === 'gemini-helium' || norm === 'gemini-4-helium') return 'Gemini Helium';
  if (norm === 'gemini-4-carbon' || norm === 'gemini-carbon') return 'Gemini 4 Carbon';
  if (norm === 'gemini-4-hydrogen') return 'Gemini 4 Hydrogen';
  if (norm === 'gemini-4-argon') return 'Gemini 4 Argon';
  return norm;
}

export function lookupModelPrice(rawModel?: string | null): ModelPriceRate | null {
  const norm = normalizeModelForPricing(rawModel);
  if (!norm) return null;
  for (const rule of OFFICIAL_MODEL_PRICING) {
    if (rule.pattern.test(norm)) return rule.rate;
  }
  return null;
}

export interface CostEstimationInput {
  model?: string | null;
  /** Non-cached input tokens (or total input tokens when `inputIncludesCache` is true). */
  inputTokens: number;
  outputTokens: number;
  cachedTokens?: number;
  cacheWriteTokens?: number;
  /** True when `inputTokens` already includes `cachedTokens` (e.g. OpenAI / AGY proto total input). */
  inputIncludesCache?: boolean;
  /** Optional priority/fast tier multiplier (e.g. OpenAI Priority/Fast = 2x). */
  serviceTier?: string | null;
  /** True when estimating a multi-call turn/session aggregate rather than a single API request (disables single-request long-context threshold). */
  isAggregate?: boolean;
}

/**
 * Estimates USD cost from official API unit pricing.
 * Returns `undefined` when the model has no known official price or all token counts are 0.
 */
export function estimateOfficialCostUsd(input: CostEstimationInput): number | undefined {
  const rate = lookupModelPrice(input.model);
  if (!rate) return undefined;

  const cached = Math.max(0, Number(input.cachedTokens ?? 0) || 0);
  const cacheWrite = Math.max(0, Number(input.cacheWriteTokens ?? 0) || 0);
  const rawIn = Math.max(0, Number(input.inputTokens ?? 0) || 0);
  const uncachedIn = input.inputIncludesCache ? Math.max(0, rawIn - cached) : rawIn;
  const out = Math.max(0, Number(input.outputTokens ?? 0) || 0);

  if (uncachedIn === 0 && cached === 0 && cacheWrite === 0 && out === 0) return undefined;

  const totalPromptTokens = uncachedIn + cached + cacheWrite;
  const isLongContext = Boolean(
    !input.isAggregate &&
    rate.longContextThreshold &&
    totalPromptTokens > rate.longContextThreshold,
  );
  const inRate = isLongContext && rate.longContextInputPerM != null ? rate.longContextInputPerM : rate.inputPerM;
  const cachedRate = isLongContext && rate.longContextCachedInputPerM != null ? rate.longContextCachedInputPerM : rate.cachedInputPerM;
  const outRate = isLongContext && rate.longContextOutputPerM != null ? rate.longContextOutputPerM : rate.outputPerM;
  const writeRate = rate.cacheWritePerM ?? inRate;

  const tier = (input.serviceTier ?? '').toLowerCase();
  const tierMultiplier = tier === 'priority' || tier === 'fast' ? 2 : 1;

  const cost =
    ((uncachedIn * inRate + cached * cachedRate + cacheWrite * writeRate + out * outRate) / 1_000_000) *
    tierMultiplier;

  return Number.isFinite(cost) && cost >= 0 ? Number(cost.toFixed(6)) : undefined;
}

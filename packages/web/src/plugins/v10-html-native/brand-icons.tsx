import antigravityUrl from './assets/brands/antigravity-color.svg?inline';
import claudeColorUrl from './assets/brands/claude-color.svg?inline';
import claudeCodeColorUrl from './assets/brands/claudecode-color.svg?inline';
import codebuddyColorUrl from './assets/brands/codebuddy-color.svg?inline';
import codexColorUrl from './assets/brands/codex-color.svg?inline';
import deepseekColorUrl from './assets/brands/deepseek-color.svg?inline';
import doubaoColorUrl from './assets/brands/doubao-color.svg?inline';
import geminiColorUrl from './assets/brands/gemini-color.svg?inline';
import githubCopilotUrl from './assets/brands/githubcopilot.svg?inline';
import gooseUrl from './assets/brands/goose.svg?inline';
import grokUrl from './assets/brands/grok.svg?inline';
import kiroColorUrl from './assets/brands/kiro-color.svg?inline';
import metaColorUrl from './assets/brands/meta-color.svg?inline';
import minimaxColorUrl from './assets/brands/minimax-color.svg?inline';
import mistralColorUrl from './assets/brands/mistral-color.svg?inline';
import openaiUrl from './assets/brands/openai.svg?inline';
import opencodeUrl from './assets/brands/opencode.svg?inline';
import qwenColorUrl from './assets/brands/qwen-color.svg?inline';
import zaiUrl from './assets/brands/zai.svg?inline';
import zhipuColorUrl from './assets/brands/zhipu-color.svg?inline';
import { Icon } from './blue-ui';
import { getCliEngineVisual } from './engine-profiles';

export type BrandKey =
  | 'antigravity'
  | 'codex'
  | 'openai'
  | 'claudecode'
  | 'claude'
  | 'gemini'
  | 'deepseek'
  | 'qwen'
  | 'kimi'
  | 'zhipu'
  | 'zai'
  | 'githubcopilot'
  | 'opencode'
  | 'goose'
  | 'kiro'
  | 'codebuddy'
  | 'minimax'
  | 'grok'
  | 'meta'
  | 'mistral'
  | 'doubao';

interface BrandAsset {
  src: string;
  mono?: boolean;
  label: string;
}

const BRAND_ASSETS: Readonly<Record<Exclude<BrandKey, 'kimi'>, BrandAsset>> = {
  antigravity: { src: antigravityUrl, label: 'Antigravity' },
  codex: { src: codexColorUrl, label: 'Codex' },
  openai: { src: openaiUrl, mono: true, label: 'OpenAI' },
  claudecode: { src: claudeCodeColorUrl, label: 'Claude Code' },
  claude: { src: claudeColorUrl, label: 'Claude' },
  gemini: { src: geminiColorUrl, label: 'Gemini' },
  deepseek: { src: deepseekColorUrl, label: 'DeepSeek' },
  qwen: { src: qwenColorUrl, label: 'Qwen' },
  zhipu: { src: zhipuColorUrl, label: 'GLM / Zhipu' },
  zai: { src: zaiUrl, mono: true, label: 'ZCode' },
  githubcopilot: { src: githubCopilotUrl, mono: true, label: 'GitHub Copilot' },
  opencode: { src: opencodeUrl, mono: true, label: 'OpenCode' },
  goose: { src: gooseUrl, mono: true, label: 'Goose' },
  kiro: { src: kiroColorUrl, label: 'Kiro' },
  codebuddy: { src: codebuddyColorUrl, label: 'CodeBuddy' },
  minimax: { src: minimaxColorUrl, label: 'MiniMax' },
  grok: { src: grokUrl, mono: true, label: 'Grok' },
  meta: { src: metaColorUrl, label: 'Meta' },
  mistral: { src: mistralColorUrl, label: 'Mistral' },
  doubao: { src: doubaoColorUrl, label: 'Doubao' },
};

/**
 * Resolves the official software brand key for a CLI engine instance.
 * All AGY instances / isolated accounts uniformly use the Antigravity icon.
 */
export function resolveEngineBrandKey(kind?: string | null, id?: string | null): BrandKey | null {
  const k = (kind ?? '').trim().toLowerCase();
  const i = (id ?? '').trim().toLowerCase();

  if (k === 'agy' || k === 'antigravity' || /(?:^|[-_:.])agy(?:[-_:.]|$)/.test(i) || i.includes('antigravity')) {
    return 'antigravity';
  }
  const map: Record<string, BrandKey> = {
    codex: 'codex',
    claude: 'claudecode',
    gemini: 'gemini',
    deepseekharness: 'deepseek',
    deepseek: 'deepseek',
    dsh: 'deepseek',
    kimicode: 'kimi',
    kimi: 'kimi',
    qwen: 'qwen',
    opencode: 'opencode',
    copilot: 'githubcopilot',
    zcode: 'zai',
    codebuddy: 'codebuddy',
    goose: 'goose',
    kiro: 'kiro',
  };
  if (k && map[k]) return map[k];
  if (/^(?:codex)(?:[-_:.]|$)/.test(i)) return 'codex';
  if (/^(?:claude)(?:[-_:.]|$)/.test(i)) return 'claudecode';
  if (/^(?:deepseekharness|deepseek|dsh)(?:[-_:.]|$)/.test(i)) return 'deepseek';
  if (/^(?:zcode)(?:[-_:.]|$)/.test(i)) return 'zai';
  if (/^(?:kimicode|kimi)(?:[-_:.]|$)/.test(i)) return 'kimi';
  if (/^(?:codebuddy)(?:[-_:.]|$)/.test(i)) return 'codebuddy';
  if (/^(?:gemini)(?:[-_:.]|$)/.test(i)) return 'gemini';
  if (/^(?:opencode)(?:[-_:.]|$)/.test(i)) return 'opencode';
  if (/^(?:qwen)(?:[-_:.]|$)/.test(i)) return 'qwen';
  if (/^(?:copilot)(?:[-_:.]|$)/.test(i)) return 'githubcopilot';
  if (/^(?:goose)(?:[-_:.]|$)/.test(i)) return 'goose';
  if (/^(?:kiro)(?:[-_:.]|$)/.test(i)) return 'kiro';
  return null;
}

/**
 * Resolves the official vendor/model logo for a model entry, falling back to its parent CLI engine logo.
 */
export function resolveModelBrandKey(
  model?: { id?: string; displayName?: string; group?: string } | string | null,
  fallbackKind?: string | null,
  fallbackId?: string | null,
): BrandKey | null {
  const haystack = typeof model === 'string'
    ? model
    : `${model?.id ?? ''} ${model?.displayName ?? ''} ${model?.group ?? ''}`;
  const s = haystack.toLowerCase();
  if (s.trim()) {
    if (/(?:claude|anthropic|\bopus\b|\bsonnet\b|\bhaiku\b)/.test(s)) return 'claude';
    if (/(?:gemini|gemma|\bhelium\b|\bhydrogen\b|\bcarbon\b|\bargon\b|\bneon\b)/.test(s)) return 'gemini';
    if (/(?:gpt|openai|chatgpt|\bcodex\b|\bo[134](?:[-.\s]|$)|\bastra\b|\bsol\b|\bluna\b|\bterra\b)/.test(s)) return 'openai';
    if (/deepseek/.test(s)) return 'deepseek';
    if (/(?:kimi|moonshot)/.test(s)) return 'kimi';
    if (/(?:qwen|qwq|tongyi)/.test(s)) return 'qwen';
    if (/(?:\bglm\b|chatglm|zhipu|\bzai\b|z\.ai)/.test(s)) return 'zhipu';
    if (/(?:minimax|\babab\b)/.test(s)) return 'minimax';
    if (/(?:grok|\bxai\b)/.test(s)) return 'grok';
    if (/(?:llama|\bmeta\b)/.test(s)) return 'meta';
    if (/(?:mistral|codestral|devstral|pixtral)/.test(s)) return 'mistral';
    if (/(?:doubao|bytedance|\bseed-)/.test(s)) return 'doubao';
    if (/copilot/.test(s)) return 'githubcopilot';
  }
  return resolveEngineBrandKey(fallbackKind, fallbackId);
}

/**
 * Kimi retains its official #1783FF dot while adapting the glyph stroke to light/dark themes.
 */
function KimiGlyph({ size, className }: { size: number; className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      width={size}
      height={size}
      className={className ? `hm-brand-svg ${className}` : 'hm-brand-svg'}
      aria-hidden="true"
      focusable="false"
    >
      <path d="M21.846 0a1.923 1.923 0 110 3.846H20.15a.226.226 0 01-.227-.226V1.923C19.923.861 20.784 0 21.846 0z" fill="#1783FF" />
      <path d="M11.065 11.199l7.257-7.2c.137-.136.06-.41-.116-.41H14.3a.164.164 0 00-.117.051l-7.82 7.756c-.122.12-.302.013-.302-.179V3.82c0-.127-.083-.23-.185-.23H3.186c-.103 0-.186.103-.186.23V19.77c0 .128.083.23.186.23h2.69c.103 0 .186-.102.186-.23v-3.25c0-.069.025-.135.069-.178l2.424-2.406a.158.158 0 01.205-.023l6.484 4.772a7.677 7.677 0 003.453 1.283c.108.012.2-.095.2-.23v-3.06c0-.117-.07-.212-.164-.227a5.028 5.028 0 01-2.027-.807l-5.613-4.064c-.117-.078-.132-.279-.028-.381z" fill="currentColor" />
    </svg>
  );
}

export function BrandIcon({ brand, size = 16, className = '' }: { brand: BrandKey; size?: number; className?: string }) {
  if (brand === 'kimi') return <KimiGlyph size={size} className={className} />;
  const asset = BRAND_ASSETS[brand];
  return (
    <img
      src={asset.src}
      width={size}
      height={size}
      alt=""
      aria-hidden="true"
      draggable={false}
      className={`hm-brand-img${asset.mono ? ' is-mono' : ''}${className ? ' ' + className : ''}`}
    />
  );
}

export function EngineLogo({
  kind,
  id,
  size = 15,
  className = '',
}: {
  kind?: string | null;
  id?: string | null;
  size?: number;
  className?: string;
}) {
  const { icon, toneClass } = getCliEngineVisual(kind, id);
  const brand = resolveEngineBrandKey(kind, id);
  return (
    <span
      aria-hidden="true"
      className={`eng-icon ${toneClass}${brand ? ' hm-has-brand' : ''}${className ? ' ' + className : ''}`}
      data-engine={kind ?? undefined}
      data-brand={brand ?? undefined}
    >
      {brand ? <BrandIcon brand={brand} size={size} /> : <Icon name={icon} size={size} />}
    </span>
  );
}

export function ModelLogo({
  model,
  fallbackKind,
  fallbackId,
  size = 16,
  className = '',
}: {
  model?: { id?: string; displayName?: string; group?: string } | string | null;
  fallbackKind?: string | null;
  fallbackId?: string | null;
  size?: number;
  className?: string;
}) {
  const brand = resolveModelBrandKey(model, fallbackKind, fallbackId);
  if (!brand) return <Icon name="spark" size={size} className={className} />;
  return (
    <span className={`hm-model-logo${className ? ' ' + className : ''}`} aria-hidden="true" data-brand={brand}>
      <BrandIcon brand={brand} size={size} />
    </span>
  );
}

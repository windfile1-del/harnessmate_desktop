import type { HarnessKind, HarnessPresentationMeta } from '@harnessmate/protocol';
import { useId } from 'react';
import { getHarnessMeta } from '../lib/harness-meta';

export type BrandKind =
  | 'codex'
  | 'gpt'
  | 'agy'
  | 'gemini'
  | 'claude'
  | 'deepseek'
  | 'zcode'
  | 'kimi'
  | 'codebuddy'
  | 'opencode'
  | 'qwen'
  | 'copilot'
  | 'goose'
  | 'kiro'
  | 'acp';

export function inferBrandKind(opts: {
  model?: string | null;
  harnessKind?: HarnessKind | string | null;
  label?: string | null;
  harnessId?: string | null;
}): BrandKind {
  const modelText = (opts.model ?? '').toLowerCase();
  const labelText = `${opts.label ?? ''} ${opts.harnessId ?? ''}`.toLowerCase();

  // Check explicit model family first so multi-model harnesses show the exact model icon
  if (modelText) {
    if (modelText.includes('gemini') || modelText.includes('hydrogen')) return 'gemini';
    if (modelText.includes('claude') || modelText.includes('sonnet') || modelText.includes('opus') || modelText.includes('haiku')) return 'claude';
    if (modelText.includes('codex')) return 'codex';
    if (modelText.includes('deepseek')) return 'deepseek';
    if (/(^|[\s/_-])glm/.test(modelText) || modelText.includes('zhipu')) return 'zcode';
    if (modelText.includes('kimi') || modelText.includes('moonshot')) return 'kimi';
    if (modelText.includes('hunyuan') || modelText.includes('codebuddy')) return 'codebuddy';
    if (modelText.includes('qwen') || modelText.includes('qwq')) return 'qwen';
    if (/(^|[\s/_-])(gpt|o1|o3|o4|chatgpt|openai)/.test(modelText)) return 'gpt';
  }

  // Check explicit display label / instance name
  if (labelText.includes('gemini')) return 'gemini';
  if (labelText.includes('opencode')) return 'opencode';
  if (labelText.includes('qwen')) return 'qwen';
  if (labelText.includes('copilot')) return 'copilot';
  if (labelText.includes('goose')) return 'goose';
  if (labelText.includes('kiro')) return 'kiro';
  if (labelText.includes('codex')) return 'codex';
  if (/(^|[\s/_-])(gpt|openai|chatgpt)/.test(labelText)) return 'gpt';
  if (labelText.includes('claude') || labelText.includes('anthropic')) return 'claude';
  if (labelText.includes('agy') || labelText.includes('antigravity')) return 'agy';
  if (labelText.includes('deepseek') || /(^|[\s/_-])dsh($|[\s/_-])/.test(labelText)) return 'deepseek';
  if (labelText.includes('zcode') || /(^|[\s/_-])glm/.test(labelText)) return 'zcode';
  if (labelText.includes('kimi') || labelText.includes('moonshot')) return 'kimi';
  if (labelText.includes('codebuddy') || labelText.includes('hunyuan')) return 'codebuddy';

  // Fall back to harnessKind
  if (opts.harnessKind === 'codex') return 'codex';
  if (opts.harnessKind === 'claude') return 'claude';
  if (opts.harnessKind === 'agy') return 'agy';
  if (opts.harnessKind === 'gemini') return 'gemini';
  if (opts.harnessKind === 'opencode') return 'opencode';
  if (opts.harnessKind === 'qwen') return 'qwen';
  if (opts.harnessKind === 'copilot') return 'copilot';
  if (opts.harnessKind === 'goose') return 'goose';
  if (opts.harnessKind === 'kiro') return 'kiro';
  if (opts.harnessKind === 'deepseekharness' || opts.harnessKind === 'deepseek') return 'deepseek';
  if (opts.harnessKind === 'zcode') return 'zcode';
  if (opts.harnessKind === 'kimicode') return 'kimi';
  if (opts.harnessKind === 'codebuddy') return 'codebuddy';
  return 'acp';
}

export function BrandIcon({
  brand,
  size = 14,
  className = '',
}: {
  brand: BrandKind;
  size?: number;
  className?: string;
}) {
  const uid = useId().replace(/:/g, '');
  switch (brand) {
    case 'gemini':
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 24 24"
          fill="none"
          className={`shrink-0 ${className}`}
          aria-hidden="true"
          data-brand-icon="gemini"
        >
          <defs>
            <linearGradient id={`gm-${uid}`} x1="3" y1="3" x2="21" y2="21" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stopColor="#4285F4" />
              <stop offset="52%" stopColor="#8B5CF6" />
              <stop offset="100%" stopColor="#38BDF8" />
            </linearGradient>
          </defs>
          <path
            d="M12 2C12.35 7.45 16.55 11.65 22 12C16.55 12.35 12.35 16.55 12 22C11.65 16.55 7.45 12.35 2 12C7.45 11.65 11.65 7.45 12 2Z"
            fill={`url(#gm-${uid})`}
          />
          <circle cx="18.2" cy="5.8" r="1.4" fill="#67E8F9" />
        </svg>
      );

    case 'codex':
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 24 24"
          fill="none"
          className={`shrink-0 ${className}`}
          aria-hidden="true"
          data-brand-icon="codex"
        >
          <defs>
            <linearGradient id={`cx-${uid}`} x1="3" y1="2" x2="21" y2="22" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stopColor="#10B981" />
              <stop offset="100%" stopColor="#06B6D4" />
            </linearGradient>
          </defs>
          <path
            d="M12 2.2L20.4 7.05V16.95L12 21.8L3.6 16.95V7.05L12 2.2Z"
            fill={`url(#cx-${uid})`}
            fillOpacity="0.16"
            stroke={`url(#cx-${uid})`}
            strokeWidth="1.7"
            strokeLinejoin="round"
          />
          <path
            d="M8.4 9.5L11.4 12L8.4 14.5"
            stroke="#34D399"
            strokeWidth="1.9"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
          <path
            d="M12.6 14.5H16"
            stroke="#67E8F9"
            strokeWidth="1.9"
            strokeLinecap="round"
          />
        </svg>
      );

    case 'gpt':
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 24 24"
          fill="none"
          className={`shrink-0 ${className}`}
          aria-hidden="true"
          data-brand-icon="gpt"
        >
          <g stroke="#10A37F" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
            <path d="M12 3.2a4.1 4.1 0 0 1 3.7 2.3l2.6 4.5a4.1 4.1 0 0 1-.4 4.6" />
            <path d="M19.5 7.7a4.1 4.1 0 0 1-.1 4.4l-2.6 4.5a4.1 4.1 0 0 1-4.2 1.9" />
            <path d="M19.6 16.3a4.1 4.1 0 0 1-3.8 2.1h-5.2a4.1 4.1 0 0 1-3.8-2.6" />
            <path d="M12 20.8a4.1 4.1 0 0 1-3.7-2.3l-2.6-4.5a4.1 4.1 0 0 1 .4-4.6" />
            <path d="M4.5 16.3a4.1 4.1 0 0 1 .1-4.4l2.6-4.5a4.1 4.1 0 0 1 4.2-1.9" />
            <path d="M4.4 7.7a4.1 4.1 0 0 1 3.8-2.1h5.2a4.1 4.1 0 0 1 3.8 2.6" />
          </g>
          <circle cx="12" cy="12" r="2.2" fill="#10A37F" />
        </svg>
      );

    case 'agy':
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 24 24"
          fill="none"
          className={`shrink-0 ${className}`}
          aria-hidden="true"
          data-brand-icon="agy"
        >
          <defs>
            <linearGradient id={`ag-${uid}`} x1="3" y1="3" x2="21" y2="21" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stopColor="#818CF8" />
              <stop offset="55%" stopColor="#C084FC" />
              <stop offset="100%" stopColor="#F59E0B" />
            </linearGradient>
          </defs>
          <ellipse
            cx="12"
            cy="12.6"
            rx="9.2"
            ry="4.2"
            transform="rotate(-24 12 12.6)"
            stroke={`url(#ag-${uid})`}
            strokeWidth="1.65"
          />
          <path
            d="M12 3.4L16.8 16.6H14.1L12 10.6L9.9 16.6H7.2L12 3.4Z"
            fill={`url(#ag-${uid})`}
          />
          <circle cx="18.6" cy="8.2" r="1.55" fill="#FCD34D" />
        </svg>
      );

    case 'claude':
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 24 24"
          fill="none"
          className={`shrink-0 ${className}`}
          aria-hidden="true"
          data-brand-icon="claude"
        >
          <g stroke="#E07A5F" strokeWidth="2.1" strokeLinecap="round">
            <line x1="12" y1="3" x2="12" y2="8.5" />
            <line x1="12" y1="15.5" x2="12" y2="21" />
            <line x1="3.4" y1="12" x2="8.8" y2="12" />
            <line x1="15.2" y1="12" x2="20.6" y2="12" />
            <line x1="5.8" y1="5.8" x2="9.6" y2="9.6" />
            <line x1="14.4" y1="14.4" x2="18.2" y2="18.2" />
            <line x1="18.2" y1="5.8" x2="14.4" y2="9.6" />
            <line x1="9.6" y1="14.4" x2="5.8" y2="18.2" />
          </g>
          <circle cx="12" cy="12" r="2.5" fill="#F29E74" />
        </svg>
      );

    case 'deepseek':
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 24 24"
          fill="none"
          className={`shrink-0 ${className}`}
          aria-hidden="true"
          data-brand-icon="deepseek"
        >
          <defs>
            <linearGradient id={`ds-${uid}`} x1="3" y1="4" x2="21" y2="20" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stopColor="#3B82F6" />
              <stop offset="100%" stopColor="#06B6D4" />
            </linearGradient>
          </defs>
          <path
            d="M4 13.5C5.5 8.5 9.2 6 14 6.5C17.8 6.9 20 9.6 20 13C20 16.4 17 18.8 12.6 18.8C8.6 18.8 5.6 16.8 4 13.5Z"
            fill={`url(#ds-${uid})`}
            fillOpacity="0.18"
            stroke={`url(#ds-${uid})`}
            strokeWidth="1.7"
            strokeLinejoin="round"
          />
          <path
            d="M3.5 11.2L6.8 12.6L4.2 15.2"
            stroke="#38BDF8"
            strokeWidth="1.7"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
          <circle cx="15.2" cy="11.4" r="1.35" fill="#60A5FA" />
        </svg>
      );

    case 'zcode':
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 24 24"
          fill="none"
          className={`shrink-0 ${className}`}
          aria-hidden="true"
          data-brand-icon="zcode"
        >
          <defs>
            <linearGradient id={`zc-${uid}`} x1="3" y1="3" x2="21" y2="21" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stopColor="#14B8A6" />
              <stop offset="100%" stopColor="#22D3EE" />
            </linearGradient>
          </defs>
          <rect
            x="3"
            y="3"
            width="18"
            height="18"
            rx="5"
            fill={`url(#zc-${uid})`}
            fillOpacity="0.15"
            stroke={`url(#zc-${uid})`}
            strokeWidth="1.65"
          />
          <path
            d="M7.5 8.2H16.5L7.8 15.8H16.5"
            stroke="#2DD4BF"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      );

    case 'kimi':
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 24 24"
          fill="none"
          className={`shrink-0 ${className}`}
          aria-hidden="true"
          data-brand-icon="kimi"
        >
          <defs>
            <linearGradient id={`km-${uid}`} x1="4" y1="3" x2="20" y2="21" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stopColor="#0EA5E9" />
              <stop offset="100%" stopColor="#6366F1" />
            </linearGradient>
          </defs>
          <path
            d="M15.8 4.4A8.2 8.2 0 1 0 19.6 15.8A6.6 6.6 0 0 1 15.8 4.4Z"
            fill={`url(#km-${uid})`}
            fillOpacity="0.2"
            stroke={`url(#km-${uid})`}
            strokeWidth="1.7"
            strokeLinejoin="round"
          />
          <circle cx="16.8" cy="7.2" r="1.6" fill="#38BDF8" />
        </svg>
      );

    case 'codebuddy':
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 24 24"
          fill="none"
          className={`shrink-0 ${className}`}
          aria-hidden="true"
          data-brand-icon="codebuddy"
        >
          <defs>
            <linearGradient id={`cb-${uid}`} x1="3" y1="3" x2="21" y2="21" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stopColor="#2563EB" />
              <stop offset="100%" stopColor="#38BDF8" />
            </linearGradient>
          </defs>
          <rect
            x="3.2"
            y="4.2"
            width="17.6"
            height="15.6"
            rx="4.8"
            fill={`url(#cb-${uid})`}
            fillOpacity="0.16"
            stroke={`url(#cb-${uid})`}
            strokeWidth="1.65"
          />
          <path
            d="M9.4 9.5L6.8 12L9.4 14.5M14.6 9.5L17.2 12L14.6 14.5"
            stroke="#60A5FA"
            strokeWidth="1.8"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
          <circle cx="12" cy="12" r="1.25" fill="#93C5FD" />
        </svg>
      );

    case 'opencode':
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 24 24"
          fill="none"
          className={`shrink-0 ${className}`}
          aria-hidden="true"
          data-brand-icon="opencode"
        >
          <rect
            x="3.2"
            y="4"
            width="17.6"
            height="16"
            rx="4.2"
            fill="#3B5B66"
            fillOpacity="0.16"
            stroke="#3B5B66"
            strokeWidth="1.7"
          />
          <path
            d="M8 9.2L11.2 12L8 14.8M12.8 14.8H16.2"
            stroke="#3B5B66"
            strokeWidth="1.8"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      );

    case 'qwen':
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 24 24"
          fill="none"
          className={`shrink-0 ${className}`}
          aria-hidden="true"
          data-brand-icon="qwen"
        >
          <defs>
            <linearGradient id={`qw-${uid}`} x1="4" y1="3" x2="20" y2="21" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stopColor="#6D58B0" />
              <stop offset="100%" stopColor="#4F79C6" />
            </linearGradient>
          </defs>
          <polygon
            points="12,2.8 20,7.4 20,16.6 12,21.2 4,16.6 4,7.4"
            fill={`url(#qw-${uid})`}
            fillOpacity="0.16"
            stroke={`url(#qw-${uid})`}
            strokeWidth="1.7"
            strokeLinejoin="round"
          />
          <circle cx="12" cy="11.5" r="3.4" stroke={`url(#qw-${uid})`} strokeWidth="1.75" />
          <path d="M14.3 14.1L16.8 16.6" stroke={`url(#qw-${uid})`} strokeWidth="1.8" strokeLinecap="round" />
        </svg>
      );

    case 'copilot':
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 24 24"
          fill="none"
          className={`shrink-0 ${className}`}
          aria-hidden="true"
          data-brand-icon="copilot"
        >
          <path
            d="M4.5 13.2C4.5 8.8 7.8 5.5 12 5.5C16.2 5.5 19.5 8.8 19.5 13.2V16.2C19.5 17.6 18.4 18.6 17 18.6H7C5.6 18.6 4.5 17.6 4.5 16.2V13.2Z"
            fill="#2B5C78"
            fillOpacity="0.16"
            stroke="#2B5C78"
            strokeWidth="1.7"
          />
          <rect x="7.4" y="10.4" width="3.5" height="3.2" rx="1.4" fill="#2B5C78" />
          <rect x="13.1" y="10.4" width="3.5" height="3.2" rx="1.4" fill="#2B5C78" />
        </svg>
      );

    case 'goose':
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 24 24"
          fill="none"
          className={`shrink-0 ${className}`}
          aria-hidden="true"
          data-brand-icon="goose"
        >
          <circle cx="12" cy="12" r="8.8" fill="#3F6B4B" fillOpacity="0.15" stroke="#3F6B4B" strokeWidth="1.65" />
          <path
            d="M7.8 15.2C8.6 11.4 10.6 8.2 13.8 7.8C15.2 7.6 16.5 8.4 16.8 9.6C15.4 9.9 14.4 10.7 14 12.1C13.6 13.5 14.3 15 16 15.8"
            stroke="#3F6B4B"
            strokeWidth="1.8"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      );

    case 'kiro':
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 24 24"
          fill="none"
          className={`shrink-0 ${className}`}
          aria-hidden="true"
          data-brand-icon="kiro"
        >
          <rect
            x="3.5"
            y="3.5"
            width="17"
            height="17"
            rx="4.8"
            fill="#664E8A"
            fillOpacity="0.16"
            stroke="#664E8A"
            strokeWidth="1.65"
          />
          <path
            d="M8.8 7.8V16.2M15.2 7.8L10.3 12L15.4 16.2"
            stroke="#664E8A"
            strokeWidth="1.9"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      );

    default:
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 24 24"
          fill="none"
          className={`shrink-0 ${className}`}
          aria-hidden="true"
          data-brand-icon="acp"
        >
          <circle cx="12" cy="12" r="8" stroke="currentColor" strokeWidth="1.7" strokeOpacity="0.85" />
          <circle cx="12" cy="12" r="3" fill="currentColor" />
        </svg>
      );
  }
}

export function StarLoomCrest({ size = 26 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 32 32"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      className="shrink-0"
      aria-hidden="true"
    >
      <defs>
        <linearGradient id="sl-ring" x1="4" y1="4" x2="28" y2="28" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="var(--accent-indigo)" />
          <stop offset="100%" stopColor="var(--accent-star)" />
        </linearGradient>
      </defs>
      <rect
        x="1.5"
        y="1.5"
        width="29"
        height="29"
        rx="9"
        fill="var(--bg-elevated)"
        stroke="var(--border-strong)"
        strokeWidth="1"
      />
      <ellipse
        cx="16"
        cy="16"
        rx="10"
        ry="4.8"
        transform="rotate(-32 16 16)"
        stroke="url(#sl-ring)"
        strokeWidth="1.25"
        strokeOpacity="0.85"
      />
      <ellipse
        cx="16"
        cy="16"
        rx="10"
        ry="4.8"
        transform="rotate(32 16 16)"
        stroke="var(--accent-indigo)"
        strokeWidth="1.15"
        strokeOpacity="0.45"
      />
      <path
        d="M16 9.5L17.4 14.6L22.5 16L17.4 17.4L16 22.5L14.6 17.4L9.5 16L14.6 14.6L16 9.5Z"
        fill="var(--accent-star)"
      />
    </svg>
  );
}

export function HarnessBadge({
  kind,
  label,
  model,
  presentation,
  compact = false,
}: {
  kind: HarnessKind;
  label?: string;
  model?: string | null;
  presentation?: HarnessPresentationMeta | null;
  compact?: boolean;
}) {
  const meta = getHarnessMeta(kind, presentation);
  const brand = inferBrandKind({ harnessKind: kind, label, model });
  return (
    <span
      className={`inline-flex items-center gap-1.5 rounded-full font-medium tracking-tight ${
        compact ? 'px-2 py-0.5 text-[11px]' : 'px-2.5 py-0.5 text-[11.5px]'
      }`}
      style={{
        backgroundColor: meta.softBg,
        color: meta.accentColor,
        border: '1px solid color-mix(in srgb, currentColor 18%, transparent)',
      }}
    >
      <BrandIcon brand={brand} size={compact ? 12 : 13.5} />
      {label ?? meta.shortLabel}
    </span>
  );
}

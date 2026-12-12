import type { HarnessKind, HarnessPresentationMeta } from '@harnessmate/protocol';
import { useId } from 'react';
import { getHarnessMeta } from '../lib/harness-meta';

export type BrandKind = 'codex' | 'gpt' | 'agy' | 'gemini' | 'claude' | 'acp';

export function inferBrandKind(opts: {
  model?: string | null;
  harnessKind?: HarnessKind | string | null;
  label?: string | null;
  harnessId?: string | null;
}): BrandKind {
  const modelText = (opts.model ?? '').toLowerCase();
  const labelText = `${opts.label ?? ''} ${opts.harnessId ?? ''}`.toLowerCase();

  // Check explicit model family first so AGY running Gemini/Claude/GPT shows the exact model icon
  if (modelText) {
    if (modelText.includes('gemini') || modelText.includes('hydrogen')) return 'gemini';
    if (modelText.includes('claude') || modelText.includes('sonnet') || modelText.includes('opus') || modelText.includes('haiku')) return 'claude';
    if (modelText.includes('codex')) return 'codex';
    if (/(^|[\s/_-])(gpt|o1|o3|o4|chatgpt|openai)/.test(modelText)) return 'gpt';
  }

  // Check explicit display label / instance name (e.g., an AGY instance named "Gemini" or "GPT")
  if (labelText.includes('gemini')) return 'gemini';
  if (labelText.includes('codex')) return 'codex';
  if (/(^|[\s/_-])(gpt|openai|chatgpt)/.test(labelText)) return 'gpt';
  if (labelText.includes('claude') || labelText.includes('anthropic')) return 'claude';
  if (labelText.includes('agy') || labelText.includes('antigravity')) return 'agy';

  // Fall back to harnessKind
  if (opts.harnessKind === 'codex') return 'codex';
  if (opts.harnessKind === 'claude') return 'claude';
  if (opts.harnessKind === 'agy') return 'agy';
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

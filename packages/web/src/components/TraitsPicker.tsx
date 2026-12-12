import type { ProviderOptionDescriptor, TurnOptionValue } from '@harnessmate/protocol';
import { Check, ChevronDown, SlidersHorizontal } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';

const TRAITS_STORAGE_PREFIX = 'hm_traits_v1:';

export function sanitizeTraitValues(
  descriptors: readonly ProviderOptionDescriptor[],
  rawValues: Readonly<Record<string, TurnOptionValue | undefined>>,
): Record<string, TurnOptionValue> {
  const clean: Record<string, TurnOptionValue> = {};
  for (const desc of descriptors) {
    const candidate = rawValues[desc.key];
    if (desc.kind === 'select') {
      const validValues = new Set(desc.options.map((o) => o.value));
      if (typeof candidate === 'string' && validValues.has(candidate)) {
        clean[desc.key] = candidate;
      } else if (desc.defaultValue !== undefined && validValues.has(desc.defaultValue)) {
        clean[desc.key] = desc.defaultValue;
      }
    } else if (desc.kind === 'boolean') {
      if (typeof candidate === 'boolean') {
        clean[desc.key] = candidate;
      } else if (typeof desc.defaultValue === 'boolean') {
        clean[desc.key] = desc.defaultValue;
      }
    } else if (desc.kind === 'number') {
      const num =
        typeof candidate === 'number' && Number.isFinite(candidate)
          ? candidate
          : typeof desc.defaultValue === 'number' && Number.isFinite(desc.defaultValue)
            ? desc.defaultValue
            : undefined;
      if (num !== undefined) {
        let clamped = num;
        if (desc.min !== undefined) clamped = Math.max(desc.min, clamped);
        if (desc.max !== undefined) clamped = Math.min(desc.max, clamped);
        clean[desc.key] = clamped;
      }
    }
  }
  return clean;
}

export function loadSavedTraitValues(scopeKey: string): Record<string, TurnOptionValue> {
  try {
    if (typeof localStorage === 'undefined') return {};
    const raw = localStorage.getItem(`${TRAITS_STORAGE_PREFIX}${scopeKey}`);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object') return {};
    const out: Record<string, TurnOptionValue> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === 'string' || typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v))) {
        out[k] = v;
      }
    }
    return out;
  } catch {
    return {};
  }
}

export function persistTraitValues(
  scopeKey: string,
  values: Readonly<Record<string, TurnOptionValue>>,
): void {
  try {
    if (typeof localStorage === 'undefined') return;
    localStorage.setItem(`${TRAITS_STORAGE_PREFIX}${scopeKey}`, JSON.stringify(values));
  } catch {
    // ignore storage quota errors
  }
}

export interface TraitsPickerProps {
  descriptors: readonly ProviderOptionDescriptor[];
  values: Readonly<Record<string, TurnOptionValue | undefined>>;
  disabled?: boolean;
  onChange: (key: string, value: TurnOptionValue | null) => void;
}

type SelectDescriptor = Extract<ProviderOptionDescriptor, { kind: 'select' }>;

function TraitSelectPopover({
  desc,
  value,
  disabled,
  onSelect,
}: {
  desc: SelectDescriptor;
  value: string;
  disabled: boolean;
  onSelect: (next: string | null) => void;
}) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    window.addEventListener('mousedown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('mousedown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [open]);

  const activeOpt = desc.options.find((o) => o.value === value);
  const displayValue = activeOpt?.label ?? (value || '默认');

  return (
    <div ref={rootRef} className="hm-trait-picker relative inline-flex">
      <button
        type="button"
        aria-label={desc.label}
        aria-haspopup="listbox"
        aria-expanded={open}
        data-trait-key={desc.key}
        disabled={disabled}
        title={desc.description ?? desc.label}
        onClick={() => setOpen((v) => !v)}
        className="inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-lg px-2 text-[11px] font-medium text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-hover)] disabled:cursor-not-allowed disabled:opacity-50"
        style={{
          backgroundColor: open ? 'var(--bg-active)' : 'var(--bg-elevated)',
          border: `1px solid ${open ? 'var(--border-focus)' : 'var(--border-hairline)'}`,
        }}
      >
        <SlidersHorizontal size={11} className="shrink-0 text-[var(--text-muted)]" />
        <span className="max-w-[160px] truncate">
          <span className="text-[var(--text-secondary)]">{desc.label}:</span> {displayValue}
        </span>
        <ChevronDown size={11} className="shrink-0 text-[var(--text-muted)]" />
      </button>

      {open && (
        <div
          role="listbox"
          aria-label={desc.label}
          className="hm-trait-picker-popup animate-fade-up absolute bottom-full left-0 z-50 mb-1.5 min-w-[200px] max-w-[260px] overflow-hidden rounded-xl p-1"
          style={{
            backgroundColor: 'var(--bg-surface-solid)',
            border: '1px solid var(--border-strong)',
            boxShadow: 'var(--shadow-float)',
          }}
        >
          <div
            className="px-2.5 py-1 text-[10px] font-semibold tracking-wide text-[var(--text-muted)]"
            style={{ borderBottom: '1px solid var(--border-hairline)' }}
          >
            {desc.label}
          </div>
          <div className="mt-1 max-h-[220px] space-y-0.5 overflow-y-auto">
            {!desc.defaultValue && (
              <button
                type="button"
                role="option"
                aria-selected={!value}
                onClick={() => {
                  onSelect(null);
                  setOpen(false);
                }}
                className="flex w-full cursor-pointer items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-[11.5px] transition-colors hover:bg-[var(--bg-hover)]"
                style={{
                  backgroundColor: !value ? 'var(--bg-active)' : 'transparent',
                  color: !value ? 'var(--accent-indigo)' : 'var(--text-primary)',
                }}
              >
                <span className="truncate">默认</span>
                {!value && <Check size={12} className="shrink-0" />}
              </button>
            )}
            {desc.options.map((opt) => {
              const selected = opt.value === value;
              return (
                <button
                  key={opt.value}
                  type="button"
                  role="option"
                  aria-selected={selected}
                  title={opt.description}
                  onClick={() => {
                    onSelect(opt.value);
                    setOpen(false);
                  }}
                  className="flex w-full cursor-pointer items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-[11.5px] transition-colors hover:bg-[var(--bg-hover)]"
                  style={{
                    backgroundColor: selected ? 'var(--bg-active)' : 'transparent',
                    color: selected ? 'var(--accent-indigo)' : 'var(--text-primary)',
                  }}
                >
                  <span className="min-w-0">
                    <span className="block truncate font-medium">{opt.label}</span>
                    {opt.description && (
                      <span className="block truncate text-[10px] text-[var(--text-muted)]">
                        {opt.description}
                      </span>
                    )}
                  </span>
                  {selected && <Check size={12} className="shrink-0" />}
                </button>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}

/**
 * Purely schema-driven dynamic trait controls (`composer.traits`).
 * Zero vendor hardcoding — renders `select`, `boolean`, and `number`
 * descriptors directly from backend `ProviderOptionDescriptor[]`.
 */
export function TraitsPicker({
  descriptors,
  values,
  disabled = false,
  onChange,
}: TraitsPickerProps) {
  const sanitized = useMemo(
    () => sanitizeTraitValues(descriptors, values),
    [descriptors, values],
  );

  if (descriptors.length === 0) return null;

  return (
    <div
      className="inline-flex flex-wrap items-center gap-1"
      data-testid="traits-picker"
      aria-label="模型与引擎动态参数"
    >
      {descriptors.map((desc) => {
        const currentValue = sanitized[desc.key];

        if (desc.kind === 'select') {
          const strValue = typeof currentValue === 'string' ? currentValue : '';
          return (
            <TraitSelectPopover
              key={desc.key}
              desc={desc}
              value={strValue}
              disabled={disabled}
              onSelect={(next) => onChange(desc.key, next)}
            />
          );
        }

        if (desc.kind === 'boolean') {
          const checked = currentValue === true;
          return (
            <button
              key={desc.key}
              type="button"
              role="switch"
              aria-checked={checked}
              aria-label={desc.label}
              data-trait-key={desc.key}
              disabled={disabled}
              title={desc.description ?? desc.label}
              onClick={() => onChange(desc.key, !checked)}
              className="inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-lg px-2 text-[11px] font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-50"
              style={{
                backgroundColor: checked ? 'var(--accent-indigo-soft)' : 'var(--bg-elevated)',
                color: checked ? 'var(--accent-indigo)' : 'var(--text-secondary)',
                border: `1px solid ${checked ? 'var(--border-focus)' : 'var(--border-hairline)'}`,
              }}
            >
              <span
                className="h-1.5 w-1.5 rounded-full"
                style={{
                  backgroundColor: checked ? 'var(--accent-indigo)' : 'var(--text-muted)',
                }}
              />
              <span>{desc.label}</span>
            </button>
          );
        }

        // number descriptor
        const numVal = typeof currentValue === 'number' ? currentValue : desc.defaultValue ?? desc.min ?? 0;
        return (
          <label
            key={desc.key}
            title={desc.description ?? desc.label}
            className="inline-flex h-7 items-center gap-1.5 rounded-lg px-2 text-[11px] text-[var(--text-secondary)]"
            style={{
              backgroundColor: 'var(--bg-elevated)',
              border: '1px solid var(--border-hairline)',
            }}
          >
            <span className="truncate">{desc.label}</span>
            <input
              type="number"
              aria-label={desc.label}
              data-trait-key={desc.key}
              value={numVal}
              min={desc.min}
              max={desc.max}
              step={desc.step ?? 1}
              disabled={disabled}
              onChange={(e) => {
                const parsed = Number(e.target.value);
                if (Number.isFinite(parsed)) {
                  onChange(desc.key, parsed);
                }
              }}
              className="font-mono-code w-16 rounded bg-[var(--bg-surface)] px-1.5 py-0.5 text-[11px] text-[var(--text-primary)] focus:outline-none disabled:opacity-50"
            />
          </label>
        );
      })}
    </div>
  );
}

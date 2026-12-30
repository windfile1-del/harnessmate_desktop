import { useId } from 'react';
import type { DeskApp } from './desk-types';
import {
  canEditTurnOptions,
  getNumberOptionBounds,
  getNumberTurnOptionDescriptors,
  stepNumberOption,
  validateNumberOption,
  type NumberTurnOptionDescriptor,
} from './turn-options';

const turnOptionsCss = `
.v10-root .hm-turn-opts {
  display: inline-flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  min-width: 0;
}
.v10-root .hm-turn-opt-pill {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 30px;
  min-height: 30px;
  padding: 0 5px 0 8px;
  border-radius: 7px;
  border: 1px solid var(--line);
  background: var(--card);
  color: var(--ink);
  font: 600 11.5px/1 var(--ui);
  transition: border-color .14s ease, background-color .14s ease;
}
.v10-root .hm-turn-opt-pill:focus-within {
  border-color: var(--accent);
  box-shadow: 0 0 0 2px color-mix(in srgb, var(--accent) 18%, transparent);
}
.v10-root .hm-turn-opt-pill[data-invalid=true] {
  border-color: var(--bad);
  background: color-mix(in srgb, var(--bad-bg) 55%, var(--card));
}
.v10-root .hm-turn-opt-pill[data-disabled=true] {
  opacity: .62;
  background: var(--soft);
}
.v10-root .hm-turn-opt-label {
  color: var(--muted);
  font-size: 11px;
  font-weight: 600;
  white-space: nowrap;
  user-select: none;
}
.v10-root .hm-turn-opt-stepper {
  display: inline-flex;
  align-items: center;
  gap: 2px;
}
.v10-root .hm-turn-opt-step {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 20px;
  height: 20px;
  padding: 0;
  border: 0;
  border-radius: 5px;
  background: transparent;
  color: var(--muted);
  font: 650 13px/1 var(--ui);
  cursor: pointer;
}
.v10-root .hm-turn-opt-step:hover:not(:disabled) {
  background: var(--accent-soft);
  color: var(--accent-ink);
}
.v10-root .hm-turn-opt-step:disabled {
  opacity: .38;
  cursor: not-allowed;
}
.v10-root .hm-turn-opt-input {
  width: 34px;
  height: 20px;
  padding: 0 2px;
  border: 0;
  border-radius: 4px;
  background: transparent;
  color: var(--ink);
  font: 650 12px/1 var(--mono);
  font-variant-numeric: tabular-nums;
  text-align: center;
  appearance: textfield;
  -moz-appearance: textfield;
}
.v10-root .hm-turn-opt-input::-webkit-inner-spin-button,
.v10-root .hm-turn-opt-input::-webkit-outer-spin-button {
  -webkit-appearance: none;
  margin: 0;
}
.v10-root .hm-turn-opt-input:focus {
  outline: none;
}
.v10-root .hm-turn-opt-input:disabled {
  cursor: not-allowed;
}
.v10-root .hm-turn-opt-error {
  display: inline-flex;
  align-items: center;
  font: 600 11px/1.2 var(--ui);
  color: var(--bad);
  white-space: nowrap;
}
@media (max-width: 560px) {
  .v10-root .hm-turn-opt-label {
    max-width: 68px;
    overflow: hidden;
    text-overflow: ellipsis;
  }
}
`;

function NumberOptionField({
  descriptor,
  raw,
  locked,
  onChange,
}: {
  descriptor: NumberTurnOptionDescriptor;
  raw: string | number | boolean | undefined;
  locked: boolean;
  onChange: (next: string | number | undefined) => void;
}) {
  const baseId = useId();
  const inputId = `${baseId}-input`;
  const errorId = `${baseId}-error`;
  const bounds = getNumberOptionBounds(descriptor);
  const validation = validateNumberOption(descriptor, raw);
  const invalid = !validation.ok;

  const displayValue = raw !== undefined
    ? String(raw)
    : bounds.defaultValue !== undefined
      ? String(bounds.defaultValue)
      : '';

  const rangeText = bounds.min !== undefined && bounds.max !== undefined
    ? `${bounds.min}–${bounds.max}`
    : bounds.min !== undefined
      ? `≥ ${bounds.min}`
      : bounds.max !== undefined
        ? `≤ ${bounds.max}`
        : '';
  const defaultText = bounds.defaultValue !== undefined ? `默认 ${bounds.defaultValue}` : '';
  const hintParts = [descriptor.description, rangeText ? `范围 ${rangeText}` : '', defaultText].filter(Boolean);
  const hint = hintParts.join(' · ') || descriptor.label;

  const currentValid = validation.ok ? validation.value : undefined;
  const atMin = bounds.min !== undefined && currentValid !== undefined && currentValid <= bounds.min;
  const atMax = bounds.max !== undefined && currentValid !== undefined && currentValid >= bounds.max;

  const handleInputChange = (nextText: string) => {
    const trimmed = nextText.trim();
    if (!trimmed) {
      onChange('');
      return;
    }
    if (/^[+-]?\d+$/.test(trimmed)) {
      const parsed = Number(trimmed);
      if (Number.isSafeInteger(parsed)) {
        onChange(parsed);
        return;
      }
    }
    onChange(nextText);
  };

  return (
    <>
      <div
        className="hm-turn-opt-pill"
        data-option-key={descriptor.key}
        data-invalid={invalid ? 'true' : undefined}
        data-disabled={locked ? 'true' : undefined}
        title={invalid ? validation.error : `${descriptor.label}（${hint}）`}
      >
        <label htmlFor={inputId} className="hm-turn-opt-label">
          {descriptor.label}
        </label>
        <div className="hm-turn-opt-stepper">
          <button
            type="button"
            className="hm-turn-opt-step"
            data-act={`turn-opt-dec:${descriptor.key}`}
            aria-label={`减少${descriptor.label}`}
            disabled={locked || atMin}
            onClick={() => onChange(stepNumberOption(descriptor, raw, -1))}
          >
            −
          </button>
          <input
            id={inputId}
            type="number"
            inputMode={bounds.integerOnly ? 'numeric' : 'decimal'}
            className="hm-turn-opt-input"
            name={`turnOption:${descriptor.key}`}
            data-turn-option={descriptor.key}
            min={bounds.min}
            max={bounds.max}
            step={bounds.step}
            value={displayValue}
            disabled={locked}
            aria-label={descriptor.label}
            aria-invalid={invalid ? 'true' : undefined}
            aria-describedby={invalid ? errorId : undefined}
            title={invalid ? validation.error : hint}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
              }
            }}
            onChange={(e) => handleInputChange(e.currentTarget.value)}
          />
          <button
            type="button"
            className="hm-turn-opt-step"
            data-act={`turn-opt-inc:${descriptor.key}`}
            aria-label={`增加${descriptor.label}`}
            disabled={locked || atMax}
            onClick={() => onChange(stepNumberOption(descriptor, raw, 1))}
          >
            +
          </button>
        </div>
      </div>
      {invalid && (
        <span id={errorId} className="hm-turn-opt-error" role="alert">
          {validation.error}
        </span>
      )}
    </>
  );
}

export function TurnOptionsControl({
  app,
  disabled = false,
}: {
  app: DeskApp;
  disabled?: boolean;
}) {
  const session = app.session;
  if (!session) return null;
  const harness = app.harnesses.find((item) => item.id === session.harnessId);
  const descriptors = getNumberTurnOptionDescriptors(harness);
  if (descriptors.length === 0) return null;

  const locked = disabled || !canEditTurnOptions(session, app.connected);

  return (
    <>
      <style>{turnOptionsCss}</style>
      <div
        className="hm-turn-opts"
        role="group"
        aria-label="单轮控制参数"
        data-testid="v10-turn-options"
      >
        {descriptors.map((descriptor) => (
          <NumberOptionField
            key={`${session.id}:${session.harnessId}:${descriptor.key}`}
            descriptor={descriptor}
            raw={app.turnOptionDrafts?.[descriptor.key] ?? app.turnOptions?.[descriptor.key]}
            locked={locked}
            onChange={(next) => app.setTurnOption?.(descriptor.key, next)}
          />
        ))}
      </div>
    </>
  );
}

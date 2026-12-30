import type {
  Attachment,
  HarnessInfo,
  ProviderOptionDescriptor,
  Session,
  TerminalContextChip,
  TurnOptionValue,
} from '@harnessmate/protocol';

export type NumberTurnOptionDescriptor = Extract<ProviderOptionDescriptor, { kind: 'number' }>;
export type SelectTurnOptionDescriptor = Extract<ProviderOptionDescriptor, { kind: 'select' }>;
export type TurnOptionDraftValue = TurnOptionValue | string;
export type TurnOptionDraftMap = Readonly<Record<string, TurnOptionDraftValue>>;
export type ScopedTurnOptionStore = Readonly<Record<string, Record<string, TurnOptionDraftValue>>>;

declare module './desk-types' {
  interface DeskApp {
    /** Validated turn options resolved for the active session and engine, if supported. */
    turnOptions?: Readonly<Record<string, TurnOptionValue>>;
    /** Raw draft turn-option overrides scoped to the active session and engine. */
    turnOptionDrafts?: TurnOptionDraftMap;
    /** Update a single turn option for the active session and engine. */
    setTurnOption?: (key: string, value: TurnOptionDraftValue | undefined) => void;
  }
}

export interface NumberOptionBounds {
  min?: number;
  max?: number;
  step: number;
  integerOnly: boolean;
  defaultValue?: number;
}

export type NumberOptionValidation =
  | { ok: true; value: number; min?: number; max?: number; step: number }
  | { ok: false; error: string; min?: number; max?: number; step: number };

export type TurnOptionsResolution =
  | { ok: true; turnOptions: Record<string, TurnOptionValue> | undefined }
  | { ok: false; error: string; fieldErrors: Readonly<Record<string, string>> };

const STRICT_NUMBER_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)$/;

export function turnOptionScopeKey(sessionId: string, harnessId: string): string {
  return JSON.stringify([sessionId, harnessId]);
}

export function getNumberTurnOptionDescriptors(
  harness: HarnessInfo | null | undefined,
): NumberTurnOptionDescriptor[] {
  if (!harness) return [];
  const rawList = harness.capabilitiesV2?.optionDescriptors?.length
    ? harness.capabilitiesV2.optionDescriptors
    : (harness.optionDescriptors ?? []);
  const result: NumberTurnOptionDescriptor[] = [];
  const seen = new Set<string>();
  for (const descriptor of rawList) {
    if (!descriptor || descriptor.kind !== 'number') continue;
    const key = typeof descriptor.key === 'string' ? descriptor.key.trim() : '';
    const label = typeof descriptor.label === 'string' ? descriptor.label.trim() : '';
    if (!key || !label || seen.has(key)) continue;
    seen.add(key);
    result.push({ ...descriptor, key, label });
  }
  return result;
}

const EFFORT_OPTION_KEYS = new Set(['reasoningEffort', 'reasoning_effort', 'thought_level', 'effort']);

export function getSelectTurnOptionDescriptors(
  harness: HarnessInfo | null | undefined,
): SelectTurnOptionDescriptor[] {
  if (!harness) return [];
  const rawList = harness.capabilitiesV2?.optionDescriptors?.length
    ? harness.capabilitiesV2.optionDescriptors
    : (harness.optionDescriptors ?? []);
  const result: SelectTurnOptionDescriptor[] = [];
  const seen = new Set<string>();
  for (const descriptor of rawList) {
    if (!descriptor || descriptor.kind !== 'select') continue;
    const key = typeof descriptor.key === 'string' ? descriptor.key.trim() : '';
    const label = typeof descriptor.label === 'string' ? descriptor.label.trim() : '';
    if (!key || !label || EFFORT_OPTION_KEYS.has(key) || seen.has(key)) continue;
    if (!Array.isArray(descriptor.options) || descriptor.options.length === 0) continue;
    seen.add(key);
    result.push({ ...descriptor, key, label });
  }
  return result;
}

export function getServiceTierDescriptor(
  harness: HarnessInfo | null | undefined,
): SelectTurnOptionDescriptor | undefined {
  return getSelectTurnOptionDescriptors(harness).find((d) => d.key === 'serviceTier');
}

export function getNumberOptionBounds(descriptor: NumberTurnOptionDescriptor): NumberOptionBounds {
  const min = typeof descriptor.min === 'number' && Number.isFinite(descriptor.min) ? descriptor.min : undefined;
  const max = typeof descriptor.max === 'number' && Number.isFinite(descriptor.max) ? descriptor.max : undefined;
  const step = typeof descriptor.step === 'number' && Number.isFinite(descriptor.step) && descriptor.step > 0
    ? descriptor.step
    : 1;
  const integerOnly = Number.isInteger(step);
  let defaultValue =
    typeof descriptor.defaultValue === 'number' && Number.isFinite(descriptor.defaultValue)
      ? descriptor.defaultValue
      : undefined;
  if (defaultValue !== undefined) {
    if (min !== undefined && defaultValue < min) defaultValue = min;
    if (max !== undefined && defaultValue > max) defaultValue = max;
    if (integerOnly) defaultValue = Math.round(defaultValue);
  }
  return { min, max, step, integerOnly, defaultValue };
}

function rangeHint(bounds: NumberOptionBounds): string {
  if (bounds.min !== undefined && bounds.max !== undefined) {
    return `${bounds.min}–${bounds.max}`;
  }
  if (bounds.min !== undefined) return `≥ ${bounds.min}`;
  if (bounds.max !== undefined) return `≤ ${bounds.max}`;
  return '';
}

export function validateNumberOption(
  descriptor: NumberTurnOptionDescriptor,
  raw: TurnOptionDraftValue | undefined,
): NumberOptionValidation {
  const bounds = getNumberOptionBounds(descriptor);
  const { min, max, step, integerOnly, defaultValue } = bounds;
  const candidate = raw === undefined ? defaultValue : raw;

  if (candidate === undefined) {
    const hint = rangeHint(bounds);
    return {
      ok: false,
      error: hint ? `请输入${descriptor.label}（${hint}）` : `请输入${descriptor.label}`,
      min,
      max,
      step,
    };
  }

  let parsed: number;
  if (typeof candidate === 'number') {
    parsed = candidate;
  } else if (typeof candidate === 'string') {
    const trimmed = candidate.trim();
    if (!trimmed) {
      const hint = rangeHint(bounds);
      return {
        ok: false,
        error: hint ? `请输入${descriptor.label}（${hint}）` : `请输入${descriptor.label}`,
        min,
        max,
        step,
      };
    }
    if (!STRICT_NUMBER_RE.test(trimmed)) {
      return {
        ok: false,
        error: `${descriptor.label}须为有效${integerOnly ? '整数' : '数字'}`,
        min,
        max,
        step,
      };
    }
    parsed = Number(trimmed);
  } else {
    return {
      ok: false,
      error: `${descriptor.label}须为有效${integerOnly ? '整数' : '数字'}`,
      min,
      max,
      step,
    };
  }

  if (!Number.isFinite(parsed)) {
    return {
      ok: false,
      error: `${descriptor.label}须为有效${integerOnly ? '整数' : '数字'}`,
      min,
      max,
      step,
    };
  }

  if (integerOnly && !Number.isInteger(parsed)) {
    return {
      ok: false,
      error: min !== undefined && max !== undefined
        ? `${descriptor.label}须为 ${min} 到 ${max} 的整数`
        : `${descriptor.label}须为整数`,
      min,
      max,
      step,
    };
  }

  if (min !== undefined && max !== undefined && (parsed < min || parsed > max)) {
    return {
      ok: false,
      error: `${descriptor.label}须为 ${min} 到 ${max} 的${integerOnly ? '整数' : '数值'}`,
      min,
      max,
      step,
    };
  }
  if (min !== undefined && parsed < min) {
    return { ok: false, error: `${descriptor.label}不能小于 ${min}`, min, max, step };
  }
  if (max !== undefined && parsed > max) {
    return { ok: false, error: `${descriptor.label}不能大于 ${max}`, min, max, step };
  }

  return { ok: true, value: parsed, min, max, step };
}

export function stepNumberOption(
  descriptor: NumberTurnOptionDescriptor,
  currentRaw: TurnOptionDraftValue | undefined,
  delta: -1 | 1,
): number {
  const bounds = getNumberOptionBounds(descriptor);
  const { min, max, step, integerOnly, defaultValue } = bounds;
  const fallback = defaultValue ?? min ?? 1;

  let base: number | undefined;
  if (typeof currentRaw === 'number' && Number.isFinite(currentRaw)) {
    base = currentRaw;
  } else if (typeof currentRaw === 'string' && STRICT_NUMBER_RE.test(currentRaw.trim())) {
    const n = Number(currentRaw.trim());
    if (Number.isFinite(n)) base = n;
  } else if (currentRaw === undefined) {
    base = fallback;
  }

  if (base === undefined) {
    return fallback;
  }

  let next: number;
  if (min !== undefined && base < min) {
    next = min;
  } else if (max !== undefined && base > max) {
    next = max;
  } else {
    next = base + delta * step;
    if (integerOnly) {
      next = Math.round(next);
    } else {
      next = Number(next.toFixed(6));
    }
    if (min !== undefined && next < min) next = min;
    if (max !== undefined && next > max) next = max;
  }

  return integerOnly ? Math.round(next) : next;
}

export function resolveTurnOptionsForSend(
  harness: HarnessInfo | null | undefined,
  drafts: TurnOptionDraftMap | undefined,
): TurnOptionsResolution {
  const numberDescriptors = getNumberTurnOptionDescriptors(harness);
  const selectDescriptors = getSelectTurnOptionDescriptors(harness);
  if (numberDescriptors.length === 0 && selectDescriptors.length === 0) {
    return { ok: true, turnOptions: undefined };
  }

  const resolved: Record<string, TurnOptionValue> = {};
  const fieldErrors: Record<string, string> = {};
  let firstError = '';

  for (const descriptor of numberDescriptors) {
    const raw = drafts?.[descriptor.key];
    const bounds = getNumberOptionBounds(descriptor);
    if (raw === undefined && bounds.defaultValue === undefined) {
      continue;
    }
    const validation = validateNumberOption(descriptor, raw);
    if (!validation.ok) {
      fieldErrors[descriptor.key] = validation.error;
      if (!firstError) firstError = validation.error;
    } else {
      resolved[descriptor.key] = validation.value;
    }
  }

  for (const descriptor of selectDescriptors) {
    const raw = drafts?.[descriptor.key];
    if (raw === undefined) continue;
    const candidate = String(raw).trim();
    const matched = descriptor.options.find((opt) => opt.value === candidate);
    if (!matched) {
      const msg = `${descriptor.label}选项无效`;
      fieldErrors[descriptor.key] = msg;
      if (!firstError) firstError = msg;
    } else {
      resolved[descriptor.key] = matched.value;
    }
  }

  if (firstError) {
    return { ok: false, error: firstError, fieldErrors };
  }
  return {
    ok: true,
    turnOptions: Object.keys(resolved).length > 0 ? resolved : undefined,
  };
}

export function canEditTurnOptions(
  session: Session | null | undefined,
  connected: boolean,
  sending = false,
): boolean {
  if (!session || !connected || sending) return false;
  if (session.importMode === 'mirror') return false;
  return session.status !== 'running'
    && session.status !== 'awaiting_approval'
    && session.status !== 'archived';
}

export function readScopedTurnOptionDrafts(
  store: ScopedTurnOptionStore,
  session: Pick<Session, 'id' | 'harnessId'> | null | undefined,
): TurnOptionDraftMap | undefined {
  if (!session) return undefined;
  return store[turnOptionScopeKey(session.id, session.harnessId)];
}

export function setScopedTurnOption(
  store: ScopedTurnOptionStore,
  session: Session | null | undefined,
  key: string,
  value: TurnOptionDraftValue | undefined,
  connected: boolean,
  sending = false,
): ScopedTurnOptionStore {
  if (!canEditTurnOptions(session, connected, sending) || !session || !key.trim()) {
    return store;
  }
  const scope = turnOptionScopeKey(session.id, session.harnessId);
  const prevScope = store[scope] ?? {};
  const nextScope: Record<string, TurnOptionDraftValue> = { ...prevScope };
  if (value === undefined) {
    delete nextScope[key];
  } else {
    nextScope[key] = value;
  }
  return { ...store, [scope]: nextScope };
}

export function canonicalizeTurnOptions(
  turnOptions: Readonly<Record<string, TurnOptionValue>> | undefined,
): Array<[string, TurnOptionValue]> | null {
  if (!turnOptions) return null;
  const entries = Object.entries(turnOptions).sort(([a], [b]) => a.localeCompare(b));
  return entries.length > 0 ? entries : null;
}

export function buildSendFingerprint(input: {
  harnessId: string;
  text: string;
  attachmentIds: readonly string[];
  chipIds: readonly string[];
  turnOptions?: Readonly<Record<string, TurnOptionValue>>;
}): string {
  const canonicalOptions = canonicalizeTurnOptions(input.turnOptions);
  return JSON.stringify(
    canonicalOptions
      ? [input.harnessId, input.text, input.attachmentIds, input.chipIds, canonicalOptions]
      : [input.harnessId, input.text, input.attachmentIds, input.chipIds],
  );
}

export function buildSendTurnBody(input: {
  text: string;
  expectedTurnId?: string;
  attachments: readonly Attachment[];
  terminalContexts?: readonly TerminalContextChip[];
  requestId: string;
  turnOptions?: Readonly<Record<string, TurnOptionValue>>;
}): Record<string, unknown> {
  const body: Record<string, unknown> = {
    text: input.text,
    expectedTurnId: input.expectedTurnId,
    attachments: input.attachments,
    ...(input.terminalContexts?.length ? { terminalContexts: input.terminalContexts } : {}),
    requestId: input.requestId,
  };
  if (input.turnOptions && Object.keys(input.turnOptions).length > 0) {
    body.turnOptions = { ...input.turnOptions };
  }
  return body;
}

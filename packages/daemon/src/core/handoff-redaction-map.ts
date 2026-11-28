const KEY = '__HM_HANDOFF_REDACTION_MAP__';

export type HandoffRedactionSummary = {
  categories: string[];
  redactedCount: number;
};

const g = globalThis as unknown as Record<string, WeakMap<object, HandoffRedactionSummary> | undefined>;

export const handoffRedactionMap: WeakMap<object, HandoffRedactionSummary> =
  g[KEY] ?? (g[KEY] = new WeakMap<object, HandoffRedactionSummary>());

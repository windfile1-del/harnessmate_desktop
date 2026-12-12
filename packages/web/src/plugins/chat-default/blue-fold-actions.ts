import { ReasoningEffortSchema, type HarnessInfo, type ReasoningEffort, type Session } from '@harnessmate/protocol';
import { canStartHarness } from '../../lib/harness-availability';

const PRESET_STORAGE = 'hm_blue_fold_preset_v1';
const MAX_PRESETS = 24;

export type BlueFoldPreset = {
  id: string;
  name: string;
  harnessId: string;
  model: string | null;
  effort: ReasoningEffort | null;
};

export function readBlueFoldPresets(): BlueFoldPreset[] {
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(PRESET_STORAGE) ?? '[]');
    if (!Array.isArray(raw)) return [];
    return raw.filter((item): item is BlueFoldPreset =>
      Boolean(item) && typeof item.id === 'string' && typeof item.name === 'string' &&
      typeof item.harnessId === 'string' && (typeof item.model === 'string' || item.model === null) &&
      (item.effort === null || ReasoningEffortSchema.safeParse(item.effort).success),
    ).slice(0, MAX_PRESETS);
  } catch {
    return [];
  }
}

export function saveBlueFoldPresets(items: BlueFoldPreset[]): BlueFoldPreset[] {
  const next = items.slice(0, MAX_PRESETS);
  try {
    localStorage.setItem(PRESET_STORAGE, JSON.stringify(next));
  } catch {
    // Saving to local storage is optional; the current window retains the preference.
  }
  return next;
}

export function validateBlueFoldPreset(harness: HarnessInfo | undefined, preset: BlueFoldPreset): string | null {
  if (!harness || harness.id !== preset.harnessId) return '未找到保存的引擎';
  if (!canStartHarness(harness)) return '引擎尚未就绪';
  const model = harness.models.find((item) => item.id === (preset.model ?? harness.defaultModelId));
  if (preset.model !== null && !model) return '当前引擎未列出该模型';
  const efforts = model?.supportedEfforts ?? harness.capabilities.reasoningEfforts ?? [];
  if (preset.effort !== null && !efforts.includes(preset.effort)) return '当前模型不支持保存的思考档';
  return null;
}

export function sameBlueFoldPreset(session: Session, preset: BlueFoldPreset): boolean {
  return session.harnessId === preset.harnessId &&
    session.model === preset.model && session.reasoningEffort === preset.effort;
}

export type BlueFoldDraftInsertion = { before: string; appended: string };

export function prepareBlueFoldDraftInsertion(before: string, workSummary: string): BlueFoldDraftInsertion | null {
  const summary = workSummary.trim().replace(/\s+/g, ' ').slice(0, 110);
  if (!summary) return null;
  const line = `待复核：${summary}`;
  if (before.split('\n').includes(line)) return null;
  const separator = !before || before.endsWith('\n\n') ? '' : before.endsWith('\n') ? '\n' : '\n\n';
  return { before, appended: separator + line };
}

export function revertBlueFoldDraftInsertion(current: string, insertion: BlueFoldDraftInsertion): string | null {
  const prefix = insertion.before + insertion.appended;
  return current.startsWith(prefix) ? insertion.before + current.slice(prefix.length) : null;
}

import type {
  HarnessInfo,
  HarnessModelInfo,
  ReasoningEffort,
  Session,
  SideChatMode,
  SideChatRequest,
} from '@harnessmate/protocol';

export interface SideChatSelectionState {
  /** Empty string means follow the main session's active engine. */
  engine: string;
  /**
   * Empty string means:
   * - when following the main engine: inherit `session.model`
   * - when switched to another engine: use target engine default (`null`)
   */
  model: string;
  /**
   * Empty string means:
   * - when following main engine + main model: inherit `session.reasoningEffort`
   * - otherwise: use target default (`null`)
   */
  reasoningEffort: '' | ReasoningEffort;
}

export const DEFAULT_SIDE_CHAT_SELECTION: SideChatSelectionState = {
  engine: '',
  model: '',
  reasoningEffort: '',
};

export const SIDE_CHAT_QUICK_PROMPTS: ReadonlyArray<{ label: string; prompt: string }> = [
  { label: '总结当前进展', prompt: '请结合主会话近期上下文，用 3–5 条要点总结当前进展与已完成改动。' },
  { label: '解释刚才的报错', prompt: '请解释主会话中最近一次报错或阻塞的根本原因，并给出排查思路。' },
  { label: '梳理下一步风险', prompt: '基于当前进度，下一步最容易踩坑或遗漏的风险点有哪些？' },
  { label: '检查改动遗漏', prompt: '对照当前目标与近期涉及文件，还缺哪些边界情况或回归测试？' },
];

export const EFFORT_LABELS: Record<ReasoningEffort, string> = {
  none: '无推理',
  disabled: '关闭',
  low: '低 (low)',
  medium: '中 (medium)',
  high: '高 (high)',
  xhigh: '极高 (xhigh)',
  max: '最大 (max)',
  ultra: '超高 (ultra)',
};

export interface ResolvedSideChatSelection {
  mainHarnessId: string;
  effectiveHarnessId: string;
  isFollowingMainEngine: boolean;
  isFollowingMain: boolean;
  targetHarness: HarnessInfo | null;
  mainHarness: HarnessInfo | null;
  models: HarnessModelInfo[];
  effectiveModel: string | null;
  supportedEfforts: ReasoningEffort[];
  effectiveEffort: ReasoningEffort | null;
  engineDisplayName: string;
  mainEngineDisplayName: string;
  modelDisplayName: string;
  expectedMode: SideChatMode;
}

export function findHarnessById(
  harnesses: readonly HarnessInfo[],
  id: string | null | undefined,
): HarnessInfo | null {
  if (!id) return null;
  return harnesses.find((h) => h.id === id) ?? harnesses.find((h) => h.kind === id) ?? null;
}

export function resolveSideChatSelection(
  selection: SideChatSelectionState,
  session: Session | null | undefined,
  harnesses: readonly HarnessInfo[],
): ResolvedSideChatSelection {
  const mainHarnessId = session?.harnessId ?? '';
  const mainHarness = findHarnessById(harnesses, mainHarnessId);
  const effectiveHarnessId = selection.engine || mainHarnessId;
  const isFollowingMainEngine = !selection.engine || selection.engine === mainHarnessId;
  const targetHarness = findHarnessById(harnesses, effectiveHarnessId);

  const rawModels = targetHarness?.models ?? [];
  const models: HarnessModelInfo[] = [...rawModels];
  if (
    isFollowingMainEngine &&
    session?.model &&
    !models.some((m) => m.id === session.model)
  ) {
    models.unshift({
      id: session.model,
      displayName: session.model,
    });
  }

  const targetDefaultModel =
    targetHarness?.defaultModelId ?? models.find((m) => m.isDefault)?.id ?? null;

  const effectiveModel: string | null = selection.model
    ? selection.model
    : isFollowingMainEngine
      ? (session?.model ?? targetDefaultModel)
      : targetDefaultModel;

  const selectedModelInfo = effectiveModel
    ? models.find((m) => m.id === effectiveModel) ?? null
    : null;

  const supportedEfforts: ReasoningEffort[] = selectedModelInfo?.supportedEfforts?.length
    ? [...selectedModelInfo.supportedEfforts]
    : targetHarness?.capabilities.reasoningEfforts?.length
      ? [...targetHarness.capabilities.reasoningEfforts]
      : [];

  const mainModelMatches =
    isFollowingMainEngine &&
    (!selection.model || selection.model === (session?.model ?? ''));

  const inheritedEffort: ReasoningEffort | null =
    mainModelMatches &&
    session?.reasoningEffort &&
    (supportedEfforts.length === 0 || supportedEfforts.includes(session.reasoningEffort))
      ? session.reasoningEffort
      : null;

  const effectiveEffort: ReasoningEffort | null = selection.reasoningEffort
    ? supportedEfforts.length === 0 || supportedEfforts.includes(selection.reasoningEffort)
      ? selection.reasoningEffort
      : null
    : inheritedEffort;

  const isFollowingMain =
    isFollowingMainEngine &&
    (!selection.model || selection.model === (session?.model ?? '')) &&
    (!selection.reasoningEffort || selection.reasoningEffort === (session?.reasoningEffort ?? ''));

  const expectedMode: SideChatMode =
    isFollowingMain &&
    Boolean(targetHarness?.capabilitiesV2?.supportsNativeSideChat) &&
    Boolean(session?.nativeSessionId)
      ? 'native'
      : 'context_injection';

  const mainEngineDisplayName = mainHarness?.displayName ?? (mainHarnessId || '主会话引擎');
  const engineDisplayName = targetHarness?.displayName ?? (effectiveHarnessId || '当前引擎');
  const modelDisplayName = effectiveModel
    ? models.find((m) => m.id === effectiveModel)?.displayName ?? effectiveModel
    : '引擎默认模型';

  return {
    mainHarnessId,
    effectiveHarnessId,
    isFollowingMainEngine,
    isFollowingMain,
    targetHarness,
    mainHarness,
    models,
    effectiveModel,
    supportedEfforts,
    effectiveEffort,
    engineDisplayName,
    mainEngineDisplayName,
    modelDisplayName,
    expectedMode,
  };
}

export function applySideChatEngineChange(
  _prev: SideChatSelectionState,
  nextEngine: string,
  session: Session | null | undefined,
): SideChatSelectionState {
  const mainId = session?.harnessId ?? '';
  if (!nextEngine || nextEngine === mainId) {
    return { ...DEFAULT_SIDE_CHAT_SELECTION };
  }
  // Reset model & reasoningEffort cleanly on cross-engine switch so main session settings never bleed.
  return {
    engine: nextEngine,
    model: '',
    reasoningEffort: '',
  };
}

export function applySideChatModelChange(
  prev: SideChatSelectionState,
  nextModel: string,
  session: Session | null | undefined,
  harnesses: readonly HarnessInfo[],
): SideChatSelectionState {
  const nextBase: SideChatSelectionState = {
    ...prev,
    model: nextModel,
    reasoningEffort: prev.reasoningEffort,
  };
  if (!prev.reasoningEffort) {
    return nextBase;
  }
  const resolved = resolveSideChatSelection(nextBase, session, harnesses);
  if (
    resolved.supportedEfforts.length > 0 &&
    !resolved.supportedEfforts.includes(prev.reasoningEffort)
  ) {
    return { ...nextBase, reasoningEffort: '' };
  }
  return nextBase;
}

export function buildSideChatRequestPayload(
  text: string,
  selection: SideChatSelectionState,
  session: Session | null | undefined,
  harnesses: readonly HarnessInfo[],
): SideChatRequest {
  const resolved = resolveSideChatSelection(selection, session, harnesses);
  const payload: SideChatRequest = {
    text: text.trim(),
  };

  if (resolved.effectiveHarnessId) {
    payload.harnessId = resolved.effectiveHarnessId;
  }

  if (resolved.isFollowingMainEngine) {
    if (selection.model) {
      payload.model = selection.model;
    } else if (session?.model !== undefined) {
      payload.model = session.model;
    }
    if (selection.reasoningEffort) {
      payload.reasoningEffort = selection.reasoningEffort;
    } else if (selection.model && selection.model !== (session?.model ?? '')) {
      // Explicit model change on the same engine: do not silently bleed the previous model's effort.
      payload.reasoningEffort = null;
    } else if (resolved.effectiveEffort !== null) {
      payload.reasoningEffort = resolved.effectiveEffort;
    }
  } else {
    // Different engine: send explicit selected model or null (engine default), never main session model.
    payload.model = selection.model ? selection.model : null;
    payload.reasoningEffort = selection.reasoningEffort ? selection.reasoningEffort : null;
  }

  return payload;
}

export function formatSideChatModeLabel(mode?: SideChatMode): string {
  return mode === 'native' ? '原生侧聊' : '只读旁路';
}

export function resolveModelDisplayName(
  harnesses: readonly HarnessInfo[],
  harnessId: string | undefined,
  modelId: string | null | undefined,
): string | null {
  if (!modelId) return null;
  const harness = findHarnessById(harnesses, harnessId);
  return harness?.models.find((m) => m.id === modelId)?.displayName ?? modelId;
}

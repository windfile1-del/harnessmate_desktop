import type { CanonicalEvent, HarnessInfo, Session } from '@harnessmate/protocol';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BLUE_FOLD_APPEARANCE, blueFoldSurfaceProps, readBlueFoldPreference, saveBlueFoldPreference,
} from '../src/lib/blue-fold-appearance';
import {
  BlueFoldContextSummary, BlueFoldNow,
} from '../src/plugins/chat-default/BlueFoldPresentation';
import {
  prepareBlueFoldDraftInsertion, revertBlueFoldDraftInsertion,
  readBlueFoldPresets, saveBlueFoldPresets, validateBlueFoldPreset, type BlueFoldPreset,
} from '../src/plugins/chat-default/blue-fold-actions';
import { resolveBlueFoldContextMeter } from '../src/plugins/chat-default/blue-fold-context';

const session = {
  id: 'a', harnessId: 'codex-a', nativeSessionId: 'native-a', model: 'test-model', actualModel: 'native-model', status: 'idle',
  pendingApprovalCount: 0,
} as Session;

const snapshot = {
  harnessId: session.harnessId, nativeSessionId: session.nativeSessionId, requestedModel: session.model,
  actualModel: session.actualModel, contextTokens: 24000, modelContextWindow: 80000,
};

function event(seq: number, type: CanonicalEvent['type'], payload: CanonicalEvent['payload'], sessionId = session.id): CanonicalEvent {
  return { seq, type, sessionId, payload, turnId: 'turn-a', createdAt: seq };
}
const usageEvent = (seq: number, data: unknown = snapshot, sid = session.id, id = session.harnessId) =>
  event(seq, 'usage.updated', { harnessId: id, contextSnapshot: data, usage: { inputTokens: 98760, modelContextWindow: 100000 } }, sid);

const preset: BlueFoldPreset = { id: 'p1', name: '回归参数', harnessId: 'codex-a', model: 'test-model', effort: 'high' };
const harness = { id: session.harnessId, health: 'ready',
  defaultModelId: 'test-model', models: [{ id: 'test-model', supportedEfforts: ['high'] }],
  capabilities: { reasoningEfforts: [] } } as unknown as HarnessInfo;

afterEach(() => vi.unstubAllGlobals());

describe('blue-fold V10 uses only current native context measurements', () => {
  it('uses token occupancy and capacity from the same measured event, including genuine zero', () => {
    const events = [[usageEvent(1)], [event(2, 'message.assistant.completed', { text: 'answer' })]];
    expect(resolveBlueFoldContextMeter(session, events)).toMatchObject({
      usedTokens: 24000, maxTokens: 80000, usagePercent: 30, isEstimated: false, cacheHitRate: null,
    });
    expect(resolveBlueFoldContextMeter(session, [[usageEvent(3, { ...snapshot, contextTokens: 0 })]])?.usagePercent).toBe(0);
  });

  it('never substitutes legacy aggregate, a guessed maximum, a partial report, or an invalid number', () => {
    const bad = [null, {}, { ...snapshot, modelContextWindow: undefined }, { ...snapshot, contextTokens: NaN },
      { ...snapshot, modelContextWindow: -30 }, { ...snapshot, contextTokens: 1.2 }, { ...snapshot, contextTokens: -1 }];
    for (const invalid of bad) {
      expect(resolveBlueFoldContextMeter(session, [[usageEvent(1), usageEvent(2, invalid)]])).toBeNull();
    }
    expect(resolveBlueFoldContextMeter(session, [[event(3, 'usage.updated', {
      harnessId: session.harnessId, usage: { contextTokens: 12345, modelContextWindow: 256000 },
    })]])).toBeNull();
  });

  it('invalidates reports on switch, even back to the same harness, or on checkpoint rollback and model changes', () => {
    expect(resolveBlueFoldContextMeter({ ...session, harnessId: 'agy-b' }, [[usageEvent(1)]])).toBeNull();
    expect(resolveBlueFoldContextMeter({ ...session, nativeSessionId: 'native-2' }, [[usageEvent(1)]])).toBeNull();
    expect(resolveBlueFoldContextMeter({ ...session, model: 'test-b' }, [[usageEvent(1)]])).toBeNull();
    expect(resolveBlueFoldContextMeter({ ...session, actualModel: 'active-b' }, [[usageEvent(1)]])).toBeNull();
    for (const type of ['session.harness_switched', 'checkpoint.reverted', 'session.model_confirmed'] as const) {
      const boundary = event(2, type, { harnessId: session.harnessId, actualModel: 'new-confirmed' });
      expect(resolveBlueFoldContextMeter(session, [[usageEvent(1), boundary]])).toBeNull();
      expect(resolveBlueFoldContextMeter(session, [[usageEvent(1), boundary], [usageEvent(3)]])?.usagePercent).toBe(30);
    }
  });

  it('does not trust side data from a different session or engine or a snapshot whose envelope disagrees', () => {
    expect(resolveBlueFoldContextMeter(session, [[usageEvent(1, snapshot, 'other-session')]])).toBeNull();
    expect(resolveBlueFoldContextMeter(session, [[usageEvent(1, snapshot, session.id, 'other-engine')]])).toBeNull();
    expect(resolveBlueFoldContextMeter(session, [[usageEvent(1, { ...snapshot, harnessId: 'other-engine' })]])).toBeNull();
    expect(resolveBlueFoldContextMeter(session, [[usageEvent(1), usageEvent(2, {}, 'other'), usageEvent(3, {}, session.id, 'other-engine')]])?.usagePercent).toBe(30);
  });

  it('renders a neutral unknown indicator, verified actual percentage, and real approval/offline state', () => {
    const unknown = renderToStaticMarkup(<BlueFoldContextSummary meter={null} onOpenUsage={() => {}} />);
    expect(unknown).toContain('上下文未提供');
    expect(unknown).not.toContain('0%');
    const measured = renderToStaticMarkup(<BlueFoldContextSummary
      meter={resolveBlueFoldContextMeter(session, [[usageEvent(1)]])} onOpenUsage={() => {}} />);
    expect(measured).toContain('30%');
    expect(measured).toContain('24,000 / 80,000 tokens');
    const pending = { ...session, status: 'awaiting_approval' as const, pendingApprovalCount: 2 };
    const online = renderToStaticMarkup(<BlueFoldNow session={pending} connected syncing={false} />);
    const offline = renderToStaticMarkup(<BlueFoldNow session={pending} connected={false} syncing={false} />);
    expect(online).toContain('2 项待处理');
    expect(offline).toContain('尚未连接，草稿可继续编辑');
    expect(offline).not.toContain('2 项待处理');
  });
});

describe('blue-fold appearance, real presets and draft actions', () => {
  it('defaults to the existing appearance, persists opt-in only, and passes a visual hint without changing bindings', () => {
    const values = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
      removeItem: (key: string) => values.delete(key),
    });
    expect(readBlueFoldPreference()).toBe(false);
    expect(blueFoldSurfaceProps(false)).toBeUndefined();
    saveBlueFoldPreference(true);
    expect(readBlueFoldPreference()).toBe(true);
    expect(blueFoldSurfaceProps(true)).toEqual({ hmChatAppearance: BLUE_FOLD_APPEARANCE });
    saveBlueFoldPreference(false);
    expect(readBlueFoldPreference()).toBe(false);
  });

  it('saves only user-created parameter entries and rejects presets no longer in the verified engine catalog', () => {
    const values = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
    });
    expect(readBlueFoldPresets()).toEqual([]);
    expect(saveBlueFoldPresets([preset])).toEqual([preset]);
    expect(readBlueFoldPresets()).toEqual([preset]);
    expect(validateBlueFoldPreset(harness, preset)).toBeNull();
    expect(validateBlueFoldPreset({ ...harness, health: 'unauthenticated' }, preset)).toContain('尚未就绪');
    expect(validateBlueFoldPreset(harness, { ...preset, model: 'removed' })).toContain('未列出');
    expect(validateBlueFoldPreset(harness, { ...preset, effort: 'low' })).toContain('不支持');
  });

  it('appends a de-duplicated summary without touching existing text and safely undoes only the insertion', () => {
    const insertion = prepareBlueFoldDraftInsertion('检查边界。', '已完成 3 个步骤 · 读 2 文件');
    expect(insertion).toEqual({ before: '检查边界。', appended: '\n\n待复核：已完成 3 个步骤 · 读 2 文件' });
    if (!insertion) throw new Error('missing insertion');
    const next = insertion.before + insertion.appended;
    expect(prepareBlueFoldDraftInsertion(next, '已完成 3 个步骤 · 读 2 文件')).toBeNull();
    expect(revertBlueFoldDraftInsertion(next + '\n额外要求', insertion)).toBe('检查边界。\n额外要求');
    expect(revertBlueFoldDraftInsertion('手动改过' + next, insertion)).toBeNull();
  });
});

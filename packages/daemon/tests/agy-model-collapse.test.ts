import { describe, expect, it } from 'vitest';
import type { HarnessModelInfo } from '@harnessmate/protocol';
import { collapseAgyEffortModels } from '../src/harnesses/agy/agy-driver.js';

describe('collapseAgyEffortModels', () => {
  it('merges AGY effort-suffixed variants into base models with sorted supportedEfforts', () => {
    const raw: HarnessModelInfo[] = [
      { id: 'gemini-4-neon-high', displayName: 'Gemini 4 Neon (High)', group: 'Google Gemini', isDefault: true },
      { id: 'gemini-4-neon-xhigh', displayName: 'Gemini 4 Neon (XHigh)', group: 'Google Gemini', isDefault: false },
      { id: 'gemini-4-neon-medium', displayName: 'Gemini 4 Neon (Medium)', group: 'Google Gemini', isDefault: false },
      { id: 'gemini-4-neon-low', displayName: 'Gemini 4 Neon (Low)', group: 'Google Gemini', isDefault: false },
      { id: 'gemini-4-carbon-medium', displayName: 'Gemini 4 Carbon (Medium)', group: 'Google Gemini', isDefault: false },
      { id: 'gemini-4-carbon-high', displayName: 'Gemini 4 Carbon (High)', group: 'Google Gemini', isDefault: false },
      { id: 'gemini-4-carbon-low', displayName: 'Gemini 4 Carbon (Low)', group: 'Google Gemini', isDefault: false },
      { id: 'gemini-pro-orchestrator-neon', displayName: 'Orchestrator (Neon)', group: 'Orchestrator (Planner + Executor)', isDefault: false },
      { id: 'claude-opus-5-5-low', displayName: 'Claude Opus 5.5 (Low)', group: 'Anthropic Claude (via AGY)', isDefault: false },
      { id: 'claude-opus-5-5-medium', displayName: 'Claude Opus 5.5 (Medium)', group: 'Anthropic Claude (via AGY)', isDefault: false },
      { id: 'claude-opus-5-5-high', displayName: 'Claude Opus 5.5 (High)', group: 'Anthropic Claude (via AGY)', isDefault: false },
    ];

    const collapsed = collapseAgyEffortModels(raw);
    expect(collapsed.map((m) => m.id)).toEqual([
      'gemini-4-neon',
      'gemini-4-carbon',
      'gemini-pro-orchestrator-neon',
      'claude-opus-5-5',
    ]);

    const neon = collapsed[0]!;
    expect(neon.displayName).toBe('Gemini 4 Neon');
    expect(neon.isDefault).toBe(true);
    expect(neon.supportedEfforts).toEqual(['low', 'medium', 'high', 'xhigh']);
    expect(neon.defaultEffort).toBe('high');

    const carbon = collapsed[1]!;
    expect(carbon.displayName).toBe('Gemini 4 Carbon');
    expect(carbon.supportedEfforts).toEqual(['low', 'medium', 'high']);

    const orch = collapsed[2]!;
    expect(orch.displayName).toBe('Orchestrator (Neon)');
    expect(orch.supportedEfforts).toBeUndefined();

    const opus = collapsed[3]!;
    expect(opus.displayName).toBe('Claude Opus 5.5');
    expect(opus.supportedEfforts).toEqual(['low', 'medium', 'high']);
  });

  it('keeps singleton models intact even if their ID ends with an effort token', () => {
    const raw: HarnessModelInfo[] = [
      { id: 'gemini-4-neon', displayName: 'Gemini 4 Neon', isDefault: true },
      { id: 'gpt-oss-120b-medium', displayName: 'GPT-OSS 120B (Medium)', isDefault: false },
    ];

    const collapsed = collapseAgyEffortModels(raw);
    expect(collapsed.map((m) => m.id)).toEqual(['gemini-4-neon', 'gpt-oss-120b-medium']);
  });
});

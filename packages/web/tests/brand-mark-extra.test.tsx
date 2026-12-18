import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { BrandIcon, inferBrandKind } from '../src/components/BrandMark';

describe('BrandMark support for DeepSeek Harness, ZCode, Kimi Code, and CodeBuddy', () => {
  it('infers brand kind from harnessKind, harnessId, label, and model family', () => {
    expect(inferBrandKind({ harnessKind: 'deepseekharness' })).toBe('deepseek');
    expect(inferBrandKind({ harnessId: 'dsh-main', label: 'DSH' })).toBe('deepseek');
    expect(inferBrandKind({ model: '["deepseek-official","deepseek-v4-pro"]' })).toBe('deepseek');

    expect(inferBrandKind({ harnessKind: 'zcode' })).toBe('zcode');
    expect(inferBrandKind({ model: 'glm-5.4' })).toBe('zcode');

    expect(inferBrandKind({ harnessKind: 'kimicode' })).toBe('kimi');
    expect(inferBrandKind({ model: 'kimi-k2-thinking' })).toBe('kimi');
    expect(inferBrandKind({ model: 'moonshot-v1-auto' })).toBe('kimi');

    expect(inferBrandKind({ harnessKind: 'codebuddy' })).toBe('codebuddy');
    expect(inferBrandKind({ model: 'hunyuan-turbos-latest' })).toBe('codebuddy');

    expect(inferBrandKind({ harnessKind: 'gemini' })).toBe('gemini');
    expect(inferBrandKind({ harnessKind: 'opencode' })).toBe('opencode');
    expect(inferBrandKind({ harnessKind: 'qwen' })).toBe('qwen');
    expect(inferBrandKind({ model: 'qwen3-coder-plus' })).toBe('qwen');
    expect(inferBrandKind({ harnessKind: 'copilot' })).toBe('copilot');
    expect(inferBrandKind({ harnessKind: 'goose' })).toBe('goose');
    expect(inferBrandKind({ harnessKind: 'kiro' })).toBe('kiro');
  });

  it('renders dedicated SVG icons for all mainstream brands', () => {
    for (const brand of ['deepseek', 'zcode', 'kimi', 'codebuddy', 'gemini', 'opencode', 'qwen', 'copilot', 'goose', 'kiro'] as const) {
      const html = renderToStaticMarkup(<BrandIcon brand={brand} size={16} />);
      expect(html).toContain(`data-brand-icon="${brand}"`);
    }
  });
});

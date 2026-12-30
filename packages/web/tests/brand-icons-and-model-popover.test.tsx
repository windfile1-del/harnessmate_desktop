import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { HarnessInfo, Session, Workspace } from '@harnessmate/protocol';
import { approvedIcons } from '../src/plugins/v10-html-native/approved-icons';
import { EngineLogo, ModelLogo, resolveEngineBrandKey, resolveModelBrandKey } from '../src/plugins/v10-html-native/brand-icons';
import { ComposerControls, ComposerDialogs } from '../src/plugins/v10-html-native/Controls';
import type { DeskApp } from '../src/plugins/v10-html-native/desk-types';
import { resolveTurnOptionsForSend } from '../src/plugins/v10-html-native/turn-options';

describe('official brand icon resolution', () => {
  it('maps all AGY accounts uniformly to antigravity and each CLI engine to its real brand', () => {
    expect(resolveEngineBrandKey('agy', 'agy')).toBe('antigravity');
    expect(resolveEngineBrandKey('agy', 'jio-pro')).toBe('antigravity');
    expect(resolveEngineBrandKey('agy', 'gemini-agy')).toBe('antigravity');
    expect(resolveEngineBrandKey(undefined, 'gemini-agy')).toBe('antigravity');
    expect(resolveEngineBrandKey('codex', 'codex')).toBe('codex');
    expect(resolveEngineBrandKey('claude', 'claude')).toBe('claudecode');
    expect(resolveEngineBrandKey('gemini', 'gemini')).toBe('gemini');
    expect(resolveEngineBrandKey('deepseekharness', 'dsh')).toBe('deepseek');
    expect(resolveEngineBrandKey('kimicode', 'kimi')).toBe('kimi');
    expect(resolveEngineBrandKey('qwen', 'qwen')).toBe('qwen');
    expect(resolveEngineBrandKey('opencode', 'opencode')).toBe('opencode');
    expect(resolveEngineBrandKey('copilot', 'copilot')).toBe('githubcopilot');
    expect(resolveEngineBrandKey('zcode', 'zcode')).toBe('zai');
    expect(resolveEngineBrandKey('codebuddy', 'codebuddy')).toBe('codebuddy');
    expect(resolveEngineBrandKey('goose', 'goose')).toBe('goose');
    expect(resolveEngineBrandKey('kiro', 'kiro')).toBe('kiro');
  });

  it('maps models to official vendor icons and falls back to parent engine icon', () => {
    expect(resolveModelBrandKey({ id: 'gpt/gpt-6.2-sol', displayName: 'GPT-6.2 Sol' }, 'codex')).toBe('openai');
    expect(resolveModelBrandKey({ id: 'claude-sonnet-4-5', displayName: 'Claude Sonnet 4.5' }, 'agy')).toBe('claude');
    expect(resolveModelBrandKey({ id: 'gemini-helium', displayName: 'Gemini Helium' }, 'agy')).toBe('gemini');
    expect(resolveModelBrandKey({ id: 'deepseek-r1', displayName: 'DeepSeek R1' }, 'opencode')).toBe('deepseek');
    expect(resolveModelBrandKey({ id: 'qwen3-coder-plus', displayName: 'Qwen3 Coder' }, 'qwen')).toBe('qwen');
    expect(resolveModelBrandKey({ id: 'kimi-k2', displayName: 'Kimi K2' }, 'kimicode')).toBe('kimi');
    expect(resolveModelBrandKey({ id: 'glm-4.5', displayName: 'GLM 4.5' }, 'zcode')).toBe('zhipu');
    expect(resolveModelBrandKey({ id: 'custom-local', displayName: 'Custom Model' }, 'agy', 'jio-pro')).toBe('antigravity');

    const agyHtml = renderToStaticMarkup(<EngineLogo kind="agy" id="jio-pro" size={16} />);
    expect(agyHtml).toContain('data-brand="antigravity"');
    const kimiHtml = renderToStaticMarkup(<ModelLogo model="kimi-k2" size={16} />);
    expect(kimiHtml).toContain('data-brand="kimi"');
    expect(kimiHtml).toContain('#1783FF');
  });
});

describe('unified model and animated effort slider popover', () => {
  const workspace: Workspace = {
    id: 'ws_1',
    name: 'WS',
    rootPath: 'D:/HarnessMate/hm-test-workspace',
    isGitRepo: false,
    createdAt: 1,
    lastOpenedAt: 1,
  };
  const harness: HarnessInfo = {
    id: 'codex',
    kind: 'codex',
    displayName: 'Codex',
    health: 'ready',
    defaultModelId: 'gpt-6.3-astra',
    models: [
      { id: 'gpt-6.3-astra', displayName: 'GPT-6.3 Astra', supportedEfforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high', contextWindow: 1_048_576 },
      { id: 'claude-sonnet-4-5', displayName: 'Claude Sonnet 4.5', supportedEfforts: ['low', 'medium', 'high'] },
      { id: 'gemini-helium', displayName: 'Gemini Helium', supportedEfforts: ['medium', 'high'] },
    ],
    capabilities: { permissionModes: ['manual', 'auto'], reasoningEfforts: ['low', 'medium', 'high', 'xhigh'] } as HarnessInfo['capabilities'],
  } as HarnessInfo;
  const session: Session = {
    id: 'sess_1',
    workspaceId: 'ws_1',
    title: 'Test',
    harnessKind: 'codex',
    harnessId: 'codex',
    nativeSessionId: null,
    model: 'gpt-6.3-astra',
    actualModel: null,
    reasoningEffort: 'high',
    permissionMode: 'auto',
    status: 'idle',
    importMode: 'normal',
    pendingApprovalCount: 0,
    createdAt: 1,
    updatedAt: 1,
  } as unknown as Session;
  const baseApp = {
    connected: true,
    session,
    workspace,
    workspaces: [workspace],
    harnesses: [harness],
    events: [],
    eventsMore: false,
    draft: '',
    draftAttachments: [],
    dialog: null,
    openDialog: vi.fn(),
    closeDialog: vi.fn(),
    refresh: vi.fn(),
    notify: vi.fn(),
    api: { get: vi.fn(async () => ({})), request: vi.fn(async () => ({})) },
  } as unknown as DeskApp;

  it('keeps composer control IDs and renders merged model/effort pill with brand logos', () => {
    const html = renderToStaticMarkup(<ComposerControls app={baseApp} />);
    for (const id of ['live-engine', 'live-model', 'p8-recipes-open']) {
      expect(html).toContain(`id="${id}"`);
    }
    expect(html).not.toContain('id="live-reason"');
    expect(html).toContain('hm-live-effort-chip');
    expect(html).toContain('高');
    expect(html).toContain('data-brand="openai"');
    expect(html).toContain('data-brand="codex"');
  });

  it('renders the effort slider card and expandable model list with vendor icons', () => {
    const modelHtml = renderToStaticMarkup(
      <ComposerDialogs app={{ ...baseApp, dialog: { kind: 'model' } }} />,
    );
    expect(modelHtml).toContain('hm-unified-pop');
    expect(modelHtml).toContain('class="hm-sr-only"');
    expect(approvedIcons.refresh).toBeTruthy();
    expect(modelHtml).toContain('hm-effort-slider');
    expect(modelHtml).toContain('data-tier="high"');
    expect(modelHtml).toContain('hm-slider-stars');
    expect(modelHtml).toContain('hm-me-max-btn');
    expect(modelHtml).toContain('data-brand="openai"');
    expect(modelHtml).toContain('data-brand="claude"');
    expect(modelHtml).toContain('data-brand="gemini"');
    expect(modelHtml).toContain('选择模型');
    expect(modelHtml).toContain('恢复默认');

    const effortHtml = renderToStaticMarkup(
      <ComposerDialogs app={{ ...baseApp, dialog: { kind: 'effort' } }} />,
    );
    expect(effortHtml).toContain('hm-effort-slider');
    expect(effortHtml).toContain('aria-label="思考强度滑块"');
    // Effort-only trigger starts with model dropdown collapsed.
    expect(effortHtml).not.toContain('hm-me-dropdown');
  });

  it('renders single-column engine switch dropdown without inline model picker', () => {
    const claudeHarness: HarnessInfo = {
      ...harness,
      id: 'claude',
      kind: 'claude',
      displayName: 'Claude Code',
      health: 'ready',
    } as HarnessInfo;
    const agyHarness: HarnessInfo = {
      ...harness,
      id: 'gemini-agy',
      kind: 'agy',
      displayName: 'gemini-agy',
      health: 'ready',
    } as HarnessInfo;
    const offlineHarness: HarnessInfo = {
      ...harness,
      id: 'kimi',
      kind: 'kimicode',
      displayName: 'Kimi Code',
      health: 'unavailable',
    } as HarnessInfo;
    const engineHtml = renderToStaticMarkup(
      <ComposerDialogs
        app={{
          ...baseApp,
          harnesses: [harness, claudeHarness, agyHarness, offlineHarness],
          dialog: { kind: 'engine' },
        }}
      />,
    );
    expect(engineHtml).toContain('hm-eng-list');
    expect(engineHtml).toContain('自动使用目标引擎默认模型');
    expect(engineHtml).toContain('data-brand="claudecode"');
    expect(engineHtml).toContain('data-brand="antigravity"');
    expect(engineHtml).toContain('data-brand="kimi"');
    expect(engineHtml).not.toContain('p7-model-radio-group');
    expect(engineHtml).not.toContain('p7-mini-efforts');
  });

  it('wires lightning bolt Fast toggle to serviceTier optionDescriptor and particle speed flag', () => {
    const codexWithTier: HarnessInfo = {
      ...harness,
      optionDescriptors: [
        {
          key: 'serviceTier',
          label: 'Service Tier',
          kind: 'select',
          defaultValue: 'default',
          options: [
            { value: 'default', label: 'Standard' },
            { value: 'fast', label: 'Fast' },
          ],
        },
      ],
    } as HarnessInfo;

    const standardHtml = renderToStaticMarkup(
      <ComposerDialogs app={{ ...baseApp, harnesses: [codexWithTier], dialog: { kind: 'effort' } }} />,
    );
    expect(standardHtml).toContain('data-fast-supported="true"');
    expect(standardHtml).toContain('data-fast="false"');
    expect(standardHtml).toContain('aria-pressed="false"');

    const fastHtml = renderToStaticMarkup(
      <ComposerDialogs
        app={{
          ...baseApp,
          harnesses: [codexWithTier],
          turnOptionDrafts: { serviceTier: 'fast' },
          dialog: { kind: 'effort' },
        }}
      />,
    );
    expect(fastHtml).toContain('data-fast="true"');
    expect(fastHtml).toContain('aria-pressed="true"');

    const unsupportedHtml = renderToStaticMarkup(
      <ComposerDialogs app={{ ...baseApp, harnesses: [harness], dialog: { kind: 'effort' } }} />,
    );
    expect(unsupportedHtml).toContain('data-fast-supported="false"');
    expect(unsupportedHtml).toContain('aria-disabled="true"');

    expect(resolveTurnOptionsForSend(codexWithTier, { serviceTier: 'fast' })).toEqual({
      ok: true,
      turnOptions: { serviceTier: 'fast' },
    });
    expect(resolveTurnOptionsForSend(codexWithTier, { serviceTier: 'default' })).toEqual({
      ok: true,
      turnOptions: { serviceTier: 'default' },
    });
    expect(resolveTurnOptionsForSend(codexWithTier, { serviceTier: 'turbo' }).ok).toBe(false);
    expect(resolveTurnOptionsForSend(harness, { serviceTier: 'fast' })).toEqual({
      ok: true,
      turnOptions: undefined,
    });
  });
});

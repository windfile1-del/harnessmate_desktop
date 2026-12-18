import type { HarnessInfo, Session } from '@harnessmate/protocol';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import {
  formatCliModelFallbackLabel,
  getCliEngineProfile,
  getCliEngineVisual,
} from '../src/lib/cli-engine-profiles';
import { describeHarnessAvailability } from '../src/lib/harness-availability';
import { resolveHarnessOptionDescriptors } from '../src/lib/harness-meta';
import { ComposerControls, getActualEfforts } from '../src/plugins/v10-html-native/Controls';
import { Dashboard } from '../src/plugins/v10-html-native/Dashboard';
import { formatContextTokensShort } from '../src/plugins/v10-html-native/NativeConfigSurface';
import { ToolsPages } from '../src/plugins/v10-html-native/ToolsPages';
import type { DeskApp } from '../src/plugins/v10-html-native/desk-types';

const FOUR_HARNESSES: HarnessInfo[] = [
  {
    id: 'deepseekharness',
    kind: 'deepseekharness',
    driverId: 'deepseekharness',
    providerInstanceId: 'harness-deepseekharness',
    displayName: 'DeepSeek Harness',
    description: 'DeepSeek Harness ACP',
    protocolLabel: 'Agent Client Protocol (ACP JSON-RPC 2.0)',
    binaryPath: 'D:\\npm-global\\dsh.cmd',
    version: '0.2.1-rc.5',
    health: 'ready',
    models: [
      { id: '["deepseek-official","deepseek-v4-pro"]', displayName: 'DeepSeek V4 Pro', group: 'DeepSeek Official', isDefault: true },
    ],
    defaultModelId: '["deepseek-official","deepseek-v4-pro"]',
    optionDescriptors: [
      {
        key: 'reasoning_effort',
        label: 'Reasoning effort',
        kind: 'select',
        defaultValue: 'medium',
        options: [
          { value: 'low', label: 'Low' },
          { value: 'medium', label: 'Medium' },
          { value: 'high', label: 'High' },
        ],
      },
    ],
    capabilities: {
      streaming: true, interactiveApproval: true, reasoningEfforts: ['low', 'medium', 'high'],
      permissionModes: ['plan', 'manual', 'accept_edits', 'auto'], sessionResume: true, sessionFork: false, imageInput: true, subagents: true,
    },
  },
  {
    id: 'zcode',
    kind: 'zcode',
    driverId: 'zcode',
    providerInstanceId: 'harness-zcode',
    displayName: 'ZCode',
    description: 'ZCode GLM Agent',
    protocolLabel: 'ZCode (ACP / App-Server Stdio)',
    binaryPath: null,
    version: null,
    health: 'unavailable',
    models: [],
    capabilities: {
      streaming: true, interactiveApproval: true, reasoningEfforts: ['low', 'medium', 'high'],
      permissionModes: ['plan', 'manual', 'accept_edits', 'auto'], sessionResume: true, sessionFork: false, imageInput: true, subagents: true,
    },
  },
  {
    id: 'kimicode',
    kind: 'kimicode',
    driverId: 'kimicode',
    providerInstanceId: 'harness-kimicode',
    displayName: 'Kimi Code',
    description: 'Kimi Code CLI',
    protocolLabel: 'Agent Client Protocol (ACP JSON-RPC 2.0)',
    binaryPath: '/usr/local/bin/kimi',
    version: '1.8.0',
    health: 'unauthenticated',
    models: [],
    capabilities: {
      streaming: true, interactiveApproval: true, reasoningEfforts: ['low', 'medium', 'high'],
      permissionModes: ['plan', 'manual', 'accept_edits', 'auto'], sessionResume: true, sessionFork: false, imageInput: true, subagents: true,
    },
  },
  {
    id: 'codebuddy',
    kind: 'codebuddy',
    driverId: 'codebuddy',
    providerInstanceId: 'harness-codebuddy',
    displayName: 'CodeBuddy',
    description: 'CodeBuddy Code CLI',
    protocolLabel: 'Agent Client Protocol (ACP JSON-RPC 2.0)',
    binaryPath: '/usr/local/bin/codebuddy',
    version: '2.1.3',
    health: 'ready',
    models: [{ id: 'hunyuan-turbos-latest', displayName: 'Hunyuan TurboS', isDefault: true }],
    defaultModelId: 'hunyuan-turbos-latest',
    capabilities: {
      streaming: true, interactiveApproval: true, reasoningEfforts: ['low', 'medium', 'high'],
      permissionModes: ['plan', 'manual', 'accept_edits', 'auto'], sessionResume: true, sessionFork: false, imageInput: true, subagents: true,
    },
  },
];

function makeDeskApp(overrides: Partial<DeskApp>): DeskApp {
  return {
    route: { page: 'connect', tab: 'engines' },
    harnesses: FOUR_HARNESSES,
    sessions: [],
    workspaces: [],
    workspace: null,
    session: null,
    plugins: [],
    pinned: new Set<string>(),
    connected: true,
    tone: 'light',
    reducedMotion: false,
    events: [],
    draft: '',
    draftAttachments: [],
    eventsMore: false,
    dialog: null,
    verifiedContext: null,
    go: vi.fn(),
    openSession: vi.fn(),
    chooseWorkspace: vi.fn(),
    refresh: async () => {},
    setTone: vi.fn(),
    setReducedMotion: vi.fn(),
    openDialog: vi.fn(),
    closeDialog: vi.fn(),
    notify: vi.fn(),
    confirm: async () => true,
    attachFiles: async () => {},
    api: { get: vi.fn(), request: vi.fn(), invoke: vi.fn() },
    ...overrides,
  } as unknown as DeskApp;
}

describe('Frontend adaptation for DeepSeek Harness, ZCode, Kimi Code, and CodeBuddy', () => {
  it('provides profiles, visuals, availability hints, and tuple model label formatting', () => {
    expect(getCliEngineVisual('deepseekharness')).toEqual({
      icon: 'wave',
      toneClass: 'deepseekharness',
      displayNameFallback: 'DeepSeek Harness',
    });
    expect(getCliEngineVisual('zcode').toneClass).toBe('zcode');
    expect(getCliEngineVisual('kimicode').icon).toBe('moon');
    expect(getCliEngineVisual('codebuddy').icon).toBe('nodes');

    expect(formatCliModelFallbackLabel('["deepseek-official","deepseek-v4-pro"]')).toBe('deepseek-v4-pro');
    expect(formatCliModelFallbackLabel('glm-5.4')).toBe('glm-5.4');
    expect(formatCliModelFallbackLabel(null)).toBe('CLI 默认模型');

    expect(getCliEngineProfile(FOUR_HARNESSES[1])?.configFields.some((f) => f.key === 'transport')).toBe(true);
    expect(describeHarnessAvailability(FOUR_HARNESSES[1]).hint).toContain('zcode');
    expect(describeHarnessAvailability(FOUR_HARNESSES[2]).hint).toContain('kimi login');
  });

  it('renders colored engine cards on Connections and Dashboard for all four CLI engines', () => {
    const connectHtml = renderToStaticMarkup(<ToolsPages app={makeDeskApp({ route: { page: 'connect', tab: 'engines' } })} />);
    expect(connectHtml).toContain('eng-icon deepseekharness');
    expect(connectHtml).toContain('eng-icon zcode');
    expect(connectHtml).toContain('eng-icon kimicode');
    expect(connectHtml).toContain('eng-icon codebuddy');
    expect(connectHtml).toContain('DeepSeek V4 Pro');
    expect(connectHtml).toContain('Hunyuan TurboS');

    const dashHtml = renderToStaticMarkup(
      <Dashboard app={makeDeskApp({ route: { page: 'home' } })} draftIds={new Set()} open={vi.fn()} onNew={vi.fn()} />,
    );
    expect(dashHtml).toContain('eng-icon deepseekharness');
    expect(dashHtml).toContain('eng-icon zcode');
    expect(dashHtml).toContain('eng-icon kimicode');
    expect(dashHtml).toContain('eng-icon codebuddy');
  });

  it('renders engine-specific guidance, CLI command facts, and inline CLI config forms in EngineDetail', () => {
    const dshHtml = renderToStaticMarkup(
      <ToolsPages app={makeDeskApp({ route: { page: 'engine-detail', id: 'deepseekharness' } })} />,
    );
    expect(dshHtml).toContain('dsh --profile acp');
    expect(dshHtml).toContain('data-form="engine-cli-config"');
    expect(dshHtml).toContain('DSH Profile');
    expect(dshHtml).toContain('DSH_HOME 目录');
    expect(dshHtml).toContain('额外 --patch 路径');

    const zcodeHtml = renderToStaticMarkup(
      <ToolsPages app={makeDeskApp({ route: { page: 'engine-detail', id: 'zcode' } })} />,
    );
    expect(zcodeHtml).toContain('zcode-acp-server / zcode app-server --stdio');
    expect(zcodeHtml).toContain('连接协议模式');
    expect(zcodeHtml).toContain('自动探测（优先 ACP，回退 App-Server）');
    expect(zcodeHtml).toContain('此页不会自动安装');

    const kimiHtml = renderToStaticMarkup(
      <ToolsPages app={makeDeskApp({ route: { page: 'engine-detail', id: 'kimicode' } })} />,
    );
    expect(kimiHtml).toContain('kimi acp');
    expect(kimiHtml).toContain('kimi login');
    expect(kimiHtml).toContain('此页不读取或保存凭据');
    expect(kimiHtml).toContain('KIMI_HOME 目录');

    const cbHtml = renderToStaticMarkup(
      <ToolsPages app={makeDeskApp({ route: { page: 'engine-detail', id: 'codebuddy' } })} />,
    );
    expect(cbHtml).toContain('codebuddy --acp');
    expect(cbHtml).toContain('CODEBUDDY_CONFIG_DIR 目录');
  });

  it('formats DeepSeek tuple models cleanly and reads reasoning_effort descriptors in ComposerControls', () => {
    const dshHarnessWithoutModels: HarnessInfo = {
      ...FOUR_HARNESSES[0]!,
      models: [],
      defaultModelId: '["deepseek-official","deepseek-v4-pro"]',
    };
    const session = {
      id: 's-dsh',
      harnessId: 'deepseekharness',
      harnessKind: 'deepseekharness',
      nativeSessionId: 'dsh-1',
      model: '["deepseek-official","deepseek-v4-pro"]',
      reasoningEffort: 'high',
      status: 'idle',
    } as Session;
    expect(getActualEfforts(dshHarnessWithoutModels, session.model)).toEqual(['low', 'medium', 'high']);
    const html = renderToStaticMarkup(
      <ComposerControls app={makeDeskApp({ session, harnesses: [dshHarnessWithoutModels] })} />,
    );
    expect(html).toContain('eng-icon deepseekharness');
    expect(html).toContain('deepseek-v4-pro');
    expect(html).not.toContain('[&quot;deepseek-official&quot;');
  });

  it('normalizes ACP "off" reasoning_effort to "none", excludes duplicate model descriptor, and renders grouped models + capabilities', () => {
    const liveDshHarness: HarnessInfo = {
      ...FOUR_HARNESSES[0]!,
      models: [
        { id: '["deepseek-official","deepseek-v4-flash"]', displayName: 'deepseek-v4-flash', group: 'DeepSeek', isDefault: true },
        { id: '["deepseek-official","deepseek-v4-pro"]', displayName: 'DeepSeek-V4-Pro', group: 'DeepSeek', isDefault: false },
        { id: '["deepseek-account","deepseek-v4-pro"]', displayName: 'DeepSeek-V4-Pro', group: 'DeepSeek Account', isDefault: false },
      ],
      defaultModelId: '["deepseek-official","deepseek-v4-flash"]',
      optionDescriptors: [
        {
          key: 'model',
          label: 'Model',
          kind: 'select',
          defaultValue: '["deepseek-official","deepseek-v4-flash"]',
          options: [{ value: '["deepseek-official","deepseek-v4-flash"]', label: 'deepseek-v4-flash' }],
        },
        {
          key: 'reasoning_effort',
          label: 'Reasoning effort',
          kind: 'select',
          defaultValue: 'high',
          options: [
            { value: 'off', label: 'Off' },
            { value: 'low', label: 'Low' },
            { value: 'high', label: 'High' },
            { value: 'max', label: 'Max' },
          ],
        },
      ],
      capabilities: {
        streaming: true, interactiveApproval: true, reasoningEfforts: ['none', 'low', 'high', 'max'],
        permissionModes: ['plan', 'manual', 'accept_edits', 'auto'], sessionResume: true, sessionFork: false, imageInput: true, subagents: true,
      },
      capabilitiesV2: {
        streaming: true, interactiveApproval: true, reasoningEfforts: ['none', 'low', 'high', 'max'],
        permissionModes: ['plan', 'manual', 'accept_edits', 'auto'], sessionResume: true, sessionFork: false, imageInput: true, subagents: true,
        transport: 'acp_stdio', historyInjectionMode: 'inline', supportsNativeRollback: false, supportsActiveSteering: false,
        supportsUsageLimits: false, supportsDynamicOptions: true, nativeCommands: [], optionDescriptors: [],
      },
    };

    expect(getActualEfforts(liveDshHarness, liveDshHarness.defaultModelId)).toEqual(['none', 'low', 'high', 'max']);
    const descriptors = resolveHarnessOptionDescriptors(liveDshHarness, liveDshHarness.defaultModelId);
    expect(descriptors.map((d) => d.key)).toEqual(['reasoning_effort']);

    const detailHtml = renderToStaticMarkup(
      <ToolsPages app={makeDeskApp({ route: { page: 'engine-detail', id: 'deepseekharness' }, harnesses: [liveDshHarness] })} />,
    );
    expect(detailHtml).toContain('engine-model-chips');
    expect(detailHtml).toContain('DeepSeek Account');
    expect(detailHtml).toContain('engine-cap-pills');
    expect(detailHtml).toContain('动态配置');
    expect(detailHtml).toContain('无 · 低 · 高 · 最高');
  });

  it('supports Gemini CLI, OpenCode, Qwen Code, GitHub Copilot CLI, Goose, and Kiro CLI profiles, filters, and detail forms', () => {
    const wave2Harnesses: HarnessInfo[] = [
      { id: 'gemini', kind: 'gemini', driverId: 'gemini', providerInstanceId: 'harness-gemini', displayName: 'Gemini CLI', description: 'Gemini CLI', protocolLabel: 'ACP', binaryPath: null, version: null, health: 'unavailable', models: [], capabilities: FOUR_HARNESSES[0]!.capabilities },
      { id: 'opencode', kind: 'opencode', driverId: 'opencode', providerInstanceId: 'harness-opencode', displayName: 'OpenCode', description: 'OpenCode', protocolLabel: 'ACP', binaryPath: null, version: null, health: 'unavailable', models: [], capabilities: FOUR_HARNESSES[0]!.capabilities },
      { id: 'qwen', kind: 'qwen', driverId: 'qwen', providerInstanceId: 'harness-qwen', displayName: 'Qwen Code', description: 'Qwen Code', protocolLabel: 'ACP', binaryPath: null, version: null, health: 'unavailable', models: [], capabilities: FOUR_HARNESSES[0]!.capabilities },
      { id: 'copilot', kind: 'copilot', driverId: 'copilot', providerInstanceId: 'harness-copilot', displayName: 'GitHub Copilot CLI', description: 'Copilot', protocolLabel: 'ACP', binaryPath: null, version: null, health: 'unavailable', models: [], capabilities: FOUR_HARNESSES[0]!.capabilities },
      { id: 'goose', kind: 'goose', driverId: 'goose', providerInstanceId: 'harness-goose', displayName: 'Goose', description: 'Goose', protocolLabel: 'ACP', binaryPath: null, version: null, health: 'unavailable', models: [], capabilities: FOUR_HARNESSES[0]!.capabilities },
      { id: 'kiro', kind: 'kiro', driverId: 'kiro', providerInstanceId: 'harness-kiro', displayName: 'Kiro CLI', description: 'Kiro CLI', protocolLabel: 'ACP', binaryPath: null, version: null, health: 'unavailable', models: [], capabilities: FOUR_HARNESSES[0]!.capabilities },
    ];
    const allHarnesses = [...FOUR_HARNESSES, ...wave2Harnesses];

    const connectHtml = renderToStaticMarkup(
      <ToolsPages app={makeDeskApp({ route: { page: 'connect', tab: 'engines' }, harnesses: allHarnesses })} />,
    );
    expect(connectHtml).toContain('engine-filter-bar');
    expect(connectHtml).toContain('全部 10');
    expect(connectHtml).toContain('已就绪 2');
    expect(connectHtml).toContain('未就绪 8');
    for (const cls of ['gemini', 'opencode', 'qwen', 'copilot', 'goose', 'kiro']) {
      expect(connectHtml).toContain(`eng-icon ${cls}`);
    }

    const geminiHtml = renderToStaticMarkup(
      <ToolsPages app={makeDeskApp({ route: { page: 'engine-detail', id: 'gemini' }, harnesses: allHarnesses })} />,
    );
    expect(geminiHtml).toContain('gemini --acp');
    expect(geminiHtml).toContain('GEMINI_CLI_HOME 目录');
    expect(geminiHtml).toContain('ACP 启动参数');

    const kiroHtml = renderToStaticMarkup(
      <ToolsPages app={makeDeskApp({ route: { page: 'engine-detail', id: 'kiro' }, harnesses: allHarnesses })} />,
    );
    expect(kiroHtml).toContain('kiro-cli acp');
    expect(kiroHtml).toContain('Agent 引擎版本');
    expect(kiroHtml).toContain('KIRO_HOME 目录');

    const opencodeHtml = renderToStaticMarkup(
      <ToolsPages app={makeDeskApp({ route: { page: 'engine-detail', id: 'opencode' }, harnesses: allHarnesses })} />,
    );
    expect(opencodeHtml).toContain('opencode acp');
    expect(opencodeHtml).toContain('OPENCODE_CONFIG 文件路径');

    expect(describeHarnessAvailability(wave2Harnesses[0]!).hint).toContain('@google/gemini-cli');
    expect(describeHarnessAvailability(wave2Harnesses[3]!).hint).toContain('@github/copilot');
    expect(describeHarnessAvailability(wave2Harnesses[5]!).hint).toContain('kiro.dev');

    // Context window badge & NativeConfigSurface mount
    expect(formatContextTokensShort(1_048_576)).toBe('1M');
    expect(formatContextTokensShort(200_000)).toBe('200K');
    expect(formatContextTokensShort(131_072)).toBe('131K');

    const withCtxHarness: HarnessInfo = {
      ...FOUR_HARNESSES[0]!,
      models: [
        {
          id: '["deepseek-official","deepseek-v4-pro"]',
          displayName: 'DeepSeek V4 Pro',
          group: 'DeepSeek',
          isDefault: true,
          contextWindow: 1_048_576,
          contextWindowSource: 'catalog_default',
        },
      ],
    };
    const ctxDetailHtml = renderToStaticMarkup(
      <ToolsPages app={makeDeskApp({ route: { page: 'engine-detail', id: 'deepseekharness' }, harnesses: [withCtxHarness] })} />,
    );
    expect(ctxDetailHtml).toContain('engine-model-ctx');
    expect(ctxDetailHtml).toContain('>1M<');
    expect(ctxDetailHtml).toContain('data-section="harness-native-config"');
    expect(ctxDetailHtml).toContain('模型参数、上下文与自动压缩');
  });
});

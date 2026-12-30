import type { HarnessInfo, Session } from '@harnessmate/protocol';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { DeskApp } from '../src/plugins/v10-html-native/desk-types';
import { Room } from '../src/plugins/v10-html-native/Room';
import { TurnOptionsControl } from '../src/plugins/v10-html-native/TurnOptionsControl';
import {
  buildSendFingerprint,
  buildSendTurnBody,
  canEditTurnOptions,
  getNumberTurnOptionDescriptors,
  readScopedTurnOptionDrafts,
  resolveTurnOptionsForSend,
  setScopedTurnOption,
  stepNumberOption,
  validateNumberOption,
  type NumberTurnOptionDescriptor,
  type ScopedTurnOptionStore,
} from '../src/plugins/v10-html-native/turn-options';

const maxStepsDescriptor: NumberTurnOptionDescriptor = {
  kind: 'number',
  key: 'maxSteps',
  label: '单轮模型请求上限',
  min: 1,
  max: 40,
  defaultValue: 12,
};

function makeNumericHarness(id: string, kind = 'custom-cli', displayName = 'Generic CLI'): HarnessInfo {
  return {
    id,
    kind,
    driverId: kind,
    displayName,
    description: 'Supports numeric turn options via capabilitiesV2',
    protocolLabel: 'JSON-RPC',
    binaryPath: '/bin/cli',
    version: '0.1.0',
    health: 'ready',
    models: [{ id: 'model-a', displayName: 'Model A', isDefault: true }],
    defaultModelId: 'model-a',
    capabilities: {
      streaming: true,
      interactiveApproval: true,
      reasoningEfforts: [],
      permissionModes: ['plan', 'manual'],
      sessionResume: false,
      sessionFork: false,
      imageInput: false,
      subagents: false,
    },
    capabilitiesV2: {
      streaming: true,
      interactiveApproval: true,
      reasoningEfforts: [],
      permissionModes: ['plan', 'manual'],
      sessionResume: false,
      sessionFork: false,
      imageInput: false,
      subagents: false,
      transport: 'jsonrpc_stdio',
      historyInjectionMode: 'inline',
      supportsNativeRollback: false,
      supportsActiveSteering: false,
      supportsUsageLimits: false,
      supportsDynamicOptions: true,
      nativeCommands: [],
      optionDescriptors: [maxStepsDescriptor],
    },
  };
}

const legacyHarness: HarnessInfo = {
  id: 'legacy-codex',
  kind: 'codex',
  driverId: 'codex',
  displayName: 'Legacy Codex',
  description: 'Legacy driver without number descriptors',
  protocolLabel: 'jsonrpc',
  binaryPath: '/bin/codex',
  version: '0.100.0',
  health: 'ready',
  models: [{ id: 'gpt-5', displayName: 'GPT-5', isDefault: true }],
  defaultModelId: 'gpt-5',
  capabilities: {
    streaming: true,
    interactiveApproval: true,
    reasoningEfforts: ['low', 'high'],
    permissionModes: ['plan', 'manual', 'accept_edits', 'auto'],
    sessionResume: true,
    sessionFork: true,
    imageInput: true,
    subagents: true,
  },
  capabilitiesV2: {
    streaming: true,
    interactiveApproval: true,
    reasoningEfforts: ['low', 'high'],
    permissionModes: ['plan', 'manual', 'accept_edits', 'auto'],
    sessionResume: true,
    sessionFork: true,
    imageInput: true,
    subagents: true,
    transport: 'jsonrpc_stdio',
    historyInjectionMode: 'native_items',
    supportsNativeRollback: false,
    supportsActiveSteering: false,
    supportsUsageLimits: false,
    supportsDynamicOptions: false,
    nativeCommands: [],
    optionDescriptors: [
      {
        kind: 'select',
        key: 'serviceTier',
        label: 'Service Tier',
        defaultValue: 'default',
        options: [{ value: 'default', label: 'Standard' }],
      },
    ],
  },
};

const bareLegacyHarness: HarnessInfo = {
  ...legacyHarness,
  id: 'bare-legacy',
  capabilitiesV2: undefined,
  optionDescriptors: undefined,
};

function makeSession(overrides: Partial<Session> = {}): Session {
  return {
    id: 'sess-1',
    workspaceId: 'ws-1',
    harnessId: 'vendor-alpha',
    harnessKind: 'custom-cli',
    nativeSessionId: null,
    participatingHarnesses: ['vendor-alpha'],
    contextSyncMode: 'auto',
    cwd: 'D:/HarnessMate',
    title: 'V10 单轮控制测试',
    status: 'idle',
    model: 'model-a',
    reasoningEffort: null,
    permissionMode: 'manual',
    lastSeq: 0,
    usage: null,
    pendingApprovalCount: 0,
    createdAt: 1_000,
    updatedAt: 2_000,
    ...overrides,
  };
}

function makeMockApp(overrides: Partial<DeskApp> = {}): DeskApp {
  const session = overrides.session ?? makeSession();
  const harnessA = makeNumericHarness('vendor-alpha', 'custom-alpha', 'Alpha CLI');
  const harnessB = makeNumericHarness('vendor-beta', 'custom-beta', 'Beta CLI');
  return {
    api: {
      get: vi.fn(async () => ({}) as never),
      request: vi.fn(async () => ({}) as never),
      invoke: vi.fn(async () => ({}) as never),
    },
    route: { page: 'work', id: session.id },
    dialog: null,
    session,
    workspace: {
      id: 'ws-1',
      name: 'Demo',
      rootPath: 'D:/HarnessMate',
      isGitRepo: false,
      defaultBranch: null,
      createdAt: 1,
      updatedAt: 1,
    },
    workspaces: [],
    sessions: [session],
    harnesses: [harnessA, harnessB, legacyHarness, bareLegacyHarness],
    plugins: [],
    events: [],
    eventsLoading: false,
    eventsMore: false,
    connected: true,
    tone: 'light',
    reducedMotion: false,
    pinned: new Set(),
    draft: '检查边界条件',
    draftAttachments: [],
    verifiedContext: null,
    go: vi.fn(),
    setTone: vi.fn(),
    setReducedMotion: vi.fn(),
    openDialog: vi.fn(),
    closeDialog: vi.fn(),
    chooseWorkspace: vi.fn(),
    openSession: vi.fn(),
    refresh: vi.fn(async () => {}),
    loadMoreEvents: vi.fn(async () => {}),
    notify: vi.fn(),
    confirm: vi.fn(async () => true),
    setDraft: vi.fn(),
    appendDraft: vi.fn(),
    attachFiles: vi.fn(async () => {}),
    attachReference: vi.fn(async () => {}),
    detachFile: vi.fn(),
    sendDraft: vi.fn(async () => {}),
    interrupt: vi.fn(async () => {}),
    togglePin: vi.fn(async () => {}),
    setTurnOption: vi.fn(),
    ...overrides,
  };
}

describe('V10 turn options (capabilitiesV2.optionDescriptors)', () => {
  it('discovers number descriptors without hardcoding any vendor and ignores legacy/non-number descriptors', () => {
    const arbitrary = makeNumericHarness('third-party-1', 'third_party', 'Third Party');
    expect(getNumberTurnOptionDescriptors(arbitrary)).toEqual([maxStepsDescriptor]);
    expect(getNumberTurnOptionDescriptors(legacyHarness)).toEqual([]);
    expect(getNumberTurnOptionDescriptors(bareLegacyHarness)).toEqual([]);
    expect(getNumberTurnOptionDescriptors(undefined)).toEqual([]);
  });

  it('validates maxSteps integer bounds (1-40, default 12) and clamps stepper adjustments', () => {
    expect(validateNumberOption(maxStepsDescriptor, undefined)).toMatchObject({ ok: true, value: 12 });
    expect(validateNumberOption(maxStepsDescriptor, 1)).toMatchObject({ ok: true, value: 1 });
    expect(validateNumberOption(maxStepsDescriptor, 40)).toMatchObject({ ok: true, value: 40 });
    expect(validateNumberOption(maxStepsDescriptor, '24')).toMatchObject({ ok: true, value: 24 });

    for (const invalid of [0, 41, -1, 1.5, '3.5', '', '  ', 'abc', Number.NaN, Number.POSITIVE_INFINITY, true]) {
      const result = validateNumberOption(maxStepsDescriptor, invalid as never);
      expect(result.ok).toBe(false);
    }

    expect(stepNumberOption(maxStepsDescriptor, 12, 1)).toBe(13);
    expect(stepNumberOption(maxStepsDescriptor, 12, -1)).toBe(11);
    expect(stepNumberOption(maxStepsDescriptor, 1, -1)).toBe(1);
    expect(stepNumberOption(maxStepsDescriptor, 40, 1)).toBe(40);
    expect(stepNumberOption(maxStepsDescriptor, 99, -1)).toBe(40);
    expect(stepNumberOption(maxStepsDescriptor, 0, 1)).toBe(1);
    expect(stepNumberOption(maxStepsDescriptor, '', 1)).toBe(12);
  });

  it('writes turnOptions.maxSteps and includes it in retry fingerprint, while legacy drivers omit the field completely', () => {
    const alpha = makeNumericHarness('vendor-alpha');
    const defaultRes = resolveTurnOptionsForSend(alpha, undefined);
    expect(defaultRes).toEqual({ ok: true, turnOptions: { maxSteps: 12 } });

    const customRes = resolveTurnOptionsForSend(alpha, { maxSteps: 20 });
    expect(customRes).toEqual({ ok: true, turnOptions: { maxSteps: 20 } });

    const invalidRes = resolveTurnOptionsForSend(alpha, { maxSteps: 99 });
    expect(invalidRes.ok).toBe(false);

    const bodyDefault = buildSendTurnBody({
      text: 'run check',
      attachments: [],
      requestId: 'req-1',
      turnOptions: defaultRes.ok ? defaultRes.turnOptions : undefined,
    });
    expect(bodyDefault.turnOptions).toEqual({ maxSteps: 12 });

    const fp12 = buildSendFingerprint({
      harnessId: 'vendor-alpha',
      text: 'run check',
      attachmentIds: [],
      chipIds: [],
      turnOptions: { maxSteps: 12 },
    });
    const fp12Retry = buildSendFingerprint({
      harnessId: 'vendor-alpha',
      text: 'run check',
      attachmentIds: [],
      chipIds: [],
      turnOptions: { maxSteps: 12 },
    });
    const fp20 = buildSendFingerprint({
      harnessId: 'vendor-alpha',
      text: 'run check',
      attachmentIds: [],
      chipIds: [],
      turnOptions: { maxSteps: 20 },
    });
    expect(fp12).toBe(fp12Retry);
    expect(fp12).not.toBe(fp20);

    // Unsupported legacy drivers keep original body without turnOptions and legacy fingerprint format
    const legacyRes = resolveTurnOptionsForSend(legacyHarness, { maxSteps: 20 });
    expect(legacyRes).toEqual({ ok: true, turnOptions: undefined });
    const legacyBody = buildSendTurnBody({
      text: 'run check',
      attachments: [],
      requestId: 'req-legacy',
      turnOptions: legacyRes.ok ? legacyRes.turnOptions : undefined,
    });
    expect('turnOptions' in legacyBody).toBe(false);
    expect(
      buildSendFingerprint({
        harnessId: 'legacy-codex',
        text: 'run check',
        attachmentIds: [],
        chipIds: [],
        turnOptions: legacyRes.ok ? legacyRes.turnOptions : undefined,
      }),
    ).toBe(JSON.stringify(['legacy-codex', 'run check', [], []]));
  });

  it('isolates draft turnOptions per session and engine instance, and blocks editing while running', () => {
    const sess1Alpha = makeSession({ id: 'sess-1', harnessId: 'vendor-alpha', status: 'idle' });
    const sess2Alpha = makeSession({ id: 'sess-2', harnessId: 'vendor-alpha', status: 'idle' });
    const sess1Beta = makeSession({ id: 'sess-1', harnessId: 'vendor-beta', status: 'idle' });
    const sess1Legacy = makeSession({ id: 'sess-1', harnessId: 'legacy-codex', status: 'idle' });
    const sess1Running = makeSession({ id: 'sess-1', harnessId: 'vendor-alpha', status: 'running' });
    const sess1Awaiting = makeSession({ id: 'sess-1', harnessId: 'vendor-alpha', status: 'awaiting_approval' });
    const sess1Error = makeSession({ id: 'sess-1', harnessId: 'vendor-alpha', status: 'error' });

    let store: ScopedTurnOptionStore = {};
    store = setScopedTurnOption(store, sess1Alpha, 'maxSteps', 28, true);

    expect(readScopedTurnOptionDrafts(store, sess1Alpha)).toEqual({ maxSteps: 28 });
    // Another session on same engine does NOT inherit sess-1's draft
    expect(readScopedTurnOptionDrafts(store, sess2Alpha)).toBeUndefined();
    // Same session switched to another engine instance does NOT carry vendor-alpha's draft
    expect(readScopedTurnOptionDrafts(store, sess1Beta)).toBeUndefined();
    // Legacy engine does NOT inherit anything
    expect(readScopedTurnOptionDrafts(store, sess1Legacy)).toBeUndefined();

    // Disallow edits while running, awaiting approval, archived, mirror, disconnected, or sending
    expect(canEditTurnOptions(sess1Running, true)).toBe(false);
    expect(canEditTurnOptions(sess1Awaiting, true)).toBe(false);
    expect(canEditTurnOptions(sess1Alpha, false)).toBe(false);
    expect(canEditTurnOptions(sess1Alpha, true, true)).toBe(false);
    expect(canEditTurnOptions({ ...sess1Alpha, status: 'archived' }, true)).toBe(false);
    expect(canEditTurnOptions({ ...sess1Alpha, importMode: 'mirror' }, true)).toBe(false);
    expect(canEditTurnOptions(sess1Error, true)).toBe(true);

    const afterRunningEdit = setScopedTurnOption(store, sess1Running, 'maxSteps', 5, true);
    expect(afterRunningEdit).toBe(store);
    expect(readScopedTurnOptionDrafts(afterRunningEdit, sess1Alpha)).toEqual({ maxSteps: 28 });

    // Error state allows adjusting steps before retrying
    const afterErrorEdit = setScopedTurnOption(store, sess1Error, 'maxSteps', 16, true);
    expect(readScopedTurnOptionDrafts(afterErrorEdit, sess1Alpha)).toEqual({ maxSteps: 16 });
  });

  it('renders an accessible compact control in Room only for supporting drivers, disables during run, and blocks invalid send', () => {
    const supportedHtml = renderToStaticMarkup(
      <Room app={makeMockApp({ turnOptions: { maxSteps: 12 } })} />,
    );
    expect(supportedHtml).toContain('data-testid="v10-turn-options"');
    expect(supportedHtml).toContain('单轮模型请求上限');
    expect(supportedHtml).toContain('aria-label="单轮模型请求上限"');
    expect(supportedHtml).toContain('aria-label="减少单轮模型请求上限"');
    expect(supportedHtml).toContain('aria-label="增加单轮模型请求上限"');
    expect(supportedHtml).toContain('min="1"');
    expect(supportedHtml).toContain('max="40"');
    expect(supportedHtml).toContain('value="12"');
    expect(supportedHtml).not.toContain('aria-invalid="true"');

    // Legacy driver renders NO turn options control
    const legacyHtml = renderToStaticMarkup(
      <Room app={makeMockApp({ session: makeSession({ harnessId: 'legacy-codex', harnessKind: 'codex' }) })} />,
    );
    expect(legacyHtml).not.toContain('data-testid="v10-turn-options"');
    expect(legacyHtml).not.toContain('单轮模型请求上限');

    // Running session disables input and steppers
    const runningHtml = renderToStaticMarkup(
      <TurnOptionsControl app={makeMockApp({ session: makeSession({ status: 'running' }) })} />,
    );
    expect(runningHtml).toContain('data-disabled="true"');
    expect(runningHtml).toMatch(/<input[^>]*data-turn-option="maxSteps"[^>]*disabled=""/);
    expect(runningHtml).toMatch(/data-act="turn-opt-dec:maxSteps"[^>]*disabled=""/);
    expect(runningHtml).toMatch(/data-act="turn-opt-inc:maxSteps"[^>]*disabled=""/);

    // Invalid draft shows aria-invalid, alert feedback, and disables #send-button
    const invalidRoomHtml = renderToStaticMarkup(
      <Room app={makeMockApp({ turnOptionDrafts: { maxSteps: 45 } })} />,
    );
    expect(invalidRoomHtml).toContain('data-invalid="true"');
    expect(invalidRoomHtml).toContain('aria-invalid="true"');
    expect(invalidRoomHtml).toContain('role="alert"');
    expect(invalidRoomHtml).toContain('单轮模型请求上限须为 1 到 40 的整数');
    expect(invalidRoomHtml).toMatch(/id="send-button"[^>]*disabled=""/);
  });
});

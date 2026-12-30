import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  HarnessCapabilities,
  HarnessCapabilitiesV2,
  HarnessInfo,
  HarnessInstanceConfig,
  Session,
  SubagentRunRecord,
} from '@harnessmate/protocol';
import type { DaemonPersistedConfig } from '../src/config.js';
import {
  OrchestratorService,
  type OrchestratorHooks,
  type OrchestratorStorePort,
} from '../src/core/orchestrator-service.js';
import { HmAdapter } from '../src/harnesses/hm-adapter.js';
import { HarnessRegistry } from '../src/harnesses/registry.js';
import type {
  AdapterSessionConfig,
  AdapterSessionHandle,
  HarnessAdapter,
  NormalizedAdapterEvent,
} from '../src/harnesses/types.js';
import type { HostPluginContext } from '../src/plugin-host/runtime/lifecycle.js';
import { apply as applyHmPlugin } from '../src/plugins/bundled-entries/core.harness.hm.js';
import { createStandardDriverPlugin } from '../src/plugins/harness-driver-factory.js';
import { createModelFixture, toolStep } from '../../../scripts/hm-cli-fixture.mjs';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const sourceWorker = path.join(root, 'packages/hm-cli/src/cli.mjs');
const tmpRoot = process.platform === 'win32' ? 'D:/HarnessMate/tmp/hm-agent' : tmpdir();

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

function fixtureDir(prefix = 'hm-strict-ro-'): string {
  mkdirSync(tmpRoot, { recursive: true });
  const dir = mkdtempSync(path.join(tmpRoot, prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (cleanups.length) {
    await Promise.resolve(cleanups.pop()!()).catch(() => {});
  }
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }
});

function makeDaemonConfig(harnessInstances: HarnessInstanceConfig[] = []): DaemonPersistedConfig {
  return {
    port: 0,
    desktopId: 'test-desktop',
    desktopName: 'Test Desktop',
    localToken: '',
    lanEnabled: false,
    disabledPlugins: [],
    customAcpHarnesses: [],
    harnessInstances,
    binaryOverrides: {},
    agyProfiles: [],
    pluginConfig: {},
  };
}

function makePluginContext(opts: {
  pluginId: string;
  instanceId: string;
  registry: HarnessRegistry;
  config: DaemonPersistedConfig;
  dataDir?: string;
}): {
  ctx: HostPluginContext;
  provided: Map<string, unknown>;
} {
  const provided = new Map<string, unknown>();
  const ctx = {
    pluginId: opts.pluginId,
    instanceId: opts.instanceId,
    runId: `run-${opts.instanceId}`,
    kernel: {
      kernelDb: {},
      registry: opts.registry,
      pluginManager: {},
      config: opts.config,
      ...(opts.dataDir ? { paths: { dataDir: opts.dataDir } } : {}),
    },
    provide: vi.fn((serviceName: string, impl: unknown) => {
      provided.set(serviceName, impl);
    }),
    effect(fn: () => (() => void) | void) {
      const dispose = fn();
      if (typeof dispose === 'function') {
        cleanups.push(dispose);
      }
    },
  } as unknown as HostPluginContext;
  return { ctx, provided };
}

function createSyntheticAdapter(opts: {
  id: string;
  driverId: string;
  supportsStrictReadOnly?: unknown;
  hasOwnSupportsStrictReadOnly?: boolean;
  onCreateSession?: (cfg: AdapterSessionConfig) => void;
}): HarnessAdapter {
  const capabilities: HarnessCapabilities = {
    streaming: true,
    interactiveApproval: true,
    reasoningEfforts: [],
    permissionModes: ['plan', 'manual', 'accept_edits', 'auto'],
    sessionResume: false,
    sessionFork: false,
    imageInput: false,
    subagents: false,
  };
  const capabilitiesV2: HarnessCapabilitiesV2 = {
    ...capabilities,
    transport: 'jsonrpc_stdio',
    historyInjectionMode: 'inline',
    supportsNativeRollback: false,
    supportsActiveSteering: false,
    supportsUsageLimits: false,
    supportsDynamicOptions: false,
    supportedApprovalDecisions: ['allow_once', 'deny'],
    nativeCommands: [],
    optionDescriptors: [],
  };
  const info: HarnessInfo = {
    id: opts.id,
    kind: opts.driverId,
    driverId: opts.driverId,
    displayName: `Synthetic ${opts.id}`,
    description: 'Synthetic adapter for strictReadOnly delegation tests',
    protocolLabel: 'Synthetic',
    binaryPath: null,
    version: '0.0.1',
    health: 'ready',
    models: [{ id: 'dummy', displayName: 'dummy', isDefault: true }],
    defaultModelId: 'dummy',
    capabilities,
    capabilitiesV2,
  };
  const adapter: Record<string, unknown> = {
    id: opts.id,
    kind: opts.driverId,
    driverId: opts.driverId,
    displayName: info.displayName,
    description: info.description,
    protocolLabel: info.protocolLabel,
    capabilities,
    capabilitiesV2,
    probe: async () => info,
    createSession: async (cfg: AdapterSessionConfig): Promise<AdapterSessionHandle> => {
      opts.onCreateSession?.(cfg);
      return {
        nativeSessionId: `native-${opts.id}`,
        sendTurn: async () => {},
        interrupt: async () => {},
        resolveApproval: async () => {},
        dispose: async () => {},
        onEvent: () => () => {},
      };
    },
  };
  if (opts.hasOwnSupportsStrictReadOnly) {
    adapter.supportsStrictReadOnly = opts.supportsStrictReadOnly;
  }
  return adapter as unknown as HarnessAdapter;
}

function waitForEvent<T extends NormalizedAdapterEvent['type']>(
  events: NormalizedAdapterEvent[],
  type: T,
  predicate?: (event: Extract<NormalizedAdapterEvent, { type: T }>) => boolean,
) {
  return vi.waitFor(() => {
    const match = events.find(
      (ev): ev is Extract<NormalizedAdapterEvent, { type: T }> =>
        ev.type === type && (!predicate || predicate(ev as Extract<NormalizedAdapterEvent, { type: T }>)),
    );
    if (!match) {
      throw new Error(`Missing ${type} in ${JSON.stringify(events)}`);
    }
    return match;
  }, { timeout: 10_000 });
}

function createOrchestratorFixture(opts: {
  registry: HarnessRegistry;
  cwd: string;
  parentHarnessId?: string;
  onCreateChildSession?: (childOpts: Parameters<OrchestratorHooks['createChildSession']>[0]) => Promise<Session>;
  onSendTurn?: OrchestratorHooks['sendTurn'];
}) {
  const parent: Session = {
    id: 'parent-session',
    workspaceId: 'ws-strict-ro',
    cwd: opts.cwd,
    title: 'HM Parent Session',
    harnessId: opts.parentHarnessId ?? 'hm',
    harnessKind: 'hm',
    permissionMode: 'auto',
    status: 'idle',
  } as Session;

  const runs = new Map<string, SubagentRunRecord>();
  const store = {
    listSubagentRuns: () => [...runs.values()],
    getSubagentRun: (id: string) => runs.get(id) ?? null,
    getSubagentRunByChildSession: (childId: string) =>
      [...runs.values()].find((r) => r.childSessionId === childId) ?? null,
    getSession: (id: string) => (id === parent.id ? parent : null),
    getWorkspace: (id: string) =>
      id === parent.workspaceId ? { id, rootPath: opts.cwd, name: 'Strict RO Workspace' } : null,
    createSubagentRun: vi.fn((record: SubagentRunRecord) => {
      runs.set(record.subagentId, record);
      return record;
    }),
    updateSubagentRun: vi.fn((id: string, patch: Partial<SubagentRunRecord>) => {
      const existing = runs.get(id);
      if (!existing) return null;
      const updated = { ...existing, ...patch };
      runs.set(id, updated);
      return updated;
    }),
    settleActiveSubagentRuns: vi.fn(() => 0),
    hasRunningSubagents: vi.fn(() => false),
    getTurnItem: vi.fn(() => null),
    upsertTurnItem: vi.fn(),
    listTurnItems: vi.fn(() => []),
    getEventsAfter: vi.fn(() => []),
  } as unknown as OrchestratorStorePort;

  const createChildSession = vi.fn(async (childOpts: Parameters<OrchestratorHooks['createChildSession']>[0]) => {
    if (opts.onCreateChildSession) {
      return opts.onCreateChildSession(childOpts);
    }
    return {
      id: `child-${childOpts.targetInstanceId}-${runs.size + 1}`,
      workspaceId: parent.workspaceId,
      cwd: childOpts.cwd,
      title: childOpts.roleTitle,
      harnessId: childOpts.targetInstanceId,
      harnessKind: childOpts.targetInstanceId,
      parentSessionId: parent.id,
      permissionMode: childOpts.permissionMode,
      status: 'idle',
    } as Session;
  });

  const sendTurn = vi.fn(
    opts.onSendTurn ?? (async () => ({ turnId: `turn-${runs.size + 1}` })),
  );

  const service = new OrchestratorService(store, opts.registry, {
    maxConcurrent: 4,
    defaultTimeoutMs: 30_000,
  });
  service.attachHooks({
    isOrchestratorEnabled: () => true,
    getGitService: () => ({
      inspect: vi.fn().mockResolvedValue({ isGitRepo: false, branch: null }),
    }) as never,
    getTaskLedger: () => undefined,
    createChildSession,
    sendTurn,
    interruptSession: vi.fn(async () => {}),
    disposeSessionHandles: vi.fn(async () => {}),
    emitCanonical: vi.fn(() => ({}) as never),
    publishAttention: vi.fn(),
  });

  cleanups.push(async () => {
    await service.onPluginDisabled();
  });

  return { parent, service, store, createChildSession, sendTurn };
}

describe('standard driver plugin supportsStrictReadOnly passthrough & HM strict read-only delegation', () => {
  it('forwards explicit boolean supportsStrictReadOnly generically without upgrading undeclared, false, or non-boolean adapters', () => {
    const registry = new HarnessRegistry();
    const config = makeDaemonConfig([
      { instanceId: 'hm-secondary', driverId: 'hm', displayName: 'HM Secondary', enabled: true },
      { instanceId: 'generic-ro-secondary', driverId: 'generic-ro', displayName: 'Generic RO Secondary', enabled: true },
      { instanceId: 'undeclared-secondary', driverId: 'undeclared', displayName: 'Undeclared Secondary', enabled: true },
      { instanceId: 'false-secondary', driverId: 'explicit-false', displayName: 'False Secondary', enabled: true },
      { instanceId: 'invalid-secondary', driverId: 'invalid-truthy', displayName: 'Invalid Truthy Secondary', enabled: true },
    ]);

    // 1. Real core.harness.hm plugin (primary + secondary)
    vi.stubEnv('HM_BASE_URL', 'http://127.0.0.1:11434/v1');
    vi.stubEnv('HM_MODEL', 'dummy');
    const hmCtx = makePluginContext({
      pluginId: 'core.harness.hm',
      instanceId: 'harness-hm',
      registry,
      config,
      dataDir: fixtureDir('hm-data-'),
    });
    applyHmPlugin(hmCtx.ctx, { model: 'dummy' });

    const hmPrimary = registry.get('hm');
    const hmSecondary = registry.get('hm-secondary');
    const hmLegacyService = hmCtx.provided.get('harness.hm') as HarnessAdapter | undefined;
    expect(hmPrimary?.supportsStrictReadOnly).toBe(true);
    expect(hmSecondary?.supportsStrictReadOnly).toBe(true);
    expect(hmLegacyService?.supportsStrictReadOnly).toBe(true);

    // 2. Non-HM driver explicitly declaring supportsStrictReadOnly: true (verifies no hm hardcoding)
    const genericRoCtx = makePluginContext({
      pluginId: 'core.harness.generic-ro',
      instanceId: 'harness-generic-ro',
      registry,
      config,
    });
    createStandardDriverPlugin(
      {
        pluginId: 'core.harness.generic-ro',
        defaultInstanceId: 'harness-generic-ro',
        driverId: 'generic-ro',
        categoryContract: 'harness.driver.generic-ro.v1',
        legacyServiceName: 'harness.generic-ro',
        createPrimaryAdapter: ({ defaultHarnessId }) =>
          createSyntheticAdapter({
            id: defaultHarnessId,
            driverId: 'generic-ro',
            hasOwnSupportsStrictReadOnly: true,
            supportsStrictReadOnly: true,
          }),
        createSecondaryAdapter: ({ instance }) =>
          createSyntheticAdapter({
            id: instance.instanceId,
            driverId: 'generic-ro',
            hasOwnSupportsStrictReadOnly: true,
            supportsStrictReadOnly: true,
          }),
      },
      { registry, config },
    ).apply(genericRoCtx.ctx, {});

    expect(registry.get('generic-ro')?.supportsStrictReadOnly).toBe(true);
    expect(registry.get('generic-ro-secondary')?.supportsStrictReadOnly).toBe(true);

    // 3. Driver with undeclared supportsStrictReadOnly -> must stay absent/undefined
    const undeclaredCtx = makePluginContext({
      pluginId: 'core.harness.undeclared',
      instanceId: 'harness-undeclared',
      registry,
      config,
    });
    createStandardDriverPlugin(
      {
        pluginId: 'core.harness.undeclared',
        defaultInstanceId: 'harness-undeclared',
        driverId: 'undeclared',
        categoryContract: 'harness.driver.undeclared.v1',
        legacyServiceName: 'harness.undeclared',
        createPrimaryAdapter: ({ defaultHarnessId }) =>
          createSyntheticAdapter({
            id: defaultHarnessId,
            driverId: 'undeclared',
            hasOwnSupportsStrictReadOnly: false,
          }),
        createSecondaryAdapter: ({ instance }) =>
          createSyntheticAdapter({
            id: instance.instanceId,
            driverId: 'undeclared',
            hasOwnSupportsStrictReadOnly: false,
          }),
      },
      { registry, config },
    ).apply(undeclaredCtx.ctx, {});

    const undeclaredPrimary = registry.get('undeclared');
    const undeclaredSecondary = registry.get('undeclared-secondary');
    expect(undeclaredPrimary?.supportsStrictReadOnly).toBeUndefined();
    expect(undeclaredSecondary?.supportsStrictReadOnly).toBeUndefined();
    expect(Object.prototype.hasOwnProperty.call(undeclaredPrimary, 'supportsStrictReadOnly')).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(undeclaredSecondary, 'supportsStrictReadOnly')).toBe(false);

    // 4. Driver with explicit supportsStrictReadOnly: false -> stays false, never upgraded
    const falseCtx = makePluginContext({
      pluginId: 'core.harness.explicit-false',
      instanceId: 'harness-explicit-false',
      registry,
      config,
    });
    createStandardDriverPlugin(
      {
        pluginId: 'core.harness.explicit-false',
        defaultInstanceId: 'harness-explicit-false',
        driverId: 'explicit-false',
        categoryContract: 'harness.driver.explicit-false.v1',
        legacyServiceName: 'harness.explicit-false',
        createPrimaryAdapter: ({ defaultHarnessId }) =>
          createSyntheticAdapter({
            id: defaultHarnessId,
            driverId: 'explicit-false',
            hasOwnSupportsStrictReadOnly: true,
            supportsStrictReadOnly: false,
          }),
        createSecondaryAdapter: ({ instance }) =>
          createSyntheticAdapter({
            id: instance.instanceId,
            driverId: 'explicit-false',
            hasOwnSupportsStrictReadOnly: true,
            supportsStrictReadOnly: false,
          }),
      },
      { registry, config },
    ).apply(falseCtx.ctx, {});

    expect(registry.get('explicit-false')?.supportsStrictReadOnly).toBe(false);
    expect(registry.get('false-secondary')?.supportsStrictReadOnly).toBe(false);

    // 5. Driver with malformed non-boolean truthy value -> fail-closed (never upgraded to true)
    const invalidCtx = makePluginContext({
      pluginId: 'core.harness.invalid-truthy',
      instanceId: 'harness-invalid-truthy',
      registry,
      config,
    });
    createStandardDriverPlugin(
      {
        pluginId: 'core.harness.invalid-truthy',
        defaultInstanceId: 'harness-invalid-truthy',
        driverId: 'invalid-truthy',
        categoryContract: 'harness.driver.invalid-truthy.v1',
        legacyServiceName: 'harness.invalid-truthy',
        createPrimaryAdapter: ({ defaultHarnessId }) =>
          createSyntheticAdapter({
            id: defaultHarnessId,
            driverId: 'invalid-truthy',
            hasOwnSupportsStrictReadOnly: true,
            supportsStrictReadOnly: 'true',
          }),
        createSecondaryAdapter: ({ instance }) =>
          createSyntheticAdapter({
            id: instance.instanceId,
            driverId: 'invalid-truthy',
            hasOwnSupportsStrictReadOnly: true,
            supportsStrictReadOnly: 1,
          }),
      },
      { registry, config },
    ).apply(invalidCtx.ctx, {});

    expect(registry.get('invalid-truthy')?.supportsStrictReadOnly).toBeUndefined();
    expect(registry.get('invalid-secondary')?.supportsStrictReadOnly).toBeUndefined();
  });

  it('allows OrchestratorService read_only delegation for wrapped HM primary/additional instances and rejects undeclared/false adapters', async () => {
    const cwd = fixtureDir('hm-orch-cwd-');
    const registry = new HarnessRegistry();
    const config = makeDaemonConfig([
      { instanceId: 'hm-review', driverId: 'hm', displayName: 'HM Review', enabled: true },
      { instanceId: 'plain-alt', driverId: 'plain', displayName: 'Plain Alt', enabled: true },
      { instanceId: 'no-ro-alt', driverId: 'no-ro', displayName: 'No RO Alt', enabled: true },
    ]);

    const hmCtx = makePluginContext({
      pluginId: 'core.harness.hm',
      instanceId: 'harness-hm',
      registry,
      config,
    });
    createStandardDriverPlugin(
      {
        pluginId: 'core.harness.hm',
        defaultInstanceId: 'harness-hm',
        driverId: 'hm',
        categoryContract: 'harness.driver.hm.v1',
        legacyServiceName: 'harness.hm',
        createPrimaryAdapter: ({ defaultHarnessId }) =>
          new HmAdapter(defaultHarnessId, {
            worker: sourceWorker,
            baseUrl: 'http://127.0.0.1:11434/v1',
            model: 'dummy',
          }),
        createSecondaryAdapter: ({ instance }) =>
          new HmAdapter(instance.instanceId, {
            worker: sourceWorker,
            baseUrl: 'http://127.0.0.1:11434/v1',
            model: 'dummy',
            displayName: instance.displayName,
          }),
      },
      { registry, config },
    ).apply(hmCtx.ctx, {});

    const plainCtx = makePluginContext({
      pluginId: 'core.harness.plain',
      instanceId: 'harness-plain',
      registry,
      config,
    });
    createStandardDriverPlugin(
      {
        pluginId: 'core.harness.plain',
        defaultInstanceId: 'harness-plain',
        driverId: 'plain',
        categoryContract: 'harness.driver.plain.v1',
        legacyServiceName: 'harness.plain',
        createPrimaryAdapter: ({ defaultHarnessId }) =>
          createSyntheticAdapter({
            id: defaultHarnessId,
            driverId: 'plain',
            hasOwnSupportsStrictReadOnly: false,
          }),
        createSecondaryAdapter: ({ instance }) =>
          createSyntheticAdapter({
            id: instance.instanceId,
            driverId: 'plain',
            hasOwnSupportsStrictReadOnly: false,
          }),
      },
      { registry, config },
    ).apply(plainCtx.ctx, {});

    const noRoCtx = makePluginContext({
      pluginId: 'core.harness.no-ro',
      instanceId: 'harness-no-ro',
      registry,
      config,
    });
    createStandardDriverPlugin(
      {
        pluginId: 'core.harness.no-ro',
        defaultInstanceId: 'harness-no-ro',
        driverId: 'no-ro',
        categoryContract: 'harness.driver.no-ro.v1',
        legacyServiceName: 'harness.no-ro',
        createPrimaryAdapter: ({ defaultHarnessId }) =>
          createSyntheticAdapter({
            id: defaultHarnessId,
            driverId: 'no-ro',
            hasOwnSupportsStrictReadOnly: true,
            supportsStrictReadOnly: false,
          }),
        createSecondaryAdapter: ({ instance }) =>
          createSyntheticAdapter({
            id: instance.instanceId,
            driverId: 'no-ro',
            hasOwnSupportsStrictReadOnly: true,
            supportsStrictReadOnly: false,
          }),
      },
      { registry, config },
    ).apply(noRoCtx.ctx, {});

    const { parent, service, createChildSession } = createOrchestratorFixture({ registry, cwd });

    for (const unsupportedId of ['plain', 'plain-alt', 'no-ro', 'no-ro-alt']) {
      await expect(
        service.delegateTask(parent.id, {
          targetInstanceId: unsupportedId,
          roleTitle: 'Read-only Auditor',
          prompt: 'Inspect repository files',
          isolation: 'read_only',
          requestedApprovalPolicy: 'auto',
        }),
      ).rejects.toMatchObject({
        code: 'E_READ_ONLY_UNSUPPORTED',
        message: expect.stringContaining(`Harness ${unsupportedId} does not enforce a read-only sandbox`),
      });
    }
    expect(createChildSession).not.toHaveBeenCalled();

    const primaryRun = await service.delegateTask(parent.id, {
      targetInstanceId: 'hm',
      roleTitle: 'HM Primary Reviewer',
      prompt: 'Inspect app.txt without editing',
      isolation: 'read_only',
      requestedApprovalPolicy: 'auto',
    });
    expect(primaryRun.isolation).toBe('read_only');
    expect(primaryRun.effectiveApprovalPolicy).toBe('plan');

    const secondaryRun = await service.delegateTask(parent.id, {
      targetInstanceId: 'hm-review',
      roleTitle: 'HM Secondary Reviewer',
      prompt: 'Inspect app.txt without editing',
      isolation: 'read_only',
      requestedApprovalPolicy: 'auto',
    });
    expect(secondaryRun.isolation).toBe('read_only');
    expect(secondaryRun.effectiveApprovalPolicy).toBe('plan');

    expect(createChildSession).toHaveBeenCalledTimes(2);
    expect(createChildSession).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        targetInstanceId: 'hm',
        permissionMode: 'plan',
        strictReadOnly: true,
      }),
    );
    expect(createChildSession).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        targetInstanceId: 'hm-review',
        permissionMode: 'plan',
        strictReadOnly: true,
      }),
    );
  });

  it('forwards strictReadOnly through wrapped createSession and enforces read-only HM tools on both primary and additional HM instances', async () => {
    const model = await createModelFixture([
      // Primary HM instance: turn 1 attempts write (must fail, read-only tools only)
      toolStep('op-primary-edit', 'edit_file', { path: 'app.txt', oldText: 'before', newText: 'after' }),
      // Primary HM instance: turn 2 reads file and summarizes (must succeed)
      toolStep('op-primary-read', 'read_file', { path: 'app.txt' }),
      { chunks: [{ content: 'Primary read-only summary: before' }], usage: { prompt_tokens: 12, completion_tokens: 6 } },
      // Additional HM instance: turn 1 attempts write (must fail, read-only tools only)
      toolStep('op-secondary-edit', 'edit_file', { path: 'app.txt', oldText: 'before', newText: 'after' }),
      // Additional HM instance: turn 2 reads file and summarizes (must succeed)
      toolStep('op-secondary-read', 'read_file', { path: 'app.txt' }),
      { chunks: [{ content: 'Secondary read-only summary: before' }], usage: { prompt_tokens: 12, completion_tokens: 6 } },
    ]);
    cleanups.push(() => model.close());

    const cwd = fixtureDir('hm-e2e-ro-cwd-');
    const targetFile = path.join(cwd, 'app.txt');
    writeFileSync(targetFile, 'before', 'utf8');

    const registry = new HarnessRegistry();
    const config = makeDaemonConfig([
      { instanceId: 'hm-audit', driverId: 'hm', displayName: 'HM Audit', enabled: true },
    ]);

    const observedBaseConfigs: Array<{ adapterId: string; config: AdapterSessionConfig }> = [];
    const origCreateSession = HmAdapter.prototype.createSession;
    vi.spyOn(HmAdapter.prototype, 'createSession').mockImplementation(function (
      this: HmAdapter,
      sessionConfig: AdapterSessionConfig,
    ) {
      observedBaseConfigs.push({ adapterId: this.id, config: sessionConfig });
      return origCreateSession.call(this, sessionConfig);
    });

    const hmCtx = makePluginContext({
      pluginId: 'core.harness.hm',
      instanceId: 'harness-hm',
      registry,
      config,
    });
    createStandardDriverPlugin(
      {
        pluginId: 'core.harness.hm',
        defaultInstanceId: 'harness-hm',
        driverId: 'hm',
        categoryContract: 'harness.driver.hm.v1',
        legacyServiceName: 'harness.hm',
        createPrimaryAdapter: ({ defaultHarnessId }) =>
          new HmAdapter(defaultHarnessId, {
            worker: sourceWorker,
            baseUrl: model.baseUrl,
            model: 'dummy',
          }),
        createSecondaryAdapter: ({ instance }) =>
          new HmAdapter(instance.instanceId, {
            worker: sourceWorker,
            baseUrl: model.baseUrl,
            model: 'dummy',
            displayName: instance.displayName,
          }),
      },
      { registry, config },
    ).apply(hmCtx.ctx, {});

    const liveHandles = new Map<string, { handle: AdapterSessionHandle; events: NormalizedAdapterEvent[] }>();
    const { parent, service } = createOrchestratorFixture({
      registry,
      cwd,
      onCreateChildSession: async (childOpts) => {
        const wrappedAdapter = registry.get(childOpts.targetInstanceId);
        expect(wrappedAdapter?.supportsStrictReadOnly).toBe(true);
        const childId = `child-${childOpts.targetInstanceId}`;
        const handle = await wrappedAdapter!.createSession({
          cwd: childOpts.cwd,
          permissionMode: 'auto', // Even if a caller passes 'auto', strictReadOnly must clamp to 'plan'.
          strictReadOnly: childOpts.strictReadOnly,
          pluginMcp: { url: 'http://127.0.0.1:1/mcp', token: 'strict-ro-should-not-connect' },
        });
        cleanups.push(() => handle.dispose());
        const events: NormalizedAdapterEvent[] = [];
        handle.onEvent((ev) => events.push(ev));
        liveHandles.set(childId, { handle, events });
        return {
          id: childId,
          workspaceId: parent.workspaceId,
          cwd: childOpts.cwd,
          title: childOpts.roleTitle,
          harnessId: childOpts.targetInstanceId,
          harnessKind: 'hm',
          parentSessionId: parent.id,
          permissionMode: childOpts.permissionMode,
          status: 'idle',
        } as Session;
      },
      onSendTurn: async (childSessionId, text) => {
        const entry = liveHandles.get(childSessionId)!;
        const turnId = `turn-write-${childSessionId}`;
        // Attempt permission escalation before turn dispatch; must remain locked to plan.
        await entry.handle.updateConfig?.({ permissionMode: 'manual' });
        entry.handle.syncPermissionMode?.('auto');
        await entry.handle.sendTurn({ turnId, text, permissionMode: 'auto' });
        return { turnId };
      },
    });

    for (const targetInstanceId of ['hm', 'hm-audit'] as const) {
      const requestOffset = model.requests.length;
      const run = await service.delegateTask(parent.id, {
        targetInstanceId,
        roleTitle: `Read-only ${targetInstanceId}`,
        prompt: 'Inspect app.txt strictly read-only',
        isolation: 'read_only',
        requestedApprovalPolicy: 'auto',
      });

      const entry = liveHandles.get(run.childSessionId)!;
      expect(entry.handle.pluginMcpAvailable).toBe(false);

      await waitForEvent(
        entry.events,
        'turn.failed',
        (ev) => ev.turnId === `turn-write-${run.childSessionId}`,
      );

      // Mutating tool attempt failed with zero approval requests and untouched file.
      expect(entry.events.some((ev) => ev.type === 'approval.requested')).toBe(false);
      expect(readFileSync(targetFile, 'utf8')).toBe('before');

      const writeAttemptReq = model.requests[requestOffset] as {
        tools: Array<{ function: { name: string } }>;
      };
      expect(writeAttemptReq.tools.map((t) => t.function.name)).toEqual(['list_files', 'read_file']);

      // Read-only turn on the same wrapped session succeeds and keeps read-only tools only.
      const readTurnId = `turn-read-${run.childSessionId}`;
      await entry.handle.sendTurn({
        turnId: readTurnId,
        text: 'Read app.txt and summarize',
        permissionMode: 'auto',
      });
      await waitForEvent(entry.events, 'turn.completed', (ev) => ev.turnId === readTurnId);

      const readReq = model.requests[requestOffset + 1] as {
        tools: Array<{ function: { name: string } }>;
      };
      expect(readReq.tools.map((t) => t.function.name)).toEqual(['list_files', 'read_file']);

      const confirmedModes = entry.events
        .filter((ev): ev is Extract<NormalizedAdapterEvent, { type: 'config.confirmed' }> => ev.type === 'config.confirmed')
        .map((ev) => ev.modeId);
      expect(confirmedModes.length).toBeGreaterThanOrEqual(2);
      expect(confirmedModes.every((m) => m === 'plan')).toBe(true);
      expect(readFileSync(targetFile, 'utf8')).toBe('before');
    }

    expect(observedBaseConfigs).toHaveLength(2);
    expect(observedBaseConfigs[0]).toMatchObject({
      adapterId: 'hm',
      config: { strictReadOnly: true },
    });
    expect(observedBaseConfigs[1]).toMatchObject({
      adapterId: 'hm-audit',
      config: { strictReadOnly: true },
    });
  });
});

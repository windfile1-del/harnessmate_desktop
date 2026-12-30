import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HmAdapter } from '../src/harnesses/hm-adapter.js';
import { HarnessRegistry } from '../src/harnesses/registry.js';
import type { NormalizedAdapterEvent } from '../src/harnesses/types.js';
import type { HostPluginContext } from '../src/plugin-host/runtime/lifecycle.js';
import { apply as applyHmPlugin, resolveHmInstanceStateDir } from '../src/plugins/bundled-entries/core.harness.hm.js';
import { createModelFixture, toolStep } from '../../../scripts/hm-cli-fixture.mjs';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const sourceWorker = path.join(root, 'packages/hm-cli/src/cli.mjs');
const tmpRoot = process.platform === 'win32' ? 'D:/HarnessMate/tmp/hm-cli-p1' : tmpdir();

const tempDirs: string[] = [];
const cleanups: (() => Promise<void>)[] = [];

function fixtureDir(prefix = 'hm-p1-') {
  mkdirSync(tmpRoot, { recursive: true });
  const dir = mkdtempSync(path.join(tmpRoot, prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (cleanups.length) {
    await cleanups.pop()!().catch(() => {});
  }
  vi.unstubAllEnvs();
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }
});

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

function createFakeWorkerScript(dir: string, behavior: 'spoof_new_id' | 'spoof_unresumed' | 'eacces'): string {
  const scriptPath = path.join(dir, `fake-worker-${behavior}.mjs`);
  const body = behavior === 'spoof_new_id'
    ? `const result = { version: 1, nativeSessionId: '00000000-0000-4000-8000-000000000099', resumed: true };`
    : behavior === 'spoof_unresumed'
      ? `const result = { version: 1, nativeSessionId: msg.params.nativeSessionId, resumed: false };`
      : `process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: 'EACCES: permission denied, open checkpoint' } }) + '\\n'); return;`;
  writeFileSync(scriptPath, `
import { createInterface } from 'node:readline';
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', line => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    ${body}
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }) + '\\n');
  }
});
`, 'utf8');
  return scriptPath;
}

describe('HM CLI P1 desktop native session resume', () => {
  it('derives traversal-safe per-instance stateDirs only from trusted kernel dataDir and ignores frontend config', () => {
    const dataDir = fixtureDir('hm-data-');
    const untrustedDir = fixtureDir('hm-untrusted-');
    const sessionsRoot = path.resolve(dataDir, 'hm-cli', 'sessions');

    const primaryDir = resolveHmInstanceStateDir(dataDir, 'harness-hm', 'hm');
    const altDir = resolveHmInstanceStateDir(dataDir, 'harness-hm', 'hm-alt');
    const traversalDir = resolveHmInstanceStateDir(dataDir, 'harness-hm', '../../escape/../outside');
    const upperDir = resolveHmInstanceStateDir(dataDir, 'harness-hm', 'HM');

    for (const dir of [primaryDir, altDir, traversalDir, upperDir]) {
      expect(dir).toBeTruthy();
      expect(path.dirname(dir!)).toBe(sessionsRoot);
    }
    expect(new Set([primaryDir, altDir, traversalDir, upperDir]).size).toBe(4);
    expect(resolveHmInstanceStateDir('relative/path', 'harness-hm', 'hm')).toBeUndefined();
    expect(resolveHmInstanceStateDir('\\\\server\\share', 'harness-hm', 'hm')).toBeUndefined();
    expect(resolveHmInstanceStateDir(undefined, 'harness-hm', 'hm')).toBeUndefined();

    // Verify core.harness.hm plugin wires sessionResume only when trusted kernel.paths.dataDir is present.
    vi.stubEnv('HM_BASE_URL', 'http://127.0.0.1:11434/v1');
    vi.stubEnv('HM_MODEL', 'dummy');
    vi.stubEnv('HM_STATE_DIR', untrustedDir);

    const disposers: Array<() => void> = [];
    const makeCtx = (withPaths: boolean) => {
      const registry = new HarnessRegistry();
      const ctx = {
        pluginId: 'core.harness.hm',
        instanceId: 'harness-hm',
        runId: 'run-test',
        kernel: {
          kernelDb: {},
          registry,
          pluginManager: {},
          config: {
            port: 0,
            desktopId: 'test',
            desktopName: 'Test',
            localToken: '',
            lanEnabled: false,
            disabledPlugins: [],
            customAcpHarnesses: [],
            harnessInstances: [
              {
                instanceId: '../../evil-id',
                driverId: 'hm',
                displayName: 'Evil Secondary',
                enabled: true,
              },
            ],
            binaryOverrides: {},
            agyProfiles: [],
            pluginConfig: {},
          },
          ...(withPaths ? { paths: { dataDir } } : {}),
        },
        provide: vi.fn(),
        effect(fn: () => (() => void) | void) {
          const d = fn();
          if (typeof d === 'function') disposers.push(d);
        },
      } as unknown as HostPluginContext;
      return { ctx, registry };
    };

    const withTrusted = makeCtx(true);
    applyHmPlugin(withTrusted.ctx, { stateDir: untrustedDir, model: 'dummy' });
    expect(withTrusted.registry.get('hm')?.capabilitiesV2?.sessionResume).toBe(true);
    expect(withTrusted.registry.get('hm')?.capabilities.sessionResume).toBe(true);
    expect(withTrusted.registry.get('../../evil-id')?.capabilitiesV2?.sessionResume).toBe(true);

    const withoutPaths = makeCtx(false);
    applyHmPlugin(withoutPaths.ctx, { stateDir: untrustedDir, model: 'dummy' });
    expect(withoutPaths.registry.get('hm')?.capabilitiesV2?.sessionResume).toBe(false);
    expect(withoutPaths.registry.get('hm')?.capabilities.sessionResume).toBe(false);

    for (const d of disposers) d();
    expect(existsSync(path.join(untrustedDir, 'hm-cli'))).toBe(false);
  });

  it('starts a persisted session, runs a turn, disposes, immediately resumes via nativeSessionId with history, and rejects duplicate turnIds', async () => {
    const model = await createModelFixture([
      { chunks: [{ content: '第一轮答复：已记住暗号 ALPHA-42' }], usage: { prompt_tokens: 10, completion_tokens: 5 } },
      { chunks: [{ content: '第二轮答复：暗号仍是 ALPHA-42' }], usage: { prompt_tokens: 20, completion_tokens: 6 } },
      { chunks: [{ content: '第三轮答复：继续正常执行' }], usage: { prompt_tokens: 25, completion_tokens: 4 } },
    ]);
    cleanups.push(() => model.close());

    const cwd = fixtureDir('hm-cwd-');
    const dataDir = fixtureDir('hm-data-');
    const stateDir = resolveHmInstanceStateDir(dataDir, 'harness-hm', 'hm')!;
    const secretKey = 'sk-fixture-secret-key-987654';

    const adapter1 = new HmAdapter('hm', {
      worker: sourceWorker,
      baseUrl: model.baseUrl,
      apiKey: secretKey,
      model: 'dummy',
      stateDir,
    });
    expect(adapter1.capabilitiesV2.sessionResume).toBe(true);
    expect(adapter1.capabilities.sessionResume).toBe(true);

    const session1 = await adapter1.createSession({ cwd, permissionMode: 'manual' });
    cleanups.push(() => session1.dispose());
    const nativeId = session1.nativeSessionId;
    expect(nativeId).toMatch(/^[0-9a-f-]{36}$/i);

    const events1: NormalizedAdapterEvent[] = [];
    session1.onEvent(ev => events1.push(ev));
    await session1.sendTurn({ turnId: 'turn-1', text: '请记住暗号 ALPHA-42' });
    await waitForEvent(events1, 'turn.completed');

    // Checkpoint exists on D-drive stateDir and never persists apiKey.
    const ckptPath = path.join(stateDir, `${nativeId}.json`);
    expect(existsSync(ckptPath)).toBe(true);
    expect(readFileSync(ckptPath, 'utf8')).not.toContain(secretKey);

    // Dispose and IMMEDIATELY reopen with a brand-new adapter (verifies reliable lock release).
    await session1.dispose();
    expect(existsSync(path.join(stateDir, `${nativeId}.lock`))).toBe(false);

    const adapter2 = new HmAdapter('hm', {
      worker: sourceWorker,
      baseUrl: model.baseUrl,
      apiKey: secretKey,
      model: 'dummy',
      stateDir,
    });
    // Note requireNativeResume is false (matching session-runtime-default after restart/eviction).
    const session2 = await adapter2.createSession({
      cwd,
      permissionMode: 'manual',
      nativeSessionId: nativeId,
      requireNativeResume: false,
    });
    cleanups.push(() => session2.dispose());
    expect(session2.nativeSessionId).toBe(nativeId);

    const events2: NormalizedAdapterEvent[] = [];
    session2.onEvent(ev => events2.push(ev));

    // Duplicate turnId from before restart is rejected without hitting model or killing the session.
    await expect(session2.sendTurn({ turnId: 'turn-1', text: '重复轮次' })).rejects.toThrow(/轮次冲突/);
    expect(model.requests).toHaveLength(1);
    expect(session2.isReusable?.()).toBe(true);

    // Turn 2 runs on the resumed session and carries Turn 1 history to the model.
    await session2.sendTurn({ turnId: 'turn-2', text: '刚才的暗号是什么？' });
    await waitForEvent(events2, 'turn.completed');
    expect(model.requests).toHaveLength(2);
    const messages2 = JSON.stringify(model.requests[1].messages);
    expect(messages2).toContain('请记住暗号 ALPHA-42');
    expect(messages2).toContain('第一轮答复：已记住暗号 ALPHA-42');
    expect(messages2).toContain('刚才的暗号是什么？');

    // Handoff contextSync continues to work on the resumed session.
    const onDispatch = vi.fn();
    const receipt = await session2.sendTurn({
      turnId: 'turn-3',
      text: '结合交接上下文继续',
      contextSync: {
        deltaMarkdown: 'handoff-delta-summary',
        portableItems: [],
        isWarmBinding: true,
        onDispatch,
      },
    });
    expect(receipt).toEqual({ driverUsed: 'prompt_envelope' });
    expect(onDispatch).toHaveBeenCalledTimes(1);
    await waitForEvent(events2, 'turn.completed', ev => ev.turnId === 'turn-3');
    expect(JSON.stringify(model.requests[2].messages)).toContain('handoff-delta-summary');
  });

  it('rejects stateless resume, missing ID, missing/P0 checkpoint, scope mismatch, lock conflict, permission error, and worker spoof without silently forking or overwriting', async () => {
    const model1 = await createModelFixture([
      { chunks: [{ content: '初始回答' }], usage: { prompt_tokens: 5, completion_tokens: 3 } },
    ]);
    const model2 = await createModelFixture([]);
    cleanups.push(() => model1.close(), () => model2.close());

    const cwd1 = fixtureDir('hm-cwd1-');
    const cwd2 = fixtureDir('hm-cwd2-');
    const stateDir = fixtureDir('hm-state-');

    // 1. Stateless adapter has sessionResume=false and rejects resume requests, while allowing stateless fresh sessions.
    const stateless = new HmAdapter('hm', {
      worker: sourceWorker,
      baseUrl: model1.baseUrl,
      model: 'dummy',
    });
    expect(stateless.capabilitiesV2.sessionResume).toBe(false);
    await expect(
      stateless.createSession({ cwd: cwd1, permissionMode: 'plan', requireNativeResume: true }),
    ).rejects.toThrow(/缺少原生会话 ID/);
    await expect(
      stateless.createSession({
        cwd: cwd1,
        permissionMode: 'plan',
        nativeSessionId: '11111111-1111-4111-8111-111111111111',
      }),
    ).rejects.toThrow(/无状态模式|未配置可信会话状态目录/);

    const statelessSession = await stateless.createSession({ cwd: cwd1, permissionMode: 'plan' });
    cleanups.push(() => statelessSession.dispose());
    expect(statelessSession.nativeSessionId).toMatch(/^[0-9a-f-]{36}$/i);
    await statelessSession.dispose();

    // 2. Invalid stateDir options are rejected cleanly and do not advertise sessionResume.
    const relativeAdapter = new HmAdapter('hm', {
      worker: sourceWorker,
      baseUrl: model1.baseUrl,
      model: 'dummy',
      stateDir: 'relative/state',
    });
    expect(relativeAdapter.capabilitiesV2.sessionResume).toBe(false);
    expect((await relativeAdapter.probe()).health).toBe('unavailable');
    await expect(relativeAdapter.createSession({ cwd: cwd1, permissionMode: 'plan' })).rejects.toThrow(/绝对路径/);

    // 3. Stateful adapter: create a real checkpoint first.
    const adapter = new HmAdapter('hm', {
      worker: sourceWorker,
      baseUrl: model1.baseUrl,
      model: 'dummy',
      stateDir,
    });
    const session = await adapter.createSession({ cwd: cwd1, permissionMode: 'manual' });
    cleanups.push(() => session.dispose());
    const nativeId = session.nativeSessionId!;
    const evs: NormalizedAdapterEvent[] = [];
    session.onEvent(e => evs.push(e));
    await session.sendTurn({ turnId: 'seed-1', text: 'seed' });
    await waitForEvent(evs, 'turn.completed');

    const ckptPath = path.join(stateDir, `${nativeId}.json`);
    const snapshotBefore = readFileSync(ckptPath, 'utf8');

    // 4. Lock conflict while session is still live.
    const concurrentAdapter = new HmAdapter('hm', {
      worker: sourceWorker,
      baseUrl: model1.baseUrl,
      model: 'dummy',
      stateDir,
    });
    await expect(
      concurrentAdapter.createSession({ cwd: cwd1, permissionMode: 'manual', nativeSessionId: nativeId }),
    ).rejects.toThrow(/其他实例使用|禁止并发写入/);

    await session.dispose();

    // 5. Required resume missing nativeSessionId.
    await expect(
      adapter.createSession({ cwd: cwd1, permissionMode: 'manual', requireNativeResume: true }),
    ).rejects.toThrow(/缺少原生会话 ID/);

    // 6. Missing checkpoint (pre-P1 / P0 session UUID) gives actionable guidance and does not create any new checkpoint.
    const p0LegacyId = '22222222-2222-4222-8222-222222222222';
    const filesBefore = readdirSync(stateDir).sort();
    await expect(
      adapter.createSession({ cwd: cwd1, permissionMode: 'manual', nativeSessionId: p0LegacyId }),
    ).rejects.toThrow(/升级前创建的旧会话|找不到对应的本地会话检查点/);
    expect(readdirSync(stateDir).sort()).toEqual(filesBefore);

    // 7. Scope mismatches (cwd, baseUrl, model) fail clearly and preserve original checkpoint untouched.
    await expect(
      adapter.createSession({ cwd: cwd2, permissionMode: 'manual', nativeSessionId: nativeId }),
    ).rejects.toThrow(/范围不匹配.*工作目录/);

    const otherEndpointAdapter = new HmAdapter('hm', {
      worker: sourceWorker,
      baseUrl: model2.baseUrl,
      model: 'dummy',
      stateDir,
    });
    await expect(
      otherEndpointAdapter.createSession({ cwd: cwd1, permissionMode: 'manual', nativeSessionId: nativeId }),
    ).rejects.toThrow(/范围不匹配.*模型端点/);

    const otherModelAdapter = new HmAdapter('hm', {
      worker: sourceWorker,
      baseUrl: model1.baseUrl,
      model: 'other-model',
      stateDir,
    });
    await expect(
      otherModelAdapter.createSession({ cwd: cwd1, permissionMode: 'manual', nativeSessionId: nativeId }),
    ).rejects.toThrow(/范围不匹配.*模型/);

    expect(readFileSync(ckptPath, 'utf8')).toBe(snapshotBefore);

    // 8. Worker handshake spoof (wrong ID or resumed !== true) and permission error are rejected cleanly.
    const fakeDir = fixtureDir('hm-fake-worker-');
    for (const [behavior, pattern] of [
      ['spoof_new_id', /恢复校验失败/],
      ['spoof_unresumed', /恢复校验失败/],
      ['eacces', /权限不足|只读文件系统/],
    ] as const) {
      const fakeAdapter = new HmAdapter('hm', {
        worker: createFakeWorkerScript(fakeDir, behavior),
        baseUrl: model1.baseUrl,
        model: 'dummy',
        stateDir,
      });
      await expect(
        fakeAdapter.createSession({ cwd: cwd1, permissionMode: 'plan', nativeSessionId: nativeId }),
      ).rejects.toThrow(pattern);
    }
    expect(readFileSync(ckptPath, 'utf8')).toBe(snapshotBefore);
  });

  it('preserves worker read-only recovery guard with a single non-duplicate warning until inspection succeeds', async () => {
    const model = await createModelFixture([
      // Seed turn
      { chunks: [{ content: '准备编辑' }], usage: { prompt_tokens: 4, completion_tokens: 2 } },
      // Recovery turn 1: model tries edit_file -> must be blocked read-only without approval
      toolStep('op-bad-edit', 'edit_file', { path: 'app.txt', oldText: 'before', newText: 'after' }),
      // Recovery turn 2: model performs read_file and finishes inspection -> clears pendingSideEffect
      toolStep('op-read', 'read_file', { path: 'app.txt' }),
      { chunks: [{ content: '已核查文件，内容仍为 before' }], usage: { prompt_tokens: 8, completion_tokens: 4 } },
      // Normal turn 3 after recovery cleared: edit_file now requests approval and succeeds
      toolStep('op-good-edit', 'edit_file', { path: 'app.txt', oldText: 'before', newText: 'after' }),
      { chunks: [{ content: '编辑完成' }], usage: { prompt_tokens: 9, completion_tokens: 3 } },
    ]);
    cleanups.push(() => model.close());

    const cwd = fixtureDir('hm-rec-cwd-');
    const stateDir = fixtureDir('hm-rec-state-');
    const targetFile = path.join(cwd, 'app.txt');
    writeFileSync(targetFile, 'before', 'utf8');

    const adapter1 = new HmAdapter('hm', {
      worker: sourceWorker,
      baseUrl: model.baseUrl,
      model: 'dummy',
      stateDir,
    });
    const session1 = await adapter1.createSession({ cwd, permissionMode: 'manual' });
    cleanups.push(() => session1.dispose());
    const nativeId = session1.nativeSessionId!;
    const evs1: NormalizedAdapterEvent[] = [];
    session1.onEvent(e => evs1.push(e));
    await session1.sendTurn({ turnId: 'seed-rec', text: 'init' });
    await waitForEvent(evs1, 'turn.completed');
    await session1.dispose();

    // Simulate a crash during an edit_file side effect by recording pendingSideEffect in the checkpoint.
    const ckptPath = path.join(stateDir, `${nativeId}.json`);
    const ckpt = JSON.parse(readFileSync(ckptPath, 'utf8'));
    ckpt.pendingSideEffect = {
      toolCallId: 'tool-crash-1',
      turnId: 'crashed-turn',
      toolName: 'edit_file',
      target: 'app.txt',
      startedAt: new Date().toISOString(),
    };
    writeFileSync(ckptPath, JSON.stringify(ckpt, null, 2) + '\n', 'utf8');

    const adapter2 = new HmAdapter('hm', {
      worker: sourceWorker,
      baseUrl: model.baseUrl,
      model: 'dummy',
      stateDir,
    });
    const session2 = await adapter2.createSession({
      cwd,
      permissionMode: 'auto',
      nativeSessionId: nativeId,
    });
    cleanups.push(() => session2.dispose());

    const evs2: NormalizedAdapterEvent[] = [];
    session2.onEvent(e => evs2.push(e));

    // Warning emitted immediately upon subscribing via earlyBuffer (exactly once).
    const initialWarnings = evs2.filter(e => e.type === 'diagnostic.log' && e.level === 'warn');
    expect(initialWarnings).toHaveLength(1);
    expect(initialWarnings[0].type === 'diagnostic.log' && initialWarnings[0].message).toContain('edit_file');

    // First recovery turn attempts write -> blocked in code as read-only, no approval, NO duplicate warning.
    await session2.sendTurn({ turnId: 'rec-fail', text: '直接写入', permissionMode: 'manual' });
    await waitForEvent(evs2, 'turn.failed', e => e.turnId === 'rec-fail');
    expect(evs2.filter(e => e.type === 'diagnostic.log' && e.level === 'warn')).toHaveLength(1);
    expect(evs2.some(e => e.type === 'approval.requested')).toBe(false);
    expect(readFileSync(targetFile, 'utf8')).toBe('before');
    const firstConfirmed = evs2.find(e => e.type === 'config.confirmed');
    expect(firstConfirmed?.type === 'config.confirmed' && firstConfirmed.modeId).toBe('plan');

    // Second recovery turn succeeds with read-only inspection (clears pendingSideEffect).
    await session2.sendTurn({ turnId: 'rec-ok', text: '先读取核对文件' });
    await waitForEvent(evs2, 'turn.completed', e => e.turnId === 'rec-ok');
    expect(readFileSync(targetFile, 'utf8')).toBe('before');

    // Third turn restores original permission mode and allows approved edits.
    await session2.sendTurn({ turnId: 'post-rec-edit', text: '现在修改文件' });
    const approval = await waitForEvent(evs2, 'approval.requested', e => e.turnId === 'post-rec-edit');
    await session2.resolveApproval(approval.nativeRequestId, 'allow_once');
    await waitForEvent(evs2, 'turn.completed', e => e.turnId === 'post-rec-edit');
    expect(readFileSync(targetFile, 'utf8')).toBe('after');
  });

  it('locks strictReadOnly sessions to plan mode and prevents sendTurn/updateConfig/syncPermissionMode from escalating permissions', async () => {
    const model = await createModelFixture([
      toolStep('op-strict-edit', 'edit_file', { path: 'app.txt', oldText: 'before', newText: 'after' }),
    ]);
    cleanups.push(() => model.close());

    const cwd = fixtureDir('hm-strict-cwd-');
    const stateDir = fixtureDir('hm-strict-state-');
    const targetFile = path.join(cwd, 'app.txt');
    writeFileSync(targetFile, 'before', 'utf8');

    const adapter = new HmAdapter('hm', {
      worker: sourceWorker,
      baseUrl: model.baseUrl,
      model: 'dummy',
      stateDir,
    });
    expect(adapter.supportsStrictReadOnly).toBe(true);

    const session = await adapter.createSession({
      cwd,
      permissionMode: 'auto',
      strictReadOnly: true,
    });
    cleanups.push(() => session.dispose());

    const events: NormalizedAdapterEvent[] = [];
    session.onEvent(e => events.push(e));

    // Attempting to escalate via updateConfig or syncPermissionMode must stay in plan mode.
    await session.updateConfig?.({ permissionMode: 'manual' });
    session.syncPermissionMode?.('auto');

    // Attempting to escalate via sendTurn must also stay in plan mode.
    await session.sendTurn({ turnId: 'strict-1', text: '尝试写入', permissionMode: 'auto' });
    await waitForEvent(events, 'turn.failed', e => e.turnId === 'strict-1');

    const confirmedModes = events
      .filter((e): e is Extract<NormalizedAdapterEvent, { type: 'config.confirmed' }> => e.type === 'config.confirmed')
      .map(e => e.modeId);
    expect(confirmedModes.length).toBeGreaterThanOrEqual(2);
    expect(confirmedModes.every(m => m === 'plan')).toBe(true);

    // Verify model only received read-only tools and no write or approval occurred.
    const toolNames = (model.requests[0].tools as Array<{ function: { name: string } }>).map(t => t.function.name);
    expect(toolNames).toEqual(['list_files', 'read_file']);
    expect(events.some(e => e.type === 'approval.requested')).toBe(false);
    expect(readFileSync(targetFile, 'utf8')).toBe('before');
  });
});

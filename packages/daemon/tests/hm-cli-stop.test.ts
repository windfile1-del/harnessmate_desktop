import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HmAdapter } from '../src/harnesses/hm-adapter.js';
import type { NormalizedAdapterEvent } from '../src/harnesses/types.js';
import { createModelFixture, toolStep } from '../../../scripts/hm-cli-fixture.mjs';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const sourceWorker = path.join(root, 'packages/hm-cli/src/cli.mjs');
const tmpRoot = process.platform === 'win32' ? 'D:/HarnessMate/tmp/hm-cli-stop' : tmpdir();

const tempDirs: string[] = [];
const cleanups: (() => Promise<void>)[] = [];

function fixtureDir(prefix = 'hm-stop-') {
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

function terminalEventsFor(events: NormalizedAdapterEvent[], turnId: string) {
  return events.filter(
    (ev) =>
      (ev.type === 'turn.completed' || ev.type === 'turn.failed' || ev.type === 'turn.cancelled') &&
      ev.turnId === turnId,
  );
}

function multiToolStep(calls: Array<{ id: string; name: string; args: Record<string, unknown> }>) {
  return {
    chunks: calls.map((call, index) => ({
      ...(index === 0 ? { role: 'assistant' } : {}),
      tool_calls: [{
        index,
        id: call.id,
        type: 'function',
        function: {
          name: call.name,
          arguments: JSON.stringify(call.args),
        },
      }],
    })),
    finish: 'tool_calls',
  };
}

function createDeferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

type SyntheticWorkerBehavior =
  | 'delayed_terminal_after_cancel_receipt'
  | 'receipt_without_terminal_timeout'
  | 'cancel_rpc_timeout'
  | 'cancel_false_without_terminal'
  | 'cancel_rpc_error'
  | 'completed_before_cancel_false';

function createSyntheticWorker(dir: string, behavior: SyntheticWorkerBehavior): string {
  const scriptPath = path.join(dir, `synthetic-worker-${behavior}.mjs`);
  const script = `
import { createInterface } from 'node:readline';

const behavior = ${JSON.stringify(behavior)};
const send = payload => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...payload }) + '\\n');
const emit = params => send({ method: 'event', params });

let activeTurnId = null;
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on('line', line => {
  const msg = JSON.parse(line);
  const p = msg.params ?? {};
  if (msg.method === 'initialize') {
    send({ id: msg.id, result: { version: 1, nativeSessionId: '11111111-1111-4111-8111-111111111111' } });
    return;
  }
  if (msg.method === 'turn/start') {
    activeTurnId = p.turnId;
    send({ id: msg.id, result: { turnId: p.turnId } });
    emit({ type: 'turn.started', turnId: p.turnId });
    if (p.turnId.startsWith('followup')) {
      setTimeout(() => {
        activeTurnId = null;
        emit({ type: 'message.assistant.completed', turnId: p.turnId, text: 'ok' });
        emit({ type: 'turn.completed', turnId: p.turnId });
      }, 15);
      return;
    }
    emit({
      type: 'approval.requested',
      turnId: p.turnId,
      nativeRequestId: 'req-' + p.turnId,
      toolName: 'edit_file',
      toolKind: 'file_edit',
      summary: 'Edit app.txt',
      input: { path: 'app.txt', oldText: 'before', newText: 'after' },
      riskLevel: 'medium',
      supportedDecisions: ['allow_once', 'deny'],
    });
    return;
  }
  if (msg.method === 'turn/cancel') {
    const turnId = p.turnId;
    if (behavior === 'delayed_terminal_after_cancel_receipt') {
      send({ id: msg.id, result: { cancelled: true } });
      setTimeout(() => {
        activeTurnId = null;
        emit({ type: 'turn.cancelled', turnId });
        // Intentionally emit a duplicate terminal event to verify adapter deduplicates it.
        emit({ type: 'turn.failed', turnId, message: 'duplicate' });
      }, 160);
      return;
    }
    if (behavior === 'receipt_without_terminal_timeout') {
      send({ id: msg.id, result: { cancelled: true } });
      return;
    }
    if (behavior === 'cancel_rpc_timeout') {
      // Intentionally ignore turn/cancel so the cancel RPC itself times out.
      return;
    }
    if (behavior === 'cancel_false_without_terminal') {
      send({ id: msg.id, result: { cancelled: false } });
      return;
    }
    if (behavior === 'cancel_rpc_error') {
      send({ id: msg.id, error: { code: -32602, message: 'cancel failed in worker' } });
      return;
    }
    if (behavior === 'completed_before_cancel_false') {
      activeTurnId = null;
      emit({ type: 'message.assistant.completed', turnId, text: 'already done' });
      emit({ type: 'turn.completed', turnId });
      send({ id: msg.id, result: { cancelled: false } });
      return;
    }
  }
  if (msg.method === 'approval/resolve') {
    send({ id: msg.id, result: { accepted: true } });
  }
});
`;
  writeFileSync(scriptPath, script, 'utf8');
  return scriptPath;
}

describe('HM CLI P1 stop and stale approval revocation', () => {
  it('updateConfig(plan) immediately revokes pending approvals, stops consecutive writes with zero disk writes, blocks early sendTurn, and recovers on next turn', async () => {
    const model = await createModelFixture([
      multiToolStep([
        { id: 'w-1', name: 'edit_file', args: { path: 'a.txt', oldText: 'before-a', newText: 'after-a' } },
        { id: 'w-2', name: 'edit_file', args: { path: 'b.txt', oldText: 'before-b', newText: 'after-b' } },
      ]),
      // Turn 2 after restoring manual mode
      toolStep('w-3', 'edit_file', { path: 'a.txt', oldText: 'before-a', newText: 'recovered-a' }),
      { chunks: [{ content: '第二轮修改完成' }], usage: { prompt_tokens: 8, completion_tokens: 4 } },
    ]);
    cleanups.push(() => model.close());

    const cwd = fixtureDir('hm-uc-plan-');
    const fileA = path.join(cwd, 'a.txt');
    const fileB = path.join(cwd, 'b.txt');
    writeFileSync(fileA, 'before-a', 'utf8');
    writeFileSync(fileB, 'before-b', 'utf8');

    const adapter = new HmAdapter('hm', {
      worker: sourceWorker,
      baseUrl: model.baseUrl,
      model: 'dummy',
    });
    const session = await adapter.createSession({ cwd, permissionMode: 'manual' });
    cleanups.push(() => session.dispose());

    const events: NormalizedAdapterEvent[] = [];
    session.onEvent(ev => events.push(ev));

    await session.sendTurn({ turnId: 'turn-uc-1', text: '连续修改两个文件' });
    const req1 = await waitForEvent(events, 'approval.requested', ev => ev.turnId === 'turn-uc-1');

    // Trigger plan switch via updateConfig while approval is pending.
    const updatePromise = session.updateConfig!({ permissionMode: 'plan' });

    // Immediately (synchronously before RPC finishes): withdrawn emitted, late allow_once rejected, early sendTurn rejected.
    expect(events.filter(ev => ev.type === 'approval.withdrawn' && ev.nativeRequestId === req1.nativeRequestId)).toHaveLength(1);
    await expect(session.resolveApproval(req1.nativeRequestId, 'allow_once')).rejects.toThrow(/只读|撤销|失效|停止/);
    await expect(session.sendTurn({ turnId: 'turn-too-early', text: '抢跑新轮次' })).rejects.toThrow(/正在停止|正忙/);

    await updatePromise;

    // Single terminal event, single withdrawal, zero writes across both consecutive tool calls.
    expect(terminalEventsFor(events, 'turn-uc-1').map(ev => ev.type)).toEqual(['turn.cancelled']);
    expect(events.filter(ev => ev.type === 'approval.withdrawn' && ev.nativeRequestId === req1.nativeRequestId)).toHaveLength(1);
    expect(events.filter(ev => ev.type === 'approval.requested' && ev.turnId === 'turn-uc-1')).toHaveLength(1);
    expect(readFileSync(fileA, 'utf8')).toBe('before-a');
    expect(readFileSync(fileB, 'utf8')).toBe('before-b');
    expect(model.requests).toHaveLength(1);

    const planConfirmed = [...events].reverse().find(ev => ev.type === 'config.confirmed');
    expect(planConfirmed?.type === 'config.confirmed' && planConfirmed.modeId).toBe('plan');

    // Loosening policy back to manual must NOT restore the revoked approval.
    await session.updateConfig!({ permissionMode: 'manual' });
    await expect(session.resolveApproval(req1.nativeRequestId, 'allow_once')).rejects.toThrow();

    // New turn runs normally under restored manual policy.
    await session.sendTurn({ turnId: 'turn-uc-2', text: '现在修改 a.txt' });
    const req2 = await waitForEvent(events, 'approval.requested', ev => ev.turnId === 'turn-uc-2');
    await session.resolveApproval(req2.nativeRequestId, 'allow_once');
    await waitForEvent(events, 'turn.completed', ev => ev.turnId === 'turn-uc-2');

    expect(terminalEventsFor(events, 'turn-uc-2').map(ev => ev.type)).toEqual(['turn.completed']);
    expect(readFileSync(fileA, 'utf8')).toBe('recovered-a');
    expect(readFileSync(fileB, 'utf8')).toBe('before-b');
  });

  it('syncPermissionMode(plan) revokes approvals even if immediately loosened back to manual, blocks sendTurn until stopped, and runs next turn in manual', async () => {
    const model = await createModelFixture([
      toolStep('r-1', 'read_file', { path: 'a.txt' }),
      multiToolStep([
        { id: 'w-1', name: 'edit_file', args: { path: 'a.txt', oldText: 'before-a', newText: 'should-not-write-a' } },
        { id: 'w-2', name: 'edit_file', args: { path: 'b.txt', oldText: 'before-b', newText: 'should-not-write-b' } },
      ]),
      // Turn 2 after stop finishes (uses restored manual mode)
      toolStep('w-3', 'edit_file', { path: 'a.txt', oldText: 'before-a', newText: 'turn2-a' }),
      { chunks: [{ content: '恢复后完成' }], usage: { prompt_tokens: 9, completion_tokens: 3 } },
    ]);
    cleanups.push(() => model.close());

    const cwd = fixtureDir('hm-sync-plan-');
    const fileA = path.join(cwd, 'a.txt');
    const fileB = path.join(cwd, 'b.txt');
    writeFileSync(fileA, 'before-a', 'utf8');
    writeFileSync(fileB, 'before-b', 'utf8');

    const adapter = new HmAdapter('hm', {
      worker: sourceWorker,
      baseUrl: model.baseUrl,
      model: 'dummy',
    });
    const session = await adapter.createSession({ cwd, permissionMode: 'manual' });
    cleanups.push(() => session.dispose());

    const events: NormalizedAdapterEvent[] = [];
    session.onEvent(ev => events.push(ev));

    await session.sendTurn({ turnId: 'turn-sync-1', text: '读取后连续修改' });
    const req1 = await waitForEvent(events, 'approval.requested', ev => ev.turnId === 'turn-sync-1');

    // Switch to plan, then immediately loosen back to manual before cancel even finishes.
    session.syncPermissionMode!('plan');
    session.syncPermissionMode!('manual');

    // Revocation must hold despite immediate loosening; new turn blocked until old turn reaches terminal state.
    expect(events.filter(ev => ev.type === 'approval.withdrawn' && ev.nativeRequestId === req1.nativeRequestId)).toHaveLength(1);
    await expect(session.resolveApproval(req1.nativeRequestId, 'allow_once')).rejects.toThrow(/只读|撤销|失效|停止/);
    await expect(session.sendTurn({ turnId: 'turn-sync-early', text: '过早新轮' })).rejects.toThrow(/正在停止|正忙/);

    await waitForEvent(events, 'turn.cancelled', ev => ev.turnId === 'turn-sync-1');
    expect(terminalEventsFor(events, 'turn-sync-1').map(ev => ev.type)).toEqual(['turn.cancelled']);
    expect(readFileSync(fileA, 'utf8')).toBe('before-a');
    expect(readFileSync(fileB, 'utf8')).toBe('before-b');
    await expect(session.resolveApproval(req1.nativeRequestId, 'allow_once')).rejects.toThrow();

    // Next turn inherits the restored manual mode and executes cleanly.
    await session.sendTurn({ turnId: 'turn-sync-2', text: '重新修改 a.txt' });
    const req2 = await waitForEvent(events, 'approval.requested', ev => ev.turnId === 'turn-sync-2');
    await session.resolveApproval(req2.nativeRequestId, 'allow_once');
    await waitForEvent(events, 'turn.completed', ev => ev.turnId === 'turn-sync-2');

    expect(readFileSync(fileA, 'utf8')).toBe('turn2-a');
    expect(readFileSync(fileB, 'utf8')).toBe('before-b');
  });

  it('interrupt() invalidates pending approvals, prevents subsequent writes/commands, preserves original mode for next turn, and does not replay denied or cancelled operations', async () => {
    const cwd = fixtureDir('hm-int-');
    const fileA = path.join(cwd, 'a.txt');
    const markerFile = path.join(cwd, 'cmd-ran.txt');
    writeFileSync(fileA, 'before-a', 'utf8');

    const model = await createModelFixture([
      multiToolStep([
        { id: 'w-1', name: 'edit_file', args: { path: 'a.txt', oldText: 'before-a', newText: 'after-a' } },
        {
          id: 'cmd-1',
          name: 'run_command',
          args: { command: 'node -e "require(\'node:fs\').writeFileSync(\'cmd-ran.txt\', \'ran\')"' },
        },
      ]),
      // Turn 2 should inherit original auto mode and succeed.
      toolStep('w-2', 'edit_file', { path: 'a.txt', oldText: 'before-a', newText: 'turn2-auto' }),
      { chunks: [{ content: '第二轮成功' }], usage: { prompt_tokens: 6, completion_tokens: 3 } },
    ]);
    cleanups.push(() => model.close());

    const adapter = new HmAdapter('hm', {
      worker: sourceWorker,
      baseUrl: model.baseUrl,
      model: 'dummy',
    });
    const session = await adapter.createSession({ cwd, permissionMode: 'auto' });
    cleanups.push(() => session.dispose());

    const events: NormalizedAdapterEvent[] = [];
    session.onEvent(ev => events.push(ev));

    await session.sendTurn({ turnId: 'turn-int-1', text: '修改并执行命令' });
    const req1 = await waitForEvent(events, 'approval.requested', ev => ev.turnId === 'turn-int-1');

    const interruptPromise = session.interrupt();
    await expect(session.resolveApproval(req1.nativeRequestId, 'allow_once')).rejects.toThrow(/只读|撤销|失效|停止/);
    await expect(session.sendTurn({ turnId: 'turn-int-early', text: '抢跑' })).rejects.toThrow(/正在停止|正忙/);
    await interruptPromise;

    expect(terminalEventsFor(events, 'turn-int-1').map(ev => ev.type)).toEqual(['turn.cancelled']);
    expect(readFileSync(fileA, 'utf8')).toBe('before-a');
    expect(existsSync(markerFile)).toBe(false);
    expect(model.requests).toHaveLength(1);

    // Next turn preserves user's original 'auto' permission mode without replaying old command.
    await session.sendTurn({ turnId: 'turn-int-2', text: '第二轮修改' });
    const req2 = await waitForEvent(events, 'approval.requested', ev => ev.turnId === 'turn-int-2');
    await session.resolveApproval(req2.nativeRequestId, 'allow_once');
    await waitForEvent(events, 'turn.completed', ev => ev.turnId === 'turn-int-2');

    const lastConfirmed = [...events].reverse().find(ev => ev.type === 'config.confirmed');
    expect(lastConfirmed?.type === 'config.confirmed' && lastConfirmed.modeId).toBe('auto');
    expect(readFileSync(fileA, 'utf8')).toBe('turn2-auto');
    expect(existsSync(markerFile)).toBe(false);
  });

  it('stops subsequent write in a consecutive multi-tool sequence after first write was already approved without claiming rollback', async () => {
    const model = await createModelFixture([
      multiToolStep([
        { id: 'w-1', name: 'edit_file', args: { path: 'first.txt', oldText: 'v0', newText: 'v1' } },
        { id: 'w-2', name: 'edit_file', args: { path: 'second.txt', oldText: 'v0', newText: 'v1' } },
      ]),
    ]);
    cleanups.push(() => model.close());

    const cwd = fixtureDir('hm-seq-');
    const firstFile = path.join(cwd, 'first.txt');
    const secondFile = path.join(cwd, 'second.txt');
    writeFileSync(firstFile, 'v0', 'utf8');
    writeFileSync(secondFile, 'v0', 'utf8');

    const adapter = new HmAdapter('hm', {
      worker: sourceWorker,
      baseUrl: model.baseUrl,
      model: 'dummy',
    });
    const session = await adapter.createSession({ cwd, permissionMode: 'manual' });
    cleanups.push(() => session.dispose());

    const events: NormalizedAdapterEvent[] = [];
    session.onEvent(ev => events.push(ev));

    await session.sendTurn({ turnId: 'turn-seq-1', text: '依次修改两个文件' });
    const req1 = await waitForEvent(events, 'approval.requested', ev => ev.turnId === 'turn-seq-1');
    await session.resolveApproval(req1.nativeRequestId, 'allow_once');

    const req2 = await waitForEvent(
      events,
      'approval.requested',
      ev => ev.turnId === 'turn-seq-1' && ev.nativeRequestId !== req1.nativeRequestId,
    );
    expect(readFileSync(firstFile, 'utf8')).toBe('v1');
    expect(readFileSync(secondFile, 'utf8')).toBe('v0');

    await session.updateConfig!({ permissionMode: 'plan' });
    await expect(session.resolveApproval(req2.nativeRequestId, 'allow_once')).rejects.toThrow();

    expect(terminalEventsFor(events, 'turn-seq-1').map(ev => ev.type)).toEqual(['turn.cancelled']);
    expect(readFileSync(firstFile, 'utf8')).toBe('v1');
    expect(readFileSync(secondFile, 'utf8')).toBe('v0');
    expect(model.requests).toHaveLength(1);
  });

  it('does not spuriously cancel an already-plan read-only turn on updateConfig(plan)/syncPermissionMode(plan), while interrupt() still cancels it', async () => {
    const turn1Entered = createDeferred<void>();
    const turn1Release = createDeferred<void>();
    const turn2Entered = createDeferred<void>();
    const turn2Release = createDeferred<void>();

    const model = await createModelFixture([
      async () => {
        turn1Entered.resolve();
        await turn1Release.promise;
        return { chunks: [{ content: '只读分析完成' }], usage: { prompt_tokens: 5, completion_tokens: 3 } };
      },
      async () => {
        turn2Entered.resolve();
        await turn2Release.promise;
        return { chunks: [{ content: '不应送达' }], usage: { prompt_tokens: 5, completion_tokens: 3 } };
      },
      { chunks: [{ content: '第三轮正常完成' }], usage: { prompt_tokens: 4, completion_tokens: 2 } },
    ]);
    cleanups.push(async () => {
      turn1Release.resolve();
      turn2Release.resolve();
      await model.close();
    });

    const cwd = fixtureDir('hm-ro-');
    const adapter = new HmAdapter('hm', {
      worker: sourceWorker,
      baseUrl: model.baseUrl,
      model: 'dummy',
    });
    const session = await adapter.createSession({ cwd, permissionMode: 'plan' });
    cleanups.push(() => session.dispose());

    const events: NormalizedAdapterEvent[] = [];
    session.onEvent(ev => events.push(ev));

    await session.sendTurn({ turnId: 'ro-1', text: '仅分析代码' });
    await turn1Entered.promise;

    // Both plan-switch paths must NOT cancel an already-plan read-only turn.
    session.syncPermissionMode!('plan');
    await session.updateConfig!({ permissionMode: 'plan' });
    expect(terminalEventsFor(events, 'ro-1')).toHaveLength(0);

    turn1Release.resolve();
    await waitForEvent(events, 'turn.completed', ev => ev.turnId === 'ro-1');
    expect(terminalEventsFor(events, 'ro-1').map(ev => ev.type)).toEqual(['turn.completed']);

    // Explicit interrupt() MUST cancel even a read-only plan turn.
    await session.sendTurn({ turnId: 'ro-2', text: '另一轮只读分析' });
    await turn2Entered.promise;
    await session.interrupt();
    expect(terminalEventsFor(events, 'ro-2').map(ev => ev.type)).toEqual(['turn.cancelled']);

    // Session remains reusable after interrupting a plan turn.
    await session.sendTurn({ turnId: 'ro-3', text: '继续只读分析' });
    await waitForEvent(events, 'turn.completed', ev => ev.turnId === 'ro-3');
    expect(terminalEventsFor(events, 'ro-3').map(ev => ev.type)).toEqual(['turn.completed']);
  });

  it('distinguishes cancel receipt from true terminal state, deduplicates duplicate terminal events, and keeps worker reusable when turn completes before cancel', async () => {
    const cwd = fixtureDir('hm-syn-ok-');
    const model = await createModelFixture([]);
    cleanups.push(() => model.close());

    // 1. Cancel receipt { cancelled: true } followed by delayed terminal event (+ duplicate terminal event).
    const delayedWorker = createSyntheticWorker(cwd, 'delayed_terminal_after_cancel_receipt');
    const delayedAdapter = new HmAdapter('hm', {
      worker: delayedWorker,
      baseUrl: model.baseUrl,
      model: 'dummy',
      stopTimeoutMs: 2_000,
    });
    const delayedSession = await delayedAdapter.createSession({ cwd, permissionMode: 'manual' });
    cleanups.push(() => delayedSession.dispose());

    const delayedEvents: NormalizedAdapterEvent[] = [];
    delayedSession.onEvent(ev => delayedEvents.push(ev));

    await delayedSession.sendTurn({ turnId: 'delayed-1', text: 'edit' });
    const delayedReq = await waitForEvent(delayedEvents, 'approval.requested');

    let stopResolved = false;
    const stopPromise = delayedSession.interrupt().then(() => {
      stopResolved = true;
    });

    // After cancel receipt (takes ~10ms) but before delayed terminal event (160ms), stop must NOT claim done.
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(stopResolved).toBe(false);
    await expect(delayedSession.resolveApproval(delayedReq.nativeRequestId, 'allow_once')).rejects.toThrow();
    await expect(delayedSession.sendTurn({ turnId: 'followup-early', text: 'early' })).rejects.toThrow(/正在停止|正忙/);

    await stopPromise;
    expect(stopResolved).toBe(true);
    expect(terminalEventsFor(delayedEvents, 'delayed-1').map(ev => ev.type)).toEqual(['turn.cancelled']);
    expect(delayedSession.isReusable?.()).toBe(true);

    // Follow-up turn succeeds after real terminal event arrived.
    await delayedSession.sendTurn({ turnId: 'followup-1', text: 'next' });
    await waitForEvent(delayedEvents, 'turn.completed', ev => ev.turnId === 'followup-1');

    // 2. Race: turn.completed arrives right before { cancelled: false }.
    const raceWorker = createSyntheticWorker(cwd, 'completed_before_cancel_false');
    const raceAdapter = new HmAdapter('hm', {
      worker: raceWorker,
      baseUrl: model.baseUrl,
      model: 'dummy',
      stopTimeoutMs: 2_000,
    });
    const raceSession = await raceAdapter.createSession({ cwd, permissionMode: 'manual' });
    cleanups.push(() => raceSession.dispose());

    const raceEvents: NormalizedAdapterEvent[] = [];
    raceSession.onEvent(ev => raceEvents.push(ev));

    await raceSession.sendTurn({ turnId: 'race-1', text: 'edit' });
    await waitForEvent(raceEvents, 'approval.requested');

    await raceSession.updateConfig!({ permissionMode: 'plan' });
    expect(terminalEventsFor(raceEvents, 'race-1').map(ev => ev.type)).toEqual(['turn.completed']);
    expect(raceSession.isReusable?.()).toBe(true);
    const confirmed = [...raceEvents].reverse().find(ev => ev.type === 'config.confirmed');
    expect(confirmed?.type === 'config.confirmed' && confirmed.modeId).toBe('plan');
  });

  it('fails explicitly, emits single turn.failed, does not claim rollback, and recycles worker on terminal timeout, invalid cancel receipt, or cancel RPC error', async () => {
    const cwd = fixtureDir('hm-syn-fail-');
    const model = await createModelFixture([]);
    cleanups.push(() => model.close());

    // 1. Worker sends { cancelled: true } receipt but never emits terminal event -> timeout via updateConfig(plan).
    const timeoutWorker = createSyntheticWorker(cwd, 'receipt_without_terminal_timeout');
    const timeoutAdapter = new HmAdapter('hm', {
      worker: timeoutWorker,
      baseUrl: model.baseUrl,
      model: 'dummy',
      stopTimeoutMs: 250,
    });
    const timeoutSession = await timeoutAdapter.createSession({ cwd, permissionMode: 'manual' });
    cleanups.push(() => timeoutSession.dispose());
    const timeoutEvents: NormalizedAdapterEvent[] = [];
    timeoutSession.onEvent(ev => timeoutEvents.push(ev));

    await timeoutSession.sendTurn({ turnId: 'to-1', text: 'edit' });
    await waitForEvent(timeoutEvents, 'approval.requested');
    const confirmedCountBefore = timeoutEvents.filter(ev => ev.type === 'config.confirmed').length;

    await expect(timeoutSession.updateConfig!({ permissionMode: 'plan' })).rejects.toThrow(/无法确认.*不会.*自动回滚/);
    expect(timeoutSession.isReusable?.()).toBe(false);
    expect(timeoutEvents.filter(ev => ev.type === 'config.confirmed')).toHaveLength(confirmedCountBefore);
    const timeoutTerminals = terminalEventsFor(timeoutEvents, 'to-1');
    expect(timeoutTerminals).toHaveLength(1);
    expect(timeoutTerminals[0].type).toBe('turn.failed');
    await expect(timeoutSession.sendTurn({ turnId: 'to-2', text: 'after recycle' })).rejects.toThrow(/已关闭/);

    // 2. Worker replies { cancelled: false } without any terminal event -> error via interrupt().
    const falseWorker = createSyntheticWorker(cwd, 'cancel_false_without_terminal');
    const falseAdapter = new HmAdapter('hm', {
      worker: falseWorker,
      baseUrl: model.baseUrl,
      model: 'dummy',
      stopTimeoutMs: 500,
    });
    const falseSession = await falseAdapter.createSession({ cwd, permissionMode: 'manual' });
    cleanups.push(() => falseSession.dispose());
    const falseEvents: NormalizedAdapterEvent[] = [];
    falseSession.onEvent(ev => falseEvents.push(ev));

    await falseSession.sendTurn({ turnId: 'cf-1', text: 'edit' });
    await waitForEvent(falseEvents, 'approval.requested');

    await expect(falseSession.interrupt()).rejects.toThrow(/无法确认.*不会.*自动回滚/);
    expect(falseSession.isReusable?.()).toBe(false);
    expect(terminalEventsFor(falseEvents, 'cf-1').map(ev => ev.type)).toEqual(['turn.failed']);

    // 3. Worker returns JSON-RPC error on turn/cancel -> handled via syncPermissionMode(plan) without unhandled rejection.
    const errWorker = createSyntheticWorker(cwd, 'cancel_rpc_error');
    const errAdapter = new HmAdapter('hm', {
      worker: errWorker,
      baseUrl: model.baseUrl,
      model: 'dummy',
      stopTimeoutMs: 500,
    });
    const errSession = await errAdapter.createSession({ cwd, permissionMode: 'manual' });
    cleanups.push(() => errSession.dispose());
    const errEvents: NormalizedAdapterEvent[] = [];
    errSession.onEvent(ev => errEvents.push(ev));

    await errSession.sendTurn({ turnId: 'err-1', text: 'edit' });
    await waitForEvent(errEvents, 'approval.requested');

    errSession.syncPermissionMode!('plan');
    const failEvent = await waitForEvent(errEvents, 'turn.failed', ev => ev.turnId === 'err-1');
    expect(failEvent.message).toMatch(/无法确认.*不会.*自动回滚/);
    expect(terminalEventsFor(errEvents, 'err-1').map(ev => ev.type)).toEqual(['turn.failed']);
    await vi.waitFor(() => expect(errSession.isReusable?.()).toBe(false), { timeout: 5_000 });

    // 4. Worker ignores turn/cancel RPC completely -> bounded RPC timeout via interrupt(), single turn.failed, worker recycled.
    const hangWorker = createSyntheticWorker(cwd, 'cancel_rpc_timeout');
    const hangAdapter = new HmAdapter('hm', {
      worker: hangWorker,
      baseUrl: model.baseUrl,
      model: 'dummy',
      stopTimeoutMs: 250,
    });
    const hangSession = await hangAdapter.createSession({ cwd, permissionMode: 'manual' });
    cleanups.push(() => hangSession.dispose());
    const hangEvents: NormalizedAdapterEvent[] = [];
    hangSession.onEvent(ev => hangEvents.push(ev));

    await hangSession.sendTurn({ turnId: 'hang-1', text: 'edit' });
    await waitForEvent(hangEvents, 'approval.requested');

    await expect(hangSession.interrupt()).rejects.toThrow(/无法确认.*不会.*自动回滚/);
    expect(hangSession.isReusable?.()).toBe(false);
    expect(terminalEventsFor(hangEvents, 'hang-1').map(ev => ev.type)).toEqual(['turn.failed']);
  });

  it('preserves strictReadOnly and crash-recovery read-only guards without escalating or cancelling active read-only turns', async () => {
    const strictEntered = createDeferred<void>();
    const strictRelease = createDeferred<void>();
    const recoveryEntered = createDeferred<void>();
    const recoveryRelease = createDeferred<void>();

    const model = await createModelFixture([
      // strictReadOnly active turn
      async () => {
        strictEntered.resolve();
        await strictRelease.promise;
        return { chunks: [{ content: '严格只读完成' }], usage: { prompt_tokens: 4, completion_tokens: 2 } };
      },
      // seed turn for recovery checkpoint
      { chunks: [{ content: 'seed' }], usage: { prompt_tokens: 3, completion_tokens: 2 } },
      // crash-recovery read-only turn
      async () => {
        recoveryEntered.resolve();
        await recoveryRelease.promise;
        return { chunks: [{ content: '核查完成' }], usage: { prompt_tokens: 5, completion_tokens: 2 } };
      },
      // post-recovery writable turn
      toolStep('post-rec-edit', 'edit_file', { path: 'app.txt', oldText: 'before', newText: 'after' }),
      { chunks: [{ content: '恢复后编辑完成' }], usage: { prompt_tokens: 6, completion_tokens: 3 } },
    ]);
    cleanups.push(async () => {
      strictRelease.resolve();
      recoveryRelease.resolve();
      await model.close();
    });

    const cwd = fixtureDir('hm-guard-cwd-');
    const stateDir = fixtureDir('hm-guard-state-');
    const targetFile = path.join(cwd, 'app.txt');
    writeFileSync(targetFile, 'before', 'utf8');

    const adapter = new HmAdapter('hm', {
      worker: sourceWorker,
      baseUrl: model.baseUrl,
      model: 'dummy',
      stateDir,
    });

    // 1. strictReadOnly session: neither escalates nor spuriously cancels active read-only turn.
    const strictSession = await adapter.createSession({ cwd, permissionMode: 'auto', strictReadOnly: true });
    cleanups.push(() => strictSession.dispose());
    const strictEvents: NormalizedAdapterEvent[] = [];
    strictSession.onEvent(ev => strictEvents.push(ev));

    await strictSession.sendTurn({ turnId: 'strict-ro-1', text: '只读核查' });
    await strictEntered.promise;
    await strictSession.updateConfig!({ permissionMode: 'manual' });
    strictSession.syncPermissionMode!('auto');
    strictSession.syncPermissionMode!('plan');
    await strictSession.updateConfig!({ permissionMode: 'plan' });
    expect(terminalEventsFor(strictEvents, 'strict-ro-1')).toHaveLength(0);

    strictRelease.resolve();
    await waitForEvent(strictEvents, 'turn.completed', ev => ev.turnId === 'strict-ro-1');
    const strictModes = strictEvents
      .filter((ev): ev is Extract<NormalizedAdapterEvent, { type: 'config.confirmed' }> => ev.type === 'config.confirmed')
      .map(ev => ev.modeId);
    expect(strictModes.every(m => m === 'plan')).toBe(true);
    await strictSession.dispose();

    // 2. Crash-recovery pendingSideEffect session.
    const seedSession = await adapter.createSession({ cwd, permissionMode: 'manual' });
    cleanups.push(() => seedSession.dispose());
    const nativeId = seedSession.nativeSessionId!;
    const seedEvents: NormalizedAdapterEvent[] = [];
    seedSession.onEvent(ev => seedEvents.push(ev));
    await seedSession.sendTurn({ turnId: 'seed-1', text: 'seed' });
    await waitForEvent(seedEvents, 'turn.completed', ev => ev.turnId === 'seed-1');
    await seedSession.dispose();

    const ckptPath = path.join(stateDir, `${nativeId}.json`);
    const ckpt = JSON.parse(readFileSync(ckptPath, 'utf8'));
    ckpt.pendingSideEffect = {
      toolCallId: 'tool-crash-stop-test',
      turnId: 'crashed-turn',
      toolName: 'edit_file',
      target: 'app.txt',
      startedAt: new Date().toISOString(),
    };
    writeFileSync(ckptPath, JSON.stringify(ckpt, null, 2) + '\n', 'utf8');

    const recSession = await adapter.createSession({
      cwd,
      permissionMode: 'manual',
      nativeSessionId: nativeId,
    });
    cleanups.push(() => recSession.dispose());
    const recEvents: NormalizedAdapterEvent[] = [];
    recSession.onEvent(ev => recEvents.push(ev));

    await recSession.sendTurn({ turnId: 'rec-ro-1', text: '先只读核查' });
    await recoveryEntered.promise;

    // Attempting to escalate during recovery must stay in plan, and syncPermissionMode('plan') must not cancel recovery turn.
    await recSession.updateConfig!({ permissionMode: 'auto' });
    recSession.syncPermissionMode!('plan');
    recSession.syncPermissionMode!('manual');
    expect(terminalEventsFor(recEvents, 'rec-ro-1')).toHaveLength(0);
    const recModes = recEvents
      .filter((ev): ev is Extract<NormalizedAdapterEvent, { type: 'config.confirmed' }> => ev.type === 'config.confirmed')
      .map(ev => ev.modeId);
    expect(recModes.every(m => m === 'plan')).toBe(true);

    recoveryRelease.resolve();
    await waitForEvent(recEvents, 'turn.completed', ev => ev.turnId === 'rec-ro-1');

    // After recovery succeeds, user's restored 'manual' policy takes effect on the next turn.
    await recSession.sendTurn({ turnId: 'post-rec-1', text: '核查后修改' });
    const approval = await waitForEvent(recEvents, 'approval.requested', ev => ev.turnId === 'post-rec-1');
    await recSession.resolveApproval(approval.nativeRequestId, 'allow_once');
    await waitForEvent(recEvents, 'turn.completed', ev => ev.turnId === 'post-rec-1');
    expect(readFileSync(targetFile, 'utf8')).toBe('after');
  });

  it('does not deadlock with an asynchronous serialized host event queue attempting auto-approval during plan switch', async () => {
    const model = await createModelFixture([
      toolStep('auto-w-1', 'edit_file', { path: 'app.txt', oldText: 'before', newText: 'after' }),
    ]);
    cleanups.push(() => model.close());

    const cwd = fixtureDir('hm-queue-');
    const file = path.join(cwd, 'app.txt');
    writeFileSync(file, 'before', 'utf8');

    const adapter = new HmAdapter('hm', {
      worker: sourceWorker,
      baseUrl: model.baseUrl,
      model: 'dummy',
    });
    const session = await adapter.createSession({ cwd, permissionMode: 'auto' });
    cleanups.push(() => session.dispose());

    const events: NormalizedAdapterEvent[] = [];
    const autoApproveErrors: unknown[] = [];
    const approvalSeen = createDeferred<void>();
    let hostQueue = Promise.resolve();

    session.onEvent((ev) => {
      events.push(ev);
      hostQueue = hostQueue.then(async () => {
        if (ev.type === 'approval.requested') {
          approvalSeen.resolve();
          // Simulate host async commit / auto-policy latency racing with updateConfig(plan).
          await new Promise(resolve => setTimeout(resolve, 30));
          try {
            await session.resolveApproval(ev.nativeRequestId, 'allow_once');
          } catch (err) {
            autoApproveErrors.push(err);
          }
        }
      });
    });

    await session.sendTurn({ turnId: 'queue-1', text: '自动修改' });
    await approvalSeen.promise;

    await session.updateConfig!({ permissionMode: 'plan' });
    await hostQueue;

    expect(autoApproveErrors).toHaveLength(1);
    expect(terminalEventsFor(events, 'queue-1').map(ev => ev.type)).toEqual(['turn.cancelled']);
    expect(readFileSync(file, 'utf8')).toBe('before');
  });
});

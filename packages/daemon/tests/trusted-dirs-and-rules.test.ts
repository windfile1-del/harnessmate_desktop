import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { HarnessMateStore } from './support/compat-store.js';
import { DaemonEventBus } from '../src/core/event-bus.js';
import { RequestBroker } from '../src/plugins/requests-default/index.js';
import type { PluginManager } from '../src/plugins/plugin-manager.js';

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

const delay = (ms = 25) => new Promise((resolve) => setTimeout(resolve, ms));

function makeDirs() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-trusted-dirs-'));
  cleanup.push(() => fs.rmSync(root, { recursive: true, force: true }));
  const cwd = path.join(root, 'workspace');
  const extraA = path.join(root, 'extra-a');
  const extraB = path.join(root, 'extra-b');
  const outside = path.join(root, 'outside');
  for (const dir of [cwd, extraA, extraB, outside]) fs.mkdirSync(dir, { recursive: true });
  return { root, cwd, extraA, extraB, outside };
}

async function policyEnv(mode: 'auto' | 'accept_edits' | 'manual', cwd: string) {
  let service: any;
  const { apply } = await import('../../../plugins/bundled/hm.plugin.approval-policy-default/index.mjs');
  apply({
    provide: (_name: string, value: unknown) => {
      service = value;
    },
  });
  const store = new HarnessMateStore(':memory:');
  store.createWorkspace({
    id: 'w',
    name: 'W',
    rootPath: cwd,
    isGitRepo: false,
    gitBranch: null,
    createdAt: 1,
  });
  store.createSession({
    id: 's1',
    workspaceId: 'w',
    harnessId: 'test',
    harnessKind: 'acp',
    nativeSessionId: 'native',
    cwd,
    worktreeBranch: null,
    title: 'S1',
    status: 'idle',
    model: null,
    reasoningEffort: null,
    permissionMode: mode,
    lastSeq: 0,
    createdAt: 1,
    updatedAt: 1,
  });
  const pm = {
    resolveCapabilityBinding: () => ({ instanceId: 'policy-instance' }),
    host: {
      getServiceByInstance: () => service,
      listServiceProviders: () => [{ instanceId: 'policy-instance', version: 'test-v1' }],
      onServicesChanged: () => () => {},
    },
  } as unknown as PluginManager;
  const broker = new RequestBroker({ store, eventBus: new DaemonEventBus(), getPluginManager: () => pm }, 'requests');
  cleanup.push(() => {
    broker.stop();
    store.close();
  });
  return { store, broker };
}

describe('equal-trust multiple executable workspace directories', () => {
  it('treats multiple verified directories identically to cwd while blocking escapes and sensitive rules', async () => {
    const { cwd, extraA, extraB, outside } = makeDirs();
    const { broker } = await policyEnv('auto', cwd);

    const hasOutsideNote = (targetPath: string, toolKind: 'file_edit' | 'file_read' | 'shell', extraDirs?: string[]) =>
      broker.rules
        .evaluateLocalRules({
          approvalId: 'a',
          sessionId: 's1',
          workspaceId: 'w',
          cwd,
          additionalTrustedDirs: extraDirs,
          kind: toolKind === 'file_edit' ? 'file_change_approval' : 'command_approval',
          toolName: toolKind === 'shell' ? 'run_command' : toolKind,
          toolKind,
          summary: toolKind,
          input: { path: targetPath },
          riskLevel: 'low',
        })
        .some((note) => note.label === '越界路径访问 (工作区外部)');

    expect(hasOutsideNote(path.join(extraA, 'a.ts'), 'file_edit')).toBe(true);
    expect(hasOutsideNote(path.join(extraB, 'b.ts'), 'file_read')).toBe(true);

    broker.rules.editGrants.change('s1', cwd, extraA, false);
    broker.rules.editGrants.change('s1', cwd, extraB, false);

    const verified = broker.rules.editGrants.verifiedDirectories('s1');
    expect(verified).toEqual([path.resolve(extraA), path.resolve(extraB)]);
    expect(broker.rules.editGrants.verifiedDirectories('other-session')).toEqual([]);

    expect(hasOutsideNote(path.join(extraA, 'sub', 'a.ts'), 'file_edit', verified)).toBe(false);
    expect(hasOutsideNote(path.join(extraB, 'b.ts'), 'file_read', verified)).toBe(false);
    expect(hasOutsideNote(path.join(extraA, 'build.ps1'), 'shell', verified)).toBe(false);
    expect(hasOutsideNote(path.join(outside, 'secret.txt'), 'file_read', verified)).toBe(true);

    // Junction/symlink escaping a trusted directory must still be flagged as out-of-workspace.
    const link = path.join(extraA, 'escape-link');
    fs.symlinkSync(outside, link, 'junction');
    expect(hasOutsideNote(path.join(link, 'file.ts'), 'file_edit', verified)).toBe(true);

    // Built-in sensitive file rules still fire inside added directories.
    const envNotes = broker.rules.evaluateLocalRules({
      approvalId: 'env',
      sessionId: 's1',
      workspaceId: 'w',
      cwd,
      additionalTrustedDirs: verified,
      kind: 'file_change_approval',
      toolName: 'edit_file',
      toolKind: 'file_edit',
      summary: 'edit env',
      input: { path: path.join(extraA, '.env') },
      riskLevel: 'low',
    });
    expect(envNotes.some((n) => n.label.includes('.env'))).toBe(true);
    expect(envNotes.some((n) => n.label === '越界路径访问 (工作区外部)')).toBe(false);

    // Removing a directory on disk fails closed.
    fs.rmSync(extraB, { recursive: true, force: true });
    expect(broker.rules.editGrants.verifiedDirectories('s1')).toEqual([path.resolve(extraA)]);
  });

  it('auto-approves commands and edits inside added dirs in auto mode and matches accept_edits semantics', async () => {
    const { cwd, extraA, extraB } = makeDirs();
    const { broker } = await policyEnv('auto', cwd);

    const submit = async (
      id: string,
      kind: 'command_approval' | 'file_change_approval',
      toolKind: 'shell' | 'file_edit',
      filePath: string,
    ) => {
      broker.register(
        {
          approval: {
            id,
            sessionId: 's1',
            nativeRequestId: id,
            kind,
            toolName: toolKind === 'shell' ? 'run_command' : 'edit_file',
            toolKind,
            summary: toolKind,
            input: { path: filePath },
            riskLevel: 'medium',
            supportedDecisions: ['allow_once', 'deny'],
            status: 'pending',
            decision: null,
            createdAt: Date.now(),
          },
          workspaceId: 'w',
          origin: {
            providerInstanceId: 'driver-a',
            driverGeneration: 'g',
            nativeRequestId: id,
            turnId: 'turn',
            connectionId: 'conn',
          },
          deadlineAtMs: Date.now() + 30000,
          idempotencyKey: id,
        },
        { deliver: async () => 'acknowledged' },
      );
      await delay();
      return broker.get(id)?.status;
    };

    expect(await submit('cmd-before', 'command_approval', 'shell', path.join(extraA, 'script.ps1'))).toBe('pending');
    broker.rules.editGrants.change('s1', cwd, extraA, false);
    broker.rules.editGrants.change('s1', cwd, extraB, false);
    expect(await submit('cmd-after', 'command_approval', 'shell', path.join(extraA, 'script.ps1'))).toBe('approved');
    expect(await submit('edit-after', 'file_change_approval', 'file_edit', path.join(extraB, 'code.ts'))).toBe(
      'approved',
    );
    broker.rules.editGrants.change('s1', cwd, extraA, true);
    expect(await submit('cmd-revoked', 'command_approval', 'shell', path.join(extraA, 'script.ps1'))).toBe('pending');

    // In accept_edits mode, file edits in trusted dirs are auto-approved while commands stay pending (same as cwd).
    const acceptEnv = await policyEnv('accept_edits', cwd);
    acceptEnv.broker.rules.editGrants.change('s1', cwd, extraB, false);
    const submitAccept = async (
      id: string,
      kind: 'command_approval' | 'file_change_approval',
      toolKind: 'shell' | 'file_edit',
      filePath: string,
    ) => {
      acceptEnv.broker.register(
        {
          approval: {
            id,
            sessionId: 's1',
            nativeRequestId: id,
            kind,
            toolName: toolKind === 'shell' ? 'run_command' : 'edit_file',
            toolKind,
            summary: toolKind,
            input: { path: filePath },
            riskLevel: 'medium',
            supportedDecisions: ['allow_once', 'deny'],
            status: 'pending',
            decision: null,
            createdAt: Date.now(),
          },
          workspaceId: 'w',
          origin: {
            providerInstanceId: 'driver-a',
            driverGeneration: 'g',
            nativeRequestId: id,
            turnId: 'turn',
            connectionId: 'conn',
          },
          deadlineAtMs: Date.now() + 30000,
          idempotencyKey: id,
        },
        { deliver: async () => 'acknowledged' },
      );
      await delay();
      return acceptEnv.broker.get(id)?.status;
    };
    expect(await submitAccept('ae-edit', 'file_change_approval', 'file_edit', path.join(extraB, 'a.ts'))).toBe(
      'approved',
    );
    expect(await submitAccept('ae-cmd', 'command_approval', 'shell', path.join(extraB, 'run.ps1'))).toBe('pending');
  });
});

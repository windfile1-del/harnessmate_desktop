import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AttachmentService } from '../src/core/attachment-service.js';
import { DaemonEventBus } from '../src/core/event-bus.js';
import { buildPromptWithFileAttachments } from '../src/harnesses/codex-adapter.js';
import { RequestBroker } from '../src/plugins/requests-default/index.js';
import type { PluginManager } from '../src/plugins/plugin-manager.js';
import { HarnessMateStore } from './support/compat-store.js';

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

const delay = (ms = 30) => new Promise((resolve) => setTimeout(resolve, ms));

describe('approval notification suppression in auto mode & zero-copy local file refs', () => {
  it('only emits approval_needed attention when a request stays pending after policy evaluation', async () => {
    let policyService: any;
    const { apply } = await import('../../../plugins/bundled/hm.plugin.approval-policy-default/index.mjs');
    apply({
      provide: (_name: string, value: unknown) => {
        policyService = value;
      },
    });
    const store = new HarnessMateStore(':memory:');
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-notify-policy-'));
    cleanup.push(() => {
      store.close();
      fs.rmSync(cwd, { recursive: true, force: true });
    });
    store.createWorkspace({ id: 'w', name: 'W', rootPath: cwd, isGitRepo: false, gitBranch: null, createdAt: 1 });
    store.createSession({
      id: 's-auto',
      workspaceId: 'w',
      harnessId: 'test',
      harnessKind: 'acp',
      nativeSessionId: 'n1',
      cwd,
      worktreeBranch: null,
      title: 'Auto',
      status: 'idle',
      model: null,
      reasoningEffort: null,
      permissionMode: 'auto',
      lastSeq: 0,
      createdAt: 1,
      updatedAt: 1,
    });
    store.createSession({
      id: 's-manual',
      workspaceId: 'w',
      harnessId: 'test',
      harnessKind: 'acp',
      nativeSessionId: 'n2',
      cwd,
      worktreeBranch: null,
      title: 'Manual',
      status: 'idle',
      model: null,
      reasoningEffort: null,
      permissionMode: 'manual',
      lastSeq: 0,
      createdAt: 1,
      updatedAt: 1,
    });
    const eventBus = new DaemonEventBus();
    const notices: Array<{ sessionId: string; approvalId?: string; kind: string }> = [];
    eventBus.subscribeAttention((item) => {
      if (item.kind === 'approval_needed') {
        notices.push({ sessionId: item.sessionId, approvalId: item.approvalId, kind: item.kind });
      }
    });
    const pm = {
      resolveCapabilityBinding: () => ({ instanceId: 'policy-inst' }),
      host: {
        getServiceByInstance: () => policyService,
        listServiceProviders: () => [{ instanceId: 'policy-inst', version: 'v1' }],
        onServicesChanged: () => () => {},
      },
    } as unknown as PluginManager;
    const broker = new RequestBroker({ store, eventBus, getPluginManager: () => pm }, 'requests');
    cleanup.push(() => broker.stop());

    const submit = (id: string, sessionId: string, riskLevel: 'low' | 'medium' | 'high' = 'medium') =>
      broker.register(
        {
          approval: {
            id,
            sessionId,
            nativeRequestId: id,
            kind: 'command_approval',
            toolName: 'run_command',
            toolKind: 'shell',
            summary: `cmd-${id}`,
            input: { command: 'echo ok' },
            riskLevel,
            supportedDecisions: ['allow_once', 'deny'],
            status: 'pending',
            decision: null,
            createdAt: Date.now(),
          },
          workspaceId: 'w',
          origin: {
            providerInstanceId: 'driver',
            driverGeneration: 'g',
            nativeRequestId: id,
            turnId: 't1',
            connectionId: 'c1',
          },
          deadlineAtMs: Date.now() + 30_000,
          idempotencyKey: id,
        },
        { deliver: async () => 'acknowledged' },
      );

    // Auto-approved low/medium command must NOT emit approval_needed notification.
    submit('auto-ok', 's-auto', 'medium');
    await delay(40);
    expect(broker.get('auto-ok')?.status).toBe('approved');
    expect(notices.filter((n) => n.approvalId === 'auto-ok')).toHaveLength(0);

    // High-risk request in auto mode stays pending and MUST notify once.
    submit('auto-high', 's-auto', 'high');
    await delay(40);
    expect(broker.get('auto-high')?.status).toBe('pending');
    expect(notices.filter((n) => n.approvalId === 'auto-high')).toHaveLength(1);

    // Manual mode request stays pending and MUST notify once.
    submit('manual-req', 's-manual', 'low');
    await delay(40);
    expect(broker.get('manual-req')?.status).toBe('pending');
    expect(notices.filter((n) => n.approvalId === 'manual-req')).toHaveLength(1);
  });

  it('stores local file and directory refs without copying bytes and includes parent root in prompt header', () => {
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-local-ref-'));
    const attachRoot = path.join(temp, 'attachments');
    const sourceDir = path.join(temp, 'external-docs');
    const sourceFile = path.join(sourceDir, 'spec.txt');
    fs.mkdirSync(sourceDir, { recursive: true });
    fs.writeFileSync(sourceFile, 'large-file-content-never-copied', 'utf8');
    cleanup.push(() => fs.rmSync(temp, { recursive: true, force: true }));

    const svc = new AttachmentService(attachRoot);
    const fileAtt = svc.saveSessionAttachment('sess-1', {
      name: 'spec.txt',
      kind: 'file_ref',
      sourcePath: sourceFile,
    });
    const dirAtt = svc.saveSessionAttachment('sess-1', {
      name: 'external-docs',
      kind: 'file_ref',
      sourcePath: sourceDir,
    });

    expect(fileAtt.kind).toBe('file_ref');
    expect(fileAtt.path).toBe(path.resolve(sourceFile));
    expect(fileAtt.relativePath).toBeUndefined();
    expect(dirAtt.mimeType).toBe('inode/directory');
    expect(dirAtt.sizeBytes).toBe(0);
    // Session attachment folder must remain completely empty (zero bytes copied!).
    expect(fs.readdirSync(path.join(attachRoot, 'sess-1'))).toEqual([]);

    const prompt = buildPromptWithFileAttachments('请阅读这些材料', [
      fileAtt,
      dirAtt,
      { id: 'ws1', kind: 'file_ref', name: 'a.ts', relativePath: 'src/a.ts' },
    ]);
    expect(prompt).toContain(`[Attached local file: ${path.resolve(sourceFile)} (root: ${path.resolve(sourceDir)})]`);
    expect(prompt).toContain(`[Attached local directory: ${path.resolve(sourceDir)}]`);
    expect(prompt).toContain('[Attached file: src/a.ts]');
  });
});

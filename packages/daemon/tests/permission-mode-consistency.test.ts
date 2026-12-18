import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ApprovalCenterService } from '../src/core/approval-center-service.js';
import {
  classifyAcpRisk,
  evaluateClientGuardPermissionPolicy,
  inferAcpToolKind,
} from '../src/harnesses/acp/strict-acp-adapter.js';
import { parseIncomingWireRequest } from '../src/harnesses/agy/native/requests/wire-codec.js';
import { ClaudeStreamJsonAdapter } from '../src/harnesses/claude-adapter.js';
import { HarnessMateStore } from './support/compat-store.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const root = process.env.TEMP || os.tmpdir();
  const dir = fs.mkdtempSync(path.join(root, prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Permission mode consistency across AGY, ACP, Claude & Approval Policy', () => {
  it('classifies ACP & AGY native shell/MCP/edit requests accurately instead of blanket-high shell risk', () => {
    expect(classifyAcpRisk('shell', 'Get-ChildItem -Force "D:\\work"')).toBe('low');
    expect(classifyAcpRisk('shell', 'git status -sb')).toBe('low');
    expect(classifyAcpRisk('shell', 'pnpm --filter @harnessmate/daemon test')).toBe('medium');
    expect(classifyAcpRisk('shell', 'rm -rf /')).toBe('high');
    expect(classifyAcpRisk('shell', 'git push --force origin main')).toBe('high');
    expect(classifyAcpRisk('shell', 'Remove-Item C:\\work -Recurse -Force')).toBe('high');

    expect(
      inferAcpToolKind({ kind: 'execute', title: 'MCP Tool hm_session_read' }),
    ).toBe('mcp');
    expect(classifyAcpRisk('mcp', 'MCP Tool hm_session_read')).toBe('low');

    expect(
      inferAcpToolKind({
        title: 'File ai-chat.html',
        rawInput: { Path: 'ai-chat.html', Content: '<html></html>' },
      }),
    ).toBe('file_edit');

    const nativeReadonly = parseIncomingWireRequest('session/request_permission', {
      sessionId: 'agy-1',
      toolCall: {
        toolCallId: 'tc_1',
        kind: 'execute',
        title: 'Get-ChildItem',
        rawInput: { CommandLine: 'Get-ChildItem -Force .' },
      },
      options: [{ optionId: 'allow_once', kind: 'allow_once', name: 'Allow' }],
    });
    expect(nativeReadonly.ok && nativeReadonly.parsed.riskLevel).toBe('low');

    const nativeNormal = parseIncomingWireRequest('session/request_permission', {
      sessionId: 'agy-1',
      toolCall: {
        toolCallId: 'tc_2',
        kind: 'execute',
        title: 'Run tests',
        rawInput: { CommandLine: 'pnpm test' },
      },
      options: [{ optionId: 'allow_once', kind: 'allow_once', name: 'Allow' }],
    });
    expect(nativeNormal.ok && nativeNormal.parsed.riskLevel).toBe('medium');

    const nativeDestructive = parseIncomingWireRequest('session/request_permission', {
      sessionId: 'agy-1',
      toolCall: {
        toolCallId: 'tc_3',
        kind: 'execute',
        title: 'Force push',
        rawInput: { CommandLine: 'git push --force origin main' },
      },
      options: [{ optionId: 'allow_once', kind: 'allow_once', name: 'Allow' }],
    });
    expect(nativeDestructive.ok && nativeDestructive.parsed.riskLevel).toBe('high');

    const nativeMcp = parseIncomingWireRequest('session/request_permission', {
      sessionId: 'agy-1',
      toolCall: {
        toolCallId: 'tc_4',
        kind: 'execute',
        title: 'MCP Tool hm_session_read',
      },
      options: [{ optionId: 'allow_once', kind: 'allow_once', name: 'Allow' }],
    });
    expect(nativeMcp.ok && nativeMcp.parsed.toolKind).toBe('mcp');
  });

  it('does not false-positive .key inside HTML/JS diff bodies while still blocking real .env/.key paths and destructive CommandLine', () => {
    const dir = makeTempDir('hm-perm-rules-');
    const store = new HarnessMateStore(path.join(dir, 'test.db'));
    const svc = new ApprovalCenterService(store);
    try {
      // Editing ai-chat.html whose diff body mentions `e.key === "Enter"` must NOT trigger .env/.key rule
      const htmlNotes = svc.evaluateLocalRules({
        approvalId: 'a_html',
        sessionId: 's1',
        workspaceId: 'w1',
        cwd: dir,
        kind: 'file_change_approval',
        toolName: 'File ai-chat.html',
        toolKind: 'file_edit',
        summary: 'File ai-chat.html',
        input: { Path: path.join(dir, 'ai-chat.html'), Content: 'if (e.key === "Enter") send();' },
        diffPreview: '+ if (e.key === "Enter") { submit(item.key); }',
        riskLevel: 'medium',
      });
      expect(htmlNotes).toHaveLength(0);

      // Editing an actual private key file MUST still trigger high risk
      const keyFileNotes = svc.evaluateLocalRules({
        approvalId: 'a_key',
        sessionId: 's1',
        workspaceId: 'w1',
        cwd: dir,
        kind: 'file_change_approval',
        toolName: 'File server.key',
        toolKind: 'file_edit',
        summary: 'File server.key',
        input: { Path: path.join(dir, 'server.key') },
        riskLevel: 'medium',
      });
      expect(keyFileNotes.some((n) => n.risk === 'high')).toBe(true);

      // Reading a file outside workspace is medium (annotated, does not break auto/accept_edits),
      // while writing outside workspace remains high risk.
      const readOutside = svc.evaluateLocalRules({
        approvalId: 'a_ro',
        sessionId: 's1',
        workspaceId: 'w1',
        cwd: dir,
        kind: 'command_approval',
        toolName: 'File ../../outside/readme.txt',
        toolKind: 'file_read',
        summary: 'File ../../outside/readme.txt',
        input: {},
        riskLevel: 'low',
      });
      expect(readOutside.every((n) => n.risk === 'medium')).toBe(true);

      const writeOutside = svc.evaluateLocalRules({
        approvalId: 'a_wo',
        sessionId: 's1',
        workspaceId: 'w1',
        cwd: dir,
        kind: 'file_change_approval',
        toolName: 'File ../../outside/hosts',
        toolKind: 'file_edit',
        summary: 'File ../../outside/hosts',
        input: { TargetFile: '../../outside/hosts' },
        riskLevel: 'medium',
      });
      expect(writeOutside.some((n) => n.risk === 'high')).toBe(true);

      // AGY PascalCase CommandLine destructive command is still caught as critical
      const agyCmdNotes = svc.evaluateLocalRules({
        approvalId: 'a_cmd',
        sessionId: 's1',
        workspaceId: 'w1',
        cwd: dir,
        kind: 'command_approval',
        toolName: 'Run shell',
        toolKind: 'shell',
        summary: 'Run shell',
        input: { CommandLine: 'git push --force origin main' },
        riskLevel: 'medium',
      });
      expect(agyCmdNotes.some((n) => n.risk === 'critical')).toBe(true);
    } finally {
      store.close();
    }
  });

  it('guards user questions in evaluateClientGuardPermissionPolicy and infers file_edit for accept_edits', () => {
    const opts = [
      { optionId: 'allow_once', kind: 'allow_once', name: 'Allow' },
      { optionId: 'allow_session', kind: 'allow_always', name: 'Allow always' },
    ];
    // Interaction question MUST NOT be auto-approved even in auto mode
    expect(
      evaluateClientGuardPermissionPolicy(
        { toolCall: { toolCallId: 'interaction_123', title: 'Choose option' } },
        opts,
        'auto',
      ),
    ).toBeNull();
    expect(
      evaluateClientGuardPermissionPolicy(
        { toolCall: { kind: 'question', title: 'Choose option' } },
        opts,
        'auto',
      ),
    ).toBeNull();

    // File edit without explicit kind is still recognized in accept_edits mode
    const editRes = evaluateClientGuardPermissionPolicy(
      {
        toolCall: {
          title: 'File app.ts',
          rawInput: { Path: 'app.ts', Content: 'export const x = 1;' },
        },
      },
      opts,
      'accept_edits',
    );
    expect(editRes).toEqual({ outcome: { outcome: 'selected', optionId: 'allow_once' } });
  });

  it('signals E_PENDING_NEXT_SESSION when Claude CLI permissionMode changes and marks AskUserQuestion as user_question', async () => {
    const dir = makeTempDir('hm-claude-perm-');
    const mockScript = path.join(dir, 'mock-claude.mjs');
    fs.writeFileSync(
      mockScript,
      `
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.type === 'user') {
    process.stdout.write(JSON.stringify({
      type: 'control_request',
      request_id: 'q_1',
      request: {
        subtype: 'can_use_tool',
        tool_name: 'AskUserQuestion',
        input: { questions: [{ question: 'Proceed with deploy?', options: [{ label: 'Yes' }] }] },
      },
    }) + '\\n');
  } else if (msg.type === 'control_response') {
    process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', result: 'done' }) + '\\n');
  }
});
`,
      'utf8',
    );
    const wrapper =
      process.platform === 'win32'
        ? path.join(dir, 'mock-claude.cmd')
        : path.join(dir, 'mock-claude.sh');
    fs.writeFileSync(
      wrapper,
      process.platform === 'win32'
        ? `@echo off\r\n"${process.execPath}" "${mockScript}" %*\r\n`
        : `#!/bin/sh\nexec "${process.execPath}" "${mockScript}" "$@"\n`,
      'utf8',
    );
    if (process.platform !== 'win32') fs.chmodSync(wrapper, 0o755);

    const adapter = new ClaudeStreamJsonAdapter(wrapper);
    const handle = await adapter.createSession({ cwd: dir, permissionMode: 'manual' });
    const events: Array<Record<string, unknown>> = [];
    handle.onEvent((ev) => events.push(ev as unknown as Record<string, unknown>));

    try {
      await expect(handle.updateConfig?.({ permissionMode: 'auto' })).rejects.toMatchObject({
        code: 'E_PENDING_NEXT_SESSION',
      });

      await handle.sendTurn({ turnId: 't_q', text: 'ask me' });
      const deadline = Date.now() + 4000;
      let qEv: Record<string, unknown> | undefined;
      while (Date.now() < deadline) {
        qEv = events.find((e) => e.type === 'approval.requested' && e.toolName === 'AskUserQuestion');
        if (qEv) break;
        await new Promise((r) => setTimeout(r, 30));
      }
      expect(qEv).toBeDefined();
      expect(qEv?.kind).toBe('user_question');
      await handle.resolveApproval(String(qEv?.nativeRequestId), 'allow_once', 'Yes');
    } finally {
      await handle.dispose();
    }
  });
});

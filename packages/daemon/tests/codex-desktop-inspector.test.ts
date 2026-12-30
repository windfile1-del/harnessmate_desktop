import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { TurnBlockRecord } from '@harnessmate/protocol';
import {
  aggregateCodexDesktopData,
  readCodexSubagentTranscript,
} from '../src/plugins/harness-codex-default/desktop-inspector.js';

const tempDirs: string[] = [];

function makeTemp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length) {
    try {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    } catch {
      // ignore on Windows
    }
  }
});

describe('Codex Desktop inspector', () => {
  it('aggregates subagents, telemetry, local skills, worktrees, and reads child rollout without leaking parent thread', () => {
    const codexHome = makeTemp('hm-codex-home-');
    const cwd = makeTemp('hm-codex-cwd-');
    const parentThread = '01a2parent-0001';
    const childThread = '01a2child-0002';

    // Create skills (workspace + user)
    fs.mkdirSync(path.join(cwd, '.codex', 'skills', 'code-audit'), { recursive: true });
    fs.writeFileSync(
      path.join(cwd, '.codex', 'skills', 'code-audit', 'SKILL.md'),
      '---\nname: code-audit\ndescription: Audit local diffs for security & regressions\n---\nBody',
    );
    fs.mkdirSync(path.join(codexHome, 'skills', 'release-check'), { recursive: true });
    fs.writeFileSync(
      path.join(codexHome, 'skills', 'release-check', 'SKILL.md'),
      '---\nname: release-check\ndescription: Pre-release validation\n---\nBody',
    );

    // Create worktree
    fs.mkdirSync(path.join(codexHome, 'worktrees', 'wt01', 'repo-a'), { recursive: true });

    // Create rollout JSONLs
    const dayDir = path.join(codexHome, 'sessions', '2026', '12', '26');
    fs.mkdirSync(dayDir, { recursive: true });
    fs.writeFileSync(
      path.join(dayDir, `rollout-2026-12-26T10-00-00-${parentThread}.jsonl`),
      JSON.stringify({
        timestamp: '2026-12-26T10:00:00Z',
        type: 'response_item',
        payload: { type: 'message', role: 'assistant', content: [{ text: 'PARENT_SECRET' }] },
      }) + '\n',
    );
    fs.writeFileSync(
      path.join(dayDir, `rollout-2026-12-26T10-01-00-${childThread}.jsonl`),
      [
        JSON.stringify({
          timestamp: '2026-12-26T10:01:00Z',
          type: 'response_item',
          payload: { type: 'message', role: 'user', content: [{ text: 'Audit auth module' }] },
        }),
        JSON.stringify({
          timestamp: '2026-12-26T10:01:04Z',
          type: 'response_item',
          payload: { type: 'function_call', name: 'exec_command', arguments: '{"cmd":"vitest"}' },
        }),
        JSON.stringify({
          timestamp: '2026-12-26T10:01:08Z',
          type: 'response_item',
          payload: { type: 'message', role: 'assistant', content: [{ text: 'Auth audit passed with 0 findings.' }] },
        }),
      ].join('\n') + '\n',
    );

    const items: TurnBlockRecord[] = [
      {
        itemId: 'codex_subagent_1',
        sessionId: 'sess_1',
        schemaVersion: 2,
        turnId: 't1',
        seq: 1,
        instanceId: 'codex',
        driverId: 'codex',
        blockType: 'ext:codex.subagent',
        status: 'completed',
        title: 'Codex 原生子 Agent · security-auditor',
        textBody: 'Audit finished',
        payload: {
          role: 'security-auditor',
          agentThreadId: childThread,
          tool: 'spawn_agent',
          actionLabel: '启动子代理',
          model: 'gpt-6.3-astra',
          reasoningEffort: 'high',
          prompt: 'Audit auth module',
        },
        outputOmitted: false,
        omittedBytes: 0,
        createdAt: 1000,
        updatedAt: 2000,
      },
      {
        itemId: 'codex_ctx_t1',
        sessionId: 'sess_1',
        schemaVersion: 2,
        turnId: 't1',
        seq: 2,
        instanceId: 'codex',
        driverId: 'codex',
        blockType: 'ext:codex.context_telemetry',
        status: 'completed',
        title: 'Codex Context Telemetry',
        textBody: 'window=272000',
        payload: {
          inputTokens: 12000,
          outputTokens: 800,
          cachedInputTokens: 9000,
          reasoningOutputTokens: 300,
          totalTokens: 12800,
          modelContextWindow: 272000,
        },
        outputOmitted: false,
        omittedBytes: 0,
        createdAt: 1000,
        updatedAt: 2500,
      },
    ];

    const data = aggregateCodexDesktopData({
      sessionHarnessId: 'codex',
      nativeThreadId: parentThread,
      items,
      codexHome,
      cwd,
    });

    expect(data.subagents).toHaveLength(1);
    expect(data.subagents[0]).toMatchObject({
      threadId: childThread,
      role: 'security-auditor',
      model: 'gpt-6.3-astra',
      status: 'completed',
    });
    expect(data.telemetry).toMatchObject({
      totalTokens: 12800,
      modelContextWindow: 272000,
      cachedInputTokens: 9000,
    });
    expect(data.skills.map((s) => s.name)).toEqual(['code-audit', 'release-check']);
    expect(data.worktrees).toHaveLength(1);
    expect(data.worktrees[0]?.id).toBe('wt01');

    const childTranscript = readCodexSubagentTranscript(codexHome, parentThread, childThread);
    expect(childTranscript.available).toBe(true);
    expect(childTranscript.messages).toHaveLength(3);
    expect(childTranscript.messages[2]?.text).toContain('Auth audit passed');

    // Never allow reading parent thread as child transcript
    const parentAttempt = readCodexSubagentTranscript(codexHome, parentThread, parentThread);
    expect(parentAttempt.available).toBe(false);
    expect(parentAttempt.messages).toHaveLength(0);
  });
});

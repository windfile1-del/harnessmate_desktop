import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  listAgySubagentRecords,
  readAgyDiskSwarmSnapshot,
  readAgySubagentDetail,
} from '../src/harnesses/agy/agy-child-work.js';
import { pluginMcpStdioConfig } from '../src/harnesses/plugin-mcp-stdio.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore cleanup failures on Windows
    }
  }
});

describe('MCP compaction/resume resilience & AGY native subagent/swarm discovery', () => {
  it('pluginMcpStdioConfig uses 120s tool timeout and 3-strike 403 tolerance', () => {
    const cfg = pluginMcpStdioConfig({ url: 'http://127.0.0.1:4789/mcp', token: 'tok_test' });
    const bridgeSrc = cfg.args[2] ?? '';
    expect(bridgeSrc).toContain('AbortSignal.timeout(120000)');
    expect(bridgeSrc).toContain('consecutiveForbidden >= 3');
  });

  it('strict-acp-adapter falls back from http MCP to stdio MCP and resets pluginMcpAvailable on fresh session', () => {
    const src = fs.readFileSync(
      path.resolve(import.meta.dirname, '../src/harnesses/acp/strict-acp-adapter.ts'),
      'utf8',
    );
    expect(src).toContain('mcpCandidates');
    expect(src).toContain('this.rpc.request<AcpSessionNewResult>(method, callParams, 60_000)');
    expect(src).toContain('this.pluginMcpAvailable = mcpCandidates.length > 0;');
  });

  it('session-runtime-default clears pluginToolKey on failed MCP lease, retries after cooldown, and refreshes after compaction', () => {
    const src = fs.readFileSync(
      path.resolve(import.meta.dirname, '../src/plugins/session-runtime-default/index.ts'),
      'utf8',
    );
    expect(src).toContain("pluginToolKey: lease ? toolInfo.pluginToolKey : ''");
    expect(src).toContain('mcpRetryDue');
    expect(src).toContain('entry.mcpRefreshPending = true');
    expect(src).toContain('isCompactCommand && Boolean(targetAdapter.pluginMcpTransport)');
  });

  it('reads real AGY Swarm snapshot and child brain conversation transcripts without ever leaking parent transcript', () => {
    const appData = makeTempDir('hm-agy-swarm-');
    const parentId = 'parent-conv-001';
    const workerId = 'worker-conv-002';

    const parentSubDir = path.join(appData, 'brain', parentId, '.system_generated', 'subagents');
    const parentSwarmDir = path.join(appData, 'brain', parentId, '.system_generated', 'swarm');
    const parentLogsDir = path.join(appData, 'brain', parentId, '.system_generated', 'logs');
    const workerLogsDir = path.join(appData, 'brain', workerId, '.system_generated', 'logs');
    fs.mkdirSync(parentSubDir, { recursive: true });
    fs.mkdirSync(parentSwarmDir, { recursive: true });
    fs.mkdirSync(parentLogsDir, { recursive: true });
    fs.mkdirSync(workerLogsDir, { recursive: true });

    // Parent secret transcript (must NEVER be read as child transcript!)
    fs.writeFileSync(
      path.join(parentLogsDir, 'transcript.jsonl'),
      JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', content: 'PARENT_ONLY_SECRET' }) + '\n',
    );

    // Child subagent descriptor
    fs.writeFileSync(
      path.join(parentSubDir, `${workerId}.json`),
      JSON.stringify({
        conversationId: workerId,
        subagentDescriptor: { typeName: 'worker', role: 'Swarm Worker (researcher)' },
        state: 'SUBAGENT_STATE_ALIVE',
        spawnStepIndex: 12,
      }),
    );

    // Real AGY Swarm metadata on disk
    fs.writeFileSync(
      path.join(parentSwarmDir, 'swarm.json'),
      JSON.stringify({ version: 1, backend: 'local', swarm_id: parentId, created_at: '2026-12-26T00:00:00Z' }),
    );
    fs.writeFileSync(
      path.join(parentSwarmDir, 'members.json'),
      JSON.stringify({
        title: '架构并行调研蜂群',
        members: {
          coordinator: { conversation_id: parentId, role: 'coordinator', phase: 'RUNNING', model: 'gemini-4-neon-high' },
          researcher: { conversation_id: workerId, role: 'worker', phase: 'RUNNING', applied_model: 'gemini-helium-xhigh' },
        },
      }),
    );
    fs.writeFileSync(
      path.join(parentSwarmDir, 'plan.json'),
      JSON.stringify({
        goal: { title: '架构并行调研', line: '拆分前端与后端并行审查' },
        tasks: { researcher: '调研插件架构并输出报告' },
        threads: [{ id: 't1', title: '并行审计', goal: '覆盖核心插件', tasks: ['researcher'] }],
      }),
    );
    fs.writeFileSync(
      path.join(parentSwarmDir, 'board.jsonl'),
      JSON.stringify({ seq: 1, agent: 'coordinator', text: '@researcher 请开始审计', time: '2026-12-26 10:00:00', kind: 'brief' }) + '\n',
    );

    // Worker's own brain transcript
    fs.writeFileSync(
      path.join(workerLogsDir, 'transcript.jsonl'),
      [
        JSON.stringify({
          step_index: 0,
          source: 'SYSTEM',
          type: 'SYSTEM_MESSAGE',
          created_at: '2026-12-26T02:00:00Z',
          content: '<SYSTEM_MESSAGE>@researcher 请开始审计</SYSTEM_MESSAGE>',
        }),
        JSON.stringify({
          step_index: 1,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          created_at: '2026-12-26T02:00:05Z',
          model: 'gemini-helium-xhigh',
          thinking: 'Let me inspect the plugin manifest first.',
          content: '已完成插件清单核对，未发现权限冲突。',
          tool_calls: [{ name: 'read_file', args: { Path: 'harnessmate-plugin.json' } }],
        }),
      ].join('\n') + '\n',
    );

    const swarm = readAgyDiskSwarmSnapshot(appData, parentId);
    expect(swarm).not.toBeNull();
    expect(swarm!.title).toBe('架构并行调研蜂群');
    expect(swarm!.members).toHaveLength(2);
    expect(swarm!.board).toHaveLength(1);
    expect(swarm!.threads[0]?.tasks).toEqual(['researcher']);

    const records = listAgySubagentRecords(appData, parentId);
    expect(records).toHaveLength(1);
    expect(records[0]?.swarmRosterName).toBe('researcher');
    expect(records[0]?.isSwarmMember).toBe(true);
    expect(records[0]?.model).toBe('gemini-helium-xhigh');

    const detail = readAgySubagentDetail(appData, parentId, workerId);
    expect(detail).not.toBeNull();
    expect(detail!.transcriptSource).toBe('child_brain_transcript');
    expect(detail!.messages).toHaveLength(2);
    expect(detail!.messages?.[1]?.role).toBe('assistant');
    expect(detail!.messages?.[1]?.text).toContain('已完成插件清单核对');
    expect(detail!.messages?.[1]?.toolCalls?.[0]?.name).toBe('read_file');
    expect(detail!.rawText).not.toContain('PARENT_ONLY_SECRET');

    // Never allow reading parentId as a child detail
    const parentAsChild = readAgySubagentDetail(appData, parentId, parentId);
    expect(parentAsChild).toBeNull();
  });
});

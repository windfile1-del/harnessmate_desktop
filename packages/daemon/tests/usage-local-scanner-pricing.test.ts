import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  scanLocalModelCalls,
  summarizeAgyLocalTranscripts,
} from '../src/core/local-usage-scanner.js';
import { UsageService } from '../src/core/usage-service.js';
import { HarnessRegistry } from '../src/harnesses/registry.js';
import {
  estimateOfficialCostUsd,
  formatCanonicalModelName,
  normalizeModelForPricing,
} from '../src/core/model-pricing.js';

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

describe('Official model pricing & local usage scanner', () => {
  it('normalizes model names and calculates official API costs accurately', () => {
    expect(normalizeModelForPricing('codex/gpt-6.3-astra')).toBe('gpt-6.3-astra');
    expect(normalizeModelForPricing('gemini-4-neon-high')).toBe('gemini-4-neon');
    expect(formatCanonicalModelName('gemini-4-neon-xhigh')).toBe('Gemini 4 Neon');
    expect(formatCanonicalModelName('gpt/gpt-6.3-astra')).toBe('GPT-6.3 Astra');

    // Gemini 4 Neon: $3/M in, $0.15/M cached, $15/M out
    const neonCost = estimateOfficialCostUsd({
      model: 'gemini-4-neon-high',
      inputTokens: 1_000_000,
      cachedTokens: 10_000_000,
      outputTokens: 100_000,
      inputIncludesCache: false,
    });
    expect(neonCost).toBeCloseTo(3 + 1.5 + 1.5, 4);

    // Gemini Helium: $1.5/M in, $0.075/M cached, $7.5/M out
    const heliumCost = estimateOfficialCostUsd({
      model: 'gemini-helium-xhigh',
      inputTokens: 2_000_000,
      cachedTokens: 20_000_000,
      outputTokens: 200_000,
      inputIncludesCache: false,
    });
    expect(heliumCost).toBeCloseTo(3 + 1.5 + 1.5, 4);

    // GPT-6.3 Astra standard (<272k): $8/M in, $0.40/M cached, $40/M out (priority = 2x)
    const astraStd = estimateOfficialCostUsd({
      model: 'gpt-6.3-astra',
      inputTokens: 50_000,
      cachedTokens: 100_000,
      outputTokens: 10_000,
      inputIncludesCache: false,
    });
    expect(astraStd).toBeCloseTo(0.4 + 0.04 + 0.4, 4);

    const astraFast = estimateOfficialCostUsd({
      model: 'gpt-6.3-astra',
      inputTokens: 50_000,
      cachedTokens: 100_000,
      outputTokens: 10_000,
      inputIncludesCache: false,
      serviceTier: 'priority',
    });
    expect(astraFast).toBeCloseTo(1.68, 4);

    // GPT-6.3 Astra long-context (>272k): $16/M in, $0.80/M cached, $60/M out
    const astraLong = estimateOfficialCostUsd({
      model: 'gpt-6.3-astra',
      inputTokens: 100_000,
      cachedTokens: 200_000,
      outputTokens: 10_000,
      inputIncludesCache: false,
    });
    expect(astraLong).toBeCloseTo(1.6 + 0.16 + 0.6, 4);
  });

  it('scans AGY transcript.jsonl, Codex rollout jsonl, and Claude jsonl with deduplication and official pricing', () => {
    const root = makeTempDir('hm-local-usage-scan-');
    const agyRoot = path.join(root, 'agy');
    const agyLogDir = path.join(agyRoot, 'brain', 'conv-1', '.system_generated', 'logs');
    fs.mkdirSync(agyLogDir, { recursive: true });
    const now = Date.now();
    const t0 = new Date(now - 20_000).toISOString();
    const t1 = new Date(now - 10_000).toISOString();
    fs.writeFileSync(
      path.join(agyLogDir, 'transcript.jsonl'),
      [
        JSON.stringify({ step_index: 1, type: 'USER_INPUT', content: 'Inspect pricing', created_at: t0 }),
        JSON.stringify({
          step_index: 2,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          model: 'gemini-4-neon-high',
          input_tokens: 10_000,
          cache_read_tokens: 90_000,
          output_tokens: 500,
          created_at: t1,
        }),
      ].join('\n'),
    );

    const codexHome = path.join(root, 'codex');
    const codexDir = path.join(codexHome, 'sessions', '2026', '12', '26');
    fs.mkdirSync(codexDir, { recursive: true });
    const tokenCountEv = {
      timestamp: t1,
      type: 'event_msg',
      payload: {
        type: 'token_count',
        info: {
          last_token_usage: { input_tokens: 100_000, cached_input_tokens: 95_000, output_tokens: 400 },
          total_token_usage: { input_tokens: 100_000, cached_input_tokens: 95_000, output_tokens: 400 },
        },
      },
    };
    fs.writeFileSync(
      path.join(codexDir, 'rollout-1.jsonl'),
      [
        JSON.stringify({ timestamp: t0, type: 'session_meta', payload: { id: 'thr_1', cwd: 'D:/DemoProj' } }),
        JSON.stringify({ timestamp: t0, type: 'turn_context', payload: { model: 'gpt-6.3-astra' } }),
        JSON.stringify(tokenCountEv),
        // Duplicate token_count with same total_token_usage must be deduplicated
        JSON.stringify(tokenCountEv),
      ].join('\n'),
    );

    const agySummary = summarizeAgyLocalTranscripts(agyRoot, 'agy-test');
    expect(agySummary.callCount).toBe(1);
    expect(agySummary.lifetimeTokens).toBe(100_500);
    expect(agySummary.localInputTokens).toBe(10_000);
    expect(agySummary.localCachedTokens).toBe(90_000);
    expect(agySummary.localOutputTokens).toBe(500);
    expect(agySummary.localCostUsd).toBeGreaterThan(0);

    const calls = scanLocalModelCalls(
      {
        agyRoots: [{ instanceId: 'agy-test', appDataPath: agyRoot }],
        codexHomes: [{ instanceId: 'codex-test', codexHome }],
        claudeHomes: [],
      },
      { sinceMs: now - 60_000 },
    );

    const agyCall = calls.find((c) => c.instanceId === 'agy-test');
    expect(agyCall).toBeTruthy();
    expect(agyCall?.canonicalModel).toBe('Gemini 4 Neon');
    expect(agyCall?.inputTokens).toBe(10_000);
    expect(agyCall?.cachedTokens).toBe(90_000);
    expect(agyCall?.outputTokens).toBe(500);
    expect(agyCall?.costUsd).toBeGreaterThan(0);

    const codexCalls = calls.filter((c) => c.instanceId === 'codex-test');
    expect(codexCalls).toHaveLength(1);
    expect(codexCalls[0]?.canonicalModel).toBe('GPT-6.3 Astra');
    expect(codexCalls[0]?.inputTokens).toBe(5_000);
    expect(codexCalls[0]?.cachedTokens).toBe(95_000);
    expect(codexCalls[0]?.outputTokens).toBe(400);
    expect(codexCalls[0]?.project).toBe('DemoProj');
    expect(codexCalls[0]?.costUsd).toBeGreaterThan(0);
  });

  it('removes duplicate workspace.pages slot from core.account-usage manifest', () => {
    const manifestPath = path.resolve(
      import.meta.dirname,
      '../../../plugins/bundled/core.account-usage/harnessmate-plugin.json',
    );
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as {
      contributes?: { slots?: unknown[]; uiSlots?: unknown[] };
    };
    expect(manifest.contributes?.slots ?? []).toEqual([]);
    expect(manifest.contributes?.uiSlots ?? []).toEqual([]);
  });

  it('UsageService.readModelCalls preserves `this` when calling adapter.getLaunchContextSync()', async () => {
    const root = makeTempDir('hm-this-bind-');
    const logDir = path.join(root, 'brain', 'conv-bind', '.system_generated', 'logs');
    fs.mkdirSync(logDir, { recursive: true });
    fs.writeFileSync(
      path.join(logDir, 'transcript.jsonl'),
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        model: 'gemini-4-neon (high)',
        input_tokens: 5_000,
        cache_read_tokens: 45_000,
        output_tokens: 300,
        created_at: new Date().toISOString(),
      }),
    );

    class FakeAgyAdapter {
      readonly id = 'agy-bound';
      readonly kind = 'agy' as const;
      readonly driverId = 'agy' as const;
      readonly displayName = 'AGY Bound';
      readonly description = '';
      readonly protocolLabel = '';
      readonly capabilities = {
        streaming: true,
        interactiveApproval: true,
        reasoningEfforts: [],
        permissionModes: ['auto' as const],
        sessionResume: true,
        sessionFork: false,
        imageInput: false,
        subagents: false,
      };
      readonly presentation = { shortLabel: 'AGY', accentColor: '#000', softBg: '#fff', tagline: '' };
      private readonly launchContext = { appDataPath: root };
      getLaunchContextSync() {
        return this.launchContext;
      }
      probe = async () => ({} as never);
      createSession = async () => ({} as never);
    }

    const registry = new HarnessRegistry();
    registry.register(new FakeAgyAdapter() as never);
    const usage = new UsageService(null, registry);
    const res = await usage.readModelCalls({ sinceMs: Date.now() - 60_000, limit: 500 });
    const found = res.calls.find((c) => c.instanceId === 'agy-bound');
    expect(found).toBeTruthy();
    expect(found?.canonicalModel).toBe('Gemini 4 Neon');
    expect(found?.inputTokens).toBe(5_000);
    expect(found?.cachedTokens).toBe(45_000);
    expect(found?.outputTokens).toBe(300);
    expect(found?.costUsd).toBeGreaterThan(0);
    expect(found?.costUsd).toBeLessThan(1);
    usage.dispose();
  });

  it('computes accurate Codex call duration from request-to-answer window and deduplicates token_usage_record with delayed token_count', () => {
    const root = makeTempDir('hm-codex-timing-');
    const codexHome = path.join(root, 'codex');
    const codexDir = path.join(codexHome, 'sessions', '2026', '12', '26');
    fs.mkdirSync(codexDir, { recursive: true });
    const base = Date.now() - 30_000;
    const iso = (offsetMs: number) => new Date(base + offsetMs).toISOString();

    // Simulate real Codex rollout:
    // t+0: task_started, t+4000: assistant message, t+6000: tool call, t+6300: token_usage_record,
    // t+9000: custom_tool_call_output, t+9025: delayed token_count (25ms after tool output!)
    const lines = [
      JSON.stringify({ timestamp: iso(0), type: 'session_meta', payload: { id: 'thr_timing', cwd: 'D:/Proj' } }),
      JSON.stringify({ timestamp: iso(0), type: 'turn_context', payload: { model: 'gpt-6.3-astra', turn_id: 'turn_1' } }),
      JSON.stringify({ timestamp: iso(0), type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn_1' } }),
      JSON.stringify({ timestamp: iso(4000), type: 'response_item', payload: { type: 'message', role: 'assistant' } }),
      JSON.stringify({ timestamp: iso(6000), type: 'response_item', payload: { type: 'custom_tool_call', name: 'exec' } }),
      JSON.stringify({
        timestamp: iso(6300),
        type: 'token_usage_record',
        payload: {
          response_id: 'resp_001',
          turn_id: 'turn_1',
          model: 'gpt-6.3-astra',
          usage: { input_tokens: 50_000, cached_input_tokens: 45_000, output_tokens: 420 },
        },
      }),
      JSON.stringify({ timestamp: iso(9000), type: 'response_item', payload: { type: 'custom_tool_call_output' } }),
      JSON.stringify({
        timestamp: iso(9025),
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: {
            last_token_usage: { input_tokens: 50_000, cached_input_tokens: 45_000, output_tokens: 420 },
            total_token_usage: { input_tokens: 50_000, cached_input_tokens: 45_000, output_tokens: 420 },
          },
        },
      }),
      // Second call after tool output (t+9000 -> t+15000 = 6000ms), legacy token_count only
      JSON.stringify({ timestamp: iso(13000), type: 'response_item', payload: { type: 'message', role: 'assistant' } }),
      JSON.stringify({ timestamp: iso(15000), type: 'response_item', payload: { type: 'custom_tool_call', name: 'exec' } }),
      JSON.stringify({ timestamp: iso(18000), type: 'response_item', payload: { type: 'custom_tool_call_output' } }),
      JSON.stringify({
        timestamp: iso(18030),
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: {
            last_token_usage: { input_tokens: 55_000, cached_input_tokens: 50_000, output_tokens: 300 },
            total_token_usage: { input_tokens: 105_000, cached_input_tokens: 95_000, output_tokens: 720 },
          },
        },
      }),
    ];
    fs.writeFileSync(path.join(codexDir, 'rollout-main.jsonl'), lines.join('\n'));

    // Sub-rollout sharing the same session_meta.id must not collide
    fs.writeFileSync(
      path.join(codexDir, 'rollout-sub.jsonl'),
      [
        JSON.stringify({ timestamp: iso(0), type: 'session_meta', payload: { id: 'thr_timing', cwd: 'D:/Proj' } }),
        JSON.stringify({ timestamp: iso(1000), type: 'turn_context', payload: { model: 'gpt-6.3-astra' } }),
        JSON.stringify({
          timestamp: iso(5000),
          type: 'event_msg',
          payload: {
            type: 'token_count',
            info: {
              last_token_usage: { input_tokens: 10_000, cached_input_tokens: 8_000, output_tokens: 100 },
              total_token_usage: { input_tokens: 10_000, cached_input_tokens: 8_000, output_tokens: 100 },
            },
          },
        }),
      ].join('\n'),
    );

    const calls = scanLocalModelCalls(
      { agyRoots: [], codexHomes: [{ instanceId: 'codex-timing', codexHome }], claudeHomes: [] },
      { sinceMs: base - 10_000 },
    ).filter((c) => c.instanceId === 'codex-timing');

    expect(calls).toHaveLength(3);
    const first = calls.find((c) => c.outputTokens === 420);
    const second = calls.find((c) => c.outputTokens === 300);
    // Call 1: t+0 -> t+6300 = 6300ms (~67 tok/s, NOT 25ms!)
    expect(first?.durationMs).toBe(6300);
    // Call 2: t+9000 -> t+15000 = 6000ms (ended at answeredAt before tool output, NOT 30ms!)
    expect(second?.durationMs).toBe(6000);
  });
});

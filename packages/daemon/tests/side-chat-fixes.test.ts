import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type {
  CanonicalEvent,
  HarnessCapabilities,
  HarnessCapabilitiesV2,
  HarnessInfo,
  Session,
  SessionTaskState,
} from '@harnessmate/protocol';
import {
  SessionExplorerService,
  type SessionExplorerDataPort,
} from '../src/core/session-explorer-service.js';
import {
  extractFilePathsFromTool,
  isLikelyFilePath,
  TaskLedgerService,
} from '../src/core/task-ledger-service.js';
import { mintAgyDispatchProvenance } from '../src/harnesses/agy/native/wiring/provenance.js';
import { HarnessRegistry } from '../src/harnesses/registry.js';
import type {
  AdapterSessionConfig,
  AdapterSessionHandle,
  HarnessAdapter,
  NativeSideChatInput,
  NativeSideChatResult,
  NormalizedAdapterEvent,
  TurnInput,
} from '../src/harnesses/types.js';
import { resolveSideChatExecutionConfig } from '../src/plugins/session-collaboration-default/index.js';
import { createTestDaemon, type DaemonWithTestStore } from './support/test-daemon.js';

const tempDirs: string[] = [];
const activeDaemons: DaemonWithTestStore[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

class RecordingSideChatAdapter implements HarnessAdapter {
  readonly id: string;
  readonly kind: string;
  readonly displayName: string;
  readonly description = 'Recording side chat adapter';
  readonly protocolLabel = 'test-side-chat';
  readonly capabilities: HarnessCapabilities;
  readonly capabilitiesV2: HarnessCapabilitiesV2;
  readonly supportsNativeSideChat: boolean;

  readonly createSessionCalls: AdapterSessionConfig[] = [];
  readonly sendTurnCalls: TurnInput[] = [];
  readonly nativeSideChatCalls: NativeSideChatInput[] = [];
  nativeSideChatBehavior: 'reply' | 'throw' | 'empty' = 'reply';

  constructor(opts: {
    id: string;
    kind: string;
    reasoningEfforts?: HarnessCapabilities['reasoningEfforts'];
    supportsNativeSideChat?: boolean;
  }) {
    this.id = opts.id;
    this.kind = opts.kind;
    this.displayName = `Mock ${opts.id}`;
    this.supportsNativeSideChat = Boolean(opts.supportsNativeSideChat);
    this.capabilities = {
      streaming: true,
      interactiveApproval: true,
      reasoningEfforts: opts.reasoningEfforts ?? ['low', 'medium', 'high'],
      permissionModes: ['plan', 'manual', 'accept_edits', 'auto'],
      sessionResume: true,
      sessionFork: false,
      imageInput: false,
      subagents: false,
    };
    this.capabilitiesV2 = {
      ...this.capabilities,
      transport: 'custom',
      historyInjectionMode: 'inline',
      supportsNativeRollback: false,
      supportsNativeFork: false,
      supportsNativeSideChat: this.supportsNativeSideChat,
      supportsActiveSteering: false,
      supportsUsageLimits: false,
      supportsDynamicOptions: false,
      nativeCommands: [],
      optionDescriptors: [],
    };
  }

  async probe(): Promise<HarnessInfo> {
    return {
      id: this.id,
      kind: this.kind,
      driverId: this.kind,
      instanceId: this.id,
      displayName: this.displayName,
      description: this.description,
      protocolLabel: this.protocolLabel,
      binaryPath: null,
      version: '1.0.0-test',
      health: 'ready',
      capabilities: this.capabilities,
      capabilitiesV2: this.capabilitiesV2,
      models: [{ id: `${this.kind}-default`, displayName: `${this.kind} Default`, isDefault: true }],
      defaultModelId: `${this.kind}-default`,
    };
  }

  async createSession(config: AdapterSessionConfig): Promise<AdapterSessionHandle> {
    this.createSessionCalls.push({ ...config });
    const nativeId = config.nativeSessionId ?? `nat_${this.id}_${crypto.randomBytes(3).toString('hex')}`;
    const listeners = new Set<(ev: NormalizedAdapterEvent) => void>();
    const emit = (ev: NormalizedAdapterEvent) => {
      for (const l of [...listeners]) l(ev);
    };

    const handle: AdapterSessionHandle = {
      nativeSessionId: nativeId,
      sendTurn: async (input: TurnInput) => {
        this.sendTurnCalls.push({ ...input });
        emit({ type: 'turn.started', turnId: input.turnId });
        if (input.contextSync) input.contextSync.onDispatch?.('prompt_envelope', input.contextSync.deltaMarkdown);
        if (input.text === 'interrupted-task-491') {
          emit({type:'message.assistant.delta',turnId:input.turnId,text:'partial-492'});
          emit({type:'turn.cancelled',turnId:input.turnId});
          return;
        }
        emit({
          type: 'message.assistant.completed',
          turnId: input.turnId,
          text: `[context-reply:${this.id}:${input.model ?? 'default'}:${input.reasoningEffort ?? 'none'}]`,
        });
        emit({ type: 'turn.completed', turnId: input.turnId });
      },
      interrupt: async () => {},
      resolveApproval: async () => {},
      dispose: async () => {
        listeners.clear();
      },
      onEvent: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    };

    if (this.supportsNativeSideChat) {
      handle.askNativeSideChat = async (input: NativeSideChatInput): Promise<NativeSideChatResult> => {
        this.nativeSideChatCalls.push({ ...input });
        if (this.nativeSideChatBehavior === 'throw') {
          throw new Error('native side chat channel unavailable');
        }
        if (this.nativeSideChatBehavior === 'empty') {
          return { text: '' };
        }
        return {
          text: `[native-reply:${this.id}] ${input.text}`,
          model: input.model ?? null,
        };
      };
    }

    return handle;
  }
}

async function startTestDaemon(adapters: HarnessAdapter[]): Promise<DaemonWithTestStore> {
  const dataDir = makeTempDir('hm-sidechat-data-');
  const daemon = createTestDaemon({ dataDir, port: 0, customAdapters: adapters, webDistDir: null });
  await daemon.pluginManager.reloadAll();
  await daemon.app.ready();
  activeDaemons.push(daemon);
  return daemon;
}

afterEach(async () => {
  while (activeDaemons.length > 0) {
    const d = activeDaemons.pop()!;
    await d.stop().catch(() => {});
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Side Chat · Cross-Engine Model/Effort Isolation', () => {
  it('resolves same-engine inheritance cleanly while preventing cross-engine model and effort bleed', () => {
    const session: Pick<Session, 'harnessId' | 'harnessKind' | 'model' | 'reasoningEffort'> = {
      harnessId: 'agy',
      harnessKind: 'agy',
      model: 'gemini-4-neon',
      reasoningEffort: 'xhigh',
    };
    const agyAdapter = new RecordingSideChatAdapter({
      id: 'agy',
      kind: 'agy',
      reasoningEfforts: ['low', 'medium', 'high', 'xhigh'],
    });
    const claudeAdapter = new RecordingSideChatAdapter({
      id: 'claude',
      kind: 'claude',
      reasoningEfforts: ['low', 'medium', 'high'],
    });

    // 1. Same engine, unspecified model/effort -> inherits both
    expect(
      resolveSideChatExecutionConfig({ session, adapter: agyAdapter }),
    ).toEqual({
      isSameEngine: true,
      model: 'gemini-4-neon',
      reasoningEffort: 'xhigh',
    });

    // 2. Different engine, unspecified model/effort -> resets BOTH to null (no bleed!)
    expect(
      resolveSideChatExecutionConfig({ session, adapter: claudeAdapter }),
    ).toEqual({
      isSameEngine: false,
      model: null,
      reasoningEffort: null,
    });

    // 3. Different engine, explicit model, incompatible effort -> keeps model, drops incompatible effort
    expect(
      resolveSideChatExecutionConfig({
        session,
        adapter: claudeAdapter,
        requestedModel: 'claude-sonnet-4-5',
        requestedEffort: 'xhigh',
      }),
    ).toEqual({
      isSameEngine: false,
      model: 'claude-sonnet-4-5',
      reasoningEffort: null,
    });

    // 4. Same engine, explicit different model, unspecified effort -> resets effort to null
    expect(
      resolveSideChatExecutionConfig({
        session,
        adapter: agyAdapter,
        requestedModel: 'claude-opus-5-5',
      }),
    ).toEqual({
      isSameEngine: true,
      model: 'claude-opus-5-5',
      reasoningEffort: null,
    });
  });

  it('resumes after an interrupted cross-engine turn with late child results and restores the original preferences',async()=>{
    const a=new RecordingSideChatAdapter({id:'resume-a',kind:'codex'});
    const b=new RecordingSideChatAdapter({id:'resume-b',kind:'claude'});
    const daemon=await startTestDaemon([a,b]);
    const sm=daemon.sessionManager;
    const ws=await sm.addWorkspace(makeTempDir('hm-resume-'),'Resume');
    const session=await sm.createSession({workspaceId:ws.id,harnessId:a.id,model:'codex-default',
      reasoningEffort:'high',permissionMode:'manual'});
    await sm.sendTurn(session.id,'first-490');
    const native=daemon.store.getSession(session.id)?.nativeSessionId;
    expect(native).toBeTruthy();
    await sm.switchHarness(session.id,{targetHarnessId:b.id});
    await sm.sendTurn(session.id,'interrupted-task-491');
    await sm.emitCanonicalAsync(session.id,'subagent.cohort_completed',{
      cohortId:'late',summaryMarkdown:'late-child-result-493',
    },null);
    const back=await sm.switchHarness(session.id,{targetHarnessId:a.id});
    expect(back.session).toMatchObject({nativeSessionId:native,model:'codex-default',reasoningEffort:'high'});
    expect(back.contextPreview.coverage).toMatchObject({native:'resume',interruptedTurns:1,cohortResults:1});
    await sm.sendTurn(session.id,'continue');
    const delta=a.sendTurnCalls.at(-1)?.contextSync?.deltaMarkdown;
    for(const fragment of ['interrupted-task-491','cancelled','partial-492','late-child-result-493']) {
      expect(delta).toContain(fragment);
    }
    const next=await sm.getContextPreview(session.id,a.id);
    expect(next.coverage).toMatchObject({interruptedTurns:0,cohortResults:0});
  },90_000);

  it('never leaks main session model or reasoningEffort when sending cross-engine side chat through daemon', async () => {
    const mainAdapter = new RecordingSideChatAdapter({
      id: 'mock-agy',
      kind: 'agy',
      reasoningEfforts: ['low', 'medium', 'high', 'xhigh'],
    });
    const otherAdapter = new RecordingSideChatAdapter({
      id: 'mock-claude',
      kind: 'claude',
      reasoningEfforts: ['low', 'medium', 'high'],
    });
    const daemon = await startTestDaemon([mainAdapter, otherAdapter]);
    const ws = await daemon.sessionManager.addWorkspace(makeTempDir('hm-ws-bleed-'), 'BleedCheck');
    const session = await daemon.sessionManager.createSession({
      workspaceId: ws.id,
      harnessId: 'mock-agy',
      model: 'gemini-4-neon',
      reasoningEffort: 'xhigh',
      permissionMode: 'manual',
    });

    // Cross-engine side chat without explicit model -> must pass null model & null reasoningEffort
    const res = await daemon.sessionManager.sendSideChat(session.id, {
      text: 'Compare architecture tradeoffs',
      harnessId: 'mock-claude',
    });

    expect(otherAdapter.createSessionCalls.length).toBe(1);
    expect(otherAdapter.createSessionCalls[0]!.model).toBeNull();
    expect(otherAdapter.createSessionCalls[0]!.reasoningEffort).toBeNull();
    expect(otherAdapter.createSessionCalls[0]!.strictReadOnly).toBe(true);
    expect(otherAdapter.sendTurnCalls[0]!.model).toBeNull();
    expect(otherAdapter.sendTurnCalls[0]!.reasoningEffort).toBeNull();
    expect(res.reply.harnessId).toBe('mock-claude');
    expect(res.reply.model).toBeNull();
    expect(res.reply.mode).toBe('context_injection');

    // Same-engine side chat without explicit model -> inherits gemini-4-neon + xhigh
    const sameRes = await daemon.sessionManager.sendSideChat(session.id, {
      text: 'Follow-up on same engine',
    });
    expect(mainAdapter.createSessionCalls.length).toBe(1);
    expect(mainAdapter.createSessionCalls[0]!.model).toBe('gemini-4-neon');
    expect(mainAdapter.createSessionCalls[0]!.reasoningEffort).toBe('xhigh');
    expect(sameRes.reply.model).toBe('gemini-4-neon');
    expect(sameRes.reply.reasoningEffort).toBe('xhigh');
  });
});

describe('Side Chat · Paginated Tail Context Extraction (>200 events)', () => {
  it('scans past seq 200 to inject the latest turns, early milestone summary, clean touchedFiles, and exact turn-range header', async () => {
    const events: CanonicalEvent[] = [];
    let seq = 0;
    const totalTurns = 15;
    for (let t = 1; t <= totalTurns; t++) {
      const turnId = `turn_${t}`;
      events.push({
        sessionId: 'sess_long',
        seq: ++seq,
        type: 'message.user',
        turnId,
        createdAt: 1_000 + seq,
        payload: { text: `User question for turn ${t}` },
      });
      // Inject noisy delta/tool events so total events far exceed 200 (15 * 24 = 360 events)
      for (let k = 0; k < 22; k++) {
        events.push({
          sessionId: 'sess_long',
          seq: ++seq,
          type: k % 2 === 0 ? 'tool.call.delta' : 'thinking.delta',
          turnId,
          createdAt: 1_000 + seq,
          payload: { text: `noise_${t}_${k}` },
        });
      }
      events.push({
        sessionId: 'sess_long',
        seq: ++seq,
        type: 'message.assistant.completed',
        turnId,
        createdAt: 1_000 + seq,
        payload: { text: `Assistant answer for turn ${t}` },
      });
    }
    expect(events.length).toBeGreaterThan(300);

    const mockSession: Session = {
      id: 'sess_long',
      workspaceId: 'ws_1',
      harnessId: 'agy',
      harnessKind: 'agy',
      nativeSessionId: 'nat_long',
      participatingHarnesses: ['agy'],
      contextSyncMode: 'auto',
      cwd: 'D:\\HarnessMate',
      title: 'Long Multi-Turn Investigation',
      status: 'idle',
      model: 'gemini-4-neon',
      reasoningEffort: 'high',
      permissionMode: 'manual',
      lastSeq: seq,
      usage: null,
      pendingApprovalCount: 0,
      createdAt: 1_000,
      updatedAt: 2_000,
    };

    const mockLedger: SessionTaskState = {
      sessionId: 'sess_long',
      objective: 'Verify remote file access and fix Side Chat',
      steps: [
        { id: 's1', title: 'Audit pagination bug', status: 'done', updatedAt: 1_500 },
        { id: 's2', title: 'Implement tail context injection', status: 'in_progress', updatedAt: 1_900 },
      ],
      decisions: ['Use bounded paged scan to lastSeq'],
      touchedFiles: [
        '_.ProcessN',
        'hits.Count',
        '44.1kHz',
        'packages/daemon/src/core/session-explorer-service.ts',
      ],
      verifications: [],
      blockers: [],
      pinnedFacts: ['Never pollute main session timeline'],
      rollingSummary: 'Earlier turns bootstrapped the workspace and investigated history bugs.',
      summarizedUpToSeq: 200,
      version: 4,
      updatedAt: 2_000,
    };

    // Deliberately cap page returns at 120 items per call to verify multi-page cursor progression!
    let getEventsAfterCalls = 0;
    const dataPort: SessionExplorerDataPort = {
      getSession: async () => mockSession,
      listWorkspaces: async () => [],
      getWorkspace: async () => null,
      getWorkspaceByPath: async () => null,
      createWorkspace: async (ws) => ws,
      createSession: async (s) => s,
      updateSessionForkMeta: async () => {},
      getEventsAfter: async (_sid, afterSeq, limit = 1000) => {
        getEventsAfterCalls += 1;
        const cap = Math.min(limit, 120);
        return events.filter((e) => e.seq > afterSeq).slice(0, cap);
      },
      appendEvent: async () => {
        throw new Error('must not append to main timeline');
      },
      listTurnItems: async () => [],
      upsertTurnItem: async () => {},
      getTaskState: async () => mockLedger,
      upsertTaskState: async () => {},
    };

    let capturedPrompt = '';
    const explorer = new SessionExplorerService(dataPort, new HarnessRegistry());
    explorer.attachHooks({
      emitCanonical: async () => {
        throw new Error('must not emit canonical event');
      },
      createSession: async () => mockSession,
      addWorkspace: async () => ({ id: 'ws_1', rootPath: mockSession.cwd, name: 'ws' }),
      askSideChatModel: async (_s, prompt) => {
        capturedPrompt = prompt;
        return { text: 'Captured OK', mode: 'context_injection', model: 'gemini-4-neon', reasoningEffort: 'high' };
      },
    });

    const result = await explorer.sendSideChat('sess_long', {
      text: 'Summarize the latest state',
    });

    expect(getEventsAfterCalls).toBeGreaterThanOrEqual(3);
    // Must include the LATEST turns (turns 8..15, well beyond seq 200!)
    expect(capturedPrompt).toContain('User question for turn 15');
    expect(capturedPrompt).toContain('Assistant answer for turn 15');
    expect(capturedPrompt).toContain('User question for turn 8');
    // Must include early turns & ledger milestones
    expect(capturedPrompt).toContain('[主会话早期要点与里程碑]');
    expect(capturedPrompt).toContain('User question for turn 1');
    expect(capturedPrompt).toContain('Audit pagination bug');
    expect(capturedPrompt).toContain('Use bounded paged scan to lastSeq');
    // Must include explicit accurate turn-range metadata header
    expect(capturedPrompt).toContain('共 15 轮；已注入早期要点 + 最近 8 轮 [第 8–15 轮]');
    // Must filter legacy junk out of ledger.touchedFiles before prompt injection
    expect(capturedPrompt).toContain('packages/daemon/src/core/session-explorer-service.ts');
    expect(capturedPrompt).not.toContain('_.ProcessN');
    expect(capturedPrompt).not.toContain('hits.Count');
    expect(capturedPrompt).not.toContain('44.1kHz');
    // Reply carries structured contextMeta
    expect(result.reply.contextMeta).toMatchObject({
      totalTurns: 15,
      injectedRecentStart: 8,
      injectedRecentEnd: 15,
      includedEarlySummary: true,
      sourceLastSeq: seq,
    });
  });
});

describe('Side Chat · Native Side Chat Capability & Honest Fallback', () => {
  it('routes through askNativeSideChat when same engine+model supports it, and falls back honestly on mismatch or error', async () => {
    const nativeAdapter = new RecordingSideChatAdapter({
      id: 'mock-native-btw',
      kind: 'agy',
      reasoningEfforts: ['medium', 'high'],
      supportsNativeSideChat: true,
    });
    const fallbackAdapter = new RecordingSideChatAdapter({
      id: 'mock-readonly',
      kind: 'codex',
      reasoningEfforts: ['medium', 'high'],
      supportsNativeSideChat: false,
    });
    const daemon = await startTestDaemon([nativeAdapter, fallbackAdapter]);
    const ws = await daemon.sessionManager.addWorkspace(makeTempDir('hm-ws-native-'), 'NativeBtw');
    const session = await daemon.sessionManager.createSession({
      workspaceId: ws.id,
      harnessId: 'mock-native-btw',
      model: 'agy-default',
      reasoningEffort: 'high',
      permissionMode: 'manual',
    });

    // Run 1 main turn so a live warm handle exists for (session.id, mock-native-btw)
    await daemon.sessionManager.sendTurn(
      session.id,
      'Main timeline turn 1',
      undefined,
      {
        dispatchProvenance: mintAgyDispatchProvenance(
          'human_direct',
          'desktop',
          'side-chat-test',
        ),
      },
    );
    const seqBeforeSide = (await daemon.sessionManager.getSessionAsync(session.id))!.lastSeq;
    const createCountBefore = nativeAdapter.createSessionCalls.length;

    // 1. Same engine + same model + native capability -> uses native side chat with zero new auxiliary session!
    const nativeRes = await daemon.sessionManager.sendSideChat(session.id, {
      text: 'Quick native aside question',
    });
    expect(nativeAdapter.nativeSideChatCalls.length).toBe(1);
    expect(nativeAdapter.nativeSideChatCalls[0]!.text).toBe('Quick native aside question');
    expect(nativeAdapter.createSessionCalls.length).toBe(createCountBefore);
    expect(nativeRes.reply.mode).toBe('native');
    expect(nativeRes.reply.text).toBe('[native-reply:mock-native-btw] Quick native aside question');
    expect((await daemon.sessionManager.getSessionAsync(session.id))!.lastSeq).toBe(seqBeforeSide);

    // 2. Switching model on same engine -> bypasses native channel and uses read-only context injection
    const modelOverrideRes = await daemon.sessionManager.sendSideChat(session.id, {
      text: 'Ask another model',
      model: 'agy-other-model',
    });
    expect(nativeAdapter.nativeSideChatCalls.length).toBe(1);
    expect(nativeAdapter.createSessionCalls.length).toBe(createCountBefore + 1);
    expect(modelOverrideRes.reply.mode).toBe('context_injection');
    expect(modelOverrideRes.reply.model).toBe('agy-other-model');

    // 3. When native side chat throws -> honestly falls back to read-only context injection
    nativeAdapter.nativeSideChatBehavior = 'throw';
    const fallbackRes = await daemon.sessionManager.sendSideChat(session.id, {
      text: 'Retry when native fails',
    });
    expect(nativeAdapter.nativeSideChatCalls.length).toBe(2);
    expect(fallbackRes.reply.mode).toBe('context_injection');
    expect(fallbackRes.reply.text).toContain('[context-reply:mock-native-btw:agy-default:high]');

    // 4. Adapter without supportsNativeSideChat -> always context_injection
    const nonNativeRes = await daemon.sessionManager.sendSideChat(session.id, {
      text: 'Ask codex instead',
      harnessId: 'mock-readonly',
    });
    expect(nonNativeRes.reply.mode).toBe('context_injection');
    expect(fallbackAdapter.createSessionCalls[0]!.model).toBeNull();
  });
});

describe('Task Ledger · touchedFiles Noise Filtering', () => {
  const cwd = 'D:\\HarnessMate\\harnessmate_desktop';

  it('rejects PowerShell member accesses, units, semver, .NET namespaces, and variable paths', () => {
    const junkInputs = [
      '_.ProcessN',
      '_.PSIsCont',
      'hits.Count',
      '44.1kHz',
      '0.177.1',
      'System.Diagnostics.Stopwatc',
      '$releaseDir/HarnessMate-Desktop-0.6.2-portable.exe',
      '$_.ProcessName',
      'console.log',
      'process.env',
    ];

    for (const junk of junkInputs) {
      expect(isLikelyFilePath(junk, { fromSummary: true }), `expected junk rejected: ${junk}`).toBe(false);
      expect(
        extractFilePathsFromTool('file_edit', 'edit_file', `Updated ${junk} value`, undefined, cwd),
        `expected summary junk rejected: ${junk}`,
      ).toEqual([]);
    }

    // Even structured input rejects PowerShell/unit/semver garbage
    expect(
      extractFilePathsFromTool(
        'file_edit',
        'edit_file',
        '',
        {
          files: [
            '_.ProcessN',
            '_.PSIsCont',
            'hits.Count',
            '44.1kHz',
            '0.177.1',
            'System.Diagnostics.Stopwatc',
          ],
        },
        cwd,
      ),
    ).toEqual([]);

    // Shell tools with "Write" in toolName must never scrape PowerShell expressions from summary
    expect(
      extractFilePathsFromTool(
        'shell',
        'Write-Output',
        'Get-Process | Where-Object { $_.ProcessName -and $_.PSIsContainer } | Measure-Object; $hits.Count; 44.1kHz; 0.177.1; [System.Diagnostics.Stopwatch]::StartNew(); Copy-Item $releaseDir/HarnessMate-Desktop-0.6.2-portable.exe',
        { command: 'Get-Process' },
        cwd,
      ),
    ).toEqual([]);
  });

  it('preserves valid relative and absolute source/media/config file paths', () => {
    const validCases: Array<{ input: string; expected: string }> = [
      { input: 'packages/daemon/src/core/task-ledger-service.ts', expected: 'packages/daemon/src/core/task-ledger-service.ts' },
      { input: 'packages/web/src/plugins/v10-html-native/SessionExtras.tsx', expected: 'packages/web/src/plugins/v10-html-native/SessionExtras.tsx' },
      { input: 'scripts/pack-portable.mjs', expected: 'scripts/pack-portable.mjs' },
      { input: 'README.md', expected: 'README.md' },
      { input: 'package.json', expected: 'package.json' },
      { input: 'packages/web/src/plugins/v10-html-native/desk.css', expected: 'packages/web/src/plugins/v10-html-native/desk.css' },
      { input: 'assets/audio/test_44k.wav', expected: 'assets/audio/test_44k.wav' },
      {
        input: 'D:\\HarnessMate\\harnessmate_desktop\\packages\\protocol\\src\\remote-v1.ts',
        expected: 'packages/protocol/src/remote-v1.ts',
      },
    ];

    for (const c of validCases) {
      expect(
        extractFilePathsFromTool('file_edit', 'edit_file', `Edit ${c.input}`, undefined, cwd),
        `summary should keep ${c.input}`,
      ).toEqual([c.expected]);
      expect(
        extractFilePathsFromTool('file_edit', 'edit_file', '', { file_path: c.input }, cwd),
        `structured input should keep ${c.input}`,
      ).toEqual([c.expected]);
    }
  });

  it('prunes legacy dirty touchedFiles during applyTurnEvents while keeping valid files', () => {
    let persisted: SessionTaskState | null = {
      sessionId: 'sess_clean',
      objective: 'Test ledger cleanup',
      steps: [],
      decisions: [],
      touchedFiles: ['_.ProcessN', 'hits.Count', '44.1kHz', '0.177.1', 'src/valid.ts'],
      verifications: [],
      blockers: [],
      pinnedFacts: [],
      rollingSummary: '',
      summarizedUpToSeq: 0,
      version: 1,
      updatedAt: 1_000,
    };
    const kv = new Map<string, unknown>();
    const ledger = new TaskLedgerService(
      {
        getTaskState: () => persisted,
        upsertTaskState: (state) => {
          persisted = state;
          return state;
        },
        isOpen: () => true,
        getPluginStorageValue: (_s, _i, k) => kv.get(k),
        setPluginStorageValue: (_s, _i, k, v) => {
          kv.set(k, v);
        },
      },
      undefined,
    );
    const session: Session = {
      id: 'sess_clean',
      workspaceId: 'ws_1',
      harnessId: 'agy',
      harnessKind: 'agy',
      nativeSessionId: null,
      participatingHarnesses: ['agy'],
      contextSyncMode: 'auto',
      cwd,
      title: 'Cleanup',
      status: 'idle',
      model: 'gemini-4-neon',
      reasoningEffort: 'high',
      permissionMode: 'manual',
      lastSeq: 1,
      usage: null,
      pendingApprovalCount: 0,
      createdAt: 1_000,
      updatedAt: 1_000,
    };

    const updated = ledger.applyTurnEvents(
      session,
      'turn_1',
      'agy',
      [
        {
          sessionId: 'sess_clean',
          seq: 1,
          type: 'tool.call.started',
          turnId: 'turn_1',
          createdAt: 1_100,
          payload: {
            toolCallId: 'tc_1',
            toolKind: 'file_edit',
            toolName: 'edit_file',
            summary: 'Edit packages/web/src/components/SideChatDrawer.tsx',
            input: { file_path: 'packages/web/src/components/SideChatDrawer.tsx' },
          },
        },
      ],
      [],
      false,
    );

    expect(updated.touchedFiles).toEqual([
      'src/valid.ts',
      'packages/web/src/components/SideChatDrawer.tsx',
    ]);
  });
});

describe('Side Chat · Persistence Across Restart', () => {
  it('persists side chat history via sideChatStore across fresh SessionExplorerService instances and deletes on clear', async () => {
    const persisted = new Map<string, unknown>();
    const sideChatStore = {
      get: (sid: string) => (persisted.get(sid) as import('@harnessmate/protocol').SideChatMessage[]) ?? [],
      set: (sid: string, messages: import('@harnessmate/protocol').SideChatMessage[]) => {
        persisted.set(sid, messages);
      },
      delete: (sid: string) => {
        persisted.delete(sid);
      },
    };
    const mockSession: Session = {
      id: 'sess_persist',
      workspaceId: 'ws_1',
      harnessId: 'codex',
      harnessKind: 'codex',
      nativeSessionId: null,
      participatingHarnesses: ['codex'],
      contextSyncMode: 'auto',
      cwd: 'D:\\HarnessMate',
      title: 'Persistence Test',
      status: 'idle',
      model: 'gpt-6-luna',
      reasoningEffort: 'high',
      permissionMode: 'manual',
      lastSeq: 1,
      usage: null,
      pendingApprovalCount: 0,
      createdAt: 1_000,
      updatedAt: 1_000,
    };
    const dataPort: SessionExplorerDataPort = {
      getSession: async () => mockSession,
      listWorkspaces: async () => [],
      getWorkspace: async () => null,
      getWorkspaceByPath: async () => null,
      createWorkspace: async (ws) => ws,
      createSession: async (s) => s,
      updateSessionForkMeta: async () => {},
      getEventsAfter: async () => [],
      appendEvent: async () => {
        throw new Error('must not append to main timeline');
      },
      listTurnItems: async () => [],
      upsertTurnItem: async () => {},
      getTaskState: async () => null,
      upsertTaskState: async () => {},
    };
    const makeService = () => {
      const svc = new SessionExplorerService(dataPort, new HarnessRegistry());
      svc.attachHooks({
        emitCanonical: async () => {
          throw new Error('no canonical');
        },
        createSession: async () => mockSession,
        addWorkspace: async () => ({ id: 'ws_1', rootPath: mockSession.cwd, name: 'ws' }),
        sideChatStore,
        askSideChatModel: async () => ({ text: 'Persisted reply', mode: 'context_injection', model: 'gpt-6-luna' }),
      });
      return svc;
    };

    const first = makeService();
    await first.sendSideChat('sess_persist', { text: 'Remember this aside' });

    // Fresh service simulates daemon restart (empty in-memory Map)
    const restarted = makeService();
    const restored = restarted.getSideChat('sess_persist');
    expect(restored.length).toBe(2);
    expect(restored[0]?.text).toBe('Remember this aside');
    expect(restored[1]?.text).toBe('Persisted reply');

    restarted.clearSideChat('sess_persist');
    expect(restarted.getSideChat('sess_persist')).toEqual([]);
    expect(persisted.has('sess_persist')).toBe(false);
  });
});

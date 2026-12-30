import type {
  CanonicalEvent,
  CommandEvidenceV1,
  CommandWorkspaceSnapshot,
  InstalledPluginInfo,
  PluginTurnRow,
  Session,
  TaskLedgerCompareInputsResult,
  TaskVerification,
} from '@harnessmate/protocol';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { createDeskApi } from '../src/plugins/v10-html-native/desk-api';
import type { DeskApp } from '../src/plugins/v10-html-native/desk-types';
import { DataPanel, formatDataPanelColumn } from '../src/plugins/v10-html-native/DataPanel';
import { listDataPanels } from '../src/plugins/v10-html-native/data-panels';
import { RoomInspector } from '../src/plugins/v10-html-native/RoomInspector';
import { VerificationRecords } from '../src/plugins/v10-html-native/VerificationRecords';
import {
  createCompareInputsController,
  formatCompactVerification,
  formatCompactVerificationList,
  formatCompareInputsError,
  hasComparableVerifications,
  latestSessionLedgerEventKey,
  normalizeVerificationList,
  normalizeVerificationRecord,
  planTasksLedgerSync,
  resolveRowComparePresentation,
  sanitizeVerificationCommand,
} from '../src/plugins/v10-html-native/verification-records';

const DIGEST_A = 'a'.repeat(64);
const DIGEST_B = 'b'.repeat(64);
const DIGEST_C = 'c'.repeat(64);

function completeSnap(digest = DIGEST_A, fileCount = 18): CommandWorkspaceSnapshot {
  return { status: 'complete', digest, fileCount };
}

function partialSnap(fileCount = 5, reason = 'max_files_exceeded'): CommandWorkspaceSnapshot {
  return { status: 'partial', fileCount, reason };
}

function unavailableSnap(reason = 'cancelled'): CommandWorkspaceSnapshot {
  return { status: 'unavailable', fileCount: 0, reason };
}

function makeEvidence(overrides: Partial<CommandEvidenceV1> = {}): CommandEvidenceV1 {
  return {
    version: 1,
    outcome: 'exited',
    exitCode: 0,
    before: completeSnap(DIGEST_A, 18),
    after: completeSnap(DIGEST_A, 18),
    ...overrides,
  } as CommandEvidenceV1;
}

function makeSession(overrides: Partial<Session> = {}): Session {
  return {
    id: 'sess-vr-1',
    workspaceId: 'ws-vr-1',
    harnessId: 'hm',
    harnessKind: 'hm',
    nativeSessionId: null,
    participatingHarnesses: ['hm'],
    contextSyncMode: 'auto',
    cwd: 'D:/HarnessMate/harnessmate_desktop',
    title: '验证记录测试会话',
    status: 'idle',
    model: 'demo-model',
    reasoningEffort: null,
    permissionMode: 'manual',
    lastSeq: 12,
    usage: null,
    pendingApprovalCount: 0,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_050_000,
    ...overrides,
  };
}

function makeMockApp(overrides: Partial<DeskApp> = {}): DeskApp {
  const session = overrides.session ?? makeSession();
  return {
    api: {
      get: vi.fn(async () => ({}) as never),
      request: vi.fn(async () => ({}) as never),
      invoke: vi.fn(async () => ({}) as never),
    },
    route: { page: 'work', id: session.id },
    dialog: null,
    session,
    workspace: {
      id: 'ws-vr-1',
      name: 'HarnessMate',
      rootPath: 'D:/HarnessMate/harnessmate_desktop',
      isGitRepo: true,
      createdAt: 1_700_000_000_000,
    },
    workspaces: [],
    sessions: [session],
    harnesses: [],
    plugins: [],
    events: [],
    eventsLoading: false,
    eventsMore: false,
    connected: true,
    tone: 'light',
    reducedMotion: false,
    pinned: new Set(),
    draft: '',
    draftAttachments: [],
    verifiedContext: null,
    go: vi.fn(),
    setTone: vi.fn(),
    setReducedMotion: vi.fn(),
    openDialog: vi.fn(),
    closeDialog: vi.fn(),
    chooseWorkspace: vi.fn(),
    openSession: vi.fn(),
    refresh: vi.fn(async () => {}),
    loadMoreEvents: vi.fn(async () => {}),
    notify: vi.fn(),
    confirm: vi.fn(async () => true),
    setDraft: vi.fn(),
    appendDraft: vi.fn(),
    attachFiles: vi.fn(async () => {}),
    attachReference: vi.fn(async () => {}),
    detachFile: vi.fn(),
    sendDraft: vi.fn(async () => {}),
    interrupt: vi.fn(async () => {}),
    togglePin: vi.fn(async () => {}),
    ...overrides,
  };
}

describe('V10 verification records formatting, redaction and anti-spoofing', () => {
  it('sanitizes commands to single-line bounded strings and redacts tokens, env vars, URLs and digests', () => {
    const raw =
      "HM_API_KEY='super-secret-value'\n$env:AUTH_TOKEN=\"ps-secret-123\"; " +
      'curl -H "Authorization: Bearer abcdef1234567890" ' +
      'https://alice:topsecret@example.invalid/api --api-key sk-proj-1234567890abcdef ' +
      `ghp_1234567890abcdef1234567890 ${DIGEST_A} && pnpm test`;

    const clean = sanitizeVerificationCommand(raw, 400);
    expect(clean).not.toContain('\n');
    expect(clean).not.toContain('super-secret-value');
    expect(clean).not.toContain('ps-secret-123');
    expect(clean).not.toContain('abcdef1234567890');
    expect(clean).not.toContain('topsecret');
    expect(clean).not.toContain('sk-proj-1234567890abcdef');
    expect(clean).not.toContain('ghp_1234567890abcdef1234567890');
    expect(clean).not.toContain(DIGEST_A);
    expect(clean).toContain('HM_API_KEY=[REDACTED]');
    expect(clean).toContain('$env:AUTH_TOKEN=[REDACTED]');
    expect(clean).toContain('Bearer [REDACTED]');
    expect(clean).toContain('https://[REDACTED]@example.invalid/api');
    expect(clean).toContain('[digest]');

    const bounded = sanitizeVerificationCommand('pnpm test ' + 'x'.repeat(240), 80);
    expect(bounded.length).toBeLessThanOrEqual(80);
    expect(bounded.endsWith('…')).toBe(true);
    expect(sanitizeVerificationCommand(null)).toBe('（未记录命令）');
    expect(sanitizeVerificationCommand('   \n\t  ')).toBe('（未记录命令）');
  });

  it('never claims tests passed on exit code 0 and never lets spoofed output/status override commandEvidence', () => {
    const exitZero: TaskVerification = {
      command: 'pnpm --filter @harnessmate/web exec vitest run',
      status: 'pass',
      summary: 'ALL 99 TESTS PASSED! 100% GREEN! RAW_SECRET_LEAK',
      harnessId: 'hm',
      timestamp: 1_700_000_100_000,
      commandEvidence: makeEvidence({ outcome: 'exited', exitCode: 0 }),
      freshness: 'unchanged',
    };
    const zeroRec = normalizeVerificationRecord(exitZero)!;
    expect(zeroRec.statusDetail).toBe('命令正常退出，测试断言未核实');
    expect(zeroRec.statusLabel).toBe('正常退出');
    expect(zeroRec.outcomeLabel).toBe('退出码 0');
    expect(zeroRec.freshness).toBe('unchanged');
    expect(zeroRec.freshnessDetail).toContain('不保证当前磁盘仍有效');
    expect(zeroRec.fileCountLabel).toBe('快照文件 18 个');

    const htmlZero = renderToStaticMarkup(<VerificationRecords verifications={[exitZero]} />);
    expect(htmlZero).toContain('命令正常退出，测试断言未核实');
    expect(htmlZero).not.toContain('测试通过');
    expect(htmlZero).not.toContain('ALL 99 TESTS PASSED');
    expect(htmlZero).not.toContain('RAW_SECRET_LEAK');
    expect(htmlZero).not.toContain(DIGEST_A);

    // Spoofed pass status + fake passing summary cannot hide non-zero exit code
    const spoofedFail: TaskVerification = {
      command: 'pnpm test',
      status: 'pass',
      summary: 'Exit 0 · 20 passed, 0 failed',
      timestamp: 1_700_000_200_000,
      commandEvidence: makeEvidence({ outcome: 'exited', exitCode: 2 }),
      freshness: 'unchanged',
    };
    const failRec = normalizeVerificationRecord(spoofedFail)!;
    expect(failRec.statusTone).toBe('bad');
    expect(failRec.statusLabel).toBe('失败');
    expect(failRec.outcomeLabel).toBe('退出码 2');
    expect(failRec.statusDetail).toContain('退出码 2');

    // Non-exit termination outcomes (timeout, cancelled, output_limit, spawn_error, unknown)
    const outcomes: Array<[CommandEvidenceV1['outcome'], string, string]> = [
      ['timeout', '执行超时', '失败'],
      ['cancelled', '已取消', '已取消'],
      ['output_limit', '输出超限', '失败'],
      ['spawn_error', '启动失败', '失败'],
      ['unknown', '结果未知', '未知'],
    ];
    for (const [outcome, expectedOutcomeLabel, expectedStatus] of outcomes) {
      const rec = normalizeVerificationRecord({
        command: 'vitest run',
        status: 'pass',
        summary: 'PASS',
        timestamp: 1_700_000_300_000,
        commandEvidence: {
          version: 1,
          outcome,
          exitCode: null,
          before: completeSnap(DIGEST_A, 10),
          after: completeSnap(DIGEST_A, 10),
        },
        freshness: 'unchanged',
      })!;
      expect(rec.outcomeLabel).toBe(expectedOutcomeLabel);
      expect(rec.statusLabel).toBe(expectedStatus);
      expect(rec.statusDetail).not.toContain('通过');
    }
  });

  it('distinguishes all three freshness states, separating during-run change from post-run change', () => {
    // 1. unchanged: identical complete snapshots
    const unchanged = normalizeVerificationRecord({
      command: 'tsc --noEmit',
      status: 'unknown',
      timestamp: 1_700_000_100_000,
      commandEvidence: makeEvidence({
        before: completeSnap(DIGEST_A, 12),
        after: completeSnap(DIGEST_A, 12),
      }),
      freshness: 'unchanged',
    })!;
    expect(unchanged.freshness).toBe('unchanged');
    expect(unchanged.needsReverify).toBe(false);
    expect(unchanged.freshnessLabel).toBe('执行前后一致');
    expect(unchanged.freshnessDetail).toContain('不保证当前磁盘仍有效');

    // 2a. changed during run (before != after), even if caller lied with freshness: 'unchanged'
    const duringRun = normalizeVerificationRecord({
      command: 'vitest run',
      status: 'unknown',
      timestamp: 1_700_000_200_000,
      commandEvidence: makeEvidence({
        before: completeSnap(DIGEST_A, 12),
        after: completeSnap(DIGEST_B, 13),
      }),
      freshness: 'unchanged',
    })!;
    expect(duringRun.freshness).toBe('changed');
    expect(duringRun.changeSource).toBe('during_run');
    expect(duringRun.needsReverify).toBe(true);
    expect(duringRun.freshnessLabel).toBe('需重验');
    expect(duringRun.freshnessDetail).toContain('命令执行期间');
    expect(duringRun.fileCountLabel).toBe('快照文件 12 → 13 个');

    // 2b. changed after run (before == after, ledger invalidated later with freshness: 'changed')
    const afterRun = normalizeVerificationRecord({
      command: 'vitest run',
      status: 'unknown',
      timestamp: 1_700_000_300_000,
      commandEvidence: makeEvidence({
        before: completeSnap(DIGEST_A, 12),
        after: completeSnap(DIGEST_A, 12),
      }),
      freshness: 'changed',
    })!;
    expect(afterRun.freshness).toBe('changed');
    expect(afterRun.changeSource).toBe('after_run');
    expect(afterRun.needsReverify).toBe(true);
    expect(afterRun.freshnessLabel).toBe('需重验');
    expect(afterRun.freshnessDetail).toContain('后续变更');

    // 3. unknown / incomplete snapshot (even if caller lied with freshness: 'unchanged')
    const incomplete = normalizeVerificationRecord({
      command: 'vitest run',
      status: 'unknown',
      timestamp: 1_700_000_400_000,
      commandEvidence: makeEvidence({
        before: completeSnap(DIGEST_A, 12),
        after: partialSnap(4),
      }),
      freshness: 'unchanged',
    })!;
    expect(incomplete.freshness).toBe('unknown');
    expect(incomplete.needsReverify).toBe(false);
    expect(incomplete.freshnessLabel).toBe('输入未确认');
    expect(incomplete.freshnessDetail).toContain('快照不完整');
    expect(incomplete.fileCountLabel).toBe('快照文件 前 12（完整）/ 后 4（部分）');

    const unavailable = normalizeVerificationRecord({
      command: 'vitest run',
      status: 'unknown',
      timestamp: 1_700_000_500_000,
      commandEvidence: makeEvidence({
        before: unavailableSnap(),
        after: unavailableSnap(),
      }),
    })!;
    expect(unavailable.freshness).toBe('unknown');
    expect(unavailable.fileCountLabel).toBe('快照文件 前 0（不可用）/ 后 0（不可用）');
  });

  it('remains compatible with legacy rows lacking commandEvidence and never leaks raw summary output', () => {
    const legacyPass: TaskVerification = {
      command: 'npm test',
      status: 'pass',
      summary: `raw stdout token=sk-secret12345678901234 ${DIGEST_C}`,
      timestamp: 1_700_000_010_000,
    };
    const legacyFail: TaskVerification = {
      command: 'npm run lint',
      status: 'fail',
      summary: 'Error: raw stack trace',
      timestamp: 1_700_000_020_000,
    };
    const legacyUnknown: TaskVerification = {
      command: 'cargo check',
      status: 'unknown',
      timestamp: 1_700_000_030_000,
    };

    const list = normalizeVerificationList([legacyPass, legacyFail, legacyUnknown]);
    expect(list.map((x) => x.outcomeKind)).toEqual(['legacy_unknown', 'legacy_fail', 'legacy_pass']);
    expect(list[2]?.statusLabel).toBe('旧记录 · 通过');
    expect(list[2]?.freshnessLabel).toBe('无快照');

    const html = renderToStaticMarkup(
      <VerificationRecords verifications={[legacyPass, legacyFail]} defaultExpandedOlder />,
    );
    expect(html).toContain('无命令证据');
    expect(html).not.toContain('sk-secret12345678901234');
    expect(html).not.toContain('raw stack trace');
    expect(html).not.toContain(DIGEST_C);
  });

  it('handles corrupted commandEvidence and malformed values without crashing or falsely claiming pass', () => {
    expect(normalizeVerificationList(null)).toEqual([]);
    expect(normalizeVerificationList('not-an-array')).toEqual([]);

    const malformedEntries: unknown[] = [
      null,
      undefined,
      42,
      ['nested'],
      {
        // Corrupted commandEvidence (string exitCode) + spoofed status='pass'
        command: 'pnpm test',
        status: 'pass',
        summary: 'ALL PASSED',
        timestamp: Number.NaN,
        commandEvidence: {
          version: 1,
          outcome: 'exited',
          exitCode: '0',
          before: completeSnap(DIGEST_A),
          after: completeSnap(DIGEST_A),
        },
        freshness: 'not_a_real_freshness',
      },
      {
        // Corrupted commandEvidence (extra field violates strict schema) + status='fail'
        command: 12345,
        status: 'fail',
        timestamp: -100,
        commandEvidence: {
          version: 1,
          outcome: 'timeout',
          exitCode: 0,
          before: completeSnap(DIGEST_A),
          after: completeSnap(DIGEST_A),
          injected: true,
        },
      },
      {
        // Legacy row with invalid status + invalid freshness + XSS payload in command
        command: '<script>alert(1)</script> && vitest',
        status: 'totally_bogus',
        timestamp: Infinity,
        freshness: 999,
      },
    ];

    const list = normalizeVerificationList(malformedEntries);
    expect(list).toHaveLength(3);
    for (const item of list) {
      expect(item.formattedTime).toBe('时间未知');
      expect(item.statusLabel).not.toContain('通过');
    }

    const html = renderToStaticMarkup(
      <VerificationRecords verifications={malformedEntries} defaultExpandedOlder />,
    );
    expect(html).not.toContain('Invalid Date');
    expect(html).not.toContain('<script>');
    expect(html).toContain('&lt;script&gt;');
    expect(html).toContain('证据异常');
    expect(html).not.toContain(DIGEST_A);
  });

  it('sorts newest-first, collapses older records by default, and renders inside RoomInspector tasks tab', () => {
    const older: TaskVerification = {
      command: 'pnpm test:old',
      status: 'unknown',
      timestamp: 1_700_000_000_000,
      commandEvidence: makeEvidence({
        before: completeSnap(DIGEST_A, 10),
        after: completeSnap(DIGEST_A, 10),
      }),
      freshness: 'changed',
    };
    const newer: TaskVerification = {
      command: 'pnpm test:new',
      status: 'unknown',
      timestamp: 1_700_000_500_000,
      commandEvidence: makeEvidence({
        before: completeSnap(DIGEST_B, 14),
        after: completeSnap(DIGEST_B, 14),
      }),
      freshness: 'unchanged',
    };

    const collapsedHtml = renderToStaticMarkup(
      <VerificationRecords verifications={[older, newer]} onRefresh={() => {}} />,
    );
    expect(collapsedHtml).toContain('pnpm test:new');
    expect(collapsedHtml).not.toContain('pnpm test:old');
    expect(collapsedHtml).toContain('aria-expanded="false"');
    expect(collapsedHtml).toContain('展开更早记录（1 条 · 1 项需重验）');
    expect(collapsedHtml).toContain('1 项需重验');
    expect(collapsedHtml).toContain('刷新不运行命令，也不做实时磁盘比对');

    const expandedHtml = renderToStaticMarkup(
      <VerificationRecords verifications={[older, newer]} defaultExpandedOlder />,
    );
    expect(expandedHtml).toContain('aria-expanded="true"');
    expect(expandedHtml).toContain('pnpm test:new');
    expect(expandedHtml).toContain('pnpm test:old');
    expect(expandedHtml.indexOf('pnpm test:new')).toBeLessThan(expandedHtml.indexOf('pnpm test:old'));

    // RoomInspector tasks tab keeps 任务账本 and adds 验证记录
    const inspectorHtml = renderToStaticMarkup(
      <RoomInspector
        app={makeMockApp()}
        view={{ tab: 'tasks' }}
        choose={() => {}}
        close={() => {}}
        marks={[]}
        jump={() => {}}
        openFile={() => {}}
        onTasksChanged={() => {}}
      />,
    );
    expect(inspectorHtml).toContain('任务账本');
    expect(inspectorHtml).toContain('data-testid="v10-verification-records"');
    expect(inspectorHtml).toContain('验证记录');
    expect(inspectorHtml).toContain('刷新账本（仅读取账本，不运行命令）');
  });

  it('tracks only the active session task.state_updated event key', () => {
    const events: CanonicalEvent[] = [
      {
        sessionId: 'sess-A',
        seq: 5,
        turnId: null,
        createdAt: 1_700_000_001_000,
        type: 'task.state_updated',
        payload: { version: 2 },
      },
      {
        sessionId: 'sess-B',
        seq: 9,
        turnId: null,
        createdAt: 1_700_000_002_000,
        type: 'task.state_updated',
        payload: { version: 7 },
      },
      {
        sessionId: 'sess-A',
        seq: 10,
        turnId: 't-1',
        createdAt: 1_700_000_003_000,
        type: 'turn.completed',
        payload: {},
      },
    ];

    expect(latestSessionLedgerEventKey(events, 'sess-A')).toBe('5:2');
    expect(latestSessionLedgerEventKey(events, 'sess-B')).toBe('9:7');
    expect(latestSessionLedgerEventKey(events, 'sess-C')).toBeNull();

    const updatedEvents: CanonicalEvent[] = [
      ...events,
      {
        sessionId: 'sess-A',
        seq: 12,
        turnId: null,
        createdAt: 1_700_000_004_000,
        type: 'task.state_updated',
        payload: { version: 3 },
      },
    ];
    expect(latestSessionLedgerEventKey(updatedEvents, 'sess-A')).toBe('12:3');
    // sess-B must remain untouched
    expect(latestSessionLedgerEventKey(updatedEvents, 'sess-B')).toBe('9:7');

    // Pure sync planner avoids duplicate fetch on open/switch, ignores closed tabs, and refreshes on advance
    const initial = planTasksLedgerSync(
      { sessionId: '', key: null, active: false },
      { sessionId: 'sess-A', connected: true, ledgerActive: true, tasksTabOpen: true, eventKey: '5:2' },
    );
    expect(initial).toEqual({
      kind: 'reset',
      next: { sessionId: 'sess-A', key: '5:2', active: true },
    });
    if (initial.kind !== 'reset') throw new Error('expected reset');

    expect(
      planTasksLedgerSync(initial.next, {
        sessionId: 'sess-A',
        connected: true,
        ledgerActive: true,
        tasksTabOpen: true,
        eventKey: '5:2',
      }),
    ).toEqual({ kind: 'noop' });

    expect(
      planTasksLedgerSync(initial.next, {
        sessionId: 'sess-A',
        connected: true,
        ledgerActive: true,
        tasksTabOpen: true,
        eventKey: '12:3',
      }),
    ).toEqual({ kind: 'schedule_refresh' });

    // Non-tasks tab (e.g. overview) cancels refresh without advancing baseline
    expect(
      planTasksLedgerSync(initial.next, {
        sessionId: 'sess-A',
        connected: true,
        ledgerActive: true,
        tasksTabOpen: false,
        eventKey: '12:3',
      }),
    ).toEqual({ kind: 'cancel' });

    // Switching sessions resets baseline without leaking refresh across sessions
    expect(
      planTasksLedgerSync(initial.next, {
        sessionId: 'sess-B',
        connected: true,
        ledgerActive: true,
        tasksTabOpen: true,
        eventKey: '9:7',
      }),
    ).toEqual({
      kind: 'reset',
      next: { sessionId: 'sess-B', key: '9:7', active: true },
    });

    // Disconnected or inactive resets without polling
    expect(
      planTasksLedgerSync(initial.next, {
        sessionId: 'sess-A',
        connected: false,
        ledgerActive: true,
        tasksTabOpen: true,
        eventKey: '12:3',
      }),
    ).toEqual({
      kind: 'reset',
      next: { sessionId: 'sess-A', key: '12:3', active: false },
    });
  });

  it('reuses compact structured verification formatting in DataPanel while respecting historical boundaries', () => {
    const row: PluginTurnRow = {
      seq: 15,
      sessionId: 'sess-vr-1',
      sessionTitle: '历史轮次',
      turnId: 'turn-1',
      harnessId: 'hm',
      event: 'turn.completed',
      timestamp: 1_700_000_123_000,
      imported: false,
      verifications: [
        {
          command: 'API_KEY=secret-abc vitest run',
          status: 'pass',
          commandEvidence: makeEvidence({
            outcome: 'exited',
            exitCode: 0,
            before: completeSnap(DIGEST_A, 9),
            after: completeSnap(DIGEST_A, 9),
          }),
          freshness: 'unchanged',
        },
        {
          command: 'tsc --noEmit',
          status: 'pass',
          commandEvidence: makeEvidence({
            outcome: 'exited',
            exitCode: 0,
            before: completeSnap(DIGEST_A, 9),
            after: completeSnap(DIGEST_B, 10),
          }),
          freshness: 'changed',
        },
        {
          command: 'npm test',
          status: 'pass',
          commandEvidence: makeEvidence({
            outcome: 'exited',
            exitCode: 0,
            before: completeSnap(DIGEST_A, 9),
            after: completeSnap(DIGEST_A, 9),
          }),
          freshness: 'changed',
        },
      ],
    };

    const formatted = formatDataPanelColumn('verifications', row);
    expect(formatted).toContain('退出码 0（断言未核实） · 执行前后一致 · API_KEY=[REDACTED] vitest run');
    expect(formatted).toContain('退出码 0（断言未核实） · 需重验（执行期变化） · tsc --noEmit');
    expect(formatted).toContain('退出码 0（断言未核实） · 需重验（后续变化） · npm test');
    expect(formatted).not.toContain('secret-abc');
    expect(formatted).not.toContain(DIGEST_A);
    expect(formatted).not.toContain(DIGEST_B);
    expect(formatted).not.toContain('当前有效');
    expect(formatted).not.toContain('测试通过');

    expect(formatCompactVerification({ command: 'pnpm test', status: 'pass' })).toBe(
      '旧记录通过（无证据） · pnpm test',
    );
    expect(
      formatCompactVerification({
        command: 'pnpm test',
        status: 'pass',
        commandEvidence: { broken: true },
      }),
    ).toBe('证据异常（未核实） · 输入未确认 · pnpm test');
    expect(formatCompactVerificationList([])).toBe('待确认');
    expect(formatCompactVerificationList(undefined)).toBe('待确认');

    // SSR smoke check of DataPanel with a verifications column
    const plugin = {
      id: 'qa.verifications',
      instanceId: 'qa.verifications@one',
      name: '历史验证面板',
      enabled: true,
      builtin: false,
      version: '1.0.0',
      runtimeState: 'ACTIVE',
      sourceKind: 'installed',
      contributes: {
        dataPanels: [
          {
            id: 'checks',
            title: '轮次验证',
            projection: 'recent',
            columns: [{ field: 'verifications', label: '验证' }],
          },
        ],
        projections: [{ id: 'recent', scope: 'session', events: ['turn.completed'] }],
      },
    } as InstalledPluginInfo;
    const entry = listDataPanels([plugin])[0]!;
    const panelHtml = renderToStaticMarkup(<DataPanel app={makeMockApp({ plugins: [plugin] })} entry={entry} />);
    expect(panelHtml).toContain('轮次验证');
  });
});

describe('V10 on-demand workspace input comparison (desk-api, UI correlation, lifecycle)', () => {
  it('enforces transport whitelist and session boundary for session.ledger.v1.compareInputs in desk-api', async () => {
    const requests: Array<{ path: string; body?: Record<string, unknown> }> = [];
    const directBridge = {
      call: vi.fn(async (_method: string, params?: Record<string, unknown>) => {
        const reqPath = String(params?.path ?? '');
        const body =
          typeof params?.body === 'string'
            ? (JSON.parse(params.body) as Record<string, unknown>)
            : undefined;
        requests.push({ path: reqPath, body });
        if (reqPath === '/api/v1/plugins/composition') {
          return { bindings: { 'application.view.v1': 'hm.plugin.v10-html-native' } };
        }
        if (reqPath === '/api/v1/plugins') {
          return {
            plugins: [
              {
                id: 'hm.plugin.v10-html-native',
                instanceId: 'hm.plugin.v10-html-native',
                sourceKind: 'bundled',
                enabled: true,
                runtimeState: 'ACTIVE',
                runId: 'run-v10',
                providedContracts: [{ contract: 'application.view.v1' }],
              },
            ],
          };
        }
        return {
          value: {
            sessionId: 'sess-1',
            ledgerVersion: 2,
            checkedAt: 1_700_000_500_000,
            workspaceStatus: 'complete',
            results: [{ index: 0, status: 'match' }],
          },
        };
      }),
    };

    const api = createDeskApi(directBridge);
    const res = await api.invoke<TaskLedgerCompareInputsResult>(
      'session.ledger.v1',
      'compareInputs',
      ['sess-1'],
      { sessionId: 'sess-1', workspaceId: 'ws-1' },
    );
    expect(res.sessionId).toBe('sess-1');
    expect(res.results).toEqual([{ index: 0, status: 'match' }]);
    const callReq = requests.find((r) => r.path.includes('/services/call'));
    expect(callReq?.body).toMatchObject({
      contract: 'session.ledger.v1',
      method: 'compareInputs',
      args: ['sess-1'],
      sessionId: 'sess-1',
      workspaceId: 'ws-1',
    });

    // Reject missing session scope, mismatched sessionId, or extra client arguments (cwd/snapshot)
    await expect(
      api.invoke('session.ledger.v1', 'compareInputs', ['sess-1'], {}),
    ).rejects.toMatchObject({ status: 403, code: 'E_PERMISSION_DENIED' });
    await expect(
      api.invoke('session.ledger.v1', 'compareInputs', ['sess-other'], { sessionId: 'sess-1' }),
    ).rejects.toMatchObject({ status: 403, code: 'E_PERMISSION_DENIED' });
    await expect(
      api.invoke('session.ledger.v1', 'compareInputs', ['sess-1', { cwd: 'C:/evil' }], {
        sessionId: 'sess-1',
      }),
    ).rejects.toMatchObject({ status: 403, code: 'E_PERMISSION_DENIED' });
  });

  it('enables compare button only when comparable records exist and correlates sorted rows strictly by originalIndex', () => {
    const legacyOnly: TaskVerification[] = [
      { command: 'npm test', status: 'pass', timestamp: 1_700_000_001_000 },
    ];
    const changedOnly: TaskVerification[] = [
      {
        command: 'vitest run',
        status: 'unknown',
        timestamp: 1_700_000_002_000,
        commandEvidence: makeEvidence({ before: completeSnap(DIGEST_A), after: completeSnap(DIGEST_A) }),
        freshness: 'changed',
      },
    ];
    const incompleteOnly: TaskVerification[] = [
      {
        command: 'vitest run',
        status: 'unknown',
        timestamp: 1_700_000_003_000,
        commandEvidence: makeEvidence({ before: completeSnap(DIGEST_A), after: partialSnap(3) }),
        freshness: 'unknown',
      },
    ];

    expect(hasComparableVerifications([])).toBe(false);
    expect(hasComparableVerifications(legacyOnly)).toBe(false);
    expect(hasComparableVerifications(changedOnly)).toBe(false);
    expect(hasComparableVerifications(incompleteOnly)).toBe(false);

    const disabledHtml = renderToStaticMarkup(
      <VerificationRecords
        verifications={legacyOnly}
        onRefresh={() => {}}
        onCompare={() => {}}
      />,
    );
    expect(disabledHtml).toContain('data-testid="v10-verification-compare-btn"');
    expect(disabledHtml).toContain('比对当前工作区');
    expect(disabledHtml).toContain('刷新账本');
    expect(disabledHtml).toMatch(/data-testid="v10-verification-compare-btn"[^>]*disabled=""/);

    // Original array order: index 0 (older, changed on disk), index 1 (middle, already changed), index 2 (newest, match on disk)
    const unsortedVerifications: TaskVerification[] = [
      {
        command: 'vitest run old-cmd',
        status: 'unknown',
        timestamp: 1_700_000_100_000, // oldest -> sorted last, originalIndex = 0
        commandEvidence: makeEvidence({ before: completeSnap(DIGEST_A, 10), after: completeSnap(DIGEST_A, 10) }),
        freshness: 'unchanged',
      },
      {
        command: 'vitest run mid-changed',
        status: 'unknown',
        timestamp: 1_700_000_200_000, // middle -> originalIndex = 1
        commandEvidence: makeEvidence({ before: completeSnap(DIGEST_B, 11), after: completeSnap(DIGEST_B, 11) }),
        freshness: 'changed',
      },
      {
        command: 'vitest run newest-cmd',
        status: 'unknown',
        timestamp: 1_700_000_300_000, // newest -> sorted first, originalIndex = 2
        commandEvidence: makeEvidence({ before: completeSnap(DIGEST_C, 12), after: completeSnap(DIGEST_C, 12) }),
        freshness: 'unchanged',
      },
    ];
    expect(hasComparableVerifications(unsortedVerifications)).toBe(true);

    const compareResult: TaskLedgerCompareInputsResult = {
      sessionId: 'sess-vr-1',
      ledgerVersion: 3,
      checkedAt: 1_700_000_400_000,
      workspaceStatus: 'complete',
      results: [
        { index: 0, status: 'changed', reason: 'workspace_changed' },
        // Even if a broken peer claimed match for already-changed index 1, frontend refuses to wash back!
        { index: 1, status: 'match' },
        { index: 2, status: 'match' },
      ],
    };

    const html = renderToStaticMarkup(
      <VerificationRecords
        verifications={unsortedVerifications}
        onRefresh={() => {}}
        onCompare={() => {}}
        compareResult={compareResult}
        defaultExpandedOlder
      />,
    );

    expect(html).not.toMatch(/data-testid="v10-verification-compare-btn"[^>]*disabled=""/);
    expect(html).toContain('比对时间：');
    expect(html).toContain('比对时输入一致');
    expect(html).toContain('当前输入有变化，需重验');
    expect(html).not.toContain('测试通过');
    expect(html).not.toContain(DIGEST_A);
    expect(html).not.toContain(DIGEST_B);
    expect(html).not.toContain(DIGEST_C);

    // Verify newest-cmd (originalIndex=2) got match while old-cmd (originalIndex=0) got changed,
    // and mid-changed (originalIndex=1) stayed changed despite spoofed 'match'.
    const newestIdx = html.indexOf('data-original-index="2"');
    const midIdx = html.indexOf('data-original-index="1"');
    const oldIdx = html.indexOf('data-original-index="0"');
    expect(newestIdx).toBeGreaterThan(-1);
    expect(midIdx).toBeGreaterThan(newestIdx);
    expect(oldIdx).toBeGreaterThan(midIdx);

    const newestChunk = html.slice(newestIdx, midIdx);
    const midChunk = html.slice(midIdx, oldIdx);
    const oldChunk = html.slice(oldIdx);
    expect(newestChunk).toContain('data-compare-status="match"');
    expect(newestChunk).toContain('比对时输入一致');
    expect(midChunk).toContain('data-compare-status="changed"');
    expect(midChunk).toContain('不清除过期提醒');
    expect(oldChunk).toContain('data-compare-status="changed"');
    expect(oldChunk).toContain('当前输入有变化，需重验');

    // Loading, error, notice, and workspace partial degradation states are accessible
    const loadingHtml = renderToStaticMarkup(
      <VerificationRecords
        verifications={unsortedVerifications}
        onCompare={() => {}}
        comparing
      />,
    );
    expect(loadingHtml).toContain('role="status"');
    expect(loadingHtml).toContain('正在只读比对当前工作区');
    expect(loadingHtml).toContain('比对中…');

    const degradedHtml = renderToStaticMarkup(
      <VerificationRecords
        verifications={unsortedVerifications}
        onCompare={() => {}}
        compareResult={{
          sessionId: 'sess-vr-1',
          ledgerVersion: 3,
          checkedAt: 1_700_000_400_000,
          workspaceStatus: 'partial',
          results: [{ index: 2, status: 'unknown', reason: 'time_budget_exceeded' }],
        }}
      />,
    );
    expect(degradedHtml).toContain('data-testid="v10-verification-compare-degraded"');
    expect(degradedHtml).toContain('无法确认');
    expect(degradedHtml).toContain('超出时间上限');

    const errorHtml = renderToStaticMarkup(
      <VerificationRecords
        verifications={unsortedVerifications}
        onCompare={() => {}}
        compareError="当前任务账本插件不支持按需比对当前工作区。"
      />,
    );
    expect(errorHtml).toContain('role="alert"');
    expect(errorHtml).toContain('当前任务账本插件不支持按需比对当前工作区');

    // Defense-in-depth on resolveRowComparePresentation for legacy record
    const legacyRec = normalizeVerificationRecord(legacyOnly[0], 0)!;
    expect(resolveRowComparePresentation(legacyRec, { index: 0, status: 'match' })?.status).toBe('unknown');

    // Error formatter never leaks file paths, tokens, or digests
    expect(formatCompareInputsError(new Error(`ENOENT D:\\secret\\path ${DIGEST_A}`))).not.toContain('secret');
    expect(formatCompareInputsError(new Error(`ENOENT D:\\secret\\path ${DIGEST_A}`))).not.toContain(DIGEST_A);
    expect(formatCompareInputsError(new Error('Method compareInputs not found'))).toContain('不支持按需比对');
  });

  it('prevents duplicate clicks, ignores stale versions, clears on session switch/refresh/disconnect/unmount, and recovers cleanly', async () => {
    const comparableRow: TaskVerification = {
      command: 'vitest run',
      status: 'unknown',
      timestamp: 1_700_000_100_000,
      commandEvidence: makeEvidence({ before: completeSnap(DIGEST_A), after: completeSnap(DIGEST_A) }),
      freshness: 'unchanged',
    };

    type PendingCall = {
      sessionId: string;
      signal: AbortSignal;
      resolve: (value: unknown) => void;
      reject: (reason?: unknown) => void;
    };
    const pending: PendingCall[] = [];
    const invoke = vi.fn(
      (
        _contract: string,
        _method: string,
        args: unknown[],
        scope: { sessionId: string; workspaceId?: string; signal: AbortSignal },
      ) =>
        new Promise<unknown>((resolve, reject) => {
          pending.push({ sessionId: String(args[0] ?? scope.sessionId), signal: scope.signal, resolve, reject });
        }),
    );

    const controller = createCompareInputsController({ invoke });

    // Initial sync for sess-A v2: must NOT auto-invoke (no polling!)
    controller.syncContext({
      sessionId: 'sess-A',
      workspaceId: 'ws-1',
      ledgerVersion: 2,
      verifications: [comparableRow],
      connected: true,
      active: true,
      ledgerRefreshing: false,
    });
    expect(invoke).not.toHaveBeenCalled();

    // 1. Explicit click starts compare; second rapid click is blocked
    expect(controller.trigger()).toBe(true);
    expect(controller.trigger()).toBe(false);
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(controller.getState().comparing).toBe(true);

    // Resolve first compare
    pending.shift()!.resolve({
      sessionId: 'sess-A',
      ledgerVersion: 2,
      checkedAt: 1_700_000_500_000,
      workspaceStatus: 'complete',
      results: [{ index: 0, status: 'match' }],
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(controller.getState().comparing).toBe(false);
    expect(controller.getState().result?.results).toEqual([{ index: 0, status: 'match' }]);

    // 2. Manual refresh clears old result
    controller.clear();
    expect(controller.getState().result).toBeNull();

    // 3. Stale backend version / stale flag is discarded with notice
    expect(controller.trigger()).toBe(true);
    pending.shift()!.resolve({
      sessionId: 'sess-A',
      ledgerVersion: 3,
      checkedAt: 1_700_000_510_000,
      stale: true,
      results: [],
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(controller.getState().result).toBeNull();
    expect(controller.getState().notice).toContain('丢弃过期比对结果');

    // 4. Session switch mid-flight aborts old request, ignores late response, and switching back recovers cleanly
    expect(controller.trigger()).toBe(true);
    const inFlightA = pending.shift()!;
    controller.syncContext({
      sessionId: 'sess-B',
      workspaceId: 'ws-1',
      ledgerVersion: 1,
      verifications: [comparableRow],
      connected: true,
      active: true,
      ledgerRefreshing: false,
    });
    expect(inFlightA.signal.aborted).toBe(true);
    expect(controller.getState().comparing).toBe(false);
    expect(controller.getState().result).toBeNull();
    inFlightA.resolve({
      sessionId: 'sess-A',
      ledgerVersion: 2,
      checkedAt: 1_700_000_520_000,
      workspaceStatus: 'complete',
      results: [{ index: 0, status: 'match' }],
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(controller.getState().result).toBeNull();

    // Switch back to sess-A v2: no auto-compare, explicit click works again
    controller.syncContext({
      sessionId: 'sess-A',
      workspaceId: 'ws-1',
      ledgerVersion: 2,
      verifications: [comparableRow],
      connected: true,
      active: true,
      ledgerRefreshing: false,
    });
    expect(invoke).toHaveBeenCalledTimes(3);
    expect(controller.trigger()).toBe(true);
    pending.shift()!.resolve({
      sessionId: 'sess-A',
      ledgerVersion: 2,
      checkedAt: 1_700_000_530_000,
      workspaceStatus: 'complete',
      results: [{ index: 0, status: 'changed', reason: 'workspace_changed' }],
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(controller.getState().result?.results).toEqual([
      { index: 0, status: 'changed', reason: 'workspace_changed' },
    ]);

    // 5. Ledger version advance clears previous compare result
    controller.syncContext({
      sessionId: 'sess-A',
      workspaceId: 'ws-1',
      ledgerVersion: 3,
      verifications: [comparableRow],
      connected: true,
      active: true,
      ledgerRefreshing: false,
    });
    expect(controller.getState().result).toBeNull();

    // 6. Disconnect aborts & clears; reconnect does not auto-poll; old plugin error handled gracefully
    expect(controller.trigger()).toBe(true);
    const inFlightDisconnect = pending.shift()!;
    controller.syncContext({
      sessionId: 'sess-A',
      workspaceId: 'ws-1',
      ledgerVersion: 3,
      verifications: [comparableRow],
      connected: false,
      active: true,
      ledgerRefreshing: false,
    });
    expect(inFlightDisconnect.signal.aborted).toBe(true);
    expect(controller.getState().comparing).toBe(false);
    expect(controller.trigger()).toBe(false);

    controller.syncContext({
      sessionId: 'sess-A',
      workspaceId: 'ws-1',
      ledgerVersion: 3,
      verifications: [comparableRow],
      connected: true,
      active: true,
      ledgerRefreshing: false,
    });
    expect(controller.trigger()).toBe(true);
    pending.shift()!.reject(Object.assign(new Error('Method compareInputs not found'), { code: 'E_NOT_SUPPORTED' }));
    await Promise.resolve();
    await Promise.resolve();
    expect(controller.getState().error).toContain('不支持按需比对');

    // 7. Unmount (dispose) aborts in-flight compare and ignores late resolution
    expect(controller.trigger()).toBe(true);
    const inFlightUnmount = pending.shift()!;
    controller.dispose();
    expect(inFlightUnmount.signal.aborted).toBe(true);
    inFlightUnmount.resolve({
      sessionId: 'sess-A',
      ledgerVersion: 3,
      checkedAt: 1_700_000_540_000,
      workspaceStatus: 'complete',
      results: [{ index: 0, status: 'match' }],
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(controller.trigger()).toBe(false);
  });
});

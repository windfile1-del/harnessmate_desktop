import {
  CommandEvidenceFreshnessSchema,
  CommandEvidenceV1Schema,
  TaskLedgerCompareInputsResultSchema,
  type CanonicalEvent,
  type CommandEvidenceFreshness,
  type CommandEvidenceV1,
  type CommandSnapshotStatus,
  type CommandWorkspaceSnapshot,
  type TaskLedgerCompareInputsResult,
  type VerificationInputCompareItem,
  type VerificationInputCompareReason,
  type VerificationInputCompareStatus,
} from '@harnessmate/protocol';

export type VerificationSourceKind = 'evidence' | 'invalid_evidence' | 'legacy';

export type VerificationOutcomeKind =
  | 'exited_zero'
  | 'exited_nonzero'
  | 'timeout'
  | 'cancelled'
  | 'output_limit'
  | 'spawn_error'
  | 'unknown'
  | 'invalid_evidence'
  | 'legacy_pass'
  | 'legacy_fail'
  | 'legacy_unknown';

export type VerificationBadgeTone = 'neutral' | 'bad' | 'warn' | 'muted';

export type VerificationChangeSource = 'during_run' | 'after_run' | 'unknown_source' | null;

export interface NormalizedVerificationRecord {
  key: string;
  originalIndex: number;
  command: string;
  timestamp: number | null;
  isoTimestamp: string | null;
  formattedTime: string;
  harnessId: string | null;
  sourceKind: VerificationSourceKind;
  outcomeKind: VerificationOutcomeKind;
  exitCode: number | null;
  statusLabel: string;
  statusTone: VerificationBadgeTone;
  outcomeLabel: string;
  statusDetail: string;
  freshness: CommandEvidenceFreshness | 'none';
  changeSource: VerificationChangeSource;
  needsReverify: boolean;
  freshnessLabel: string;
  freshnessTone: 'warn' | 'neutral' | 'muted';
  freshnessDetail: string;
  fileCountLabel: string | null;
}

const MAX_COMMAND_LEN = 160;
const MAX_COMPACT_COMMAND_LEN = 80;
const MAX_HARNESS_ID_LEN = 48;
const MIN_VALID_TIMESTAMP = 946_684_800_000; // 2000-01-01T00:00:00Z
const MAX_VALID_TIMESTAMP = 8_640_000_000_000_000;

const REDACTION_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  // Credentials embedded in URLs (e.g. https://user:pass@host)
  [
    /\b(https?|ftp|wss?|postgres(?:ql)?|mysql|redis|mongodb(?:\+srv)?):\/\/[^/\s:@]+:[^/\s@]+@/gi,
    '$1://[REDACTED]@',
  ],
  // Authorization headers / Bearer / Basic / Token schemes
  [/\b(Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]{6,}\b/gi, '$1 [REDACTED]'],
  // PowerShell $env:SECRET=... assignments
  [
    /\$env:([A-Za-z0-9_]*(?:KEY|TOKEN|SECRET|PASS(?:WORD)?|CREDENTIAL|AUTH|COOKIE|PAT|PRIVATE)[A-Za-z0-9_]*)\s*=\s*(?:"[^"]*"|'[^']*'|[^\s;|&]+)/gi,
    '$env:$1=[REDACTED]',
  ],
  // POSIX / shell / Windows KEY=VALUE assignments for common sensitive env vars
  [
    /\b([A-Za-z_][A-Za-z0-9_]*(?:KEY|TOKEN|SECRET|PASS(?:WORD)?|CREDENTIAL|AUTH|COOKIE|PAT|PRIVATE)[A-Za-z0-9_]*)\s*=\s*(?:"[^"]*"|'[^']*'|[^\s;|&]+)/gi,
    '$1=[REDACTED]',
  ],
  // CLI flags carrying sensitive values
  [
    /(--(?:api[-_]?key|auth[-_]?token|access[-_]?token|refresh[-_]?token|id[-_]?token|token|secret|client[-_]?secret|password|passwd|private[-_]?key))(?:\s*=\s*|\s+)(?:"[^"]*"|'[^']*'|[^\s;|&]+)/gi,
    '$1=[REDACTED]',
  ],
  // Common provider/API token shapes & JWTs
  [
    /\b(?:sk-[A-Za-z0-9_-]{12,}|sk_(?:live|test)_[A-Za-z0-9]{12,}|pk_(?:live|test)_[A-Za-z0-9]{12,}|ghp_[A-Za-z0-9]{16,}|gho_[A-Za-z0-9]{16,}|ghu_[A-Za-z0-9]{16,}|ghs_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,}|AIza[0-9A-Za-z_-]{20,}|AKIA[0-9A-Z]{16}|ASIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,}|npm_[A-Za-z0-9]{20,}|glpat-[A-Za-z0-9_-]{16,}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})\b/g,
    '[REDACTED]',
  ],
  // Never surface 64-character hex digests in command text
  [/\b[0-9a-f]{64}\b/gi, '[digest]'],
];

/**
 * Normalizes a command string into a safe, single-line, redacted, bounded string.
 */
export function sanitizeVerificationCommand(raw: unknown, maxLen = MAX_COMMAND_LEN): string {
  if (typeof raw !== 'string') return '（未记录命令）';
  let clean = raw
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!clean) return '（未记录命令）';
  for (const [pattern, replacement] of REDACTION_RULES) {
    clean = clean.replace(pattern, replacement);
  }
  const bound = Math.max(16, Math.floor(maxLen));
  if (clean.length <= bound) return clean;
  return `${clean.slice(0, bound - 1)}…`;
}

function sanitizeHarnessId(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const clean = raw
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!clean) return null;
  return clean.length <= MAX_HARNESS_ID_LEN ? clean : `${clean.slice(0, MAX_HARNESS_ID_LEN - 1)}…`;
}

function parseValidTimestamp(raw: unknown): {
  timestamp: number | null;
  isoTimestamp: string | null;
  formattedTime: string;
} {
  if (
    typeof raw !== 'number' ||
    !Number.isFinite(raw) ||
    raw < MIN_VALID_TIMESTAMP ||
    raw > MAX_VALID_TIMESTAMP
  ) {
    return { timestamp: null, isoTimestamp: null, formattedTime: '时间未知' };
  }
  const date = new Date(raw);
  if (Number.isNaN(date.getTime())) {
    return { timestamp: null, isoTimestamp: null, formattedTime: '时间未知' };
  }
  return {
    timestamp: raw,
    isoTimestamp: date.toISOString(),
    formattedTime: date.toLocaleString('zh-CN', {
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    }),
  };
}

function parseStrictEvidence(raw: unknown): CommandEvidenceV1 | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  try {
    const parsed = CommandEvidenceV1Schema.safeParse(raw);
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

function parseStrictFreshness(raw: unknown): CommandEvidenceFreshness | undefined {
  if (typeof raw !== 'string') return undefined;
  try {
    const parsed = CommandEvidenceFreshnessSchema.safeParse(raw);
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

function snapshotStatusLabel(status: CommandWorkspaceSnapshot['status']): string {
  switch (status) {
    case 'complete':
      return '完整';
    case 'partial':
      return '部分';
    case 'unavailable':
      return '不可用';
  }
}

function formatSnapshotFileCounts(
  before: CommandWorkspaceSnapshot,
  after: CommandWorkspaceSnapshot,
): string {
  if (before.status === 'complete' && after.status === 'complete') {
    return before.fileCount === after.fileCount
      ? `快照文件 ${after.fileCount} 个`
      : `快照文件 ${before.fileCount} → ${after.fileCount} 个`;
  }
  return `快照文件 前 ${before.fileCount}（${snapshotStatusLabel(before.status)}）/ 后 ${after.fileCount}（${snapshotStatusLabel(after.status)}）`;
}

function evaluateEvidenceOutcome(evidence: CommandEvidenceV1): {
  outcomeKind: VerificationOutcomeKind;
  exitCode: number | null;
  statusLabel: string;
  statusTone: VerificationBadgeTone;
  outcomeLabel: string;
  statusDetail: string;
} {
  switch (evidence.outcome) {
    case 'exited':
      if (evidence.exitCode === 0) {
        return {
          outcomeKind: 'exited_zero',
          exitCode: 0,
          statusLabel: '正常退出',
          statusTone: 'neutral',
          outcomeLabel: '退出码 0',
          statusDetail: '命令正常退出，测试断言未核实',
        };
      }
      return {
        outcomeKind: 'exited_nonzero',
        exitCode: evidence.exitCode,
        statusLabel: '失败',
        statusTone: 'bad',
        outcomeLabel: `退出码 ${evidence.exitCode}`,
        statusDetail: `命令执行失败（退出码 ${evidence.exitCode}）`,
      };
    case 'timeout':
      return {
        outcomeKind: 'timeout',
        exitCode: null,
        statusLabel: '失败',
        statusTone: 'bad',
        outcomeLabel: '执行超时',
        statusDetail: '命令执行超时，未完成验证',
      };
    case 'cancelled':
      return {
        outcomeKind: 'cancelled',
        exitCode: null,
        statusLabel: '已取消',
        statusTone: 'muted',
        outcomeLabel: '已取消',
        statusDetail: '命令已取消，未完成验证',
      };
    case 'output_limit':
      return {
        outcomeKind: 'output_limit',
        exitCode: null,
        statusLabel: '失败',
        statusTone: 'bad',
        outcomeLabel: '输出超限',
        statusDetail: '命令输出超限并被终止，验证失败',
      };
    case 'spawn_error':
      return {
        outcomeKind: 'spawn_error',
        exitCode: null,
        statusLabel: '失败',
        statusTone: 'bad',
        outcomeLabel: '启动失败',
        statusDetail: '命令启动失败，未执行验证',
      };
    case 'unknown':
      return {
        outcomeKind: 'unknown',
        exitCode: null,
        statusLabel: '未知',
        statusTone: 'muted',
        outcomeLabel: '结果未知',
        statusDetail: '命令执行结果未知，未完成验证',
      };
  }
}

function evaluateEvidenceFreshness(
  evidence: CommandEvidenceV1,
  rawFreshness: unknown,
): {
  freshness: CommandEvidenceFreshness;
  changeSource: VerificationChangeSource;
  needsReverify: boolean;
  freshnessLabel: string;
  freshnessTone: 'warn' | 'neutral' | 'muted';
  freshnessDetail: string;
} {
  const snapshotsComplete =
    evidence.before.status === 'complete' && evidence.after.status === 'complete';
  const changedDuringRun =
    evidence.before.status === 'complete' &&
    evidence.after.status === 'complete' &&
    (evidence.before.digest !== evidence.after.digest ||
      evidence.before.fileCount !== evidence.after.fileCount);
  const parsedFreshness = parseStrictFreshness(rawFreshness);
  const hasInvalidFreshness = rawFreshness !== undefined && parsedFreshness === undefined;

  if (changedDuringRun) {
    return {
      freshness: 'changed',
      changeSource: 'during_run',
      needsReverify: true,
      freshnessLabel: '需重验',
      freshnessTone: 'warn',
      freshnessDetail: '命令执行期间工作区输入发生变化，需重新验证',
    };
  }

  if (parsedFreshness === 'changed') {
    return {
      freshness: 'changed',
      changeSource: 'after_run',
      needsReverify: true,
      freshnessLabel: '需重验',
      freshnessTone: 'warn',
      freshnessDetail: '验证后工作区发生后续变更，结果已过期，需重新验证',
    };
  }

  if (!snapshotsComplete || parsedFreshness === 'unknown' || hasInvalidFreshness) {
    return {
      freshness: 'unknown',
      changeSource: null,
      needsReverify: false,
      freshnessLabel: '输入未确认',
      freshnessTone: 'muted',
      freshnessDetail: !snapshotsComplete
        ? '工作区快照不完整，无法确认输入是否变化，请按需重验'
        : '无法确认工作区输入一致性，请按需重验',
    };
  }

  return {
    freshness: 'unchanged',
    changeSource: null,
    needsReverify: false,
    freshnessLabel: '执行前后一致',
    freshnessTone: 'neutral',
    freshnessDetail: '仅表示命令执行前后记录的输入一致，不保证当前磁盘仍有效',
  };
}

/**
 * Safely normalizes a single TaskVerification / PluginTurnVerification entry.
 * Returns null only for non-object garbage items so callers never crash.
 * Structured commandEvidence always takes strict precedence over raw status/summary.
 */
export function normalizeVerificationRecord(
  raw: unknown,
  originalIndex = 0,
  options?: { maxCommandLen?: number },
): NormalizedVerificationRecord | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return null;
  }
  const record = raw as Record<string, unknown>;
  const command = sanitizeVerificationCommand(record.command, options?.maxCommandLen ?? MAX_COMMAND_LEN);
  const { timestamp, isoTimestamp, formattedTime } = parseValidTimestamp(record.timestamp);
  const harnessId = sanitizeHarnessId(record.harnessId);
  const key = `${originalIndex}:${timestamp ?? 'na'}:${command}`;

  const hasOwnEvidence =
    Object.prototype.hasOwnProperty.call(record, 'commandEvidence') &&
    record.commandEvidence !== undefined;

  if (hasOwnEvidence) {
    const evidence = parseStrictEvidence(record.commandEvidence);
    if (evidence) {
      const outcome = evaluateEvidenceOutcome(evidence);
      const freshnessInfo = evaluateEvidenceFreshness(evidence, record.freshness);
      return {
        key,
        originalIndex,
        command,
        timestamp,
        isoTimestamp,
        formattedTime,
        harnessId,
        sourceKind: 'evidence',
        ...outcome,
        ...freshnessInfo,
        fileCountLabel: formatSnapshotFileCounts(evidence.before, evidence.after),
      };
    }

    // Corrupted or unsupported commandEvidence: fail closed and never claim pass.
    const isFail = record.status === 'fail';
    const parsedFreshness = parseStrictFreshness(record.freshness);
    const needsReverify = parsedFreshness === 'changed';
    return {
      key,
      originalIndex,
      command,
      timestamp,
      isoTimestamp,
      formattedTime,
      harnessId,
      sourceKind: 'invalid_evidence',
      outcomeKind: 'invalid_evidence',
      exitCode: null,
      statusLabel: isFail ? '失败' : '证据异常',
      statusTone: isFail ? 'bad' : 'warn',
      outcomeLabel: '证据异常',
      statusDetail: isFail
        ? '命令执行失败，且结构化命令证据格式异常'
        : '命令证据格式异常，未核实执行结果，请重新验证',
      freshness: needsReverify ? 'changed' : 'unknown',
      changeSource: needsReverify ? 'unknown_source' : null,
      needsReverify,
      freshnessLabel: needsReverify ? '需重验' : '输入未确认',
      freshnessTone: needsReverify ? 'warn' : 'muted',
      freshnessDetail: needsReverify
        ? '工作区输入已变化且命令证据异常，需重新验证'
        : '命令证据不完整或格式异常，无法确认输入一致性',
      fileCountLabel: null,
    };
  }

  // Legacy record without commandEvidence (backward compatible, never renders raw summary/output).
  const rawStatus = record.status;
  const parsedFreshness = parseStrictFreshness(record.freshness);
  const hasInvalidFreshness = record.freshness !== undefined && parsedFreshness === undefined;

  let outcomeKind: VerificationOutcomeKind;
  let statusLabel: string;
  let statusTone: VerificationBadgeTone;
  let statusDetail: string;
  if (rawStatus === 'pass') {
    outcomeKind = 'legacy_pass';
    statusLabel = '旧记录 · 通过';
    statusTone = 'neutral';
    statusDetail = '旧版记录，缺少结构化命令证据，无法核实退出码或测试断言';
  } else if (rawStatus === 'fail') {
    outcomeKind = 'legacy_fail';
    statusLabel = '失败';
    statusTone = 'bad';
    statusDetail = '旧版记录显示失败，缺少结构化命令证据';
  } else {
    outcomeKind = 'legacy_unknown';
    statusLabel = '待确认';
    statusTone = 'muted';
    statusDetail = '旧版记录状态待确认，缺少结构化命令证据';
  }

  let freshness: CommandEvidenceFreshness | 'none';
  let changeSource: VerificationChangeSource;
  let needsReverify: boolean;
  let freshnessLabel: string;
  let freshnessTone: 'warn' | 'neutral' | 'muted';
  let freshnessDetail: string;

  if (parsedFreshness === 'changed') {
    freshness = 'changed';
    changeSource = 'unknown_source';
    needsReverify = true;
    freshnessLabel = '需重验';
    freshnessTone = 'warn';
    freshnessDetail = '工作区输入已变化，需重新验证';
  } else if (parsedFreshness === 'unknown' || hasInvalidFreshness) {
    freshness = 'unknown';
    changeSource = null;
    needsReverify = false;
    freshnessLabel = '输入未确认';
    freshnessTone = 'muted';
    freshnessDetail = '缺少完整快照，无法确认输入一致性';
  } else if (parsedFreshness === 'unchanged') {
    freshness = 'unchanged';
    changeSource = null;
    needsReverify = false;
    freshnessLabel = '执行前后一致';
    freshnessTone = 'neutral';
    freshnessDetail = '仅记录执行前后一致（无结构化快照），不保证当前磁盘仍有效';
  } else {
    freshness = 'none';
    changeSource = null;
    needsReverify = false;
    freshnessLabel = '无快照';
    freshnessTone = 'muted';
    freshnessDetail = '旧版记录未采集工作区快照';
  }

  return {
    key,
    originalIndex,
    command,
    timestamp,
    isoTimestamp,
    formattedTime,
    harnessId,
    sourceKind: 'legacy',
    outcomeKind,
    exitCode: null,
    statusLabel,
    statusTone,
    outcomeLabel: '无命令证据',
    statusDetail,
    freshness,
    changeSource,
    needsReverify,
    freshnessLabel,
    freshnessTone,
    freshnessDetail,
    fileCountLabel: null,
  };
}

/**
 * Normalizes and sorts verification records newest-first (timestamp desc, then array order desc).
 */
export function normalizeVerificationList(rawList: unknown): NormalizedVerificationRecord[] {
  if (!Array.isArray(rawList) || rawList.length === 0) return [];
  const items: NormalizedVerificationRecord[] = [];
  for (let i = 0; i < rawList.length; i++) {
    const normalized = normalizeVerificationRecord(rawList[i], i);
    if (normalized) items.push(normalized);
  }
  items.sort((a, b) => {
    if (a.timestamp !== null && b.timestamp !== null && a.timestamp !== b.timestamp) {
      return b.timestamp - a.timestamp;
    }
    if (a.timestamp !== null && b.timestamp === null) return -1;
    if (a.timestamp === null && b.timestamp !== null) return 1;
    return b.originalIndex - a.originalIndex;
  });
  return items;
}

/**
 * Compact one-line summary for DataPanel historical turn rows.
 * Respects historical view boundaries: never claims tests passed from exit 0
 * and never implies current-disk validity.
 */
export function formatCompactVerification(raw: unknown): string | null {
  const item = normalizeVerificationRecord(raw, 0, { maxCommandLen: MAX_COMPACT_COMMAND_LEN });
  if (!item) return null;

  let verdict: string;
  switch (item.outcomeKind) {
    case 'exited_zero':
      verdict = '退出码 0（断言未核实）';
      break;
    case 'exited_nonzero':
      verdict = `失败（退出码 ${item.exitCode}）`;
      break;
    case 'timeout':
      verdict = '执行超时';
      break;
    case 'cancelled':
      verdict = '已取消';
      break;
    case 'output_limit':
      verdict = '输出超限';
      break;
    case 'spawn_error':
      verdict = '启动失败';
      break;
    case 'unknown':
      verdict = '结果未知';
      break;
    case 'invalid_evidence':
      verdict = item.statusTone === 'bad' ? '失败（证据异常）' : '证据异常（未核实）';
      break;
    case 'legacy_pass':
      verdict = '旧记录通过（无证据）';
      break;
    case 'legacy_fail':
      verdict = '失败（无证据）';
      break;
    case 'legacy_unknown':
      verdict = '待确认';
      break;
  }

  let freshnessTag = '';
  if (item.freshness === 'changed') {
    if (item.changeSource === 'during_run') {
      freshnessTag = '需重验（执行期变化）';
    } else if (item.changeSource === 'after_run') {
      freshnessTag = '需重验（后续变化）';
    } else {
      freshnessTag = '需重验';
    }
  } else if (item.freshness === 'unknown') {
    freshnessTag = '输入未确认';
  } else if (item.freshness === 'unchanged') {
    freshnessTag = '执行前后一致';
  }

  return freshnessTag
    ? `${verdict} · ${freshnessTag} · ${item.command}`
    : `${verdict} · ${item.command}`;
}

export function formatCompactVerificationList(rawList: unknown): string {
  if (!Array.isArray(rawList) || rawList.length === 0) return '待确认';
  const formatted = rawList
    .map((entry) => formatCompactVerification(entry))
    .filter((line): line is string => Boolean(line));
  return formatted.length > 0 ? formatted.join('；') : '待确认';
}

/**
 * Extracts a monotonic key for the latest `task.state_updated` event belonging to `sessionId`.
 * Ignores events from other sessions so switching or background activity never leaks refreshes.
 */
export function latestSessionLedgerEventKey(
  events: readonly CanonicalEvent[] | undefined,
  sessionId: string,
): string | null {
  if (!sessionId || !Array.isArray(events) || events.length === 0) return null;
  for (let i = events.length - 1; i >= 0; i--) {
    const ev = events[i];
    if (!ev || ev.sessionId !== sessionId || ev.type !== 'task.state_updated') continue;
    const version =
      ev.payload && typeof ev.payload === 'object' && typeof ev.payload.version === 'number'
        ? ev.payload.version
        : '';
    return `${ev.seq}:${version}`;
  }
  return null;
}

export interface TasksLedgerSyncState {
  sessionId: string;
  key: string | null;
  active: boolean;
}

export type TasksLedgerSyncDecision =
  | { kind: 'reset'; next: TasksLedgerSyncState }
  | { kind: 'cancel' }
  | { kind: 'schedule_refresh' }
  | { kind: 'noop' };

/**
 * Pure transition planner for coalesced tasks-tab ledger refreshes.
 * Avoids duplicate fetches on initial mount/session switch, ignores non-tasks tabs
 * and offline state, and triggers a coalesced refresh only when the active session's
 * ledger event key advances while the tasks tab is open.
 */
export function planTasksLedgerSync(
  prev: TasksLedgerSyncState,
  input: {
    sessionId: string;
    connected: boolean;
    ledgerActive: boolean;
    tasksTabOpen: boolean;
    eventKey: string | null;
  },
): TasksLedgerSyncDecision {
  const { sessionId, connected, ledgerActive, tasksTabOpen, eventKey } = input;
  if (!sessionId || !connected || !ledgerActive) {
    return { kind: 'reset', next: { sessionId, key: eventKey, active: false } };
  }
  if (!prev.active || prev.sessionId !== sessionId) {
    return { kind: 'reset', next: { sessionId, key: eventKey, active: true } };
  }
  if (!tasksTabOpen) {
    return { kind: 'cancel' };
  }
  if (eventKey !== prev.key) {
    return { kind: 'schedule_refresh' };
  }
  return { kind: 'noop' };
}

export interface NormalizedRowCompare {
  status: VerificationInputCompareStatus;
  tone: 'neutral' | 'warn' | 'muted';
  label: string;
  detail: string;
  needsReverify: boolean;
}

export type ParsedCompareInputsOutcome =
  | { kind: 'ok'; result: TaskLedgerCompareInputsResult }
  | { kind: 'stale'; ledgerVersion: number | null }
  | { kind: 'mismatch_session' }
  | { kind: 'invalid' };

/**
 * A record is comparable against the current workspace only when it carries
 * valid structured command evidence with complete, matching before/after snapshots
 * and has not already been invalidated as changed/unknown.
 */
export function isComparableVerificationRecord(record: NormalizedVerificationRecord): boolean {
  return record.sourceKind === 'evidence' && record.freshness === 'unchanged';
}

export function hasComparableVerifications(rawList: unknown): boolean {
  return normalizeVerificationList(rawList).some(isComparableVerificationRecord);
}

export function makeCompareContextKey(sessionId?: string, ledgerVersion?: number | null): string {
  if (!sessionId || typeof ledgerVersion !== 'number' || !Number.isInteger(ledgerVersion) || ledgerVersion <= 0) {
    return '';
  }
  return `${sessionId}:${ledgerVersion}`;
}

export function parseCompareInputsResult(
  raw: unknown,
  expectedSessionId: string,
  expectedLedgerVersion: number | null,
): ParsedCompareInputsOutcome {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { kind: 'invalid' };
  }
  const parsed = TaskLedgerCompareInputsResultSchema.safeParse(raw);
  if (!parsed.success) {
    return { kind: 'invalid' };
  }
  const result = parsed.data;
  if (result.sessionId !== expectedSessionId) {
    return { kind: 'mismatch_session' };
  }
  if (result.stale) {
    return { kind: 'stale', ledgerVersion: result.ledgerVersion };
  }
  if (expectedLedgerVersion !== null && result.ledgerVersion !== expectedLedgerVersion) {
    return { kind: 'stale', ledgerVersion: result.ledgerVersion };
  }
  return { kind: 'ok', result };
}

export function buildCompareResultMap(
  compareResult: TaskLedgerCompareInputsResult | null | undefined,
): ReadonlyMap<number, VerificationInputCompareItem> {
  const map = new Map<number, VerificationInputCompareItem>();
  if (!compareResult || compareResult.stale || !Array.isArray(compareResult.results)) {
    return map;
  }
  for (const item of compareResult.results) {
    if (typeof item.index === 'number' && Number.isInteger(item.index) && item.index >= 0) {
      map.set(item.index, item);
    }
  }
  return map;
}

function unknownReasonDetail(reason: VerificationInputCompareReason | undefined): string {
  switch (reason) {
    case 'no_evidence':
      return '旧版记录缺少结构化快照，无法确认当前输入是否一致';
    case 'invalid_evidence':
      return '命令证据格式异常，无法确认当前输入是否一致';
    case 'incomplete_evidence_snapshot':
      return '历史执行前后快照不完整，无法确认当前输入是否一致';
    case 'time_budget_exceeded':
      return '当前工作区扫描超出时间上限，无法确认输入是否一致';
    case 'snapshot_limit_exceeded':
      return '当前工作区超出文件数、大小或目录深度上限，无法确认输入是否一致';
    case 'symlink_skipped':
      return '工作区包含未跟随的符号链接，无法确认输入是否一致';
    case 'concurrent_modification':
      return '扫描期间工作区文件发生变化，无法确认输入是否一致';
    case 'read_error':
      return '部分工作区文件无法读取，无法确认输入是否一致';
    case 'workspace_partial':
      return '当前工作区扫描未完整完成，无法确认输入是否一致';
    case 'workspace_unavailable':
      return '当前工作区不可用或无法读取，无法确认输入是否一致';
    default:
      return '无法确认当前工作区输入是否一致，请按需重验';
  }
}

/**
 * Produces safe per-row comparison wording without overwriting historical verification status.
 * Defense in depth: never washes an already-changed or non-comparable record back to 'match',
 * and never claims tests passed.
 */
export function resolveRowComparePresentation(
  record: NormalizedVerificationRecord,
  item: VerificationInputCompareItem | undefined,
): NormalizedRowCompare | null {
  if (!item) return null;

  if (record.freshness === 'changed' || record.needsReverify) {
    return {
      status: 'changed',
      tone: 'warn',
      label: '当前输入有变化，需重验',
      detail:
        record.changeSource === 'during_run'
          ? '命令执行期间输入已变化，本次比对保持需重验'
          : '该记录已标记为需重验，本次比对不清除过期提醒',
      needsReverify: true,
    };
  }

  if (item.status === 'changed') {
    const detail =
      item.reason === 'changed_during_run'
        ? '命令执行期间输入已变化，本次比对保持需重验'
        : item.reason === 'already_marked_changed'
          ? '该记录已标记为需重验，本次比对不清除过期提醒'
          : '当前工作区输入相对历史快照已变化，需重新验证';
    return {
      status: 'changed',
      tone: 'warn',
      label: '当前输入有变化，需重验',
      detail,
      needsReverify: true,
    };
  }

  if (item.status === 'match') {
    if (!isComparableVerificationRecord(record)) {
      return {
        status: 'unknown',
        tone: 'muted',
        label: '无法确认',
        detail: '历史记录缺少完整可用快照，无法确认当前输入是否一致',
        needsReverify: false,
      };
    }
    return {
      status: 'match',
      tone: 'neutral',
      label: '比对时输入一致',
      detail: '比对时当前工作区输入与执行前后快照一致（仅核对输入快照，未核实测试断言，不保证后续未变化）',
      needsReverify: false,
    };
  }

  return {
    status: 'unknown',
    tone: 'muted',
    label: '无法确认',
    detail: unknownReasonDetail(item.reason),
    needsReverify: false,
  };
}

export function formatCompareTimestamp(checkedAt: unknown): {
  isoTimestamp: string | null;
  formattedTime: string;
} {
  const parsed = parseValidTimestamp(checkedAt);
  return {
    isoTimestamp: parsed.isoTimestamp,
    formattedTime: parsed.formattedTime,
  };
}

export function formatCompareWorkspaceDegradation(
  workspaceStatus: CommandSnapshotStatus | undefined,
): string | null {
  if (workspaceStatus === 'partial') {
    return '当前工作区扫描未完整完成（可能超出上限、含符号链接或扫描期变化），未确认项已保守标注为“无法确认”。';
  }
  if (workspaceStatus === 'unavailable') {
    return '当前工作区不可用或无法读取，已保守标注为“无法确认”。';
  }
  return null;
}

/**
 * Maps comparison RPC errors to fixed, safe, accessible messages.
 * Never surfaces raw file paths, digests, stack traces, or secrets.
 */
export function formatCompareInputsError(err: unknown): string {
  const code =
    err && typeof err === 'object' && typeof (err as { code?: unknown }).code === 'string'
      ? (err as { code: string }).code
      : '';
  const message = err instanceof Error ? err.message : typeof err === 'string' ? err : '';

  if (
    code === 'E_NOT_SUPPORTED' ||
    /\b(?:compareInputs|not found|not a function|not implemented|unsupported|unknown method)\b/i.test(message)
  ) {
    return '当前任务账本插件不支持按需比对当前工作区。';
  }
  if (code === 'E_PLUGIN_DISABLED' || code === 'E_SERVICE_UNAVAILABLE' || /\b(?:unavailable|disabled)\b/i.test(message)) {
    return '任务账本服务暂不可用，无法比对当前工作区。';
  }
  if (code === 'E_PERMISSION_DENIED') {
    return '当前会话无权执行工作区比对。';
  }
  if (code === 'E_STALE_RUN') {
    return '页面插件已更新，请刷新后重试比对。';
  }
  if (code === 'E_CONFLICT') {
    return '比对期间账本已更新，已丢弃过期比对结果，请重新比对。';
  }
  return '无法比对当前工作区，请确认本地服务连接正常后重试。';
}

export interface CompareInputsContextSnapshot {
  sessionId: string;
  workspaceId?: string;
  ledgerVersion: number | null;
  verifications: unknown;
  connected: boolean;
  active: boolean;
  ledgerRefreshing: boolean;
}

export interface CompareInputsControllerState {
  key: string;
  comparing: boolean;
  result: TaskLedgerCompareInputsResult | null;
  error: string | null;
  notice: string | null;
}

export type CompareInputsInvokeFn = (
  contract: string,
  method: string,
  args: unknown[],
  scope: { sessionId: string; workspaceId?: string; signal: AbortSignal },
) => Promise<unknown>;

export interface CompareInputsController {
  getState(): CompareInputsControllerState;
  syncContext(ctx: CompareInputsContextSnapshot): void;
  trigger(): boolean;
  clear(): void;
  dispose(): void;
}

/**
 * Pure lifecycle controller for on-demand workspace input comparison.
 * Enforces single-flight duplicate-click prevention, never polls, and aborts/clears
 * stale results on session switch, ledger version change, refresh, disconnect, tab close, or unmount.
 */
export function createCompareInputsController(options: {
  invoke: CompareInputsInvokeFn;
  onChange?: (state: CompareInputsControllerState) => void;
}): CompareInputsController {
  let disposed = false;
  let requestSeq = 0;
  let inFlight = false;
  let abortCtl: AbortController | null = null;
  let ctx: CompareInputsContextSnapshot = {
    sessionId: '',
    ledgerVersion: null,
    verifications: undefined,
    connected: false,
    active: false,
    ledgerRefreshing: false,
  };
  let state: CompareInputsControllerState = {
    key: '',
    comparing: false,
    result: null,
    error: null,
    notice: null,
  };

  const activeKeyFor = (snapshot: CompareInputsContextSnapshot): string =>
    snapshot.active && snapshot.connected
      ? makeCompareContextKey(snapshot.sessionId, snapshot.ledgerVersion)
      : '';

  const emit = (next: CompareInputsControllerState) => {
    state = next;
    if (!disposed) {
      options.onChange?.(state);
    }
  };

  const resetAndAbort = (nextKey: string) => {
    requestSeq += 1;
    inFlight = false;
    abortCtl?.abort();
    abortCtl = null;
    if (
      state.key !== nextKey ||
      state.comparing ||
      state.result !== null ||
      state.error !== null ||
      state.notice !== null
    ) {
      emit({ key: nextKey, comparing: false, result: null, error: null, notice: null });
    }
  };

  return {
    getState() {
      const expectedKey = activeKeyFor(ctx);
      if (!expectedKey || state.key !== expectedKey) {
        return { key: expectedKey, comparing: false, result: null, error: null, notice: null };
      }
      return state;
    },

    syncContext(nextCtx: CompareInputsContextSnapshot) {
      if (disposed) return;
      const prevKey = activeKeyFor(ctx);
      const nextKey = activeKeyFor(nextCtx);
      ctx = nextCtx;
      if (prevKey !== nextKey) {
        resetAndAbort(nextKey);
      }
    },

    clear() {
      if (disposed) return;
      resetAndAbort(activeKeyFor(ctx));
    },

    dispose() {
      if (disposed) return;
      disposed = true;
      requestSeq += 1;
      inFlight = false;
      abortCtl?.abort();
      abortCtl = null;
    },

    trigger(): boolean {
      if (disposed || inFlight) return false;
      const reqKey = activeKeyFor(ctx);
      if (!reqKey || !ctx.sessionId || ctx.ledgerVersion === null || ctx.ledgerRefreshing) {
        return false;
      }
      if (!hasComparableVerifications(ctx.verifications)) {
        return false;
      }

      const reqSessionId = ctx.sessionId;
      const reqWorkspaceId = ctx.workspaceId;
      const reqVersion = ctx.ledgerVersion;
      const reqSeq = ++requestSeq;
      const ctl = new AbortController();
      inFlight = true;
      abortCtl = ctl;

      emit({ key: reqKey, comparing: true, result: null, error: null, notice: null });

      options
        .invoke('session.ledger.v1', 'compareInputs', [reqSessionId], {
          sessionId: reqSessionId,
          workspaceId: reqWorkspaceId,
          signal: ctl.signal,
        })
        .then(
          (raw) => {
            if (disposed || ctl.signal.aborted || reqSeq !== requestSeq) return;
            inFlight = false;
            if (abortCtl === ctl) abortCtl = null;
            if (activeKeyFor(ctx) !== reqKey || ctx.sessionId !== reqSessionId || ctx.ledgerVersion !== reqVersion) {
              return;
            }
            const parsed = parseCompareInputsResult(raw, reqSessionId, reqVersion);
            if (parsed.kind === 'mismatch_session') {
              return;
            }
            if (parsed.kind === 'invalid') {
              emit({
                key: reqKey,
                comparing: false,
                result: null,
                error: '任务账本返回的比对结果格式不受支持，已保守忽略。',
                notice: null,
              });
              return;
            }
            if (parsed.kind === 'stale') {
              emit({
                key: reqKey,
                comparing: false,
                result: null,
                error: null,
                notice: '比对期间账本已更新，已丢弃过期比对结果，请重新比对。',
              });
              return;
            }
            emit({
              key: reqKey,
              comparing: false,
              result: parsed.result,
              error: null,
              notice: null,
            });
          },
          (err) => {
            if (disposed || ctl.signal.aborted || reqSeq !== requestSeq) return;
            inFlight = false;
            if (abortCtl === ctl) abortCtl = null;
            if (activeKeyFor(ctx) !== reqKey) {
              return;
            }
            emit({
              key: reqKey,
              comparing: false,
              result: null,
              error: formatCompareInputsError(err),
              notice: null,
            });
          },
        );

      return true;
    },
  };
}

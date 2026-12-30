import {
  CommandEvidenceFreshnessSchema,
  CommandEvidenceV1Schema,
  type CommandEvidenceFreshness,
  type CommandEvidenceV1,
  type CommandWorkspaceSnapshot,
  type TaskVerification,
} from '@harnessmate/protocol';
import { nonzeroExit } from './tool-outcome.js';

export interface ShellCommandEvaluation {
  executionStatus: 'success' | 'error' | 'cancelled' | 'unknown';
  verificationStatus: 'pass' | 'fail' | 'unknown';
  structuredSummary?: string;
  structuredFailureReason?: string;
  commandEvidence?: CommandEvidenceV1;
  freshness?: CommandEvidenceFreshness;
  hasEvidenceSignal: boolean;
}

function cloneSnapshot(snapshot: CommandWorkspaceSnapshot): CommandWorkspaceSnapshot {
  if (snapshot.status === 'complete') {
    return {
      status: 'complete',
      digest: snapshot.digest,
      fileCount: snapshot.fileCount,
    };
  }
  return {
    status: snapshot.status,
    fileCount: snapshot.fileCount,
    ...(snapshot.reason !== undefined ? { reason: snapshot.reason } : {}),
  };
}

/**
 * Strictly validates and returns a clean CommandEvidence v1 object, or undefined if invalid.
 * Never throws and never retains extra/unvalidated fields.
 */
export function parseCommandEvidence(raw: unknown): CommandEvidenceV1 | undefined {
  if (raw === undefined || raw === null || typeof raw !== 'object') {
    return undefined;
  }
  try {
    const parsed = CommandEvidenceV1Schema.safeParse(raw);
    if (!parsed.success) {
      return undefined;
    }
    const ev = parsed.data;
    const before = cloneSnapshot(ev.before);
    const after = cloneSnapshot(ev.after);
    if (ev.outcome === 'exited') {
      return {
        version: 1,
        outcome: 'exited',
        exitCode: ev.exitCode,
        before,
        after,
      };
    }
    return {
      version: 1,
      outcome: ev.outcome,
      exitCode: null,
      before,
      after,
    };
  } catch {
    return undefined;
  }
}

/**
 * Computes command-run input freshness from before/after snapshots only.
 * 'unchanged' means workspace inputs were identical before and after this command ran,
 * not a real-time guarantee of current workspace state.
 */
export function computeCommandEvidenceFreshness(evidence: CommandEvidenceV1): CommandEvidenceFreshness {
  if (evidence.before.status === 'complete' && evidence.after.status === 'complete') {
    return evidence.before.digest === evidence.after.digest &&
      evidence.before.fileCount === evidence.after.fileCount
      ? 'unchanged'
      : 'changed';
  }
  return 'unknown';
}

export function getCommandEvidenceCompleteDigests(evidence: CommandEvidenceV1): string[] {
  const digests: string[] = [];
  if (evidence.before.status === 'complete') {
    digests.push(evidence.before.digest);
  }
  if (evidence.after.status === 'complete' && !digests.includes(evidence.after.digest)) {
    digests.push(evidence.after.digest);
  }
  return digests;
}

export function getCommandEvidenceBaselineDigest(evidence: CommandEvidenceV1): string | null {
  if (evidence.after.status === 'complete') {
    return evidence.after.digest;
  }
  if (evidence.before.status === 'complete') {
    return evidence.before.digest;
  }
  return null;
}

export function formatCommandEvidenceSummary(
  evidence: CommandEvidenceV1,
  freshness: CommandEvidenceFreshness,
  opts?: { invalidatedAfterRun?: boolean },
): string {
  let base: string;
  switch (evidence.outcome) {
    case 'exited':
      base =
        evidence.exitCode === 0
          ? '命令退出码 0，未核实测试断言'
          : `命令以退出码 ${evidence.exitCode} 失败`;
      break;
    case 'timeout':
      base = '命令执行超时';
      break;
    case 'output_limit':
      base = '命令输出超限并被终止';
      break;
    case 'spawn_error':
      base = '命令启动失败';
      break;
    case 'cancelled':
      base = '命令已取消，未完成验证';
      break;
    case 'unknown':
      base = '命令执行结果未知，未完成验证';
      break;
  }

  if (freshness === 'changed') {
    return opts?.invalidatedAfterRun
      ? `${base}；后续工作区已变化，需重新验证`
      : `${base}；命令执行期间工作区输入已变化，需重新验证`;
  }
  if (freshness === 'unknown') {
    return `${base}；工作区快照不完整，无法确认输入一致性`;
  }
  return base;
}

export function structuredFailureReasonForEvidence(evidence: CommandEvidenceV1): string | undefined {
  if (evidence.outcome === 'exited') {
    return evidence.exitCode !== 0 ? `命令以退出码 ${evidence.exitCode} 失败` : undefined;
  }
  switch (evidence.outcome) {
    case 'timeout':
      return '命令执行超时';
    case 'output_limit':
      return '命令输出超限并被终止';
    case 'spawn_error':
      return '命令启动失败';
    default:
      return undefined;
  }
}

export function verificationStatusFromEvidence(evidence: CommandEvidenceV1): 'fail' | 'unknown' {
  if (evidence.outcome === 'exited') {
    return evidence.exitCode === 0 ? 'unknown' : 'fail';
  }
  if (
    evidence.outcome === 'timeout' ||
    evidence.outcome === 'output_limit' ||
    evidence.outcome === 'spawn_error'
  ) {
    return 'fail';
  }
  return 'unknown';
}

function executionStatusFromEvidence(evidence: CommandEvidenceV1): 'success' | 'error' | 'cancelled' | 'unknown' {
  if (evidence.outcome === 'exited') {
    return evidence.exitCode === 0 ? 'success' : 'error';
  }
  if (
    evidence.outcome === 'timeout' ||
    evidence.outcome === 'output_limit' ||
    evidence.outcome === 'spawn_error'
  ) {
    return 'error';
  }
  if (evidence.outcome === 'cancelled') {
    return 'cancelled';
  }
  return 'unknown';
}

/**
 * Shared verdict function for both task-ledger ingestion and readRecordedTurnEvidence.
 * Valid structured CommandEvidence always takes precedence over stdout/stderr text and raw status.
 * Invalid/rejected CommandEvidence never crashes and never falsely reports 'pass'.
 */
export function evaluateShellToolCompletion(
  payload: Record<string, unknown>,
  output: string,
): ShellCommandEvaluation {
  const hasOwnEvidence =
    Object.prototype.hasOwnProperty.call(payload, 'commandEvidence') &&
    payload.commandEvidence !== undefined;
  const rejectedUpstream = payload.commandEvidenceRejected === true;

  if (hasOwnEvidence) {
    const evidence = parseCommandEvidence(payload.commandEvidence);
    if (evidence) {
      const freshness = computeCommandEvidenceFreshness(evidence);
      const executionStatus = executionStatusFromEvidence(evidence);
      const verificationStatus = verificationStatusFromEvidence(evidence);
      return {
        executionStatus,
        verificationStatus,
        structuredSummary: formatCommandEvidenceSummary(evidence, freshness),
        structuredFailureReason: structuredFailureReasonForEvidence(evidence),
        commandEvidence: evidence,
        freshness,
        hasEvidenceSignal: true,
      };
    }

    // Invalid commandEvidence payload: never crash and never report pass.
    const rawStatus = String(payload.status ?? 'unknown');
    const isFail = rawStatus === 'error' || rawStatus === 'failed' || nonzeroExit(payload, output);
    const isCancelled = !isFail && rawStatus === 'cancelled';
    return {
      executionStatus: isFail ? 'error' : isCancelled ? 'cancelled' : 'unknown',
      verificationStatus: isFail ? 'fail' : 'unknown',
      structuredSummary: isFail ? '命令执行失败（命令证据无效）' : '命令证据无效，未核实验证结果',
      ...(isFail ? { structuredFailureReason: '命令执行失败（命令证据无效）' } : {}),
      freshness: 'unknown',
      hasEvidenceSignal: true,
    };
  }

  if (rejectedUpstream) {
    const rawStatus = String(payload.status ?? 'unknown');
    const isFail = rawStatus === 'error' || rawStatus === 'failed' || nonzeroExit(payload, output);
    const isCancelled = !isFail && rawStatus === 'cancelled';
    return {
      executionStatus: isFail ? 'error' : isCancelled ? 'cancelled' : 'unknown',
      verificationStatus: isFail ? 'fail' : 'unknown',
      structuredSummary: isFail ? '命令执行失败（命令证据无效）' : '命令证据无效，未核实验证结果',
      ...(isFail ? { structuredFailureReason: '命令执行失败（命令证据无效）' } : {}),
      freshness: 'unknown',
      hasEvidenceSignal: true,
    };
  }

  // Legacy / non-evidence engines: preserve existing status + nonzeroExit behavior.
  const rawStatus = String(payload.status ?? 'unknown');
  const failedByOutput = nonzeroExit(payload, output);
  const effectiveRaw = failedByOutput ? 'error' : rawStatus;
  const executionStatus: ShellCommandEvaluation['executionStatus'] =
    effectiveRaw === 'success'
      ? 'success'
      : effectiveRaw === 'error' || effectiveRaw === 'failed'
        ? 'error'
        : effectiveRaw === 'cancelled'
          ? 'cancelled'
          : 'unknown';
  const verificationStatus: ShellCommandEvaluation['verificationStatus'] =
    executionStatus === 'success' ? 'pass' : executionStatus === 'error' ? 'fail' : 'unknown';

  return {
    executionStatus,
    verificationStatus,
    hasEvidenceSignal: false,
  };
}

export type StaleEvidenceTrigger =
  | { kind: 'file_edit' }
  | { kind: 'snapshot'; digests: readonly string[] };

/**
 * Conservatively marks older evidence-backed verifications as needing re-verification ('changed')
 * when a subsequent successful file edit or a different complete workspace snapshot is observed.
 * Preserves historical exitCode/outcome/snapshots and historical status.
 */
export function invalidateStaleVerifications<
  T extends {
    status: 'pass' | 'fail' | 'unknown';
    summary?: string;
    commandEvidence?: CommandEvidenceV1;
    freshness?: CommandEvidenceFreshness;
  },
>(verifications: T[], trigger: StaleEvidenceTrigger): void {
  if (trigger.kind === 'snapshot' && trigger.digests.length === 0) {
    return;
  }
  for (const item of verifications) {
    const evidence = parseCommandEvidence(item.commandEvidence);
    if (!evidence) continue;

    let shouldInvalidate = false;
    if (trigger.kind === 'file_edit') {
      shouldInvalidate = true;
    } else {
      const baseline = getCommandEvidenceBaselineDigest(evidence);
      if (baseline !== null && trigger.digests.some((digest) => digest !== baseline)) {
        shouldInvalidate = true;
      }
    }

    if (!shouldInvalidate) continue;

    item.freshness = 'changed';
    if (typeof item.summary === 'string' || 'summary' in item) {
      item.summary = formatCommandEvidenceSummary(evidence, 'changed', {
        invalidatedAfterRun: true,
      });
    }
  }
}

/**
 * Normalizes a persisted/incoming TaskVerification entry so structured evidence
 * always wins over summary text, invalid evidence never crashes or claims pass,
 * and legacy rows without commandEvidence remain compatible.
 */
export function normalizeStoredVerification(raw: TaskVerification): TaskVerification {
  const hasOwnEvidence =
    Object.prototype.hasOwnProperty.call(raw, 'commandEvidence') &&
    raw.commandEvidence !== undefined;

  if (hasOwnEvidence) {
    const evidence = parseCommandEvidence(raw.commandEvidence);
    if (evidence) {
      const baseFreshness = computeCommandEvidenceFreshness(evidence);
      const freshness: CommandEvidenceFreshness =
        raw.freshness === 'changed' ? 'changed' : baseFreshness;
      const status = verificationStatusFromEvidence(evidence);
      const summary = formatCommandEvidenceSummary(evidence, freshness, {
        invalidatedAfterRun: freshness === 'changed' && baseFreshness !== 'changed',
      });
      return {
        command: raw.command,
        status,
        summary,
        harnessId: raw.harnessId,
        timestamp: raw.timestamp,
        commandEvidence: evidence,
        freshness,
      };
    }

    // Corrupted / invalid commandEvidence in stored row: strip it and never claim pass.
    const isFail = raw.status === 'fail' || nonzeroExit(null, raw.summary ?? '');
    return {
      command: raw.command,
      status: isFail ? 'fail' : 'unknown',
      summary: isFail ? '命令执行失败（命令证据无效）' : '命令证据无效，未核实验证结果',
      harnessId: raw.harnessId,
      timestamp: raw.timestamp,
      freshness: 'unknown',
    };
  }

  // Legacy row without commandEvidence.
  const nextStatus =
    raw.status === 'pass' && nonzeroExit(null, raw.summary ?? '') ? ('fail' as const) : raw.status;
  const parsedFreshness =
    raw.freshness !== undefined ? CommandEvidenceFreshnessSchema.safeParse(raw.freshness) : null;
  const { commandEvidence: _ignored, freshness: _rawFreshness, ...rest } = raw;
  return {
    ...rest,
    status: nextStatus,
    ...(parsedFreshness?.success ? { freshness: parsedFreshness.data } : {}),
  };
}

const CREDENTIAL_PATTERNS: Array<[RegExp, string]> = [
  [/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}\b/gi, 'Bearer [REDACTED]'],
  [
    /\b(HM_API_KEY|OPENAI_API_KEY|ANTHROPIC_API_KEY|GEMINI_API_KEY|API_KEY|AUTH_TOKEN|ACCESS_TOKEN|REFRESH_TOKEN|SECRET_KEY|CLIENT_SECRET|PASSWORD)\s*=\s*(?:"[^"]*"|'[^']*'|[^\s;]+)/gi,
    '$1=[REDACTED]',
  ],
  [/\b(?:sk-[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{20,}|gho_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16})\b/g, '[REDACTED]'],
];

const SHA256_HEX_RE = /\b[0-9a-f]{64}\b/gi;

/**
 * Sanitizes verification text for Markdown rendering: single-line, bounded length,
 * redacts common credentials, and optionally strips 64-char hex digests.
 */
export function sanitizeMarkdownVerificationText(
  text: string,
  maxLen: number,
  opts?: { stripDigests?: boolean },
): string {
  let clean = text.replace(/\s+/g, ' ').trim();
  for (const [pattern, replacement] of CREDENTIAL_PATTERNS) {
    clean = clean.replace(pattern, replacement);
  }
  if (opts?.stripDigests) {
    clean = clean.replace(SHA256_HEX_RE, '[digest]');
  }
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, Math.max(1, maxLen - 1))}…`;
}

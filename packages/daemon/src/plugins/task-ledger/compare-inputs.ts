import { PluginApiError } from '@harnessmate/plugin-api';
import type {
  Session,
  SessionTaskState,
  TaskLedgerCompareInputsResult,
  VerificationInputCompareItem,
  VerificationInputCompareReason,
} from '@harnessmate/protocol';
import {
  captureWorkspaceSnapshot,
  sanitizeSnapshotResult,
  type WorkspaceSnapshotResult,
} from '../../../../hm-cli/src/snapshot.mjs';
import { parseCommandEvidence } from '../../core/command-evidence.js';

export type WorkspaceSnapshotReader = (cwd: string) => Promise<WorkspaceSnapshotResult>;

export interface TaskLedgerInputComparerDeps {
  requireSession(sessionId: string): Promise<Session>;
  readExistingLedger(sessionId: string): SessionTaskState | null;
  captureSnapshot?: WorkspaceSnapshotReader;
  now?: () => number;
}

type ClassifiedRow =
  | {
      kind: 'fixed';
      item: VerificationInputCompareItem;
    }
  | {
      kind: 'comparable';
      index: number;
      expectedDigest: string;
      expectedFileCount: number;
    };

function mapCurrentSnapshotFailureReason(
  snapshot: Exclude<WorkspaceSnapshotResult, { status: 'complete' }>,
): VerificationInputCompareReason {
  switch (snapshot.reason) {
    case 'time_budget_exceeded':
      return 'time_budget_exceeded';
    case 'max_files_exceeded':
    case 'max_bytes_exceeded':
    case 'max_file_bytes_exceeded':
    case 'max_depth_exceeded':
      return 'snapshot_limit_exceeded';
    case 'symlink_skipped':
      return 'symlink_skipped';
    case 'concurrent_modification':
      return 'concurrent_modification';
    case 'read_error':
    case 'git_head_unreadable':
      return 'read_error';
    default:
      return snapshot.status === 'partial' ? 'workspace_partial' : 'workspace_unavailable';
  }
}

function classifyVerificationRow(raw: unknown, index: number): ClassifiedRow {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { kind: 'fixed', item: { index, status: 'unknown', reason: 'no_evidence' } };
  }

  const record = raw as Record<string, unknown>;
  const isAlreadyChanged = record.freshness === 'changed';
  const hasOwnEvidence =
    Object.prototype.hasOwnProperty.call(record, 'commandEvidence') &&
    record.commandEvidence !== undefined;

  if (!hasOwnEvidence) {
    return isAlreadyChanged
      ? { kind: 'fixed', item: { index, status: 'changed', reason: 'already_marked_changed' } }
      : { kind: 'fixed', item: { index, status: 'unknown', reason: 'no_evidence' } };
  }

  const evidence = parseCommandEvidence(record.commandEvidence);
  if (!evidence) {
    return isAlreadyChanged
      ? { kind: 'fixed', item: { index, status: 'changed', reason: 'already_marked_changed' } }
      : { kind: 'fixed', item: { index, status: 'unknown', reason: 'invalid_evidence' } };
  }

  const { before, after } = evidence;
  if (
    before.status === 'complete' &&
    after.status === 'complete' &&
    (before.digest !== after.digest || before.fileCount !== after.fileCount)
  ) {
    return { kind: 'fixed', item: { index, status: 'changed', reason: 'changed_during_run' } };
  }

  if (isAlreadyChanged) {
    return { kind: 'fixed', item: { index, status: 'changed', reason: 'already_marked_changed' } };
  }

  if (before.status !== 'complete' || after.status !== 'complete') {
    return {
      kind: 'fixed',
      item: { index, status: 'unknown', reason: 'incomplete_evidence_snapshot' },
    };
  }

  // Conservatively decline to match if stored freshness is explicitly non-'unchanged' (e.g. 'unknown').
  if (record.freshness !== undefined && record.freshness !== 'unchanged') {
    return {
      kind: 'fixed',
      item: { index, status: 'unknown', reason: 'incomplete_evidence_snapshot' },
    };
  }

  return {
    kind: 'comparable',
    index,
    expectedDigest: before.digest,
    expectedFileCount: before.fileCount,
  };
}

function isLedgerStateUnchanged(before: SessionTaskState, after: SessionTaskState | null): boolean {
  if (!after) return false;
  if (after.version !== before.version) return false;
  if (after.updatedAt !== before.updatedAt) return false;
  const beforeLen = Array.isArray(before.verifications) ? before.verifications.length : 0;
  const afterLen = Array.isArray(after.verifications) ? after.verifications.length : 0;
  return beforeLen === afterLen;
}

async function safeCaptureWorkspaceSnapshot(
  captureSnapshot: WorkspaceSnapshotReader,
  cwd: string,
): Promise<WorkspaceSnapshotResult> {
  try {
    const raw = await captureSnapshot(cwd);
    return sanitizeSnapshotResult(raw);
  } catch {
    return { status: 'unavailable', fileCount: 0, reason: 'snapshot_error' };
  }
}

export function createTaskLedgerInputComparer(deps: TaskLedgerInputComparerDeps): {
  compareInputs(sessionId: string): Promise<TaskLedgerCompareInputsResult>;
} {
  const captureSnapshot: WorkspaceSnapshotReader =
    deps.captureSnapshot ?? ((cwd) => captureWorkspaceSnapshot(cwd));
  const now = deps.now ?? (() => Date.now());
  const inFlightBySession = new Map<string, Promise<TaskLedgerCompareInputsResult>>();

  const runCompare = async (session: Session): Promise<TaskLedgerCompareInputsResult> => {
    const beforeState = deps.readExistingLedger(session.id);
    if (!beforeState) {
      return {
        sessionId: session.id,
        ledgerVersion: null,
        checkedAt: now(),
        results: [],
      };
    }

    const verifications = Array.isArray(beforeState.verifications) ? beforeState.verifications : [];
    const classified: ClassifiedRow[] = [];
    let hasComparable = false;
    for (let i = 0; i < verifications.length; i++) {
      const entry = classifyVerificationRow(verifications[i], i);
      if (entry.kind === 'comparable') {
        hasComparable = true;
      }
      classified.push(entry);
    }

    // Do not scan disk when there is no usable complete evidence to compare.
    if (!hasComparable) {
      const results: VerificationInputCompareItem[] = classified.map((entry) =>
        entry.kind === 'fixed'
          ? entry.item
          : { index: entry.index, status: 'unknown', reason: 'incomplete_evidence_snapshot' },
      );
      return {
        sessionId: session.id,
        ledgerVersion: beforeState.version,
        checkedAt: now(),
        results,
      };
    }

    const currentSnapshot = await safeCaptureWorkspaceSnapshot(captureSnapshot, session.cwd);

    // Re-check session ownership and ledger version after async I/O; discard stale results.
    const sessionAfter = await deps.requireSession(session.id);
    const afterState = deps.readExistingLedger(session.id);
    if (sessionAfter.cwd !== session.cwd || !isLedgerStateUnchanged(beforeState, afterState)) {
      return {
        sessionId: session.id,
        ledgerVersion: afterState ? afterState.version : null,
        checkedAt: now(),
        stale: true,
        results: [],
      };
    }

    const results: VerificationInputCompareItem[] = classified.map((entry) => {
      if (entry.kind === 'fixed') {
        return entry.item;
      }
      if (currentSnapshot.status === 'complete') {
        if (
          currentSnapshot.digest === entry.expectedDigest &&
          currentSnapshot.fileCount === entry.expectedFileCount
        ) {
          return { index: entry.index, status: 'match' };
        }
        return {
          index: entry.index,
          status: 'changed',
          reason: 'workspace_changed',
        };
      }
      return {
        index: entry.index,
        status: 'unknown',
        reason: mapCurrentSnapshotFailureReason(currentSnapshot),
      };
    });

    return {
      sessionId: session.id,
      ledgerVersion: beforeState.version,
      checkedAt: now(),
      workspaceStatus: currentSnapshot.status,
      results,
    };
  };

  return {
    compareInputs: async (sessionId: string): Promise<TaskLedgerCompareInputsResult> => {
      if (typeof sessionId !== 'string' || !sessionId.trim()) {
        throw new PluginApiError('E_INVALID_INPUT', '无效的会话 ID');
      }
      const normalizedSessionId = sessionId.trim();
      const session = await deps.requireSession(normalizedSessionId);

      const inFlight = inFlightBySession.get(session.id);
      if (inFlight) {
        return inFlight;
      }

      const promise = runCompare(session).finally(() => {
        if (inFlightBySession.get(session.id) === promise) {
          inFlightBySession.delete(session.id);
        }
      });
      inFlightBySession.set(session.id, promise);
      return promise;
    },
  };
}

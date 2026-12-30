export interface WorkspaceSnapshotLimits {
  readonly maxFiles: number;
  readonly maxTotalBytes: number;
  readonly maxFileBytes: number;
  readonly maxDurationMs: number;
  readonly maxDepth: number;
}

export declare const DEFAULT_SNAPSHOT_LIMITS: WorkspaceSnapshotLimits;

export interface WorkspaceSnapshotOptions {
  signal?: AbortSignal;
  maxFiles?: number;
  maxTotalBytes?: number;
  maxFileBytes?: number;
  maxDurationMs?: number;
  maxDepth?: number;
}

export type WorkspaceSnapshotResult =
  | {
      status: 'complete';
      digest: string;
      fileCount: number;
    }
  | {
      status: 'partial';
      fileCount: number;
      reason: string;
    }
  | {
      status: 'unavailable';
      fileCount: number;
      reason: string;
    };

export declare function sanitizeSnapshotResult(raw: unknown): WorkspaceSnapshotResult;

export declare function captureWorkspaceSnapshot(
  cwd: string,
  options?: WorkspaceSnapshotOptions,
): Promise<WorkspaceSnapshotResult>;

import { z } from 'zod';
import type { ServiceMethodResult } from './context.js';
import type { SendTurnRuntimeReceipt } from './session-contracts.js';

export const CODEX_RUNTIME_CONTRACT = 'codex.runtime.v1';
export const CODEX_RUNTIME_CONTRACT_VERSION = '1.0.0';

export const CodexReviewTargetSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('uncommittedChanges') }).strict(),
  z.object({ type: z.literal('baseBranch'), branch: z.string().trim().min(1).max(255)
    .refine(branch => !branch.startsWith('-') && !/[\s\0]/.test(branch)) }).strict(),
  z.object({ type: z.literal('commit'), sha: z.string().regex(/^[a-f0-9]{7,64}$/i) }).strict(),
]);

export type CodexReviewTarget = z.infer<typeof CodexReviewTargetSchema>;

export interface CodexSessionActivity {
  itemId: string;
  turnId: string | null;
  kind: 'plan' | 'goal' | 'review';
  title: string;
  text: string;
  status: string;
  updatedAt: number;
  details: Record<string, unknown>;
}

export interface CodexStoredThread {
  id: string;
  name: string | null;
  preview: string;
  updatedAt: number;
}

export const CodexThreadUpdateSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('rename'), name: z.string().trim().min(1).max(120).refine(name => !/[\r\n\0]/.test(name)) }).strict(),
  z.object({ type: z.literal('archive') }).strict(),
  z.object({ type: z.literal('unarchive') }).strict(),
]);

export type CodexThreadUpdate = z.infer<typeof CodexThreadUpdateSchema>;

export interface CodexMcpServerStatus {
  name: string;
  authStatus: string;
  toolCount: number;
}

export interface CodexRuntimeServiceV1 {
  getSessionState(request: { sessionId: string }): Promise<ServiceMethodResult<{
    sessionId: string;
    status: string;
    permissionMode: string;
    nativeThreadId: string | null;
    activity: CodexSessionActivity[];
  }>>;
  startReview(request: { sessionId: string; requestId: string; target: CodexReviewTarget }):
    Promise<ServiceMethodResult<SendTurnRuntimeReceipt>>;
  listThreads(request: { sessionId: string; cursor?: string; archived?: boolean }): Promise<ServiceMethodResult<{
    threads: CodexStoredThread[];
    nextCursor: string | null;
  }>>;
  updateThread(request: { sessionId: string; threadId: string; update: CodexThreadUpdate }): Promise<ServiceMethodResult<{ threadId: string }>>;
  listMcpStatus(request: { sessionId: string; cursor?: string }): Promise<ServiceMethodResult<{
    servers: CodexMcpServerStatus[];
    nextCursor: string | null;
  }>>;
}

import fs from 'node:fs';
import path from 'node:path';
import type { CanonicalEvent, Session, Workspace } from '@harnessmate/protocol';
import { scrubText, snapshotReviewFile } from '../../core/paired-review-policy.js';
import type { SessionManager } from '../../core/session-manager.js';
import { resolveGitWorkspaceProvider } from '../../core/w1-service-helpers.js';
import type { PluginManager } from '../plugin-manager.js';

export class MobileError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
  }
}

const scopeError = () => new MobileError(403, 'E_MOBILE_SCOPE', '请在桌面端确认工作区和会话的目录仍然可用');
export function safeDirectory(value: string): string {
  if (!path.isAbsolute(value) || value.startsWith('\\\\') || value.startsWith('//')) throw scopeError();
  try {
    const canonical = fs.realpathSync.native(value);
    // Never treat a mapped symlink, reparse root or an entire drive as a project.
    if (canonical === path.parse(canonical).root || path.relative(canonical, path.resolve(value)) ||
        !fs.lstatSync(value).isDirectory()) throw scopeError();
    return canonical;
  } catch {
    throw scopeError();
  }
}

export function isChild(root: string, value: string): boolean {
  const rel = path.relative(root, value);
  return !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep);
}

export async function approvedCwd(
  sm: SessionManager, plugins: PluginManager, session: Session, workspace?: Workspace,
): Promise<string> {
  const ws = workspace ?? await sm.getWorkspaceAsync(session.workspaceId);
  if (!ws || session.workspaceId !== ws.id) throw scopeError();
  const root = safeDirectory(ws.rootPath);
  const cwd = safeDirectory(session.cwd);
  if (isChild(root, cwd)) return cwd;
  // A worktree may be outside its source root, but must be an actual checked-out
  // branch registered on the selected desktop workspace; a path alone is not consent.
  if (session.worktreeBranch) {
    const { provider } = resolveGitWorkspaceProvider(plugins, { workspaceId: ws.id, sessionId: session.id });
    const entries = await provider.listWorktrees(root);
    if (entries.some((w) => w.branch === session.worktreeBranch && !path.relative(cwd, w.path))) return cwd;
  }
  throw scopeError();
}

const secretField = /^(?:access_?token|refresh_?token|authorization|api_?key|private_?key|auth_?token|credential|password|passwords|secret|client_?secret|cookie|session_?cookie|token|bearer|secretPayload|localToken|dataBase64|bytesBase64|rawInput|rawOutput|environment|env|headers|apiHeaders|secrets)$/i;

export function safeSession(session: Session) {
  // Do not mirror account bindings, import details or full token-usage envelopes.
  const {
    id, workspaceId, harnessId, harnessKind, driverProviderInstanceId, title, cwd, worktreeBranch,
    status, permissionMode, pendingApprovalCount, lastSeq, model, actualModel, createdAt, updatedAt,
    reasoningEffort, nativeSessionId, importMode,
  } = session;
  return {
    id, workspaceId, harnessId, harnessKind, driverProviderInstanceId, title: scrubText(title), cwd,
    worktreeBranch, status, permissionMode, pendingApprovalCount, lastSeq, model, actualModel,
    createdAt, updatedAt, reasoningEffort, nativeSessionId, importMode,
  };
}

export function safePayload(value: unknown, maxChars = 24_000): unknown {
  let remaining = maxChars;
  function walk(input: unknown, depth = 0): unknown {
    if (depth > 8 || remaining < 1) return '[…]';
    remaining -= 8;
    if (typeof input === 'string') {
      const output = scrubText(input.slice(0, Math.max(0, remaining) + 2048));
      const shown = output.slice(0, Math.max(0, remaining));
      remaining -= shown.length;
      return shown + (shown.length < output.length || input.length > maxChars + 2048 ? ' …' : '');
    }
    if (!input || typeof input !== 'object') return input;
    if (Array.isArray(input)) {
      const result: unknown[] = [];
      for (const item of input.slice(0, 120)) {
        if (remaining < 1) break;
        result.push(walk(item, depth + 1));
      }
      return result;
    }
    const result: Record<string, unknown> = Object.create(null);
    for (const [key, item] of Object.entries(input)) {
      if (remaining < 1) break;
      if (key.length > 128 || secretField.test(key)) continue;
      remaining -= key.length;
      result[key] = walk(item, depth + 1);
    }
    return result;
  }
  return walk(value);
}

// These are names on a recorded edit attempt, not evidence of a successful
// write. Do not infer paths from commands, patches, output or free-form text.
// A human can request current diffs separately via the changed-only Git route.
export function recordedPaths(cwd: string | undefined, values: unknown[], limit = 16) {
  const names = new Set<string>();
  if (!cwd) return [];
  for (const value of values.slice(0, limit * 3)) {
    if (typeof value !== 'string' || !value || value.length > 1500 ||
        value.split(/[\\/]/).includes('..') || value.startsWith('\\\\') || value.startsWith('//')) continue;
    const relative = path.isAbsolute(value) ? path.relative(cwd, value) : value;
    const name = relative.split(path.sep).join('/').replace(/^\.\//, '');
    if (names.has(name) || !snapshotReviewFile(cwd, name) || scrubText(name) !== name) continue;
    names.add(name);
    if (names.size >= limit) break;
  }
  return [...names];
}

function editNames(raw: unknown): unknown[] {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return [];
  const data = raw as Record<string, unknown>;
  const paths = [data.path, data.file_path, data.filePath];
  if (Array.isArray(data.changes)) {
    for (const change of data.changes.slice(0, 32)) {
      if (change && typeof change === 'object') paths.push((change as Record<string, unknown>).path);
    }
  }
  if (Array.isArray(data.paths)) paths.push(...data.paths.slice(0, 32));
  return paths;
}

export function safeEvent(event: CanonicalEvent, cwd?: string) {
  const { sessionId, seq, turnId, type, createdAt, payload } = event;
  // Tool output, raw RPC payloads and native file patch previews may contain
  // arbitrary workspace contents. Only publish progress summaries on this feed.
  const safe = Object.fromEntries(Object.entries(payload).filter(([key]) => {
    if (/^message\.(assistant|user)(\.|$)/.test(type)) {
      return /^(text|message|delta|content|role|itemId|messageId|status|phase|turnId|requestId)$/.test(key);
    }
    return /^(status|phase|stage|state|reason|outcome|stopReason|code|name|title|toolName|toolKind|toolCallId|toolId|itemId|blockType|turnId|runId|requestId|progress|durationMs|approvalId|decision|harnessId|model|source|percent|step|total|index)$/.test(key)
      && (typeof payload[key] !== 'object' || payload[key] === null)
      || /^(message|summary)$/.test(key) && /^(turn|session)\.(failed|error|completed)$/.test(type);
  }));
  if (type === 'tool.call.started' && payload.toolKind === 'file_edit') {
    const paths = recordedPaths(cwd, editNames(payload.input));
    if (paths.length) safe.paths = paths;
  }
  if (type === 'approval.requested' && payload.approval && typeof payload.approval === 'object') {
    const approval = payload.approval as Record<string, unknown>;
    if (approval.sessionId === sessionId) {
      if (typeof approval.id === 'string') safe.approvalId = approval.id;
      if (typeof approval.toolName === 'string') safe.toolName = approval.toolName;
    }
  }
  return { sessionId, seq, turnId, type, createdAt, payload: safePayload(safe, 32_000) };
}

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface CodexTurnBlockLike {
  itemId: string;
  instanceId: string;
  blockType: string;
  title: string;
  textBody: string;
  status: string;
  updatedAt: number;
  payload?: Record<string, unknown>;
}

export interface CodexSubagentItem {
  id: string;
  threadId?: string;
  role: string;
  toolName: string;
  actionLabel: string;
  status: 'running' | 'completed' | 'failed';
  model?: string | null;
  reasoningEffort?: string | null;
  prompt?: string;
  summary: string;
  updatedAt: number;
}

export interface CodexTelemetrySummary {
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens?: number;
  reasoningOutputTokens?: number;
  totalTokens?: number;
  modelContextWindow?: number;
  updatedAt: number;
}

export interface CodexSkillSummary {
  name: string;
  description: string;
  scope: 'workspace' | 'user';
}

export interface CodexWorktreeSummary {
  id: string;
  entries: string[];
  updatedAt: number;
}

export interface CodexTranscriptMessage {
  index: number;
  role: 'user' | 'assistant' | 'tool' | 'system';
  text: string;
  thinking?: string;
  toolCalls?: Array<{ name: string; summary?: string }>;
  createdAt?: string;
}

const SAFE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/;
const SECRET_RE = /(?:Bearer\s+[A-Za-z0-9._~+/=-]{8,}|(?:access_token|refresh_token|id_token|api_key|apikey|secret|password)\s*[=:]\s*[^\s&"',;}\]]+)/gi;

function sanitizeText(raw: string, maxChars: number): string {
  const clean = raw.replace(/\r\n/g, '\n').replace(SECRET_RE, '[REDACTED]').trim();
  return clean.length > maxChars ? `${clean.slice(0, Math.max(0, maxChars - 1))}…` : clean;
}

function isSymlink(p: string): boolean {
  try {
    return fs.lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
}

export function resolveDefaultCodexHome(configuredHome?: string | null): string {
  if (configuredHome && configuredHome.trim()) return path.resolve(configuredHome.trim());
  if (process.env.CODEX_HOME && process.env.CODEX_HOME.trim()) return path.resolve(process.env.CODEX_HOME.trim());
  return path.join(os.homedir(), '.codex');
}

function parseSkillFrontmatter(md: string, fallbackName: string): { name: string; description: string } {
  const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(md);
  let name = fallbackName;
  let description = '';
  if (fm?.[1]) {
    const nMatch = /^name:\s*(.+)$/m.exec(fm[1]);
    const dMatch = /^description:\s*(.+)$/m.exec(fm[1]);
    if (nMatch?.[1]) name = nMatch[1].trim().replace(/^["']|["']$/g, '');
    if (dMatch?.[1]) description = dMatch[1].trim().replace(/^["']|["']$/g, '');
  }
  if (!description) {
    const firstLine = md.replace(/^---[\s\S]*?---\s*/, '').split(/\r?\n/).find((l) => l.trim() && !l.startsWith('#'));
    if (firstLine) description = firstLine.trim();
  }
  return { name: sanitizeText(name, 64), description: sanitizeText(description, 180) };
}

export function scanCodexSkills(codexHome: string, cwd?: string): CodexSkillSummary[] {
  const results: CodexSkillSummary[] = [];
  const seen = new Set<string>();
  const roots: Array<{ dir: string; scope: 'workspace' | 'user' }> = [];
  if (cwd) {
    roots.push({ dir: path.join(cwd, '.codex', 'skills'), scope: 'workspace' });
    roots.push({ dir: path.join(cwd, '.agents', 'skills'), scope: 'workspace' });
  }
  roots.push({ dir: path.join(codexHome, 'skills'), scope: 'user' });

  for (const { dir, scope } of roots) {
    if (results.length >= 60) break;
    if (!fs.existsSync(dir) || isSymlink(dir)) continue;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (results.length >= 60) break;
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
      const skillFile = path.join(dir, entry.name, 'SKILL.md');
      if (!fs.existsSync(skillFile) || isSymlink(skillFile)) continue;
      try {
        const buf = fs.readFileSync(skillFile, 'utf8').slice(0, 4096);
        const parsed = parseSkillFrontmatter(buf, entry.name);
        const key = parsed.name.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        results.push({ ...parsed, scope });
      } catch {
        // skip unreadable skill
      }
    }
  }
  return results;
}

export function scanCodexWorktrees(codexHome: string): CodexWorktreeSummary[] {
  const wtDir = path.join(codexHome, 'worktrees');
  if (!fs.existsSync(wtDir) || isSymlink(wtDir)) return [];
  const items: CodexWorktreeSummary[] = [];
  try {
    const entries = fs.readdirSync(wtDir, { withFileTypes: true }).filter((e) => e.isDirectory() && !e.name.startsWith('.'));
    for (const entry of entries.slice(0, 20)) {
      const full = path.join(wtDir, entry.name);
      if (isSymlink(full)) continue;
      try {
        const st = fs.statSync(full);
        const kids = fs.readdirSync(full).filter((n) => !n.startsWith('.')).slice(0, 6);
        items.push({ id: entry.name, entries: kids, updatedAt: Math.round(st.mtimeMs) });
      } catch {
        // ignore
      }
    }
  } catch {
    return [];
  }
  items.sort((a, b) => b.updatedAt - a.updatedAt);
  return items;
}

function extractResponseContentText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const part of content) {
    if (!part || typeof part !== 'object') continue;
    const rec = part as Record<string, unknown>;
    if (typeof rec.text === 'string' && rec.text.trim()) parts.push(rec.text);
    else if (typeof rec.output_text === 'string' && rec.output_text.trim()) parts.push(rec.output_text);
    else if (typeof rec.input_text === 'string' && rec.input_text.trim()) parts.push(rec.input_text);
  }
  return parts.join('\n').trim();
}

function findRolloutFileForThread(codexHome: string, threadId: string): string | null {
  const sessionsRoot = path.join(codexHome, 'sessions');
  if (!fs.existsSync(sessionsRoot) || isSymlink(sessionsRoot)) return null;
  const suffix = `-${threadId}.jsonl`;
  let scannedDirs = 0;
  try {
    const years = fs.readdirSync(sessionsRoot).filter((d) => /^\d{4}$/.test(d)).sort().reverse();
    for (const y of years) {
      const yp = path.join(sessionsRoot, y);
      if (isSymlink(yp)) continue;
      const months = fs.readdirSync(yp).filter((d) => /^\d{2}$/.test(d)).sort().reverse();
      for (const m of months) {
        const mp = path.join(yp, m);
        if (isSymlink(mp)) continue;
        const days = fs.readdirSync(mp).filter((d) => /^\d{2}$/.test(d)).sort().reverse();
        for (const d of days) {
          scannedDirs += 1;
          if (scannedDirs > 45) return null;
          const dp = path.join(mp, d);
          if (isSymlink(dp)) continue;
          const files = fs.readdirSync(dp);
          const hit = files.find((f) => f.endsWith(suffix) || f === `${threadId}.jsonl`);
          if (hit) {
            const full = path.join(dp, hit);
            if (!isSymlink(full)) return full;
          }
        }
      }
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * Strictly reads a Codex child subagent's own rollout JSONL from `<codexHome>/sessions/`.
 * Refuses to read `parentThreadId` so parent session history is never leaked as a child transcript.
 */
export function readCodexSubagentTranscript(
  codexHome: string,
  parentThreadId: string | null | undefined,
  childThreadId: string,
): { available: boolean; messages: CodexTranscriptMessage[]; truncated: boolean } {
  const cleanChild = childThreadId.trim();
  if (!SAFE_ID_RE.test(cleanChild) || (parentThreadId && cleanChild === parentThreadId.trim())) {
    return { available: false, messages: [], truncated: false };
  }
  const rolloutPath = findRolloutFileForThread(codexHome, cleanChild);
  if (!rolloutPath) {
    return { available: false, messages: [], truncated: false };
  }
  let rawText = '';
  let truncated = false;
  try {
    const st = fs.statSync(rolloutPath);
    const maxBytes = 512 * 1024;
    const fd = fs.openSync(rolloutPath, 'r');
    try {
      const readSize = Math.min(st.size, maxBytes);
      const offset = st.size > maxBytes ? st.size - readSize : 0;
      const buf = Buffer.alloc(readSize);
      const bytes = readSize > 0 ? fs.readSync(fd, buf, 0, readSize, offset) : 0;
      rawText = buf.subarray(0, bytes).toString('utf8');
      truncated = st.size > maxBytes;
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return { available: false, messages: [], truncated: false };
  }

  const lines = rawText.split(/\r?\n/).filter((l) => l.trim().length > 0);
  const messages: CodexTranscriptMessage[] = [];
  for (const line of lines.slice(-260)) {
    let rec: Record<string, unknown>;
    try {
      const parsed = JSON.parse(line);
      if (!parsed || typeof parsed !== 'object') continue;
      rec = parsed as Record<string, unknown>;
    } catch {
      continue;
    }
    const createdAt = typeof rec.timestamp === 'string' ? rec.timestamp : undefined;
    const type = typeof rec.type === 'string' ? rec.type : '';
    const payload = rec.payload && typeof rec.payload === 'object' ? (rec.payload as Record<string, unknown>) : null;
    if (!payload) continue;

    if (type === 'response_item') {
      const pType = typeof payload.type === 'string' ? payload.type : '';
      if (pType === 'message') {
        const roleRaw = typeof payload.role === 'string' ? payload.role : '';
        const text = sanitizeText(extractResponseContentText(payload.content), 3500);
        if (!text) continue;
        const role: CodexTranscriptMessage['role'] =
          roleRaw === 'user' ? 'user' : roleRaw === 'assistant' ? 'assistant' : 'system';
        messages.push({ index: messages.length, role, text, createdAt });
      } else if (pType === 'reasoning') {
        const summary = Array.isArray(payload.summary)
          ? payload.summary
              .map((s) => (s && typeof s === 'object' && typeof (s as { text?: unknown }).text === 'string' ? (s as { text: string }).text : ''))
              .filter(Boolean)
              .join('\n')
          : '';
        if (summary) {
          messages.push({ index: messages.length, role: 'assistant', text: '', thinking: sanitizeText(summary, 1000), createdAt });
        }
      } else if (pType === 'function_call' || pType === 'custom_tool_call') {
        const name = typeof payload.name === 'string' ? payload.name : 'tool';
        const argsStr = typeof payload.arguments === 'string' ? payload.arguments : typeof payload.input === 'string' ? payload.input : '';
        messages.push({
          index: messages.length,
          role: 'assistant',
          text: '',
          toolCalls: [{ name, ...(argsStr ? { summary: sanitizeText(argsStr, 140) } : {}) }],
          createdAt,
        });
      } else if (pType === 'function_call_output' || pType === 'custom_tool_call_output') {
        const out = typeof payload.output === 'string' ? sanitizeText(payload.output, 700) : '';
        if (out) messages.push({ index: messages.length, role: 'tool', text: out, createdAt });
      }
    } else if (type === 'event_msg') {
      const pType = typeof payload.type === 'string' ? payload.type : '';
      if (pType === 'user_message' && typeof payload.message === 'string') {
        const text = sanitizeText(payload.message, 3000);
        if (text) messages.push({ index: messages.length, role: 'user', text, createdAt });
      } else if (pType === 'agent_message' && typeof payload.message === 'string') {
        const text = sanitizeText(payload.message, 3500);
        if (text) messages.push({ index: messages.length, role: 'assistant', text, createdAt });
      }
    }
  }

  return { available: messages.length > 0, messages: messages.slice(-140), truncated };
}

export function aggregateCodexDesktopData(params: {
  sessionHarnessId: string;
  nativeThreadId: string | null;
  items: readonly CodexTurnBlockLike[];
  codexHome: string;
  cwd: string;
}): {
  subagents: CodexSubagentItem[];
  telemetry: CodexTelemetrySummary | null;
  skills: CodexSkillSummary[];
  worktrees: CodexWorktreeSummary[];
} {
  const subagentMap = new Map<string, CodexSubagentItem>();
  let latestTelemetry: CodexTelemetrySummary | null = null;

  for (const item of params.items) {
    if (item.instanceId !== params.sessionHarnessId) continue;
    const payload = (item.payload ?? {}) as Record<string, unknown>;

    if (item.blockType === 'ext:codex.subagent') {
      const receiverIds = Array.isArray(payload.receiverThreadIds)
        ? payload.receiverThreadIds.filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
        : [];
      const threadId =
        (typeof payload.agentThreadId === 'string' && payload.agentThreadId.trim()) ||
        receiverIds[0] ||
        undefined;
      const key = threadId || item.itemId;
      const prev = subagentMap.get(key);
      const status: CodexSubagentItem['status'] =
        item.status === 'running' ? 'running' : item.status === 'failed' ? 'failed' : 'completed';
      const role =
        (typeof payload.role === 'string' && payload.role.trim()) ||
        prev?.role ||
        item.title.replace(/^Codex 原生子 Agent\s*·\s*/, '') ||
        'Codex 子代理';
      const prompt =
        (typeof payload.prompt === 'string' && payload.prompt.trim() ? sanitizeText(payload.prompt, 400) : undefined) ??
        prev?.prompt;
      const next: CodexSubagentItem = {
        id: key,
        ...(threadId ? { threadId } : {}),
        role,
        toolName: typeof payload.tool === 'string' ? payload.tool : prev?.toolName ?? 'subagent',
        actionLabel: typeof payload.actionLabel === 'string' ? payload.actionLabel : prev?.actionLabel ?? '子代理协作',
        status: !prev || item.updatedAt >= prev.updatedAt ? status : prev.status,
        model: (typeof payload.model === 'string' ? payload.model : null) ?? prev?.model ?? null,
        reasoningEffort:
          (typeof payload.reasoningEffort === 'string' ? payload.reasoningEffort : null) ??
          prev?.reasoningEffort ??
          null,
        ...(prompt ? { prompt } : {}),
        summary: item.textBody || (typeof payload.summary === 'string' ? payload.summary : prev?.summary ?? ''),
        updatedAt: Math.max(prev?.updatedAt ?? 0, item.updatedAt),
      };
      subagentMap.set(key, next);
    } else if (item.blockType === 'ext:codex.context_telemetry') {
      if (!latestTelemetry || item.updatedAt >= latestTelemetry.updatedAt) {
        latestTelemetry = {
          inputTokens: Number(payload.inputTokens ?? 0),
          outputTokens: Number(payload.outputTokens ?? 0),
          ...(typeof payload.cachedInputTokens === 'number' ? { cachedInputTokens: payload.cachedInputTokens } : {}),
          ...(typeof payload.reasoningOutputTokens === 'number'
            ? { reasoningOutputTokens: payload.reasoningOutputTokens }
            : {}),
          ...(typeof payload.totalTokens === 'number' ? { totalTokens: payload.totalTokens } : {}),
          ...(typeof payload.modelContextWindow === 'number' ? { modelContextWindow: payload.modelContextWindow } : {}),
          updatedAt: item.updatedAt,
        };
      }
    }
  }

  const subagents = [...subagentMap.values()].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 32);
  return {
    subagents,
    telemetry: latestTelemetry,
    skills: scanCodexSkills(params.codexHome, params.cwd),
    worktrees: scanCodexWorktrees(params.codexHome),
  };
}

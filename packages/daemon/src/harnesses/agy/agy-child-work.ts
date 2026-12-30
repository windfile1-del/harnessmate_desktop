import fs from 'node:fs';
import { resolveManagedProfilePathSync } from './agy-profile-manager.js';
import {
  readChildOwnedTranscriptOnly,
  readVersionedChildRecord,
  scanVersionedChildRecords,
  type ChildRecordScanOptions,
  type ChildRecordSchemaVersion,
} from './native/child/record-parser.js';

export interface AgySubagentMessage {
  stepIndex: number;
  role: 'user' | 'assistant' | 'system' | 'tool';
  text: string;
  thinking?: string;
  model?: string;
  toolCalls?: Array<{ name: string; summary?: string }>;
  createdAt?: string;
  status?: string;
}

export interface AgySubagentRecord {
  id: string;
  conversationId?: string;
  role?: string;
  typeName?: string;
  status: string;
  summary?: string;
  updatedAt?: number;
  schemaVersion?: ChildRecordSchemaVersion;
  spawnStepIndex?: number;
  model?: string;
  swarmRosterName?: string;
  isSwarmMember?: boolean;
  taskDescription?: string;
}

export interface AgySubagentDetail extends AgySubagentRecord {
  transcriptLines: string[];
  messages?: AgySubagentMessage[];
  rawText?: string;
  truncated: boolean;
  transcriptSource?: 'child_jsonl' | 'child_brain_transcript' | 'unavailable';
  sourceUnavailableReason?: string;
}

export interface AgyDiskSwarmMember {
  name: string;
  conversationId: string;
  role: 'coordinator' | 'worker';
  phase: string;
  desiredState?: string;
  model?: string;
  workspaceMode?: string;
  killed?: boolean;
  lastReadSeq?: number;
  taskDescription?: string;
}

export interface AgyDiskSwarmBoardMessage {
  seq: number;
  agent: string;
  text: string;
  time?: string;
  kind?: string;
}

export interface AgyDiskSwarmSnapshot {
  swarmId: string;
  title: string;
  backend?: string;
  createdAt?: string;
  goal?: { title?: string; line?: string };
  threads: Array<{ id: string; title: string; goal?: string; tasks: string[] }>;
  members: AgyDiskSwarmMember[];
  board: AgyDiskSwarmBoardMessage[];
  totalBoardMessages: number;
}

const SAFE_CONV_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/;
const SECRET_LINE_RE = /(?:Bearer\s+[A-Za-z0-9._~+/=-]{8,}|(?:access_token|refresh_token|id_token|api_key|apikey|secret|password)\s*[=:]\s*[^\s&"',;}\]]+)/gi;

function sanitizeTranscriptText(raw: string, maxChars: number): string {
  const clean = raw.replace(/\r\n/g, '\n').replace(SECRET_LINE_RE, '[REDACTED]').trim();
  return clean.length > maxChars ? `${clean.slice(0, Math.max(0, maxChars - 1))}…` : clean;
}

function readBoundedFileText(
  appDataPath: string,
  segments: readonly string[],
  maxBytes: number,
): { text: string; truncated: boolean; mtimeMs: number } | null {
  const safe = resolveManagedProfilePathSync(appDataPath, segments, 'file');
  if (!safe) return null;
  let fd: number;
  try {
    fd = fs.openSync(safe.path, 'r');
  } catch {
    return null;
  }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return null;
    if (safe.info.ino !== 0 && st.ino !== 0 && (st.ino !== safe.info.ino || st.dev !== safe.info.dev)) {
      return null;
    }
    const readSize = Math.min(st.size, maxBytes);
    const offset = st.size > maxBytes ? st.size - readSize : 0;
    const buf = Buffer.alloc(readSize);
    const bytes = readSize > 0 ? fs.readSync(fd, buf, 0, readSize, offset) : 0;
    return {
      text: buf.subarray(0, bytes).toString('utf8'),
      truncated: st.size > maxBytes,
      mtimeMs: st.mtimeMs,
    };
  } catch {
    return null;
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      // ignore
    }
  }
}

/**
 * Reads a native AGY Swarm snapshot directly from `<appDataPath>/brain/<nativeSessionId>/.system_generated/swarm/`
 * in strictly read-only, symlink-safe, bounded fashion. Returns `null` when no native Swarm exists on disk.
 */
export function readAgyDiskSwarmSnapshot(
  appDataPath: string,
  nativeSessionId: string,
): AgyDiskSwarmSnapshot | null {
  const cleanId = nativeSessionId.trim();
  if (!SAFE_CONV_ID_RE.test(cleanId)) return null;

  const swarmDir = resolveManagedProfilePathSync(
    appDataPath,
    ['brain', cleanId, '.system_generated', 'swarm'],
    'directory',
  );
  if (!swarmDir) return null;

  const readJson = (file: string): Record<string, unknown> | null => {
    const fileRes = readBoundedFileText(
      appDataPath,
      ['brain', cleanId, '.system_generated', 'swarm', file],
      256 * 1024,
    );
    if (!fileRes) return null;
    try {
      const parsed = JSON.parse(fileRes.text);
      return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
    } catch {
      return null;
    }
  };

  const swarmMeta = readJson('swarm.json');
  const membersDoc = readJson('members.json');
  const planDoc = readJson('plan.json');
  if (!swarmMeta && !membersDoc) return null;

  const tasksMap: Record<string, string> = {};
  if (planDoc?.tasks && typeof planDoc.tasks === 'object') {
    for (const [k, v] of Object.entries(planDoc.tasks as Record<string, unknown>)) {
      if (typeof v === 'string' && v.trim()) {
        tasksMap[k] = sanitizeTranscriptText(v, 280);
      }
    }
  }

  const members: AgyDiskSwarmMember[] = [];
  if (membersDoc?.members && typeof membersDoc.members === 'object') {
    for (const [name, raw] of Object.entries(membersDoc.members as Record<string, unknown>)) {
      if (!raw || typeof raw !== 'object') continue;
      const m = raw as Record<string, unknown>;
      const convId = typeof m.conversation_id === 'string' ? m.conversation_id.trim() : '';
      if (!convId || !SAFE_CONV_ID_RE.test(convId)) continue;
      const roleStr = m.role === 'coordinator' ? 'coordinator' : 'worker';
      const killed = m.killed === true;
      const rawPhase = typeof m.phase === 'string' ? m.phase : typeof m.desired_state === 'string' ? m.desired_state : 'UNKNOWN';
      members.push({
        name,
        conversationId: convId,
        role: roleStr,
        phase: killed ? 'KILLED' : rawPhase,
        ...(typeof m.desired_state === 'string' ? { desiredState: m.desired_state } : {}),
        ...(typeof m.applied_model === 'string'
          ? { model: m.applied_model }
          : typeof m.model === 'string'
            ? { model: m.model }
            : {}),
        ...(typeof m.workspace_mode === 'string' ? { workspaceMode: m.workspace_mode } : {}),
        killed,
        ...(typeof m.last_read_seq === 'number' ? { lastReadSeq: m.last_read_seq } : {}),
        ...(tasksMap[name] ? { taskDescription: tasksMap[name] } : {}),
      });
    }
  }

  const threads: AgyDiskSwarmSnapshot['threads'] = [];
  if (Array.isArray(planDoc?.threads)) {
    for (const rawThread of planDoc.threads) {
      if (!rawThread || typeof rawThread !== 'object') continue;
      const t = rawThread as Record<string, unknown>;
      const id = typeof t.id === 'string' ? t.id : '';
      const title = typeof t.title === 'string' ? t.title : id;
      if (!id && !title) continue;
      threads.push({
        id: id || title,
        title: sanitizeTranscriptText(title, 120),
        ...(typeof t.goal === 'string' ? { goal: sanitizeTranscriptText(t.goal, 240) } : {}),
        tasks: Array.isArray(t.tasks) ? t.tasks.filter((x): x is string => typeof x === 'string') : [],
      });
    }
  }

  const board: AgyDiskSwarmBoardMessage[] = [];
  let totalBoardMessages = 0;
  const boardRes = readBoundedFileText(
    appDataPath,
    ['brain', cleanId, '.system_generated', 'swarm', 'board.jsonl'],
    512 * 1024,
  );
  if (boardRes) {
    const rawLines = boardRes.text.split(/\r?\n/).filter((l) => l.trim().length > 0);
    totalBoardMessages = rawLines.length;
    for (const line of rawLines.slice(-120)) {
      try {
        const entry = JSON.parse(line) as Record<string, unknown>;
        const seq = typeof entry.seq === 'number' ? entry.seq : board.length + 1;
        const agent = typeof entry.agent === 'string' ? entry.agent : 'unknown';
        const text = typeof entry.text === 'string' ? sanitizeTranscriptText(entry.text, 2000) : '';
        if (!text) continue;
        board.push({
          seq,
          agent,
          text,
          ...(typeof entry.time === 'string' ? { time: entry.time } : {}),
          ...(typeof entry.kind === 'string' ? { kind: entry.kind } : {}),
        });
      } catch {
        // skip malformed line
      }
    }
  }

  const goalObj = planDoc?.goal && typeof planDoc.goal === 'object'
    ? (planDoc.goal as Record<string, unknown>)
    : null;
  const title =
    (typeof membersDoc?.title === 'string' && membersDoc.title.trim()) ||
    (typeof goalObj?.title === 'string' && goalObj.title.trim()) ||
    `Swarm ${cleanId.slice(0, 8)}`;

  return {
    swarmId: typeof swarmMeta?.swarm_id === 'string' ? swarmMeta.swarm_id : cleanId,
    title: sanitizeTranscriptText(title, 160),
    ...(typeof swarmMeta?.backend === 'string' ? { backend: swarmMeta.backend } : {}),
    ...(typeof swarmMeta?.created_at === 'string' ? { createdAt: swarmMeta.created_at } : {}),
    ...(goalObj
      ? {
          goal: {
            ...(typeof goalObj.title === 'string' ? { title: sanitizeTranscriptText(goalObj.title, 160) } : {}),
            ...(typeof goalObj.line === 'string' ? { line: sanitizeTranscriptText(goalObj.line, 320) } : {}),
          },
        }
      : {}),
    threads,
    members,
    board,
    totalBoardMessages,
  };
}

function parseChildTranscriptJsonl(rawText: string, maxMessages = 160): AgySubagentMessage[] {
  const lines = rawText.split(/\r?\n/).filter((l) => l.trim().length > 0);
  const messages: AgySubagentMessage[] = [];
  for (const line of lines.slice(-Math.max(maxMessages * 2, 240))) {
    let entry: Record<string, unknown>;
    try {
      const parsed = JSON.parse(line);
      if (!parsed || typeof parsed !== 'object') continue;
      entry = parsed as Record<string, unknown>;
    } catch {
      continue;
    }
    const stepIndex = typeof entry.step_index === 'number' ? entry.step_index : messages.length;
    const type = typeof entry.type === 'string' ? entry.type : '';
    const source = typeof entry.source === 'string' ? entry.source : '';
    const createdAt = typeof entry.created_at === 'string' ? entry.created_at : undefined;
    const status = typeof entry.status === 'string' ? entry.status : undefined;
    const model = typeof entry.model === 'string' ? entry.model : undefined;
    const contentRaw = typeof entry.content === 'string' ? entry.content : '';
    const thinkingRaw = typeof entry.thinking === 'string' ? entry.thinking : '';

    const rawCalls = Array.isArray(entry.tool_calls) ? entry.tool_calls : [];
    const toolCalls = rawCalls
      .filter((c): c is Record<string, unknown> => Boolean(c && typeof c === 'object'))
      .map((c) => {
        const name = typeof c.name === 'string' ? c.name : 'tool';
        let summary: string | undefined;
        if (c.args && typeof c.args === 'object') {
          const argKeys = Object.entries(c.args as Record<string, unknown>).slice(0, 2);
          if (argKeys.length) {
            summary = sanitizeTranscriptText(
              argKeys.map(([k, v]) => `${k}=${typeof v === 'string' ? v : JSON.stringify(v)}`).join(', '),
              160,
            );
          }
        }
        return { name, ...(summary ? { summary } : {}) };
      });

    if (type === 'USER_INPUT' || source === 'USER_EXPLICIT') {
      const cleaned = sanitizeTranscriptText(contentRaw.replace(/^<USER_REQUEST>\s*|\s*<\/USER_REQUEST>$/g, ''), 3000);
      if (!cleaned) continue;
      messages.push({ stepIndex, role: 'user', text: cleaned, createdAt, status });
    } else if (type === 'PLANNER_RESPONSE') {
      const cleaned = sanitizeTranscriptText(contentRaw, 4000);
      const thinking = thinkingRaw ? sanitizeTranscriptText(thinkingRaw, 1200) : undefined;
      if (!cleaned && !thinking && toolCalls.length === 0) continue;
      messages.push({
        stepIndex,
        role: 'assistant',
        text: cleaned,
        ...(thinking ? { thinking } : {}),
        ...(model ? { model } : {}),
        ...(toolCalls.length > 0 ? { toolCalls } : {}),
        createdAt,
        status,
      });
    } else if (type === 'SYSTEM_MESSAGE' || source === 'SYSTEM') {
      // Extract clean prompt/brief from AGY <SYSTEM_MESSAGE> delivery wrapper
      const stripped = contentRaw
        .replace(/^The following is a <SYSTEM_MESSAGE>[\s\S]*?<SYSTEM_MESSAGE>\s*/i, '')
        .replace(/<\/SYSTEM_MESSAGE>\s*$/i, '');
      const cleaned = sanitizeTranscriptText(stripped || contentRaw, 2000);
      if (!cleaned) continue;
      messages.push({ stepIndex, role: 'system', text: cleaned, createdAt, status });
    } else if (type === 'GENERIC' && contentRaw) {
      const stripped = contentRaw
        .replace(/^(?:Created At:[^\n]*\n|Completed At:[^\n]*\n)+/gm, '')
        .trim();
      const cleaned = sanitizeTranscriptText(stripped, 900);
      if (!cleaned) continue;
      messages.push({ stepIndex, role: 'tool', text: cleaned, createdAt, status });
    }
  }
  return messages.slice(-maxMessages);
}

/**
 * Reads a verified child subagent's OWN conversation transcript from
 * `<appDataPath>/brain/<childConversationId>/.system_generated/logs/transcript.jsonl`.
 * Strictly refuses to read `parentNativeSessionId` (never leaks parent transcript).
 */
export function readChildBrainConversation(
  appDataPath: string,
  parentNativeSessionId: string,
  childConversationId: string,
  opts?: { maxFileBytes?: number; maxMessages?: number },
): { available: boolean; messages: AgySubagentMessage[]; lines: string[]; truncated: boolean; updatedAt?: number } {
  const cleanParent = parentNativeSessionId.trim();
  const cleanChild = childConversationId.trim();
  if (!SAFE_CONV_ID_RE.test(cleanChild) || cleanChild === cleanParent) {
    return { available: false, messages: [], lines: [], truncated: false };
  }
  const maxBytes = Math.min(Math.max(4096, opts?.maxFileBytes ?? 512 * 1024), 512 * 1024);
  const res = readBoundedFileText(
    appDataPath,
    ['brain', cleanChild, '.system_generated', 'logs', 'transcript.jsonl'],
    maxBytes,
  );
  if (!res) {
    return { available: false, messages: [], lines: [], truncated: false };
  }
  const messages = parseChildTranscriptJsonl(res.text, opts?.maxMessages ?? 160);
  const lines = messages.map((m) => {
    const prefix = m.role === 'assistant' ? '[Assistant]' : m.role === 'user' ? '[User]' : m.role === 'system' ? '[Brief]' : '[Tool]';
    const body = m.text || (m.toolCalls?.length ? m.toolCalls.map((t) => t.name).join(', ') : m.thinking ?? '');
    return `${prefix} ${body}`;
  });
  return {
    available: messages.length > 0,
    messages,
    lines,
    truncated: res.truncated,
    updatedAt: Math.round(res.mtimeMs),
  };
}

/**
 * Strictly read-only, schema-gated, bounded enumeration of subagent metadata generated by AGY under
 * `<appDataPath>/brain/<nativeSessionId>/.system_generated/subagents/` enriched with any native
 * Swarm roster metadata from `.system_generated/swarm/members.json`.
 */
export function listAgySubagentRecords(
  appDataPath: string,
  nativeSessionId: string,
  opts?: ChildRecordScanOptions,
): AgySubagentRecord[] {
  const scan = scanVersionedChildRecords(appDataPath, nativeSessionId, opts);
  const swarm = readAgyDiskSwarmSnapshot(appDataPath, nativeSessionId);
  const swarmByConvId = new Map<string, AgyDiskSwarmMember>();
  if (swarm) {
    for (const m of swarm.members) {
      if (m.conversationId !== nativeSessionId) {
        swarmByConvId.set(m.conversationId, m);
      }
    }
  }

  const seen = new Set<string>();
  const results: AgySubagentRecord[] = scan.records.map((rec) => {
    const convId = rec.conversationId ?? rec.recordId;
    seen.add(convId);
    seen.add(rec.recordId);
    const swarmMember = swarmByConvId.get(convId) ?? swarmByConvId.get(rec.recordId);
    return {
      id: rec.recordId,
      ...(rec.conversationId ? { conversationId: rec.conversationId } : {}),
      ...(rec.role ? { role: rec.role } : swarmMember ? { role: `Swarm Worker (${swarmMember.name})` } : {}),
      ...(rec.typeName ? { typeName: rec.typeName } : swarmMember ? { typeName: swarmMember.role } : {}),
      status: swarmMember?.killed ? 'KILLED' : rec.rawState,
      ...(rec.summary ? { summary: rec.summary } : swarmMember?.taskDescription ? { summary: swarmMember.taskDescription } : {}),
      ...(rec.updatedAt !== undefined ? { updatedAt: rec.updatedAt } : {}),
      schemaVersion: rec.schemaVersion,
      ...(rec.spawnStepIndex !== undefined ? { spawnStepIndex: rec.spawnStepIndex } : {}),
      ...(swarmMember?.model ? { model: swarmMember.model } : {}),
      ...(swarmMember ? { swarmRosterName: swarmMember.name, isSwarmMember: true } : {}),
      ...(swarmMember?.taskDescription ? { taskDescription: swarmMember.taskDescription } : {}),
    };
  });

  // Include any Swarm workers present in members.json whose subagent JSON hasn't been written yet
  if (swarm) {
    for (const m of swarm.members) {
      if (m.conversationId === nativeSessionId || seen.has(m.conversationId)) continue;
      seen.add(m.conversationId);
      results.push({
        id: m.conversationId,
        conversationId: m.conversationId,
        role: `Swarm Worker (${m.name})`,
        typeName: m.role,
        status: m.phase,
        ...(m.taskDescription ? { summary: m.taskDescription, taskDescription: m.taskDescription } : {}),
        ...(m.model ? { model: m.model } : {}),
        swarmRosterName: m.name,
        isSwarmMember: true,
      });
    }
  }

  return results;
}

/**
 * Strictly read-only child subagent detail reader.
 *
 * Reads the child's own sibling `<subagentId>.jsonl` when present, OR the child's own verified
 * brain conversation `<appDataPath>/brain/<childConversationId>/.system_generated/logs/transcript.jsonl`.
 * NEVER falls back to parent `logs/transcript.jsonl`.
 */
export function readAgySubagentDetail(
  appDataPath: string,
  nativeSessionId: string,
  subagentId: string,
  opts?: ChildRecordScanOptions,
): AgySubagentDetail | null {
  const { record } = readVersionedChildRecord(appDataPath, nativeSessionId, subagentId, opts);
  const swarm = readAgyDiskSwarmSnapshot(appDataPath, nativeSessionId);
  const swarmMember = swarm?.members.find(
    (m) =>
      m.conversationId !== nativeSessionId &&
      (m.conversationId === subagentId ||
        m.name === subagentId ||
        (record?.conversationId && m.conversationId === record.conversationId)),
  );

  if (!record && !swarmMember) return null;

  const targetId = record?.recordId ?? swarmMember!.conversationId;
  const childConvId = record?.conversationId ?? swarmMember?.conversationId ?? (record?.recordId !== nativeSessionId ? record?.recordId : undefined);

  const siblingTranscript = readChildOwnedTranscriptOnly(appDataPath, nativeSessionId, targetId, {
    maxFileBytes: opts?.maxFileBytes,
    maxLines: opts?.maxTranscriptLines,
  });

  if (siblingTranscript.available) {
    const messages = parseChildTranscriptJsonl(siblingTranscript.lines.join('\n'), opts?.maxTranscriptLines ?? 160);
    return {
      id: targetId,
      ...(childConvId ? { conversationId: childConvId } : {}),
      ...(record?.role ? { role: record.role } : swarmMember ? { role: `Swarm Worker (${swarmMember.name})` } : {}),
      ...(record?.typeName ? { typeName: record.typeName } : swarmMember ? { typeName: swarmMember.role } : {}),
      status: swarmMember?.killed ? 'KILLED' : record?.rawState ?? swarmMember?.phase ?? 'UNKNOWN',
      ...(record?.summary ? { summary: record.summary } : swarmMember?.taskDescription ? { summary: swarmMember.taskDescription } : {}),
      ...(record?.updatedAt !== undefined ? { updatedAt: record.updatedAt } : {}),
      ...(record?.schemaVersion ? { schemaVersion: record.schemaVersion } : {}),
      ...(record?.spawnStepIndex !== undefined ? { spawnStepIndex: record.spawnStepIndex } : {}),
      ...(swarmMember?.model ? { model: swarmMember.model } : {}),
      ...(swarmMember ? { swarmRosterName: swarmMember.name, isSwarmMember: true } : {}),
      ...(swarmMember?.taskDescription ? { taskDescription: swarmMember.taskDescription } : {}),
      transcriptLines: [...siblingTranscript.lines],
      ...(messages.length > 0 ? { messages } : {}),
      rawText: siblingTranscript.lines.join('\n'),
      truncated: Boolean(record?.truncated || siblingTranscript.truncated),
      transcriptSource: 'child_jsonl',
    };
  }

  // Fallback to the child's OWN verified brain conversation transcript (never the parent's!)
  const childBrain = childConvId
    ? readChildBrainConversation(appDataPath, nativeSessionId, childConvId, {
        maxFileBytes: opts?.maxFileBytes,
        maxMessages: opts?.maxTranscriptLines ?? 160,
      })
    : { available: false, messages: [] as AgySubagentMessage[], lines: [] as string[], truncated: false };

  return {
    id: targetId,
    ...(childConvId ? { conversationId: childConvId } : {}),
    ...(record?.role ? { role: record.role } : swarmMember ? { role: `Swarm Worker (${swarmMember.name})` } : {}),
    ...(record?.typeName ? { typeName: record.typeName } : swarmMember ? { typeName: swarmMember.role } : {}),
    status: swarmMember?.killed ? 'KILLED' : record?.rawState ?? swarmMember?.phase ?? 'UNKNOWN',
    ...(record?.summary ? { summary: record.summary } : swarmMember?.taskDescription ? { summary: swarmMember.taskDescription } : {}),
    ...(record?.updatedAt !== undefined
      ? { updatedAt: record.updatedAt }
      : childBrain.updatedAt !== undefined
        ? { updatedAt: childBrain.updatedAt }
        : {}),
    ...(record?.schemaVersion ? { schemaVersion: record.schemaVersion } : {}),
    ...(record?.spawnStepIndex !== undefined ? { spawnStepIndex: record.spawnStepIndex } : {}),
    ...(swarmMember?.model ? { model: swarmMember.model } : {}),
    ...(swarmMember ? { swarmRosterName: swarmMember.name, isSwarmMember: true } : {}),
    ...(swarmMember?.taskDescription ? { taskDescription: swarmMember.taskDescription } : {}),
    transcriptLines: childBrain.lines,
    messages: childBrain.messages,
    ...(childBrain.available ? { rawText: childBrain.lines.join('\n') } : {}),
    truncated: Boolean(record?.truncated || childBrain.truncated),
    transcriptSource: childBrain.available ? 'child_brain_transcript' : 'unavailable',
    ...(!childBrain.available && siblingTranscript.reasonCode
      ? { sourceUnavailableReason: siblingTranscript.reasonCode }
      : {}),
  };
}

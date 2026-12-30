import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { DailyTokenBucket } from '@harnessmate/protocol';
import { estimateOfficialCostUsd, formatCanonicalModelName } from './model-pricing.js';
import { localUsageDay } from './usage-day.js';

export interface LocalModelCallRecord {
  id: string;
  source: 'agy-log' | 'codex-log' | 'claude-log' | 'hm-run';
  driverId: string;
  instanceId: string;
  sessionId: string;
  title: string;
  project: string;
  model: string;
  canonicalModel: string;
  status: 'completed' | 'failed' | 'cancelled';
  startedAt: number;
  endedAt: number | null;
  durationMs: number | null;
  firstOutputMs: number | null;
  /** Uncached (fresh) input tokens */
  inputTokens: number;
  /** Output tokens (including reasoning) */
  outputTokens: number;
  /** Cached input (cache read) tokens */
  cachedTokens: number;
  /** Cache creation (cache write) tokens */
  cacheWriteTokens: number;
  /** Estimated USD cost using official API pricing */
  costUsd?: number;
  costSource: 'official_pricing' | 'reported' | 'unknown';
  serviceTier?: string | null;
}

export interface LocalLogSourceSpec {
  agyRoots: Array<{ instanceId: string; appDataPath: string }>;
  codexHomes: Array<{ instanceId: string; codexHome: string }>;
  claudeHomes: Array<{ instanceId: string; configDir: string }>;
}

interface CachedFileParse {
  mtimeMs: number;
  size: number;
  records: LocalModelCallRecord[];
}

const fileParseCache = new Map<string, CachedFileParse>();
const MAX_CACHE_ENTRIES = 6000;
const MAX_SINGLE_FILE_BYTES = 512 * 1024 * 1024; // Streamed line-by-line; handles large 50MB+ Codex rollouts safely
const MAX_SINGLE_LINE_BYTES = 8 * 1024 * 1024;
const DISK_CACHE_VERSION = 2;
let diskCacheLoaded = false;
let diskCacheDirty = false;
let diskSaveTimer: ReturnType<typeof setTimeout> | null = null;

function isTestEnv(): boolean {
  return Boolean(process.env.VITEST || process.env.NODE_ENV === 'test');
}

function getDiskCachePath(): string {
  const hmDataDir = process.env.HARNESSMATE_DATA_DIR?.trim() || path.join(os.homedir(), '.harnessmate-desktop');
  return path.join(hmDataDir, 'usage-scanner-cache.v2.json');
}

/**
 * Streams a JSONL file line-by-line using a fixed 256 KiB buffer so huge
 * 50–200 MiB Codex rollouts never get silently dropped or exhaust heap memory.
 */
function forEachJsonlLine(filePath: string, onLine: (line: string) => void): void {
  let fd: number | null = null;
  try {
    fd = fs.openSync(filePath, 'r');
    const chunkSize = 256 * 1024;
    const buf = Buffer.allocUnsafe(chunkSize);
    let leftover = '';
    let skippingOversizedLine = false;
    while (true) {
      const bytesRead = fs.readSync(fd, buf, 0, chunkSize, null);
      if (bytesRead <= 0) break;
      const chunk = buf.toString('utf8', 0, bytesRead);
      let start = 0;
      while (true) {
        const nl = chunk.indexOf('\n', start);
        if (nl < 0) break;
        const segment = chunk.slice(start, nl);
        start = nl + 1;
        if (skippingOversizedLine) {
          skippingOversizedLine = false;
          leftover = '';
          continue;
        }
        const line = leftover ? leftover + segment : segment;
        leftover = '';
        if (line.length > 0 && line.charCodeAt(0) === 123) {
          onLine(line);
        }
      }
      const tail = chunk.slice(start);
      if (!skippingOversizedLine) {
        if (leftover.length + tail.length > MAX_SINGLE_LINE_BYTES) {
          leftover = '';
          skippingOversizedLine = true;
        } else {
          leftover += tail;
        }
      }
    }
    if (!skippingOversizedLine && leftover.length > 0 && leftover.charCodeAt(0) === 123) {
      onLine(leftover);
    }
  } catch {
    // Ignore unreadable or transient files
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

function pbWalk(buf: Uint8Array, cb: (fieldNum: number, varint: bigint, bytes: Uint8Array | null) => void): void {
  let i = 0;
  while (i < buf.length) {
    let tag = 0n;
    let shift = 0n;
    while (i < buf.length) {
      const b = buf[i++]!;
      tag |= BigInt(b & 0x7f) << shift;
      if ((b & 0x80) === 0) break;
      shift += 7n;
      if (shift > 63n) return;
    }
    const fieldNum = Number(tag >> 3n);
    const wire = Number(tag & 7n);
    if (wire === 0) {
      let v = 0n;
      shift = 0n;
      while (i < buf.length) {
        const b = buf[i++]!;
        v |= BigInt(b & 0x7f) << shift;
        if ((b & 0x80) === 0) break;
        shift += 7n;
        if (shift > 63n) return;
      }
      cb(fieldNum, v, null);
    } else if (wire === 2) {
      let len = 0n;
      shift = 0n;
      while (i < buf.length) {
        const b = buf[i++]!;
        len |= BigInt(b & 0x7f) << shift;
        if ((b & 0x80) === 0) break;
        shift += 7n;
        if (shift > 63n) return;
      }
      const n = Number(len);
      if (n < 0 || i + n > buf.length) return;
      cb(fieldNum, 0n, buf.subarray(i, i + n));
      i += n;
    } else if (wire === 1) {
      i += 8;
    } else if (wire === 5) {
      i += 4;
    } else {
      return;
    }
  }
}

function pbTimestampMs(buf: Uint8Array): number {
  let sec = 0n;
  let nanos = 0n;
  pbWalk(buf, (num, v) => {
    if (num === 1) sec = v;
    else if (num === 2) nanos = v;
  });
  if (sec <= 0n) return 0;
  return Number(sec) * 1000 + Math.floor(Number(nanos) / 1e6);
}

interface AgyStepTiming {
  durationMs: number;
  ttftMs: number | null;
}

/**
 * Reads exact per-step TTFT & duration from AGY's local conversation SQLite DB
 * (`<appDataPath>/conversations/<convId>.db` -> `steps.metadata` protobuf fields 1/6/7),
 * matching Magpie's `stepTimesOf`.
 */
function readAgyConversationStepTimings(appDataPath: string, convId: string): Map<number, AgyStepTiming> {
  const map = new Map<number, AgyStepTiming>();
  const dbPath = path.join(appDataPath, 'conversations', `${convId}.db`);
  if (!fs.existsSync(dbPath)) return map;
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const rows = db.prepare('SELECT idx, metadata FROM steps WHERE metadata IS NOT NULL').all() as Array<{
      idx: number;
      metadata: Uint8Array;
    }>;
    for (const r of rows) {
      if (!r.metadata || !(r.metadata instanceof Uint8Array)) continue;
      let start = 0;
      let first = 0;
      let end = 0;
      pbWalk(r.metadata, (num, _v, d) => {
        if (!d) return;
        if (num === 1) start = pbTimestampMs(d);
        else if (num === 6) first = pbTimestampMs(d);
        else if (num === 7) end = pbTimestampMs(d);
      });
      if (start > 0 && end >= start) {
        const durationMs = Math.max(1, end - start);
        const ttftMs = first >= start && first <= end ? Math.max(1, first - start) : null;
        map.set(Number(r.idx), { durationMs, ttftMs });
      }
    }
  } catch {
    // Non-fatal when DB is locked or schema differs
  } finally {
    try {
      db?.close();
    } catch {
      // ignore
    }
  }
  return map;
}

function ensureDiskCacheLoaded(): void {
  if (diskCacheLoaded || isTestEnv()) return;
  diskCacheLoaded = true;
  try {
    const fp = getDiskCachePath();
    if (!fs.existsSync(fp)) return;
    const raw = fs.readFileSync(fp, 'utf8');
    const parsed = JSON.parse(raw) as {
      version?: number;
      entries?: Record<string, CachedFileParse>;
    };
    if (parsed?.version !== DISK_CACHE_VERSION || !parsed.entries || typeof parsed.entries !== 'object') return;
    for (const [k, v] of Object.entries(parsed.entries)) {
      if (v && typeof v.mtimeMs === 'number' && typeof v.size === 'number' && Array.isArray(v.records)) {
        fileParseCache.set(k, v);
      }
    }
  } catch {
    // Ignore corrupt or missing cache; will rebuild incrementally.
  }
}

function markDiskCacheDirty(): void {
  if (isTestEnv()) return;
  diskCacheDirty = true;
  if (diskSaveTimer) return;
  diskSaveTimer = setTimeout(() => {
    diskSaveTimer = null;
    if (!diskCacheDirty) return;
    diskCacheDirty = false;
    try {
      const fp = getDiskCachePath();
      fs.mkdirSync(path.dirname(fp), { recursive: true });
      const entries: Record<string, CachedFileParse> = {};
      for (const [k, v] of fileParseCache.entries()) {
        entries[k] = v;
      }
      const tmp = `${fp}.${process.pid}.${Date.now()}.tmp`;
      void fs.promises
        .writeFile(tmp, JSON.stringify({ version: DISK_CACHE_VERSION, entries }), 'utf8')
        .then(() => fs.promises.rename(tmp, fp))
        .catch(() => {
          void fs.promises.unlink(tmp).catch(() => {});
        });
    } catch {
      // ignore persistence errors
    }
  }, 1500);
  diskSaveTimer.unref?.();
}

function pruneCacheIfNeeded() {
  if (fileParseCache.size <= MAX_CACHE_ENTRIES) return;
  const excess = fileParseCache.size - Math.floor(MAX_CACHE_ENTRIES * 0.8);
  let removed = 0;
  for (const key of fileParseCache.keys()) {
    fileParseCache.delete(key);
    if (++removed >= excess) break;
  }
}

function projectNameFromCwd(cwd?: string | null): string {
  if (!cwd || typeof cwd !== 'string') return '本地会话';
  const cleaned = cwd.trim().replace(/[\\/]+$/, '');
  if (!cleaned) return '本地会话';
  const base = path.basename(cleaned);
  return base || cleaned;
}

function normalizePathKey(p: string): string {
  const resolved = path.resolve(p);
  let canonical = resolved;
  try {
    canonical = fs.realpathSync(resolved);
  } catch {
    // Directory may not exist yet; fall back to path.resolve.
  }
  return process.platform === 'win32' ? canonical.toLowerCase() : canonical;
}

function parseAgyTranscriptFile(
  filePath: string,
  appDataPath: string,
  convId: string,
  instanceId: string,
  mtimeMs: number,
  size: number,
): LocalModelCallRecord[] {
  // Include conversation DB mtime/size so updated step timings refresh cleanly
  let sigMtime = mtimeMs;
  let sigSize = size;
  for (const dbSuffix of ['.db', '.db-wal']) {
    try {
      const st = fs.statSync(path.join(appDataPath, 'conversations', `${convId}${dbSuffix}`));
      sigSize += st.size;
      if (st.mtimeMs > sigMtime) sigMtime = st.mtimeMs;
    } catch {
      // ignore missing db
    }
  }

  const cacheKey = `agy:${instanceId}:${filePath}`;
  const cached = fileParseCache.get(cacheKey);
  if (cached && cached.mtimeMs === sigMtime && cached.size === sigSize) {
    return cached.records;
  }

  const records: LocalModelCallRecord[] = [];
  if (size <= 0 || size > MAX_SINGLE_FILE_BYTES) {
    fileParseCache.set(cacheKey, { mtimeMs: sigMtime, size: sigSize, records });
    return records;
  }

  const byStep = new Map<number, number>();
  let title = '';
  let prevEventTs: number | null = null;
  let lineIdx = 0;

  forEachJsonlLine(filePath, (line) => {
    lineIdx++;
    if (!line.includes('output_tokens') && !line.includes('USER_INPUT')) {
      // Fast timestamp tracking for non-model lines
      const m = /"created_at"\s*:\s*"([^"]+)"/.exec(line);
      if (m?.[1]) {
        const fastTs = Date.parse(m[1]);
        if (Number.isFinite(fastTs)) prevEventTs = fastTs;
      }
      return;
    }
    let row: Record<string, unknown>;
    try {
      row = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }

    const ts = typeof row.created_at === 'string' ? Date.parse(row.created_at) : NaN;
    if (!title && row.type === 'USER_INPUT' && typeof row.content === 'string') {
      const clean = row.content.replace(/\s+/g, ' ').trim();
      if (clean) title = clean.slice(0, 120);
    }

    const inp = Number(row.input_tokens ?? 0);
    const out = Number(row.output_tokens ?? 0);
    const cr = Number(row.cache_read_tokens ?? 0);
    const cw = Number(row.cache_write_tokens ?? row.cache_creation_tokens ?? 0);

    if (Number.isFinite(ts) && (inp > 0 || out > 0 || cr > 0 || cw > 0)) {
      const rawModel = typeof row.model === 'string' && row.model.trim() ? row.model.trim() : 'gemini-4-neon';
      const canonicalModel = formatCanonicalModelName(rawModel);
      const rawStatus = typeof row.status === 'string' ? row.status.toUpperCase() : 'DONE';
      const status: LocalModelCallRecord['status'] =
        rawStatus === 'ERROR' || rawStatus === 'FAILED'
          ? 'failed'
          : rawStatus === 'CANCELLED' || rawStatus === 'CANCELED'
            ? 'cancelled'
            : 'completed';

      // Fallback duration from previous step timestamp when conversation DB lacks timing
      let fallbackDurMs: number | null = null;
      if (prevEventTs !== null && ts > prevEventTs) {
        const delta = ts - prevEventTs;
        if (delta >= 500 && delta <= 180_000) {
          fallbackDurMs = delta;
        }
      }

      const costUsd = estimateOfficialCostUsd({
        model: rawModel,
        inputTokens: inp,
        outputTokens: out,
        cachedTokens: cr,
        cacheWriteTokens: cw,
        inputIncludesCache: false,
      });

      const stepIdx = typeof row.step_index === 'number' ? row.step_index : lineIdx;
      const rec: LocalModelCallRecord = {
        id: `agy:${instanceId}:${convId}:${stepIdx}`,
        source: 'agy-log',
        driverId: 'agy',
        instanceId,
        sessionId: convId,
        title: title || `AGY 会话 ${convId.slice(0, 8)}`,
        project: instanceId === 'agy-desktop' ? 'Antigravity Desktop' : 'Antigravity CLI',
        model: rawModel,
        canonicalModel,
        status,
        startedAt: fallbackDurMs != null ? ts - fallbackDurMs : ts,
        endedAt: fallbackDurMs != null ? ts : null,
        durationMs: fallbackDurMs,
        firstOutputMs: null,
        inputTokens: inp,
        outputTokens: out,
        cachedTokens: cr,
        cacheWriteTokens: cw,
        costUsd,
        costSource: costUsd !== undefined ? 'official_pricing' : 'unknown',
      };

      const existingPos = byStep.get(stepIdx);
      if (existingPos !== undefined) {
        records[existingPos] = rec;
      } else {
        byStep.set(stepIdx, records.length);
        records.push(rec);
      }
    }

    if (Number.isFinite(ts)) {
      prevEventTs = ts;
    }
  });

  // Enrich with exact TTFT & duration from AGY's conversation DB when available
  if (records.length > 0 && byStep.size > 0) {
    const dbTimings = readAgyConversationStepTimings(appDataPath, convId);
    if (dbTimings.size > 0) {
      for (const [stepIdx, pos] of byStep.entries()) {
        const t = dbTimings.get(stepIdx);
        const rec = records[pos];
        if (!t || !rec) continue;
        const anchorTs = rec.endedAt ?? rec.startedAt;
        rec.durationMs = t.durationMs;
        rec.firstOutputMs = t.ttftMs;
        rec.startedAt = anchorTs;
        rec.endedAt = anchorTs + t.durationMs;
      }
    }
  }

  pruneCacheIfNeeded();
  fileParseCache.set(cacheKey, { mtimeMs: sigMtime, size: sigSize, records });
  markDiskCacheDirty();
  return records;
}

function parseCodexRolloutFile(
  filePath: string,
  instanceId: string,
  mtimeMs: number,
  size: number,
): LocalModelCallRecord[] {
  const cacheKey = `codex:${instanceId}:${filePath}`;
  const cached = fileParseCache.get(cacheKey);
  if (cached && cached.mtimeMs === mtimeMs && cached.size === size) {
    return cached.records;
  }

  const records: LocalModelCallRecord[] = [];
  if (size <= 0 || size > MAX_SINGLE_FILE_BYTES) {
    fileParseCache.set(cacheKey, { mtimeMs, size, records });
    return records;
  }

  const fileHash = crypto.createHash('sha1').update(filePath).digest('hex').slice(0, 10);
  let sessionId = path.basename(filePath, '.jsonl');
  let project = 'Codex CLI';
  let title = '';
  let currentModel = 'gpt-6.3-astra';
  let currentTier: string | null = null;
  let currentTurnId = '';
  let lastTotalKey = '';

  // Timing state mirroring Magpie's `cxRun` (`calls.go`) so delayed token_count
  // lines written after tool execution NEVER produce 25ms / 1388 tok/s artifacts.
  let lastInputTs: number | null = null;
  let answering = false;
  let askedAt: number | null = null;
  let answeredAt: number | null = null;
  let lastCallEndTs: number | null = null;

  // Pairing state between `token_usage_record` and follow-up `event_msg: token_count`
  const seenResponseIds = new Set<string>();
  let pendingUsageSig: string | null = null;
  const turnCalls = new Map<string, { count: number; firstIndex: number }>();
  let seq = 0;

  const commitCall = (opts: {
    ts: number;
    responseId?: string;
    model?: string;
    turnId?: string;
    totalIn: number;
    cachedIn: number;
    cacheWriteIn: number;
    outputTokens: number;
    isTokenUsageRecord: boolean;
  }) => {
    const uncachedIn = Math.max(0, opts.totalIn - opts.cachedIn - opts.cacheWriteIn);
    if (uncachedIn === 0 && opts.cachedIn === 0 && opts.cacheWriteIn === 0 && opts.outputTokens === 0) {
      return;
    }
    const callModel = opts.model?.trim() || currentModel;
    const turnId = opts.turnId || currentTurnId;

    // Determine exact request start & end window
    let startTs = answering && askedAt != null ? askedAt : lastInputTs;
    if (lastCallEndTs != null && (startTs == null || lastCallEndTs > startTs)) {
      startTs = lastCallEndTs;
    }
    let endTs = opts.ts;
    if (
      answering &&
      lastInputTs != null &&
      answeredAt != null &&
      lastInputTs > answeredAt &&
      answeredAt <= opts.ts
    ) {
      // Tool output arrived between the model's answer and this delayed token_count line
      endTs = answeredAt;
    }
    if (startTs != null && startTs >= endTs) {
      startTs = null;
    }

    let durationMs: number | null = null;
    if (startTs != null && endTs > startTs) {
      const delta = endTs - startTs;
      if (delta >= 300 && delta <= 600_000) {
        durationMs = delta;
      }
    }

    answering = false;
    askedAt = null;
    answeredAt = null;
    lastCallEndTs = endTs;

    const costUsd = estimateOfficialCostUsd({
      model: callModel,
      inputTokens: uncachedIn,
      outputTokens: opts.outputTokens,
      cachedTokens: opts.cachedIn,
      cacheWriteTokens: opts.cacheWriteIn,
      inputIncludesCache: false,
      serviceTier: currentTier,
    });

    seq++;
    const recIndex = records.length;
    records.push({
      id: opts.responseId
        ? `codex:${instanceId}:resp:${opts.responseId}`
        : `codex:${instanceId}:${fileHash}:${seq}`,
      source: 'codex-log',
      driverId: 'codex',
      instanceId,
      sessionId,
      title: title || `Codex 会话 ${sessionId.slice(0, 8)}`,
      project,
      model: callModel,
      canonicalModel: formatCanonicalModelName(callModel),
      status: 'completed',
      startedAt: durationMs != null ? endTs - durationMs : endTs,
      endedAt: durationMs != null ? endTs : null,
      durationMs,
      firstOutputMs: null,
      inputTokens: uncachedIn,
      outputTokens: opts.outputTokens,
      cachedTokens: opts.cachedIn,
      cacheWriteTokens: opts.cacheWriteIn,
      costUsd,
      costSource: costUsd !== undefined ? 'official_pricing' : 'unknown',
      serviceTier: currentTier,
    });

    if (turnId) {
      const tc = turnCalls.get(turnId);
      if (!tc) turnCalls.set(turnId, { count: 1, firstIndex: recIndex });
      else tc.count++;
    }
  };

  forEachJsonlLine(filePath, (line) => {
    // Fast skip irrelevant high-volume lines when possible, while preserving timing signals
    let row: Record<string, unknown>;
    try {
      row = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }

    const ts = typeof row.timestamp === 'string' ? Date.parse(row.timestamp) : NaN;
    const type = row.type;
    const payload = (row.payload && typeof row.payload === 'object' ? row.payload : null) as Record<string, unknown> | null;
    if (!payload) return;

    if (type === 'session_meta') {
      if (typeof payload.id === 'string' && payload.id.trim()) sessionId = payload.id.trim();
      if (typeof payload.cwd === 'string' && payload.cwd.trim()) project = projectNameFromCwd(payload.cwd);
    } else if (type === 'turn_context') {
      if (typeof payload.model === 'string' && payload.model.trim()) currentModel = payload.model.trim();
      if (typeof payload.turn_id === 'string' && payload.turn_id.trim()) currentTurnId = payload.turn_id.trim();
      if (typeof payload.service_tier === 'string') currentTier = payload.service_tier;
      else if (typeof payload.serviceTier === 'string') currentTier = payload.serviceTier;
      if (typeof payload.cwd === 'string' && payload.cwd.trim() && project === 'Codex CLI') {
        project = projectNameFromCwd(payload.cwd);
      }
    } else if (type === 'response_item') {
      const pType = typeof payload.type === 'string' ? payload.type : '';
      const pRole = typeof payload.role === 'string' ? payload.role : '';
      if (
        pType === 'custom_tool_call_output' ||
        pType === 'function_call_output' ||
        (pType === 'message' && pRole === 'user')
      ) {
        if (Number.isFinite(ts)) lastInputTs = ts;
        if (pRole === 'user') pendingUsageSig = null;
      } else if (
        (pType === 'message' && pRole === 'assistant') ||
        pType === 'reasoning' ||
        pType === 'function_call' ||
        pType === 'custom_tool_call' ||
        pType === 'web_search_call' ||
        pType === 'local_shell_call'
      ) {
        if (!answering) {
          answering = true;
          askedAt = lastInputTs;
        }
        if (Number.isFinite(ts)) answeredAt = ts;
      }
    } else if (type === 'token_usage_record' && Number.isFinite(ts)) {
      const usage = (payload.usage && typeof payload.usage === 'object' ? payload.usage : null) as Record<string, unknown> | null;
      if (!usage) return;
      const responseId = typeof payload.response_id === 'string' && payload.response_id.trim() ? payload.response_id.trim() : '';
      if (responseId) {
        if (seenResponseIds.has(responseId)) return;
        seenResponseIds.add(responseId);
      }
      const totalIn = Math.max(0, Number(usage.input_tokens ?? 0));
      const cr = Math.max(0, Number(usage.cached_input_tokens ?? 0));
      const cw = Math.max(0, Number(usage.cache_write_input_tokens ?? 0));
      const out = Math.max(0, Number(usage.output_tokens ?? 0));
      const recModel = typeof payload.model === 'string' && payload.model.trim() ? payload.model.trim() : currentModel;
      const recTurnId = typeof payload.turn_id === 'string' && payload.turn_id.trim() ? payload.turn_id.trim() : currentTurnId;
      pendingUsageSig = `${totalIn}:${cr}:${out}`;
      commitCall({
        ts,
        responseId: responseId || undefined,
        model: recModel,
        turnId: recTurnId,
        totalIn,
        cachedIn: cr,
        cacheWriteIn: cw,
        outputTokens: out,
        isTokenUsageRecord: true,
      });
    } else if (type === 'event_msg') {
      const pType = typeof payload.type === 'string' ? payload.type : '';
      if (pType === 'task_started') {
        if (typeof payload.turn_id === 'string' && payload.turn_id.trim()) currentTurnId = payload.turn_id.trim();
        if (Number.isFinite(ts)) lastInputTs = ts;
        answering = false;
        askedAt = null;
        answeredAt = null;
        pendingUsageSig = null;
      } else if (pType === 'user_message') {
        if (!title && typeof payload.message === 'string') {
          const clean = payload.message.replace(/\s+/g, ' ').trim();
          if (clean) title = clean.slice(0, 120);
        }
        if (Number.isFinite(ts)) lastInputTs = ts;
        pendingUsageSig = null;
      } else if (pType === 'agent_message' || pType === 'agent_reasoning') {
        if (!answering) {
          answering = true;
          askedAt = lastInputTs;
        }
        if (Number.isFinite(ts)) answeredAt = ts;
      } else if (pType === 'thread_settings_applied') {
        const settings = (payload.thread_settings && typeof payload.thread_settings === 'object'
          ? payload.thread_settings
          : null) as Record<string, unknown> | null;
        if (typeof settings?.model === 'string' && settings.model.trim()) {
          currentModel = settings.model.trim();
        }
      } else if (pType === 'task_complete') {
        const tid = typeof payload.turn_id === 'string' ? payload.turn_id : currentTurnId;
        const tc = tid ? turnCalls.get(tid) : undefined;
        const dur = Number(payload.duration_ms ?? 0);
        const ttft = Number(payload.time_to_first_token_ms ?? 0);
        if (tc && tc.count === 1 && dur > 0) {
          const rec = records[tc.firstIndex];
          if (rec) {
            const endAnchor = rec.endedAt ?? rec.startedAt;
            rec.durationMs = dur;
            rec.firstOutputMs = ttft > 0 && ttft <= dur ? ttft : null;
            rec.startedAt = endAnchor - dur;
            rec.endedAt = endAnchor;
          }
        }
      } else if (pType === 'token_count' && Number.isFinite(ts)) {
        const info = (payload.info && typeof payload.info === 'object' ? payload.info : null) as Record<string, unknown> | null;
        const lastUsage = (info?.last_token_usage && typeof info.last_token_usage === 'object'
          ? info.last_token_usage
          : null) as Record<string, unknown> | null;
        if (!lastUsage) return;

        const totalUsage = info?.total_token_usage;
        const totalKey = totalUsage ? JSON.stringify(totalUsage) : `${ts}:${JSON.stringify(lastUsage)}`;
        if (totalKey === lastTotalKey) return;
        lastTotalKey = totalKey;

        const totalIn = Math.max(0, Number(lastUsage.input_tokens ?? 0));
        const cr = Math.max(0, Number(lastUsage.cached_input_tokens ?? 0));
        const cw = Math.max(0, Number(lastUsage.cache_write_input_tokens ?? 0));
        const out = Math.max(0, Number(lastUsage.output_tokens ?? 0));

        // Skip duplicate follow-up token_count already captured by token_usage_record
        const sig = `${totalIn}:${cr}:${out}`;
        if (pendingUsageSig && pendingUsageSig === sig) {
          pendingUsageSig = null;
          return;
        }
        pendingUsageSig = null;

        commitCall({
          ts,
          totalIn,
          cachedIn: cr,
          cacheWriteIn: cw,
          outputTokens: out,
          isTokenUsageRecord: false,
        });
      }
    }
  });

  pruneCacheIfNeeded();
  fileParseCache.set(cacheKey, { mtimeMs, size, records });
  markDiskCacheDirty();
  return records;
}

function parseClaudeSessionFile(
  filePath: string,
  instanceId: string,
  mtimeMs: number,
  size: number,
): LocalModelCallRecord[] {
  const cacheKey = `claude:${instanceId}:${filePath}`;
  const cached = fileParseCache.get(cacheKey);
  if (cached && cached.mtimeMs === mtimeMs && cached.size === size) {
    return cached.records;
  }

  const records: LocalModelCallRecord[] = [];
  if (size <= 0 || size > MAX_SINGLE_FILE_BYTES) {
    fileParseCache.set(cacheKey, { mtimeMs, size, records });
    return records;
  }

  const sessionId = path.basename(filePath, '.jsonl');
  const seenMsgIds = new Set<string>();
  let project = 'Claude Code';
  let title = '';
  let lastTs: number | null = null;
  let seq = 0;

  forEachJsonlLine(filePath, (line) => {
    let row: Record<string, unknown>;
    try {
      row = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }

    const ts = typeof row.timestamp === 'string' ? Date.parse(row.timestamp) : NaN;
    if (typeof row.cwd === 'string' && row.cwd.trim() && project === 'Claude Code') {
      project = projectNameFromCwd(row.cwd);
    }
    const msg = (row.message && typeof row.message === 'object' ? row.message : null) as Record<string, unknown> | null;
    if (!title && row.type === 'user' && msg) {
      const rawContent = msg.content;
      const text = typeof rawContent === 'string' ? rawContent : '';
      if (text.trim()) title = text.replace(/\s+/g, ' ').trim().slice(0, 120);
    }

    const usage = (msg?.usage && typeof msg.usage === 'object' ? msg.usage : row.usage && typeof row.usage === 'object' ? row.usage : null) as Record<string, unknown> | null;
    if (usage && Number.isFinite(ts)) {
      const msgKey =
        (typeof msg?.id === 'string' && msg.id) ||
        (typeof row.requestId === 'string' && row.requestId) ||
        `${ts}:${seq + 1}`;
      if (seenMsgIds.has(msgKey)) return;
      seenMsgIds.add(msgKey);

      const inp = Math.max(0, Number(usage.input_tokens ?? 0));
      const out = Math.max(0, Number(usage.output_tokens ?? 0));
      const cr = Math.max(0, Number(usage.cache_read_input_tokens ?? 0));
      const cw = Math.max(0, Number(usage.cache_creation_input_tokens ?? 0));
      if (inp === 0 && out === 0 && cr === 0 && cw === 0) return;

      const rawModel = typeof msg?.model === 'string' && msg.model.trim() ? msg.model.trim() : 'claude-sonnet';
      let durationMs: number | null = null;
      if (lastTs !== null && ts > lastTs) {
        const delta = ts - lastTs;
        if (delta >= 300 && delta <= 180_000) durationMs = delta;
      }

      const costUsd = estimateOfficialCostUsd({
        model: rawModel,
        inputTokens: inp,
        outputTokens: out,
        cachedTokens: cr,
        cacheWriteTokens: cw,
        inputIncludesCache: false,
      });

      seq++;
      records.push({
        id: `claude:${instanceId}:${sessionId}:${seq}`,
        source: 'claude-log',
        driverId: 'claude',
        instanceId,
        sessionId,
        title: title || `Claude 会话 ${sessionId.slice(0, 8)}`,
        project,
        model: rawModel,
        canonicalModel: formatCanonicalModelName(rawModel),
        status: 'completed',
        startedAt: durationMs != null ? ts - durationMs : ts,
        endedAt: durationMs != null ? ts : null,
        durationMs,
        firstOutputMs: null,
        inputTokens: inp,
        outputTokens: out,
        cachedTokens: cr,
        cacheWriteTokens: cw,
        costUsd,
        costSource: costUsd !== undefined ? 'official_pricing' : 'unknown',
      });
    }

    if (Number.isFinite(ts)) lastTs = ts;
  });

  pruneCacheIfNeeded();
  fileParseCache.set(cacheKey, { mtimeMs, size, records });
  markDiskCacheDirty();
  return records;
}

function scanAgyBrainDir(
  appDataPath: string,
  instanceId: string,
  sinceMs: number,
  out: LocalModelCallRecord[],
) {
  const brainDir = path.join(appDataPath, 'brain');
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(brainDir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const ent of entries) {
    if (!ent.isDirectory()) continue;
    const logsDir = path.join(brainDir, ent.name, '.system_generated', 'logs');
    const fullTf = path.join(logsDir, 'transcript_full.jsonl');
    const compactTf = path.join(logsDir, 'transcript.jsonl');
    let tf = fullTf;
    let stat: fs.Stats | null = null;
    try {
      stat = fs.statSync(fullTf);
    } catch {
      tf = compactTf;
      try {
        stat = fs.statSync(compactTf);
      } catch {
        continue;
      }
    }
    if (!stat || !stat.isFile() || (sinceMs > 0 && stat.mtimeMs < sinceMs)) continue;
    const rows = parseAgyTranscriptFile(tf, appDataPath, ent.name, instanceId, stat.mtimeMs, stat.size);
    for (const r of rows) {
      if (r.startedAt >= sinceMs || (r.endedAt != null && r.endedAt >= sinceMs)) {
        out.push(r);
      }
    }
  }
}

function scanJsonlTree(
  rootDir: string,
  sinceMs: number,
  maxDepth: number,
  onFile: (fullPath: string, stat: fs.Stats) => void,
) {
  const walk = (dir: string, depth: number) => {
    if (depth > maxDepth) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        walk(full, depth + 1);
      } else if (ent.isFile() && ent.name.endsWith('.jsonl')) {
        let stat: fs.Stats;
        try {
          stat = fs.statSync(full);
        } catch {
          continue;
        }
        if (sinceMs > 0 && stat.mtimeMs < sinceMs) continue;
        onFile(full, stat);
      }
    }
  };
  walk(rootDir, 0);
}

/**
 * Scans all configured & default local CLI log directories (AGY, Codex, Claude)
 * and returns normalized per-request model usage records with official API cost estimates.
 */
export function scanLocalModelCalls(
  sources: LocalLogSourceSpec,
  opts?: { sinceMs?: number; limit?: number },
): LocalModelCallRecord[] {
  ensureDiskCacheLoaded();
  const sinceMs = opts?.sinceMs ?? 0;
  const out: LocalModelCallRecord[] = [];

  // 1. AGY (deduplicate by canonical appDataPath)
  const seenAgy = new Set<string>();
  const discoveredProfileRoots: Array<{ instanceId: string; appDataPath: string }> = [];
  const hmDataDir = process.env.HARNESSMATE_DATA_DIR?.trim() || path.join(os.homedir(), '.harnessmate-desktop');
  const agyProfilesDir = path.join(hmDataDir, 'agy-profiles');
  try {
    for (const ent of fs.readdirSync(agyProfilesDir, { withFileTypes: true })) {
      if (!ent.isDirectory() || ent.name.startsWith('_')) continue;
      for (const sub of ['antigravity-cli', 'antigravity']) {
        const candidate = path.join(agyProfilesDir, ent.name, '.gemini', sub);
        if (fs.existsSync(path.join(candidate, 'brain'))) {
          discoveredProfileRoots.push({ instanceId: `agy-${ent.name.slice(0, 8)}`, appDataPath: candidate });
        }
      }
    }
  } catch {
    // ignore missing profiles dir
  }
  const agyCandidates = [
    ...sources.agyRoots,
    ...discoveredProfileRoots,
    { instanceId: 'agy', appDataPath: path.join(os.homedir(), '.gemini', 'antigravity-cli') },
    { instanceId: 'agy-desktop', appDataPath: path.join(os.homedir(), '.gemini', 'antigravity') },
  ];
  for (const item of agyCandidates) {
    if (!item.appDataPath) continue;
    const key = normalizePathKey(item.appDataPath);
    if (seenAgy.has(key)) continue;
    seenAgy.add(key);
    scanAgyBrainDir(item.appDataPath, item.instanceId, sinceMs, out);
  }

  // 2. Codex (deduplicate by canonical sessions/archived_sessions dir + discover multi-profile homes)
  const seenCodex = new Set<string>();
  const discoveredCodexProfiles: Array<{ instanceId: string; codexHome: string }> = [];
  const codexProfilesDir = path.join(hmDataDir, 'codex-profiles');
  try {
    for (const ent of fs.readdirSync(codexProfilesDir, { withFileTypes: true })) {
      if (!ent.isDirectory() || ent.name.startsWith('_')) continue;
      discoveredCodexProfiles.push({
        instanceId: `codex-${ent.name.slice(0, 8)}`,
        codexHome: path.join(codexProfilesDir, ent.name),
      });
    }
  } catch {
    // ignore missing codex-profiles dir
  }
  const defaultCodexHome = process.env.CODEX_HOME?.trim() || path.join(os.homedir(), '.codex');
  const codexCandidates = [
    ...sources.codexHomes,
    ...discoveredCodexProfiles,
    { instanceId: 'codex', codexHome: defaultCodexHome },
    { instanceId: 'codex', codexHome: path.join(os.homedir(), '.codex') },
  ];
  for (const item of codexCandidates) {
    if (!item.codexHome) continue;
    for (const sub of ['sessions', 'archived_sessions']) {
      const sessionsDir = path.join(item.codexHome, sub);
      const key = normalizePathKey(sessionsDir);
      if (seenCodex.has(key)) continue;
      seenCodex.add(key);
      scanJsonlTree(sessionsDir, sinceMs, 5, (fullPath, stat) => {
        const rows = parseCodexRolloutFile(fullPath, item.instanceId, stat.mtimeMs, stat.size);
        for (const r of rows) {
          if (r.startedAt >= sinceMs || (r.endedAt != null && r.endedAt >= sinceMs)) {
            out.push(r);
          }
        }
      });
    }
  }

  // 3. Claude Code (deduplicate by canonical projects dir)
  const seenClaude = new Set<string>();
  const defaultClaudeDir = process.env.CLAUDE_CONFIG_DIR?.trim() || path.join(os.homedir(), '.claude');
  const claudeCandidates = [
    ...sources.claudeHomes,
    { instanceId: 'claude', configDir: defaultClaudeDir },
    { instanceId: 'claude', configDir: path.join(os.homedir(), '.claude') },
  ];
  for (const item of claudeCandidates) {
    if (!item.configDir) continue;
    const projectsDir = path.join(item.configDir, 'projects');
    const key = normalizePathKey(projectsDir);
    if (seenClaude.has(key)) continue;
    seenClaude.add(key);
    scanJsonlTree(projectsDir, sinceMs, 4, (fullPath, stat) => {
      const rows = parseClaudeSessionFile(fullPath, item.instanceId, stat.mtimeMs, stat.size);
      for (const r of rows) {
        if (r.startedAt >= sinceMs || (r.endedAt != null && r.endedAt >= sinceMs)) {
          out.push(r);
        }
      }
    });
  }

  const deduped: LocalModelCallRecord[] = [];
  const seenIds = new Set<string>();
  for (const r of out) {
    if (seenIds.has(r.id)) continue;
    seenIds.add(r.id);
    deduped.push(r);
  }

  deduped.sort((a, b) => b.startedAt - a.startedAt);
  if (opts?.limit && opts.limit > 0 && deduped.length > opts.limit) {
    return deduped.slice(0, opts.limit);
  }
  return deduped;
}

export interface AgyLocalUsageSummary {
  lifetimeTokens: number;
  peakDailyTokens: number;
  currentStreakDays: number;
  longestStreakDays: number;
  dailyBuckets: DailyTokenBucket[];
  localInputTokens: number;
  localOutputTokens: number;
  localCachedTokens: number;
  localCostUsd: number;
  callCount: number;
}

/**
 * Summarizes all local AGY transcript.jsonl model calls under a single AGY `appDataPath`.
 */
export function summarizeAgyLocalTranscripts(appDataPath: string, instanceId = 'agy'): AgyLocalUsageSummary {
  const calls: LocalModelCallRecord[] = [];
  scanAgyBrainDir(appDataPath, instanceId, 0, calls);

  let lifetimeTokens = 0;
  let localInputTokens = 0;
  let localOutputTokens = 0;
  let localCachedTokens = 0;
  let localCostUsd = 0;
  const byDay = new Map<string, number>();

  for (const c of calls) {
    const total = c.inputTokens + c.outputTokens + c.cachedTokens + c.cacheWriteTokens;
    lifetimeTokens += total;
    localInputTokens += c.inputTokens;
    localOutputTokens += c.outputTokens;
    localCachedTokens += c.cachedTokens;
    if (c.costUsd) localCostUsd += c.costUsd;
    const d = localUsageDay(c.startedAt);
    byDay.set(d, (byDay.get(d) ?? 0) + total);
  }

  const sortedDays = [...byDay.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  let peakDailyTokens = 0;
  let longestStreakDays = 0;
  let streak = 0;
  let prevDayMs: number | null = null;

  for (const [dateStr, tokens] of sortedDays) {
    if (tokens > peakDailyTokens) peakDailyTokens = tokens;
    const dayMs = Date.parse(`${dateStr}T00:00:00Z`);
    if (prevDayMs !== null && Math.round((dayMs - prevDayMs) / 86_400_000) === 1) {
      streak++;
    } else {
      streak = 1;
    }
    if (streak > longestStreakDays) longestStreakDays = streak;
    prevDayMs = dayMs;
  }

  // Current streak: consecutive days ending today or yesterday
  const todayStr = localUsageDay(Date.now());
  const yesterdayStr = localUsageDay(Date.now() - 86_400_000);
  let currentStreakDays = 0;
  const lastDay = sortedDays.at(-1)?.[0];
  if (lastDay === todayStr || lastDay === yesterdayStr) {
    currentStreakDays = streak;
  }

  const dailyBuckets: DailyTokenBucket[] = sortedDays.slice(-90).map(([date, tokens]) => ({ date, tokens }));
  return {
    lifetimeTokens,
    peakDailyTokens,
    currentStreakDays,
    longestStreakDays,
    dailyBuckets,
    localInputTokens,
    localOutputTokens,
    localCachedTokens,
    localCostUsd: Number(localCostUsd.toFixed(6)),
    callCount: calls.length,
  };
}

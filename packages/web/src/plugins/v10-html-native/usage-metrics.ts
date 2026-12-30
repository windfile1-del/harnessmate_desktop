import type { SessionUsageLogDto } from '@harnessmate/plugin-api';

export interface Row extends SessionUsageLogDto {
  /** Normalized display model name (e.g. "GPT-6.3 Astra", "Gemini 4 Neon") */
  canonicalModel?: string;
  /** True when `usage.inputTokens` holds uncached input only (local log scanner format) */
  inputExcludesCache?: boolean;
  /** Origin of this record when loaded from `/routes/calls` */
  callSource?: 'agy-log' | 'codex-log' | 'claude-log' | 'hm-run';
  /** How costUsd was determined */
  costSource?: 'official_pricing' | 'reported' | 'unknown';
}

export type Metric = 'Token' | '费用' | '运行次数' | '输出' | '速度';
export const statusNames = {
  completed: '成功',
  failed: '失败',
  cancelled: '已取消',
  running: '运行中',
  interrupted: '中断',
};

export const compact = (n: number) =>
  new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: n >= 1_000_000 ? 1 : 1 }).format(n);

export const money = (n: number | undefined) =>
  n == null
    ? '—'
    : n > 0 && n < 0.0001
      ? '<$0.0001'
      : '$' + n.toLocaleString('en', { minimumFractionDigits: 2, maximumFractionDigits: n >= 1 ? 2 : 4 });

export const seconds = (ms: number | null) =>
  ms == null ? '—' : ms < 1000 ? Math.round(ms) + ' ms' : (ms / 1000).toFixed(1) + ' 秒';

export const day = (date: Date) =>
  [date.getFullYear(), String(date.getMonth() + 1).padStart(2, '0'), String(date.getDate()).padStart(2, '0')].join('-');

export const shift = (date: Date, n: number) =>
  new Date(date.getFullYear(), date.getMonth(), date.getDate() + n);

export const duration = (r: Row) =>
  r.endedAt != null && r.endedAt > r.startedAt ? r.endedAt - r.startedAt : null;

export function canonicalizeModelName(rawModel?: string | null): string {
  if (!rawModel || typeof rawModel !== 'string') return '未报告';
  let s = rawModel.trim();
  if (!s) return '未报告';
  const slash = s.lastIndexOf('/');
  if (slash >= 0 && slash < s.length - 1) s = s.slice(slash + 1).trim();
  s = s.replace(/\s*\((?:low|medium|high|xhigh|max|ultra|minimal|none|disabled)\)\s*$/i, '').trim();
  const norm = s.replace(/\s+/g, '-').replace(/[-_](?:xhigh|high|medium|low|minimal|max|ultra)$/i, '').toLowerCase();
  if (norm === 'gpt-6.3-astra') return 'GPT-6.3 Astra';
  if (norm === 'gpt-6.2-astra') return 'GPT-6.2 Astra';
  if (norm === 'gpt-6-astra') return 'GPT-6 Astra';
  if (norm === 'gpt-6-luna') return 'GPT-6 Luna';
  if (norm === 'gpt-6-sol') return 'GPT-6 Sol';
  if (norm === 'gpt-6.2-sol') return 'GPT-6.2 Sol';
  if (norm === 'gemini-4-neon') return 'Gemini 4 Neon';
  if (norm === 'gemini-helium' || norm === 'gemini-4-helium') return 'Gemini Helium';
  if (norm === 'gemini-4-carbon' || norm === 'gemini-carbon') return 'Gemini 4 Carbon';
  if (norm === 'gemini-4-hydrogen') return 'Gemini 4 Hydrogen';
  if (norm === 'gemini-4-argon') return 'Gemini 4 Argon';
  return norm || '未报告';
}

export const model = (r: Row) => canonicalizeModelName(r.canonicalModel || r.actualModel || r.model);

export const cached = (r: Row) => r.usage?.cachedTokens ?? r.usage?.cacheReadTokens;

export const uncachedInput = (r: Row) => {
  if (!r.usage) return 0;
  if (r.inputExcludesCache || r.driverId === 'claude') return r.usage.inputTokens;
  const c = cached(r) ?? 0;
  return Math.max(0, r.usage.inputTokens - c);
};

export const tokens = (r: Row) => {
  if (!r.usage) return 0;
  if (r.inputExcludesCache) {
    return r.usage.inputTokens + r.usage.outputTokens + (cached(r) ?? 0);
  }
  return r.usage.inputTokens + r.usage.outputTokens;
};

function generationMs(r: Row): number | null {
  const d = duration(r);
  if (d == null || d < 250) return null;
  // For local log calls with real TTFT (e.g. AGY DB / single-call Codex turns),
  // output speed is tokens/sec AFTER the first token, matching Magpie.
  if (r.callSource && r.firstOutputMs != null && r.firstOutputMs > 0 && d > r.firstOutputMs + 250) {
    return d - r.firstOutputMs;
  }
  return d;
}

export const speed = (r: Row) => {
  const ms = generationMs(r);
  const out = r.usage?.outputTokens ?? 0;
  if (!ms || out <= 0) return null;
  if (r.callSource && out < 5) return null;
  return (out * 1000) / ms;
};

export const value = (r: Row, m: Metric) =>
  m === 'Token'
    ? tokens(r)
    : m === '费用'
      ? (r.usage?.costUsd ?? 0)
      : m === '输出'
        ? (r.usage?.outputTokens ?? 0)
        : m === '速度'
          ? (speed(r) ?? 0)
          : 1;

export const format = (n: number, m: Metric) =>
  m === '费用' ? money(n) : m === '速度' ? `${Math.round(n)} token/秒` : compact(n);

export function bounds(range: string, from: string, to: string, now: Date) {
  const start =
    range === '全部'
      ? 0
      : range === '24 小时'
        ? +now - 86_400_000
        : range === '自定义'
          ? from
            ? +new Date(from + 'T00:00:00')
            : 0
          : +shift(now, 1 - (parseInt(range) || 1));
  const end = range === '自定义' && to ? +shift(new Date(to + 'T00:00:00'), 1) : +now + 1;
  return { start, end };
}

export function summarize(rows: Row[]) {
  let input = 0;
  let uncached = 0;
  let output = 0;
  let totalAll = 0;
  let cache = 0;
  let cacheBase = 0;
  let failed = 0;
  let cancelled = 0;
  let cost = 0;
  let priced = 0;
  let reported = 0;
  let first = 0;
  let firstCount = 0;
  let ms = 0;
  let count = 0;
  let generated = 0;
  let timed = 0;
  let timedCount = 0;

  for (const r of rows) {
    if (r.status === 'failed' || r.status === 'interrupted') failed++;
    if (r.status === 'cancelled') cancelled++;
    if (r.usage) {
      reported++;
      input += r.usage.inputTokens;
      uncached += uncachedInput(r);
      output += r.usage.outputTokens;
      totalAll += tokens(r);
      const c = cached(r);
      if (c != null) {
        cache += c;
        cacheBase +=
          r.inputExcludesCache || r.driverId === 'claude'
            ? r.usage.inputTokens + c
            : Math.max(r.usage.inputTokens, c);
      }
      if (r.usage.costUsd != null) {
        cost += r.usage.costUsd;
        priced++;
      }
    }
    if (r.firstOutputMs != null && r.firstOutputMs >= 0) {
      first += r.firstOutputMs;
      firstCount++;
    }
    const d = duration(r);
    if (d != null) {
      ms += d;
      count++;
    }
    const gen = generationMs(r);
    if (gen && r.usage?.outputTokens && (!r.callSource || r.usage.outputTokens >= 5)) {
      timed += gen;
      generated += r.usage.outputTokens;
      timedCount++;
    }
  }

  const hitPercent = cacheBase > 0 ? (100 * cache) / cacheBase : null;
  const successRate = rows.length > 0 ? ((rows.length - failed) / rows.length) * 100 : null;
  const speedNum = timed > 0 ? (generated * 1000) / timed : null;

  return {
    input,
    uncachedInput: uncached,
    output,
    totalTokens: totalAll,
    cache: cacheBase ? cache : null,
    hitPercent,
    hit: hitPercent != null ? hitPercent.toFixed(1) + '%' : '—',
    failed,
    cancelled,
    successRate,
    cost: priced ? cost : undefined,
    unpriced: rows.length - priced,
    reported,
    first: firstCount ? first / firstCount : null,
    firstCount,
    avg: count ? ms / count : null,
    ms,
    timedCount,
    speedNum,
    speed: speedNum != null ? speedNum.toFixed(1) : '—',
  };
}

export function group(rows: Row[], key: (r: Row) => string) {
  const groups = new Map<string, Row[]>();
  for (const r of rows) {
    const name = key(r);
    const list = groups.get(name);
    if (list) list.push(r);
    else groups.set(name, [r]);
  }
  return [...groups];
}

export function exportLog(rows: Row[], csv: boolean) {
  const records = rows.map((r) => ({
    时间: new Date(r.startedAt).toISOString(),
    项目: r.project,
    会话: r.title,
    会话ID: r.sessionId,
    运行ID: r.runId,
    引擎: r.driverId,
    实例: r.instanceId,
    请求模型: r.model,
    实际模型: r.actualModel,
    归并模型: model(r),
    状态: statusNames[r.status],
    失败类型: r.failureClass,
    输入: r.usage?.inputTokens,
    输出: r.usage?.outputTokens,
    缓存: cached(r),
    总Token: tokens(r),
    美元: r.usage?.costUsd,
    首段毫秒: r.firstOutputMs,
    耗时毫秒: duration(r),
    用量来源: r.callSource ?? r.usageSource,
    工具: r.tools.map(([k, n]) => k + ' × ' + n).join(' / '),
  }));
  if (!csv) return JSON.stringify(records, null, 2);
  function cell(v: unknown) {
    const s = String(v ?? '');
    return '"' + (/^\s*[=+@-]|^[\t\r\n]/.test(s) ? "'" : '') + s.replaceAll('"', '""') + '"';
  }
  return (
    '\ufeff' +
    [
      Object.keys(records[0] ?? {}).join(','),
      ...records.map((r) => Object.values(r).map(cell).join(',')),
    ].join('\r\n')
  );
}

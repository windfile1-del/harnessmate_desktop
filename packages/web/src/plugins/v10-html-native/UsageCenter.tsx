import { useEffect, useMemo, useState } from 'react';
import type { HarnessAccountUsage } from '@harnessmate/protocol';
import type { DeskApi, DeskApp } from './desk-types';
import { PolicyEditor } from './Failover';
import { GatewayHub } from './GatewayHub';
import { downloadBlob } from './SessionExtras';
import { UsageAccounts } from './UsageAccounts';
import { DailyHeatmap, UsageCharts } from './UsageCharts';
import {
  bounds,
  cached,
  compact,
  day,
  duration,
  exportLog,
  group,
  model,
  money,
  seconds,
  shift,
  speed,
  statusNames,
  summarize,
  tokens,
  uncachedInput,
  type Row,
} from './usage-metrics';
import usageCss from './usage-center.css?inline';

type Page = { rows: Row[]; available: boolean; next: { source: number; before?: number } | null };

interface LocalModelCallDto {
  id: string;
  source: 'agy-log' | 'codex-log' | 'claude-log' | 'hm-run';
  sourceKind: 'local_log' | 'hm_run';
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
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  cacheWriteTokens: number;
  costUsd?: number;
  costSource: 'official_pricing' | 'reported' | 'unknown';
  tools?: Array<[string, number]>;
}

interface CallsResponse {
  calls: LocalModelCallDto[];
  sources: { agy: number; codex: number; claude: number; hm: number; gateway?: number };
  generatedAt: number;
}

const SOURCE_LABELS: Record<string, string> = {
  'agy-log': 'AGY 本机日志',
  'codex-log': 'Codex 本机日志',
  'claude-log': 'Claude 本机日志',
  'hm-run': 'HarnessMate 运行',
};

export async function readLog(api: DeskApi, signal: AbortSignal, limit: number) {
  const selection = await api.get<{ status: string; instanceId: string }>(
    '/api/v1/plugins/services/resolve?contract=harness.usage.v1',
    signal,
  );
  if (selection.status !== 'ready' || !selection.instanceId) throw Error('请先启用并绑定用量插件');
  const url = '/api/v1/plugin-instances/' + encodeURIComponent(selection.instanceId) + '/routes/log';
  const rows: Row[] = [];
  let cursor: Page['next'] = null;
  let partial = false;
  const seen = new Set<string>();
  do {
    const path =
      url + (cursor ? '?source=' + cursor.source + (cursor.before ? '&before=' + cursor.before : '') : '');
    if (seen.has(path)) throw Error('日志分页游标异常');
    seen.add(path);
    const page: Page = await api.get<Page>(path, signal);
    signal.throwIfAborted();
    if (!page.available) partial = true;
    rows.push(...page.rows);
    cursor = page.next;
  } while (cursor && rows.length < limit);
  return { rows: rows.sort((a, b) => b.startedAt - a.startedAt), more: Boolean(cursor), partial };
}

function mapCallToRow(c: LocalModelCallDto): Row {
  return {
    runId: c.id,
    sessionId: c.sessionId,
    turnId: c.id,
    instanceId: c.instanceId,
    driverId: c.driverId,
    workspaceId: '',
    project: c.project,
    title: c.title,
    model: c.model,
    actualModel: c.model,
    canonicalModel: c.canonicalModel,
    status: c.status,
    failureClass: null,
    startedAt: c.startedAt,
    endedAt: c.endedAt,
    firstOutputMs: c.firstOutputMs,
    tools: c.tools ?? [],
    usageSource: c.sourceKind === 'local_log' ? 'local-history' : 'run',
    callSource: c.source,
    costSource: c.costSource,
    inputExcludesCache: true,
    usage: {
      inputTokens: c.inputTokens,
      outputTokens: c.outputTokens,
      cachedTokens: c.cachedTokens,
      ...(c.costUsd != null ? { costUsd: c.costUsd } : {}),
    },
  };
}

async function readUnifiedCalls(
  api: DeskApi,
  signal: AbortSignal,
  limit: number,
  force = false,
): Promise<{
  rows: Row[];
  more: boolean;
  partial: boolean;
  sources?: CallsResponse['sources'];
  fromLocalLogs: boolean;
}> {
  const selection = await api.get<{ status: string; instanceId: string }>(
    '/api/v1/plugins/services/resolve?contract=harness.usage.v1',
    signal,
  );
  if (selection.status !== 'ready' || !selection.instanceId) throw Error('请先启用并绑定用量插件');
  const callsUrl =
    '/api/v1/plugin-instances/' +
    encodeURIComponent(selection.instanceId) +
    '/routes/calls?limit=' +
    encodeURIComponent(String(limit)) +
    (force ? '&force=1' : '');
  try {
    const res = await api.get<CallsResponse>(callsUrl, signal);
    signal.throwIfAborted();
    if (Array.isArray(res?.calls)) {
      return {
        rows: res.calls.map(mapCallToRow),
        more: res.calls.length >= limit,
        partial: false,
        sources: res.sources,
        fromLocalLogs: true,
      };
    }
  } catch (err) {
    if (signal.aborted) throw err;
    // Fallback to legacy `/routes/log` when running against an older usage plugin
  }
  const fallback = await readLog(api, signal, limit);
  return { ...fallback, fromLocalLogs: false };
}

const size = 30;
function LogTable({ app, rows, sessions }: { app: DeskApp; rows: Row[]; sessions: boolean }) {
  const [page, setPage] = useState(0);
  const groups = sessions
    ? group(rows, (r) => r.sessionId).sort(
        (a, b) => b[1].reduce((n, r) => n + tokens(r), 0) - a[1].reduce((n, r) => n + tokens(r), 0),
      )
    : null;
  const count = groups?.length ?? rows.length;
  const pages = Math.max(1, Math.ceil(count / size));
  const index = Math.min(page, pages - 1);
  const offset = index * size;
  const headings = sessions
    ? ['会话', '项目', '最近调用', '请求数', '总 Token', '未命中输入', '输出', '缓存读取', '费用', '累计耗时']
    : [
        '时间',
        '会话 / 来源',
        '引擎 / 实例',
        '模型',
        '输入',
        '输出',
        '缓存读取',
        '费用',
        '耗时',
        'Token/秒',
        '状态',
      ];
  return (
    <section className="uc-box">
      <div className="uc-row">
        <strong>
          {sessions ? '会话排行' : '调用明细'} · {count.toLocaleString()}
        </strong>
        <span className="uc-push" />
        <button disabled={!index} onClick={() => setPage(index - 1)}>
          上一页
        </button>
        {index + 1} / {pages}
        <button disabled={index + 1 >= pages} onClick={() => setPage(index + 1)}>
          下一页
        </button>
      </div>
      <div className="uc-scroll">
        <table>
          <thead>
            <tr>
              {headings.map((t) => (
                <th key={t}>{t}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {groups
              ? groups.slice(offset, offset + size).map(([id, list]) => {
                  const s = summarize(list);
                  const r = list[0]!;
                  const isHmSession = app.sessions.some((sess) => sess.id === id);
                  return (
                    <tr key={id}>
                      <td>
                        {isHmSession ? (
                          <button onClick={() => app.openSession(id)}>{r.title || id}</button>
                        ) : (
                          <span title={r.title || id}>{r.title || id}</span>
                        )}
                      </td>
                      <td>{r.project}</td>
                      <td>{new Date(r.startedAt).toLocaleString()}</td>
                      <td>{list.length}</td>
                      <td>{s.reported ? compact(s.totalTokens) : '—'}</td>
                      <td>{s.reported ? compact(s.uncachedInput) : '—'}</td>
                      <td>{s.reported ? compact(s.output) : '—'}</td>
                      <td>{s.cache == null ? '—' : compact(s.cache)}</td>
                      <td>{money(s.cost)}</td>
                      <td>{seconds(s.ms)}</td>
                    </tr>
                  );
                })
              : rows.slice(offset, offset + size).map((r) => {
                  const isHmSession = app.sessions.some((sess) => sess.id === r.sessionId);
                  return (
                    <tr key={r.runId}>
                      <td>
                        {new Date(r.startedAt).toLocaleString()}
                        <small>
                          {r.callSource
                            ? SOURCE_LABELS[r.callSource] ?? r.callSource
                            : r.usageSource === 'local-history'
                              ? '本机生成记录'
                              : r.usageSource === 'difference'
                                ? '历史差分'
                                : r.usageSource === 'unknown'
                                  ? '用量未知'
                                  : ''}
                        </small>
                      </td>
                      <td>
                        {isHmSession ? (
                          <button onClick={() => app.openSession(r.sessionId, r.turnId)} title={r.title}>
                            {r.title || r.sessionId}
                          </button>
                        ) : (
                          <span title={r.title || r.sessionId}>{(r.title || r.sessionId).slice(0, 48)}</span>
                        )}
                        <small>{r.project}</small>
                      </td>
                      <td>
                        {r.driverId}
                        <small>{r.instanceId}</small>
                      </td>
                      <td>
                        {model(r)}
                        {r.model && r.model !== model(r) && <small>{r.model}</small>}
                      </td>
                      <td>{uncachedInput(r).toLocaleString()}</td>
                      <td>{r.usage?.outputTokens.toLocaleString() ?? '—'}</td>
                      <td>{cached(r)?.toLocaleString() ?? '—'}</td>
                      <td>{money(r.usage?.costUsd)}</td>
                      <td>{seconds(duration(r))}</td>
                      <td>{speed(r) != null ? Math.round(speed(r)!) : '—'}</td>
                      <td className={r.status === 'failed' || r.status === 'interrupted' ? 'uc-warn' : ''}>
                        {statusNames[r.status]}
                        <small>{r.failureClass}</small>
                      </td>
                    </tr>
                  );
                })}
          </tbody>
        </table>
      </div>
    </section>
  );
}

const tabs = ['概览', '网关与供应商', '账号管理', '调用日志', '会话分析', '接力策略'];
const ranges = ['今天', '24 小时', '7 天', '30 天', '90 天', '全部', '自定义'];

// Module-level stale-while-revalidate cache so re-opening Usage Center renders instantaneously (0ms).
type UsageLogState = {
  rows: Row[];
  partial: boolean;
  more: boolean;
  sources?: CallsResponse['sources'];
  fromLocalLogs: boolean;
};
let cachedUsageCenter: {
  api: DeskApi;
  accounts: HarnessAccountUsage[];
  log: UsageLogState;
  fetchedAt: number;
  limit: number;
} | null = null;
const CLIENT_FRESH_MS = 25_000;

export function UsageCenter({ app }: { app: DeskApp }) {
  const initialCache = cachedUsageCenter?.api === app.api ? cachedUsageCenter : null;
  const [tab, setTab] = useState('概览');
  const [accounts, setAccounts] = useState<HarnessAccountUsage[]>(() => initialCache?.accounts ?? []);
  const [log, setLog] = useState<UsageLogState>(
    () => initialCache?.log ?? { rows: [], partial: false, more: false, fromLocalLogs: false },
  );
  const [accountError, setAccountError] = useState('');
  const [logError, setLogError] = useState('');
  const [refresh, setRefresh] = useState({ force: false, seq: 0 });
  const [interval, setIntervalSeconds] = useState(0);
  const [limit, setLimit] = useState(25_000);
  const [busy, setBusy] = useState(false);
  const [range, setRange] = useState('24 小时');
  const [from, setFrom] = useState(day(shift(new Date(), -6)));
  const [to, setTo] = useState(day(new Date()));
  const [query, setQuery] = useState('');
  const [filters, setFilters] = useState<Record<string, string>>({});
  const reload = () => setRefresh((r) => ({ force: true, seq: r.seq + 1 }));

  useEffect(() => {
    const activeCache = cachedUsageCenter?.api === app.api ? cachedUsageCenter : null;
    // Skip redundant network fetch on mount if client cache is still fresh (< 25s) and same limit.
    if (
      !refresh.force &&
      refresh.seq === 0 &&
      activeCache &&
      activeCache.limit >= limit &&
      activeCache.log.rows.length > 0 &&
      Date.now() - activeCache.fetchedAt < CLIENT_FRESH_MS
    ) {
      return;
    }
    const ctl = new AbortController();
    const signal = ctl.signal;
    setBusy(true);
    let nextAccounts = activeCache?.accounts ?? [];
    let nextLog = activeCache?.log ?? { rows: [], partial: false, more: false, fromLocalLogs: false };
    const accountTask = app.api
      .invoke<HarnessAccountUsage[]>('harness.usage.v1', 'listAccounts', [{ forceRefresh: refresh.force }], {
        signal,
      })
      .then((a) => {
        if (!signal.aborted) {
          nextAccounts = a;
          setAccounts(a);
          setAccountError('');
        }
      })
      .catch(() => {
        if (!signal.aborted) setAccountError('无法更新额度，请检查用量插件。已有记录可能过期。');
      });
    const logTask = readUnifiedCalls(app.api, signal, limit, refresh.force)
      .then((value) => {
        if (!signal.aborted) {
          nextLog = value;
          setLog(value);
          setLogError('');
        }
      })
      .catch(() => {
        if (!signal.aborted) setLogError('本机调用日志加载失败，请检查插件和连接。已有记录可能过期。');
      });
    void Promise.all([accountTask, logTask]).finally(() => {
      if (!signal.aborted) {
        if (nextLog.rows.length > 0 || nextAccounts.length > 0) {
          cachedUsageCenter = { api: app.api, accounts: nextAccounts, log: nextLog, fetchedAt: Date.now(), limit };
        }
        setBusy(false);
      }
    });
    return () => ctl.abort();
  }, [refresh, app.api, limit]);

  useEffect(() => {
    if (!interval || busy || !app.connected) return;
    const timer = setInterval(() => {
      if (!document.hidden) setRefresh((r) => ({ force: false, seq: r.seq + 1 }));
    }, interval * 1000);
    return () => clearInterval(timer);
  }, [interval, busy, app.connected]);

  const { start, end } = useMemo(() => bounds(range, from, to, new Date()), [range, from, to, log.rows.length]);
  const fields: Record<string, (r: Row) => string> = useMemo(
    () => ({
      来源: (r) => (r.callSource ? SOURCE_LABELS[r.callSource] ?? r.callSource : 'HarnessMate 运行'),
      引擎: (r) => r.driverId,
      实例: (r) => r.instanceId,
      模型: model,
      项目: (r) => r.project,
      状态: (r) => statusNames[r.status],
    }),
    [],
  );

  const filteredAllTime = useMemo(() => {
    const q = query.trim().toLowerCase();
    const activeFilters = Object.entries(filters).filter(([, v]) => Boolean(v));
    if (!q && activeFilters.length === 0) return log.rows;
    return log.rows.filter(
      (r) =>
        activeFilters.every(([key, val]) => fields[key]?.(r) === val) &&
        (!q ||
          [r.title, r.sessionId, r.driverId, r.instanceId, r.model, r.actualModel, model(r), r.project, r.failureClass]
            .join(' ')
            .toLowerCase()
            .includes(q)),
    );
  }, [log.rows, filters, query, fields]);

  const rows = useMemo(
    () => filteredAllTime.filter((r) => r.startedAt >= start && r.startedAt < end),
    [filteredAllTime, start, end],
  );

  const s = useMemo(() => summarize(rows), [rows]);
  const sessions = tab === '会话分析';
  const manage = tab === '账号管理';

  function save(csv: boolean) {
    if (
      !downloadBlob(
        'harnessmate-usage-' + day(new Date()) + (csv ? '.csv' : '.json'),
        exportLog(rows, csv),
        csv ? 'text/csv;charset=utf-8' : 'application/json',
      )
    ) {
      app.notify('导出失败', 'error');
    }
  }

  return (
    <div className="uc">
      <style>{usageCss}</style>
      <nav className="uc-row" aria-label="账号与用量">
        {tabs.map((t) => (
          <button key={t} onClick={() => setTab(t)} aria-pressed={t === tab}>
            {t}
          </button>
        ))}
        <span className="uc-push" />
        {tab !== '接力策略' && tab !== '网关与供应商' && (
          <>
            {s.cost != null && (
              <span className="uc-cost-pill" title="基于官方 API 单价按输入 / 缓存读取 / 输出 Token 实时估算">
                <strong>{money(s.cost)}</strong> 官方单价
              </span>
            )}
            <select
              aria-label="自动刷新"
              value={interval}
              onChange={(e) => setIntervalSeconds(Number(e.target.value))}
            >
              <option value={0}>手动刷新</option>
              <option value={5}>5 秒</option>
              <option value={30}>30 秒</option>
              <option value={60}>1 分钟</option>
              <option value={300}>5 分钟</option>
            </select>
            <button onClick={reload} disabled={busy || !app.connected}>
              {busy ? '更新中…' : '刷新'}
            </button>
          </>
        )}
      </nav>

      {tab === '接力策略' ? (
        <PolicyEditor app={app} />
      ) : tab === '网关与供应商' ? (
        <GatewayHub app={app} />
      ) : (
        <>
          {manage && (
            <>
              {accountError && <p role="alert">{accountError}</p>}
              <UsageAccounts app={app} accounts={accounts} manage reload={reload} />
            </>
          )}

          {!manage && (
            <>
              <div className="uc-row">
                {ranges.map((t) => (
                  <button key={t} aria-pressed={range === t} onClick={() => setRange(t)}>
                    {t}
                  </button>
                ))}
                {range === '自定义' && (
                  <>
                    <input
                      type="date"
                      aria-label="开始日期"
                      value={from}
                      onChange={(e) => setFrom(e.target.value)}
                    />{' '}
                    至{' '}
                    <input
                      type="date"
                      aria-label="结束日期"
                      value={to}
                      onChange={(e) => setTo(e.target.value)}
                    />
                  </>
                )}
                <button className="uc-push" disabled={!rows.length} onClick={() => save(true)}>
                  导出 CSV
                </button>
                <button disabled={!rows.length} onClick={() => save(false)}>
                  导出 JSON
                </button>
              </div>

              <div className="uc-row">
                {Object.entries(fields).map(([key, f]) => (
                  <select
                    key={key}
                    aria-label={key}
                    value={filters[key] ?? ''}
                    onChange={(e) => setFilters({ ...filters, [key]: e.target.value })}
                  >
                    <option value="">全部{key}</option>
                    {[...new Set(log.rows.map(f))].map((v) => (
                      <option key={v}>{v}</option>
                    ))}
                  </select>
                ))}
                <input
                  placeholder="搜索模型、引擎、项目、会话"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                />
                <button
                  onClick={() => {
                    setQuery('');
                    setFilters({});
                  }}
                >
                  清除筛选
                </button>
              </div>

              <small>
                {log.fromLocalLogs
                  ? `统计全本机 CLI 与桌面端调用日志（AGY ${log.sources?.agy?.toLocaleString() ?? 0} · Codex ${log.sources?.codex?.toLocaleString() ?? 0} · Claude ${log.sources?.claude?.toLocaleString() ?? 0}${log.sources?.gateway ? ` · 网关 ${log.sources.gateway.toLocaleString()}` : ''} · 其他 ${log.sources?.hm?.toLocaleString() ?? 0}）；总 Token = 未命中输入 + 输出 + 缓存读取；费用按官方 API 公开单价自动计算。`
                  : '按本机运行统计，费用优先采用引擎报告值，缺省时按官方单价估算。'}
              </small>

              {logError && <p role="alert">{logError}</p>}
              {log.partial && <p role="alert">部分会话数据源未提供运行日志，仅汇总可用记录。</p>}
              {log.more && (
                <div className="uc-row">
                  当前已加载最新 {log.rows.length.toLocaleString()} 条调用记录。
                  <button disabled={busy} onClick={() => setLimit(limit + 25_000)}>
                    再加载 25,000 条
                  </button>
                </div>
              )}

              <div className="uc-kpis">
                <div>
                  Token
                  <strong>{s.reported ? compact(s.totalTokens) : '—'}</strong>
                  <small>
                    输入 {s.reported ? compact(s.uncachedInput) : '—'} · 输出{' '}
                    {s.reported ? compact(s.output) : '—'} · 缓存{' '}
                    {s.cache != null ? compact(s.cache) : '—'}
                  </small>
                </div>
                <div>
                  {sessions ? '会话' : '请求'}
                  <strong>
                    {sessions
                      ? new Set(rows.map((r) => r.sessionId)).size.toLocaleString()
                      : compact(rows.length)}
                  </strong>
                  <small>
                    {s.failed > 0 ? <span className="uc-warn">{s.failed} 次失败 · </span> : null}
                    {s.successRate != null ? `成功 ${s.successRate.toFixed(1)}%` : '暂无数据'}
                    {s.cancelled > 0 ? ` · ${s.cancelled} 次取消` : ''}
                  </small>
                </div>
                <div>
                  费用
                  <strong className="uc-money">{money(s.cost)}</strong>
                  <small>
                    官方 API 单价{s.unpriced > 0 && s.cost != null ? ` · ${s.unpriced} 次未匹配` : ''}
                  </small>
                </div>
                <div>
                  缓存命中率
                  <strong>{s.hit}</strong>
                  {s.hitPercent != null && (
                    <div className="uc-track uc-hit-bar">
                      <i style={{ width: Math.min(100, s.hitPercent) + '%' }} />
                    </div>
                  )}
                  <small>缓存读取 {s.cache == null ? '—' : compact(s.cache)}</small>
                </div>
                <div>
                  输出速度
                  <strong>{s.speedNum != null ? `${Math.round(s.speedNum)} token/秒` : '—'}</strong>
                  <small>
                    {s.timedCount.toLocaleString()} 次计时
                    {s.first != null ? ` · 首字平均 ${seconds(s.first)}` : ''}
                  </small>
                </div>
              </div>

              {!rows.length ? (
                <section className="uc-box">
                  {end <= start
                    ? '请检查日期范围'
                    : busy
                      ? '正在扫描本机调用日志…'
                      : '当前时间范围内没有匹配的调用记录，可切换时间范围（如 7 天 / 30 天 / 全部）。'}
                </section>
              ) : (
                <>
                  {tab !== '调用日志' && (
                    <UsageCharts rows={rows} sessions={sessions} start={start} end={end} />
                  )}
                  {(tab === '概览' || tab === '调用日志') && (
                    <DailyHeatmap rows={filteredAllTime} end={Date.now() + 1} defaultOpen />
                  )}
                  {tab !== '概览' && (
                    <LogTable
                      key={JSON.stringify([range, from, to, query, filters, sessions])}
                      rows={rows}
                      sessions={sessions}
                      app={app}
                    />
                  )}
                </>
              )}

              {tab === '概览' && (
                <>
                  {accountError && <p role="alert">{accountError}</p>}
                  <UsageAccounts app={app} accounts={accounts} manage={false} reload={reload} />
                </>
              )}
            </>
          )}
        </>
      )}
    </div>
  );
}

import { useState } from 'react';
import {
  compact,
  day,
  format,
  group,
  model,
  money,
  seconds,
  shift,
  summarize,
  value,
  type Metric,
  type Row,
} from './usage-metrics';

const SERIES_COLORS = [
  '#7c3aed', // vivid violet (e.g. GPT-6.3 Astra)
  '#ec2672', // magenta-rose (e.g. Gemini 4 Neon)
  '#0d9488', // teal (e.g. Gemini Helium)
  '#2563eb', // royal blue
  '#ea580c', // orange
  '#16a34a', // emerald
  '#ca8a04', // amber
  '#6366f1', // indigo
];

function seriesColor(index: number) {
  return SERIES_COLORS[index % SERIES_COLORS.length]!;
}

function Ranking({ title, items, metric }: { title: string; items: [string, number][]; metric: Metric }) {
  const ranked = items.sort((a, b) => b[1] - a[1]);
  return (
    <section className="uc-box">
      <strong>{title}</strong>
      <div className="uc-ranks">
        {ranked.map(([label, n], idx) => (
          <div key={label} title={label}>
            <span>{label}</span>
            <div className="uc-track">
              <i
                style={{
                  width: (n / (ranked[0]?.[1] || 1)) * 100 + '%',
                  background: seriesColor(idx),
                }}
              />
            </div>
            <b>{format(n, metric)}</b>
          </div>
        ))}
      </div>
      {!items.length && <small>暂无记录</small>}
    </section>
  );
}

export function ModelSpeedTable({ rows }: { rows: Row[] }) {
  const [by, setBy] = useState<'模型' | '引擎'>('模型');
  const groups = group(rows, (r) => (by === '模型' ? model(r) : r.driverId))
    .map(([name, list]) => ({ name, count: list.length, stats: summarize(list) }))
    .filter((item) => item.count > 0)
    .sort((a, b) => (b.stats.speedNum ?? -1) - (a.stats.speedNum ?? -1) || b.count - a.count);

  if (!groups.length) return null;

  return (
    <section className="uc-box">
      <div className="uc-row">
        <strong>模型速度</strong>
        <span className="uc-push" />
        {(['模型', '引擎'] as const).map((d) => (
          <button key={d} aria-pressed={by === d} onClick={() => setBy(d)}>
            {d}
          </button>
        ))}
      </div>
      <div className="uc-scroll">
        <table>
          <thead>
            <tr>
              <th>{by}</th>
              <th>速度 ↓</th>
              <th>首字耗时</th>
              <th>平均耗时</th>
              <th>缓存命中率</th>
              <th>费用</th>
              <th>请求</th>
            </tr>
          </thead>
          <tbody>
            {groups.map(({ name, count, stats: s }) => (
              <tr key={name}>
                <td>
                  <strong>{name}</strong>
                </td>
                <td>{s.speedNum != null ? `${Math.round(s.speedNum)} token/秒` : '—'}</td>
                <td>{seconds(s.first)}</td>
                <td>{seconds(s.avg)}</td>
                <td>{s.hit}</td>
                <td>{money(s.cost)}</td>
                <td>{count.toLocaleString()}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

export function UsageCharts({
  rows,
  start,
  end,
  sessions,
}: {
  rows: Row[];
  start: number;
  end: number;
  sessions: boolean;
}) {
  const [metric, setMetric] = useState<Metric>('Token');
  const [dimension, setDimension] = useState<'模型' | '引擎' | '账号实例' | '项目'>('模型');
  const [line, setLine] = useState(false);

  const dimKey = (r: Row) =>
    dimension === '模型'
      ? model(r)
      : dimension === '账号实例'
        ? r.instanceId
        : dimension === '项目'
          ? r.project
          : r.driverId;

  const first = new Date(start || rows.at(-1)!.startedAt);
  const last = new Date(end - 1);
  // bounds('24 小时') sets end = now + 1 so end - start is 86_400_001ms; allow a small tolerance
  const hourly = end - +first <= 86_400_000 + 60_000;
  const monthly = !hourly && end - +first > 100 * 86_400_000;
  const hour = (d: Date) => new Date(d).setMinutes(0, 0, 0);
  const bucketKey = (d: Date) => (hourly ? String(hour(d)) : day(d).slice(0, monthly ? 7 : 10));

  const bucketKeys: string[] = [];
  for (
    let d = hourly ? new Date(hour(first)) : first;
    +d < end && bucketKeys.length < 600;
    d = hourly
      ? new Date(+d + 3_600_000)
      : monthly
        ? new Date(d.getFullYear(), d.getMonth() + 1, 1)
        : shift(d, 1)
  ) {
    bucketKeys.push(bucketKey(d));
  }

  // Group series for stacked bars + right-hand legend
  const totalMetric = (list: Row[]) =>
    metric === '速度'
      ? (summarize(list).speedNum ?? 0)
      : list.reduce((n, r) => n + value(r, metric), 0);

  const seriesList = group(rows, dimKey)
    .map(([name, list]) => ({
      name,
      total: totalMetric(list),
      count: list.length,
      stats: summarize(list),
    }))
    .sort((a, b) => b.total - a.total);

  const topSeries = seriesList.slice(0, 8);
  const topNames = new Set(topSeries.map((s) => s.name));
  const colorByName = new Map(topSeries.map((s, idx) => [s.name, seriesColor(idx)]));
  const grandTotal = seriesList.reduce((acc, s) => acc + s.total, 0) || 1;

  // Build stacked bucket map: bucket -> seriesName -> value
  const stacked = new Map<string, Map<string, number>>();
  const bucketTotals = new Map<string, number>();
  for (const k of bucketKeys) {
    stacked.set(k, new Map());
    bucketTotals.set(k, 0);
  }
  const grid = Array<number>(168).fill(0);
  const tools = new Map<string, number>();

  for (const r of rows) {
    const date = new Date(r.startedAt);
    const k = bucketKey(date);
    const rawDim = dimKey(r);
    const sName = topNames.has(rawDim) ? rawDim : '其他';
    const n = metric === '速度' ? (r.usage?.outputTokens ?? 0) : value(r, metric);
    const cell = stacked.get(k);
    if (cell) {
      cell.set(sName, (cell.get(sName) ?? 0) + n);
      bucketTotals.set(k, (bucketTotals.get(k) ?? 0) + n);
    }
    const i = ((date.getDay() + 6) % 7) * 24 + date.getHours();
    grid[i] = (grid[i] ?? 0) + n;
    for (const [name, num] of r.tools) tools.set(name, (tools.get(name) ?? 0) + num);
  }

  const maxBucket = Math.max(...bucketTotals.values(), 1);
  const label = (s: string) =>
    hourly ? String(new Date(+s).getHours()).padStart(2, '0') + ':00' : monthly ? s : s.slice(5);
  const peak = Math.max(...grid) || 1;
  const chartMetricLabel: Metric = metric === '速度' ? '输出' : metric;

  return (
    <>
      <section className="uc-box">
        <div className="uc-row">
          {(['Token', '费用', '运行次数', '输出'] as const).map((m) => (
            <button key={m} aria-pressed={metric === m} onClick={() => setMetric(m)}>
              {m === '运行次数' ? '请求' : m}
            </button>
          ))}
          <button onClick={() => setLine(!line)}>{line ? '折线图' : '堆叠柱状图'}</button>
          <span className="uc-push" />
          <small style={{ display: 'inline' }}>拆分维度</small>
          {(['模型', '引擎', '账号实例', '项目'] as const).map((d) => (
            <button key={d} aria-pressed={dimension === d} onClick={() => setDimension(d)}>
              {d}
            </button>
          ))}
        </div>

        {metric === '费用' && !rows.some((r) => r.usage?.costUsd != null) ? (
          <p>本期暂无已匹配单价或引擎上报的费用记录。</p>
        ) : (
          <div className="uc-chart-split">
            <div className="uc-chart-main">
              <div className="uc-bars uc-stacked-bars" aria-label="用量趋势">
                {line && bucketKeys.length > 1 && (
                  <svg viewBox="0 0 1000 180" preserveAspectRatio="none">
                    <polyline
                      fill="none"
                      stroke="var(--accent)"
                      strokeWidth="2.2"
                      vectorEffect="non-scaling-stroke"
                      points={bucketKeys
                        .map((k, i) => [
                          ((i + 0.5) * 1000) / bucketKeys.length,
                          176 - ((bucketTotals.get(k) ?? 0) / maxBucket) * 170,
                        ].join(','))
                        .join(' ')}
                    />
                  </svg>
                )}
                {bucketKeys.map((k, i) => {
                  const tot = bucketTotals.get(k) ?? 0;
                  const cell = stacked.get(k)!;
                  const segs = [...cell.entries()]
                    .filter(([, v]) => v > 0)
                    .sort((a, b) => {
                      const ia = topSeries.findIndex((s) => s.name === a[0]);
                      const ib = topSeries.findIndex((s) => s.name === b[0]);
                      return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib);
                    });
                  const tip = [
                    `${label(k)} · 总计 ${format(tot, chartMetricLabel)}`,
                    ...segs.map(([sn, sv]) => `${sn}: ${format(sv, chartMetricLabel)}`),
                  ].join('\n');
                  return (
                    <div key={k} className="uc-bar-col" title={tip}>
                      <div
                        className="uc-stack"
                        style={{
                          height: (tot / maxBucket) * 100 + '%',
                          opacity: line && bucketKeys.length > 1 ? 0.16 : 1,
                        }}
                      >
                        {segs.map(([sn, sv]) => (
                          <span
                            key={sn}
                            style={{
                              height: (sv / Math.max(tot, 1e-12)) * 100 + '%',
                              background: colorByName.get(sn) ?? '#94a3b8',
                            }}
                          />
                        ))}
                      </div>
                      {i % Math.max(1, Math.ceil(bucketKeys.length / 8)) === 0 && (
                        <small>{label(k)}</small>
                      )}
                    </div>
                  );
                })}
              </div>
              <small>
                {day(first)} — {day(last)} · 峰值 {format(maxBucket, chartMetricLabel)}
              </small>
            </div>

            <aside className="uc-legend" aria-label="维度汇总明细">
              {topSeries.map((item, idx) => {
                const share = Math.round((item.total / grandTotal) * 100);
                const s = item.stats;
                const detailParts = [
                  `${compact(item.count)} 次请求`,
                  s.cost != null ? money(s.cost) : '',
                  s.speedNum != null ? `${Math.round(s.speedNum)} token/秒` : '',
                  s.timedCount > 0 ? `${s.timedCount.toLocaleString()} 次计时` : '',
                  s.first != null ? `首字 ${seconds(s.first)}` : '',
                  s.hitPercent != null ? `命中率 ${s.hit}` : '',
                  `${share}%`,
                ].filter(Boolean);
                return (
                  <div key={item.name} className="uc-legend-item">
                    <div className="uc-legend-head">
                      <span className="uc-dot" style={{ background: seriesColor(idx) }} />
                      <strong title={item.name}>{item.name}</strong>
                      <b className="uc-push">{format(item.total, chartMetricLabel)}</b>
                    </div>
                    <div className="uc-track uc-legend-bar">
                      <i
                        style={{
                          width: Math.max(2, (item.total / (topSeries[0]?.total || 1)) * 100) + '%',
                          background: seriesColor(idx),
                        }}
                      />
                    </div>
                    <small>
                      {detailParts.join(' · ')}
                      {s.failed > 0 && <span className="uc-warn"> · {s.failed} 次失败</span>}
                    </small>
                  </div>
                );
              })}
            </aside>
          </div>
        )}
      </section>

      {!sessions && <ModelSpeedTable rows={rows} />}

      <div className="uc-columns">
        <Ranking title="模型分布" metric={chartMetricLabel} items={group(rows, model).map(([k, rs]) => [k, totalMetric(rs)])} />
        <Ranking title="项目分布" metric={chartMetricLabel} items={group(rows, (r) => r.project).map(([k, rs]) => [k, totalMetric(rs)])} />
        {sessions && <Ranking title="工具使用" metric="运行次数" items={[...tools]} />}
        <section className="uc-box">
          <strong>活跃时段 · {chartMetricLabel === '运行次数' ? '请求' : chartMetricLabel}</strong>
          <div className="uc-heat">
            {Array.from('一二三四五六日').map((d, i) => (
              <div key={d}>
                <small>周{d}</small>
                {grid.slice(i * 24, (i + 1) * 24).map((n, h) => (
                  <i
                    key={h}
                    title={'周' + d + ' ' + h + ' 时 · ' + format(n, chartMetricLabel)}
                    style={{
                      background: n
                        ? 'color-mix(in srgb,var(--accent) ' + (20 + 80 * Math.sqrt(n / peak)) + '%,var(--soft))'
                        : 'var(--soft)',
                    }}
                  />
                ))}
              </div>
            ))}
          </div>
          <div className="uc-axis">
            {[0, 6, 12, 18, 23].map((h) => (
              <small key={h}>{h} 时</small>
            ))}
          </div>
        </section>
        {!sessions && (
          <Ranking
            title="引擎 / 实例分布"
            metric={chartMetricLabel}
            items={group(rows, (r) => r.instanceId).map(([k, rs]) => [k, totalMetric(rs)])}
          />
        )}
      </div>
    </>
  );
}

export function DailyHeatmap({
  rows,
  end,
  defaultOpen = true,
}: {
  rows: Row[];
  end: number;
  defaultOpen?: boolean;
}) {
  const [metric, setMetric] = useState<Metric>('Token');
  const last = new Date(Math.min(Date.now(), end - 1));
  const start = shift(last, -(52 * 7 + ((last.getDay() + 6) % 7)));
  const amounts = new Map<string, number>();
  for (const r of rows) {
    const k = day(new Date(r.startedAt));
    if (r.startedAt >= +start) amounts.set(k, (amounts.get(k) ?? 0) + value(r, metric));
  }
  const peak = Math.max(1e-10, ...amounts.values());
  const content = (
    <>
      <div className="uc-row">
        <div>
          <strong>用量热力图</strong>
          <small>最近 53 周的每日用量（周一至周日从上到下）</small>
        </div>
        <span className="uc-push" />
        {(['Token', '运行次数', '费用'] as const).map((m) => (
          <button key={m} aria-pressed={metric === m} onClick={() => setMetric(m)}>
            {m === '运行次数' ? '请求' : m}
          </button>
        ))}
      </div>
      <div className="uc-scroll">
        <div className="uc-weeks">
          {Array.from({ length: 53 }, (_, week) => {
            const monday = shift(start, week * 7);
            return (
              <div key={week}>
                <small>{monday.getDate() <= 7 ? monday.getMonth() + 1 + '月' : ''}</small>
                {Array.from({ length: 7 }, (_, i) => {
                  const date = shift(monday, i);
                  const k = day(date);
                  const n = amounts.get(k);
                  return date > last ? null : (
                    <i
                      key={i}
                      title={k + ' · ' + (n == null ? '无记录' : format(n, metric))}
                      style={{
                        background: n
                          ? 'color-mix(in srgb,#6366f1 ' + (22 + 78 * Math.sqrt(n / peak)) + '%,var(--soft))'
                          : 'var(--soft)',
                      }}
                    />
                  );
                })}
              </div>
            );
          })}
        </div>
      </div>
    </>
  );

  if (defaultOpen) {
    return <section className="uc-box uc-calendar">{content}</section>;
  }
  return (
    <details className="uc-box uc-calendar">
      <summary>每日用量热力图 · 最近 53 周内的筛选结果</summary>
      {content}
    </details>
  );
}

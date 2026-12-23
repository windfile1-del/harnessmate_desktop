const bridge = window.harnessMate;
const view = document.querySelector('#view');
const dayLength = 86_400_000;
// Arithmetic uses a synthetic midnight for the daemon's local calendar date.
let today;
const dateKey = (time) => new Date(time).toISOString().slice(0, 10);
const number = new Intl.NumberFormat('zh-CN');
const compact = new Intl.NumberFormat('zh-CN', { notation: 'compact', maximumFractionDigits: 1 });
const dollars = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 4 });
const dayLabel = (date) => date.slice(5).replace('-', '/');
const accountId = (account) => account.instanceId ?? account.harnessId;
let session = bridge.session;
let props = bridge.props;
let usage;
let accounts;
let activeTab = 'overview';
let range = 7;
let instance = '';
let metric = 'tokens';
let selectedDay = '';
let daySource = 'trend';
let navigationVersion = 0;

function node(tag, text, parent, className) {
  const element = document.createElement(tag);
  if (text !== undefined) element.textContent = text;
  if (className) element.className = className;
  parent.append(element);
  return element;
}

function button(label, operation, parent, className) {
  const element = node('button', label, parent, className);
  element.type = 'button';
  element.onclick = operation;
  return element;
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

function run(control, operation) {
  return async () => {
    control.disabled = true;
    notice.textContent = '';
    delete notice.dataset.tone;
    try {
      await operation();
    } catch (error) {
      notice.textContent = errorMessage(error);
    } finally {
      control.disabled = false;
    }
  };
}

const route = (path, method = 'GET', body, query = {}) => bridge.call('plugin.route', {
  path, method, body,
  query: { sessionId: session?.id, workspaceId: session?.workspaceId ?? props?.workspaceId, ...query },
});
const emptyTotals = () => ({ inputTokens: 0, outputTokens: 0, cachedTokens: 0, costUsd: 0 });
function addTotals(total, row) {
  total.inputTokens += row.inputTokens;
  total.outputTokens += row.outputTokens;
  total.cachedTokens += row.cachedTokens;
  total.costUsd += row.costUsd;
  return total;
}
const tokenCount = (row) => row.inputTokens + row.outputTokens;
const valueFor = (row) => metric === 'tokens' ? tokenCount(row) : row.costUsd;
const amount = (value) => metric === 'tokens' ? number.format(value) + ' Token' : dollars.format(value);

view.replaceChildren();
const header = node('header', undefined, view, 'usage-heading');
const headingCopy = node('div', undefined, header);
node('h1', '配额与用量', headingCopy);
node('p', '查看本机用量、账号限额和切换策略。', headingCopy);
const refresh = button('刷新用量', () => {}, header, 'action');
refresh.onclick = run(refresh, async () => {
  await showTab(activeTab, true);
});
const tabs = node('nav', undefined, view, 'tabs');
tabs.setAttribute('aria-label', '配额与用量');
const tabButtons = Object.fromEntries([
  ['overview', '用量总览'], ['accounts', '账号配额'], ['policy', '接力策略'],
].map(([id, label]) => [id, button(label, () => void showTab(id), tabs)]));
const notice = node('p', '', view, 'notice');
notice.setAttribute('role', 'status');
const content = node('div', undefined, view, 'content');

function card(title, subtitle, parent, className = '') {
  const section = node('section', undefined, parent, 'card ' + className);
  const heading = node('div', undefined, section, 'card-heading');
  const copy = node('div', undefined, heading);
  node('h2', title, copy);
  if (subtitle) node('p', subtitle, copy);
  return { section, heading };
}

function segment(parent, label, options, current, choose) {
  const group = node('div', undefined, parent, 'segment');
  group.setAttribute('role', 'group');
  group.setAttribute('aria-label', label);
  for (const [id, name] of options) {
    button(name, () => choose(id), group).setAttribute('aria-pressed', String(current === id));
  }
  return group;
}

function overviewData() {
  const aggregates = usage.aggregates.filter((row) => !instance || row.instanceId === instance);
  const daily = new Map();
  for (const row of aggregates) {
    for (const day of row.dailyBuckets) {
      if (!daily.has(day.date)) daily.set(day.date, emptyTotals());
      addTotals(daily.get(day.date), day);
    }
  }
  return { aggregates, daily };
}

function drawTrend(parent, daily) {
  const { section, heading } = card('用量趋势', '按本机自然日统计 · ' + (usage.timeZone || '本地时区'), parent);
  segment(heading, '趋势指标', [['tokens', 'Token'], ['cost', '估算费用']], metric, (value) => {
    metric = value;
    drawOverview(content, '趋势指标');
  });
  const dates = Array.from({ length: range }, (_, index) => dateKey(today - (range - index - 1) * dayLength));
  const maximum = Math.max(0, ...dates.map((date) => valueFor(daily.get(date) ?? emptyTotals())));
  if (!maximum) {
    node('p', metric === 'tokens' ? '此时间范围内暂无 Token 记录。' : '此时间范围内暂无可显示的估算费用。', section, 'empty chart-empty');
    return;
  }
  const chart = node('div', undefined, section, 'trend');
  chart.style.setProperty('--columns', String(dates.length));
  chart.toggleAttribute('data-dense', dates.length > 7);
  const axis = node('div', undefined, chart, 'trend-axis');
  for (const fraction of [1, .5, 0]) {
    node('span', metric === 'tokens' ? compact.format(maximum * fraction) : dollars.format(maximum * fraction), axis);
  }
  const plot = node('div', undefined, chart, 'trend-plot');
  const labels = node('div', undefined, chart, 'trend-labels');
  const stride = Math.ceil(dates.length / 7);
  dates.forEach((date, index) => {
    const row = daily.get(date) ?? emptyTotals();
    const bar = button('', () => selectDay(date, 'trend'), plot, 'trend-bar');
    bar.dataset.date = date;
    bar.title = date + ' · ' + amount(valueFor(row));
    bar.setAttribute('aria-label', bar.title);
    bar.setAttribute('aria-pressed', String(date === selectedDay));
    const fill = node('span', undefined, bar, 'trend-fill');
    fill.style.height = `${valueFor(row) / maximum * 100}%`;
    if (metric === 'tokens' && tokenCount(row)) {
      const output = node('span', undefined, fill, 'trend-output');
      output.style.height = `${row.outputTokens / tokenCount(row) * 100}%`;
    }
    node('span', index % stride === 0 || index === dates.length - 1 ? dayLabel(date) : '', labels);
  });
  const legend = node('div', undefined, section, 'legend');
  node('span', metric === 'tokens' ? '输入 Token' : '估算费用', legend, 'key');
  if (metric === 'tokens') node('span', '输出 Token', legend, 'key output');
}

function drawHeatmap(parent, daily) {
  const { section, heading } = card('用量热力图', '最近 53 周 · 选择日期查看实例明细', parent);
  const scale = node('div', undefined, heading, 'scale');
  node('span', '少', scale);
  for (let level = 0; level <= 4; level++) node('i', undefined, scale).dataset.level = String(level);
  node('span', '多', scale);
  const scroll = node('div', undefined, section, 'calendar-scroll');
  const calendar = node('div', undefined, scroll, 'calendar');
  calendar.setAttribute('aria-label', '每日用量热力图');
  const monday = today - ((new Date(today).getUTCDay() + 6) % 7) * dayLength;
  const start = monday - 52 * 7 * dayLength;
  const dates = Array.from({ length: 53 * 7 }, (_, index) => dateKey(start + index * dayLength));
  const values = dates.map((date) => valueFor(daily.get(date) ?? emptyTotals()));
  const max = Math.max(1e-9, ...values);
  for (const [offset, label] of [[2, '周一'], [4, '周三'], [6, '周五'], [8, '周日']]) {
    const weekday = node('span', label, calendar, 'weekday');
    weekday.style.gridRow = String(offset);
  }
  let month = '';
  const gridButtons = [];
  dates.forEach((date, index) => {
    const column = Math.floor(index / 7) + 2;
    if (index % 7 === 0 && date.slice(5, 7) !== month) {
      month = date.slice(5, 7);
      if (column < 52) node('span', Number(month) + '月', calendar, 'month').style.gridColumn = String(column);
    }
    if (start + index * dayLength > today) return;
    const cell = button('', () => selectDay(date, 'heat'), calendar, 'heat');
    gridButtons.push(cell);
    cell.dataset.date = date;
    cell.style.gridColumn = String(column);
    cell.style.gridRow = String(index % 7 + 2);
    cell.dataset.level = String(Math.ceil(4 * Math.sqrt(values[index] / max)));
    cell.title = date + ' · ' + amount(values[index]);
    cell.setAttribute('aria-label', cell.title);
    cell.setAttribute('aria-pressed', String(date === selectedDay));
    cell.tabIndex = date === (dates.includes(selectedDay) ? selectedDay : dateKey(today)) ? 0 : -1;
    cell.addEventListener('keydown', (event) => {
      const delta = { ArrowUp: -1, ArrowDown: 1, ArrowLeft: -7, ArrowRight: 7 }[event.key];
      if (!delta) return;
      event.preventDefault();
      const target = gridButtons[index + delta];
      if (!target) return;
      cell.tabIndex = -1;
      target.tabIndex = 0;
      target.focus();
    });
  });
}

function drawBreakdown(parent, aggregates, first, last) {
  const { section, heading } = card('按实例统计', selectedDay || `${first} 至 ${last}`, parent);
  const title = heading.querySelector('h2');
  title.id = 'usage-breakdown';
  title.tabIndex = -1;
  if (selectedDay) button('返回所选时段', () => selectDay(''), heading);
  const rows = aggregates.map((row) => ({
    name: row.displayName, id: row.instanceId,
    ...row.dailyBuckets.filter(({ date }) => date >= first && date <= last).reduce(addTotals, emptyTotals()),
  })).filter((row) => tokenCount(row) || row.costUsd || row.cachedTokens)
    .sort((a, b) => valueFor(b) - valueFor(a) || a.name.localeCompare(b.name));
  if (!rows.length) {
    node('p', '此时段暂无实例用量。', section, 'empty');
    return;
  }
  const scroller = node('div', undefined, section, 'table-scroll');
  const table = node('table', undefined, scroller);
  const columns = node('tr', undefined, node('thead', undefined, table));
  for (const label of ['CLI 实例', '输入', '输出', '缓存读取', '估算费用']) {
    node('th', label, columns).scope = 'col';
  }
  const body = node('tbody', undefined, table);
  for (const row of rows) {
    const tr = node('tr', undefined, body);
    const name = node('th', row.name, tr);
    name.scope = 'row';
    if (row.id !== row.name) node('small', row.id, name);
    for (const value of [row.inputTokens, row.outputTokens, row.cachedTokens]) {
      node('td', number.format(value), tr);
    }
    node('td', row.costUsd ? dollars.format(row.costUsd) : '—', tr);
  }
}

function selectDay(date, source = daySource) {
  const previousDay = selectedDay;
  selectedDay = date === previousDay ? '' : date;
  if (selectedDay) daySource = source;
  drawOverview(content);
  if (selectedDay) {
    content.querySelector('#usage-breakdown')?.focus();
    return;
  }
  const control = previousDay && content.querySelector(`.${source === 'heat' ? 'heat' : 'trend-bar'}[data-date="${previousDay}"]`);
  (control || content.querySelector('.segment button[aria-pressed="true"]'))?.focus();
}

function drawOverview(parent, focusLabel) {
  const calendarScroll = parent.querySelector('.calendar-scroll')?.scrollLeft;
  parent.replaceChildren();
  if (!usage.availableSources) {
    node('p', '本机用量来源暂不可用，可启动会话数据插件后刷新。', parent, 'empty');
    return;
  }
  today = Date.parse(usage.today + 'T00:00:00Z');
  if (!Number.isFinite(today)) today = Math.floor(Date.now()/dayLength)*dayLength;
  const { aggregates, daily } = overviewData();
  const last = selectedDay || dateKey(today);
  const first = selectedDay || dateKey(today - (range - 1) * dayLength);
  const totals = [...daily.entries()].filter(([date]) => date >= first && date <= last)
    .reduce((sum, [, row]) => addTotals(sum, row), emptyTotals());
  const controls = node('div', undefined, parent, 'toolbar');
  segment(controls, '统计时段', [[1, '今天'], [7, '7 天'], [30, '30 天'], [90, '90 天']], range, (value) => {
    range = value;
    selectedDay = '';
    drawOverview(parent, '统计时段');
  });
  const selectLabel = node('label', 'CLI 实例 ', controls, 'instance');
  const select = node('select', undefined, selectLabel);
  node('option', '全部实例', select).value = '';
  for (const row of usage.aggregates) node('option', row.displayName, select).value = row.instanceId;
  select.value = instance;
  select.onchange = () => { instance = select.value; drawOverview(parent); parent.querySelector('.instance select')?.focus(); };
  const overview = node('div', undefined, parent, 'summary');
  overview.setAttribute('aria-label', selectedDay ? selectedDay + ' 用量' : '所选时段用量');
  const metrics = [
    ['已记录 Token 总量', compact.format(tokenCount(totals)), `输入 ${compact.format(totals.inputTokens)} · 输出 ${compact.format(totals.outputTokens)}`],
    ['缓存读取', compact.format(totals.cachedTokens), 'AGY 和 Codex 缓存已计入输入'],
    ['估算费用', totals.costUsd ? dollars.format(totals.costUsd) : '—', '仅汇总已记录费用'],
    ['有用量的实例', String(aggregates.filter((row) => row.dailyBuckets.some((day) => day.date >= first && day.date <= last && (tokenCount(day) || day.costUsd || day.cachedTokens))).length), selectedDay || `${range} 天 · ${usage.timeZone || '本地时区'}`],
  ];
  for (const [label, value, detail] of metrics) {
    const item = node('section', undefined, overview, 'metric');
    node('h2', label, item);
    node('strong', value, item);
    node('small', detail, item);
  }
  node('p', '仅统计本机 HarnessMate 记录。AGY 使用已匹配的本地生成计数，缺少用量时不累计上下文占用。', parent, 'account-empty');
  if (usage.availableSources < usage.totalSources) node('p', '部分数据源不可用，当前仅显示已读取记录。', parent, 'notice');
  drawTrend(parent, daily);
  drawHeatmap(parent, daily);
  const calendar = parent.querySelector('.calendar-scroll');
  calendar.scrollLeft = calendarScroll ?? calendar.scrollWidth;
  drawBreakdown(parent, aggregates, first, last);
  const coverage = usage.availableSources === usage.totalSources ? '' : ' 部分数据来源暂不可用。';
  node('p', '按本机会话运行开始日期归档，旧会话按记录更新时间统计。Token 总量为输入加输出，缓存读取单独列出。' + coverage, parent, 'footnote');
  if (focusLabel) parent.querySelector(`[aria-label="${focusLabel}"] [aria-pressed="true"]`)?.focus({ preventScroll: true });
}

function drawAccounts(parent, pending = false) {
  const { section } = card('账号与额度窗口', pending ? '已载入本机累计用量，正在查询账号信息…' : '本机用量为全部日期累计。在线额度由各 CLI 提供，不支持时仅显示本机用量。', parent, 'account-section');
  const grid = node('div', undefined, section, 'account-grid');
  if (!accounts.accounts.length) node('p', '暂无已注册的 CLI 实例。', grid, 'empty');
  const missing = account => /binary .*not found|cli not found|未安装|找不到可执行文件/i.test(account.error || '');
  const hidden = accounts.accounts.filter(a => missing(a) && !a.localSessionCount && !a.loggedIn);
  let extra;
  if (hidden.length) {
    const details = node('details', undefined, section, 'unavailable');
    node('summary', '未检测到 CLI · ' + hidden.length, details);
    extra = node('div', undefined, details, 'account-grid');
  }
  for (const account of [...accounts.accounts].sort((a,b) => b.localInputTokens - a.localInputTokens)) {
    const tile = node('article', undefined, hidden.includes(account) ? extra : grid, 'account');
    const header = node('div', undefined, tile, 'row spread');
    node('h3', account.displayName, header);
    const isAgy = (account.driverId ?? account.harnessKind) === 'agy';
    const waiting = pending || account.pending;
    const timeout = /超时|time[ -]?out|timed out/i.test(account.error || '');
    const status = isAgy ? '本机记录' : waiting ? '查询中' : account.loggedIn ? '已认证'
      : missing(account) ? '未检测到 CLI' : timeout ? '查询超时' : account.error ? '查询失败' : '状态未知';
    node('span', status, header, account.loggedIn || isAgy ? 'badge' : 'badge neutral');
    const identity = [account.accountLabel, account.planType].filter(Boolean).join(' · ');
    node('p', identity || accountId(account), tile, 'account-identity');
    for (const limit of account.rateLimits) {
      const window = node('div', undefined, tile, 'quota-window');
      const legend = node('div', undefined, window, 'row spread');
      node('span', limit.label, legend);
      node('strong', `已用 ${limit.usedPercent}%`, legend);
      const progress = node('progress', undefined, window);
      progress.max = 100;
      progress.value = limit.usedPercent;
      progress.dataset.level = limit.usedPercent >= 90 ? 'critical' : limit.usedPercent >= 70 ? 'warning' : 'normal';
      progress.setAttribute('aria-label', limit.label);
      if (limit.resetsAt) node('small', '重置于 ' + new Date(limit.resetsAt).toLocaleString('zh-CN'), window);
    }
    if (!account.rateLimits.length) {
      const reason = isAgy ? '仅统计本机消耗。在线额度请在官方 Antigravity 客户端查看。'
        : waiting ? '正在读取 CLI…' : missing(account) ? '请检查安装和 CLI 路径。'
        : timeout ? '查询超时，登录状态暂时无法确认。可稍后刷新。'
        : account.error ? '未能读取额度，请检查 CLI 状态后刷新。'
        : '该实例未返回额度窗口。';
      node('p', reason, tile, 'account-empty');
    }
    const history = node('dl', undefined, tile, 'account-history');
    const facts = [
      ['本机会话', account.localSessionCount],
      ['累计 Token', account.localInputTokens + account.localOutputTokens],
      ['缓存读取', account.localCachedTokens],
      ['输入 Token', account.localInputTokens],
      ['输出 Token', account.localOutputTokens],
      ['历史 Token', account.lifetimeTokens],
      ['连续活跃天数', account.currentStreakDays],
      ['可用重置券', account.resetCreditsAvailable],
    ];
    for (const [label, value] of facts) {
      if (value === undefined) continue;
      const fact = node('div', undefined, history);
      node('dt', label, fact);
      node('dd', number.format(value), fact);
    }

    if (isAgy && !pending && !account.localInputTokens && !account.localOutputTokens && account.localSessionCount) {
      node('small', '暂无可匹配的本机生成记录，无法确认实际消耗。', tile, 'account-empty');
    }
    if (isAgy && session) {
      const switcher = button('手动切换会话实例', () => {}, tile);
      switcher.onclick = run(switcher, async () => {
        await bridge.call('session.switchHarness', { targetHarnessId: accountId(account) });
      });
    }
  }
}

function drawPolicy(parent, policy, harnesses) {
  const { section } = card('会话接力策略', '为支持接力的 CLI 实例设置顺序。AGY 个人订阅仅支持手动切换。', parent);
  const fields = node('div', undefined, section, 'policy-fields');
  const mode = node('select', undefined, node('label', '接力模式', fields));
  for (const [value, text] of [['manual_one_click', '一键确认接力'], ['auto_same_tier', '同档位自动接力'], ['auto_any', '任意可用实例自动接力']]) {
    node('option', text, mode).value = value;
  }
  mode.value = policy.mode;
  const max = node('input', undefined, node('label', '单会话最大自动切换次数', fields));
  max.type = 'number';
  max.min = '0';
  max.max = '10';
  max.value = policy.maxAutoSwitchesPerSession;
  const flags = {};
  for (const [key, text] of [['autoRetryInterruptedPrompt', '自动重试中断的提示词'], ['notifyOnQuotaReset', '额度重置时通知']]) {
    const label = node('label', text, fields, 'toggle');
    flags[key] = node('input', undefined, label);
    flags[key].type = 'checkbox';
    flags[key].checked = policy[key];
  }
  const known = new Map(harnesses.map((harness) => [harness.id, harness.displayName]));
  const chain = [...policy.priorityChain.filter((id) => known.has(id)), ...[...known.keys()].filter((id) => !policy.priorityChain.includes(id))];
  node('h3', '实例优先级', section);
  const order = node('ol', undefined, section, 'order');
  function renderOrder(focusId, directionToFocus) {
    order.replaceChildren();
    chain.forEach((id, index) => {
      const row = node('li', undefined, order);
      node('span', known.get(id), row);
      const actions = node('div', undefined, row, 'row');
      for (const [direction, label] of [[-1, '上移'], [1, '下移']]) {
        const target = index + direction;
        const control = button(label, () => {
          [chain[index], chain[target]] = [chain[target], chain[index]];
          renderOrder(id, direction);
        }, actions);
        control.disabled = target < 0 || target >= chain.length;
        control.setAttribute('aria-label', known.get(id) + ' ' + label);
        if (id === focusId && direction === directionToFocus) {
          const next = control.disabled ? actions.querySelector('button:not(:disabled)') : control;
          queueMicrotask(() => (next || actions.querySelector('button:not(:disabled)'))?.focus());
        }
      }
    });
  }
  renderOrder();
  const save = button('保存策略', () => {}, section, 'action');
  save.onclick = run(save, async () => {
    if (!max.reportValidity() || max.value === '') return;
    await route('/policy', 'PUT', { ...policy, mode: mode.value, priorityChain: chain,
      maxAutoSwitchesPerSession: Number(max.value),
      ...Object.fromEntries(Object.entries(flags).map(([key, field]) => [key, field.checked])),
    });
    notice.dataset.tone = 'success';
    notice.textContent = '策略已保存';
  });
}

async function showTab(tab, force = false) {
  const version = ++navigationVersion;
  activeTab = tab;
  for (const [id, control] of Object.entries(tabButtons)) {
    if (id === tab) control.setAttribute('aria-current', 'page');
    else control.removeAttribute('aria-current');
  }
  refresh.hidden = tab === 'policy';
  refresh.textContent = tab === 'accounts' ? '刷新配额' : '刷新用量';
  notice.textContent = '';
  content.replaceChildren();
  const loading = node('p', '正在读取…', content, 'empty');
  loading.setAttribute('role', 'status');
  try {
    if (tab === 'overview') {
      const fresh = await route('/local-usage');
      if (version !== navigationVersion) return;
      usage = fresh;
      drawOverview(content);
    } else if (tab === 'accounts') {
      const local = await route('/accounts', 'GET', undefined, { local: 'true' });
      if (version !== navigationVersion) return;
      accounts = local;
      content.replaceChildren();
      drawAccounts(content, true);
      let fresh = local;
      try {
        fresh = await route('/accounts', 'GET', undefined, { refresh: String(force) });
        if (version !== navigationVersion) return;
        if (fresh.accounts.some(account => account.pending)) {
          accounts = fresh;
          content.replaceChildren();
          drawAccounts(content);
          fresh = await route('/accounts', 'GET', undefined, { wait: 'true' });
        }
      } catch {
        if (version !== navigationVersion) return;
        notice.textContent = '账号查询失败，仍显示本机累计用量。';
        fresh = { accounts: fresh.accounts.map(a => a.pending ? { ...a, pending:false, error:'查询超时' } : a) };
      }
      if (version === navigationVersion) {
        accounts = fresh;
        content.replaceChildren();
        drawAccounts(content);
      }
    } else {
      const [{ policy }, { harnesses }] = await Promise.all([route('/policy'), bridge.call('plugins.list')]);
      if (version === navigationVersion) {
        content.replaceChildren();
        drawPolicy(content, policy, harnesses);
      }
    }
  } catch (error) {
    if (version !== navigationVersion) return;
    content.replaceChildren();
    node('p', errorMessage(error), content, 'notice');
    button('重试', () => void showTab(tab), content);
  }
}

bridge.onContext((nextSession, nextProps) => {
  const changed = nextSession?.id !== session?.id || nextProps?.workspaceId !== props?.workspaceId;
  session = nextSession;
  props = nextProps;
  if (changed && activeTab !== 'overview') void showTab(activeTab);
});
void showTab(activeTab);

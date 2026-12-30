import { useEffect, useState } from 'react';
import type { HarnessAccountUsage } from '@harnessmate/protocol';
import type { DeskApp } from './desk-types';
import { readV10Preferences, saveV10Preferences } from './tools-preferences';
import { EngineLogo } from './brand-icons';
import { CodexAccountsPanel } from './CodexAccountsPanel';
import { compact, money } from './usage-metrics';

interface RichAccountUsage extends HarnessAccountUsage {
  workspaceName?: string | null;
  accountId?: string | null;
  ordinaryUsageAllowed?: boolean | null;
  spendControlReached?: boolean | null;
  rateLimitReachedType?: string | null;
  credits?: {
    hasCredits: boolean;
    unlimited: boolean;
    balance?: string | number | null;
  } | null;
  longestStreakDays?: number;
  longestRunningTurnSec?: number;
}

const BILLING_TIER_LABELS: Record<string, string> = {
  subscription: '订阅制',
  api_payg: 'API 按量',
  local_free: '本地免费',
};

function formatDurationSec(sec: number): string {
  if (!Number.isFinite(sec) || sec <= 0) return '0s';
  if (sec < 60) return `${Math.round(sec)}s`;
  const mins = Math.floor(sec / 60);
  const rem = Math.round(sec % 60);
  return rem > 0 ? `${mins}m ${rem}s` : `${mins}m`;
}

const stamp = (time: number) => new Date(time).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
export function maskName(label: string) {
  const at = label.lastIndexOf('@');
  return at > 0 ? label[0] + '•••' + label.slice(at) : '••••';
}

export function UsageAccounts({ app, accounts, manage, reload }: { app: DeskApp; accounts: HarnessAccountUsage[]; manage: boolean; reload: () => void }) {
  const [masked, setMasked] = useState(true);
  const [remaining, setRemaining] = useState(true);
  const [table, setTable] = useState(false);
  const [preferred, setPreferred] = useState(() => readV10Preferences().defaultEngine);
  const [query, setQuery] = useState('');
  const primaryCodex = app.harnesses.find(
    (h) => h.providerPluginId === 'core.harness.codex' && ['harness-codex', 'core.harness.codex'].includes(h.providerInstanceId ?? ''),
  ) ?? app.harnesses.find((h) => h.providerPluginId === 'core.harness.codex' || h.kind === 'codex' || h.driverId === 'codex');
  const [history, setHistory] = useState<Map<string, HarnessAccountUsage[]>>(new Map());
  useEffect(() => {
    setHistory((previous) => {
      const next = new Map<string, HarnessAccountUsage[]>();
      for (const a of accounts) {
        const id = a.instanceId ?? a.harnessId;
        const samples = (previous.get(id) ?? []).filter((old) => old.accountLabel === a.accountLabel && old.planType === a.planType);
        if (a.fetchedAt && a.rateLimits.length && samples.at(-1)?.fetchedAt !== a.fetchedAt) samples.push(a);
        next.set(id, samples.slice(-60));
      }
      return next;
    });
  }, [accounts]);
  const byId = new Map(accounts.map((a) => [a.instanceId ?? a.harnessId, a as RichAccountUsage]));
  const ids = [...new Set([...app.harnesses.map((h) => h.id), ...byId.keys()])];
  return (
    <>
      {manage && primaryCodex && (
        <CodexAccountsPanel
          app={app}
          providerInstanceId={primaryCodex.providerInstanceId}
          masked={masked}
          onToggleMasked={() => setMasked(!masked)}
          variant="box"
          onChanged={reload}
        />
      )}
      <div className="uc-row">
        <strong>{manage ? '引擎与账号' : '额度监控'} · {ids.length}</strong>
        {manage && <input placeholder="查找引擎或实例" value={query} onChange={(e) => setQuery(e.target.value)} />}
        <span className="uc-push" />
        <button aria-pressed={masked} onClick={() => setMasked(!masked)}>{masked ? '显示账号' : '隐藏账号'}</button>
        <button onClick={() => setTable(!table)}>{table ? '卡片视图' : '列表视图'}</button>
        <button onClick={() => setRemaining(!remaining)}>{remaining ? '切换为已用' : '切换为剩余'}</button>
        {manage && app.openManagement && <button onClick={() => void app.openManagement?.('engines')}>管理引擎</button>}
      </div>
      <div className={'uc-cards' + (table ? ' uc-list' : '')}>
        {ids.map((id) => {
          const a = byId.get(id);
          const h = app.harnesses.find((item) => item.id === id);
          const kind = h?.kind ?? a?.harnessKind;
          const name = h?.displayName ?? a?.displayName ?? id;
          if (manage && ![name, kind, id].join(' ').toLowerCase().includes(query.toLowerCase())) return null;
          const ready = h?.health === 'ready';
          const windows = a?.rateLimits.filter((w) => Number.isFinite(w.usedPercent)) ?? [];
          const billingLabel = a?.billingTier ? BILLING_TIER_LABELS[a.billingTier] : undefined;
          const metaParts = [
            a?.workspaceName ? `工作区 ${masked ? maskName(a.workspaceName) : a.workspaceName}` : '',
            billingLabel ?? '',
            a?.authMethod ? `认证 ${a.authMethod}` : '',
            a?.gatewayUrl ? `网关 ${a.gatewayUrl}` : '',
          ].filter(Boolean);
          const creditsLabel = a?.credits
            ? a.credits.unlimited
              ? 'Credits 无限额'
              : a.credits.hasCredits
                ? `Credits 余额 ${a.credits.balance ?? '可用'}`
                : '无额外 Credits'
            : null;
          const statusWarnings = [
            a?.spendControlReached ? '已触发消费上限' : '',
            a?.ordinaryUsageAllowed === false ? '常规额度暂不可用' : '',
            a?.rateLimitReachedType ? `限额状态 ${a.rateLimitReachedType}` : '',
          ].filter(Boolean);
          const lifetimeParts = [
            typeof a?.lifetimeTokens === 'number' && a.lifetimeTokens > 0 ? `累计 ${compact(a.lifetimeTokens)}` : '',
            typeof a?.peakDailyTokens === 'number' && a.peakDailyTokens > 0 ? `单日峰值 ${compact(a.peakDailyTokens)}` : '',
            typeof a?.currentStreakDays === 'number' && a.currentStreakDays > 0 ? `连续 ${a.currentStreakDays} 天` : '',
            typeof a?.longestStreakDays === 'number' && a.longestStreakDays > 0 ? `最长连续 ${a.longestStreakDays} 天` : '',
            typeof a?.longestRunningTurnSec === 'number' && a.longestRunningTurnSec > 0 ? `最长单轮 ${formatDurationSec(a.longestRunningTurnSec)}` : '',
          ].filter(Boolean);
          const hasLocalStats = Boolean(
            a && (a.localSessionCount > 0 || a.localInputTokens > 0 || a.localOutputTokens > 0 || a.localCachedTokens > 0 || a.localCostUsd > 0),
          );
          const localParts = hasLocalStats && a
            ? [
                `${a.localSessionCount} 会话`,
                a.localInputTokens + a.localOutputTokens > 0
                  ? `总计 ${compact(a.localInputTokens + a.localOutputTokens)}（入 ${compact(a.localInputTokens)} / 出 ${compact(a.localOutputTokens)}）`
                  : '',
                a.localCachedTokens > 0 ? `缓存 ${compact(a.localCachedTokens)}` : '',
                a.localCostUsd > 0 ? `费用 ${money(a.localCostUsd)}` : '',
              ].filter(Boolean)
            : [];
          return (
            <section key={id} className="uc-box uc-account">
              <div>
                <div className="uc-row">
                  <EngineLogo kind={kind} id={id} size={20} />
                  <strong>{name}</strong>
                  {id === preferred && <em>首选</em>}
                  {a?.planType && <em>{a.planType}</em>}
                </div>
                <small>
                  {a?.accountLabel ? (masked ? maskName(a.accountLabel) : a.accountLabel) : a?.loggedIn ? '已登录' : a?.error ? '状态未知' : ready ? '引擎就绪' : h?.health === 'unauthenticated' ? '待登录' : '登录状态未知'} · {h?.models.length ?? 0} 个模型
                </small>
                {metaParts.length > 0 && <small>{metaParts.join(' · ')}</small>}
                {manage && <small>{id}{a?.accountId ? ` · 工作区 ID ${masked ? a.accountId.slice(0, 8) + '…' : a.accountId}` : ''}</small>}
              </div>
              <div className="uc-windows">
                {windows.map((w, i) => {
                  const used = Math.max(0, Math.min(100, w.usedPercent));
                  const percent = remaining ? 100 - used : used;
                  const samples = (history.get(id) ?? []).flatMap((sample) => {
                    const reading = sample.rateLimits.find((limit) => limit.label === w.label && limit.resetsAt === w.resetsAt);
                    return reading && sample.fetchedAt && sample.accountLabel === a?.accountLabel
                      ? [{ t: sample.fetchedAt, y: remaining ? 100 - reading.usedPercent : reading.usedPercent }]
                      : [];
                  });
                  return (
                    <div key={i} className={used >= 90 ? 'uc-warn' : ''}>
                      <div className="uc-row">
                        {w.label}
                        <b className="uc-push">{remaining ? '剩余' : '已用'} {+percent.toFixed(1)}%</b>
                      </div>
                      <div className="uc-track"><i style={{ width: percent + '%' }} /></div>
                      {samples.length > 1 && (
                        <svg className="uc-spark" viewBox="0 0 200 32" preserveAspectRatio="none" role="img" aria-label="本页刷新趋势">
                          <title>{stamp(samples[0]!.t)} 至 {stamp(samples.at(-1)!.t)} · {samples.length} 次采样</title>
                          <polyline
                            fill="none"
                            stroke="currentColor"
                            strokeWidth="2"
                            vectorEffect="non-scaling-stroke"
                            points={samples.map((p) => [(p.t - samples[0]!.t) * 200 / Math.max(1, samples.at(-1)!.t - samples[0]!.t), 31 - 0.3 * p.y].join(',')).join(' ')}
                          />
                        </svg>
                      )}
                      <small>{w.resetsAt ? stamp(w.resetsAt) + ' 重置' : '重置时间未知'}</small>
                    </div>
                  );
                })}
                {!windows.length && (
                  <small>
                    {kind === 'agy'
                      ? lifetimeParts.length > 0
                        ? '已读取本机 AGY 模型调用日志与 Token 统计'
                        : '暂无 AGY 本机日志或远端限额窗口'
                      : a?.error
                        ? (/not found|未安装/i.test(a.error) ? '未检测到 CLI' : /超时|timed? ?out/i.test(a.error) ? '查询超时，可稍后刷新' : '暂时无法读取额度')
                        : '引擎未提供额度'}
                  </small>
                )}
                {statusWarnings.length > 0 && <small className="uc-warn">{statusWarnings.join(' · ')}</small>}
                {(creditsLabel || a?.resetCreditsAvailable != null) && (
                  <small>
                    {[creditsLabel, a?.resetCreditsAvailable != null ? `可用重置次数 ${a.resetCreditsAvailable}` : ''].filter(Boolean).join(' · ')}
                  </small>
                )}
                {lifetimeParts.length > 0 && <small>官方统计：{lifetimeParts.join(' · ')}</small>}
                {localParts.length > 0 && <small>本机记录：{localParts.join(' · ')}</small>}
                {a?.fetchedAt && (windows.length > 0 || lifetimeParts.length > 0) && <small>{stamp(a.fetchedAt)} 更新{a.cached ? ' · 缓存' : ''}</small>}
              </div>
              {manage && h && (
                <div className="uc-row">
                  <button
                    disabled={!ready && id !== preferred}
                    onClick={() => {
                      const value = id === preferred ? null : id;
                      if (saveV10Preferences({ ...readV10Preferences(), defaultEngine: value })) setPreferred(value);
                      else app.notify('无法保存首选账号', 'error');
                    }}
                  >
                    {id === preferred ? '取消首选' : '设为首选'}
                  </button>
                  <button disabled={!ready} onClick={() => app.openDialog('new', { harnessId: id })}>新会话</button>
                  <button onClick={() => app.go('engine-detail', id)}>引擎设置</button>
                </div>
              )}
            </section>
          );
        })}
      </div>
      {manage && <small>首选只影响新会话的默认选择。Codex 隔离账号、工作区切换与浏览器 / 设备码登录在上方统一管理；其他引擎请通过对应 CLI 登录。停用账号不会删除历史用量。</small>}
    </>
  );
}

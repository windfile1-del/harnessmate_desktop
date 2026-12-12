import type { Session } from '@harnessmate/protocol';
import { X } from 'lucide-react';
import { useCallback, useId, useRef, useSyncExternalStore } from 'react';
import { isBlueFoldAppearance } from '../../lib/blue-fold-appearance';
import { formatTokenCount, type ContextWindowMeter } from '../../lib/harness-meta';
import type { PageBridge } from './transport';

const NOOP = () => {};
const noServerAppearance = () => undefined;

export function useBlueFoldAppearance(bridge?: PageBridge) {
  const subscribe = useCallback((listener: () => void) => bridge?.onContext(listener) ?? NOOP, [bridge]);
  const snapshot = useCallback(() => {
    const value = bridge?.props.hmChatAppearance;
    return isBlueFoldAppearance(value) ? value : undefined;
  }, [bridge]);
  return useSyncExternalStore(subscribe, snapshot, noServerAppearance);
}

const STATUS: Record<Session['status'], string> = {
  idle: '就绪',
  running: '执行中',
  awaiting_approval: '等待审批',
  error: '执行有误',
  archived: '已归档',
};

export function BlueFoldNow({ session, connected, syncing }: {
  session: Session;
  connected: boolean;
  syncing: boolean;
}) {
  const status = !connected ? 'offline' : syncing ? 'syncing' : session.status;
  const label = !connected ? '尚未连接，草稿可继续编辑' : syncing ? '会话同步中断' : STATUS[session.status];
  return (
    <div className="hm-blue-fold-now" data-testid="blue-fold-session-status" data-status={status} role="status">
      <span className="hm-blue-fold-kicker">此刻</span>
      <span className="hm-blue-fold-status-dot" aria-hidden="true" />
      <span>{label}</span>
      {connected && session.pendingApprovalCount > 0 &&
        <span className="hm-blue-fold-pending">{session.pendingApprovalCount} 项待处理</span>}
    </div>
  );
}

const tokenCount = new Intl.NumberFormat('zh-CN');

export function BlueFoldContextSummary({ meter, onOpenUsage, compact = false }: {
  meter: ContextWindowMeter | null;
  onOpenUsage: () => void;
  compact?: boolean;
}) {
  const detailId = useId();
  const detailsRef = useRef<HTMLElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const close = () => {
    detailsRef.current?.hidePopover();
    triggerRef.current?.focus({ preventScroll: true });
  };
  const approx = meter ? `${formatTokenCount(meter.usedTokens)} / ${formatTokenCount(meter.maxTokens)}` : '';
  const title = meter
    ? `当前引擎上下文：${tokenCount.format(meter.usedTokens)} / ${tokenCount.format(meter.maxTokens)} tokens（${meter.usagePercent}%），查看详情`
    : '当前原生会话未提供可验证的上下文占用与窗口大小，查看详情';
  return <>
    <button
      ref={triggerRef}
      type="button"
      className="hm-blue-fold-context"
      data-testid="blue-fold-context-meter"
      data-level={meter?.level ?? 'unknown'}
      title={title}
      aria-label={title}
      popoverTarget={detailId}
    >
      <svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true">
        <circle cx="12" cy="12" r="9" pathLength="100" className="hm-blue-fold-context-track" />
        {meter ? <circle
          cx="12" cy="12" r="9" pathLength="100"
          transform="rotate(-90 12 12)"
          className="hm-blue-fold-context-progress"
          strokeDasharray={`${Math.min(100, meter.usagePercent)} 100`}
        /> : <path d="M10 12h4" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />}
      </svg>
      <span>{meter ? <><strong>{meter.usagePercent}%</strong> <small>{approx}</small></> : compact ? '未提供' : '上下文未提供'}</span>
    </button>
    <section ref={detailsRef} id={detailId} popover="auto" role="dialog" aria-label="当前引擎上下文"
      data-testid="blue-fold-context-details" className="hm-blue-fold-presets hm-blue-fold-context-details">
      <header><div><strong>当前引擎上下文</strong><small>仅当前原生会话</small></div>
        <button type="button" aria-label="关闭上下文详情" onClick={close}><X size={15} /></button>
      </header>
      {meter ? <dl>
        <div><dt>原生上下文占用</dt><dd>{tokenCount.format(meter.usedTokens)} tokens</dd></div>
        <div><dt>引擎报告窗口</dt><dd>{tokenCount.format(meter.maxTokens)} tokens</dd></div>
      </dl> : <p>这个引擎尚未为当前原生会话同时报告可验证的占用和窗口大小。</p>}
      <footer><small>不是累计 Token，也不代表账号配额。</small>
        <button type="button" onClick={() => { close(); onOpenUsage(); }}>配额与累计用量</button>
      </footer>
    </section>
  </>;
}

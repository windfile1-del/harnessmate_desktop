import type { Session } from '@harnessmate/protocol';
import { Activity, ArrowUpRight, ChevronUp, X } from 'lucide-react';
import { useId, useRef } from 'react';
import type { ContextWindowMeter } from '../../lib/harness-meta';
import { isImeComposing } from '../../lib/ime';
import gliderImage from './assets/glider.webp?inline';

const STATUS_LABELS: Record<Session['status'], string> = {
  idle: '待命',
  running: '执行中',
  awaiting_approval: '等待审批',
  error: '执行异常',
  archived: '已归档',
};

export function ChatGlider({ session, engineName, contextMeter, onOpenUsage }: {
  session: Session;
  engineName: string;
  contextMeter: ContextWindowMeter | null;
  onOpenUsage: () => void;
}) {
  const panelId = useId();
  const titleId = useId();
  const panel = useRef<HTMLElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const status = STATUS_LABELS[session.status];

  function closePanel() {
    panel.current?.hidePopover();
    trigger.current?.focus({ preventScroll: true });
  }

  return (
    <div className="hm-chat-glider" data-status={session.status} onKeyDown={(event) => {
      if (event.key !== 'Escape' || event.defaultPrevented || isImeComposing(event, false)
        || !panel.current?.matches(':popover-open')) return;
      event.preventDefault();
      event.stopPropagation();
      closePanel();
    }}>
      <button ref={trigger} type="button" className="hm-chat-glider-trigger" popoverTarget={panelId}>
        <span className="hm-chat-glider-perch" aria-hidden="true">
          <img src={gliderImage} alt="" width={496} height={540} decoding="async" />
          <span className="hm-chat-glider-spark">✦</span>
        </span>
        <span className="hm-chat-glider-indicator" aria-hidden="true" />
        <span>飞鼠助手</span>
        <ChevronUp size={12} aria-hidden="true" className="hm-chat-glider-chevron" />
      </button>

      <section id={panelId} ref={panel} popover="auto" className="hm-chat-glider-card" aria-labelledby={titleId}>
        <header className="hm-chat-glider-head">
          <div className="hm-chat-glider-heading">
            <span className="hm-chat-glider-indicator" aria-hidden="true" />
            <h2 id={titleId}>{status}</h2>
          </div>
          <button type="button" className="hm-chat-glider-close" aria-label="关闭飞鼠助手" onClick={closePanel}>
            <X size={14} aria-hidden="true" />
          </button>
        </header>
        <dl>
          <div><dt>当前引擎</dt><dd>{engineName}</dd></div>
          {session.model && <div><dt>模型</dt><dd>{session.model}</dd></div>}
          {session.pendingApprovalCount > 0 && (
            <div><dt>待审批</dt><dd>{session.pendingApprovalCount} 项</dd></div>
          )}
          {contextMeter && (
            <div><dt>上下文占用</dt><dd>{contextMeter.usagePercent}%{contextMeter.isEstimated ? '（估算）' : ''}</dd></div>
          )}
        </dl>
        <button type="button" className="hm-chat-glider-usage" onClick={() => {
          closePanel();
          onOpenUsage();
        }}>
          <Activity size={14} aria-hidden="true" />
          配额与用量
          <ArrowUpRight size={13} aria-hidden="true" />
        </button>
      </section>
    </div>
  );
}

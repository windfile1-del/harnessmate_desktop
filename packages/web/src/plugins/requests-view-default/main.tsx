import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { ApprovalRequest, ResolveApprovalRequest } from '@harnessmate/protocol';
import type { RuntimeRequestDto } from '@harnessmate/plugin-api';
import { ComposerPendingRequestBar, RiskRulesModal, RuntimeRequestReceiptBlock } from './ApprovalCenter';
import { NativeRequestDetailCard } from './native/NativeRequestDetailCard';
import type { NativeRequestViewItem } from './native/types';
import { getActiveRequestBridge, requestCall, startRequestView, useRequestViewStore, type RequestViewBridge } from './store';
import '../../styles/theme.css';

// A global editor can coexist with the chat queue in another root on the
// same page. Its calls must use this mount's bridge, never the queue singleton.
export function RequestViewSurface({ bridge }: { bridge?: RequestViewBridge }) {
  if (bridge?.slotId === 'requests-rules') return <section aria-label="风险规则编辑" className="h-full min-h-0 overflow-y-auto bg-[var(--bg-surface-solid)]">
    <RiskRulesModal bridge={bridge} />
  </section>;
  return <RequestQueue />;
}

export function nativeViewItem(fact: RuntimeRequestDto): NativeRequestViewItem {
  const meta = fact.presentation as any;
  const approval = fact.approval as unknown as ApprovalRequest;
  const pending = fact.status === 'pending';
  return { approvalId: fact.requestId, approval, ownerAgent: null, activity: null, workflow: null, meta,
    receipt: { ...meta, approvalId: fact.requestId, generation: fact.origin.driverGeneration,
      receiptState: pending ? 'pending' : fact.delivery === 'unknown' ? 'delivery_unknown' : fact.delivery === 'unavailable' ? 'connection_lost' : fact.status === 'expired' ? 'expired' : fact.status === 'cancelled' ? 'cancelled' : 'response_written' },
    scope: meta.scope, targetLineage: meta.targetLineage, isGenerationCurrent: pending, isRuntimeAttached: pending,
    isPending: pending, isActionable: pending && meta.canAnswer, canAnswer: pending && meta.canAnswer, canCancel: pending,
    isDetached: meta.isDetached, forwardedToParentSession: meta.forwardedToParentSession,
    options: meta.options ?? [], allowedOptionIds: meta.allowedOptionIds ?? [], securityWarnings: meta.securityWarnings ?? [],
    annotations: meta.annotations ?? [], riskLevel: meta.riskLevel ?? 'low' };
}
export function visibleRequests(requests: RuntimeRequestDto[], history = false) {
  return requests.filter(f => !f.closed && (history ? f.status !== 'pending' : f.status === 'pending'));
}
export function RequestQueue({ initialHistory = false }: { initialHistory?: boolean } = {}) {
  const { session, requests, mode, error, modeError, subscriptionError, refresh } = useRequestViewStore();
  const [page, setPage] = useState<'pending' | 'history' | 'rules' | null>(initialHistory ? 'history' : null);
  const [actionError, setActionError] = useState('');
  const contentRef = useRef<HTMLDivElement>(null);
  const lastPageButtonRef = useRef<HTMLButtonElement>(null);
  useEffect(() => startRequestView(), []);
  const expanded = page !== null;
  useEffect(() => {
    void getActiveRequestBridge()?.call('surface.action', {
      action: 'requests.setExpanded', expanded,
    }).catch(() => {});
  }, [expanded]);
  useLayoutEffect(() => {
    if (contentRef.current) contentRef.current.scrollTop = 0;
  }, [page]);
  const returnToChat = () => {
    setPage(null);
    lastPageButtonRef.current?.focus();
  };
  const pending = visibleRequests(requests);
  const visible = page === 'history' ? visibleRequests(requests, true) : pending;
  const tabs = [
    { id: 'pending', label: `待处理 (${pending.length})` },
    { id: 'history', label: '历史' },
    { id: 'rules', label: '风险规则' },
  ] as const;
  const resolve = async (id: string, input: ResolveApprovalRequest) => {
    try {
      const fact = requests.find(f => f.requestId === id);
      if (!fact) throw new Error('此请求已更新，请重新打开待处理列表。');
      const result = await requestCall<{ conflict: boolean }>('resolve', { requestId: id, expectedVersion: fact.version, ...input, actor: 'desktop' });
      await refresh(); return result;
    } finally { input.secretValue = undefined; }
  };
  return <section className="flex h-full min-h-0 min-w-0 flex-col text-[12px]" data-testid="request-plugin-queue" aria-label="请求与审批"
    onKeyDown={(event) => {
      if (!expanded || event.key !== 'Escape' || event.nativeEvent.isComposing || event.defaultPrevented) return;
      event.stopPropagation();
      returnToChat();
    }}>
    <div className="flex h-12 shrink-0 items-center gap-2 overflow-x-auto border-b border-[var(--border-hairline)] px-3 whitespace-nowrap">
      {tabs.map(({ id, label }) => (
        <button key={id} type="button" aria-pressed={page === id}
          className="cursor-pointer rounded-lg border border-[var(--border-hairline)] px-3 py-1 text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] aria-pressed:bg-[var(--bg-active)] aria-pressed:text-[var(--accent-indigo)]"
          onClick={(event) => {
            lastPageButtonRef.current = event.currentTarget;
            setActionError('');
            setPage(page === id ? null : id);
          }}>{label}</button>
      ))}
      {expanded && <button type="button" className="cursor-pointer rounded-lg px-3 py-1 text-[var(--accent-indigo)] hover:bg-[var(--bg-hover)]" onClick={returnToChat}>返回聊天</button>}
      {(error || modeError || subscriptionError) && <button type="button" role="status" className="shrink-0" onClick={() => void refresh()} title={[error, modeError, subscriptionError].filter(Boolean).join(' · ')}>状态可能过期 · 刷新</button>}
      {mode && <p className="ml-auto min-w-0 truncate text-[var(--text-muted)]" data-testid="request-mode-receipt" data-mode-status={mode.status} data-mode-execution={mode.execution}>
      {{ manual:'人工审批', accept_edits:'自动允许编辑', auto:'自动处理', plan:'只读计划' }[mode.requested]} ·
      {{ applied:'驱动已生效', pending_next_session:'等待新会话确认', unsupported:'不支持', rejected:'驱动拒绝', policy_handled:'由所选策略逐次处理' }[mode.status]} ·
      CLI 接受模式：{String(mode.driverAccepted?.modeId ?? mode.driverAccepted?.permissionMode ?? '尚未确认')}
    </p>}
    </div>
    {expanded && <div ref={contentRef} className="min-h-0 flex-1 overflow-y-auto overscroll-contain bg-[var(--bg-surface-solid)]" data-testid="request-plugin-page">
    {page === 'rules' ? <RiskRulesModal onClose={returnToChat} /> : <div key={page} className="mx-auto max-w-[960px] space-y-2 p-3">
    {[actionError, error, modeError, subscriptionError].filter(Boolean).map((warning, i) => <p key={i} role="alert">{warning}</p>)}
    {!visible.length && !error && <p className="py-4 text-[var(--text-muted)]">{page === 'history' ? '暂无审批历史' : '暂无待处理请求'}</p>}
    {visible.map(fact => <article key={fact.requestId} className="rounded-lg border border-[var(--border-hairline)] p-2 [overflow-wrap:anywhere]" data-request-id={fact.requestId}>
      <p>{fact.approval.summary as string} · {fact.sessionId === session?.id ? '当前会话' : fact.sessionId}</p>
      {fact.status === 'pending' ? fact.presentation ? <NativeRequestDetailCard item={nativeViewItem(fact)} onResolveNative={async (id, native) => {
        const result = await requestCall<{ conflict: boolean; request: RuntimeRequestDto }>('resolve', { requestId: id, expectedVersion: fact.version, actor: 'desktop', native }); await refresh();
        return { conflict: result.conflict, receiptId: String(fact.presentation?.receiptId ?? ''), receiptState: nativeViewItem(result.request).receipt.receiptState };
      }} /> : session && <ComposerPendingRequestBar session={{ ...session, id: fact.sessionId }} pendingRequests={[fact.approval as unknown as ApprovalRequest]} onResolve={resolve} /> : <>
        {fact.decisionReceipt?.optionId && <p>原生选项：{fact.decisionReceipt.optionId} · 范围：{fact.decisionReceipt.scope}</p>}
        <RuntimeRequestReceiptBlock kind={(fact.approval.kind ?? 'command_approval') as ApprovalRequest['kind'] & string} title={String(fact.approval.toolName)} receiptText={`${fact.status} · ${fact.delivery}`} requestStatus={fact.status as ApprovalRequest['status']} resolvedBy={fact.approval.resolvedBy as ApprovalRequest['resolvedBy']} />
        <button type="button" className="mt-1 cursor-pointer rounded px-2 py-1 text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]" aria-label={`关闭 ${fact.requestId}`} onClick={async () => {
          setActionError('');
          try {
            await requestCall('close', { requestId: fact.requestId });
            await refresh();
          } catch (failure) {
            setActionError(failure instanceof Error ? failure.message : String(failure));
          }
        }}>关闭</button>
      </>}
    </article>)}
    </div>}
    </div>}
  </section>;
}

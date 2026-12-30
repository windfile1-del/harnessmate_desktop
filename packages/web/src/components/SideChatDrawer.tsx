import type {
  HarnessInfo,
  ReasoningEffort,
  Session,
  SideChatMessage,
  SideChatRequest,
} from '@harnessmate/protocol';
import { GitFork, Loader2, MessageSquareDashed, RotateCcw, Send, Trash2 } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { daemonApi } from '../api/client';
import { useAppStore } from '../stores/app-store';

const LEGACY_QUICK_PROMPTS: ReadonlyArray<{ label: string; prompt: string }> = [
  { label: '总结当前进展', prompt: '请结合主会话近期上下文，用 3–5 条要点总结当前进展与已完成改动。' },
  { label: '解释刚才的报错', prompt: '请解释主会话中最近一次报错或阻塞的根本原因，并给出排查思路。' },
  { label: '梳理下一步风险', prompt: '基于当前进度，下一步最容易踩坑或遗漏的风险点有哪些？' },
];

export function SideChatView({
  session,
  harnesses = [],
  messages,
  sending,
  promoting,
  onSend,
  onClear,
  onPromote,
}: {
  session: Session;
  harnesses?: readonly HarnessInfo[];
  messages: SideChatMessage[];
  sending: boolean;
  promoting: boolean;
  onSend: (text: string, options?: Omit<SideChatRequest, 'text'>) => void;
  onClear: () => void;
  onPromote: (targetHarnessId?: string) => void;
}) {
  const [draft, setDraft] = useState('');
  const [selectedEngine, setSelectedEngine] = useState('');
  const [selectedModel, setSelectedModel] = useState('');
  const [selectedEffort, setSelectedEffort] = useState<'' | ReasoningEffort>('');

  useEffect(() => {
    setSelectedEngine('');
    setSelectedModel('');
    setSelectedEffort('');
  }, [session.id]);

  const readyHarnesses = useMemo(
    () => harnesses.filter((h) => h.health === 'ready'),
    [harnesses],
  );
  const isFollowingMainEngine = !selectedEngine || selectedEngine === session.harnessId;
  const effectiveHarnessId = selectedEngine || session.harnessId;
  const targetHarness = useMemo(
    () =>
      harnesses.find((h) => h.id === effectiveHarnessId) ??
      harnesses.find((h) => h.kind === effectiveHarnessId) ??
      null,
    [harnesses, effectiveHarnessId],
  );
  const availableModels = useMemo(() => {
    const base = [...(targetHarness?.models ?? [])];
    if (isFollowingMainEngine && session.model && !base.some((m) => m.id === session.model)) {
      base.unshift({ id: session.model, displayName: session.model });
    }
    return base;
  }, [targetHarness, isFollowingMainEngine, session.model]);

  const effectiveModel = selectedModel
    ? selectedModel
    : isFollowingMainEngine
      ? (session.model ?? targetHarness?.defaultModelId ?? null)
      : (targetHarness?.defaultModelId ?? null);

  const selectedModelInfo = availableModels.find((m) => m.id === effectiveModel) ?? null;
  const supportedEfforts: ReasoningEffort[] = selectedModelInfo?.supportedEfforts?.length
    ? selectedModelInfo.supportedEfforts
    : (targetHarness?.capabilities.reasoningEfforts ?? []);

  const isFollowingMain =
    isFollowingMainEngine &&
    (!selectedModel || selectedModel === (session.model ?? '')) &&
    (!selectedEffort || selectedEffort === (session.reasoningEffort ?? ''));

  const expectedMode =
    isFollowingMain &&
    Boolean(targetHarness?.capabilitiesV2?.supportsNativeSideChat) &&
    Boolean(session.nativeSessionId)
      ? 'native'
      : 'context_injection';

  const latestContextLabel = useMemo(() => {
    for (let i = messages.length - 1; i >= 0; i--) {
      const label = messages[i]?.contextMeta?.summaryLabel;
      if (label) return label;
    }
    return null;
  }, [messages]);

  const handleEngineChange = (nextEngine: string) => {
    if (!nextEngine || nextEngine === session.harnessId) {
      setSelectedEngine('');
      setSelectedModel('');
      setSelectedEffort('');
      return;
    }
    setSelectedEngine(nextEngine);
    setSelectedModel('');
    setSelectedEffort('');
  };

  const handleSubmit = (overridePrompt?: string) => {
    const trimmed = (overridePrompt ?? draft).trim();
    if (!trimmed || sending) return;
    if (overridePrompt === undefined) setDraft('');
    const opts: Omit<SideChatRequest, 'text'> = {
      harnessId: effectiveHarnessId,
    };
    if (isFollowingMainEngine) {
      opts.model = selectedModel ? selectedModel : session.model;
      if (selectedEffort) {
        opts.reasoningEffort = selectedEffort;
      } else if (selectedModel && selectedModel !== (session.model ?? '')) {
        opts.reasoningEffort = null;
      } else if (session.reasoningEffort) {
        opts.reasoningEffort = session.reasoningEffort;
      }
    } else {
      opts.model = selectedModel ? selectedModel : null;
      opts.reasoningEffort = selectedEffort ? selectedEffort : null;
    }
    onSend(trimmed, opts);
  };

  return (
    <div className="flex h-full flex-col gap-3">
      <div
        className="flex flex-col gap-2 rounded-xl px-3 py-2 text-[11.5px]"
        style={{
          backgroundColor: 'var(--bg-surface)',
          border: '1px solid var(--border-hairline)',
        }}
      >
        <div className="flex items-center justify-between gap-2">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-1.5 font-semibold text-[var(--text-primary)]">
              <MessageSquareDashed size={13.5} className="text-[var(--accent-indigo)]" />
              <span>Side Chat 侧栏问答</span>
              <span
                className="rounded-full px-1.5 py-0.5 text-[10px] font-medium"
                style={{
                  backgroundColor: 'var(--accent-indigo-soft)',
                  color: 'var(--accent-indigo)',
                }}
              >
                {expectedMode === 'native' ? '原生侧聊' : '只读旁路'}
              </span>
            </div>
            <p className="mt-0.5 truncate text-[10.5px] text-[var(--text-muted)]">
              {latestContextLabel ?? '读取当前工作区与账本上下文，绝不污染主会话时间线'}
            </p>
          </div>
          <div className="flex shrink-0 items-center gap-1">
            {!isFollowingMain && (
              <button
                type="button"
                onClick={() => handleEngineChange('')}
                title="恢复跟随主会话的引擎与模型"
                className="inline-flex cursor-pointer items-center gap-1 rounded-lg px-2 py-1 text-[10.5px] font-medium text-[var(--accent-indigo)] hover:bg-[var(--bg-hover)]"
                style={{ border: '1px solid var(--border-hairline)' }}
              >
                <RotateCcw size={11} />
                <span>跟随主会话</span>
              </button>
            )}
            <button
              type="button"
              disabled={messages.length === 0 || promoting}
              onClick={() => onPromote(effectiveHarnessId)}
              title="将侧栏讨论升级为正式分叉子会话"
              className="inline-flex cursor-pointer items-center gap-1 rounded-lg px-2 py-1 text-[11px] font-medium text-[var(--accent-indigo)] hover:bg-[var(--bg-hover)] disabled:opacity-40"
              style={{ border: '1px solid var(--border-focus)' }}
            >
              <GitFork size={11.5} />
              <span>{promoting ? '升级中...' : '升级为分叉'}</span>
            </button>
            <button
              type="button"
              disabled={messages.length === 0}
              onClick={onClear}
              title="清空侧栏临时对话"
              className="cursor-pointer rounded-lg p-1 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--accent-rose)] disabled:opacity-35"
            >
              <Trash2 size={12.5} />
            </button>
          </div>
        </div>

        {(readyHarnesses.length > 0 || availableModels.length > 0) && (
          <div className="grid grid-cols-2 gap-1.5">
            <select
              aria-label="侧聊引擎"
              value={selectedEngine}
              disabled={sending}
              onChange={(e) => handleEngineChange(e.target.value)}
              className="rounded-lg px-2 py-1 text-[11px] text-[var(--text-primary)]"
              style={{
                backgroundColor: 'var(--bg-elevated, var(--bg-surface))',
                border: '1px solid var(--border-hairline)',
              }}
            >
              <option value="">跟随主会话（{targetHarness?.displayName ?? session.harnessId}）</option>
              {readyHarnesses.map((h) => (
                <option key={h.id} value={h.id}>
                  {h.displayName}
                </option>
              ))}
            </select>
            <select
              aria-label="侧聊模型"
              value={selectedModel}
              disabled={sending}
              onChange={(e) => {
                setSelectedModel(e.target.value);
                setSelectedEffort('');
              }}
              className="rounded-lg px-2 py-1 text-[11px] text-[var(--text-primary)]"
              style={{
                backgroundColor: 'var(--bg-elevated, var(--bg-surface))',
                border: '1px solid var(--border-hairline)',
              }}
            >
              <option value="">
                {isFollowingMainEngine
                  ? `跟随主会话（${session.model ?? '引擎默认'}）`
                  : `引擎默认${targetHarness?.defaultModelId ? `（${targetHarness.defaultModelId}）` : ''}`}
              </option>
              {availableModels.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.displayName || m.id}
                </option>
              ))}
            </select>
            {supportedEfforts.length > 0 && (
              <select
                aria-label="侧聊思考强度"
                value={selectedEffort}
                disabled={sending}
                onChange={(e) => setSelectedEffort((e.target.value || '') as '' | ReasoningEffort)}
                className="col-span-2 rounded-lg px-2 py-1 text-[11px] text-[var(--text-primary)]"
                style={{
                  backgroundColor: 'var(--bg-elevated, var(--bg-surface))',
                  border: '1px solid var(--border-hairline)',
                }}
              >
                <option value="">
                  {isFollowingMainEngine && !selectedModel && session.reasoningEffort
                    ? `跟随主会话（${session.reasoningEffort}）`
                    : '默认思考强度'}
                </option>
                {supportedEfforts.map((eff) => (
                  <option key={eff} value={eff}>
                    {eff}
                  </option>
                ))}
              </select>
            )}
          </div>
        )}
      </div>

      <div className="flex-1 space-y-2.5 overflow-y-auto pr-0.5">
        {messages.length === 0 ? (
          <div className="space-y-2.5 rounded-xl border border-dashed border-[var(--border-hairline)] p-4 text-center text-[11.5px] text-[var(--text-muted)]">
            <p>
              随时向 <span className="font-mono-code text-[var(--text-primary)]">{targetHarness?.displayName ?? effectiveHarnessId}</span>
              {effectiveModel ? ` (${effectiveModel})` : ''} 询问报错解释、设计备选方案或代码片段，不留痕迹地探索。
            </p>
            <div className="flex flex-wrap justify-center gap-1.5">
              {LEGACY_QUICK_PROMPTS.map((item) => (
                <button
                  key={item.label}
                  type="button"
                  disabled={sending}
                  onClick={() => handleSubmit(item.prompt)}
                  className="cursor-pointer rounded-full px-2.5 py-1 text-[11px] text-[var(--text-primary)] hover:bg-[var(--bg-hover)] disabled:opacity-40"
                  style={{ border: '1px solid var(--border-hairline)' }}
                >
                  {item.label}
                </button>
              ))}
            </div>
          </div>
        ) : (
          messages.map((msg) => (
            <div
              key={msg.id}
              className="rounded-xl px-3 py-2 text-[12px] leading-relaxed"
              style={{
                backgroundColor:
                  msg.role === 'user' ? 'var(--accent-indigo-soft)' : 'var(--bg-surface)',
                border: '1px solid var(--border-hairline)',
                color: 'var(--text-primary)',
              }}
            >
              <div className="mb-1 flex flex-wrap items-center justify-between gap-1 text-[10px] text-[var(--text-muted)]">
                <span className="font-medium uppercase">
                  {msg.role === 'user' ? '你' : `Side Chat · ${msg.harnessId ?? session.harnessId}`}
                </span>
                <div className="flex flex-wrap items-center gap-1">
                  {msg.model && (
                    <span className="rounded px-1.5 py-0.5 font-mono-code" style={{ backgroundColor: 'var(--bg-hover)' }}>
                      {msg.model}
                    </span>
                  )}
                  {msg.role === 'assistant' && (
                    <span className="rounded px-1.5 py-0.5" style={{ backgroundColor: 'var(--bg-hover)' }}>
                      {msg.mode === 'native' ? '原生侧聊' : '只读旁路'}
                    </span>
                  )}
                </div>
              </div>
              <div className="whitespace-pre-wrap break-words">{msg.text}</div>
              {msg.role === 'assistant' && msg.contextMeta?.summaryLabel && (
                <div className="mt-1.5 text-[10px] text-[var(--text-muted)]">
                  {msg.contextMeta.summaryLabel}
                </div>
              )}
            </div>
          ))
        )}
      </div>

      <div className="flex items-end gap-1.5">
        <textarea
          rows={2}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault();
              handleSubmit();
            }
          }}
          placeholder="临时提问（不写入主时间线）..."
          className="min-w-0 flex-1 resize-none rounded-xl px-2.5 py-2 text-[12px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none"
          style={{
            backgroundColor: 'var(--bg-surface)',
            border: '1px solid var(--border-strong)',
          }}
        />
        <button
          type="button"
          disabled={!draft.trim() || sending}
          onClick={() => handleSubmit()}
          aria-label="发送 Side Chat 提问"
          className="flex h-9 w-9 shrink-0 cursor-pointer items-center justify-center rounded-xl text-white disabled:opacity-40"
          style={{ backgroundColor: 'var(--accent-indigo)' }}
        >
          {sending ? <Loader2 size={14} className="animate-spin" /> : <Send size={14} />}
        </button>
      </div>
    </div>
  );
}

export function SideChatDrawer({ session }: { session: Session }) {
  const { harnesses, selectSession, refreshAll, pushToast } = useAppStore();
  const [messages, setMessages] = useState<SideChatMessage[]>([]);
  const [sending, setSending] = useState(false);
  const [promoting, setPromoting] = useState(false);

  useEffect(() => {
    let active = true;
    void daemonApi
      .getSideChat(session.id)
      .then((res) => {
        if (active) setMessages(res.messages);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [session.id]);

  return (
    <SideChatView
      session={session}
      harnesses={harnesses}
      messages={messages}
      sending={sending}
      promoting={promoting}
      onSend={async (text, options) => {
        setSending(true);
        try {
          const res = await daemonApi.sendSideChat(session.id, {
            text,
            ...(options?.harnessId ? { harnessId: options.harnessId } : {}),
            ...(options?.model !== undefined ? { model: options.model } : {}),
            ...(options?.reasoningEffort !== undefined ? { reasoningEffort: options.reasoningEffort } : {}),
          });
          setMessages(res.messages);
        } catch (err) {
          pushToast({
            kind: 'error',
            title: 'Side Chat 发送失败',
            body: err instanceof Error ? err.message : String(err),
          });
        } finally {
          setSending(false);
        }
      }}
      onClear={async () => {
        await daemonApi.clearSideChat(session.id).catch(() => {});
        setMessages([]);
      }}
      onPromote={async (targetHarnessId) => {
        setPromoting(true);
        try {
          const res = await daemonApi.promoteSideChat(session.id, {
            ...(targetHarnessId ? { targetHarnessId } : {}),
          });
          setMessages([]);
          await refreshAll();
          await selectSession(res.session.id);
          pushToast({
            kind: 'success',
            title: '已升级为正式分叉子会话',
            body: res.notice,
          });
        } catch (err) {
          pushToast({
            kind: 'error',
            title: '升级分叉失败',
            body: err instanceof Error ? err.message : String(err),
          });
        } finally {
          setPromoting(false);
        }
      }}
    />
  );
}

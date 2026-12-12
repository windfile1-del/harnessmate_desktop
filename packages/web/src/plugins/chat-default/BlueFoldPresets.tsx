import type { HarnessInfo, Session } from '@harnessmate/protocol';
import { SlidersHorizontal, Trash2, X } from 'lucide-react';
import { useId, useRef, useState } from 'react';
import {
  readBlueFoldPresets,
  sameBlueFoldPreset,
  saveBlueFoldPresets,
  validateBlueFoldPreset,
  type BlueFoldPreset,
} from './blue-fold-actions';

const presetLabel = (harness: HarnessInfo | undefined, model: string | null) =>
  harness?.models.find((item) => item.id === model)?.displayName ?? model ?? 'CLI 默认模型';

export function BlueFoldPresets({ session, harnesses, disabled, apply }: {
  session: Session;
  harnesses: readonly HarnessInfo[];
  disabled: boolean;
  apply: (preset: BlueFoldPreset, originHarnessId: string) => Promise<void>;
}) {
  const id = useId();
  const panel = useRef<HTMLElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const pendingRef = useRef(false);
  const [items, setItems] = useState(readBlueFoldPresets);
  const [name, setName] = useState('');
  const [armed, setArmed] = useState<{ preset: BlueFoldPreset; originHarnessId: string }>();
  const [applying, setApplying] = useState(false);
  const [error, setError] = useState('');
  const source = harnesses.find((harness) => harness.id === session.harnessId);

  function close() {
    setArmed(undefined);
    panel.current?.hidePopover();
    trigger.current?.focus({ preventScroll: true });
  }

  function save(event: React.FormEvent) {
    event.preventDefault();
    if (disabled || items.length >= 24) return;
    const next = {
      id: crypto.randomUUID(),
      name: name.trim().slice(0, 26) || presetLabel(source, session.model).slice(0, 26),
      harnessId: session.harnessId,
      model: session.model,
      effort: session.reasoningEffort,
    };
    setItems(saveBlueFoldPresets([next, ...items]));
    setName('');
    setError('');
  }

  async function applyNow(preset: BlueFoldPreset, originHarnessId: string) {
    if (disabled || pendingRef.current || session.harnessId !== originHarnessId) return;
    const invalid = validateBlueFoldPreset(harnesses.find((harness) => harness.id === preset.harnessId), preset);
    if (invalid) { setError(invalid); return; }
    pendingRef.current = true;
    setApplying(true);
    setError('');
    try {
      await apply(preset, originHarnessId);
      close();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : '未能应用配置');
    } finally {
      pendingRef.current = false;
      setApplying(false);
    }
  }

  return <>
    <button
      ref={trigger}
      type="button"
      aria-label="常用配置"
      title="常用配置：保存实际引擎、模型及思考档"
      popoverTarget={id}
      disabled={disabled}
      className="hm-blue-fold-preset-trigger"
    >
      <SlidersHorizontal size={13} aria-hidden="true" /><span>常用配置</span>
    </button>
    <section
      ref={panel}
      id={id}
      role="dialog"
      aria-label="常用配置"
      popover="auto"
      className="hm-blue-fold-presets"
      onToggle={(event) => {
        if (!(event.currentTarget as HTMLElement).matches(':popover-open')) {
          setArmed(undefined);
          setError('');
        }
      }}
    >
      <header><div><strong>常用配置</strong><small>引擎 / 模型 / 思考档</small></div>
        <button type="button" onClick={close} aria-label="关闭常用配置"><X size={15} /></button>
      </header>
      <p className="hm-blue-fold-preset-current" data-testid="blue-fold-preset-current">
        {source?.displayName ?? session.harnessId} · {presetLabel(source, session.model)} · {session.reasoningEffort ?? '默认推理'}
      </p>
      {armed ? <div className="hm-blue-fold-preset-confirm" role="group" aria-label="确认切换引擎">
        <p>切换到 <strong>{harnesses.find((harness) => harness.id === armed.preset.harnessId)?.displayName ?? armed.preset.harnessId}</strong>？保留当前会话、历史和草稿，不会发送消息。</p>
        <div>
          <button type="button" disabled={applying} onClick={() => setArmed(undefined)}>返回</button>
          <button type="button" disabled={disabled || applying || session.harnessId !== armed.originHarnessId}
            onClick={() => void applyNow(armed.preset, armed.originHarnessId)}>确认切换引擎</button>
        </div>
      </div> : <>
        <form onSubmit={save}>
          <input value={name} maxLength={26} onChange={(event) => setName(event.currentTarget.value)}
            aria-label="配置名称" placeholder="配置名称（可选）" />
          <button type="submit" disabled={disabled || items.length >= 24}>保存当前配置</button>
        </form>
        {items.length === 0
          ? <p className="hm-blue-fold-preset-empty">还没有保存的配置。</p>
          : <ul>
            {items.map((preset) => {
              const target = harnesses.find((harness) => harness.id === preset.harnessId);
              const invalid = validateBlueFoldPreset(target, preset);
              const current = sameBlueFoldPreset(session, preset);
              return <li key={preset.id}>
                <div><strong>{preset.name}</strong>
                  <small>{target?.displayName ?? preset.harnessId} · {presetLabel(target, preset.model)} · {preset.effort ?? '默认推理'}</small>
                  {invalid && <small>{invalid}</small>}
                </div>
                <button type="button" disabled={disabled || applying || current || Boolean(invalid)}
                  onClick={() => {
                    if (preset.harnessId === session.harnessId) void applyNow(preset, session.harnessId);
                    else { setError(''); setArmed({ preset, originHarnessId: session.harnessId }); }
                  }}>{current ? '当前' : '应用'}</button>
                <button type="button" disabled={applying} aria-label={`删除配置 ${preset.name}`}
                  onClick={() => setItems(saveBlueFoldPresets(items.filter((item) => item.id !== preset.id)))}>
                  <Trash2 size={13} />
                </button>
              </li>;
            })}
          </ul>}
      </>}
      {error && <p role="alert">{error}</p>}
    </section>
  </>;
}

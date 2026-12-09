import { useEffect, useState } from 'react';
import { dispatchHmUiEvent, playCrystalSfx } from '../../lib/atmosphere';
import { copyText } from '../../lib/clipboard';

export function SelectionActionBar({
  onAppendNote,
  onNotify,
}: {
  onAppendNote: (text: string) => void;
  onNotify?: (title: string) => void;
}) {
  const [bar, setBar] = useState<{ x: number; y: number; text: string } | null>(null);

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const onMouseUp = (e: MouseEvent) => {
      const target = e.target as HTMLElement | null;
      if (target?.closest('[data-selection-bar]') || target?.closest('input, textarea')) return;
      clearTimeout(timer);
      timer = setTimeout(() => {
        const sel = window.getSelection();
        const text = sel?.toString().trim() ?? '';
        if (text.length < 3 || !sel || sel.rangeCount === 0) {
          setBar(null);
          return;
        }
        const rect = sel.getRangeAt(0).getBoundingClientRect();
        if (rect.width <= 0) {
          setBar(null);
          return;
        }
        setBar({
          x: Math.max(120, Math.min(window.innerWidth - 120, rect.left + rect.width / 2)),
          y: Math.max(58, rect.top - 10),
          text,
        });
      }, 15);
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setBar(null);
    };

    document.addEventListener('mouseup', onMouseUp);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      clearTimeout(timer);
      document.removeEventListener('mouseup', onMouseUp);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, []);

  if (!bar) return null;

  const snippet = bar.text.length > 360 ? `${bar.text.slice(0, 360)}…` : bar.text;

  return (
    <div
      data-selection-bar
      className="hm-liquid-strong animate-fade-up fixed z-50 inline-flex -translate-x-1/2 -translate-y-full items-center gap-0.5 rounded-full p-1"
      style={{ left: bar.x, top: bar.y }}
    >
      <button
        type="button"
        onClick={() => {
          playCrystalSfx('tap');
          dispatchHmUiEvent('hm:insert-draft', {
            text: `请详细解释以下内容：\n> ${snippet}\n`,
            replace: false,
          });
          dispatchHmUiEvent('hm:loomi-say', {
            mood: 'happy',
            text: '已把选中内容送进输入框，随时发送 ✨',
          });
          setBar(null);
        }}
        className="cursor-pointer rounded-full px-2.5 py-1 text-[11px] font-semibold text-[var(--text-primary)] hover:bg-[var(--bg-active)]"
      >
        ✨ 解释选中
      </button>
      <button
        type="button"
        onClick={() => {
          playCrystalSfx('tap');
          onAppendNote(snippet);
          onNotify?.('已收藏到悬浮便签 📝');
          setBar(null);
        }}
        className="cursor-pointer rounded-full px-2.5 py-1 text-[11px] font-semibold text-[var(--text-secondary)] hover:bg-[var(--bg-active)] hover:text-[var(--text-primary)]"
      >
        📝 存便签
      </button>
      <button
        type="button"
        onClick={() => {
          playCrystalSfx('tap');
          void copyText(bar.text);
          onNotify?.('已复制选中文本 📋');
          setBar(null);
        }}
        className="cursor-pointer rounded-full px-2.5 py-1 text-[11px] font-semibold text-[var(--text-secondary)] hover:bg-[var(--bg-active)] hover:text-[var(--text-primary)]"
      >
        📋 复制
      </button>
    </div>
  );
}

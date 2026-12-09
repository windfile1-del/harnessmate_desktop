import { useEffect, useState } from 'react';
import { playCrystalSfx } from '../../lib/atmosphere';

export interface RadialMenuItem {
  id: string;
  icon: string;
  label: string;
  onSelect: () => void;
}

const OFFSETS: Array<[number, number]> = [
  [0, -92],
  [98, -48],
  [98, 48],
  [0, 92],
  [-98, 48],
  [-98, -48],
];

const ITEM_W = 104;
const ITEM_H = 38;

export function RadialMenu({
  items,
}: {
  items: RadialMenuItem[];
}) {
  const [pos, setPos] = useState<{ x: number; y: number } | null>(null);

  useEffect(() => {
    const openAt = (x: number, y: number) => {
      const cx = Math.max(165, Math.min(window.innerWidth - 165, x));
      const cy = Math.max(132, Math.min(window.innerHeight - 132, y));
      setPos({ x: cx, y: cy });
      playCrystalSfx('tap');
    };

    const onContextMenu = (e: MouseEvent) => {
      const target = e.target as HTMLElement | null;
      if (
        !target ||
        target.closest('input, textarea, select, a, [contenteditable="true"], [data-no-radial]')
      ) {
        return;
      }
      const sel = window.getSelection()?.toString().trim();
      if (sel) return;
      e.preventDefault();
      openAt(e.clientX, e.clientY);
    };

    const onOpenEvent = (e: Event) => {
      const detail = (e as CustomEvent<{ x?: number; y?: number }>).detail;
      openAt(detail?.x ?? window.innerWidth / 2, detail?.y ?? window.innerHeight / 2);
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setPos(null);
      if (e.altKey && e.code === 'Space') {
        e.preventDefault();
        openAt(window.innerWidth / 2, window.innerHeight / 2);
      }
    };

    window.addEventListener('contextmenu', onContextMenu);
    window.addEventListener('hm:open-radial', onOpenEvent);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('contextmenu', onContextMenu);
      window.removeEventListener('hm:open-radial', onOpenEvent);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, []);

  if (!pos) return null;

  return (
    <>
      <div
        className="fixed inset-0 z-50"
        onClick={() => setPos(null)}
        onContextMenu={(e) => {
          e.preventDefault();
          setPos(null);
        }}
      />
      <div
        role="menu"
        aria-label="星轨快捷轮盘"
        className="pointer-events-none fixed z-50 h-0 w-0"
        style={{ left: pos.x, top: pos.y }}
      >
        {/* Subtle orbital ring guide */}
        <div
          aria-hidden="true"
          className="pointer-events-none absolute -top-[92px] -left-[92px] h-[184px] w-[184px] rounded-full border border-dashed border-[var(--lg-border-strong)] opacity-55"
        />

        {/* Center close star */}
        <button
          type="button"
          onClick={() => setPos(null)}
          title="关闭星轮"
          style={{ left: -24, top: -24 }}
          className="hm-liquid-strong pointer-events-auto absolute grid h-12 w-12 cursor-pointer place-items-center rounded-full text-[16px] text-[var(--accent-star)] transition-transform hover:scale-110"
        >
          ✦
        </button>

        {/* Positioned via left/top (never transform) so pop/hover animations can never collapse items */}
        {items.slice(0, 6).map((item, idx) => {
          const [dx, dy] = OFFSETS[idx] ?? [0, 0];
          return (
            <button
              key={item.id}
              type="button"
              role="menuitem"
              onClick={() => {
                setPos(null);
                playCrystalSfx('tap');
                item.onSelect();
              }}
              style={{
                left: dx - ITEM_W / 2,
                top: dy - ITEM_H / 2,
                width: ITEM_W,
                height: ITEM_H,
                animationDelay: `${idx * 24}ms`,
              }}
              className="hm-liquid-strong hm-radial-item pointer-events-auto absolute flex cursor-pointer items-center justify-center gap-1.5 rounded-full px-2.5 text-[11.5px] font-semibold whitespace-nowrap text-[var(--text-primary)] transition-transform hover:scale-108"
            >
              <span>{item.icon}</span>
              <span>{item.label}</span>
            </button>
          );
        })}
      </div>
    </>
  );
}

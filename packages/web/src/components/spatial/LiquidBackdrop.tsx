import { useEffect, useRef } from 'react';
import {
  getSavedAtmosphere,
  getSavedParticleLevel,
  subscribeAtmosphere,
  type AtmosphereId,
  type ParticleLevel,
} from '../../lib/atmosphere';

interface BgPalette {
  base: [string, string, string];
  blobs: Array<{ c: string; x: number; y: number; r: number; sx: number; sy: number }>;
  dust: string[];
  lineFar: string;
  lineNear: string;
  lineCursor: string;
  ripple: string;
  isLight: boolean;
}

const PALETTES: Record<AtmosphereId, BgPalette> = {
  obsidian: {
    base: ['#050712', '#0a1026', '#0d0920'],
    blobs: [
      { c: 'rgba(99, 102, 241, 0.50)', x: 0.22, y: 0.22, r: 0.42, sx: 0.42, sy: 0.31 },
      { c: 'rgba(14, 165, 233, 0.42)', x: 0.78, y: 0.26, r: 0.38, sx: -0.35, sy: 0.44 },
      { c: 'rgba(192, 132, 252, 0.38)', x: 0.52, y: 0.80, r: 0.44, sx: 0.30, sy: -0.36 },
      { c: 'rgba(52, 211, 153, 0.20)', x: 0.14, y: 0.78, r: 0.32, sx: 0.28, sy: 0.26 },
    ],
    dust: ['#e0e7ff', '#67e8f9', '#c4b5fd', '#fde68a'],
    lineFar: 'rgba(165, 180, 252, 0.08)',
    lineNear: 'rgba(165, 180, 252, 0.16)',
    lineCursor: 'rgba(165, 180, 252, 0.26)',
    ripple: 'rgba(165,243,252,',
    isLight: false,
  },
  aurora: {
    base: ['#010810', '#041724', '#080e24'],
    blobs: [
      { c: 'rgba(6, 182, 212, 0.54)', x: 0.24, y: 0.20, r: 0.44, sx: 0.46, sy: 0.30 },
      { c: 'rgba(16, 185, 129, 0.46)', x: 0.74, y: 0.32, r: 0.40, sx: -0.38, sy: 0.42 },
      { c: 'rgba(168, 85, 247, 0.42)', x: 0.48, y: 0.82, r: 0.42, sx: 0.33, sy: -0.34 },
      { c: 'rgba(56, 189, 248, 0.30)', x: 0.86, y: 0.78, r: 0.34, sx: -0.25, sy: -0.28 },
    ],
    dust: ['#a5f3fc', '#6ee7b7', '#e9d5ff', '#fde047'],
    lineFar: 'rgba(103, 232, 249, 0.08)',
    lineNear: 'rgba(103, 232, 249, 0.16)',
    lineCursor: 'rgba(103, 232, 249, 0.26)',
    ripple: 'rgba(165,243,252,',
    isLight: false,
  },
  frost: {
    base: ['#dbeafe', '#eef2ff', '#f5f3ff'],
    blobs: [
      { c: 'rgba(129, 140, 248, 0.40)', x: 0.20, y: 0.22, r: 0.44, sx: 0.38, sy: 0.28 },
      { c: 'rgba(56, 189, 248, 0.38)', x: 0.80, y: 0.24, r: 0.42, sx: -0.34, sy: 0.36 },
      { c: 'rgba(244, 114, 182, 0.26)', x: 0.54, y: 0.84, r: 0.40, sx: 0.30, sy: -0.30 },
      { c: 'rgba(167, 243, 208, 0.38)', x: 0.16, y: 0.76, r: 0.36, sx: 0.26, sy: 0.24 },
    ],
    dust: ['#6366f1', '#0284c7', '#ec4899', '#ffffff'],
    lineFar: 'rgba(99, 102, 241, 0.07)',
    lineNear: 'rgba(99, 102, 241, 0.14)',
    lineCursor: 'rgba(99, 102, 241, 0.22)',
    ripple: 'rgba(79,70,229,',
    isLight: true,
  },
  rose: {
    base: ['#120714', '#220e24', '#180c18'],
    blobs: [
      { c: 'rgba(244, 114, 182, 0.48)', x: 0.22, y: 0.24, r: 0.44, sx: 0.40, sy: 0.32 },
      { c: 'rgba(251, 146, 60, 0.40)', x: 0.78, y: 0.28, r: 0.40, sx: -0.36, sy: 0.38 },
      { c: 'rgba(168, 85, 247, 0.38)', x: 0.50, y: 0.82, r: 0.44, sx: 0.32, sy: -0.34 },
      { c: 'rgba(253, 224, 71, 0.18)', x: 0.85, y: 0.78, r: 0.32, sx: -0.24, sy: -0.26 },
    ],
    dust: ['#fbcfe8', '#fed7aa', '#fef08a', '#e9d5ff'],
    lineFar: 'rgba(249, 168, 212, 0.08)',
    lineNear: 'rgba(249, 168, 212, 0.15)',
    lineCursor: 'rgba(249, 168, 212, 0.24)',
    ripple: 'rgba(249,168,212,',
    isLight: false,
  },
};

/** Background fluid canvas renders at 0.75x resolution (~44% fewer pixels) & 30fps to minimize backdrop-filter GPU load. */
const BG_SCALE = 0.75;
const BG_FRAME_MS = 33; // ~30fps

export function LiquidBackdrop() {
  const bgRef = useRef<HTMLCanvasElement>(null);
  const rippleRef = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    if (typeof window === 'undefined' || typeof document === 'undefined') return;
    const bgCanvas = bgRef.current;
    const rpCanvas = rippleRef.current;
    if (!bgCanvas || !rpCanvas) return;
    const bgc = bgCanvas.getContext('2d', { alpha: false });
    const rpc = rpCanvas.getContext('2d');
    if (!bgc || !rpc) return;

    let atm: AtmosphereId = getSavedAtmosphere();
    let pLevel: ParticleLevel = getSavedParticleLevel();
    const reduced = () => Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches);

    let viewW = window.innerWidth;
    let viewH = window.innerHeight;
    let W = Math.max(1, Math.round(viewW * BG_SCALE));
    let H = Math.max(1, Math.round(viewH * BG_SCALE));
    let mx = W / 2;
    let my = H / 2;
    let t = 0;
    let rafId = 0;
    let lastBgTs = 0;
    let rippleDirty = false;
    let cachedBaseGrad: CanvasGradient | null = null;
    let cachedGradKey = '';

    // Throttled .hm-glint pointer tracking (avoids per-pixel getBoundingClientRect layout thrashing)
    let pendingGlintEl: HTMLElement | null = null;
    let cachedGlintEl: HTMLElement | null = null;
    let cachedGlintRect: DOMRect | null = null;
    let pendingGlintX = 0;
    let pendingGlintY = 0;
    let glintRafId = 0;

    const dust: Array<{
      x: number; y: number; vx: number; vy: number; r: number; depth: number; phase: number; ci: number;
    }> = [];
    const ripples: Array<{ x: number; y: number; r: number; maxR: number; alpha: number }> = [];

    const initDust = () => {
      dust.length = 0;
      for (let i = 0; i < 46; i++) {
        const depth = 0.45 + Math.random() * 0.85;
        dust.push({
          x: Math.random() * W,
          y: Math.random() * H,
          vx: (Math.random() - 0.5) * 0.42 * depth,
          vy: (Math.random() - 0.5) * 0.36 * depth - 0.07,
          r: (0.85 + Math.random() * 1.75) * depth,
          depth,
          phase: Math.random() * Math.PI * 2,
          ci: i % 4,
        });
      }
    };

    const getBaseGrad = (pal: BgPalette) => {
      const key = `${atm}:${W}x${H}`;
      if (cachedBaseGrad && cachedGradKey === key) return cachedBaseGrad;
      const g = bgc.createLinearGradient(0, 0, W, H);
      g.addColorStop(0, pal.base[0]);
      g.addColorStop(0.5, pal.base[1]);
      g.addColorStop(1, pal.base[2]);
      cachedBaseGrad = g;
      cachedGradKey = key;
      return g;
    };

    const resize = () => {
      viewW = window.innerWidth;
      viewH = window.innerHeight;
      W = bgCanvas.width = Math.max(1, Math.round(viewW * BG_SCALE));
      H = bgCanvas.height = Math.max(1, Math.round(viewH * BG_SCALE));
      rpCanvas.width = viewW;
      rpCanvas.height = viewH;
      cachedBaseGrad = null;
      cachedGlintEl = null;
      cachedGlintRect = null;
      if (dust.length === 0) initDust();
      drawBg(pLevel === 'off' || reduced());
    };

    const drawBg = (staticOnly: boolean) => {
      const pal = PALETTES[atm] ?? PALETTES.obsidian;
      bgc.fillStyle = getBaseGrad(pal);
      bgc.fillRect(0, 0, W, H);

      const mScale = staticOnly || pLevel === 'off' ? 0 : 1;
      const maxDim = Math.max(W, H);
      for (let i = 0; i < pal.blobs.length; i++) {
        const b = pal.blobs[i]!;
        const bx = (b.x + Math.sin(t * b.sx * 2.0 + i) * 0.08 * mScale) * W + (mx - W * 0.5) * 0.018 * mScale;
        const by = (b.y + Math.cos(t * b.sy * 2.0 + i * 1.4) * 0.08 * mScale) * H + (my - H * 0.5) * 0.018 * mScale;
        const br = b.r * maxDim;
        const rg = bgc.createRadialGradient(bx, by, 0, bx, by, br);
        rg.addColorStop(0, b.c);
        rg.addColorStop(1, 'rgba(0,0,0,0)');
        bgc.fillStyle = rg;
        bgc.fillRect(bx - br, by - br, br * 2, br * 2);
      }

      if (!staticOnly && pLevel !== 'off') {
        const count = pLevel === 'rich' ? dust.length : 22;
        const maxLink = (pLevel === 'rich' ? 116 : 80) * BG_SCALE;
        const maxLinkSq = maxLink * maxLink;
        const nearLinkSq = maxLinkSq * 0.34;
        const cursorLink = 165 * BG_SCALE;
        const cursorLinkSq = cursorLink * cursorLink;

        // Update positions first
        for (let i = 0; i < count; i++) {
          const d = dust[i]!;
          d.x += d.vx;
          d.y += d.vy;
          d.phase += 0.055;
          if (d.x < -8) d.x = W + 8;
          else if (d.x > W + 8) d.x = -8;
          if (d.y < -8) d.y = H + 8;
          else if (d.y > H + 8) d.y = -8;

          const mdx = mx - d.x;
          const mdy = my - d.y;
          const mSq = mdx * mdx + mdy * mdy;
          if (mSq < cursorLinkSq && mSq > 4) {
            const inv = 1 / Math.sqrt(mSq);
            d.x += mdx * inv * 0.24 * d.depth;
            d.y += mdy * inv * 0.24 * d.depth;
          }
        }

        // Batched constellation links: only 3 stroke() calls total instead of ~300!
        bgc.lineWidth = 0.7;
        bgc.strokeStyle = pal.lineFar;
        bgc.beginPath();
        for (let i = 0; i < count; i++) {
          const d = dust[i]!;
          for (let j = i + 1; j < count; j++) {
            const d2 = dust[j]!;
            const dx = d.x - d2.x;
            const dy = d.y - d2.y;
            const sq = dx * dx + dy * dy;
            if (sq < maxLinkSq && sq >= nearLinkSq) {
              bgc.moveTo(d.x, d.y);
              bgc.lineTo(d2.x, d2.y);
            }
          }
        }
        bgc.stroke();

        bgc.strokeStyle = pal.lineNear;
        bgc.beginPath();
        for (let i = 0; i < count; i++) {
          const d = dust[i]!;
          for (let j = i + 1; j < count; j++) {
            const d2 = dust[j]!;
            const dx = d.x - d2.x;
            const dy = d.y - d2.y;
            if (dx * dx + dy * dy < nearLinkSq) {
              bgc.moveTo(d.x, d.y);
              bgc.lineTo(d2.x, d2.y);
            }
          }
        }
        bgc.stroke();

        bgc.strokeStyle = pal.lineCursor;
        bgc.lineWidth = 0.85;
        bgc.beginPath();
        for (let i = 0; i < count; i++) {
          const d = dust[i]!;
          const dx = mx - d.x;
          const dy = my - d.y;
          if (dx * dx + dy * dy < cursorLinkSq) {
            bgc.moveTo(d.x, d.y);
            bgc.lineTo(mx, my);
          }
        }
        bgc.stroke();

        // Draw dust stars
        const baseAlpha = pal.isLight ? 0.68 : 0.86;
        for (let i = 0; i < count; i++) {
          const d = dust[i]!;
          const tw = 0.45 + 0.55 * Math.sin(d.phase);
          bgc.globalAlpha = tw * baseAlpha;
          bgc.fillStyle = pal.dust[d.ci] ?? '#ffffff';
          bgc.beginPath();
          bgc.arc(d.x, d.y, d.r, 0, Math.PI * 2);
          bgc.fill();
          if (d.r > 1.75) {
            bgc.globalAlpha = tw * 0.14;
            bgc.beginPath();
            bgc.arc(d.x, d.y, d.r * 2.8, 0, Math.PI * 2);
            bgc.fill();
          }
        }
        bgc.globalAlpha = 1;
      }
    };

    const drawRipples = () => {
      if (ripples.length === 0) {
        if (rippleDirty) {
          rpc.clearRect(0, 0, viewW, viewH);
          rippleDirty = false;
        }
        return;
      }
      const pal = PALETTES[atm] ?? PALETTES.obsidian;
      rpc.clearRect(0, 0, viewW, viewH);
      rippleDirty = true;
      rpc.lineWidth = 1.4;
      for (let i = ripples.length - 1; i >= 0; i--) {
        const rp = ripples[i]!;
        rp.r += 2.8;
        rp.alpha *= 0.91;
        if (rp.alpha < 0.02 || rp.r > rp.maxR) {
          ripples.splice(i, 1);
          continue;
        }
        rpc.strokeStyle = `${pal.ripple}${rp.alpha.toFixed(3)})`;
        rpc.beginPath();
        rpc.arc(rp.x, rp.y, rp.r, 0, Math.PI * 2);
        rpc.stroke();
      }
    };

    const loop = (ts: number) => {
      if (document.visibilityState !== 'visible' || (pLevel === 'off' && ripples.length === 0) || reduced()) {
        rafId = 0;
        return;
      }

      // Pause expensive background repaints while dragging resize handles so resizing stays 60fps
      const isResizing = document.body.classList.contains('hm-is-resizing');
      if (!isResizing && pLevel !== 'off' && ts - lastBgTs >= BG_FRAME_MS) {
        lastBgTs = ts;
        t += 0.015;
        drawBg(false);
      }

      if (ripples.length > 0 || rippleDirty) {
        drawRipples();
      }

      rafId = requestAnimationFrame(loop);
    };

    const ensureLoop = () => {
      if (pLevel === 'off' || reduced()) {
        if (rafId && ripples.length === 0) {
          cancelAnimationFrame(rafId);
          rafId = 0;
        }
        drawBg(true);
        return;
      }
      if (!rafId && document.visibilityState === 'visible') {
        rafId = requestAnimationFrame(loop);
      }
    };

    const flushGlint = () => {
      glintRafId = 0;
      const el = pendingGlintEl;
      if (!el || !el.isConnected) return;
      if (el !== cachedGlintEl || !cachedGlintRect) {
        cachedGlintEl = el;
        cachedGlintRect = el.getBoundingClientRect();
      }
      el.style.setProperty('--hm-mx', `${Math.round(pendingGlintX - cachedGlintRect.left)}px`);
      el.style.setProperty('--hm-my', `${Math.round(pendingGlintY - cachedGlintRect.top)}px`);
    };

    const onPointerMove = (e: PointerEvent) => {
      mx = e.clientX * BG_SCALE;
      my = e.clientY * BG_SCALE;
      if (document.body.classList.contains('hm-is-resizing')) return;
      const target = e.target as HTMLElement | null;
      const card = target?.closest<HTMLElement>('.hm-glint') ?? null;
      if (card) {
        pendingGlintEl = card;
        pendingGlintX = e.clientX;
        pendingGlintY = e.clientY;
        if (!glintRafId) {
          glintRafId = requestAnimationFrame(flushGlint);
        }
      } else {
        pendingGlintEl = null;
        cachedGlintEl = null;
        cachedGlintRect = null;
      }
    };

    const onPointerDown = (e: PointerEvent) => {
      if (pLevel === 'off' || reduced()) return;
      ripples.push({ x: e.clientX, y: e.clientY, r: 4, maxR: 56, alpha: 0.40 });
      if (!rafId && document.visibilityState === 'visible') {
        rafId = requestAnimationFrame(loop);
      }
    };

    const unsub = subscribeAtmosphere(() => {
      atm = getSavedAtmosphere();
      pLevel = getSavedParticleLevel();
      cachedBaseGrad = null;
      drawBg(pLevel === 'off' || reduced());
      ensureLoop();
    });

    const onVis = () => ensureLoop();

    resize();
    ensureLoop();
    window.addEventListener('resize', resize);
    window.addEventListener('pointermove', onPointerMove, { passive: true });
    window.addEventListener('pointerdown', onPointerDown, { passive: true });
    document.addEventListener('visibilitychange', onVis);

    return () => {
      unsub();
      if (rafId) cancelAnimationFrame(rafId);
      if (glintRafId) cancelAnimationFrame(glintRafId);
      window.removeEventListener('resize', resize);
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('visibilitychange', onVis);
    };
  }, []);

  return (
    <>
      <canvas
        ref={bgRef}
        aria-hidden="true"
        className="pointer-events-none fixed inset-0 -z-20 h-full w-full"
      />
      <canvas
        ref={rippleRef}
        aria-hidden="true"
        className="pointer-events-none fixed inset-0 z-40 h-full w-full"
      />
    </>
  );
}

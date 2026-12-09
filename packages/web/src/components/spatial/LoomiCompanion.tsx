import type { Session } from '@harnessmate/protocol';
import { useEffect, useRef, useState } from 'react';
import { dispatchHmUiEvent, playCrystalSfx } from '../../lib/atmosphere';
import gliderImage from '../../plugins/chat-default/assets/glider.webp?inline';

export type LoomiMood = 'idle' | 'happy' | 'thinking' | 'working' | 'alert' | 'sleep';

const MOOD_CYCLE: LoomiMood[] = ['idle', 'working', 'thinking', 'alert', 'happy', 'sleep'];
const MOOD_META: Record<LoomiMood, { label: string; color: string }> = {
  idle: { label: '跟着你看', color: 'var(--accent-emerald)' },
  happy: { label: '超开心 ✨', color: '#f472b6' },
  thinking: { label: '认真思考', color: 'var(--accent-indigo)' },
  working: { label: '全息编码中', color: 'var(--accent-cyan, var(--accent-indigo))' },
  alert: { label: '等待审批 🏮', color: 'var(--accent-star)' },
  sleep: { label: '抱尾打盹 💤', color: 'var(--text-muted)' },
};

const HIDDEN_STORAGE_KEY = 'hm_loomi_minimized';

interface LoomiCompanionProps {
  session: Session | null;
  suspended?: boolean;
  onCompact?: () => void;
  onToggleScratchpad?: () => void;
  onOpenUsage?: () => void;
}

export function LoomiCompanion({
  session,
  suspended = false,
  onCompact,
  onToggleScratchpad,
  onOpenUsage,
}: LoomiCompanionProps) {
  const [minimized, setMinimized] = useState<boolean>(() => {
    try {
      return localStorage.getItem(HIDDEN_STORAGE_KEY) === '1';
    } catch {
      return false;
    }
  });
  const [mood, setMood] = useState<LoomiMood>('idle');
  const [menuOpen, setMenuOpen] = useState(false);
  const [speech, setSpeech] = useState<string>('');
  const [petScore, setPetScore] = useState<number>(0);
  const [petMeterVisible, setPetMeterVisible] = useState(false);

  const stageRef = useRef<HTMLDivElement>(null);
  const rigRef = useRef<HTMLDivElement>(null);
  const fxCanvasRef = useRef<HTMLCanvasElement>(null);
  const haloRef = useRef<SVGCircleElement>(null);
  const blushOverlayRef = useRef<HTMLDivElement>(null);
  const auraGlowRef = useRef<HTMLDivElement>(null);

  const moodRef = useRef<LoomiMood>(mood);
  moodRef.current = mood;
  const petMeterShownRef = useRef(false);
  const speechTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const physicsRef = useRef({
    x: typeof window !== 'undefined' ? Math.max(24, window.innerWidth - 156) : 900,
    y: typeof window !== 'undefined' ? Math.max(80, window.innerHeight - 178) : 560,
    vx: 0,
    vy: 0,
    dragging: false,
    moved: false,
    dragOx: 0,
    dragOy: 0,
    mx: typeof window !== 'undefined' ? window.innerWidth / 2 : 500,
    my: typeof window !== 'undefined' ? window.innerHeight / 2 : 400,
    px: 0,
    py: 0,
    hx: 0,
    hy: 0,
    scaleX: 1,
    scaleY: 1,
    vsx: 0,
    vsy: 0,
    wingSpread: 0,
    nextBlink: 150,
    petHeat: 0,
    lastRubX: 0,
    rubAcc: 0,
    t: 0,
  });

  const particlesRef = useRef<
    Array<{
      x: number; y: number; vx: number; vy: number; life: number; decay: number;
      size: number; color: string; char: string; rot: number;
    }>
  >([]);
  const treatsRef = useRef<
    Array<{ x: number; y: number; vx: number; vy: number; g: number; rot: number }>
  >([]);

  const say = (text: string, ms = 3400) => {
    setSpeech(text);
    if (speechTimerRef.current) clearTimeout(speechTimerRef.current);
    speechTimerRef.current = setTimeout(() => setSpeech(''), ms);
  };

  const pulseSpring = (sx = 1.18, sy = 0.84) => {
    physicsRef.current.scaleX = sx;
    physicsRef.current.scaleY = sy;
  };

  const burstFX = (x: number, y: number, count = 12, kind: 'star' | 'heart' = 'star') => {
    const colors =
      kind === 'heart'
        ? ['#fb7185', '#f472b6', '#fda4af', '#fde68a']
        : ['#67e8f9', '#a5b4fc', '#fcd34d', '#5eead4'];
    for (let i = 0; i < count; i++) {
      const a = (Math.PI * 2 * i) / count + (Math.random() - 0.5) * 0.5;
      const spd = 2.0 + Math.random() * 3.8;
      particlesRef.current.push({
        x,
        y,
        vx: Math.cos(a) * spd,
        vy: Math.sin(a) * spd - 1.5,
        life: 1,
        decay: 0.018 + Math.random() * 0.015,
        size: 5 + Math.random() * 5,
        color: colors[i % colors.length] ?? '#67e8f9',
        char: kind === 'heart' ? (i % 2 ? '♥' : '✦') : (i % 2 ? '✦' : '★'),
        rot: Math.random() * 6,
      });
    }
  };

  const addTrailSpark = (x: number, y: number) => {
    particlesRef.current.push({
      x: x + (Math.random() - 0.5) * 14,
      y: y + (Math.random() - 0.5) * 14,
      vx: (Math.random() - 0.5) * 0.8,
      vy: 0.35 + Math.random() * 0.65,
      life: 0.88,
      decay: 0.032,
      size: 4 + Math.random() * 4.5,
      color: Math.random() > 0.5 ? '#67e8f9' : '#fcd34d',
      char: '✦',
      rot: Math.random() * 6,
    });
  };

  const launchStarTreat = () => {
    setMinimized(false);
    setMenuOpen(false);
    playCrystalSfx('tap');
    const p = physicsRef.current;
    const W = window.innerWidth;
    const sx = Math.max(80, Math.min(W - 80, p.x - 190 + (Math.random() - 0.5) * 90));
    const sy = Math.max(90, p.y - 120);
    const tx = p.x + 58;
    const ty = p.y + 48;
    const steps = 42;
    treatsRef.current.push({
      x: sx,
      y: sy,
      vx: (tx - sx) / steps,
      vy: (ty - sy - 0.5 * 0.38 * steps * steps) / steps,
      g: 0.38,
      rot: 0,
    });
    setMood('idle');
    say('哇！！星糖飞来啦！我接住 🌟');
  };

  // Sync Loomi mood automatically with real session lifecycle
  const prevStatusRef = useRef<string | undefined>(undefined);
  useEffect(() => {
    const status = session?.status;
    const prev = prevStatusRef.current;
    prevStatusRef.current = status;
    if (!status) {
      setMood('idle');
      return;
    }
    if (status === 'awaiting_approval' || (session && session.pendingApprovalCount > 0)) {
      setMood('alert');
      say('叮咚！有待审批操作等你拍板哦 🏮');
    } else if (status === 'running') {
      setMood('working');
      say('全息护目镜戴好！Agent 正在加速推进 ⚡');
    } else if (status === 'error') {
      setMood('alert');
      say('咦，本轮遇到点小状况，要不要试试切换引擎？');
    } else if (prev === 'running' && status === 'idle') {
      setMood('happy');
      pulseSpring(1.22, 0.82);
      playCrystalSfx('done');
      burstFX(physicsRef.current.x + 58, physicsRef.current.y + 46, 14, 'star');
      say('本轮任务顺利完成啦 🎉');
      const t = setTimeout(() => setMood('idle'), 3000);
      return () => clearTimeout(t);
    } else {
      setMood('idle');
    }
  }, [session?.id, session?.status, session?.pendingApprovalCount]);

  // Listen for cross-plugin Loomi events (feed, say, typing, celebrate)
  useEffect(() => {
    const onFeed = () => launchStarTreat();
    const onSay = (e: Event) => {
      const detail = (e as CustomEvent<{ text?: string; mood?: LoomiMood }>).detail;
      if (detail?.mood) setMood(detail.mood);
      if (detail?.text) say(detail.text);
      pulseSpring(1.14, 0.88);
    };
    const onTyping = () => {
      if (moodRef.current === 'idle' || moodRef.current === 'sleep') {
        setMood('thinking');
      }
    };
    const onToggle = () => setMinimized((v) => !v);
    window.addEventListener('hm:loomi-feed', onFeed);
    window.addEventListener('hm:loomi-say', onSay);
    window.addEventListener('hm:composer-typing', onTyping);
    window.addEventListener('hm:loomi-toggle', onToggle);
    return () => {
      window.removeEventListener('hm:loomi-feed', onFeed);
      window.removeEventListener('hm:loomi-say', onSay);
      window.removeEventListener('hm:composer-typing', onTyping);
      window.removeEventListener('hm:loomi-toggle', onToggle);
    };
  }, []);

  useEffect(() => {
    try {
      localStorage.setItem(HIDDEN_STORAGE_KEY, minimized ? '1' : '0');
    } catch {
      // ignore
    }
  }, [minimized]);

  // Adaptive Procedural Physics & FX Loop (~28fps idle, 60fps during active interaction/FX)
  useEffect(() => {
    if (suspended || minimized || typeof window === 'undefined') return;
    const fxCanvas = fxCanvasRef.current;
    const fxc = fxCanvas?.getContext('2d') ?? null;
    let rafId = 0;
    let lastTickTs = 0;
    let fxDirty = false;
    const reduced = () => Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches);

    const placeStage = (x: number, y: number) => {
      if (stageRef.current) {
        stageRef.current.style.transform = `translate3d(${Math.round(x)}px, ${Math.round(y)}px, 0)`;
      }
    };

    const resize = () => {
      if (fxCanvas) {
        fxCanvas.width = window.innerWidth;
        fxCanvas.height = window.innerHeight;
        fxDirty = false;
      }
      const p = physicsRef.current;
      p.x = Math.max(12, Math.min(window.innerWidth - 132, p.x));
      p.y = Math.max(54, Math.min(window.innerHeight - 134, p.y));
      placeStage(p.x, p.y);
    };

    const onPointerMove = (e: PointerEvent) => {
      const p = physicsRef.current;
      p.mx = e.clientX;
      p.my = e.clientY;
      if (p.dragging) {
        p.moved = true;
        const nx = Math.max(10, Math.min(window.innerWidth - 132, e.clientX - p.dragOx));
        const ny = Math.max(50, Math.min(window.innerHeight - 132, e.clientY - p.dragOy));
        p.vx = (nx - p.x) * 0.65;
        p.vy = (ny - p.y) * 0.65;
        p.x = nx;
        p.y = ny;
        placeStage(nx, ny);
        addTrailSpark(nx + 58, ny + 72);
      }
    };

    const onOutsideClick = (e: MouseEvent) => {
      if (stageRef.current && !stageRef.current.contains(e.target as Node)) {
        setMenuOpen(false);
      }
    };

    const tick = (ts: number) => {
      if (document.visibilityState !== 'visible' || reduced()) {
        rafId = 0;
        return;
      }
      if (document.body.classList.contains('hm-is-resizing')) {
        rafId = requestAnimationFrame(tick);
        return;
      }

      const p = physicsRef.current;
      const treats = treatsRef.current;
      const pts = particlesRef.current;
      const isInteractive =
        p.dragging ||
        Math.abs(p.vx) > 0.25 ||
        Math.abs(p.vy) > 0.25 ||
        Math.abs(p.vsx) > 0.004 ||
        Math.abs(p.vsy) > 0.004 ||
        p.petHeat > 0.02 ||
        treats.length > 0 ||
        pts.length > 0;
      const minInterval = isInteractive ? 15 : 35; // 60fps active, ~28fps idle
      if (ts - lastTickTs < minInterval) {
        rafId = requestAnimationFrame(tick);
        return;
      }
      const stepScale = Math.min(2.2, Math.max(0.8, (ts - (lastTickTs || ts - 16)) / 16.67));
      lastTickTs = ts;

      const curMood = moodRef.current;
      p.t += 0.05 * stepScale;

      // Spring squash & stretch
      p.vsx += (1 - p.scaleX) * 0.22;
      p.vsx *= 0.72;
      p.scaleX += p.vsx;
      p.vsy += (1 - p.scaleY) * 0.22;
      p.vsy *= 0.72;
      p.scaleY += p.vsy;

      // Gliding inertia
      if (!p.dragging && (Math.abs(p.vx) > 0.2 || Math.abs(p.vy) > 0.2)) {
        p.x = Math.max(10, Math.min(window.innerWidth - 132, p.x + p.vx));
        p.y = Math.max(50, Math.min(window.innerHeight - 132, p.y + p.vy));
        p.vx *= 0.88;
        p.vy *= 0.88;
        placeStage(p.x, p.y);
        addTrailSpark(p.x + 58, p.y + 72);
      } else if (!p.dragging) {
        p.vx *= 0.7;
        p.vy *= 0.7;
      }

      // 3D Plush Gaze Lean & Posture Tracking (follows cursor or flying star-treat!)
      const firstTreat = treats[0];
      const focusX = firstTreat ? firstTreat.x : p.mx;
      const focusY = firstTreat ? firstTreat.y : p.my;
      const cx = p.x + 60;
      const cy = p.y + 52;
      const ang = Math.atan2(focusY - cy, focusX - cx);
      const dist = Math.min(1, Math.hypot(focusX - cx, focusY - cy) / 260);
      p.px += (Math.cos(ang) * dist - p.px) * 0.14;
      p.py += (Math.sin(ang) * dist - p.py) * 0.14;

      const spd = Math.hypot(p.vx, p.vy);
      p.wingSpread += (((p.dragging || spd > 1.5) ? 1 : 0) - p.wingSpread) * 0.18;

      if (p.petHeat > 0) {
        p.petHeat = Math.max(0, p.petHeat - 0.005 * stepScale);
        if (p.petHeat <= 0.01 && petMeterShownRef.current) {
          petMeterShownRef.current = false;
          setPetMeterVisible(false);
        }
      }
      const blushOp = Math.min(0.85, p.petHeat * 0.72 + (curMood === 'happy' ? 0.35 : 0));
      if (blushOverlayRef.current) {
        blushOverlayRef.current.style.opacity = blushOp.toFixed(2);
      }
      if (auraGlowRef.current) {
        const pulse = 0.55 + Math.sin(p.t * (curMood === 'working' ? 2.2 : 0.9)) * 0.2 + p.petHeat * 0.25;
        auraGlowRef.current.style.opacity = Math.min(1, pulse).toFixed(2);
      }

      const bobAmp = curMood === 'sleep' ? 1.6 : curMood === 'happy' ? 5.2 : 3.8;
      const bobFreq = curMood === 'sleep' ? 0.5 : curMood === 'happy' ? 1.8 : 0.95;
      const bobY = Math.sin(p.t * bobFreq) * bobAmp + (curMood === 'sleep' ? 4 : 0);
      const bankZ = Math.max(-22, Math.min(22, p.vx * 1.45 + p.px * 4.5));
      const tiltY = p.px * 15;
      const tiltX = -p.py * 11;
      const glideScale = 1 + p.wingSpread * 0.06;
      if (rigRef.current) {
        rigRef.current.style.transform = `perspective(420px) translate3d(0, ${bobY.toFixed(1)}px, 0) rotateX(${tiltX.toFixed(1)}deg) rotateY(${tiltY.toFixed(1)}deg) rotateZ(${bankZ.toFixed(1)}deg) scale(${(p.scaleX * glideScale).toFixed(3)}, ${(p.scaleY * glideScale).toFixed(3)})`;
      }
      haloRef.current?.setAttribute('transform', `rotate(${(p.t * 14).toFixed(1)} 64 64)`);

      // On-demand FX Canvas (only clears & draws when treats or sparkles exist!)
      if (fxc && fxCanvas) {
        if (treats.length === 0 && pts.length === 0) {
          if (fxDirty) {
            fxc.clearRect(0, 0, fxCanvas.width, fxCanvas.height);
            fxDirty = false;
          }
        } else {
          fxc.clearRect(0, 0, fxCanvas.width, fxCanvas.height);
          fxDirty = true;
          for (let i = treats.length - 1; i >= 0; i--) {
            const tr = treats[i]!;
            tr.x += tr.vx;
            tr.y += tr.vy;
            tr.vy += tr.g;
            tr.rot += 0.18;
            fxc.save();
            fxc.translate(tr.x, tr.y);
            fxc.rotate(tr.rot);
            fxc.font = '24px sans-serif';
            fxc.textAlign = 'center';
            fxc.textBaseline = 'middle';
            fxc.fillText('🌟', 0, 0);
            fxc.restore();
            addTrailSpark(tr.x, tr.y);
            if (Math.hypot(tr.x - (p.x + 58), tr.y - (p.y + 52)) < 36) {
              treats.splice(i, 1);
              playCrystalSfx('done');
              pulseSpring(1.28, 0.78);
              setPetScore((prev) => Math.min(100, prev + 20));
              petMeterShownRef.current = true;
              setPetMeterVisible(true);
              p.petHeat = 0.9;
              setMood('happy');
              say('咔嚓咔嚓~ 星糖超甜！能量满格 🌟💖');
              burstFX(p.x + 58, p.y + 48, 16, 'star');
            } else if (tr.y > fxCanvas.height + 40) {
              treats.splice(i, 1);
            }
          }
          for (let i = pts.length - 1; i >= 0; i--) {
            const pt = pts[i]!;
            pt.x += pt.vx;
            pt.y += pt.vy;
            pt.vy += 0.045;
            pt.life -= pt.decay;
            if (pt.life <= 0) {
              pts.splice(i, 1);
              continue;
            }
            fxc.save();
            fxc.globalAlpha = pt.life;
            fxc.translate(pt.x, pt.y);
            fxc.rotate(pt.rot);
            fxc.fillStyle = pt.color;
            fxc.font = `${pt.size * 1.8}px sans-serif`;
            fxc.textAlign = 'center';
            fxc.textBaseline = 'middle';
            fxc.fillText(pt.char, 0, 0);
            fxc.restore();
          }
        }
      }
      rafId = requestAnimationFrame(tick);
    };

    const onVis = () => {
      if (document.visibilityState === 'visible' && !rafId && !reduced()) {
        rafId = requestAnimationFrame(tick);
      }
    };

    resize();
    if (!reduced()) rafId = requestAnimationFrame(tick);
    window.addEventListener('resize', resize);
    window.addEventListener('pointermove', onPointerMove, { passive: true });
    document.addEventListener('click', onOutsideClick);
    document.addEventListener('visibilitychange', onVis);

    return () => {
      if (rafId) cancelAnimationFrame(rafId);
      window.removeEventListener('resize', resize);
      window.removeEventListener('pointermove', onPointerMove);
      document.removeEventListener('click', onOutsideClick);
      document.removeEventListener('visibilitychange', onVis);
    };
  }, [minimized, suspended]);

  // Preserve the user’s position/minimize preference without an invisible hit
  // target or a running canvas behind a document, dialog, or overlay.
  if (suspended) return null;
  if (minimized) {
    return (
      <button
        type="button"
        onClick={() => {
          setMinimized(false);
          playCrystalSfx('purr');
          say('星鼯 Loomi 回来陪你啦 ✦');
        }}
        title="唤醒星鼯 Loomi 互动伙伴"
        className="hm-liquid-pill fixed right-4 bottom-10 z-50 inline-flex cursor-pointer items-center gap-1.5 rounded-full py-1 pr-3 pl-1.5 text-[11.5px] font-semibold text-[var(--text-primary)] transition-transform hover:scale-105"
      >
        <img
          src={gliderImage}
          alt=""
          draggable={false}
          className="h-6 w-6 rounded-full object-contain drop-shadow"
        />
        <span>唤醒 Loomi</span>
      </button>
    );
  }

  const meta = MOOD_META[mood];

  return (
    <>
      <canvas
        ref={fxCanvasRef}
        aria-hidden="true"
        className="pointer-events-none fixed inset-0 z-50 h-full w-full"
      />
      <div
        ref={stageRef}
        data-testid="loomi-companion"
        style={{
          left: 0,
          top: 0,
          transform: `translate3d(${Math.round(physicsRef.current.x)}px, ${Math.round(physicsRef.current.y)}px, 0)`,
          willChange: 'transform',
        }}
        title="在头顶来回抚摸可撸鼠 · 拖拽可展翼滑翔 · 单击展开快捷星环"
        onPointerMove={(e) => {
          const p = physicsRef.current;
          if (p.dragging || !stageRef.current) return;
          const relY = e.clientY - p.y;
          if (relY < 64) {
            const dx = Math.abs(e.clientX - p.lastRubX);
            p.lastRubX = e.clientX;
            if (dx > 2 && dx < 40) {
              p.rubAcc += dx;
              p.petHeat = Math.min(1, p.petHeat + 0.045);
              if (!petMeterShownRef.current) {
                petMeterShownRef.current = true;
                setPetMeterVisible(true);
              }
              if (p.rubAcc > 38) {
                p.rubAcc = 0;
                setPetScore((prev) => {
                  const next = Math.min(100, prev + 12);
                  say(next >= 100 ? '亲密度 MAX！全速星光加持 💖✨' : '呼噜呼噜~ 摸头最舒服啦 💖');
                  return next;
                });
                playCrystalSfx('purr');
                setMood('happy');
                burstFX(e.clientX, e.clientY - 10, 7, 'heart');
              }
            }
          }
        }}
        onPointerDown={(e) => {
          if ((e.target as HTMLElement).closest('[data-loomi-btn]')) return;
          const p = physicsRef.current;
          p.dragging = true;
          p.moved = false;
          p.dragOx = e.clientX - p.x;
          p.dragOy = e.clientY - p.y;
          e.currentTarget.setPointerCapture(e.pointerId);
          setMenuOpen(false);
          pulseSpring(0.9, 1.12);
        }}
        onPointerUp={() => {
          const p = physicsRef.current;
          if (!p.dragging) return;
          p.dragging = false;
          if (!p.moved) {
            playCrystalSfx('tap');
            setMenuOpen((v) => !v);
            pulseSpring(1.16, 0.86);
          } else {
            pulseSpring(1.22, 0.8);
            burstFX(p.x + 58, p.y + 80, 8, 'star');
            say('安全着陆！滑翔真好玩 ✦');
          }
        }}
        className="fixed z-50 h-[116px] w-[116px] cursor-grab select-none touch-none active:cursor-grabbing"
      >
        {/* Affection Meter */}
        <div
          className={`hm-liquid-pill pointer-events-none absolute -top-3 left-1/2 -translate-x-1/2 rounded-full px-2.5 py-0.5 text-[10px] font-bold whitespace-nowrap text-pink-400 transition-all ${
            petMeterVisible ? 'opacity-100 -translate-y-1' : 'opacity-0'
          }`}
        >
          💖 亲密度 {petScore}%
        </div>

        {/* Speech Bubble */}
        {speech && (
          <div className="hm-liquid-strong animate-fade-up pointer-events-none absolute right-1 bottom-[114px] min-w-[140px] max-w-[240px] rounded-2xl rounded-br-sm px-3 py-2 text-[11.5px] leading-snug text-[var(--text-primary)]">
            {speech}
          </div>
        )}

        {/* 5-Button Orbital Quick Action Ring */}
        <div className="pointer-events-none absolute inset-0">
          {[
            { ox: -66, oy: -46, icon: '🌟', tip: '投喂星糖', onClick: () => launchStarTreat() },
            {
              ox: -76,
              oy: 10,
              icon: '🎭',
              tip: '切换姿态',
              onClick: () => {
                const next = MOOD_CYCLE[(MOOD_CYCLE.indexOf(mood) + 1) % MOOD_CYCLE.length] ?? 'idle';
                setMood(next);
                playCrystalSfx('tap');
                say(`切换为「${MOOD_META[next].label}」姿态！`);
                setMenuOpen(false);
              },
            },
            {
              ox: -52,
              oy: 58,
              icon: '📝',
              tip: '悬浮便签',
              onClick: () => {
                setMenuOpen(false);
                onToggleScratchpad?.();
              },
            },
            {
              ox: 0,
              oy: -72,
              icon: '⚡',
              tip: '瘦身 /compact',
              onClick: () => {
                setMenuOpen(false);
                if (onCompact) onCompact();
                else dispatchHmUiEvent('hm:insert-draft', { text: '/compact ', replace: true });
                say('已帮你把 /compact 填入输入框 ⚡');
              },
            },
            {
              ox: 58,
              oy: -46,
              icon: '👁️',
              tip: '收起小飞鼠',
              onClick: () => {
                setMenuOpen(false);
                setMinimized(true);
              },
            },
          ].map((btn) => (
            <button
              key={btn.tip}
              type="button"
              data-loomi-btn
              title={btn.tip}
              onClick={(e) => {
                e.stopPropagation();
                btn.onClick();
              }}
              style={{
                transform: menuOpen
                  ? `translate(${btn.ox}px, ${btn.oy}px) scale(1)`
                  : 'translate(0px, 0px) scale(0.3)',
                opacity: menuOpen ? 1 : 0,
                pointerEvents: menuOpen ? 'auto' : 'none',
              }}
              className="hm-liquid-strong absolute top-1/2 left-1/2 -mt-[17px] -ml-[17px] grid h-[34px] w-[34px] cursor-pointer place-items-center rounded-full text-[14px] transition-all duration-300 hover:scale-110"
            >
              {btn.icon}
            </button>
          ))}
        </div>

        {/* High-Craft 2.5D Official Plush Sugar Glider Rig */}
        <div
          ref={rigRef}
          className="relative flex h-full w-full items-center justify-center will-change-transform"
          style={{ transformOrigin: '50% 62%', transformStyle: 'preserve-3d' }}
        >
          {/* Ambient Mood Aura Disc */}
          <div
            ref={auraGlowRef}
            aria-hidden="true"
            className="pointer-events-none absolute inset-2 rounded-full transition-colors duration-500"
            style={{
              background:
                mood === 'working'
                  ? 'radial-gradient(circle, rgba(56, 189, 248, 0.34), rgba(129, 140, 248, 0.14) 58%, transparent 74%)'
                  : mood === 'alert'
                    ? 'radial-gradient(circle, rgba(251, 191, 36, 0.38), rgba(249, 115, 22, 0.12) 58%, transparent 74%)'
                    : mood === 'happy'
                      ? 'radial-gradient(circle, rgba(244, 114, 182, 0.36), rgba(168, 85, 247, 0.14) 58%, transparent 74%)'
                      : mood === 'sleep'
                        ? 'radial-gradient(circle, rgba(148, 163, 184, 0.22), transparent 72%)'
                        : 'radial-gradient(circle, rgba(129, 140, 248, 0.26), rgba(192, 132, 252, 0.10) 58%, transparent 74%)',
            }}
          />

          {/* Orbital Starlight Ring */}
          <svg
            viewBox="0 0 128 128"
            fill="none"
            aria-hidden="true"
            className="pointer-events-none absolute inset-0 h-full w-full overflow-visible"
          >
            <circle
              ref={haloRef}
              cx="64"
              cy="64"
              r="55"
              stroke={meta.color}
              strokeWidth="1.5"
              strokeDasharray={mood === 'working' ? '8 5' : '4 7'}
              opacity={mood === 'sleep' ? '0.22' : mood === 'idle' ? '0.42' : '0.82'}
            />
            <ellipse
              cx="64"
              cy="66"
              rx="52"
              ry="20"
              transform="rotate(-22 64 66)"
              stroke="rgba(255, 255, 255, 0.28)"
              strokeWidth="1"
              opacity={mood === 'sleep' ? '0.15' : '0.55'}
            />
          </svg>

          {/* Official High-Resolution Plush Sugar Glider Artwork */}
          <img
            src={gliderImage}
            alt="星鼯 Loomi"
            draggable={false}
            className="pointer-events-none relative z-10 h-[108px] w-[108px] select-none object-contain transition-[filter] duration-300"
            style={{
              filter:
                mood === 'sleep'
                  ? 'brightness(0.84) saturate(0.85) drop-shadow(0 12px 14px rgba(8, 4, 24, 0.48))'
                  : mood === 'working'
                    ? 'brightness(1.06) drop-shadow(0 0 14px rgba(56, 189, 248, 0.42)) drop-shadow(0 14px 16px rgba(8, 4, 24, 0.48))'
                    : mood === 'alert'
                      ? 'brightness(1.05) drop-shadow(0 0 14px rgba(251, 191, 36, 0.45)) drop-shadow(0 14px 16px rgba(8, 4, 24, 0.48))'
                      : 'drop-shadow(0 14px 16px rgba(8, 4, 24, 0.46))',
            }}
          />

          {/* Soft Rosy Petting Blush & Heart Shimmer */}
          <div
            ref={blushOverlayRef}
            aria-hidden="true"
            className="pointer-events-none absolute inset-x-4 top-8 z-20 flex justify-between px-3 opacity-0 transition-opacity duration-200"
          >
            <span className="h-3 w-5 rounded-full bg-pink-400/55 blur-[3px]" />
            <span className="h-3 w-5 rounded-full bg-pink-400/55 blur-[3px]" />
          </div>

          {/* Mood Floating Visual Props (Holographic Badge / Lantern / Dream Zzz / Sparkle) */}
          {mood === 'working' && (
            <div
              aria-hidden="true"
              className="hm-liquid-pill pointer-events-none absolute -top-1 -right-1 z-20 flex h-6 items-center gap-1 rounded-full px-2 text-[10px] font-bold text-cyan-300 shadow-lg"
            >
              <span className="h-1.5 w-1.5 animate-ping rounded-full bg-cyan-300" />
              <span>⚡</span>
            </div>
          )}
          {mood === 'alert' && (
            <div
              aria-hidden="true"
              className="pointer-events-none absolute top-1 -right-2 z-20 flex h-7 w-7 animate-bounce items-center justify-center rounded-full bg-amber-400/25 text-[15px] shadow-[0_0_16px_rgba(251,191,36,0.55)] ring-1 ring-amber-300/60"
            >
              🏮
            </div>
          )}
          {mood === 'sleep' && (
            <div
              aria-hidden="true"
              className="pointer-events-none absolute top-0 right-1 z-20 animate-pulse font-mono-code text-[11px] font-bold text-indigo-200/90 drop-shadow"
            >
              zZ✦
            </div>
          )}
          {mood === 'thinking' && (
            <div
              aria-hidden="true"
              className="pointer-events-none absolute -top-1 right-1 z-20 animate-pulse text-[13px] text-amber-300 drop-shadow"
            >
              ✦
            </div>
          )}
        </div>

        <button
          type="button"
          data-loomi-btn
          onClick={(e) => {
            e.stopPropagation();
            if (onOpenUsage) onOpenUsage();
          }}
          className="hm-liquid-pill absolute -bottom-2.5 left-1/2 inline-flex -translate-x-1/2 cursor-pointer items-center gap-1.5 rounded-full px-2.5 py-0.5 text-[10px] font-bold whitespace-nowrap text-[var(--text-primary)]"
        >
          <span className="h-1.5 w-1.5 rounded-full" style={{ backgroundColor: meta.color }} />
          <span>Loomi · {meta.label}</span>
        </button>
      </div>
    </>
  );
}

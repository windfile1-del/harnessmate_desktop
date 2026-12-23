import { useEffect, useRef } from 'react';
import type { ComposerScene } from './tools-preferences';

export interface ComposerSceneOverlayProps {
  scene: ComposerScene;
  theme: 'light' | 'dark';
  agentState: 'idle' | 'running' | 'awaiting';
  hasDraft: boolean;
  blocked: boolean;
  reducedMotion: boolean;
  sendBurstKey: number;
}

interface SpritePair {
  R: [HTMLCanvasElement, HTMLCanvasElement];
  L: [HTMLCanvasElement, HTMLCanvasElement];
}

interface SpriteCache {
  workers: Array<{ glow: string; sprites: SpritePair }>;
  foxSleep: HTMLCanvasElement;
  foxAwake: HTMLCanvasElement;
  camperMarsh: HTMLCanvasElement;
  camperGuitar: HTMLCanvasElement;
  rovers: Array<[HTMLCanvasElement, HTMLCanvasElement]>;
  hockeyRed: [HTMLCanvasElement, HTMLCanvasElement];
  hockeyRedL: [HTMLCanvasElement, HTMLCanvasElement];
  hockeyTeal: [HTMLCanvasElement, HTMLCanvasElement];
  hockeyTealL: [HTMLCanvasElement, HTMLCanvasElement];
  goalieRed: HTMLCanvasElement;
  goalieRedL: HTMLCanvasElement;
  goalieTeal: HTMLCanvasElement;
  goalieTealL: HTMLCanvasElement;
  goalLeft: HTMLCanvasElement;
  goalRight: HTMLCanvasElement;
}

function makeSprite(rows: readonly string[], pal: Record<string, string>, scale = 2): HTMLCanvasElement {
  const c = document.createElement('canvas');
  c.width = rows[0]!.length * scale;
  c.height = rows.length * scale;
  const ctx = c.getContext('2d');
  if (!ctx) return c;
  ctx.imageSmoothingEnabled = false;
  rows.forEach((row, y) => {
    for (let x = 0; x < row.length; x += 1) {
      const ch = row[x]!;
      const col = pal[ch];
      if (ch !== '.' && col) {
        ctx.fillStyle = col;
        ctx.fillRect(x * scale, y * scale, scale, scale);
      }
    }
  });
  return c;
}

function flipX(src: HTMLCanvasElement): HTMLCanvasElement {
  const c = document.createElement('canvas');
  c.width = src.width;
  c.height = src.height;
  const ctx = c.getContext('2d');
  if (!ctx) return c;
  ctx.translate(src.width, 0);
  ctx.scale(-1, 1);
  ctx.drawImage(src, 0, 0);
  return c;
}

function makePair(a: readonly string[], b: readonly string[], pal: Record<string, string>, scale = 2): SpritePair {
  const ra = makeSprite(a, pal, scale);
  const rb = makeSprite(b, pal, scale);
  return { R: [ra, rb], L: [flipX(ra), flipX(rb)] };
}

let cachedSprites: SpriteCache | null = null;
function getSprites(): SpriteCache {
  if (cachedSprites) return cachedSprites;
  const claudeA = [
    '.....KKKKK....', '....KHHHHHK...', '...KHHhhhhHK..', '...KSSSSSSSK..', '...KSEKSESKK..',
    '....KSSPPSS...', '...KWWWWWWMK..', '..KCCCCCCCCCK.', '..KCCWWWWCCGG.', '..KCCCCCCCGGK.',
    '...KCCCCCCKK..', '...KTTTTTTK...', '...KLLKKLLK...', '....KL..KL....', '....KK..KK....',
    '...BBB..BBB...', '..............',
  ];
  const claudeB = [
    '.....KKKKK....', '....KHHHHHK...', '...KHHhhhhHK..', '...KSSSSSSSK..', '...KSEKSESKK..',
    '....KSSPPSS...', '..KWWWWWWWMK..', '..KCCCCCCCCCK.', '..KCCWWWWCCGG.', '..KCCCCCCCGGK.',
    '...KCCCCCCKK..', '...KTTTTTTK...', '..KLL...LLK...', '..KL.....LK...', '..KK.....KK...',
    '.BBB.....BBB..', '..............',
  ];
  const geminiA = [
    '......GGG.....', '.....KHHHK....', '....KHHHHHK...', '...KHHHHHHHK..', '...KSSSSSSSK..',
    '...KSEKSESKK..', '....KSSPPSS...', '...KCCCCCCCK..', '..KCCGGGGCCCK.', '..KCCCCCCCCCK.',
    '...KCCWWCCCK..', '...KTTTTTTK...', '...KLL..LLK...', '....KL..KL....', '....KK..KK....',
    '...BBB..BBB...', '..............',
  ];
  const geminiB = [
    '.....GGG......', '.....KHHHK....', '....KHHHHHK...', '...KHHHHHHHK..', '...KSSSSSSSK..',
    '...KSEKSESKK..', '....KSSPPSS...', '...KCCCCCCCK..', '..KCCGGGGCCCK.', '..KCCCCCCCCCK.',
    '...KCCWWCCCK..', '...KTTTTTTK...', '..KLL...LLK...', '..KL.....LK...', '..KK.....KK...',
    '.BBB.....BBB..', '..............',
  ];
  const codexA = [
    '....KKKKKKK...', '...KHHHHHHHK..', '...KhhhhhhWWK.', '...KSSSSSSSK..', '...KSEKSESKK..',
    '....KSSPPSS...', '...KCCCCCCC...', '..KCCCCCMMMG..', '..KCCCCCMGGK..', '..KCCCCCMMMK..',
    '...KCCCCCCK...', '...KTTTTTTK...', '...KLL..LLK...', '....KL..KL....', '....KK..KK....',
    '...BBB..BBB...', '..............',
  ];
  const codexB = [
    '....KKKKKKK...', '...KHHHHHHHK..', '...KhhhhhhWWK.', '...KSSSSSSSK..', '...KSEKSESKK..',
    '....KSSPPSS...', '...KCCCCCCC...', '..KCCCCCMMMG..', '..KCCCCCMGGK..', '..KCCCCCMMMK..',
    '...KCCCCCCK...', '...KTTTTTTK...', '..KLL...LLK...', '..KL.....LK...', '..KK.....KK...',
    '.BBB.....BBB..', '..............',
  ];
  const seekA = [
    '....KKKKKK....', '...KHHHHHHK..K', '..KHHhhhhHHK.K', '..KHHSSSSSHK.G', '..KHSEKSESHKGG',
    '...KHHSSPPK..G', '...KCCCCCCC..K', '..KCCWWWWCCK..', '..KCCCCCCCCK..', '...KCCWWCCK...',
    '...KTTTTTTK...', '...KLL..LLK...', '....KL..KL....', '....KK..KK....', '...BBB..BBB...',
    '..............', '..............',
  ];
  const seekB = [
    '....KKKKKK....', '...KHHHHHHK..K', '..KHHhhhhHHK.K', '..KHHSSSSSHK.G', '..KHSEKSESHKGG',
    '...KHHSSPPK..G', '...KCCCCCCC..K', '..KCCWWWWCCK..', '..KCCCCCCCCK..', '...KCCWWCCK...',
    '...KTTTTTTK...', '..KLL...LLK...', '..KL.....LK...', '..KK.....KK...', '.BBB.....BBB..',
    '..............', '..............',
  ];
  const roverA = [
    '...G......G....', '...K..DD..K....', '..KKKKKKKKKK...', '.KBBBBBBBBBBK..', 'KBCCCECCCECCBK.',
    'KBCCCCCCCCCCBK.', '.KBBBBBBBBBBK..', '..KWWWWWWWWK...', '.KWW.KWWK.WWK..', '..KK..KK..KK...',
  ];
  const roverB = [
    '...G......G....', '..K...DD...K...', '..KKKKKKKKKK...', '.KBBBBBBBBBBK..', 'KBCCCECCCECCBK.',
    'KBCCCCCCCCCCBK.', '.KBBBBBBBBBBK..', '..KWWWWWWWWK...', '..KW.KWWK.KWK..', '..KK..KK..KK...',
  ];
  const skaterA = [
    '....KKKKK....', '...KHHHHHK...', '..KHHHHWWWK..', '..KSSSSSSSK..', '..KSESKSSSK..', '...KSSPPSS...',
    '..KJJJJJWWK..', '.KJJJWWJJJKK.', '.KJJWWJJJSSK.', '..KJJJJJJKK..', '..KTTTTTTK...', '..KLLKKLLK...',
    '...KL..KL..K.', '...KL..KL.K..', '...KK..KK.K..', '..BGG..GG.K..', '........KKK..', '.............',
  ];
  const skaterB = [
    '....KKKKK....', '...KHHHHHK...', '..KHHHHWWWK..', '..KSSSSSSSK..', '..KSESKSSSK..', '...KSSPPSS...',
    '..KJJJJJWWK..', '.KJJJWWJJJKK.', '.KJJWWJJJSSK.', '..KJJJJJJKK..', '..KTTTTTTK...', '..KLLKKLLK...',
    '..KL....KL.K.', '.KL......K.K.', '.KK......K.K.', 'BGG......GKK.', '..........KK.', '.............',
  ];
  const goalieRows = [
    '....KKKKK.....', '...KHHHHHK....', '..KHHWWWWWK...', '..KSSKSSKSK...', '..KSSKKKKSS...', '...KWWWWWWK...',
    '..KJJJJJJJKK..', '.KKJWWJJJWJWK.', '.KWJJJJJJJPPK.', '.KKJJJJJJJPPK.', '..KPPPPPPPK...', '..KWWKKWWKK...',
    '..KWW..WWK..K.', '..KWW..WWK..K.', '..KWW..WWK.KK.', '..BGG..GGK.KK.', '...........K..', '..............',
  ];
  const goalRows = [
    'RRRRRR..........', 'RMMMMMRR........', 'RM.M.M.RR.......', 'RMMMMMM.MR......', 'RM.M.M.M.R......',
    'RMMMMMM.MR......', 'RM.M.M.M.R......', 'RMMMMMM.MR......', 'RM.M.M.M.R......', 'RMMMMMM.MR......',
    'RM.M.M.M.R......', 'RMMMMMM.MR......', 'RM.M.M.M.R......', 'RMMMMMM.MR......', 'RM.M.M.M.R......',
    'RMMMMMM.MR......', 'RM.M.M.M.R......', 'RMMMMMM.MR......', 'RM.M.M.MRR......', 'RMMMMMRR........',
    'RRRRRR..........', '................',
  ];
  const palRed = { K:'#262124', H:'#9e3e37', W:'#f4eee6', S:'#f6d2b6', E:'#242024', P:'#e6a395', J:'#c94c42', T:'#3d3336', L:'#d9d0c4', B:'#344150', G:'#a9b9c8' };
  const palTeal = { K:'#1b262c', H:'#28525d', W:'#e9f2f2', S:'#f4cfb3', E:'#1c2428', P:'#d5958a', J:'#2f6570', T:'#27363d', L:'#2b4048', B:'#334150', G:'#a8b8c8' };
  const hockeyRed: [HTMLCanvasElement, HTMLCanvasElement] = [makeSprite(skaterA, palRed, 2), makeSprite(skaterB, palRed, 2)];
  const hockeyTeal: [HTMLCanvasElement, HTMLCanvasElement] = [makeSprite(skaterA, palTeal, 2), makeSprite(skaterB, palTeal, 2)];
  const goalieRed = makeSprite(goalieRows, { ...palRed, P:'#e8dfd4' }, 2);
  const goalieTeal = makeSprite(goalieRows, { ...palTeal, P:'#d9e7e8' }, 2);
  const goalLeft = makeSprite(goalRows, { R:'#b44346', M:'#5f6c7b' }, 2);

  cachedSprites = {
    workers: [
      { glow: '#fde68a', sprites: makePair(claudeA, claudeB, { K:'#261e1c', H:'#8c3f2e', h:'#c96846', S:'#f8d9c0', E:'#1f1a19', P:'#e89d8b', W:'#fef3c7', M:'#9a3412', C:'#d97757', G:'#fde68a', T:'#4a3b36', L:'#3b3f4a', B:'#272a30' }) },
      { glow: '#93c5fd', sprites: makePair(geminiA, geminiB, { K:'#1b2238', H:'#3b52c9', h:'#6e84f5', S:'#f8d9c0', E:'#1b2234', P:'#e8a09a', W:'#e0e7ff', C:'#4f6ef7', G:'#bae6fd', T:'#2a3763', L:'#243052', B:'#1e293b' }) },
      { glow: '#6ee7b7', sprites: makePair(codexA, codexB, { K:'#152624', H:'#0f766e', h:'#14b8a6', S:'#f7d6bc', E:'#142522', P:'#e8a196', W:'#ecfdf5', M:'#1e293b', C:'#0d9488', G:'#6ee7b7', T:'#22423d', L:'#1e3a37', B:'#263038' }) },
      { glow: '#c4b5fd', sprites: makePair(seekA, seekB, { K:'#1c1933', H:'#3730a3', h:'#6366f1', S:'#f8d9c0', E:'#18162c', P:'#e69c95', W:'#e0e7ff', C:'#4f46e5', G:'#fde047', T:'#312e81', L:'#282454', B:'#1e1b33' }) },
    ],
    foxSleep: makeSprite([
      'OO...OO...WW', 'OOO.OOO..WWO', 'OOSOSOO.OOOW', '.OOOOO.OOOO.', '.OOEBOOOOOO.', '..OOOOOOOO..', '...OO..OO...',
    ], { O:'#ea580c', S:'#fdba74', W:'#fff7ed', E:'#1c1917', B:'#431407' }, 2),
    foxAwake: makeSprite([
      'OO...OO...WW', 'OOO.OOO..WWO', 'OOSOSOO.OOOW', '.OOOOO.OOOO.', '.OKEBKOOOOO.', '..OOOOOOOO..', '...OO..OO...',
    ], { O:'#ea580c', S:'#fdba74', W:'#fff7ed', E:'#1c1917', K:'#fef08a', B:'#431407' }, 2),
    camperMarsh: makeSprite([
      '...KKKKK....', '..KHHHHHK...', '..KSSSSSK...', '..KSEKSES...', '...KSSPSS...', '..KCCCCCCK..',
      '.KCCWWWCCKK.', '.KCCCCCCK..K', '..KTTTTK..KW', '..KLLLLK..W.', '..KK..KK....',
    ], { K:'#1f2937', H:'#b45309', S:'#fde2c7', E:'#1f2937', P:'#eca091', C:'#0284c7', W:'#fef3c7', T:'#334155', L:'#1e293b' }, 2),
    camperGuitar: makeSprite([
      '...KKKKK....', '..KHHHHHK...', '..KSSSSSK...', '..KSEKSES...', '...KSSPSS...', '..KCCCCCCK..',
      '.KCCGGGWWK..', '.KCGWWGGGK..', '..KGGGGGGK..', '..KLLLLLLK..', '..KK....KK..',
    ], { K:'#1f2937', H:'#9d174d', S:'#fde2c7', E:'#1f2937', P:'#eca091', C:'#059669', G:'#d97706', W:'#fde68a', L:'#334155' }, 2),
    rovers: [
      [makeSprite(roverA, { G:'#38bdf8', K:'#0f172a', D:'#7dd3fc', B:'#1e293b', C:'#3b82f6', E:'#f8fafc', W:'#475569' }),
       makeSprite(roverB, { G:'#38bdf8', K:'#0f172a', D:'#38bdf8', B:'#1e293b', C:'#3b82f6', E:'#f8fafc', W:'#64748b' })],
      [makeSprite(roverA, { G:'#34d399', K:'#0f172a', D:'#6ee7b7', B:'#1e293b', C:'#0d9488', E:'#fef08a', W:'#475569' }),
       makeSprite(roverB, { G:'#34d399', K:'#0f172a', D:'#34d399', B:'#1e293b', C:'#0d9488', E:'#fef08a', W:'#64748b' })],
      [makeSprite(roverA, { G:'#e879f9', K:'#0f172a', D:'#f0abfc', B:'#1e293b', C:'#6366f1', E:'#f8fafc', W:'#475569' }),
       makeSprite(roverB, { G:'#e879f9', K:'#0f172a', D:'#e879f9', B:'#1e293b', C:'#6366f1', E:'#f8fafc', W:'#64748b' })],
    ],
    hockeyRed,
    hockeyRedL: [flipX(hockeyRed[0]), flipX(hockeyRed[1])],
    hockeyTeal,
    hockeyTealL: [flipX(hockeyTeal[0]), flipX(hockeyTeal[1])],
    goalieRed,
    goalieRedL: flipX(goalieRed),
    goalieTeal,
    goalieTealL: flipX(goalieTeal),
    goalLeft,
    goalRight: flipX(makeSprite(goalRows, { R:'#496e84', M:'#64748b' }, 2)),
  };
  return cachedSprites;
}

function drawBranch(ctx: CanvasRenderingContext2D, x: number, y: number, ang: number, len: number, depth: number, lw: number) {
  if (depth <= 0 || len < 3) return;
  const x2 = x + Math.cos(ang) * len;
  const y2 = y + Math.sin(ang) * len;
  ctx.lineWidth = lw;
  ctx.beginPath(); ctx.moveTo(x, y); ctx.lineTo(x2, y2); ctx.stroke();
  if (depth > 1) {
    const sub = len * 0.58;
    drawBranch(ctx, x + Math.cos(ang) * len * 0.48, y + Math.sin(ang) * len * 0.48, ang + 0.62, sub * 0.8, depth - 1, lw * 0.72);
    drawBranch(ctx, x + Math.cos(ang) * len * 0.52, y + Math.sin(ang) * len * 0.52, ang - 0.62, sub * 0.8, depth - 1, lw * 0.72);
    drawBranch(ctx, x2, y2, ang + 0.35, sub, depth - 1, lw * 0.7);
    drawBranch(ctx, x2, y2, ang - 0.35, sub, depth - 1, lw * 0.7);
  }
}

function samplePoly(pts: ReadonlyArray<readonly [number, number]>, t: number): readonly [number, number] {
  let total = 0;
  const lens: number[] = [];
  for (let i = 0; i < pts.length - 1; i += 1) {
    const d = Math.hypot(pts[i + 1]![0] - pts[i]![0], pts[i + 1]![1] - pts[i]![1]);
    lens.push(d); total += d;
  }
  let dist = Math.max(0, Math.min(1, t)) * total;
  for (let i = 0; i < lens.length; i += 1) {
    const seg = lens[i]!;
    if (dist <= seg || i === lens.length - 1) {
      const k = seg ? dist / seg : 0;
      return [pts[i]![0] + (pts[i + 1]![0] - pts[i]![0]) * k, pts[i]![1] + (pts[i + 1]![1] - pts[i]![1]) * k];
    }
    dist -= seg;
  }
  return pts[0]!;
}

const BURST_PALETTES: Record<Exclude<ComposerScene, 'off'>, string[]> = {
  workshop: ['#f97316', '#fde047', '#60a5fa', '#34d399'],
  koi: ['#2dd4bf', '#38bdf8', '#fda4af', '#ffffff'],
  camp: ['#fde047', '#fb923c', '#c4b5fd', '#ffffff'],
  circuit: ['#38bdf8', '#818cf8', '#34d399', '#fbbf24'],
  hockey: ['#e0f2fe', '#93c5fd', '#f87171', '#ffffff'],
};

const REFREEZE_DELAY_MS = 2600;

export function ComposerSceneOverlay({
  scene, theme, agentState, hasDraft, blocked, reducedMotion, sendBurstKey,
}: ComposerSceneOverlayProps) {
  const overlayRef = useRef<HTMLDivElement>(null);
  const bgRef = useRef<HTMLCanvasElement>(null);
  const fgRef = useRef<HTMLCanvasElement>(null);
  const trailRef = useRef<HTMLCanvasElement>(null);
  const burstRef = useRef<HTMLCanvasElement>(null);
  const propsRef = useRef({ scene, theme, agentState, hasDraft, blocked, reducedMotion });
  propsRef.current = { scene, theme, agentState, hasDraft, blocked, reducedMotion };

  const wakeRef = useRef<(() => void) | null>(null);
  const burstFnRef = useRef<(() => void) | null>(null);
  const lastBurstKeyRef = useRef(sendBurstKey);

  // Sync reactive prop changes to wake/thaw the animation loop
  useEffect(() => {
    wakeRef.current?.();
  }, [scene, theme, agentState, hasDraft, blocked, reducedMotion]);

  useEffect(() => {
    if (sendBurstKey !== lastBurstKeyRef.current) {
      lastBurstKeyRef.current = sendBurstKey;
      burstFnRef.current?.();
    }
  }, [sendBurstKey]);

  useEffect(() => {
    if (typeof window === 'undefined' || scene === 'off' || reducedMotion) return;
    const overlay = overlayRef.current;
    const bgCanvas = bgRef.current;
    const fgCanvas = fgRef.current;
    const trailCanvas = trailRef.current;
    const host = overlay?.parentElement;
    if (!overlay || !bgCanvas || !fgCanvas || !trailCanvas || !host) return;

    const bgCtx = bgCanvas.getContext('2d');
    const fgCtx = fgCanvas.getContext('2d');
    const trailCtx = trailCanvas.getContext('2d');
    if (!bgCtx || !fgCtx || !trailCtx) return;

    const sprites = getSprites();
    let w = 640, h = 112, dpr = Math.min(window.devicePixelRatio || 1, 2);
    let hovered = false, focused = false, composing = false;
    let pointerIn = false, pointerX = 320, pointerY = 56, prevPtrX = 320, ptrVX = 0;
    let frozen = !propsRef.current.hasDraft && !propsRef.current.blocked;
    let freezeAmount = frozen ? 1 : 0;
    let meltRadius = frozen ? 0 : 900;
    let refreezeAt: number | null = null;
    let elapsed = 0, lastTs = 0, rafId: number | null = null;

    // Scene worlds
    let clouds: Array<{ x: number; y: number; rx: number; ry: number; spd: number }> = [];
    let lanterns: Array<{ x: number; y: number; ang: number; vel: number; phase: number }> = [];
    let workers: Array<{ idx: number; x: number; dir: number; spd: number; phase: number; pause: number; emote: string; emoteT: number }> = [];
    let wsSmoke: Array<{ x: number; y: number; vx: number; vy: number; life: number; sz: number }> = [];
    let wsSparkles: Array<{ x: number; y: number; vy: number; life: number; c: string }> = [];

    let pebbles: Array<{ x: number; y: number; rx: number; ry: number; rot: number; tone: number }> = [];
    let fish: Array<{ x: number; y: number; ang: number; spd: number; baseSpd: number; phase: number; len: number; curve: number; turnBias: number; color: { body: string; spot: string; spot2: string; fin: string } }> = [];
    let pads: Array<{ x: number; y: number; r: number; notch: number; flower: boolean }> = [];
    let petals: Array<{ x: number; y: number; vx: number; vy: number; rot: number }> = [];
    let ripples: Array<{ x: number; y: number; r: number; maxR: number }> = [];
    let rippleTick = 0;

    let stars: Array<{ x: number; y: number; sz: number; hero: boolean; ph: number }> = [];
    let fireflies: Array<{ x: number; y: number; ph: number; rx: number; ry: number }> = [];
    let embers: Array<{ x: number; y: number; vx: number; vy: number; life: number }> = [];
    let shooting: Array<{ x: number; y: number; vx: number; vy: number; life: number }> = [];
    let notes: Array<{ x: number; y: number; life: number }> = [];
    let zzz: Array<{ x: number; y: number; life: number }> = [];
    let shootCd = 2.4, zzzT = 0;

    let traces: Array<Array<readonly [number, number]>> = [];
    let chips: Array<{ x: number; y: number; w: number; h: number; label: string }> = [];
    let packets: Array<{ traceIdx: number; t: number; spd: number; dir: number; color: string }> = [];
    let rovers: Array<{ idx: number; x: number; y: number; dir: number; spd: number; phase: number; weldT: number; welding: number }> = [];
    let sparks: Array<{ x: number; y: number; vx: number; vy: number; life: number }> = [];

    let goalL = { x: 220, y: 56 }, goalR = { x: 420, y: 56 };
    let skaters: Array<{ role: 'goalie' | 'skater'; team: 'red' | 'teal'; x: number; y: number; vx: number; vy: number; facing: number; phase: number; homeX: number; homeY: number; spd: number }> = [];
    let puck = { x: 320, y: 56, vx: 0.55, vy: -0.25, owner: -1, cd: 0 };
    let snowSprays: Array<{ x: number; y: number; vx: number; vy: number; life: number; sz: number }> = [];
    let flakes: Array<{ x: number; y: number; r: number; vx: number; vy: number; a: number; tw: number }> = [];

    const speedMul = () => {
      const a = propsRef.current.agentState;
      return a === 'running' ? 2.1 : a === 'awaiting' ? 0.55 : 1.0;
    };

    const drawIceStatic = () => {
      const dark = propsRef.current.theme === 'dark';
      trailCtx.clearRect(0, 0, w, h);
      bgCtx.clearRect(0, 0, w, h);
      bgCtx.save();
      bgCtx.strokeStyle = dark ? 'rgba(147,210,255,0.16)' : 'rgba(100,158,210,0.20)';
      bgCtx.lineWidth = 1.4;
      bgCtx.beginPath(); bgCtx.moveTo(w * 0.5, 10); bgCtx.lineTo(w * 0.5, h - 10); bgCtx.stroke();
      bgCtx.beginPath(); bgCtx.ellipse(w * 0.5, h * 0.54, 30, 14, 0, 0, Math.PI * 2); bgCtx.stroke();
      bgCtx.strokeStyle = dark ? 'rgba(195,232,255,0.34)' : 'rgba(255,255,255,0.72)';
      bgCtx.lineCap = 'round';
      drawBranch(bgCtx, w - 8, 6, Math.PI * 0.78, 30, 3, 1.0);
      drawBranch(bgCtx, 6, h - 6, -Math.PI * 0.22, 26, 3, 0.95);
      drawBranch(bgCtx, 10, 6, Math.PI * 0.18, 20, 3, 0.8);
      bgCtx.strokeStyle = dark ? 'rgba(218,244,255,0.68)' : 'rgba(255,255,255,0.92)';
      bgCtx.lineWidth = 1.1;
      bgCtx.beginPath(); bgCtx.moveTo(0, h * 0.56); bgCtx.lineTo(w * 0.05, h * 0.62); bgCtx.lineTo(w * 0.11, h * 0.72); bgCtx.stroke();
      bgCtx.beginPath(); bgCtx.moveTo(w * 0.93, h * 0.10); bgCtx.lineTo(w * 0.86, h * 0.24); bgCtx.lineTo(w * 0.80, h * 0.36); bgCtx.stroke();
      bgCtx.restore();
    };

    const initWorld = () => {
      clouds = Array.from({ length: 6 }, (_, i) => ({ x: (w / 5) * i, y: 18 + (i % 3) * 16, rx: 32 + (i % 3) * 14, ry: 10 + (i % 2) * 4, spd: 0.10 + (i % 3) * 0.04 }));
      lanterns = [0.18, 0.33, 0.48, 0.63, 0.78].map((rx, i) => ({ x: w * rx, y: 16 + Math.sin(i * 0.9) * 5, ang: 0, vel: 0, phase: i * 1.1 }));
      workers = sprites.workers.map((_, i) => ({ idx: i, x: 96 + (i / 3.5) * Math.max(80, w - 190), dir: i % 2 === 0 ? 1 : -1, spd: 0.44 + (i % 3) * 0.12, phase: i * 1.4, pause: 0, emote: '', emoteT: 0 }));
      wsSmoke = []; wsSparkles = [];

      let seed = 1337;
      const rand = () => { seed = (seed * 16807) % 2147483647; return (seed - 1) / 2147483646; };
      pebbles = Array.from({ length: 24 }, () => ({ x: 18 + rand() * Math.max(10, w - 36), y: 12 + rand() * Math.max(10, h - 24), rx: 5 + rand() * 7, ry: 3 + rand() * 4, rot: rand() * Math.PI, tone: rand() }));
      const koiPals = [
        { body:'#ef4444', spot:'#ffffff', spot2:'#1f2937', fin:'rgba(255,248,248,0.72)' },
        { body:'#f97316', spot:'#fff7ed', spot2:'#fb923c', fin:'rgba(255,237,213,0.74)' },
        { body:'#f59e0b', spot:'#fef3c7', spot2:'#f59e0b', fin:'rgba(254,243,199,0.70)' },
        { body:'#f8fafc', spot:'#dc2626', spot2:'#f8fafc', fin:'rgba(241,245,249,0.74)' },
        { body:'#1e293b', spot:'#f97316', spot2:'#f8fafc', fin:'rgba(226,232,240,0.62)' },
      ];
      fish = koiPals.map((c, i) => {
        const ang = (i / koiPals.length) * Math.PI * 2;
        return { x: w * 0.5 + Math.cos(ang) * Math.min(200, w * 0.28), y: h * 0.5 + Math.sin(ang) * (h * 0.22), ang, spd: 0.56 + (i % 3) * 0.12, baseSpd: 0.56 + (i % 3) * 0.12, phase: i * 1.4, len: 24 + (i % 2) * 4, curve: 0, turnBias: (i % 2 === 0 ? 1 : -1) * 0.005, color: c };
      });
      pads = [
        { x: w * 0.13, y: h * 0.28, r: 16, notch: 0.45, flower: true },
        { x: w * 0.19, y: h * 0.72, r: 11, notch: 2.3, flower: false },
        { x: w * 0.85, y: h * 0.68, r: 18, notch: 3.6, flower: true },
        { x: w * 0.80, y: h * 0.24, r: 12, notch: 1.25, flower: false },
      ];
      petals = Array.from({ length: 12 }, () => ({ x: Math.random() * w, y: Math.random() * h, vx: 0.14 + Math.random() * 0.14, vy: -0.04 + Math.random() * 0.08, rot: Math.random() * 6.28 }));
      ripples = [];

      stars = Array.from({ length: 48 }, (_, i) => ({ x: Math.random() * w, y: 6 + Math.random() * (h * 0.66), sz: i < 6 ? 2 : 1, hero: i < 5, ph: Math.random() * 6.28 }));
      fireflies = Array.from({ length: 15 }, (_, i) => ({ x: Math.random() * w, y: 16 + Math.random() * Math.max(20, h - 30), ph: i * 0.85, rx: 0.3 + Math.random() * 0.3, ry: 0.2 + Math.random() * 0.25 }));
      embers = []; shooting = []; notes = []; zzz = [];

      const ly = [Math.round(h * 0.24), Math.round(h * 0.52), Math.round(h * 0.80)] as const;
      traces = [
        [[16, ly[0]], [w * 0.21, ly[0]], [w * 0.25, ly[1]], [w * 0.74, ly[1]], [w * 0.78, ly[0]], [w - 16, ly[0]]],
        [[16, ly[2]], [w * 0.17, ly[2]], [w * 0.22, ly[1]], [w * 0.44, ly[1]], [w * 0.49, ly[2]], [w - 16, ly[2]]],
        [[32, ly[1]], [w * 0.34, ly[1]], [w * 0.38, ly[0]], [w * 0.62, ly[0]], [w * 0.67, ly[2]], [w - 32, ly[2]]],
      ];
      chips = [
        { x: w * 0.26, y: ly[1], w: 40, h: 20, label: 'ORCH' },
        { x: w * 0.50, y: ly[0], w: 42, h: 18, label: 'MODEL' },
        { x: w * 0.74, y: ly[1], w: 40, h: 20, label: 'TOOLS' },
      ];
      packets = Array.from({ length: 12 }, (_, i) => ({ traceIdx: i % traces.length, t: Math.random(), spd: 0.11 + (i % 4) * 0.04, dir: i % 2 === 0 ? 1 : -1, color: ['#38bdf8', '#a78bfa', '#34d399', '#fbbf24'][i % 4]! }));
      rovers = [0, 1, 2].map((i) => ({ idx: i, x: w * (0.20 + i * 0.28), y: ly[i % 3]!, dir: i % 2 === 0 ? 1 : -1, spd: 0.44 + i * 0.08, phase: i * 1.2, weldT: 1.4 + i * 0.9, welding: 0 }));
      sparks = [];

      const midY = h * 0.56;
      const span = Math.min(180, Math.max(95, w * 0.18));
      goalL = { x: w * 0.5 - span, y: midY };
      goalR = { x: w * 0.5 + span, y: midY };
      skaters = [
        { role:'goalie', team:'red', x: goalL.x + 15, y: midY, vx:0, vy:0, facing:1, phase:0, homeX: goalL.x + 15, homeY: midY, spd:0.9 },
        { role:'goalie', team:'teal', x: goalR.x - 15, y: midY, vx:0, vy:0, facing:-1, phase:1.5, homeX: goalR.x - 15, homeY: midY, spd:0.9 },
        { role:'skater', team:'red', x: w * 0.5 - 52, y: midY - 12, vx:0.3, vy:0.1, facing:1, phase:0.4, homeX: w * 0.5 - 48, homeY: midY - 14, spd:1.05 },
        { role:'skater', team:'red', x: w * 0.5 - 26, y: midY + 14, vx:0.35, vy:-0.1, facing:1, phase:1.8, homeX: w * 0.5 - 70, homeY: midY + 14, spd:0.94 },
        { role:'skater', team:'teal', x: w * 0.5 + 50, y: midY - 10, vx:-0.35, vy:0.08, facing:-1, phase:1.1, homeX: w * 0.5 + 46, homeY: midY - 12, spd:1.02 },
        { role:'skater', team:'teal', x: w * 0.5 + 30, y: midY + 14, vx:-0.25, vy:-0.1, facing:-1, phase:2.5, homeX: w * 0.5 + 70, homeY: midY + 14, spd:0.92 },
      ];
      puck = { x: w * 0.5, y: midY + 2, vx: 0.55, vy: -0.25, owner: -1, cd: 0 };
      snowSprays = [];
      flakes = Array.from({ length: 28 }, () => ({ x: Math.random() * w, y: Math.random() * h, r: Math.random() < 0.7 ? 1 : 2, vx: -0.14 + Math.random() * 0.28, vy: 0.14 + Math.random() * 0.24, a: 0.35 + Math.random() * 0.48, tw: Math.random() * 6.28 }));
      if (propsRef.current.scene === 'hockey') drawIceStatic();
    };

    const resize = () => {
      const rect = host.getBoundingClientRect();
      w = Math.max(240, Math.round(rect.width));
      h = Math.max(88, Math.round(rect.height));
      dpr = Math.min(window.devicePixelRatio || 1, 2);
      const rad = window.getComputedStyle(host).borderRadius || '14px';
      overlay.style.borderRadius = rad;
      for (const c of [bgCanvas, fgCanvas, trailCanvas]) {
        c.width = Math.round(w * dpr);
        c.height = Math.round(h * dpr);
        c.style.width = `${w}px`;
        c.style.height = `${h}px`;
      }
      bgCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
      fgCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
      trailCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
      fgCtx.imageSmoothingEnabled = false;
      initWorld();
    };

    const shouldBeThawed = () => {
      const p = propsRef.current;
      return p.scene === 'off' || p.reducedMotion || p.hasDraft || p.blocked || hovered || focused || composing;
    };

    const scheduleRefreeze = () => {
      if (shouldBeThawed()) { refreezeAt = null; return; }
      if (!frozen) refreezeAt = performance.now() + REFREEZE_DELAY_MS;
    };

    const drawWorkshop = (dt: number) => {
      const dark = propsRef.current.theme === 'dark';
      const mul = speedMul();
      bgCtx.clearRect(0, 0, w, h); fgCtx.clearRect(0, 0, w, h);
      bgCtx.fillStyle = dark ? 'rgba(99,114,174,0.16)' : 'rgba(255,255,255,0.58)';
      for (const c of clouds) {
        c.x += (c.spd * mul + (pointerIn ? ptrVX * 0.008 : 0)) * dt * 60;
        if (c.x - c.rx > w + 20) c.x = -c.rx - 20;
        bgCtx.beginPath();
        bgCtx.ellipse(c.x, c.y, c.rx, c.ry, 0, 0, Math.PI * 2);
        bgCtx.ellipse(c.x - c.rx * 0.44, c.y + 4, c.rx * 0.56, c.ry * 0.72, 0, 0, Math.PI * 2);
        bgCtx.ellipse(c.x + c.rx * 0.46, c.y + 3, c.rx * 0.52, c.ry * 0.68, 0, 0, Math.PI * 2);
        bgCtx.fill();
      }
      const sunX = w * 0.5, sunY = h * 0.28;
      const sg = bgCtx.createRadialGradient(sunX, sunY, 4, sunX, sunY, 52);
      sg.addColorStop(0, dark ? 'rgba(254,240,138,0.34)' : 'rgba(251,191,114,0.46)'); sg.addColorStop(1, 'transparent');
      bgCtx.fillStyle = sg; bgCtx.beginPath(); bgCtx.arc(sunX, sunY, 52, 0, Math.PI * 2); bgCtx.fill();
      bgCtx.fillStyle = dark ? 'rgba(254,243,199,0.72)' : 'rgba(255,247,237,0.78)';
      bgCtx.beginPath(); bgCtx.arc(sunX, sunY, dark ? 12 : 18, 0, Math.PI * 2); bgCtx.fill();

      const deckY = Math.round(h - 20);
      fgCtx.fillStyle = dark ? '#5b4030' : '#bc8f66'; fgCtx.fillRect(14, deckY, w - 28, 5);
      fgCtx.fillStyle = dark ? '#3a281e' : '#8e6240'; fgCtx.fillRect(14, deckY + 5, w - 28, 4);
      fgCtx.fillStyle = dark ? '#2a1c14' : '#734d30';
      for (let x = 22; x < w - 18; x += 14) fgCtx.fillRect(x, deckY, 1, 5);
      for (let x = 24; x < w - 20; x += 72) {
        fgCtx.fillStyle = dark ? '#6e4d37' : '#a0724c'; fgCtx.fillRect(x, deckY - 12, 3, 12);
        fgCtx.fillStyle = '#fde68a'; fgCtx.fillRect(x + 1, deckY - 13, 1, 1);
      }
      const px = 22;
      fgCtx.fillStyle = dark ? '#3f2e2b' : '#ebd3b8'; fgCtx.fillRect(px + 6, deckY - 26, 38, 26);
      fgCtx.fillStyle = '#fde68a'; fgCtx.fillRect(px + 13, deckY - 18, 22, 12);
      fgCtx.fillStyle = dark ? '#5c3f34' : '#8d553e'; fgCtx.fillRect(px + 23, deckY - 18, 2, 12); fgCtx.fillRect(px + 13, deckY - 13, 22, 2);
      fgCtx.fillStyle = dark ? '#5a3931' : '#a64d38';
      fgCtx.fillRect(px, deckY - 30, 50, 5); fgCtx.fillRect(px + 4, deckY - 34, 42, 4); fgCtx.fillRect(px + 10, deckY - 37, 30, 3);
      fgCtx.fillStyle = '#f59e0b'; fgCtx.fillRect(px + 21, deckY - 39, 8, 2);

      const kx = w - 70;
      fgCtx.fillStyle = dark ? '#3a2d2d' : '#f1dec8'; fgCtx.fillRect(kx + 4, deckY - 22, 36, 22);
      fgCtx.fillStyle = dark ? '#4d3a3a' : '#8c5a44'; fgCtx.fillRect(kx, deckY - 26, 44, 4); fgCtx.fillRect(kx + 5, deckY - 29, 34, 3);
      fgCtx.fillStyle = '#fb923c'; fgCtx.fillRect(kx + 15, deckY - 11, 14, 7);
      fgCtx.fillStyle = '#d97706'; fgCtx.fillRect(kx + 18, deckY - 15, 8, 4);
      if (Math.random() < 0.08 * mul) {
        wsSmoke.push({ x: kx + 22, y: deckY - 31, vx: 0.22, vy: -0.42, life: 1.4, sz: 3 });
        wsSmoke.push({ x: px + 34, y: deckY - 37, vx: 0.16, vy: -0.34, life: 1.2, sz: 2 });
      }
      for (let i = wsSmoke.length - 1; i >= 0; i -= 1) {
        const sm = wsSmoke[i]!; sm.life -= dt; sm.x += sm.vx * dt * 60; sm.y += sm.vy * dt * 60;
        if (sm.life <= 0) { wsSmoke.splice(i, 1); continue; }
        bgCtx.fillStyle = dark ? `rgba(226,232,240,${sm.life * 0.18})` : `rgba(255,255,255,${sm.life * 0.44})`;
        bgCtx.beginPath(); bgCtx.arc(sm.x, sm.y, sm.sz + (1.4 - sm.life) * 3.5, 0, Math.PI * 2); bgCtx.fill();
      }
      bgCtx.strokeStyle = dark ? 'rgba(203,213,225,0.28)' : 'rgba(120,68,36,0.28)'; bgCtx.lineWidth = 1;
      bgCtx.beginPath(); bgCtx.moveTo(px + 46, deckY - 30); bgCtx.quadraticCurveTo(w * 0.5, 38, kx + 2, deckY - 26); bgCtx.stroke();

      for (const l of lanterns) {
        const wind = Math.sin(elapsed * 1.4 + l.phase) * 0.06 + (pointerIn && Math.hypot(pointerX - l.x, pointerY - l.y) < 85 ? ptrVX * 0.012 : 0);
        l.vel += (-l.ang * 14 + wind * 6) * dt; l.vel *= Math.pow(0.88, dt * 60);
        l.ang = Math.max(-0.5, Math.min(0.5, l.ang + l.vel * dt * 6));
        const lx = Math.round(l.x + Math.sin(l.ang) * 14);
        const ly = Math.round(l.y + Math.cos(l.ang) * 8);
        const glowR = propsRef.current.agentState === 'awaiting' ? 38 : 24;
        const gr = bgCtx.createRadialGradient(lx, ly + 4, 2, lx, ly + 4, glowR);
        gr.addColorStop(0, propsRef.current.agentState === 'awaiting' ? 'rgba(251,191,36,0.62)' : 'rgba(253,186,116,0.40)'); gr.addColorStop(1, 'transparent');
        bgCtx.fillStyle = gr; bgCtx.beginPath(); bgCtx.arc(lx, ly + 4, glowR, 0, Math.PI * 2); bgCtx.fill();
        fgCtx.fillStyle = dark ? '#94a3b8' : '#78350f'; fgCtx.fillRect(Math.round(l.x), 0, 1, ly);
        fgCtx.fillStyle = propsRef.current.agentState === 'awaiting' ? '#f59e0b' : '#ea580c'; fgCtx.fillRect(lx - 4, ly, 9, 11);
        fgCtx.fillStyle = '#fef3c7'; fgCtx.fillRect(lx - 2, ly + 2, 5, 7);
      }

      for (const wk of workers) {
        if (wk.pause > 0) wk.pause -= dt;
        else {
          wk.x += wk.dir * wk.spd * mul * dt * 60;
          if (wk.x > kx - 12) { wk.dir = -1; wk.pause = 0.55; wk.emote = '☕'; wk.emoteT = 0.85; }
          if (wk.x < px + 56) { wk.dir = 1; wk.pause = 0.5; wk.emote = '📜'; wk.emoteT = 0.85; }
        }
        if (wk.emoteT > 0) wk.emoteT -= dt;
        wk.phase += dt * (wk.pause > 0 ? 1.5 : 4.8 * mul);
        const frame = (Math.floor(wk.phase) % 2) as 0 | 1;
        const def = sprites.workers[wk.idx]!;
        const spr = wk.dir >= 0 ? def.sprites.R[frame] : def.sprites.L[frame];
        fgCtx.fillStyle = dark ? 'rgba(0,0,0,0.32)' : 'rgba(120,70,40,0.20)';
        fgCtx.fillRect(Math.round(wk.x - 8), deckY - 1, 16, 2);
        fgCtx.drawImage(spr, Math.round(wk.x - spr.width / 2), Math.round(deckY - spr.height + 1));
        if (wk.emoteT > 0 && wk.emote) {
          fgCtx.save(); fgCtx.globalAlpha = Math.min(1, wk.emoteT * 1.4); fgCtx.font = '10px sans-serif'; fgCtx.textAlign = 'center';
          fgCtx.fillText(wk.emote, Math.round(wk.x), Math.round(deckY - spr.height - 5)); fgCtx.restore();
        }
        if (Math.random() < (propsRef.current.agentState === 'running' ? 0.12 : 0.03)) {
          wsSparkles.push({ x: wk.x + wk.dir * 8, y: deckY - 14, vy: -0.35, life: 0.85, c: def.glow });
        }
      }
      for (let i = wsSparkles.length - 1; i >= 0; i -= 1) {
        const sp = wsSparkles[i]!; sp.life -= dt; sp.y += sp.vy * dt * 60;
        if (sp.life <= 0) { wsSparkles.splice(i, 1); continue; }
        fgCtx.globalAlpha = Math.max(0, sp.life); fgCtx.fillStyle = sp.c; fgCtx.fillRect(Math.round(sp.x), Math.round(sp.y), 2, 2);
      }
      fgCtx.globalAlpha = 1;
    };

    const drawKoi = (dt: number) => {
      const dark = propsRef.current.theme === 'dark';
      const mul = speedMul();
      bgCtx.clearRect(0, 0, w, h); fgCtx.clearRect(0, 0, w, h);
      for (const pb of pebbles) {
        bgCtx.save(); bgCtx.translate(pb.x, pb.y); bgCtx.rotate(pb.rot);
        bgCtx.fillStyle = dark ? `rgba(${20 + Math.round(pb.tone * 20)},${52 + Math.round(pb.tone * 24)},${68 + Math.round(pb.tone * 24)},0.44)` : `rgba(${132 + Math.round(pb.tone * 42)},${186 + Math.round(pb.tone * 26)},${192 + Math.round(pb.tone * 22)},0.38)`;
        bgCtx.beginPath(); bgCtx.ellipse(0, 0, pb.rx, pb.ry, 0, 0, Math.PI * 2); bgCtx.fill(); bgCtx.restore();
      }
      bgCtx.strokeStyle = dark ? 'rgba(94,234,212,0.13)' : 'rgba(255,255,255,0.44)'; bgCtx.lineWidth = 1.8;
      for (let i = 0; i < 6; i += 1) {
        bgCtx.beginPath();
        bgCtx.ellipse((i / 5) * w + Math.sin(elapsed * 0.55 + i) * 30, h * 0.5 + Math.cos(elapsed * 0.45 + i * 1.4) * 20, 48, 20, i * 0.35, 0, Math.PI * 2);
        bgCtx.stroke();
      }
      rippleTick += dt;
      if (rippleTick > (propsRef.current.agentState === 'running' ? 0.55 : 1.25)) {
        rippleTick = 0; ripples.push({ x: 50 + Math.random() * Math.max(20, w - 100), y: 18 + Math.random() * Math.max(20, h - 36), r: 2, maxR: 36 });
      }
      for (let i = ripples.length - 1; i >= 0; i -= 1) {
        const rp = ripples[i]!; rp.r += 26 * dt;
        if (rp.r >= rp.maxR) { ripples.splice(i, 1); continue; }
        const a = 1 - rp.r / rp.maxR;
        bgCtx.strokeStyle = dark ? `rgba(153,246,228,${a * 0.48})` : `rgba(255,255,255,${a * 0.78})`; bgCtx.lineWidth = 1.3;
        bgCtx.beginPath(); bgCtx.arc(rp.x, rp.y, rp.r, 0, Math.PI * 2); bgCtx.stroke();
      }
      for (const f of fish) {
        let target = f.ang + f.turnBias;
        let tSpd = f.baseSpd * mul;
        if (pointerIn && Math.hypot(f.x - pointerX, f.y - pointerY) < 88) { target = Math.atan2(f.y - pointerY, f.x - pointerX); tSpd = f.baseSpd * 1.65; }
        else if (f.x < 42 || f.x > w - 42 || f.y < 22 || f.y > h - 22) target = Math.atan2(h * 0.5 - f.y, w * 0.5 - f.x);
        let diff = target - f.ang;
        while (diff > Math.PI) diff -= Math.PI * 2; while (diff < -Math.PI) diff += Math.PI * 2;
        const turn = Math.max(-0.1, Math.min(0.1, diff * 0.055));
        f.ang += turn * dt * 60; f.curve += (turn * 15 - f.curve) * 0.18; f.spd += (tSpd - f.spd) * 0.08;
        f.phase += dt * (4.6 + f.spd * 2.6);
        f.x += Math.cos(f.ang) * f.spd * dt * 60; f.y += Math.sin(f.ang) * f.spd * dt * 60;

        bgCtx.save(); bgCtx.translate(f.x + 3, f.y + 7); bgCtx.rotate(f.ang);
        bgCtx.fillStyle = dark ? 'rgba(0,14,24,0.40)' : 'rgba(20,88,102,0.18)';
        bgCtx.beginPath(); bgCtx.ellipse(0, 0, f.len * 0.62, 5.5, 0, 0, Math.PI * 2); bgCtx.fill(); bgCtx.restore();

        const segs = 9;
        for (let s = segs - 1; s >= 0; s -= 1) {
          const t = s / (segs - 1);
          const wag = Math.sin(f.phase - s * 0.55) * (s * 0.85) + f.curve * (s * 0.85);
          const sx = f.x - Math.cos(f.ang) * s * 3.1 + Math.cos(f.ang + Math.PI / 2) * wag;
          const sy = f.y - Math.sin(f.ang) * s * 3.1 + Math.sin(f.ang + Math.PI / 2) * wag;
          const rad = s === 0 ? 4.8 : s === 1 ? 5.8 : s === 2 ? 6.0 : Math.max(1.4, (1 - t * 0.78) * 5.8);
          if (s === 2) {
            const fw = Math.sin(f.phase * 0.7) * 0.24;
            bgCtx.fillStyle = f.color.fin;
            bgCtx.beginPath();
            bgCtx.ellipse(sx + Math.cos(f.ang + 1.45) * 7.2, sy + Math.sin(f.ang + 1.45) * 7.2, 5.6, 2.5, f.ang + 0.6 + fw, 0, Math.PI * 2);
            bgCtx.ellipse(sx + Math.cos(f.ang - 1.45) * 7.2, sy + Math.sin(f.ang - 1.45) * 7.2, 5.6, 2.5, f.ang - 0.6 - fw, 0, Math.PI * 2);
            bgCtx.fill();
          }
          bgCtx.fillStyle = s === 2 || s === 3 ? f.color.spot : s === 5 ? f.color.spot2 : f.color.body;
          bgCtx.beginPath(); bgCtx.arc(sx, sy, rad, 0, Math.PI * 2); bgCtx.fill();
          if (s === 0) {
            bgCtx.fillStyle = '#0f172a';
            bgCtx.beginPath();
            bgCtx.arc(sx + Math.cos(f.ang + 0.9) * 2.9, sy + Math.sin(f.ang + 0.9) * 2.9, 0.9, 0, Math.PI * 2);
            bgCtx.arc(sx + Math.cos(f.ang - 0.9) * 2.9, sy + Math.sin(f.ang - 0.9) * 2.9, 0.9, 0, Math.PI * 2);
            bgCtx.fill();
          }
        }
        const tailW = Math.sin(f.phase - 4.2) * 6 + f.curve * 6.5;
        const tx = f.x - Math.cos(f.ang) * (segs * 3.1) + Math.cos(f.ang + Math.PI / 2) * tailW;
        const ty = f.y - Math.sin(f.ang) * (segs * 3.1) + Math.sin(f.ang + Math.PI / 2) * tailW;
        bgCtx.fillStyle = f.color.fin;
        bgCtx.beginPath(); bgCtx.moveTo(tx, ty);
        bgCtx.lineTo(tx - Math.cos(f.ang + 0.5) * 8, ty - Math.sin(f.ang + 0.5) * 8);
        bgCtx.lineTo(tx - Math.cos(f.ang) * 3.5, ty - Math.sin(f.ang) * 3.5);
        bgCtx.lineTo(tx - Math.cos(f.ang - 0.5) * 8, ty - Math.sin(f.ang - 0.5) * 8);
        bgCtx.closePath(); bgCtx.fill();
      }
      for (const p of pads) {
        bgCtx.save(); bgCtx.translate(p.x + Math.sin(elapsed * 0.9 + p.notch) * 1.2, p.y + Math.cos(elapsed * 0.8 + p.notch) * 0.9);
        bgCtx.fillStyle = dark ? '#166558' : '#4fa883';
        bgCtx.beginPath(); bgCtx.moveTo(0, 0); bgCtx.arc(0, 0, p.r, p.notch, p.notch + Math.PI * 1.82); bgCtx.closePath(); bgCtx.fill();
        bgCtx.fillStyle = 'rgba(255,255,255,0.8)'; bgCtx.beginPath(); bgCtx.arc(-p.r * 0.3, -p.r * 0.25, 1.5, 0, Math.PI * 2); bgCtx.fill();
        if (p.flower) {
          bgCtx.fillStyle = dark ? '#fda4af' : '#fb7185';
          for (let k = 0; k < 6; k += 1) { const a = (k / 6) * Math.PI * 2 + elapsed * 0.06; bgCtx.beginPath(); bgCtx.ellipse(Math.cos(a) * 3.6, Math.sin(a) * 3.6, 4.2, 2.0, a, 0, Math.PI * 2); bgCtx.fill(); }
          bgCtx.fillStyle = '#fde047'; bgCtx.beginPath(); bgCtx.arc(0, 0, 2.0, 0, Math.PI * 2); bgCtx.fill();
        }
        bgCtx.restore();
      }
      bgCtx.fillStyle = dark ? 'rgba(253,164,175,0.78)' : 'rgba(255,214,226,0.92)';
      for (const pt of petals) {
        pt.x += pt.vx * dt * 60; pt.y += (pt.vy + Math.sin(elapsed + pt.rot) * 0.08) * dt * 60; pt.rot += dt * 0.8;
        if (pt.x > w + 6) pt.x = -6; if (pt.y < -6) pt.y = h + 4; if (pt.y > h + 6) pt.y = -4;
        bgCtx.save(); bgCtx.translate(pt.x, pt.y); bgCtx.rotate(pt.rot); bgCtx.beginPath(); bgCtx.ellipse(0, 0, 3.6, 1.9, 0, 0, Math.PI * 2); bgCtx.fill(); bgCtx.restore();
      }
    };

    const drawCamp = (dt: number) => {
      const mul = speedMul();
      bgCtx.clearRect(0, 0, w, h); fgCtx.clearRect(0, 0, w, h);
      const mw = bgCtx.createLinearGradient(w * 0.15, 0, w * 0.85, h * 0.75);
      mw.addColorStop(0, 'transparent'); mw.addColorStop(0.5, 'rgba(165,180,252,0.11)'); mw.addColorStop(1, 'transparent');
      bgCtx.fillStyle = mw; bgCtx.fillRect(0, 0, w, h * 0.85);
      for (const st of stars) {
        const tw = 0.35 + 0.65 * Math.abs(Math.sin(elapsed * (st.hero ? 2.1 : 1.3) + st.ph));
        fgCtx.fillStyle = `rgba(241,245,255,${tw})`; fgCtx.fillRect(Math.round(st.x), Math.round(st.y), st.sz, st.sz);
        if (st.hero && tw > 0.72) { fgCtx.fillStyle = 'rgba(224,242,254,0.75)'; fgCtx.fillRect(Math.round(st.x) - 2, Math.round(st.y), 6, 1); fgCtx.fillRect(Math.round(st.x), Math.round(st.y) - 2, 1, 6); }
      }
      bgCtx.fillStyle = 'rgba(254,249,195,0.92)'; bgCtx.beginPath(); bgCtx.arc(w * 0.14, 24, 10, 0, Math.PI * 2); bgCtx.fill();
      bgCtx.fillStyle = 'rgba(20,32,64,0.94)'; bgCtx.beginPath(); bgCtx.arc(w * 0.14 + 4, 21, 9.5, 0, Math.PI * 2); bgCtx.fill();

      shootCd -= dt;
      if (shootCd <= 0) { shooting.push({ x: w * (0.18 + Math.random() * 0.5), y: 8 + Math.random() * 18, vx: 4.5, vy: 1.4, life: 0.8 }); shootCd = 3.8 + Math.random() * 3.5; }
      for (let i = shooting.length - 1; i >= 0; i -= 1) {
        const ss = shooting[i]!; ss.x += ss.vx * dt * 60; ss.y += ss.vy * dt * 60; ss.life -= dt;
        if (ss.life <= 0) { shooting.splice(i, 1); continue; }
        const g = bgCtx.createLinearGradient(ss.x, ss.y, ss.x - 36, ss.y - 10); g.addColorStop(0, '#fff'); g.addColorStop(1, 'transparent');
        bgCtx.strokeStyle = g; bgCtx.lineWidth = 1.8; bgCtx.beginPath(); bgCtx.moveTo(ss.x, ss.y); bgCtx.lineTo(ss.x - 36, ss.y - 10); bgCtx.stroke();
      }
      const gy = h - 18;
      bgCtx.fillStyle = 'rgba(24,38,66,0.72)'; bgCtx.beginPath();
      bgCtx.moveTo(0, gy); bgCtx.lineTo(w * 0.15, gy - 28); bgCtx.lineTo(w * 0.34, gy - 10); bgCtx.lineTo(w * 0.56, gy - 34); bgCtx.lineTo(w * 0.78, gy - 16); bgCtx.lineTo(w, gy - 30); bgCtx.lineTo(w, gy); bgCtx.closePath(); bgCtx.fill();
      fgCtx.fillStyle = '#142030'; fgCtx.fillRect(0, gy, w, 20);
      for (let x = 22; x < w; x += 88) {
        const th = 22 + (x % 3) * 5;
        fgCtx.fillStyle = '#102430'; fgCtx.fillRect(x - 1, gy - th, 3, th); fgCtx.fillRect(x - 4, gy - th + 4, 9, 4); fgCtx.fillRect(x - 8, gy - th + 9, 17, 5); fgCtx.fillRect(x - 11, gy - th + 14, 23, 5);
      }
      const cx = w * 0.52, tx = Math.round(cx - 98);
      bgCtx.fillStyle = '#36486e'; bgCtx.beginPath(); bgCtx.moveTo(tx, gy); bgCtx.lineTo(tx + 24, gy - 26); bgCtx.lineTo(tx + 48, gy); bgCtx.closePath(); bgCtx.fill();
      bgCtx.fillStyle = '#f59e0b'; bgCtx.beginPath(); bgCtx.moveTo(tx + 18, gy); bgCtx.lineTo(tx + 24, gy - 12); bgCtx.lineTo(tx + 30, gy); bgCtx.closePath(); bgCtx.fill();
      bgCtx.strokeStyle = 'rgba(226,232,240,0.28)'; bgCtx.lineWidth = 1;
      bgCtx.beginPath(); bgCtx.moveTo(tx + 24, gy - 26); bgCtx.quadraticCurveTo(tx + 80, gy - 36, cx + 82, gy - 28); bgCtx.stroke();
      for (let i = 1; i <= 5; i += 1) {
        const k = i / 6, lx = tx + 24 + (cx + 82 - (tx + 24)) * k, ly = gy - 26 - Math.sin(k * Math.PI) * 7;
        fgCtx.fillStyle = i % 2 === 0 ? '#fde68a' : '#fed7aa'; fgCtx.fillRect(Math.round(lx), Math.round(ly), 2, 2);
      }
      const glowR = (72 + (propsRef.current.agentState === 'running' ? 22 : 0)) * (0.88 + Math.sin(elapsed * 10) * 0.12);
      const gr = bgCtx.createRadialGradient(cx, gy - 5, 4, cx, gy - 5, glowR);
      gr.addColorStop(0, 'rgba(251,146,60,0.65)'); gr.addColorStop(0.5, 'rgba(245,158,11,0.24)'); gr.addColorStop(1, 'transparent');
      bgCtx.fillStyle = gr; bgCtx.beginPath(); bgCtx.arc(cx, gy - 5, glowR, 0, Math.PI * 2); bgCtx.fill();
      fgCtx.fillStyle = '#475569'; fgCtx.fillRect(Math.round(cx - 13), gy - 1, 26, 3);
      fgCtx.fillStyle = '#5c3a21'; fgCtx.fillRect(Math.round(cx - 9), gy - 3, 18, 4);
      const fH = Math.round(10 + Math.sin(elapsed * 12) * 3 + (propsRef.current.agentState === 'running' ? 4 : 0));
      fgCtx.fillStyle = '#ea580c'; fgCtx.fillRect(Math.round(cx - 6), gy - fH, 12, fH - 2);
      fgCtx.fillStyle = '#fde047'; fgCtx.fillRect(Math.round(cx - 3), gy - fH + 4, 6, Math.max(2, fH - 6));

      fgCtx.drawImage(sprites.camperMarsh, Math.round(cx - 36), gy - sprites.camperMarsh.height + 1);
      fgCtx.drawImage(sprites.camperGuitar, Math.round(cx + 18), gy - sprites.camperGuitar.height + 1);
      const fb = Math.sin(elapsed * 2.2) > 0.35 ? 1 : 0;
      const fxX = Math.round(cx + 48), fxY = gy - sprites.foxSleep.height + 2 + fb;
      fgCtx.drawImage(propsRef.current.agentState === 'awaiting' ? sprites.foxAwake : sprites.foxSleep, fxX, fxY);
      zzzT += dt;
      if (zzzT > 1.9 && propsRef.current.agentState !== 'awaiting') { zzzT = 0; zzz.push({ x: fxX + 8, y: fxY - 2, life: 1.5 }); }
      if (Math.random() < 0.014 * mul) notes.push({ x: cx + 28, y: gy - 20, life: 1.3 });
      for (let i = zzz.length - 1; i >= 0; i -= 1) { const z = zzz[i]!; z.life -= dt; z.y -= 8 * dt; z.x += 2.5 * dt; if (z.life <= 0) { zzz.splice(i, 1); continue; } fgCtx.save(); fgCtx.globalAlpha = Math.min(1, z.life); fgCtx.fillStyle = '#cbd5e1'; fgCtx.font = 'bold 9px monospace'; fgCtx.fillText('z', z.x, z.y); fgCtx.restore(); }
      for (let i = notes.length - 1; i >= 0; i -= 1) { const n = notes[i]!; n.life -= dt; n.y -= 11 * dt; if (n.life <= 0) { notes.splice(i, 1); continue; } fgCtx.save(); fgCtx.globalAlpha = Math.min(1, n.life); fgCtx.fillStyle = '#fde68a'; fgCtx.font = '10px sans-serif'; fgCtx.fillText('♪', n.x, n.y); fgCtx.restore(); }
      if (Math.random() < 0.25 * mul) embers.push({ x: cx + (Math.random() - 0.5) * 10, y: gy - 10, vy: -0.45 - Math.random() * 0.4, vx: (Math.random() - 0.5) * 0.28, life: 1.0 });
      for (let i = embers.length - 1; i >= 0; i -= 1) { const em = embers[i]!; em.life -= dt * 0.7; em.x += em.vx * dt * 60; em.y += em.vy * dt * 60; if (em.life <= 0) { embers.splice(i, 1); continue; } fgCtx.globalAlpha = Math.max(0, em.life); fgCtx.fillStyle = em.life > 0.5 ? '#fef08a' : '#fb923c'; fgCtx.fillRect(Math.round(em.x), Math.round(em.y), 2, 2); }
      fgCtx.globalAlpha = 1;
      for (const ff of fireflies) {
        ff.x += Math.cos(elapsed * ff.rx + ff.ph) * 0.30 * mul * dt * 60;
        ff.y += Math.sin(elapsed * ff.ry + ff.ph) * 0.20 * mul * dt * 60;
        const glow = 0.25 + 0.75 * Math.abs(Math.sin(elapsed * 2.2 + ff.ph));
        bgCtx.fillStyle = `rgba(253,224,71,${glow * 0.38})`; bgCtx.beginPath(); bgCtx.arc(ff.x, ff.y, 7, 0, Math.PI * 2); bgCtx.fill();
        fgCtx.fillStyle = `rgba(254,249,195,${glow})`; fgCtx.fillRect(Math.round(ff.x), Math.round(ff.y), 2, 2);
      }
    };

    const drawCircuit = (dt: number) => {
      const dark = propsRef.current.theme === 'dark';
      const mul = speedMul();
      bgCtx.clearRect(0, 0, w, h); fgCtx.clearRect(0, 0, w, h);
      bgCtx.strokeStyle = dark ? 'rgba(56,189,248,0.08)' : 'rgba(37,99,235,0.08)'; bgCtx.lineWidth = 1;
      for (let x = 20; x < w; x += 28) { bgCtx.beginPath(); bgCtx.moveTo(x, 0); bgCtx.lineTo(x, h); bgCtx.stroke(); }
      for (let y = 16; y < h; y += 28) { bgCtx.beginPath(); bgCtx.moveTo(0, y); bgCtx.lineTo(w, y); bgCtx.stroke(); }
      for (const tr of traces) {
        bgCtx.strokeStyle = dark ? 'rgba(56,189,248,0.34)' : 'rgba(37,99,235,0.28)'; bgCtx.lineWidth = 2;
        bgCtx.beginPath(); tr.forEach(([x, y], i) => (i === 0 ? bgCtx.moveTo(x, y) : bgCtx.lineTo(x, y))); bgCtx.stroke();
        for (const [x, y] of tr) {
          bgCtx.fillStyle = dark ? '#0ea5e9' : '#3b82f6'; bgCtx.beginPath(); bgCtx.arc(x, y, 2.5, 0, Math.PI * 2); bgCtx.fill();
          bgCtx.fillStyle = dark ? '#081224' : '#ffffff'; bgCtx.beginPath(); bgCtx.arc(x, y, 1.1, 0, Math.PI * 2); bgCtx.fill();
        }
      }
      for (const ch of chips) {
        const x0 = ch.x - ch.w / 2, y0 = ch.y - ch.h / 2;
        bgCtx.fillStyle = dark ? '#94a3b8' : '#64748b';
        for (let px = x0 + 5; px < x0 + ch.w - 3; px += 7) { bgCtx.fillRect(px, y0 - 3, 3, 3); bgCtx.fillRect(px, y0 + ch.h, 3, 3); }
        bgCtx.fillStyle = dark ? '#0f172a' : '#dbeafe';
        bgCtx.strokeStyle = propsRef.current.agentState === 'awaiting' ? '#f59e0b' : (dark ? '#0ea5e9' : '#2563eb');
        bgCtx.lineWidth = 1.5; bgCtx.fillRect(x0, y0, ch.w, ch.h); bgCtx.strokeRect(x0, y0, ch.w, ch.h);
        const ledOn = Math.sin(elapsed * (propsRef.current.agentState === 'running' ? 12 : 3) + ch.x) > 0;
        bgCtx.fillStyle = propsRef.current.agentState === 'awaiting' ? '#f59e0b' : (ledOn ? '#34d399' : '#64748b');
        bgCtx.beginPath(); bgCtx.arc(x0 + 5, y0 + 5, 1.7, 0, Math.PI * 2); bgCtx.fill();
        bgCtx.fillStyle = dark ? '#e0f2fe' : '#1e3a8a'; bgCtx.font = 'bold 7.5px Consolas, monospace'; bgCtx.textAlign = 'center'; bgCtx.textBaseline = 'middle';
        bgCtx.fillText(ch.label, ch.x + 2, ch.y + 1);
      }
      for (const pk of packets) {
        pk.t += pk.dir * pk.spd * mul * dt;
        if (pk.t > 1) pk.t -= 1; if (pk.t < 0) pk.t += 1;
        for (let k = 3; k >= 0; k -= 1) {
          const kt = (pk.t - pk.dir * k * 0.015 + 1) % 1;
          const [tx, ty] = samplePoly(traces[pk.traceIdx]!, kt);
          if (k === 0) {
            const gr = bgCtx.createRadialGradient(tx, ty, 1, tx, ty, 10); gr.addColorStop(0, pk.color); gr.addColorStop(1, 'transparent');
            bgCtx.fillStyle = gr; bgCtx.beginPath(); bgCtx.arc(tx, ty, 10, 0, Math.PI * 2); bgCtx.fill();
            fgCtx.fillStyle = '#fff'; fgCtx.fillRect(Math.round(tx - 2), Math.round(ty - 2), 4, 4);
          } else {
            bgCtx.globalAlpha = (4 - k) * 0.18; bgCtx.fillStyle = pk.color; bgCtx.beginPath(); bgCtx.arc(tx, ty, 2 - k * 0.35, 0, Math.PI * 2); bgCtx.fill(); bgCtx.globalAlpha = 1;
          }
        }
      }
      for (const rv of rovers) {
        if (rv.welding > 0) rv.welding -= dt;
        else { rv.x += rv.dir * rv.spd * mul * dt * 60; if (rv.x > w - 36) rv.dir = -1; if (rv.x < 36) rv.dir = 1; }
        rv.phase += dt * 7 * mul;
        const spr = sprites.rovers[rv.idx]![Math.floor(rv.phase) % 2]!;
        fgCtx.drawImage(spr, Math.round(rv.x - spr.width / 2), Math.round(rv.y - spr.height / 2));
        rv.weldT -= dt * mul;
        if (rv.weldT <= 0) {
          rv.weldT = 2.0 + Math.random() * 1.4; rv.welding = 0.4;
          for (let k = 0; k < 7; k += 1) sparks.push({ x: rv.x, y: rv.y - 3, vx: (Math.random() - 0.5) * 2.0, vy: -0.8 - Math.random() * 1.1, life: 0.5 });
        }
      }
      for (let i = sparks.length - 1; i >= 0; i -= 1) {
        const sp = sparks[i]!; sp.life -= dt; sp.x += sp.vx * dt * 60; sp.y += sp.vy * dt * 60; sp.vy += 0.08 * dt * 60;
        if (sp.life <= 0) { sparks.splice(i, 1); continue; }
        fgCtx.globalAlpha = Math.max(0, sp.life * 2); fgCtx.fillStyle = sp.life > 0.25 ? '#fef08a' : '#fb923c'; fgCtx.fillRect(Math.round(sp.x), Math.round(sp.y), 2, 2);
      }
      fgCtx.globalAlpha = 1;
    };

    const drawHockey = (dt: number) => {
      const dark = propsRef.current.theme === 'dark';
      const mul = speedMul();
      fgCtx.clearRect(0, 0, w, h);
      if (Math.random() < 0.25) {
        trailCtx.save(); trailCtx.globalCompositeOperation = 'destination-out'; trailCtx.fillStyle = 'rgba(0,0,0,0.015)'; trailCtx.fillRect(0, 0, w, h); trailCtx.restore();
      }
      puck.cd = Math.max(0, puck.cd - dt);
      const minY = 26, maxY = h - 10;
      if (puck.owner < 0) {
        puck.x += puck.vx * mul * dt * 60; puck.y += puck.vy * mul * dt * 60;
        puck.vx *= Math.pow(0.985, dt * 60); puck.vy *= Math.pow(0.985, dt * 60);
        if (Math.hypot(puck.vx, puck.vy) < 0.08) { puck.vx += (Math.random() - 0.5) * 0.22; puck.vy += (Math.random() - 0.5) * 0.14; }
        if (puck.y < minY + 4) { puck.y = minY + 4; puck.vy = Math.abs(puck.vy) * 0.85; }
        if (puck.y > maxY - 2) { puck.y = maxY - 2; puck.vy = -Math.abs(puck.vy) * 0.85; }
        if (puck.x < goalL.x - 10) { puck.x = w * 0.5; puck.y = goalL.y; puck.vx = 0.8; puck.vy = (Math.random() - 0.5) * 0.5; }
        if (puck.x > goalR.x + 10) { puck.x = w * 0.5; puck.y = goalR.y; puck.vx = -0.8; puck.vy = (Math.random() - 0.5) * 0.5; }
      }
      skaters.forEach((s, idx) => {
        const px = s.x, py = s.y;
        if (s.role === 'goalie') {
          const ty = Math.max(goalL.y - 12, Math.min(goalL.y + 12, puck.y));
          s.vy += (ty - s.y) * 0.08; s.vy *= 0.80; s.y += s.vy * dt * 60; s.x = s.homeX;
          if (puck.owner < 0 && Math.hypot(puck.x - s.x, puck.y - s.y) < 14) {
            puck.vx = s.facing * (1.2 + Math.random() * 0.8); puck.vy = (Math.random() - 0.5) * 1.0; puck.cd = 0.25;
            for (let k = 0; k < 4; k += 1) snowSprays.push({ x: puck.x, y: puck.y, vx: s.facing * Math.random(), vy: -Math.random(), life: 0.5, sz: 2 });
          }
          return;
        }
        let tx = s.homeX + Math.sin(elapsed * 0.7 + s.phase) * 24;
        let ty = s.homeY + Math.cos(elapsed * 0.9 + s.phase) * 10;
        if (puck.owner === idx) {
          tx = s.team === 'red' ? goalR.x - 36 : goalL.x + 36; ty = goalL.y;
          if (Math.random() < 0.03 || Math.abs(s.x - tx) < 26) {
            const tg = s.team === 'red' ? goalR : goalL;
            const dx = tg.x - s.x, dy = tg.y - s.y + (Math.random() - 0.5) * 18, m = Math.hypot(dx, dy) || 1;
            puck.owner = -1; puck.vx = (dx / m) * 2.1; puck.vy = (dy / m) * 1.7; puck.cd = 0.35;
          }
        } else if (Math.hypot(s.x - puck.x, s.y - puck.y) < 95) { tx = puck.x; ty = puck.y; }
        const dx = tx - s.x, dy = ty - s.y, d = Math.hypot(dx, dy) || 1;
        s.vx += (dx / d) * 0.064 * s.spd * mul * dt * 60; s.vy += (dy / d) * 0.052 * s.spd * mul * dt * 60;
        s.vx *= Math.pow(0.95, dt * 60); s.vy *= Math.pow(0.95, dt * 60);
        s.x = Math.max(goalL.x + 12, Math.min(goalR.x - 12, s.x + s.vx * dt * 60));
        s.y = Math.max(minY, Math.min(maxY, s.y + s.vy * dt * 60));
        if (Math.abs(s.vx) > 0.08) s.facing = s.vx >= 0 ? 1 : -1;
        const spd = Math.hypot(s.vx, s.vy); s.phase += dt * (2.5 + spd * 4.2);
        if (spd > 0.35) {
          trailCtx.strokeStyle = dark ? 'rgba(215,240,255,0.28)' : 'rgba(255,255,255,0.42)'; trailCtx.lineWidth = 1.1;
          trailCtx.beginPath(); trailCtx.moveTo(px, py); trailCtx.lineTo(s.x, s.y); trailCtx.stroke();
        }
        if (puck.owner < 0 && puck.cd <= 0 && Math.hypot(s.x - puck.x, s.y - puck.y) < 15) puck.owner = idx;
        if (puck.owner === idx) { puck.x = s.x + s.facing * 10; puck.y = s.y + 1; }
      });

      for (const f of flakes) {
        f.x += f.vx * dt * 60; f.y += f.vy * dt * 60;
        if (f.y > h + 2) { f.y = -2; f.x = Math.random() * w; } if (f.x < -2) f.x = w + 2; if (f.x > w + 2) f.x = -2;
        fgCtx.fillStyle = `rgba(255,255,255,${f.a * (0.65 + 0.35 * Math.sin(elapsed * 2 + f.tw))})`;
        fgCtx.fillRect(Math.round(f.x), Math.round(f.y), f.r, f.r);
      }
      const list: Array<{ y: number; draw: () => void }> = [
        { y: goalL.y, draw: () => fgCtx.drawImage(sprites.goalLeft, Math.round(goalL.x - 20), Math.round(goalL.y - 38)) },
        { y: goalR.y, draw: () => fgCtx.drawImage(sprites.goalRight, Math.round(goalR.x - 12), Math.round(goalR.y - 38)) },
        { y: puck.y, draw: () => { fgCtx.fillStyle = '#111827'; fgCtx.fillRect(Math.round(puck.x - 2), Math.round(puck.y - 2), 5, 3); } },
      ];
      for (const s of skaters) {
        list.push({
          y: s.y,
          draw: () => {
            const img = s.role === 'goalie'
              ? (s.team === 'red' ? (s.facing < 0 ? sprites.goalieRedL : sprites.goalieRed) : (s.facing < 0 ? sprites.goalieTealL : sprites.goalieTeal))
              : (s.team === 'red' ? (s.facing < 0 ? sprites.hockeyRedL : sprites.hockeyRed) : (s.facing < 0 ? sprites.hockeyTealL : sprites.hockeyTeal))[Math.floor(s.phase) % 2]!;
            fgCtx.fillStyle = dark ? 'rgba(6,18,34,0.40)' : 'rgba(56,108,160,0.26)';
            fgCtx.fillRect(Math.round(s.x - 8), Math.round(s.y - 1), 16, 3);
            fgCtx.drawImage(img, Math.round(s.x - img.width / 2), Math.round(s.y - img.height + 3));
          },
        });
      }
      list.sort((a, b) => a.y - b.y);
      for (const item of list) item.draw();
      for (let i = snowSprays.length - 1; i >= 0; i -= 1) {
        const sp = snowSprays[i]!; sp.life -= dt; sp.x += sp.vx * dt * 60; sp.y += sp.vy * dt * 60; sp.vy += 0.04 * dt * 60;
        if (sp.life <= 0) { snowSprays.splice(i, 1); continue; }
        fgCtx.fillStyle = `rgba(255,255,255,${Math.max(0, sp.life * 2)})`; fgCtx.fillRect(Math.round(sp.x), Math.round(sp.y), sp.sz, sp.sz);
      }
    };

    const applyVars = () => {
      overlay.style.setProperty('--freeze', freezeAmount.toFixed(3));
      overlay.style.setProperty('--melt-x', `${Math.round(pointerX)}px`);
      overlay.style.setProperty('--melt-y', `${Math.round(pointerY)}px`);
      overlay.style.setProperty('--melt-r', `${Math.round(meltRadius)}px`);
      host.classList.toggle('hm-scene-awaiting', propsRef.current.agentState === 'awaiting' && !shouldBeThawed() && freezeAmount > 0.25);
    };

    const tick = (ts: number) => {
      rafId = null;
      if (document.hidden) return;
      const dt = Math.min(0.05, Math.max(0.001, (ts - lastTs) / 1000));
      lastTs = ts; elapsed += dt; ptrVX *= 0.85;

      const wantThaw = shouldBeThawed();
      if (wantThaw) {
        frozen = false; refreezeAt = null;
        const targetR = Math.hypot(w, h) + 56;
        meltRadius += (targetR - meltRadius) * Math.min(1, dt * 8.2);
        freezeAmount = Math.max(0, freezeAmount - dt * 3.1);
      } else {
        if (refreezeAt !== null && ts >= refreezeAt) { frozen = true; refreezeAt = null; }
        if (frozen) {
          meltRadius += (0 - meltRadius) * Math.min(1, dt * 5.0);
          freezeAmount = Math.min(1, freezeAmount + dt * 1.5);
        }
      }

      if (freezeAmount > 0.015) {
        const cur = propsRef.current.scene;
        if (cur === 'workshop') drawWorkshop(dt);
        else if (cur === 'koi') drawKoi(dt);
        else if (cur === 'camp') drawCamp(dt);
        else if (cur === 'circuit') drawCircuit(dt);
        else if (cur === 'hockey') drawHockey(dt);
      }
      applyVars();

      const busy = wantThaw ? freezeAmount > 0.005 : (refreezeAt !== null || freezeAmount < 0.995);
      if (freezeAmount > 0.015 || busy) rafId = requestAnimationFrame(tick);
    };

    const ensureLoop = () => {
      if (rafId !== null || document.hidden) return;
      lastTs = performance.now();
      rafId = requestAnimationFrame(tick);
    };
    wakeRef.current = () => {
      if (shouldBeThawed()) refreezeAt = null;
      else scheduleRefreeze();
      if (propsRef.current.scene === 'hockey') drawIceStatic();
      ensureLoop();
    };

    // Celebratory send burst (self-cleaning)
    let bursts: Array<{ x: number; y: number; vx: number; vy: number; life: number; max: number; c: string; sz: number }> = [];
    let burstRaf: number | null = null;
    const tickBurst = () => {
      burstRaf = null;
      const bc = burstRef.current;
      if (!bc) return;
      const bCtx = bc.getContext('2d');
      if (!bCtx) return;
      bCtx.clearRect(0, 0, bc.width / dpr, bc.height / dpr);
      for (let i = bursts.length - 1; i >= 0; i -= 1) {
        const p = bursts[i]!; p.life -= 0.016;
        if (p.life <= 0) { bursts.splice(i, 1); continue; }
        p.x += p.vx; p.y += p.vy; p.vy += 0.14;
        bCtx.globalAlpha = Math.max(0, p.life / p.max);
        bCtx.fillStyle = p.c; bCtx.fillRect(Math.round(p.x), Math.round(p.y), p.sz, p.sz);
      }
      bCtx.globalAlpha = 1;
      if (bursts.length > 0) burstRaf = requestAnimationFrame(tickBurst);
    };
    burstFnRef.current = () => {
      const bc = burstRef.current;
      if (!bc || propsRef.current.reducedMotion || propsRef.current.scene === 'off') return;
      const r = host.getBoundingClientRect();
      bc.width = Math.round(window.innerWidth * dpr); bc.height = Math.round(window.innerHeight * dpr);
      const bCtx = bc.getContext('2d');
      if (!bCtx) return;
      bCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
      const pal = BURST_PALETTES[propsRef.current.scene];
      const ox = r.right - 36, oy = r.bottom - 26;
      for (let i = 0; i < 18; i += 1) {
        const a = -Math.PI * (0.2 + Math.random() * 0.72);
        const spd = 2.2 + Math.random() * 3.8;
        bursts.push({ x: ox, y: oy, vx: Math.cos(a) * spd, vy: Math.sin(a) * spd, life: 0.75 + Math.random() * 0.35, max: 1.1, c: pal[i % pal.length]!, sz: 3 + (i % 2) });
      }
      if (burstRaf === null) burstRaf = requestAnimationFrame(tickBurst);
    };

    const updatePtr = (ev: PointerEvent) => {
      const r = host.getBoundingClientRect();
      const nx = ev.clientX - r.left, ny = ev.clientY - r.top;
      ptrVX = Math.max(-24, Math.min(24, nx - prevPtrX));
      prevPtrX = nx; pointerX = nx; pointerY = ny;
    };
    const onEnter = (ev: PointerEvent) => { updatePtr(ev); pointerIn = true; hovered = true; ensureLoop(); };
    const onMove = (ev: PointerEvent) => {
      updatePtr(ev); pointerIn = true;
      if (propsRef.current.scene === 'koi' && Math.random() < 0.25) ripples.push({ x: pointerX, y: pointerY, r: 3, maxR: 38 });
      if (!hovered) { hovered = true; ensureLoop(); }
    };
    const onLeave = () => { pointerIn = false; hovered = false; scheduleRefreeze(); ensureLoop(); };
    const onFocusIn = () => { focused = true; ensureLoop(); };
    const onFocusOut = () => {
      queueMicrotask(() => {
        const root = host.getRootNode();
        const activeEl = root instanceof ShadowRoot ? root.activeElement : document.activeElement;
        focused = activeEl ? host.contains(activeEl) : false;
        if (!focused) { scheduleRefreeze(); ensureLoop(); }
      });
    };
    const onCompStart = () => { composing = true; ensureLoop(); };
    const onCompEnd = () => { composing = false; scheduleRefreeze(); ensureLoop(); };
    const onVis = () => { if (!document.hidden) ensureLoop(); };

    host.addEventListener('pointerenter', onEnter);
    host.addEventListener('pointermove', onMove);
    host.addEventListener('pointerleave', onLeave);
    host.addEventListener('focusin', onFocusIn);
    host.addEventListener('focusout', onFocusOut);
    host.addEventListener('compositionstart', onCompStart);
    host.addEventListener('compositionend', onCompEnd);
    document.addEventListener('visibilitychange', onVis);

    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(() => { resize(); applyVars(); }) : null;
    ro?.observe(host);

    resize();
    applyVars();
    ensureLoop();

    return () => {
      wakeRef.current = null;
      burstFnRef.current = null;
      if (rafId !== null) cancelAnimationFrame(rafId);
      if (burstRaf !== null) cancelAnimationFrame(burstRaf);
      ro?.disconnect();
      host.removeEventListener('pointerenter', onEnter);
      host.removeEventListener('pointermove', onMove);
      host.removeEventListener('pointerleave', onLeave);
      host.removeEventListener('focusin', onFocusIn);
      host.removeEventListener('focusout', onFocusOut);
      host.removeEventListener('compositionstart', onCompStart);
      host.removeEventListener('compositionend', onCompEnd);
      document.removeEventListener('visibilitychange', onVis);
      host.classList.remove('hm-scene-awaiting');
    };
  }, [scene, reducedMotion]);

  if (scene === 'off' || reducedMotion) return null;

  return (
    <>
      <div
        ref={overlayRef}
        className="hm-scene-overlay"
        data-scene={scene}
        aria-hidden="true"
      >
        <div className="hm-scene-glass" />
        <canvas ref={bgRef} className="hm-scene-canvas" />
        <canvas ref={trailRef} className="hm-scene-canvas" />
        <canvas ref={fgRef} className="hm-scene-canvas is-pixel" />
      </div>
      <canvas ref={burstRef} className="hm-scene-burst" aria-hidden="true" />
    </>
  );
}

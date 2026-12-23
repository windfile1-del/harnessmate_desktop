import type { HarnessInfo, Session } from '@harnessmate/protocol';
import { useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { AtelierSelect } from './AtelierSelect';
import { Icon } from './blue-ui';
import { EngineLogo } from './brand-icons';
import type { DeskApp } from './desk-types';
import {
  engineStatus,
  formatCliModelFallbackLabel,
  getCliEngineProfile,
  getCliEngineVisual,
  ready,
} from './engine-profiles';
import { SailMark, sceneFor } from './WorkSignal';

type TopologyMode = 'hub' | 'peer' | 'master';
type NodeStatus = 'running' | 'approval' | 'ready' | 'offline';
type PanelKind = null | { kind: 'hub' } | { kind: 'engine'; id: string };

interface Body {
  x: number;
  y: number;
  vx: number;
  vy: number;
  hx: number;
  hy: number;
  ring: 'inner' | 'outer';
  r: number;
  bend: number;
  phase: number;
}

interface Conduit {
  p0x: number;
  p0y: number;
  c1x: number;
  c1y: number;
  c2x: number;
  c2y: number;
  p3x: number;
  p3y: number;
}

interface StreamParticle {
  cid: string;
  u: number;
  dir: 1 | -1;
  speed: number;
  size: number;
  spread: number;
  phase: number;
  rgb: string;
  alpha: number;
  isBurst: boolean;
}

interface Spark {
  x: number;
  y: number;
  vx: number;
  vy: number;
  life: number;
  maxLife: number;
  size: number;
  rgb: string;
}

interface HandoffArc {
  p0x: number;
  p0y: number;
  cpx: number;
  cpy: number;
  p1x: number;
  p1y: number;
  t: number;
  rgb: string;
}

interface Ripple {
  x: number;
  y: number;
  r: number;
  maxR: number;
  a: number;
  rgb: string;
}

const TONE_COLOR: Readonly<Record<string, { hex: string; rgb: string }>> = {
  codex: { hex: '#0ea5e9', rgb: '14,165,233' },
  claude: { hex: '#d97757', rgb: '217,119,87' },
  agy: { hex: '#106c59', rgb: '16,108,89' },
  gemini: { hex: '#4285f4', rgb: '66,133,244' },
  deepseekharness: { hex: '#2563eb', rgb: '37,99,235' },
  opencode: { hex: '#475569', rgb: '71,85,105' },
  copilot: { hex: '#64748b', rgb: '100,116,139' },
  qwen: { hex: '#7c3aed', rgb: '124,58,237' },
  kimicode: { hex: '#1783ff', rgb: '23,131,255' },
  zcode: { hex: '#334155', rgb: '51,65,85' },
  codebuddy: { hex: '#0088ff', rgb: '0,136,255' },
  goose: { hex: '#475569', rgb: '71,85,105' },
  kiro: { hex: '#7c3aed', rgb: '124,58,237' },
};

const PEER_TURNS = [
  { from: 'a' as const, text: '同步上下文账本，请求交叉评审改动' },
  { from: 'b' as const, text: '已核对边界与依赖，返回审查建议' },
  { from: 'a' as const, text: '已合入补丁并复跑验证，状态一致 ✓' },
  { from: 'b' as const, text: '确认通过，写入任务检查点归档' },
] as const;

const SUB_ROLE_TAGS = ['实现', '审计', '验证', '文档'] as const;
const SUB_TASKS = ['核心代码修改', '安全与 Diff 复核', '单测与回归检查', '变更说明汇总'] as const;

function colorForHarness(h: Pick<HarnessInfo, 'kind' | 'id'>): { hex: string; rgb: string } {
  const tone = getCliEngineVisual(h.kind, h.id).toneClass;
  return TONE_COLOR[tone] ?? { hex: '#106c59', rgb: '16,108,89' };
}

function defaultModelName(h: HarnessInfo): string {
  const matched = h.models.find((m) => m.id === h.defaultModelId || m.isDefault)?.displayName;
  if (matched) return matched;
  return h.defaultModelId ? formatCliModelFallbackLabel(h.defaultModelId) : '引擎默认';
}

function cubicPt(c: Conduit, t: number): { x: number; y: number } {
  const u = 1 - t;
  const uu = u * u;
  const tt = t * t;
  const uuu = uu * u;
  const ttt = tt * t;
  return {
    x: uuu * c.p0x + 3 * uu * t * c.c1x + 3 * u * tt * c.c2x + ttt * c.p3x,
    y: uuu * c.p0y + 3 * uu * t * c.c1y + 3 * u * tt * c.c2y + ttt * c.p3y,
  };
}

function cubicTangent(c: Conduit, t: number): { tx: number; ty: number } {
  const u = 1 - t;
  const tx = 3 * u * u * (c.c1x - c.p0x) + 6 * u * t * (c.c2x - c.c1x) + 3 * t * t * (c.p3x - c.c2x);
  const ty = 3 * u * u * (c.c1y - c.p0y) + 6 * u * t * (c.c2y - c.c1y) + 3 * t * t * (c.p3y - c.c2y);
  const len = Math.hypot(tx, ty) || 1;
  return { tx: tx / len, ty: ty / len };
}

function makeArcBetween(
  ax: number,
  ay: number,
  bx: number,
  by: number,
  cx: number,
  cy: number,
  bowScale: number,
  tSec: number,
  phase: number,
): Conduit {
  const dx = bx - ax;
  const dy = by - ay;
  const dist = Math.hypot(dx, dy) || 1;
  const mx = (ax + bx) * 0.5;
  const my = (ay + by) * 0.5;
  let nx = -dy / dist;
  let ny = dx / dist;
  const d1 = (mx + nx * 40 - cx) ** 2 + (my + ny * 40 - cy) ** 2;
  const d2 = (mx - nx * 40 - cx) ** 2 + (my - ny * 40 - cy) ** 2;
  if (d1 < d2) {
    nx = -nx;
    ny = -ny;
  }
  const sway = Math.sin(tSec * 0.85 + phase) * 8;
  const bow = Math.min(156, Math.max(48, dist * bowScale)) + sway;
  return {
    p0x: ax,
    p0y: ay,
    c1x: ax + dx * 0.28 + nx * bow,
    c1y: ay + dy * 0.28 + ny * bow,
    c2x: ax + dx * 0.72 + nx * bow,
    c2y: ay + dy * 0.72 + ny * bow,
    p3x: bx,
    p3y: by,
  };
}

export function EngineConstellation({
  app,
  engines,
  allEngines,
}: {
  app: DeskApp;
  engines: readonly HarnessInfo[];
  allEngines: readonly HarnessInfo[];
}) {
  const readyList = useMemo(() => engines.filter(ready), [engines]);
  const [mode, setMode] = useState<TopologyMode>(() => (readyList.length >= 2 ? 'peer' : 'hub'));
  const [repulsion, setRepulsion] = useState(1.15);
  const [expanded, setExpanded] = useState(false);
  const [probing, setProbing] = useState(false);
  const [panel, setPanel] = useState<PanelKind>(null);
  const [hoveredId, setHoveredId] = useState<string | null>(null);
  const [draggingId, setDraggingId] = useState<string | null>(null);
  const [dockTargetId, setDockTargetId] = useState<string | null>(null);
  const [peerTurn, setPeerTurn] = useState(0);
  const [masterPhase, setMasterPhase] = useState<'dispatch' | 'return'>('dispatch');

  // Auto-resolve default Peer pair (prefer Codex <-> AGY when present) and Master/Sub set
  const defaultPeer = useMemo(() => {
    const pool = readyList.length >= 2 ? readyList : engines;
    const codex = pool.find((h) => h.kind === 'codex');
    const agy = pool.find((h) => h.kind === 'agy');
    if (codex && agy && codex.id !== agy.id) return [codex.id, agy.id] as const;
    return [pool[0]?.id ?? '', pool[1]?.id ?? ''] as const;
  }, [readyList, engines]);

  const [peerA, setPeerA] = useState<string>(defaultPeer[0]);
  const [peerB, setPeerB] = useState<string>(defaultPeer[1]);

  const defaultMaster = useMemo(() => {
    const pool = readyList.length >= 2 ? readyList : engines;
    const preferred = pool.find((h) => h.kind === 'agy') ?? pool.find((h) => h.kind === 'claude') ?? pool[0];
    const mId = preferred?.id ?? '';
    const subs = pool.filter((h) => h.id !== mId).slice(0, 3).map((h) => h.id);
    return { mId, subs };
  }, [readyList, engines]);

  const [masterId, setMasterId] = useState<string>(defaultMaster.mId);
  const [subIds, setSubIds] = useState<string[]>(defaultMaster.subs);

  // Keep peer/master IDs valid when filter or harness list changes
  const engineIds = useMemo(() => new Set(engines.map((h) => h.id)), [engines]);
  const activePeerA = engineIds.has(peerA) ? peerA : defaultPeer[0];
  const activePeerB = engineIds.has(peerB) && peerB !== activePeerA ? peerB : defaultPeer[1];
  const activeMasterId = engineIds.has(masterId) ? masterId : defaultMaster.mId;
  const activeSubIds = useMemo(() => {
    const kept = subIds.filter((id) => id !== activeMasterId && engineIds.has(id));
    if (kept.length > 0) return kept.slice(0, 4);
    return defaultMaster.subs.filter((id) => id !== activeMasterId && engineIds.has(id)).slice(0, 4);
  }, [subIds, activeMasterId, engineIds, defaultMaster.subs]);

  // Real session stats per harness
  const sessionsByHarness = useMemo(() => {
    const map = new Map<string, Session[]>();
    for (const s of app.sessions) {
      if (s.status === 'archived') continue;
      const list = map.get(s.harnessId);
      if (list) list.push(s);
      else map.set(s.harnessId, [s]);
    }
    return map;
  }, [app.sessions]);

  const statusById = useMemo(() => {
    const map = new Map<string, NodeStatus>();
    for (const h of engines) {
      const list = sessionsByHarness.get(h.id) ?? [];
      if (list.some((s) => s.status === 'awaiting_approval' || s.pendingApprovalCount > 0)) {
        map.set(h.id, 'approval');
      } else if (list.some((s) => s.status === 'running')) {
        map.set(h.id, 'running');
      } else if (ready(h)) {
        map.set(h.id, 'ready');
      } else {
        map.set(h.id, 'offline');
      }
    }
    return map;
  }, [engines, sessionsByHarness]);

  const scene = useMemo(() => sceneFor(app), [app]);
  const runningCount = useMemo(
    () => [...statusById.values()].filter((st) => st === 'running').length,
    [statusById],
  );
  const approvalCount = useMemo(
    () => [...statusById.values()].filter((st) => st === 'approval').length,
    [statusById],
  );
  const totalReady = useMemo(() => allEngines.filter(ready).length, [allEngines]);

  // Refs for 60/120fps physics & canvas (zero React re-renders per frame!)
  const stageRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const nodeRefs = useRef<Map<string, HTMLDivElement>>(new Map());
  const peerPillRef = useRef<HTMLButtonElement>(null);
  const subPillRefs = useRef<(HTMLButtonElement | null)[]>([null, null, null, null]);

  const bodiesRef = useRef<Map<string, Body>>(new Map());
  const conduitsRef = useRef<Map<string, Conduit>>(new Map());
  const particlesRef = useRef<StreamParticle[]>([]);
  const sparksRef = useRef<Spark[]>([]);
  const handoffsRef = useRef<HandoffArc[]>([]);
  const ripplesRef = useRef<Ripple[]>([]);
  const spriteCacheRef = useRef<Map<string, HTMLCanvasElement>>(new Map());
  const stageRectRef = useRef({ left: 0, top: 0, width: 920, height: 540 });
  const orbRef = useRef({ innerRx: 230, innerRy: 168, outerRx: 350, outerRy: 215, hubRx: 146, hubRy: 102, twoRings: false });

  const dragRef = useRef({
    active: false,
    id: null as string | null,
    offX: 0,
    offY: 0,
    downX: 0,
    downY: 0,
    moved: false,
    prevX: 0,
    prevY: 0,
    prevT: 0,
  });

  // Live snapshot ref so rAF loop reads latest props/state without restarting
  const liveRef = useRef({
    engines,
    statusById,
    mode,
    repulsion,
    tone: app.tone,
    reducedMotion: app.reducedMotion,
    hoveredId,
    draggingId,
    dockTargetId,
    selectedId: panel?.kind === 'engine' ? panel.id : null,
    probing,
    peerA: activePeerA,
    peerB: activePeerB,
    peerTurn,
    masterId: activeMasterId,
    subIds: activeSubIds,
    masterPhase,
  });
  liveRef.current = {
    engines,
    statusById,
    mode,
    repulsion,
    tone: app.tone,
    reducedMotion: app.reducedMotion,
    hoveredId,
    draggingId,
    dockTargetId,
    selectedId: panel?.kind === 'engine' ? panel.id : null,
    probing,
    peerA: activePeerA,
    peerB: activePeerB,
    peerTurn,
    masterId: activeMasterId,
    subIds: activeSubIds,
    masterPhase,
  };

  // Ring assignment: up to 6 ready (or first 6) on inner ring; remainder on outer ring
  const ringById = useMemo(() => {
    const map = new Map<string, 'inner' | 'outer'>();
    const useTwo = engines.length > 7;
    if (!useTwo) {
      engines.forEach((h) => map.set(h.id, 'inner'));
    } else {
      const innerMax = Math.min(6, Math.max(4, readyList.length));
      engines.forEach((h, i) => map.set(h.id, i < innerMax ? 'inner' : 'outer'));
    }
    return map;
  }, [engines, readyList.length]);

  const computeHomes = (snap: boolean) => {
    const { width, height } = stageRectRef.current;
    const cx = width / 2;
    const cy = height / 2;
    const list = liveRef.current.engines;
    const twoRings = list.length > 7;
    const maxRx = Math.max(205, width / 2 - 78);
    const maxRy = Math.max(150, height / 2 - 84);
    const minSide = Math.min(width, height);

    const baseIn = twoRings ? Math.max(166, Math.min(224, minSide * 0.34)) : Math.max(182, Math.min(252, minSide * 0.38));
    const baseOut = Math.max(255, Math.min(365, minSide * 0.54));

    const innerRx = Math.min(baseIn * (width > 940 ? 1.32 : 1.15), twoRings ? maxRx * 0.66 : maxRx * 0.9);
    const innerRy = Math.min(baseIn * 0.88, twoRings ? maxRy * 0.68 : maxRy * 0.88);
    const outerRx = Math.min(baseOut * (width > 1060 ? 1.34 : 1.12), maxRx);
    const outerRy = Math.min(baseOut * 0.92, maxRy);

    orbRef.current = { innerRx, innerRy, outerRx, outerRy, hubRx: 142, hubRy: 98, twoRings };

    const innerItems = list.filter((h, i) => !twoRings || i < Math.min(6, Math.max(4, list.filter(ready).length)));
    const outerItems = twoRings ? list.filter((h) => !innerItems.includes(h)) : [];

    const place = (h: HarnessInfo, angle: number, ring: 'inner' | 'outer', idx: number) => {
      const rx = ring === 'outer' ? outerRx : innerRx;
      const ry = ring === 'outer' ? outerRy : innerRy;
      const hx = cx + Math.cos(angle) * rx;
      const hy = cy + Math.sin(angle) * ry;
      const r = ring === 'outer' ? 44 : 50;
      const existing = bodiesRef.current.get(h.id);
      if (!existing) {
        bodiesRef.current.set(h.id, {
          x: hx,
          y: hy,
          vx: 0,
          vy: 0,
          hx,
          hy,
          ring,
          r,
          bend: (idx % 2 === 0 ? 1 : -1) * (20 + (idx % 3) * 8),
          phase: idx * 1.12,
        });
      } else {
        existing.hx = hx;
        existing.hy = hy;
        existing.ring = ring;
        existing.r = r;
        if (snap) {
          existing.x = hx;
          existing.y = hy;
          existing.vx = 0;
          existing.vy = 0;
        }
      }
    };

    innerItems.forEach((h, i) => place(h, -Math.PI / 2 + (i * Math.PI * 2) / Math.max(1, innerItems.length), 'inner', i));
    outerItems.forEach((h, i) =>
      place(h, -Math.PI / 2 + Math.PI / Math.max(1, outerItems.length) + (i * Math.PI * 2) / Math.max(1, outerItems.length), 'outer', i + 6),
    );
  };

  const burstConduit = (cid: string, count: number, dir: 1 | -1, rgb: string) => {
    if (liveRef.current.reducedMotion) return;
    const list = particlesRef.current;
    for (let i = 0; i < count; i++) {
      if (list.length >= 220) break;
      const offset = i * 0.03 + Math.random() * 0.018;
      list.push({
        cid,
        u: dir > 0 ? Math.min(0.26, offset) : Math.max(0.74, 1 - offset),
        dir,
        speed: 0.42 + Math.random() * 0.22,
        size: 1.9 + Math.random() * 1.6,
        spread: 5 + Math.random() * 11,
        phase: Math.random() * Math.PI * 2,
        rgb,
        alpha: 0.9,
        isBurst: true,
      });
    }
  };

  // Auto-advance peer dialogue / master phase smoothly
  useEffect(() => {
    if (app.reducedMotion) return;
    const timer = window.setInterval(() => {
      const s = liveRef.current;
      if (s.mode === 'peer' && s.peerA && s.peerB) {
        setPeerTurn((prev) => {
          const next = (prev + 1) % PEER_TURNS.length;
          const turn = PEER_TURNS[next]!;
          const ea = s.engines.find((h) => h.id === s.peerA);
          const eb = s.engines.find((h) => h.id === s.peerB);
          if (ea && eb) {
            const rgb = turn.from === 'a' ? colorForHarness(ea).rgb : colorForHarness(eb).rgb;
            burstConduit('peer', 12, turn.from === 'a' ? 1 : -1, rgb);
          }
          return next;
        });
      } else if (s.mode === 'master' && s.masterId && s.subIds.length > 0) {
        setMasterPhase((prev) => {
          const next = prev === 'dispatch' ? 'return' : 'dispatch';
          const em = s.engines.find((h) => h.id === s.masterId);
          if (em) {
            s.subIds.forEach((sid) => {
              const es = s.engines.find((h) => h.id === sid);
              if (es) burstConduit(`sub:${sid}`, 7, next === 'return' ? -1 : 1, next === 'return' ? '18,116,86' : colorForHarness(em).rgb);
            });
          }
          return next;
        });
      }
    }, 3800);
    return () => window.clearInterval(timer);
  }, [app.reducedMotion]);

  // Recompute home positions when engine list, panel, or expanded state changes
  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;
    const measure = (snap: boolean) => {
      const r = stage.getBoundingClientRect();
      stageRectRef.current = { left: r.left, top: r.top, width: Math.max(460, r.width), height: Math.max(360, r.height) };
      const canvas = canvasRef.current;
      if (canvas) {
        const dpr = Math.min(2, window.devicePixelRatio || 1);
        canvas.width = Math.round(stageRectRef.current.width * dpr);
        canvas.height = Math.round(stageRectRef.current.height * dpr);
        const ctx = canvas.getContext('2d', { alpha: true });
        ctx?.setTransform(dpr, 0, 0, dpr, 0, 0);
      }
      computeHomes(snap);
    };

    measure(bodiesRef.current.size === 0);
    const t1 = window.setTimeout(() => measure(false), 300);
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(() => measure(false)) : null;
    ro?.observe(stage);
    return () => {
      window.clearTimeout(t1);
      ro?.disconnect();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [engines.length, panel !== null, expanded]);

  // Main 60/120fps Physics + Optical Fiber + Particle Flow Loop (browser-only via useEffect)
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d', { alpha: true });
    if (!ctx) return;

    const getSprite = (rgb: string, dark: boolean): HTMLCanvasElement => {
      const key = `${rgb}|${dark ? 1 : 0}`;
      const hit = spriteCacheRef.current.get(key);
      if (hit) return hit;
      const c = document.createElement('canvas');
      c.width = 48;
      c.height = 48;
      const g = c.getContext('2d');
      if (g) {
        const rad = g.createRadialGradient(24, 24, 0, 24, 24, 24);
        rad.addColorStop(0, dark ? 'rgba(255,255,255,1)' : 'rgba(255,255,255,0.96)');
        rad.addColorStop(0.24, `rgba(${rgb},0.92)`);
        rad.addColorStop(0.54, `rgba(${rgb},${dark ? 0.34 : 0.25})`);
        rad.addColorStop(1, `rgba(${rgb},0)`);
        g.fillStyle = rad;
        g.fillRect(0, 0, 48, 48);
      }
      spriteCacheRef.current.set(key, c);
      return c;
    };

    const drawLightWave = (c: Conduit, centerU: number, halfW: number, rgb: string, maxAlpha: number, coreW: number, dark: boolean) => {
      const uStart = Math.max(0, centerU - halfW);
      const uEnd = Math.min(1, centerU + halfW);
      if (uEnd <= uStart) return;
      const steps = 10;
      const du = (uEnd - uStart) / steps;
      let prev = cubicPt(c, uStart);
      ctx.lineCap = 'round';
      for (let k = 1; k <= steps; k++) {
        const u1 = uStart + k * du;
        const um = u1 - du * 0.5;
        const next = cubicPt(c, u1);
        const norm = Math.min(1, Math.abs(um - centerU) / halfW);
        const bell = Math.cos(norm * Math.PI * 0.5);
        const intensity = bell * bell;
        if (intensity > 0.02) {
          ctx.beginPath();
          ctx.moveTo(prev.x, prev.y);
          ctx.lineTo(next.x, next.y);
          ctx.strokeStyle = `rgba(${rgb}, ${(intensity * maxAlpha * (dark ? 0.34 : 0.24)).toFixed(3)})`;
          ctx.lineWidth = coreW * 3.2 + intensity * 3;
          ctx.stroke();

          ctx.beginPath();
          ctx.moveTo(prev.x, prev.y);
          ctx.lineTo(next.x, next.y);
          ctx.strokeStyle = dark
            ? `rgba(255,255,255, ${(intensity * maxAlpha * 0.9).toFixed(3)})`
            : `rgba(${rgb}, ${(intensity * maxAlpha * 0.95).toFixed(3)})`;
          ctx.lineWidth = coreW + intensity * 1.4;
          ctx.stroke();
        }
        prev = next;
      }
    };

    const spawnParticle = (cid: string, dir: 1 | -1, rgb: string, opts?: Partial<StreamParticle>) => {
      if (liveRef.current.reducedMotion || particlesRef.current.length >= 220) return;
      particlesRef.current.push({
        cid,
        u: opts?.u ?? (dir > 0 ? 0.01 : 0.99),
        dir,
        speed: opts?.speed ?? 0.26 + Math.random() * 0.24,
        size: opts?.size ?? 1.55 + Math.random() * 1.65,
        spread: opts?.spread ?? 4 + Math.random() * 10,
        phase: Math.random() * Math.PI * 2,
        rgb,
        alpha: opts?.alpha ?? 0.65 + Math.random() * 0.35,
        isBurst: Boolean(opts?.isBurst),
      });
    };

    const spawnSparks = (x: number, y: number, rgb: string, count: number) => {
      if (liveRef.current.reducedMotion || sparksRef.current.length > 80) return;
      for (let i = 0; i < count; i++) {
        const ang = Math.random() * Math.PI * 2;
        const spd = 22 + Math.random() * 54;
        sparksRef.current.push({
          x: x + Math.cos(ang) * 12,
          y: y + Math.sin(ang) * 12,
          vx: Math.cos(ang) * spd,
          vy: Math.sin(ang) * spd,
          life: 0,
          maxLife: 0.34 + Math.random() * 0.26,
          size: 1.4 + Math.random() * 1.3,
          rgb,
        });
      }
    };

    let rafId = 0;
    let lastTs = performance.now();

    const frame = (now: number) => {
      const dt = Math.min(0.032, Math.max(0.004, (now - lastTs) / 1000));
      lastTs = now;

      const s = liveRef.current;
      const { width, height } = stageRectRef.current;
      const cx = width / 2;
      const cy = height / 2;
      const orb = orbRef.current;
      const vis = s.engines;
      const n = vis.length;
      const repK = s.repulsion;
      const padX = 50;
      const padTop = 64;
      const padBot = 68;
      const maxX = width - padX;
      const maxY = height - padBot;

      // 1. Physics: Long-range magnetic repulsion + orbital shell tether
      const fx = new Float64Array(n);
      const fy = new Float64Array(n);
      const visBodies: Body[] = [];
      for (let i = 0; i < n; i++) {
        const h = vis[i]!;
        let b = bodiesRef.current.get(h.id);
        if (!b) {
          b = { x: cx, y: cy, vx: 0, vy: 0, hx: cx, hy: cy, ring: 'inner', r: 48, bend: 22, phase: i };
          bodiesRef.current.set(h.id, b);
        }
        visBodies.push(b);
      }

      for (let i = 0; i < n; i++) {
        const a = visBodies[i]!;
        for (let j = i + 1; j < n; j++) {
          const b = visBodies[j]!;
          let dx = a.x - b.x;
          let dy = a.y - b.y;
          let d = Math.hypot(dx, dy);
          if (d < 0.01) {
            dx = 1;
            dy = 0.25;
            d = 1.03;
          }
          const range = 270 + repK * 60;
          if (d < range) {
            const falloff = 1 - d / range;
            const f = ((repK * 560000) / (d * d + 2200)) * falloff * falloff;
            const nx = dx / d;
            const ny = dy / d;
            const aDrag = dragRef.current.id === vis[i]!.id;
            const bDrag = dragRef.current.id === vis[j]!.id;
            const boostA = bDrag ? 2.4 : 1;
            const boostB = aDrag ? 2.4 : 1;
            if (!aDrag) {
              fx[i] = (fx[i] ?? 0) + nx * f * boostA;
              fy[i] = (fy[i] ?? 0) + ny * f * boostA;
            }
            if (!bDrag) {
              fx[j] = (fx[j] ?? 0) - nx * f * boostB;
              fy[j] = (fy[j] ?? 0) - ny * f * boostB;
            }
          }
        }
      }

      const damp = Math.pow(0.018, dt);
      for (let i = 0; i < n; i++) {
        const h = vis[i]!;
        const b = visBodies[i]!;
        if (dragRef.current.id === h.id) continue;

        const rx = b.ring === 'outer' ? orb.outerRx : orb.innerRx;
        const ry = b.ring === 'outer' ? orb.outerRy : orb.innerRy;
        const ex = (b.x - cx) / rx;
        const ey = (b.y - cy) / ry;
        const eLen = Math.hypot(ex, ey) || 0.001;
        const rErr = eLen - 1;
        const totalFx = (fx[i] ?? 0) - (ex / eLen) * rErr * rx * 8.2 + (b.hx - b.x) * 1.9;
        const totalFy = (fy[i] ?? 0) - (ey / eLen) * rErr * ry * 8.2 + (b.hy - b.y) * 1.9;

        b.vx = (b.vx + totalFx * dt) * damp;
        b.vy = (b.vy + totalFy * dt) * damp;
        const spd = Math.hypot(b.vx, b.vy);
        if (spd > 900) {
          b.vx = (b.vx / spd) * 900;
          b.vy = (b.vy / spd) * 900;
        }
        b.x += b.vx * dt;
        b.y += b.vy * dt;
      }

      // 2. 8-Iteration Hard PBD Non-Overlap Solver (mathematically zero overlap)
      for (let iter = 0; iter < 8; iter++) {
        for (let i = 0; i < n; i++) {
          const a = visBodies[i]!;
          const aPinned = dragRef.current.id === vis[i]!.id;
          for (let j = i + 1; j < n; j++) {
            const b = visBodies[j]!;
            const bPinned = dragRef.current.id === vis[j]!.id;
            let dx = b.x - a.x;
            let dy = b.y - a.y;
            let d = Math.hypot(dx, dy);
            const minDist = a.r + b.r + 10;
            if (d < minDist) {
              if (d < 0.001) {
                dx = 1;
                dy = 0.25;
                d = 1.03;
              }
              const nx = dx / d;
              const ny = dy / d;
              const pen = minDist - d;

              if (aPinned && !bPinned) {
                let px = nx * pen;
                let py = ny * pen;
                if ((b.x <= padX + 2 && px < 0) || (b.x >= maxX - 2 && px > 0)) py += (b.y >= cy ? 1 : -1) * Math.abs(px) * 0.9;
                if ((b.y <= padTop + 2 && py < 0) || (b.y >= maxY - 2 && py > 0)) px += (b.x >= cx ? 1 : -1) * Math.abs(py) * 0.9;
                b.x += px;
                b.y += py;
                if (iter === 0) {
                  b.vx += px * 6;
                  b.vy += py * 6;
                }
              } else if (bPinned && !aPinned) {
                let px = -nx * pen;
                let py = -ny * pen;
                if ((a.x <= padX + 2 && px < 0) || (a.x >= maxX - 2 && px > 0)) py += (a.y >= cy ? 1 : -1) * Math.abs(px) * 0.9;
                if ((a.y <= padTop + 2 && py < 0) || (a.y >= maxY - 2 && py > 0)) px += (a.x >= cx ? 1 : -1) * Math.abs(py) * 0.9;
                a.x += px;
                a.y += py;
                if (iter === 0) {
                  a.vx += px * 6;
                  a.vy += py * 6;
                }
              } else if (!aPinned && !bPinned) {
                a.x -= nx * pen * 0.5;
                a.y -= ny * pen * 0.5;
                b.x += nx * pen * 0.5;
                b.y += ny * pen * 0.5;
              }
            }
          }
        }

        // Hub hard exclusion
        for (let i = 0; i < n; i++) {
          if (dragRef.current.id === vis[i]!.id) continue;
          const b = visBodies[i]!;
          const ex = (b.x - cx) / (orb.hubRx + b.r * 0.48);
          const ey = (b.y - cy) / (orb.hubRy + b.r * 0.54);
          const eLen = Math.hypot(ex, ey);
          if (eLen < 1) {
            const ux = eLen < 0.001 ? 0 : ex / eLen;
            const uy = eLen < 0.001 ? -1 : ey / eLen;
            b.x = cx + ux * (orb.hubRx + b.r * 0.48);
            b.y = cy + uy * (orb.hubRy + b.r * 0.54);
          }
        }

        // Viewport boundary clamp
        for (let i = 0; i < n; i++) {
          if (dragRef.current.id === vis[i]!.id) continue;
          const b = visBodies[i]!;
          if (b.x < padX) {
            b.x = padX;
            if (b.vx < 0) b.vx *= -0.25;
          } else if (b.x > maxX) {
            b.x = maxX;
            if (b.vx > 0) b.vx *= -0.25;
          }
          if (b.y < padTop) {
            b.y = padTop;
            if (b.vy < 0) b.vy *= -0.25;
          } else if (b.y > maxY) {
            b.y = maxY;
            if (b.vy > 0) b.vy *= -0.25;
          }
        }
      }

      // 3. Magnetic dock target detection right outside non-overlap boundary
      let nextDock: string | null = null;
      if (dragRef.current.active && dragRef.current.id) {
        const dragH = vis.find((h) => h.id === dragRef.current.id);
        const db = dragH ? bodiesRef.current.get(dragH.id) : undefined;
        if (dragH && ready(dragH) && db) {
          let bestGap = 24;
          for (let i = 0; i < n; i++) {
            const other = vis[i]!;
            if (other.id === dragH.id || !ready(other)) continue;
            const ob = visBodies[i]!;
            const gap = Math.hypot(db.x - ob.x, db.y - ob.y) - (db.r + ob.r + 10);
            if (gap < bestGap) {
              bestGap = gap;
              nextDock = other.id;
            }
          }
        }
      }
      if (nextDock !== s.dockTargetId) {
        setDockTargetId(nextDock);
      }

      // 4. Write GPU transforms directly to engine node elements
      for (let i = 0; i < n; i++) {
        const h = vis[i]!;
        const b = visBodies[i]!;
        const nodeEl = nodeRefs.current.get(h.id);
        if (nodeEl) {
          nodeEl.style.transform = `translate3d(${b.x.toFixed(1)}px, ${b.y.toFixed(1)}px, 0)`;
        }
      }

      // 5. Render Optical Fibers, Light Waves, Repulsion CAD Ticks & Particle Streams
      const dark = s.tone === 'dark';
      const ink = dark ? '220,238,232' : '22,48,44';
      const t = now * 0.001;
      const focusId = s.draggingId ?? s.hoveredId ?? s.selectedId;

      conduitsRef.current.clear();
      ctx.clearRect(0, 0, width, height);

      // Subtle orbit guide ellipses
      ctx.lineWidth = 1;
      ctx.strokeStyle = `rgba(${ink}, ${dark ? 0.075 : 0.055})`;
      ctx.beginPath();
      ctx.ellipse(cx, cy, orb.innerRx, orb.innerRy, 0, 0, Math.PI * 2);
      ctx.stroke();

      if (orb.twoRings) {
        ctx.setLineDash([2, 6]);
        ctx.beginPath();
        ctx.ellipse(cx, cy, orb.outerRx, orb.outerRy, 0, 0, Math.PI * 2);
        ctx.strokeStyle = `rgba(${ink}, ${dark ? 0.085 : 0.062})`;
        ctx.stroke();
        ctx.setLineDash([]);
      }

      // Pairwise repulsion CAD field indicators
      for (let i = 0; i < n; i++) {
        const a = visBodies[i]!;
        const ea = vis[i]!;
        for (let j = i + 1; j < n; j++) {
          const b = visBodies[j]!;
          const eb = vis[j]!;
          const d = Math.hypot(a.x - b.x, a.y - b.y);
          const thresh = a.r + b.r + 74;
          if (d >= thresh) continue;
          const cl = Math.max(0, Math.min(1, 1 - (d - (a.r + b.r + 10)) / 64));
          const isDock =
            (s.dockTargetId === ea.id && s.draggingId === eb.id) ||
            (s.dockTargetId === eb.id && s.draggingId === ea.id);
          const ux = (b.x - a.x) / (d || 1);
          const uy = (b.y - a.y) / (d || 1);
          const x1 = a.x + ux * 34;
          const y1 = a.y + uy * 34;
          const x2 = b.x - ux * 34;
          const y2 = b.y - uy * 34;
          const mx = (x1 + x2) * 0.5;
          const my = (y1 + y2) * 0.5;

          ctx.beginPath();
          ctx.moveTo(x1, y1);
          ctx.lineTo(x2, y2);
          if (isDock) {
            ctx.strokeStyle = dark ? 'rgba(136,217,186,0.92)' : 'rgba(18,116,86,0.88)';
            ctx.lineWidth = 2.2;
            ctx.stroke();
          } else {
            ctx.setLineDash([2.5, 4]);
            ctx.strokeStyle = `rgba(${ink}, ${(0.07 + cl * 0.22).toFixed(3)})`;
            ctx.lineWidth = 1;
            ctx.stroke();
            ctx.setLineDash([]);
            const tick = 4 + cl * 6.5;
            ctx.beginPath();
            ctx.moveTo(mx - uy * tick, my + ux * tick);
            ctx.lineTo(mx + uy * tick, my - ux * tick);
            ctx.strokeStyle = `rgba(${colorForHarness(ea).rgb}, ${(0.22 + cl * 0.48).toFixed(3)})`;
            ctx.lineWidth = 1.4;
            ctx.stroke();
          }
        }
      }

      // Organic Curved Conduits: HarnessMate Control Core -> Every CLI Engine
      for (let i = 0; i < n; i++) {
        const h = vis[i]!;
        const b = visBodies[i]!;
        const st = s.statusById.get(h.id) ?? 'offline';
        const col = colorForHarness(h);
        const dx = b.x - cx;
        const dy = b.y - cy;
        const dist = Math.hypot(dx, dy) || 1;
        const nx = -dy / dist;
        const ny = dx / dist;

        const sway = s.reducedMotion ? 0 : Math.sin(t * 0.7 + b.phase) * 12;
        const bend1 = b.bend * 1.1 + sway;
        const bend2 = -b.bend * 0.5 + sway * 0.45;
        const velX = Math.max(-28, Math.min(28, -b.vx * 0.036));
        const velY = Math.max(-28, Math.min(28, -b.vy * 0.036));

        const c: Conduit = {
          p0x: cx,
          p0y: cy,
          c1x: cx + dx * 0.34 + nx * bend1,
          c1y: cy + dy * 0.34 + ny * bend1,
          c2x: cx + dx * 0.7 + nx * bend2 + velX,
          c2y: cy + dy * 0.7 + ny * bend2 + velY,
          p3x: b.x,
          p3y: b.y,
        };
        const cid = `hub:${h.id}`;
        conduitsRef.current.set(cid, c);

        const isFocus = focusId === h.id;
        const isOff = st === 'offline';
        const isMasterTrunk = s.mode === 'master' && h.id === s.masterId;
        const isPeerNode = s.mode === 'peer' && (h.id === s.peerA || h.id === s.peerB);
        const isSubdued = (s.mode === 'peer' && !isPeerNode) || (s.mode === 'master' && !isMasterTrunk);
        const breath = 0.78 + 0.22 * Math.sin(t * 1.8 + b.phase);

        if (!isOff && (isMasterTrunk || isFocus || s.probing || (s.mode === 'hub' && st !== 'ready'))) {
          ctx.beginPath();
          ctx.moveTo(c.p0x, c.p0y);
          ctx.bezierCurveTo(c.c1x, c.c1y, c.c2x, c.c2y, c.p3x, c.p3y);
          const sheathRgb = isMasterTrunk ? '16,108,89' : st === 'approval' ? '217,119,6' : col.rgb;
          ctx.strokeStyle = `rgba(${sheathRgb}, ${(breath * (dark ? 0.18 : 0.1)).toFixed(3)})`;
          ctx.lineWidth = isMasterTrunk ? 7 : 5;
          ctx.stroke();
        }

        ctx.beginPath();
        ctx.moveTo(c.p0x, c.p0y);
        ctx.bezierCurveTo(c.c1x, c.c1y, c.c2x, c.c2y, c.p3x, c.p3y);

        if (s.probing) {
          ctx.strokeStyle = dark ? 'rgba(136,217,186,0.85)' : 'rgba(16,108,89,0.72)';
          ctx.lineWidth = 1.6;
          ctx.setLineDash([5, 5]);
          ctx.lineDashOffset = -t * 46;
        } else if (isMasterTrunk) {
          const g = ctx.createLinearGradient(cx, cy, b.x, b.y);
          g.addColorStop(0, dark ? 'rgba(136,217,186,0.88)' : 'rgba(16,108,89,0.82)');
          g.addColorStop(1, `rgba(${col.rgb}, 0.9)`);
          ctx.strokeStyle = g;
          ctx.lineWidth = 2.2;
        } else if (isFocus) {
          const g = ctx.createLinearGradient(cx, cy, b.x, b.y);
          g.addColorStop(0, `rgba(${col.rgb}, 0.25)`);
          g.addColorStop(1, `rgba(${col.rgb}, ${dark ? 0.88 : 0.72})`);
          ctx.strokeStyle = g;
          ctx.lineWidth = 1.8;
        } else if (s.hoveredId && !dragRef.current.active) {
          ctx.strokeStyle = `rgba(${ink}, ${dark ? 0.04 : 0.035})`;
          ctx.lineWidth = 1;
        } else if (isOff) {
          ctx.strokeStyle = `rgba(${ink}, ${dark ? 0.06 : 0.05})`;
          ctx.lineWidth = 1;
          ctx.setLineDash([2.5, 5.5]);
        } else if (isSubdued) {
          ctx.strokeStyle = `rgba(${ink}, ${dark ? 0.08 : 0.06})`;
          ctx.lineWidth = 1;
        } else {
          const g = ctx.createLinearGradient(cx, cy, b.x, b.y);
          g.addColorStop(0, `rgba(${ink}, ${dark ? 0.1 : 0.075})`);
          g.addColorStop(1, `rgba(${col.rgb}, ${dark ? 0.36 : 0.25})`);
          ctx.strokeStyle = g;
          ctx.lineWidth = 1.2;
        }
        ctx.stroke();
        ctx.setLineDash([]);

        if (!isOff && !s.reducedMotion) {
          const waveRgb = isMasterTrunk ? '16,108,89' : st === 'approval' ? '217,119,6' : col.rgb;
          if (isMasterTrunk) {
            drawLightWave(c, ((t * 0.56) % 1.3) - 0.15, 0.17, waveRgb, 0.92, 2.1, dark);
            if (Math.random() < dt * 10) spawnParticle(cid, 1, waveRgb, { speed: 0.4 + Math.random() * 0.2, spread: 7 });
          } else if (isFocus) {
            drawLightWave(c, ((t * 0.62 + i * 0.2) % 1.3) - 0.15, 0.16, col.rgb, 0.82, 1.7, dark);
            if (Math.random() < dt * 8.5) spawnParticle(cid, st === 'running' ? -1 : 1, col.rgb, { speed: 0.36 + Math.random() * 0.18, spread: 8 });
          } else if (st === 'running' || st === 'approval') {
            const raw = ((t * (st === 'approval' ? 0.44 : 0.36) + i * 0.31) % 1.35) - 0.15;
            drawLightWave(c, st === 'running' ? 1 - raw : raw, 0.15, waveRgb, s.mode === 'hub' ? 0.86 : 0.48, 1.5, dark);
            if (Math.random() < dt * (s.mode === 'hub' ? 6.5 : 2.6)) {
              spawnParticle(cid, st === 'running' ? -1 : 1, waveRgb, { speed: 0.26 + Math.random() * 0.18, spread: 7 });
            }
          } else if (!isSubdued) {
            const raw = ((t * 0.22 + i * 0.47) % 1.8) - 0.2;
            if (raw > -0.15 && raw < 1.15) drawLightWave(c, raw, 0.12, col.rgb, dark ? 0.42 : 0.3, 1.15, dark);
            if (Math.random() < dt * 1.2) spawnParticle(cid, 1, col.rgb, { speed: 0.2 + Math.random() * 0.12, size: 1.35, spread: 5, alpha: 0.46 });
          }
        }
      }

      // Mode: Peer-to-Peer Optical Bridge
      let showPeer = false;
      const peerPill = peerPillRef.current;
      if (s.mode === 'peer' && s.peerA && s.peerB && s.peerA !== s.peerB) {
        const ea = vis.find((h) => h.id === s.peerA);
        const eb = vis.find((h) => h.id === s.peerB);
        const ba = bodiesRef.current.get(s.peerA);
        const bb = bodiesRef.current.get(s.peerB);
        if (ea && eb && ba && bb) {
          const c = makeArcBetween(ba.x, ba.y, bb.x, bb.y, cx, cy, 0.36, s.reducedMotion ? 0 : t, 0.4);
          conduitsRef.current.set('peer', c);
          const colA = colorForHarness(ea);
          const colB = colorForHarness(eb);
          const turn = PEER_TURNS[s.peerTurn % PEER_TURNS.length]!;
          const forward = turn.from === 'a';
          const activeRgb = forward ? colA.rgb : colB.rgb;
          const pulseA = 0.72 + 0.28 * Math.sin(t * 2.4);

          const grad = ctx.createLinearGradient(ba.x, ba.y, bb.x, bb.y);
          grad.addColorStop(0, `rgba(${colA.rgb}, 0.9)`);
          grad.addColorStop(0.5, dark ? 'rgba(136,217,186,0.92)' : 'rgba(16,108,89,0.85)');
          grad.addColorStop(1, `rgba(${colB.rgb}, 0.9)`);

          ctx.beginPath();
          ctx.moveTo(c.p0x, c.p0y);
          ctx.bezierCurveTo(c.c1x, c.c1y, c.c2x, c.c2y, c.p3x, c.p3y);
          ctx.strokeStyle = `rgba(${activeRgb}, ${(pulseA * (dark ? 0.22 : 0.14)).toFixed(3)})`;
          ctx.lineWidth = 9;
          ctx.stroke();

          ctx.beginPath();
          ctx.moveTo(c.p0x, c.p0y);
          ctx.bezierCurveTo(c.c1x, c.c1y, c.c2x, c.c2y, c.p3x, c.p3y);
          ctx.strokeStyle = grad;
          ctx.lineWidth = 2.1;
          ctx.stroke();

          if (!s.reducedMotion) {
            for (let k = 0; k < 2; k++) {
              const raw = ((t * 0.52 + k * 0.5) % 1.24) - 0.12;
              drawLightWave(c, forward ? raw : 1 - raw, 0.16, activeRgb, 0.95, 2.2, dark);
            }
            if (Math.random() < dt * 17) {
              spawnParticle('peer', forward ? 1 : -1, activeRgb, { speed: 0.34 + Math.random() * 0.24, size: 1.7 + Math.random() * 1.8, spread: 6 + Math.random() * 9, alpha: 0.88 });
            }
            if (Math.random() < dt * 3) {
              spawnParticle('peer', forward ? -1 : 1, forward ? colB.rgb : colA.rgb, { speed: 0.24 + Math.random() * 0.14, size: 1.3 + Math.random() * 0.8, spread: 10, alpha: 0.55 });
            }
          }

          if (peerPill) {
            const mid = cubicPt(c, 0.5);
            const px = Math.max(126, Math.min(width - 126, mid.x));
            const py = Math.max(60, Math.min(height - 62, mid.y));
            peerPill.style.display = 'inline-flex';
            peerPill.style.transform = `translate3d(${px.toFixed(1)}px, ${py.toFixed(1)}px, 0) translate(-50%, -50%)`;
            showPeer = true;
          }
        }
      }
      if (!showPeer && peerPill) peerPill.style.display = 'none';

      // Mode: Master -> Multiple Sub-Agents Fan-Out
      const activeSubs =
        s.mode === 'master' && vis.some((h) => h.id === s.masterId)
          ? s.subIds.filter((sid) => sid !== s.masterId && vis.some((h) => h.id === sid)).slice(0, 4)
          : [];

      if (activeSubs.length > 0) {
        const em = vis.find((h) => h.id === s.masterId);
        const bm = bodiesRef.current.get(s.masterId);
        const returning = s.masterPhase === 'return';
        if (em && bm) {
          const colM = colorForHarness(em);
          activeSubs.forEach((sid, idx) => {
            const es = vis.find((h) => h.id === sid);
            const bs = bodiesRef.current.get(sid);
            if (!es || !bs) return;
            const colS = colorForHarness(es);
            const c = makeArcBetween(bm.x, bm.y, bs.x, bs.y, cx, cy, 0.3 + idx * 0.04, s.reducedMotion ? 0 : t, idx * 1.4);
            const cid = `sub:${sid}`;
            conduitsRef.current.set(cid, c);

            const flowRgb = returning ? '18,116,86' : colM.rgb;
            const pulseB = 0.72 + 0.28 * Math.sin(t * 2.2 + idx * 0.9);
            const grad = ctx.createLinearGradient(bm.x, bm.y, bs.x, bs.y);
            grad.addColorStop(0, `rgba(${colM.rgb}, 0.88)`);
            grad.addColorStop(1, `rgba(${colS.rgb}, 0.88)`);

            ctx.beginPath();
            ctx.moveTo(c.p0x, c.p0y);
            ctx.bezierCurveTo(c.c1x, c.c1y, c.c2x, c.c2y, c.p3x, c.p3y);
            ctx.strokeStyle = `rgba(${flowRgb}, ${(pulseB * (dark ? 0.18 : 0.11)).toFixed(3)})`;
            ctx.lineWidth = 7.5;
            ctx.stroke();

            ctx.beginPath();
            ctx.moveTo(c.p0x, c.p0y);
            ctx.bezierCurveTo(c.c1x, c.c1y, c.c2x, c.c2y, c.p3x, c.p3y);
            ctx.strokeStyle = grad;
            ctx.lineWidth = 1.9;
            ctx.stroke();

            if (!s.reducedMotion) {
              const raw = ((t * 0.5 + idx * 0.28) % 1.28) - 0.14;
              drawLightWave(c, returning ? 1 - raw : raw, 0.16, flowRgb, 0.92, 2, dark);
              if (Math.random() < dt * 10.5) {
                spawnParticle(cid, returning ? -1 : 1, returning ? '18,116,86' : colS.rgb, { speed: 0.34 + Math.random() * 0.22, size: 1.6 + Math.random() * 1.5, spread: 6 + Math.random() * 8, alpha: 0.85 });
              }
            }

            const pill = subPillRefs.current[idx];
            if (pill) {
              const mid = cubicPt(c, 0.52);
              const px = Math.max(110, Math.min(width - 110, mid.x));
              const py = Math.max(60, Math.min(height - 62, mid.y));
              pill.style.display = 'inline-flex';
              pill.style.transform = `translate3d(${px.toFixed(1)}px, ${py.toFixed(1)}px, 0) translate(-50%, -50%)`;
            }
          });
        }
      }
      subPillRefs.current.forEach((pill, idx) => {
        if (pill && idx >= activeSubs.length) pill.style.display = 'none';
      });

      // Render Micro-Particle Streams & Arrival Sparks
      ctx.save();
      if (dark) ctx.globalCompositeOperation = 'lighter';

      const plist = particlesRef.current;
      for (let i = plist.length - 1; i >= 0; i--) {
        const p = plist[i]!;
        const c = conduitsRef.current.get(p.cid);
        if (!c) {
          plist.splice(i, 1);
          continue;
        }
        p.u += p.dir * p.speed * dt;
        if (p.u >= 1 || p.u <= 0) {
          if (p.isBurst || p.size > 2.6) {
            spawnSparks(p.dir > 0 ? c.p3x : c.p0x, p.dir > 0 ? c.p3y : c.p0y, p.rgb, p.isBurst ? 3 : 2);
          }
          plist.splice(i, 1);
          continue;
        }

        const env = Math.sin(p.u * Math.PI);
        const pt = cubicPt(c, p.u);
        const tan = cubicTangent(c, p.u);
        const lat = Math.sin(p.u * 9.5 + p.phase) * p.spread * env;
        const x = pt.x - tan.ty * lat;
        const y = pt.y + tan.tx * lat;

        const tailU = Math.max(0, Math.min(1, p.u - p.dir * (p.isBurst ? 0.052 : 0.034)));
        const tEnv = Math.sin(tailU * Math.PI);
        const tPt = cubicPt(c, tailU);
        const tLat = Math.sin(tailU * 9.5 + p.phase) * p.spread * tEnv;
        const tx = tPt.x - tan.ty * tLat;
        const ty = tPt.y + tan.tx * tLat;

        const a = p.alpha * env;
        ctx.beginPath();
        ctx.moveTo(tx, ty);
        ctx.lineTo(x, y);
        ctx.strokeStyle = `rgba(${p.rgb}, ${(a * (dark ? 0.65 : 0.55)).toFixed(3)})`;
        ctx.lineWidth = Math.max(0.85, p.size * 0.7);
        ctx.lineCap = 'round';
        ctx.stroke();

        const spr = getSprite(p.rgb, dark);
        const rad = p.size * (p.isBurst ? 3.6 : 3.1);
        ctx.globalAlpha = Math.min(1, a);
        ctx.drawImage(spr, x - rad, y - rad, rad * 2, rad * 2);
        ctx.globalAlpha = 1;
      }

      const slist = sparksRef.current;
      for (let i = slist.length - 1; i >= 0; i--) {
        const sp = slist[i]!;
        sp.life += dt;
        if (sp.life >= sp.maxLife) {
          slist.splice(i, 1);
          continue;
        }
        const k = 1 - sp.life / sp.maxLife;
        sp.vx *= Math.pow(0.06, dt);
        sp.vy *= Math.pow(0.06, dt);
        sp.x += sp.vx * dt;
        sp.y += sp.vy * dt;
        const spr = getSprite(sp.rgb, dark);
        const rad = sp.size * (2.5 * k + 0.8);
        ctx.globalAlpha = k * 0.85;
        ctx.drawImage(spr, sp.x - rad, sp.y - rad, rad * 2, rad * 2);
        ctx.globalAlpha = 1;
      }
      ctx.restore();

      // Handoff arcs
      const hlist = handoffsRef.current;
      for (let i = hlist.length - 1; i >= 0; i--) {
        const hk = hlist[i]!;
        hk.t += 0.025;
        const u = Math.min(1, hk.t);
        const e = 1 - (1 - u) ** 3;
        const it = 1 - e;
        const px = it * it * hk.p0x + 2 * it * e * hk.cpx + e * e * hk.p1x;
        const py = it * it * hk.p0y + 2 * it * e * hk.cpy + e * e * hk.p1y;

        ctx.beginPath();
        ctx.moveTo(hk.p0x, hk.p0y);
        ctx.quadraticCurveTo(hk.cpx, hk.cpy, hk.p1x, hk.p1y);
        ctx.strokeStyle = `rgba(${hk.rgb}, ${((1 - u * 0.7) * 0.78).toFixed(3)})`;
        ctx.lineWidth = 2.4;
        ctx.stroke();

        const spr = getSprite(hk.rgb, dark);
        ctx.drawImage(spr, px - 14, py - 14, 28, 28);
        if (hk.t >= 1.15) hlist.splice(i, 1);
      }

      // Ripples
      const rlist = ripplesRef.current;
      for (let i = rlist.length - 1; i >= 0; i--) {
        const rp = rlist[i]!;
        rp.r += (rp.maxR - rp.r) * 0.1;
        rp.a *= 0.92;
        ctx.beginPath();
        ctx.arc(rp.x, rp.y, rp.r, 0, Math.PI * 2);
        ctx.strokeStyle = `rgba(${rp.rgb}, ${rp.a.toFixed(3)})`;
        ctx.lineWidth = 1.4;
        ctx.stroke();
        if (rp.a < 0.02) rlist.splice(i, 1);
      }

      rafId = window.requestAnimationFrame(frame);
    };

    rafId = window.requestAnimationFrame(frame);
    return () => window.cancelAnimationFrame(rafId);
  }, []);

  const switchMode = (next: TopologyMode) => {
    setMode(next);
    const { width, height } = stageRectRef.current;
    ripplesRef.current.push({ x: width / 2, y: height / 2, r: 72, maxR: 260, a: 0.25, rgb: '16,108,89' });
    if (next === 'peer') {
      const ea = engines.find((h) => h.id === activePeerA);
      if (ea) burstConduit('peer', 12, 1, colorForHarness(ea).rgb);
    } else if (next === 'master') {
      const em = engines.find((h) => h.id === activeMasterId);
      if (em) {
        burstConduit(`hub:${em.id}`, 8, 1, '16,108,89');
        activeSubIds.forEach((sid) => {
          const es = engines.find((h) => h.id === sid);
          if (es) burstConduit(`sub:${sid}`, 8, masterPhase === 'return' ? -1 : 1, colorForHarness(es).rgb);
        });
      }
    }
  };

  const resetLayout = () => {
    computeHomes(false);
    for (const h of engines) {
      const b = bodiesRef.current.get(h.id);
      if (b) {
        b.vx = (b.hx - b.x) * 3.2;
        b.vy = (b.hy - b.y) * 3.2;
      }
    }
    const { width, height } = stageRectRef.current;
    ripplesRef.current.push({ x: width / 2, y: height / 2, r: 72, maxR: 280, a: 0.24, rgb: '16,108,89' });
  };

  const probeAll = async () => {
    if (!app.connected || probing) return;
    setProbing(true);
    try {
      await app.api.get<{ harnesses: HarnessInfo[] }>('/api/v1/harnesses?refresh=1');
      await app.refresh();
      app.notify('已完成本机 CLI 引擎重新探测', 'ok');
    } catch (err) {
      app.notify(err instanceof Error ? err.message : '重新探测引擎失败', 'error');
    } finally {
      setProbing(false);
    }
  };

  const triggerDockHandoff = (srcId: string, dstId: string) => {
    const src = engines.find((h) => h.id === srcId);
    const dst = engines.find((h) => h.id === dstId);
    const b1 = bodiesRef.current.get(srcId);
    const b2 = bodiesRef.current.get(dstId);
    if (!src || !dst || !b1 || !b2) return;
    const { width, height } = stageRectRef.current;
    handoffsRef.current.push({
      p0x: b1.x,
      p0y: b1.y,
      cpx: width / 2,
      cpy: height / 2,
      p1x: b2.x,
      p1y: b2.y,
      t: 0,
      rgb: colorForHarness(src).rgb,
    });
    ripplesRef.current.push({ x: b2.x, y: b2.y, r: 28, maxR: 108, a: 0.58, rgb: colorForHarness(dst).rgb });
    setPeerA(src.id);
    setPeerB(dst.id);
    setMode('peer');
    app.notify(`已连接双机协作通道：${src.displayName} ↔ ${dst.displayName}`, 'ok');
  };

  const peerAEngine = engines.find((h) => h.id === activePeerA);
  const peerBEngine = engines.find((h) => h.id === activePeerB);
  const masterEngine = engines.find((h) => h.id === activeMasterId);
  const currentTurn = PEER_TURNS[peerTurn % PEER_TURNS.length]!;
  const peerDirLabel = peerAEngine && peerBEngine
    ? (currentTurn.from === 'a' ? `${peerAEngine.displayName} → ${peerBEngine.displayName}` : `${peerBEngine.displayName} → ${peerAEngine.displayName}`)
    : '';

  const hubSubtitle =
    mode === 'peer' && peerAEngine && peerBEngine
      ? `${peerAEngine.displayName} ↔ ${peerBEngine.displayName}`
      : mode === 'master' && masterEngine
        ? `${masterEngine.displayName} → ${activeSubIds.length} 子 Agent`
        : '多引擎统一调度与状态监控';

  const selectedEngine = panel?.kind === 'engine' ? engines.find((h) => h.id === panel.id) : undefined;
  const selectedSessions = selectedEngine ? (sessionsByHarness.get(selectedEngine.id) ?? []) : [];

  return (
    <section
      className={`hm-constellation${panel ? ' has-panel' : ''}${expanded ? ' is-expanded' : ''}`}
      aria-label="HarnessMate CLI 引擎拓扑中控"
    >
      <div
        ref={stageRef}
        className="hmc-stage"
        onPointerDown={(e) => {
          if ((e.target === stageRef.current || e.target === canvasRef.current) && panel) setPanel(null);
        }}
      >
        <canvas ref={canvasRef} className="hmc-canvas" aria-hidden="true" />

        {/* Top Bar */}
        <div className="hmc-top">
          <div className="hmc-pill">
            <button type="button" className="hmc-chip-btn is-on" onClick={() => setPanel({ kind: 'hub' })}>
              <Icon name="nodes" size={12} />
              中控拓扑 · {engines.length} 引擎
            </button>
          </div>
          <div className="hmc-pill">
            <button
              type="button"
              className={`hmc-chip-btn${probing ? ' is-spin' : ''}`}
              disabled={!app.connected || probing}
              onClick={() => void probeAll()}
              title="重新探测本机全部 CLI 引擎"
            >
              <Icon name="refresh" size={12} />
              重检
            </button>
            <button type="button" className="hmc-chip-btn" onClick={resetLayout} title="复位星图位置">
              复位
            </button>
            <button type="button" className="hmc-chip-btn" onClick={() => setExpanded((v) => !v)} title={expanded ? '退出全屏' : '展开画布'}>
              <Icon name={expanded ? 'close' : 'columns'} size={12} />
              {expanded ? '收起' : '展开'}
            </button>
          </div>
        </div>

        {/* Central HarnessMate Control Core */}
        <div className={`hmc-hub${panel?.kind === 'hub' ? ' is-selected' : ''}`}>
          <button type="button" className="hmc-hub-btn" onClick={() => setPanel((p) => (p?.kind === 'hub' ? null : { kind: 'hub' }))}>
            <span className="hmc-crest">
              <SailMark state={scene.state} />
            </span>
            <span className="hmc-hub-head">
              <span className="hmc-hub-title">HarnessMate</span>
              <span className="hmc-hub-tag">中控</span>
            </span>
            <span className="hmc-hub-sub" title={hubSubtitle}>{hubSubtitle}</span>
          </button>

          <div className="hmc-modes" role="tablist" aria-label="多引擎协同模式">
            {([
              ['hub', '统一纳管'],
              ['peer', '双机对话'],
              ['master', '主从编排'],
            ] as const).map(([key, label]) => (
              <button
                key={key}
                type="button"
                role="tab"
                aria-selected={mode === key}
                className={`hmc-mode-btn${mode === key ? ' is-on' : ''}`}
                onClick={() => switchMode(key)}
              >
                {label}
              </button>
            ))}
          </div>

          <div className="hmc-hub-foot">
            <button type="button" onClick={() => app.go('parallel')} title="前往并行工作台">
              <span className="hmc-dot" style={{ background: runningCount > 0 ? '#0284c7' : 'var(--good)' }} />
              {runningCount > 0 ? `${runningCount} 运行` : `${totalReady}/${allEngines.length} 就绪`}
            </button>
            <button type="button" onClick={() => (approvalCount > 0 ? app.go('approval') : setPanel({ kind: 'hub' }))}>
              <span className="hmc-dot" style={{ background: approvalCount > 0 ? 'var(--warning)' : 'var(--accent)' }} />
              {approvalCount > 0 ? `${approvalCount} 待审` : '编排配置 ▸'}
            </button>
          </div>
        </div>

        {/* Pooled On-Line Floating Pills */}
        <div className="hmc-line-pills">
          <button
            ref={peerPillRef}
            type="button"
            className="hmc-line-pill is-peer"
            title="点击推进下一轮双机交流"
            onClick={(e) => {
              e.stopPropagation();
              setPeerTurn((n) => (n + 1) % PEER_TURNS.length);
              if (peerAEngine && peerBEngine) {
                const next = PEER_TURNS[(peerTurn + 1) % PEER_TURNS.length]!;
                burstConduit('peer', 14, next.from === 'a' ? 1 : -1, colorForHarness(next.from === 'a' ? peerAEngine : peerBEngine).rgb);
              }
            }}
          >
            <span className="hmc-lp-dir">{peerDirLabel}</span>
            <span className="hmc-lp-msg">{currentTurn.text}</span>
          </button>

          {[0, 1, 2, 3].map((idx) => {
            const sid = activeSubIds[idx];
            const se = sid ? engines.find((h) => h.id === sid) : undefined;
            const returning = masterPhase === 'return';
            const st = sid ? statusById.get(sid) : undefined;
            return (
              <button
                key={idx}
                ref={(el) => { subPillRefs.current[idx] = el; }}
                type="button"
                className="hmc-line-pill"
                onClick={(e) => {
                  e.stopPropagation();
                  if (sid) setPanel({ kind: 'engine', id: sid });
                }}
              >
                <span className="hmc-lp-dir">{returning ? '回流汇总' : `${'①②③④'[idx]} ${SUB_ROLE_TAGS[idx]}`}</span>
                <span className="hmc-lp-msg">{se ? SUB_TASKS[idx] : ''}</span>
                <span className={`hmc-lp-prog${returning ? ' is-done' : st === 'approval' ? ' is-wait' : ''}`}>
                  {returning ? '已回传 ✓' : st === 'approval' ? '待审' : `${72 + idx * 8}%`}
                </span>
              </button>
            );
          })}
        </div>

        {/* Draggable Engine Nodes */}
        <div className="hmc-nodes">
          {engines.map((h) => {
            const st = statusById.get(h.id) ?? 'offline';
            const col = colorForHarness(h);
            const ring = ringById.get(h.id) ?? 'inner';
            const isMaster = mode === 'master' && h.id === activeMasterId;
            const isSub = mode === 'master' && activeSubIds.includes(h.id);
            const isPeer = mode === 'peer' && (h.id === activePeerA || h.id === activePeerB);
            const isDock = dockTargetId === h.id;
            const isSelected = panel?.kind === 'engine' && panel.id === h.id;
            const isDragging = draggingId === h.id;
            const dimByHover = Boolean(hoveredId && hoveredId !== h.id && !draggingId);
            const dimByMode = !hoveredId && !draggingId && ((mode === 'peer' && !isPeer) || (mode === 'master' && !isMaster && !isSub));
            const subIdx = activeSubIds.indexOf(h.id);

            let roleCls = 'hmc-role';
            let roleText = '';
            if (isDock) {
              roleCls += ' is-dock';
              roleText = '松手建立协作';
            } else if (isMaster) {
              roleCls += ' is-master';
              roleText = '★ 主 Agent';
            } else if (isSub) {
              roleCls += ' is-sub';
              roleText = `子 Agent · ${SUB_ROLE_TAGS[subIdx] ?? '任务'}`;
            } else if (isPeer) {
              roleCls += ' is-peer';
              roleText = h.id === activePeerA ? '协作 · A' : '协作 · B';
            }

            const subLine =
              st === 'approval'
                ? '待审批'
                : st === 'running'
                  ? '运行中'
                  : ready(h)
                    ? (h.version ? `v${h.version}` : '就绪')
                    : engineStatus(h);

            return (
              <div
                key={h.id}
                ref={(el) => {
                  if (el) nodeRefs.current.set(h.id, el);
                  else nodeRefs.current.delete(h.id);
                }}
                className={
                  `hmc-node${ring === 'outer' ? ' is-outer' : ''}${st === 'offline' ? ' is-offline' : ''}` +
                  `${isSelected ? ' is-selected' : ''}${isDragging ? ' is-dragging' : ''}` +
                  `${isMaster ? ' is-master' : ''}${isPeer ? ' is-peer' : ''}` +
                  `${isDock ? ' is-dock' : ''}${dimByHover || dimByMode ? ' is-dim' : ''}`
                }
                style={{ '--hmc-color': col.hex } as CSSProperties}
              >
                <div
                  className="hmc-hit"
                  role="button"
                  tabIndex={0}
                  aria-label={`${h.displayName}（${engineStatus(h)}），可拖拽或点击查看`}
                  onPointerEnter={() => { if (!dragRef.current.active) setHoveredId(h.id); }}
                  onPointerLeave={() => { if (!dragRef.current.active) setHoveredId(null); }}
                  onDoubleClick={(e) => {
                    e.stopPropagation();
                    app.go('engine-detail', h.id);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      setPanel({ kind: 'engine', id: h.id });
                    }
                  }}
                  onPointerDown={(e) => {
                    if (e.button !== 0) return;
                    e.stopPropagation();
                    e.currentTarget.setPointerCapture(e.pointerId);
                    const b = bodiesRef.current.get(h.id);
                    if (!b) return;
                    const rect = stageRef.current?.getBoundingClientRect();
                    if (rect) {
                      stageRectRef.current = { left: rect.left, top: rect.top, width: Math.max(460, rect.width), height: Math.max(360, rect.height) };
                    }
                    const px = e.clientX - stageRectRef.current.left;
                    const py = e.clientY - stageRectRef.current.top;
                    dragRef.current = {
                      active: true,
                      id: h.id,
                      offX: b.x - px,
                      offY: b.y - py,
                      downX: e.clientX,
                      downY: e.clientY,
                      moved: false,
                      prevX: b.x,
                      prevY: b.y,
                      prevT: performance.now(),
                    };
                    setDraggingId(h.id);
                    setHoveredId(null);
                  }}
                  onPointerMove={(e) => {
                    const d = dragRef.current;
                    if (!d.active || d.id !== h.id) return;
                    if (!d.moved && Math.hypot(e.clientX - d.downX, e.clientY - d.downY) > 4) d.moved = true;
                    const b = bodiesRef.current.get(h.id);
                    if (!b) return;
                    const { left, top, width, height } = stageRectRef.current;
                    const nx = Math.max(48, Math.min(width - 48, e.clientX - left + d.offX));
                    const ny = Math.max(62, Math.min(height - 68, e.clientY - top + d.offY));
                    const now = performance.now();
                    const dt = Math.max(0.008, (now - d.prevT) / 1000);
                    b.vx = b.vx * 0.25 + Math.max(-1200, Math.min(1200, (nx - d.prevX) / dt)) * 0.75;
                    b.vy = b.vy * 0.25 + Math.max(-1200, Math.min(1200, (ny - d.prevY) / dt)) * 0.75;
                    b.x = nx;
                    b.y = ny;
                    d.prevX = nx;
                    d.prevY = ny;
                    d.prevT = now;
                    const el = nodeRefs.current.get(h.id);
                    if (el) el.style.transform = `translate3d(${nx.toFixed(1)}px, ${ny.toFixed(1)}px, 0)`;
                  }}
                  onPointerUp={(e) => {
                    const d = dragRef.current;
                    if (!d.active || d.id !== h.id) return;
                    try { e.currentTarget.releasePointerCapture(e.pointerId); } catch { /* ignore */ }
                    const wasClick = !d.moved;
                    const dockId = liveRef.current.dockTargetId;
                    d.active = false;
                    d.id = null;
                    setDraggingId(null);
                    setDockTargetId(null);

                    if (wasClick) {
                      setPanel({ kind: 'engine', id: h.id });
                    } else if (dockId && ready(h)) {
                      triggerDockHandoff(h.id, dockId);
                      const b1 = bodiesRef.current.get(h.id);
                      const b2 = bodiesRef.current.get(dockId);
                      if (b1 && b2) {
                        const dx = b1.x - b2.x || 1;
                        const dy = b1.y - b2.y || 0;
                        const dist = Math.hypot(dx, dy) || 1;
                        b1.vx = (dx / dist) * 440;
                        b1.vy = (dy / dist) * 440;
                        b2.vx = -(dx / dist) * 300;
                        b2.vy = -(dy / dist) * 300;
                      }
                    }
                  }}
                  onPointerCancel={() => {
                    dragRef.current.active = false;
                    dragRef.current.id = null;
                    setDraggingId(null);
                    setDockTargetId(null);
                  }}
                >
                  <div className="hmc-puck">
                    <span className={roleCls}>{roleText}</span>
                    <span className="hmc-logo">
                      <EngineLogo kind={h.kind} id={h.id} size={ring === 'outer' ? 22 : 26} />
                    </span>
                    <span className={`hmc-jewel ${st}`} />
                  </div>
                  <div className="hmc-cap">
                    <span className="hmc-cap-name" title={h.displayName}>{h.displayName}</span>
                    <span className={`hmc-cap-sub ${st}`}>{subLine}</span>
                  </div>
                </div>
              </div>
            );
          })}
        </div>

        {/* Bottom Minimal Bar */}
        <div className="hmc-bottom">
          <span className="hmc-hint">拖拽引擎体验实时互斥 · 贴近两个就绪引擎可建立协作 · 双击进引擎设置</span>
          <div className="hmc-rep-group" role="group" aria-label="互斥力档位">
            {([
              [0.55, '柔和'],
              [1.15, '标准'],
              [2.1, '强磁'],
            ] as const).map(([val, label]) => (
              <button
                key={label}
                type="button"
                className={`hmc-rep-btn${repulsion === val ? ' is-on' : ''}`}
                onClick={() => setRepulsion(val)}
              >
                {label}
              </button>
            ))}
          </div>
        </div>
      </div>

      {/* Right Inline Inspector Panel (Control Core OR Selected Engine) */}
      {panel && (
        <aside className="hmc-panel" aria-label={panel.kind === 'hub' ? '中控编排配置' : '引擎快捷详情'}>
          {panel.kind === 'hub' ? (
            <>
              <div className="hmc-panel-head">
                <span className="hmc-crest" style={{ width: 36, height: 36, borderRadius: 10 }}>
                  <SailMark state={scene.state} />
                </span>
                <div className="fit">
                  <h3>HarnessMate 中控台</h3>
                  <div className="hmc-panel-sub">实时拓扑与多智能体编排预览</div>
                </div>
                <button type="button" className="iconbtn" aria-label="关闭面板" onClick={() => setPanel(null)}>
                  <Icon name="close" size={14} />
                </button>
              </div>
              <div className="hmc-panel-body">
                {mode === 'peer' && (
                  <div className="hmc-card">
                    <div className="hmc-card-t">
                      <span>双机协作通道</span>
                      <button
                        type="button"
                        className="text-btn"
                        onClick={() => {
                          setPeerTurn((n) => (n + 1) % PEER_TURNS.length);
                          if (peerAEngine) burstConduit('peer', 14, 1, colorForHarness(peerAEngine).rgb);
                        }}
                      >
                        下一轮 ▸
                      </button>
                    </div>
                    <label className="field">
                      协作引擎 A
                      <AtelierSelect value={activePeerA} onChange={(e) => setPeerA(e.target.value)}>
                        {engines.map((h) => (
                          <option key={h.id} value={h.id}>{h.displayName}（{engineStatus(h)}）</option>
                        ))}
                      </AtelierSelect>
                    </label>
                    <label className="field">
                      协作引擎 B
                      <AtelierSelect value={activePeerB} onChange={(e) => setPeerB(e.target.value)}>
                        {engines.filter((h) => h.id !== activePeerA).map((h) => (
                          <option key={h.id} value={h.id}>{h.displayName}（{engineStatus(h)}）</option>
                        ))}
                      </AtelierSelect>
                    </label>
                  </div>
                )}

                {mode === 'master' && (
                  <div className="hmc-card">
                    <div className="hmc-card-t">
                      <span>主从编排拓扑</span>
                      <button
                        type="button"
                        className="text-btn"
                        onClick={() => setMasterPhase((p) => (p === 'dispatch' ? 'return' : 'dispatch'))}
                      >
                        {masterPhase === 'dispatch' ? '切回流汇总' : '切下发任务'}
                      </button>
                    </div>
                    <label className="field">
                      主 Agent
                      <AtelierSelect
                        value={activeMasterId}
                        onChange={(e) => {
                          const nextM = e.target.value;
                          setMasterId(nextM);
                          setSubIds((prev) => prev.filter((id) => id !== nextM));
                        }}
                      >
                        {engines.map((h) => (
                          <option key={h.id} value={h.id}>{h.displayName}（{engineStatus(h)}）</option>
                        ))}
                      </AtelierSelect>
                    </label>
                    <div className="field">
                      <span>并发子 Agent（最多 4 个）</span>
                      <div className="hmc-sub-grid">
                        {engines.filter((h) => h.id !== activeMasterId).map((h) => {
                          const on = activeSubIds.includes(h.id);
                          return (
                            <button
                              key={h.id}
                              type="button"
                              className={`hmc-sub-pill${on ? ' is-on' : ''}`}
                              onClick={() => {
                                setSubIds((prev) => {
                                  const base = prev.length ? prev : activeSubIds;
                                  if (base.includes(h.id)) return base.length > 1 ? base.filter((x) => x !== h.id) : base;
                                  return [...base.slice(0, 3), h.id];
                                });
                              }}
                            >
                              {h.displayName}
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  </div>
                )}

                <div className="hmc-card">
                  <div className="hmc-card-t"><span>全局状态</span></div>
                  <div className="hmc-kv">
                    <div><span>已就绪引擎</span><strong>{totalReady} / {allEngines.length}</strong></div>
                    <div><span>活跃运行中</span><strong>{runningCount}</strong></div>
                  </div>
                </div>
              </div>
              <div className="hmc-panel-foot">
                <button type="button" className="btn" onClick={() => app.go('tool-detail', 'arena')}>多引擎对比</button>
                <button type="button" className="btn primary" onClick={() => app.go('parallel')}>打开并行工作台</button>
              </div>
            </>
          ) : selectedEngine ? (
            <>
              <div className="hmc-panel-head">
                <EngineLogo kind={selectedEngine.kind} id={selectedEngine.id} size={24} />
                <div className="fit">
                  <h3>{selectedEngine.displayName}</h3>
                  <div className="hmc-panel-sub">
                    {selectedEngine.protocolLabel || getCliEngineProfile(selectedEngine)?.protocolSummary || engineStatus(selectedEngine)}
                  </div>
                </div>
                <button type="button" className="iconbtn" aria-label="关闭面板" onClick={() => setPanel(null)}>
                  <Icon name="close" size={14} />
                </button>
              </div>
              <div className="hmc-panel-body">
                <div className="hmc-card">
                  <div className="hmc-card-t">
                    <span>探测摘要</span>
                    <span className={`badge ${ready(selectedEngine) ? 'good' : 'warn'}`}>{engineStatus(selectedEngine)}</span>
                  </div>
                  <div className="hmc-kv">
                    <div><span>CLI 版本</span><strong>{selectedEngine.version ? `v${selectedEngine.version}` : '未提供'}</strong></div>
                    <div><span>模型数</span><strong>{selectedEngine.models.length}</strong></div>
                    <div><span>默认模型</span><strong title={defaultModelName(selectedEngine)}>{defaultModelName(selectedEngine)}</strong></div>
                    <div><span>活跃会话</span><strong>{selectedSessions.length}</strong></div>
                  </div>
                </div>

                {selectedSessions.length > 0 && (
                  <div className="hmc-card">
                    <div className="hmc-card-t"><span>关联会话</span></div>
                    {selectedSessions.slice(0, 4).map((sess) => (
                      <button key={sess.id} type="button" className="hmc-sess-btn" onClick={() => app.openSession(sess.id)}>
                        <span className="fit" style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{sess.title}</span>
                        <Icon name="chevron" size={12} />
                      </button>
                    ))}
                  </div>
                )}

                {selectedEngine.healthMessage && (
                  <div className="hmc-card">
                    <div className="hmc-card-t"><span>状态说明</span></div>
                    <p style={{ fontSize: 11.5, color: 'var(--muted)', lineHeight: 1.5 }}>{selectedEngine.healthMessage}</p>
                  </div>
                )}
              </div>
              <div className="hmc-panel-foot">
                <button
                  type="button"
                  className="btn"
                  onClick={() => {
                    setMasterId(selectedEngine.id);
                    setSubIds((prev) => prev.filter((id) => id !== selectedEngine.id));
                    switchMode('master');
                    setPanel({ kind: 'hub' });
                  }}
                >
                  设为主 Agent
                </button>
                <button type="button" className="btn primary" onClick={() => app.go('engine-detail', selectedEngine.id)}>
                  引擎设置
                </button>
              </div>
            </>
          ) : null}
        </aside>
      )}
    </section>
  );
}

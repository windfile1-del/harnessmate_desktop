import type {
  HarnessInfo,
  OrchestratorBoardResponse,
  Session,
  SubagentRunRecord,
} from '@harnessmate/protocol';
import { useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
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

type ViewScope = 'live' | 'active' | 'collab';
type NodeStatus = 'running' | 'approval' | 'ready' | 'error' | 'offline';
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

interface Ripple {
  x: number;
  y: number;
  r: number;
  maxR: number;
  a: number;
  rgb: string;
}

/** Real orchestration or cross-engine handoff edge derived strictly from live daemon data. */
interface RealCollabLink {
  key: string;
  kind: 'subagent' | 'handoff';
  fromEngineId: string;
  toEngineId: string;
  badge: string;
  label: string;
  statusText: string;
  state: 'running' | 'approval' | 'completed' | 'failed' | 'idle';
  direction: 1 | -1; // 1: from -> to (dispatch), -1: to -> from (completed return)
  sessionId: string;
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

const SUBAGENT_STATUS_ZH: Record<SubagentRunRecord['status'], string> = {
  queued: '排队中',
  running: '执行中',
  awaiting_approval: '待审批',
  completed: '已完成',
  failed: '失败',
  stopped: '已停止',
};

const RECENT_SUBAGENT_WINDOW_MS = 10 * 60 * 1000;
const SUBAGENT_POLL_MS = 4000;

function colorForHarness(h: Pick<HarnessInfo, 'kind' | 'id'>): { hex: string; rgb: string } {
  const tone = getCliEngineVisual(h.kind, h.id).toneClass;
  return TONE_COLOR[tone] ?? { hex: '#106c59', rgb: '16,108,89' };
}

function defaultModelName(h: HarnessInfo): string {
  const matched = h.models.find((m) => m.id === h.defaultModelId || m.isDefault)?.displayName;
  if (matched) return matched;
  return h.defaultModelId ? formatCliModelFallbackLabel(h.defaultModelId) : '引擎默认';
}

function resolveHarnessIdForRef(refId: string | null | undefined, harnesses: readonly HarnessInfo[]): string | null {
  if (!refId) return null;
  const exact = harnesses.find((h) => h.id === refId || h.instanceId === refId);
  if (exact) return exact.id;
  const byProvider = harnesses.find((h) => h.providerInstanceId === refId);
  return byProvider ? byProvider.id : null;
}

function resolveHarnessIdForSession(s: Session, harnesses: readonly HarnessInfo[]): string | null {
  const exact = harnesses.find((h) => h.id === s.harnessId || h.instanceId === s.harnessId);
  if (exact) return exact.id;
  if (s.driverProviderInstanceId) {
    const byProvider = harnesses.find(
      (h) => h.providerInstanceId === s.driverProviderInstanceId && h.kind === s.harnessKind,
    );
    if (byProvider) return byProvider.id;
  }
  const byKind = harnesses.find((h) => h.kind === s.harnessKind);
  return byKind ? byKind.id : null;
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
  const sway = Math.sin(tSec * 0.8 + phase) * 6;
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
  const [scope, setScope] = useState<ViewScope>('live');
  const [repulsion, setRepulsion] = useState(1.15);
  const [expanded, setExpanded] = useState(false);
  const [probing, setProbing] = useState(false);
  const [panel, setPanel] = useState<PanelKind>(null);
  const [hoveredId, setHoveredId] = useState<string | null>(null);
  const [draggingId, setDraggingId] = useState<string | null>(null);
  const [boardsByParent, setBoardsByParent] = useState<Record<string, OrchestratorBoardResponse>>({});

  const activeSessions = useMemo(
    () => app.sessions.filter((s) => s.status !== 'archived'),
    [app.sessions],
  );

  // Accurate per-harness session mapping (supports id / instanceId / driverProviderInstanceId)
  const sessionsByHarness = useMemo(() => {
    const map = new Map<string, Session[]>();
    for (const s of activeSessions) {
      const hid = resolveHarnessIdForSession(s, allEngines);
      if (!hid) continue;
      const list = map.get(hid);
      if (list) list.push(s);
      else map.set(hid, [s]);
    }
    return map;
  }, [activeSessions, allEngines]);

  // Identify candidate parent sessions that may have real orchestrator subagent runs
  const candidateParentIds = useMemo(() => {
    const parentReferenced = new Set<string>();
    for (const s of activeSessions) {
      if (s.parentSessionId) parentReferenced.add(s.parentSessionId);
    }
    const candidates = activeSessions
      .filter(
        (s) =>
          s.status === 'running' ||
          s.status === 'awaiting_approval' ||
          s.id === app.session?.id ||
          parentReferenced.has(s.id),
      )
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, 6)
      .map((s) => s.id);
    return candidates;
  }, [activeSessions, app.session?.id]);

  const candidateKey = candidateParentIds.join(',');

  // Poll real subagent orchestrator boards for active/parent sessions (no mock data!)
  useEffect(() => {
    if (!app.connected || candidateParentIds.length === 0) {
      setBoardsByParent({});
      return;
    }
    let stopped = false;
    const ctrl = new AbortController();

    const fetchBoards = async () => {
      const results = await Promise.allSettled(
        candidateParentIds.map(async (sid) => {
          const board = await app.api.get<OrchestratorBoardResponse>(
            `/api/v1/sessions/${encodeURIComponent(sid)}/subagents`,
            ctrl.signal,
          );
          return [sid, board] as const;
        }),
      );
      if (stopped || ctrl.signal.aborted) return;
      const next: Record<string, OrchestratorBoardResponse> = {};
      for (const res of results) {
        if (res.status === 'fulfilled' && res.value[1]?.enabled) {
          next[res.value[0]] = res.value[1];
        }
      }
      setBoardsByParent(next);
    };

    void fetchBoards();
    const timer = window.setInterval(() => {
      void fetchBoards();
    }, SUBAGENT_POLL_MS);

    return () => {
      stopped = true;
      ctrl.abort();
      window.clearInterval(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [app.connected, app.api, candidateKey]);

  // Real subagent records mapped onto visible engines
  const visibleIds = useMemo(() => new Set(engines.map((h) => h.id)), [engines]);

  const { collabLinks, masterIds, subIds, peerIds, activeSubagentCount } = useMemo(() => {
    const links: RealCollabLink[] = [];
    const seenKeys = new Set<string>();
    const masters = new Set<string>();
    const subs = new Set<string>();
    const peers = new Set<string>();
    let liveSubs = 0;
    const nowMs = Date.now();
    const coveredChildSessionIds = new Set<string>();

    // 1. Real orchestrator subagent records from /api/v1/sessions/:id/subagents
    for (const board of Object.values(boardsByParent)) {
      const parentSess = activeSessions.find((s) => s.id === board.parentSessionId);
      const fromId = parentSess ? resolveHarnessIdForSession(parentSess, allEngines) : null;
      if (!fromId || !visibleIds.has(fromId)) continue;

      for (const sub of board.subagents) {
        const isLive = sub.status === 'queued' || sub.status === 'running' || sub.status === 'awaiting_approval';
        const isRecent = Boolean(sub.finishedAt && nowMs - sub.finishedAt <= RECENT_SUBAGENT_WINDOW_MS);
        if (!isLive && !isRecent) continue;

        const childSess = activeSessions.find((s) => s.id === sub.childSessionId);
        const toId =
          resolveHarnessIdForRef(sub.targetInstanceId, allEngines) ??
          (childSess ? resolveHarnessIdForSession(childSess, allEngines) : null);

        if (isLive) liveSubs += 1;
        if (!toId || !visibleIds.has(toId) || toId === fromId) continue;

        coveredChildSessionIds.add(sub.childSessionId);
        const key = `sub:${sub.subagentId}`;
        if (seenKeys.has(key)) continue;
        seenKeys.add(key);

        masters.add(fromId);
        subs.add(toId);
        const state: RealCollabLink['state'] =
          sub.status === 'awaiting_approval'
            ? 'approval'
            : sub.status === 'running' || sub.status === 'queued'
              ? 'running'
              : sub.status === 'completed'
                ? 'completed'
                : 'failed';
        links.push({
          key,
          kind: 'subagent',
          fromEngineId: fromId,
          toEngineId: toId,
          badge: sub.status === 'completed' ? '子代理回流' : '子代理',
          label: sub.roleTitle || childSess?.title || '子任务',
          statusText: SUBAGENT_STATUS_ZH[sub.status] ?? sub.status,
          state,
          direction: sub.status === 'completed' ? -1 : 1,
          sessionId: sub.childSessionId,
        });
      }
    }

    // 2. Fallback: real parentSessionId relationships directly on active sessions
    for (const child of activeSessions) {
      if (!child.parentSessionId || coveredChildSessionIds.has(child.id)) continue;
      const isLive = child.status === 'running' || child.status === 'awaiting_approval' || child.pendingApprovalCount > 0;
      if (!isLive) continue;
      const parent = activeSessions.find((s) => s.id === child.parentSessionId);
      if (!parent) continue;
      const fromId = resolveHarnessIdForSession(parent, allEngines);
      const toId = resolveHarnessIdForSession(child, allEngines);
      if (!fromId || !toId || fromId === toId || !visibleIds.has(fromId) || !visibleIds.has(toId)) continue;

      const key = `child:${child.id}`;
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
      masters.add(fromId);
      subs.add(toId);
      liveSubs += 1;
      const awaiting = child.status === 'awaiting_approval' || child.pendingApprovalCount > 0;
      links.push({
        key,
        kind: 'subagent',
        fromEngineId: fromId,
        toEngineId: toId,
        badge: '子会话',
        label: child.title,
        statusText: awaiting ? '待审批' : '执行中',
        state: awaiting ? 'approval' : 'running',
        direction: 1,
        sessionId: child.id,
      });
    }

    // 3. Real cross-engine handoff / collaboration sessions (participatingHarnesses.length >= 2)
    for (const s of activeSessions) {
      if (coveredChildSessionIds.has(s.id)) continue;
      const participants = (s.participatingHarnesses ?? [])
        .map((ref) => resolveHarnessIdForRef(ref, allEngines))
        .filter((hid): hid is string => Boolean(hid && visibleIds.has(hid)));
      const uniqueParticipants = [...new Set(participants)];
      const currentHid = resolveHarnessIdForSession(s, allEngines);
      if (!currentHid || !visibleIds.has(currentHid)) continue;
      const otherHid = [...uniqueParticipants].reverse().find((hid) => hid !== currentHid);
      if (!otherHid) continue;

      const isLive = s.status === 'running' || s.status === 'awaiting_approval' || s.pendingApprovalCount > 0;
      // Show active handoffs always; show idle cross-engine sessions in 'collab' scope
      if (!isLive && scope !== 'collab') continue;

      const pairKey = `hf:${[otherHid, currentHid].sort().join('<>')}:${s.id}`;
      if (seenKeys.has(pairKey)) continue;
      seenKeys.add(pairKey);
      peers.add(otherHid);
      peers.add(currentHid);

      const awaiting = s.status === 'awaiting_approval' || s.pendingApprovalCount > 0;
      links.push({
        key: pairKey,
        kind: 'handoff',
        fromEngineId: otherHid,
        toEngineId: currentHid,
        badge: isLive ? '跨引擎协同' : '已接力',
        label: s.title,
        statusText: awaiting ? '待审批' : s.status === 'running' ? '运行中' : '空闲',
        state: awaiting ? 'approval' : s.status === 'running' ? 'running' : 'idle',
        direction: 1,
        sessionId: s.id,
      });
    }

    return {
      collabLinks: links.slice(0, 6),
      masterIds: masters,
      subIds: subs,
      peerIds: peers,
      activeSubagentCount: liveSubs,
    };
  }, [boardsByParent, activeSessions, allEngines, visibleIds, scope]);

  // Real runtime status per engine (combining harness health + real sessions + real subagents)
  const statusById = useMemo(() => {
    const map = new Map<string, NodeStatus>();
    for (const h of engines) {
      const list = sessionsByHarness.get(h.id) ?? [];
      const subLinksForNode = collabLinks.filter((l) => l.toEngineId === h.id && l.kind === 'subagent');
      if (
        list.some((s) => s.status === 'awaiting_approval' || s.pendingApprovalCount > 0) ||
        subLinksForNode.some((l) => l.state === 'approval')
      ) {
        map.set(h.id, 'approval');
      } else if (
        list.some((s) => s.status === 'running') ||
        subLinksForNode.some((l) => l.state === 'running')
      ) {
        map.set(h.id, 'running');
      } else if (h.health === 'degraded') {
        map.set(h.id, 'error');
      } else if (ready(h)) {
        map.set(h.id, 'ready');
      } else {
        map.set(h.id, 'offline');
      }
    }
    return map;
  }, [engines, sessionsByHarness, collabLinks]);

  const scene = useMemo(() => sceneFor(app), [app]);
  const runningEnginesCount = useMemo(
    () => [...statusById.values()].filter((st) => st === 'running').length,
    [statusById],
  );
  const approvalEnginesCount = useMemo(
    () => [...statusById.values()].filter((st) => st === 'approval').length,
    [statusById],
  );
  const runningSessions = useMemo(
    () => activeSessions.filter((s) => s.status === 'running' || s.status === 'awaiting_approval' || s.pendingApprovalCount > 0),
    [activeSessions],
  );
  const totalReady = useMemo(() => allEngines.filter(ready).length, [allEngines]);

  // Refs for 60/120fps physics & canvas
  const stageRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const nodeRefs = useRef<Map<string, HTMLDivElement>>(new Map());
  const linkPillRefs = useRef<(HTMLButtonElement | null)[]>([null, null, null, null, null, null]);

  const bodiesRef = useRef<Map<string, Body>>(new Map());
  const conduitsRef = useRef<Map<string, Conduit>>(new Map());
  const particlesRef = useRef<StreamParticle[]>([]);
  const sparksRef = useRef<Spark[]>([]);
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

  const liveRef = useRef({
    engines,
    statusById,
    collabLinks,
    masterIds,
    subIds,
    peerIds,
    scope,
    repulsion,
    tone: app.tone,
    reducedMotion: app.reducedMotion,
    hoveredId,
    draggingId,
    selectedId: panel?.kind === 'engine' ? panel.id : null,
    probing,
  });
  liveRef.current = {
    engines,
    statusById,
    collabLinks,
    masterIds,
    subIds,
    peerIds,
    scope,
    repulsion,
    tone: app.tone,
    reducedMotion: app.reducedMotion,
    hoveredId,
    draggingId,
    selectedId: panel?.kind === 'engine' ? panel.id : null,
    probing,
  };

  // Ring layout: up to 6 ready (or first 6) on inner ring; rest on outer ring
  const readyCountInView = useMemo(() => engines.filter(ready).length, [engines]);
  const ringById = useMemo(() => {
    const map = new Map<string, 'inner' | 'outer'>();
    const useTwo = engines.length > 7;
    if (!useTwo) {
      engines.forEach((h) => map.set(h.id, 'inner'));
    } else {
      const innerMax = Math.min(6, Math.max(4, readyCountInView));
      engines.forEach((h, i) => map.set(h.id, i < innerMax ? 'inner' : 'outer'));
    }
    return map;
  }, [engines, readyCountInView]);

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

    const innerMax = Math.min(6, Math.max(4, list.filter(ready).length));
    const innerItems = twoRings ? list.slice(0, innerMax) : list;
    const outerItems = twoRings ? list.slice(innerMax) : [];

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

  // Main 60/120fps Physics + Real-State Optical Fiber + Particle Flow Loop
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
        speed: opts?.speed ?? 0.28 + Math.random() * 0.24,
        size: opts?.size ?? 1.6 + Math.random() * 1.65,
        spread: opts?.spread ?? 4 + Math.random() * 10,
        phase: Math.random() * Math.PI * 2,
        rgb,
        alpha: opts?.alpha ?? 0.72 + Math.random() * 0.28,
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

      // 3. Commit node transforms
      for (let i = 0; i < n; i++) {
        const h = vis[i]!;
        const b = visBodies[i]!;
        const nodeEl = nodeRefs.current.get(h.id);
        if (nodeEl) {
          nodeEl.style.transform = `translate3d(${b.x.toFixed(1)}px, ${b.y.toFixed(1)}px, 0)`;
        }
      }

      // 4. Render Real-State Optical Conduits, Active-Only Light Waves & Particles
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
          const d = Math.hypot(a.x - b.x, a.y - b.y);
          const thresh = a.r + b.r + 74;
          if (d >= thresh) continue;
          const cl = Math.max(0, Math.min(1, 1 - (d - (a.r + b.r + 10)) / 64));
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

      // Organic Curved Conduits: HarnessMate Control Core -> Each CLI Engine
      // STRICT TRUTH: Only engines actually running / awaiting_approval / probing emit light waves & particles!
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

        const isLiveActive = st === 'running' || st === 'approval';
        const sway = s.reducedMotion ? 0 : Math.sin(t * 0.65 + b.phase) * (isLiveActive ? 12 : 6);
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
        const isMaster = s.masterIds.has(h.id);
        const isInCollab = isMaster || s.subIds.has(h.id) || s.peerIds.has(h.id);
        const isDimmedByScope =
          (s.scope === 'active' && !isLiveActive) ||
          (s.scope === 'collab' && !isInCollab);

        // Soft optical sheath ONLY for genuinely live / probing / focused engines
        if (!isOff && (isLiveActive || s.probing || isFocus)) {
          const sheathRgb = st === 'approval' ? '217,119,6' : isMaster ? '16,108,89' : col.rgb;
          const breath = 0.78 + 0.22 * Math.sin(t * 2 + b.phase);
          ctx.beginPath();
          ctx.moveTo(c.p0x, c.p0y);
          ctx.bezierCurveTo(c.c1x, c.c1y, c.c2x, c.c2y, c.p3x, c.p3y);
          ctx.strokeStyle = `rgba(${sheathRgb}, ${(breath * (dark ? 0.19 : 0.11)).toFixed(3)})`;
          ctx.lineWidth = isLiveActive ? 6.5 : 4.5;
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
        } else if (isLiveActive) {
          const liveRgb = st === 'approval' ? '217,119,6' : col.rgb;
          const g = ctx.createLinearGradient(cx, cy, b.x, b.y);
          g.addColorStop(0, dark ? 'rgba(136,217,186,0.72)' : 'rgba(16,108,89,0.62)');
          g.addColorStop(1, `rgba(${liveRgb}, 0.9)`);
          ctx.strokeStyle = g;
          ctx.lineWidth = 2;
        } else if (isFocus) {
          const g = ctx.createLinearGradient(cx, cy, b.x, b.y);
          g.addColorStop(0, `rgba(${col.rgb}, 0.22)`);
          g.addColorStop(1, `rgba(${col.rgb}, ${dark ? 0.8 : 0.65})`);
          ctx.strokeStyle = g;
          ctx.lineWidth = 1.6;
        } else if (isDimmedByScope || (s.hoveredId && !dragRef.current.active)) {
          ctx.strokeStyle = `rgba(${ink}, ${dark ? 0.04 : 0.032})`;
          ctx.lineWidth = 1;
        } else if (isOff) {
          ctx.strokeStyle = `rgba(${ink}, ${dark ? 0.055 : 0.05})`;
          ctx.lineWidth = 1;
          ctx.setLineDash([2.5, 5.5]);
        } else if (st === 'error') {
          ctx.strokeStyle = dark ? 'rgba(255,192,202,0.45)' : 'rgba(162,57,76,0.38)';
          ctx.lineWidth = 1.25;
          ctx.setLineDash([4, 4]);
        } else {
          // Idle ready engine: crisp calm static line (NO fake running light waves!)
          const g = ctx.createLinearGradient(cx, cy, b.x, b.y);
          g.addColorStop(0, `rgba(${ink}, ${dark ? 0.09 : 0.07})`);
          g.addColorStop(1, `rgba(${col.rgb}, ${dark ? 0.28 : 0.2})`);
          ctx.strokeStyle = g;
          ctx.lineWidth = 1.15;
        }
        ctx.stroke();
        ctx.setLineDash([]);

        // Emit traveling light wave + particle flow ONLY when genuinely active (running / awaiting_approval / probing)
        if (!s.reducedMotion) {
          if (st === 'running') {
            const raw = ((t * 0.44 + i * 0.29) % 1.3) - 0.15;
            drawLightWave(c, 1 - raw, 0.16, col.rgb, 0.92, 1.9, dark);
            if (Math.random() < dt * 11) {
              spawnParticle(cid, -1, col.rgb, { speed: 0.34 + Math.random() * 0.22, spread: 7 });
            }
          } else if (st === 'approval') {
            const raw = ((t * 0.52 + i * 0.23) % 1.3) - 0.15;
            drawLightWave(c, raw, 0.16, '217,119,6', 0.92, 1.9, dark);
            if (Math.random() < dt * 9) {
              spawnParticle(cid, 1, '217,119,6', { speed: 0.34 + Math.random() * 0.18, spread: 6 });
            }
          } else if (s.probing) {
            const raw = ((t * 0.72 + i * 0.17) % 1.25) - 0.12;
            drawLightWave(c, raw, 0.14, '16,108,89', 0.75, 1.5, dark);
          }
        }
      }

      // 5. Real Multi-Agent Collaboration / Subagent Orchestration Arcs (ONLY when real links exist!)
      const activeLinks = s.collabLinks;
      activeLinks.forEach((link, idx) => {
        const ef = vis.find((h) => h.id === link.fromEngineId);
        const et = vis.find((h) => h.id === link.toEngineId);
        const bf = bodiesRef.current.get(link.fromEngineId);
        const bt = bodiesRef.current.get(link.toEngineId);
        const pill = linkPillRefs.current[idx];
        if (!ef || !et || !bf || !bt) {
          if (pill) pill.style.display = 'none';
          return;
        }

        const c = makeArcBetween(bf.x, bf.y, bt.x, bt.y, cx, cy, 0.32 + (idx % 3) * 0.05, s.reducedMotion ? 0 : t, idx * 1.3);
        const cid = `collab:${link.key}`;
        conduitsRef.current.set(cid, c);

        const colF = colorForHarness(ef);
        const colT = colorForHarness(et);
        const isLiveLink = link.state === 'running' || link.state === 'approval';
        const flowRgb =
          link.state === 'approval'
            ? '217,119,6'
            : link.state === 'completed'
              ? '18,116,86'
              : link.state === 'failed'
                ? '162,57,76'
                : colF.rgb;

        if (isLiveLink) {
          const pulse = 0.74 + 0.26 * Math.sin(t * 2.3 + idx);
          ctx.beginPath();
          ctx.moveTo(c.p0x, c.p0y);
          ctx.bezierCurveTo(c.c1x, c.c1y, c.c2x, c.c2y, c.p3x, c.p3y);
          ctx.strokeStyle = `rgba(${flowRgb}, ${(pulse * (dark ? 0.22 : 0.13)).toFixed(3)})`;
          ctx.lineWidth = 8.5;
          ctx.stroke();
        }

        const grad = ctx.createLinearGradient(bf.x, bf.y, bt.x, bt.y);
        grad.addColorStop(0, `rgba(${colF.rgb}, ${isLiveLink ? 0.9 : 0.45})`);
        grad.addColorStop(1, `rgba(${colT.rgb}, ${isLiveLink ? 0.9 : 0.45})`);

        ctx.beginPath();
        ctx.moveTo(c.p0x, c.p0y);
        ctx.bezierCurveTo(c.c1x, c.c1y, c.c2x, c.c2y, c.p3x, c.p3y);
        ctx.strokeStyle = grad;
        ctx.lineWidth = isLiveLink ? 2.1 : 1.3;
        if (!isLiveLink) ctx.setLineDash([4, 5]);
        ctx.stroke();
        ctx.setLineDash([]);

        if (!s.reducedMotion && isLiveLink) {
          const raw = ((t * 0.52 + idx * 0.31) % 1.26) - 0.13;
          drawLightWave(c, link.direction > 0 ? raw : 1 - raw, 0.16, flowRgb, 0.95, 2.1, dark);
          if (Math.random() < dt * 14) {
            spawnParticle(cid, link.direction, flowRgb, {
              speed: 0.36 + Math.random() * 0.24,
              size: 1.7 + Math.random() * 1.6,
              spread: 6 + Math.random() * 9,
              alpha: 0.9,
            });
          }
        }

        if (pill) {
          const mid = cubicPt(c, 0.5);
          const px = Math.max(120, Math.min(width - 120, mid.x));
          const py = Math.max(60, Math.min(height - 62, mid.y));
          pill.style.display = 'inline-flex';
          pill.style.transform = `translate3d(${px.toFixed(1)}px, ${py.toFixed(1)}px, 0) translate(-50%, -50%)`;
        }
      });

      linkPillRefs.current.forEach((pill, idx) => {
        if (pill && idx >= activeLinks.length) pill.style.display = 'none';
      });

      // 6. Render Active Particle Streams & Arrival Sparks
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
          if (p.isBurst || p.size > 2.5) {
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

      // 7. Ripples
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

  const hubSubtitle = !app.connected
    ? '本地守护服务未连接'
    : activeSubagentCount > 0
      ? `${activeSubagentCount} 路子代理正在编排运行`
      : approvalEnginesCount > 0
        ? `${approvalEnginesCount} 个引擎等待审批确认`
        : runningEnginesCount > 0
          ? `${runningEnginesCount} 个引擎正在执行任务`
          : scope === 'collab' && collabLinks.length === 0
            ? '当前无运行中的跨引擎编排'
            : `${totalReady}/${allEngines.length} 就绪 · 当前全部空闲`;

  const selectedEngine = panel?.kind === 'engine' ? engines.find((h) => h.id === panel.id) : undefined;
  const selectedSessions = selectedEngine ? (sessionsByHarness.get(selectedEngine.id) ?? []) : [];

  return (
    <section
      className={`hm-constellation${panel ? ' has-panel' : ''}${expanded ? ' is-expanded' : ''}`}
      aria-label="HarnessMate CLI 引擎实时拓扑中控"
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
              实时拓扑 · {engines.length} 引擎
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

          <div className="hmc-modes" role="tablist" aria-label="拓扑过滤视图">
            {([
              ['live', '实时全部'],
              ['active', `运行 ${runningEnginesCount + approvalEnginesCount}`],
              ['collab', `协同 ${collabLinks.length}`],
            ] as const).map(([key, label]) => (
              <button
                key={key}
                type="button"
                role="tab"
                aria-selected={scope === key}
                className={`hmc-mode-btn${scope === key ? ' is-on' : ''}`}
                onClick={() => setScope(key)}
              >
                {label}
              </button>
            ))}
          </div>

          <div className="hmc-hub-foot">
            <button type="button" onClick={() => (runningEnginesCount > 0 ? setPanel({ kind: 'hub' }) : app.go('parallel'))}>
              <span className="hmc-dot" style={{ background: runningEnginesCount > 0 ? '#0284c7' : app.connected ? 'var(--good)' : 'var(--bad)' }} />
              {runningEnginesCount > 0 ? `${runningEnginesCount} 运行` : `${totalReady}/${allEngines.length} 就绪`}
            </button>
            <button type="button" onClick={() => (approvalEnginesCount > 0 ? app.go('approval') : setPanel({ kind: 'hub' }))}>
              <span className="hmc-dot" style={{ background: approvalEnginesCount > 0 ? 'var(--warning)' : 'var(--accent)' }} />
              {approvalEnginesCount > 0 ? `${approvalEnginesCount} 待审` : '运行总览 ▸'}
            </button>
          </div>
        </div>

        {/* Real On-Line Collaboration / Subagent Status Pills (rendered ONLY when real links exist) */}
        <div className="hmc-line-pills">
          {[0, 1, 2, 3, 4, 5].map((idx) => {
            const link = collabLinks[idx];
            return (
              <button
                key={idx}
                ref={(el) => { linkPillRefs.current[idx] = el; }}
                type="button"
                className={`hmc-line-pill${link?.kind === 'handoff' ? ' is-peer' : ''}`}
                title={link ? `点击打开会话：${link.label}` : undefined}
                onClick={(e) => {
                  e.stopPropagation();
                  if (link) app.openSession(link.sessionId);
                }}
              >
                {link && (
                  <>
                    <span className="hmc-lp-dir">{link.badge}</span>
                    <span className="hmc-lp-msg">{link.label}</span>
                    <span
                      className={`hmc-lp-prog${
                        link.state === 'completed' ? ' is-done' : link.state === 'approval' ? ' is-wait' : ''
                      }`}
                    >
                      {link.statusText}
                    </span>
                  </>
                )}
              </button>
            );
          })}
        </div>

        {/* Draggable Real Engine Nodes */}
        <div className="hmc-nodes">
          {engines.map((h) => {
            const st = statusById.get(h.id) ?? 'offline';
            const col = colorForHarness(h);
            const ring = ringById.get(h.id) ?? 'inner';
            const list = sessionsByHarness.get(h.id) ?? [];
            const runningOnNode = list.filter((s) => s.status === 'running').length;
            const approvalOnNode = list.filter((s) => s.status === 'awaiting_approval' || s.pendingApprovalCount > 0).length;

            const isMaster = masterIds.has(h.id);
            const isSub = subIds.has(h.id);
            const isPeer = peerIds.has(h.id);
            const isSelected = panel?.kind === 'engine' && panel.id === h.id;
            const isDragging = draggingId === h.id;
            const isLiveNode = st === 'running' || st === 'approval';
            const dimByHover = Boolean(hoveredId && hoveredId !== h.id && !draggingId);
            const dimByScope =
              !hoveredId &&
              !draggingId &&
              ((scope === 'active' && !isLiveNode) ||
                (scope === 'collab' && !isMaster && !isSub && !isPeer));

            let roleCls = 'hmc-role';
            let roleText = '';
            if (isMaster) {
              roleCls += ' is-master';
              roleText = '★ 主控会话';
            } else if (isSub) {
              roleCls += ' is-sub';
              roleText = '子代理';
            } else if (isPeer) {
              roleCls += ' is-peer';
              roleText = '跨引擎协同';
            }

            const subLine =
              st === 'approval'
                ? `${approvalOnNode || 1} 待审批`
                : st === 'running'
                  ? `${runningOnNode || 1} 运行中`
                  : st === 'error'
                    ? engineStatus(h)
                    : ready(h)
                      ? (list.length > 0 ? `空闲 · ${list.length} 会话` : h.version ? `v${h.version}` : '就绪')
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
                  `${dimByHover || dimByScope ? ' is-dim' : ''}`
                }
                style={{ '--hmc-color': col.hex } as CSSProperties}
              >
                <div
                  className="hmc-hit"
                  role="button"
                  tabIndex={0}
                  aria-label={`${h.displayName}（${subLine}），可拖拽或点击查看`}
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
                    d.active = false;
                    d.id = null;
                    setDraggingId(null);
                    if (wasClick) setPanel({ kind: 'engine', id: h.id });
                  }}
                  onPointerCancel={() => {
                    dragRef.current.active = false;
                    dragRef.current.id = null;
                    setDraggingId(null);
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
          <span className="hmc-hint">仅展示真实 CLI 运行态 · 拖拽节点体验物理互斥 · 双击进入引擎设置</span>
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

      {/* Right Inline Inspector Panel (Real Runtime Overview OR Selected Engine) */}
      {panel && (
        <aside className="hmc-panel" aria-label={panel.kind === 'hub' ? '中控运行总览' : '引擎实时详情'}>
          {panel.kind === 'hub' ? (
            <>
              <div className="hmc-panel-head">
                <span className="hmc-crest" style={{ width: 36, height: 36, borderRadius: 10 }}>
                  <SailMark state={scene.state} />
                </span>
                <div className="fit">
                  <h3>HarnessMate 中控总览</h3>
                  <div className="hmc-panel-sub">{hubSubtitle}</div>
                </div>
                <button type="button" className="iconbtn" aria-label="关闭面板" onClick={() => setPanel(null)}>
                  <Icon name="close" size={14} />
                </button>
              </div>
              <div className="hmc-panel-body">
                <div className="hmc-card">
                  <div className="hmc-card-t"><span>实时汇总</span></div>
                  <div className="hmc-kv">
                    <div><span>已就绪引擎</span><strong>{totalReady} / {allEngines.length}</strong></div>
                    <div><span>执行中引擎</span><strong>{runningEnginesCount}</strong></div>
                    <div><span>待审批引擎</span><strong>{approvalEnginesCount}</strong></div>
                    <div><span>多引擎连线</span><strong>{collabLinks.length}</strong></div>
                  </div>
                </div>

                <div className="hmc-card">
                  <div className="hmc-card-t"><span>活跃会话 ({runningSessions.length})</span></div>
                  {runningSessions.length > 0 ? (
                    runningSessions.slice(0, 6).map((sess) => {
                      const awaiting = sess.status === 'awaiting_approval' || sess.pendingApprovalCount > 0;
                      return (
                        <button key={sess.id} type="button" className="hmc-sess-btn" onClick={() => app.openSession(sess.id)}>
                          <span className="fit" style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                            {sess.title}
                          </span>
                          <span className={`badge ${awaiting ? 'warn' : 'good'}`}>
                            {awaiting ? '待审批' : '运行中'}
                          </span>
                        </button>
                      );
                    })
                  ) : (
                    <p style={{ fontSize: 11.5, color: 'var(--muted)' }}>当前没有运行中或待审批的 CLI 会话。</p>
                  )}
                </div>

                <div className="hmc-card">
                  <div className="hmc-card-t"><span>真实多引擎协同 ({collabLinks.length})</span></div>
                  {collabLinks.length > 0 ? (
                    collabLinks.map((link) => {
                      const fromName = allEngines.find((h) => h.id === link.fromEngineId)?.displayName ?? link.fromEngineId;
                      const toName = allEngines.find((h) => h.id === link.toEngineId)?.displayName ?? link.toEngineId;
                      return (
                        <button key={link.key} type="button" className="hmc-sess-btn" onClick={() => app.openSession(link.sessionId)}>
                          <span className="fit" style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                            {fromName} → {toName} · {link.label}
                          </span>
                          <span className={`badge ${link.state === 'approval' ? 'warn' : link.state === 'failed' ? 'bad' : 'good'}`}>
                            {link.statusText}
                          </span>
                        </button>
                      );
                    })
                  ) : (
                    <p style={{ fontSize: 11.5, color: 'var(--muted)' }}>
                      当前没有活跃的子代理派发或跨引擎接力会话；发起并行任务或跨引擎接力后，对应连线和粒子流会自动出现。
                    </p>
                  )}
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
                    <span>实时状态</span>
                    <span className={`badge ${ready(selectedEngine) ? 'good' : 'warn'}`}>{engineStatus(selectedEngine)}</span>
                  </div>
                  <div className="hmc-kv">
                    <div><span>CLI 版本</span><strong>{selectedEngine.version ? `v${selectedEngine.version}` : '未提供'}</strong></div>
                    <div><span>可用模型</span><strong>{selectedEngine.models.length}</strong></div>
                    <div><span>默认模型</span><strong title={defaultModelName(selectedEngine)}>{defaultModelName(selectedEngine)}</strong></div>
                    <div><span>未归档会话</span><strong>{selectedSessions.length}</strong></div>
                  </div>
                </div>

                <div className="hmc-card">
                  <div className="hmc-card-t"><span>关联会话 ({selectedSessions.length})</span></div>
                  {selectedSessions.length > 0 ? (
                    selectedSessions.slice(0, 6).map((sess) => {
                      const awaiting = sess.status === 'awaiting_approval' || sess.pendingApprovalCount > 0;
                      const isRun = sess.status === 'running';
                      return (
                        <button key={sess.id} type="button" className="hmc-sess-btn" onClick={() => app.openSession(sess.id)}>
                          <span className="fit" style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{sess.title}</span>
                          {awaiting ? (
                            <span className="badge warn">待审批</span>
                          ) : isRun ? (
                            <span className="badge good">运行中</span>
                          ) : (
                            <Icon name="chevron" size={12} />
                          )}
                        </button>
                      );
                    })
                  ) : (
                    <p style={{ fontSize: 11.5, color: 'var(--muted)' }}>当前引擎暂无未归档会话。</p>
                  )}
                </div>

                {selectedEngine.healthMessage && (
                  <div className="hmc-card">
                    <div className="hmc-card-t"><span>探测说明</span></div>
                    <p style={{ fontSize: 11.5, color: 'var(--muted)', lineHeight: 1.5 }}>{selectedEngine.healthMessage}</p>
                  </div>
                )}
              </div>
              <div className="hmc-panel-foot">
                <button type="button" className="btn" onClick={() => setPanel(null)}>关闭</button>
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

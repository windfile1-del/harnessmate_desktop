export type AtmosphereId = 'obsidian' | 'aurora' | 'frost' | 'rose';
export type ParticleLevel = 'rich' | 'soft' | 'off';

export interface AtmosphereMeta {
  id: AtmosphereId;
  label: string;
  shortLabel: string;
  icon: string;
  baseTheme: 'dark' | 'light';
}

export const ATMOSPHERES: readonly AtmosphereMeta[] = [
  { id: 'obsidian', label: '晶曜深蓝', shortLabel: '晶曜', icon: '💎', baseTheme: 'dark' },
  { id: 'aurora', label: '极光琉璃', shortLabel: '极光', icon: '🌌', baseTheme: 'dark' },
  { id: 'frost', label: '冰晶白昼', shortLabel: '冰晶', icon: '🧊', baseTheme: 'light' },
  { id: 'rose', label: '晚霞蔷薇', shortLabel: '蔷薇', icon: '🌸', baseTheme: 'dark' },
] as const;

const ATMOSPHERE_KEY = 'hm_desktop_atmosphere';
const PARTICLE_KEY = 'hm_desktop_particles';
const SFX_KEY = 'hm_desktop_sfx';

const ATMOSPHERE_LISTENERS_KEY = Symbol.for('harnessmate.atmosphereListeners.v1');
const globalAtm = globalThis as unknown as Record<symbol, Set<() => void> | undefined>;
const listeners: Set<() => void> =
  globalAtm[ATMOSPHERE_LISTENERS_KEY] ?? (globalAtm[ATMOSPHERE_LISTENERS_KEY] = new Set<() => void>());
let audioCtx: AudioContext | null = null;
let activeThemeTransition: { skipTransition?: () => void; finished?: Promise<unknown> } | null = null;

function emitChange(): void {
  for (const fn of listeners) {
    try {
      fn();
    } catch {
      // ignore subscriber errors
    }
  }
}

export function subscribeAtmosphere(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function getSavedAtmosphere(): AtmosphereId {
  try {
    const raw = localStorage.getItem(ATMOSPHERE_KEY);
    if (raw === 'obsidian' || raw === 'aurora' || raw === 'frost' || raw === 'rose') return raw;
    const legacy = localStorage.getItem('hm_desktop_theme');
    if (legacy === 'light') return 'frost';
  } catch {
    // ignore storage errors
  }
  return 'obsidian';
}

export function getAtmosphereMeta(id: AtmosphereId): AtmosphereMeta {
  return ATMOSPHERES.find((item) => item.id === id) ?? ATMOSPHERES[0]!;
}

export function applyAtmosphereToDocument(
  id: AtmosphereId,
  origin?: { x: number; y: number } | null,
): AtmosphereMeta {
  const meta = getAtmosphereMeta(id);
  const commit = () => {
    if (typeof document !== 'undefined') {
      document.documentElement.setAttribute('data-atmosphere', meta.id);
      document.documentElement.setAttribute('data-theme', meta.baseTheme);
    }
    try {
      localStorage.setItem(ATMOSPHERE_KEY, meta.id);
      localStorage.setItem('hm_desktop_theme', meta.baseTheme);
    } catch {
      // ignore storage errors
    }
    emitChange();
  };

  if (
    origin &&
    typeof document !== 'undefined' &&
    'startViewTransition' in document &&
    typeof (document as Document & { startViewTransition?: (cb: () => void) => { finished?: Promise<unknown>; skipTransition?: () => void } }).startViewTransition === 'function' &&
    !window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
  ) {
    try {
      activeThemeTransition?.skipTransition?.();
    } catch {
      // ignore
    }
    const root = document.documentElement;
    root.style.setProperty('--hm-ripple-x', `${Math.round(origin.x)}px`);
    root.style.setProperty('--hm-ripple-y', `${Math.round(origin.y)}px`);
    root.setAttribute('data-hm-transition', 'theme');
    try {
      const vt = (
        document as Document & {
          startViewTransition: (cb: () => void) => { finished?: Promise<unknown>; skipTransition?: () => void };
        }
      ).startViewTransition(commit);
      activeThemeTransition = vt;
      void vt?.finished?.finally(() => {
        if (activeThemeTransition === vt) {
          activeThemeTransition = null;
          root.removeAttribute('data-hm-transition');
        }
      });
    } catch {
      root.removeAttribute('data-hm-transition');
      commit();
    }
  } else {
    commit();
  }
  return meta;
}

export function getSavedParticleLevel(): ParticleLevel {
  try {
    const raw = localStorage.getItem(PARTICLE_KEY);
    if (raw === 'rich' || raw === 'soft' || raw === 'off') return raw;
  } catch {
    // ignore
  }
  return 'rich';
}

export function setSavedParticleLevel(level: ParticleLevel): void {
  try {
    localStorage.setItem(PARTICLE_KEY, level);
  } catch {
    // ignore
  }
  emitChange();
}

export function getSavedSfxEnabled(): boolean {
  try {
    return localStorage.getItem(SFX_KEY) === '1';
  } catch {
    return false;
  }
}

export function setSavedSfxEnabled(enabled: boolean): void {
  try {
    localStorage.setItem(SFX_KEY, enabled ? '1' : '0');
  } catch {
    // ignore
  }
  emitChange();
}

export function playCrystalSfx(kind: 'tap' | 'purr' | 'done' = 'tap'): void {
  if (!getSavedSfxEnabled() || typeof window === 'undefined') return;
  try {
    const AudioCtor =
      window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtor) return;
    audioCtx = audioCtx ?? new AudioCtor();
    const t = audioCtx.currentTime;
    const osc = audioCtx.createOscillator();
    const gain = audioCtx.createGain();
    osc.connect(gain);
    gain.connect(audioCtx.destination);
    if (kind === 'tap') {
      osc.type = 'sine';
      osc.frequency.setValueAtTime(680, t);
      osc.frequency.exponentialRampToValueAtTime(980, t + 0.055);
      gain.gain.setValueAtTime(0.025, t);
      gain.gain.exponentialRampToValueAtTime(0.0001, t + 0.08);
      osc.start(t);
      osc.stop(t + 0.09);
    } else if (kind === 'purr') {
      osc.type = 'triangle';
      osc.frequency.setValueAtTime(520, t);
      osc.frequency.setValueAtTime(680, t + 0.05);
      osc.frequency.setValueAtTime(880, t + 0.11);
      gain.gain.setValueAtTime(0.032, t);
      gain.gain.exponentialRampToValueAtTime(0.0001, t + 0.24);
      osc.start(t);
      osc.stop(t + 0.25);
    } else {
      osc.type = 'sine';
      osc.frequency.setValueAtTime(560, t);
      osc.frequency.setValueAtTime(820, t + 0.07);
      osc.frequency.setValueAtTime(1120, t + 0.14);
      gain.gain.setValueAtTime(0.035, t);
      gain.gain.exponentialRampToValueAtTime(0.0001, t + 0.30);
      osc.start(t);
      osc.stop(t + 0.32);
    }
  } catch {
    // audio unavailable
  }
}

/** Cross-plugin lightweight UI events (safe across shell-default <-> chat-default bundles) */
export function dispatchHmUiEvent(name: string, detail?: Record<string, unknown>): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new CustomEvent(name, { detail }));
}

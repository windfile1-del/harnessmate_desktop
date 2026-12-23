const KEY = 'hm.v10.html-native.settings';

export type ComposerScene = 'off' | 'workshop' | 'koi' | 'camp' | 'circuit' | 'hockey';

export const COMPOSER_SCENE_OPTIONS: ReadonlyArray<{ id: ComposerScene; label: string }> = [
  { id: 'off', label: '关闭' },
  { id: 'workshop', label: '云海工坊' },
  { id: 'koi', label: '潮汐锦鲤' },
  { id: 'camp', label: '星空露营' },
  { id: 'circuit', label: '微电路板' },
  { id: 'hockey', label: '像素冰球' },
];

const VALID_SCENES = new Set<string>(COMPOSER_SCENE_OPTIONS.map((o) => o.id));

export function isComposerScene(value: unknown): value is ComposerScene {
  return typeof value === 'string' && VALID_SCENES.has(value);
}

export interface V10Preferences {
  defaultEngine: string | null;
  compact: boolean;
  enterSend: boolean;
  showBranch: boolean;
  motion: boolean;
  composerScene: ComposerScene;
  desktopNotifications: boolean;
  notificationSound: boolean;
  notifyOnlyWhenUnfocused: boolean;
  notificationVolume: number;
}

export const defaultV10Preferences: V10Preferences = {
  defaultEngine: null,
  compact: false,
  enterSend: true,
  showBranch: true,
  motion: true,
  composerScene: 'workshop',
  desktopNotifications: true,
  notificationSound: true,
  notifyOnlyWhenUnfocused: false,
  notificationVolume: 0.7,
};

function clampVolume(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return defaultV10Preferences.notificationVolume;
  return Math.max(0, Math.min(1, Math.round(value * 100) / 100));
}

export function readV10Preferences(): V10Preferences {
  try {
    const value = JSON.parse(localStorage.getItem(KEY) ?? '{}') as Partial<V10Preferences> | null;
    return {
      defaultEngine: typeof value?.defaultEngine === 'string' && value.defaultEngine.length <= 96 ? value.defaultEngine : null,
      compact: typeof value?.compact === 'boolean' ? value.compact : defaultV10Preferences.compact,
      enterSend: typeof value?.enterSend === 'boolean' ? value.enterSend : defaultV10Preferences.enterSend,
      showBranch: typeof value?.showBranch === 'boolean' ? value.showBranch : defaultV10Preferences.showBranch,
      motion: typeof value?.motion === 'boolean' ? value.motion : defaultV10Preferences.motion,
      composerScene: isComposerScene(value?.composerScene) ? value.composerScene : defaultV10Preferences.composerScene,
      desktopNotifications: typeof value?.desktopNotifications === 'boolean' ? value.desktopNotifications : defaultV10Preferences.desktopNotifications,
      notificationSound: typeof value?.notificationSound === 'boolean' ? value.notificationSound : defaultV10Preferences.notificationSound,
      notifyOnlyWhenUnfocused: typeof value?.notifyOnlyWhenUnfocused === 'boolean' ? value.notifyOnlyWhenUnfocused : defaultV10Preferences.notifyOnlyWhenUnfocused,
      notificationVolume: clampVolume(value?.notificationVolume),
    };
  } catch { return { ...defaultV10Preferences }; }
}

export const V10_PREFERENCES_CHANGE = 'hm:v10-html-native:preferences';

export function saveV10Preferences(value: V10Preferences): boolean {
  try {
    localStorage.setItem(KEY, JSON.stringify(value));
    window.dispatchEvent(new Event(V10_PREFERENCES_CHANGE));
    return true;
  } catch { return false; }
}

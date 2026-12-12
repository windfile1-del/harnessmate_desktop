const KEY = 'hm.v10.html-native.settings';

export interface V10Preferences {
  defaultEngine: string | null;
  compact: boolean;
  enterSend: boolean;
  showBranch: boolean;
  motion: boolean;
}

export const defaultV10Preferences: V10Preferences = {
  defaultEngine: null, compact: false, enterSend: true, showBranch: true, motion: true,
};

export function readV10Preferences(): V10Preferences {
  try {
    const value = JSON.parse(localStorage.getItem(KEY) ?? '{}') as Partial<V10Preferences> | null;
    return {
      defaultEngine: typeof value?.defaultEngine === 'string' && value.defaultEngine.length <= 96 ? value.defaultEngine : null,
      compact: typeof value?.compact === 'boolean' ? value.compact : defaultV10Preferences.compact,
      enterSend: typeof value?.enterSend === 'boolean' ? value.enterSend : defaultV10Preferences.enterSend,
      showBranch: typeof value?.showBranch === 'boolean' ? value.showBranch : defaultV10Preferences.showBranch,
      motion: typeof value?.motion === 'boolean' ? value.motion : defaultV10Preferences.motion,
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

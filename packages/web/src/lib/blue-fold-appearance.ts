/** Purely presentational opt-in shared by the bundled shell and chat peers. */
export const BLUE_FOLD_APPEARANCE = 'blue-fold-v10';
export const BLUE_DESK_APPEARANCE = 'blue-fold-v10-layout';
export const BLUE_FOLD_STORAGE_KEY = 'hm_shell_appearance_v1';
export type ShellAppearance = typeof BLUE_FOLD_APPEARANCE | typeof BLUE_DESK_APPEARANCE;
export const BLUE_DESK_RAIL_MIN_WIDTH = 791;
export const BLUE_FOLD_PIN_MIN_WIDTH = 900;

export function readBlueFoldPreference(): boolean {
  try {
    return localStorage.getItem(BLUE_FOLD_STORAGE_KEY) === BLUE_FOLD_APPEARANCE;
  } catch {
    return false;
  }
}

export function saveBlueFoldPreference(enabled: boolean): void {
  try {
    if (enabled) localStorage.setItem(BLUE_FOLD_STORAGE_KEY, BLUE_FOLD_APPEARANCE);
    else localStorage.removeItem(BLUE_FOLD_STORAGE_KEY);
  } catch {
    // The current window can still switch appearance without storage access.
  }
}

export function isBlueFoldAppearance(value: unknown): value is ShellAppearance {
  return value === BLUE_FOLD_APPEARANCE || value === BLUE_DESK_APPEARANCE;
}

export function readShellAppearance(): ShellAppearance | undefined {
  try {
    const saved = localStorage.getItem(BLUE_FOLD_STORAGE_KEY);
    return isBlueFoldAppearance(saved) ? saved : undefined;
  } catch {
    return undefined;
  }
}

export function writeShellAppearance(value: ShellAppearance | undefined): void {
  try {
    if (value) localStorage.setItem(BLUE_FOLD_STORAGE_KEY, value);
    else localStorage.removeItem(BLUE_FOLD_STORAGE_KEY);
  } catch {
    // Keep the presentation usable for the current application window.
  }
}

export function blueFoldSurfaceProps(value: boolean | ShellAppearance | undefined): Record<string, unknown> | undefined {
  const appearance = value === true ? BLUE_FOLD_APPEARANCE : value;
  return isBlueFoldAppearance(appearance) ? { hmChatAppearance: appearance } : undefined;
}

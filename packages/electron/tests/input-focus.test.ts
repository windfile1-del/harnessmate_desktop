import type { BrowserWindow } from 'electron';
import { describe, expect, it, vi } from 'vitest';
import { restoreInputFocus } from '../src/input-focus';

function windowWith(overrides: Record<string, boolean> = {}) {
  const value = (name: string, fallback = false) => () => overrides[name] ?? fallback;
  const focusContents = vi.fn();
  const win = {
    isDestroyed: value('destroyed'),
    isVisible: value('visible', true),
    isMinimized: value('minimized'),
    isFocused: value('focused', true),
    isEnabled: value('enabled', true),
    webContents: {
      isDestroyed: value('rendererGone'),
      isFocused: value('rendererFocused'),
      isDevToolsFocused: value('devTools'),
      focus: focusContents,
    },
  } as unknown as BrowserWindow;
  return { win, focusContents };
}

describe('desktop editable click focus recovery', () => {
  it('restores the renderer only when the native window already has focus', () => {
    const { win, focusContents } = windowWith();
    restoreInputFocus(win);
    expect(focusContents).toHaveBeenCalledOnce();
  });
  it('ignores a missing window during teardown', () => {
    expect(() => restoreInputFocus(null)).not.toThrow();
  });
  it.each([
    { destroyed: true }, { visible: false }, { minimized: true }, { focused: false },
    { enabled: false }, { rendererGone: true }, { rendererFocused: true }, { devTools: true },
  ])('does not steal focus or interrupt typing: %o', (overrides) => {
    const { win, focusContents } = windowWith(overrides);
    restoreInputFocus(win);
    expect(focusContents).not.toHaveBeenCalled();
  });
});

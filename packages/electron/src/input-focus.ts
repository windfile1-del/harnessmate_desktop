import type { BrowserWindow } from 'electron';

// A focused native window can still route keystrokes to a different view.
// Repair only its keyboard target, never activate a background window, steal
// DevTools focus, or synthesize a second DOM focus that could reset the caret.
export function restoreInputFocus(win: BrowserWindow | null): void {
  if (!win || win.isDestroyed() || !win.isVisible() || win.isMinimized()
    || !win.isFocused() || !win.isEnabled()) return;
  const contents = win.webContents;
  if (contents.isDestroyed() || contents.isFocused() || contents.isDevToolsFocused()) return;
  // focusOnWebView() restores the previously active child on Windows. Target
  // the editor's own WebContents explicitly, not that last child.
  contents.focus();
}

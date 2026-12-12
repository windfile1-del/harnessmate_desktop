/**
 * Injects self-contained plugin CSS into `document.head` on mount and cleanly
 * removes it on unmount, ensuring CSS/Tailwind edits hot-reload immediately
 * inside an already-packaged HarnessMate Desktop binary.
 */
export function injectPluginStyle(styleKey: string, cssText: string): () => void {
  if (typeof document === 'undefined' || !cssText) {
    return () => {};
  }
  const existing = document.head.querySelector<HTMLStyleElement>(
    `style[data-hm-plugin-style="${styleKey}"]`,
  );
  if (existing) {
    existing.remove();
  }
  const styleEl = document.createElement('style');
  styleEl.setAttribute('data-hm-plugin-style', styleKey);
  styleEl.textContent = cssText;
  document.head.appendChild(styleEl);
  return () => {
    styleEl.remove();
  };
}

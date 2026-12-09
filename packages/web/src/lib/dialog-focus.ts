const TABBABLE_SELECTOR = [
  'a[href]', 'area[href]', 'button', 'input', 'select', 'textarea', 'summary',
  'iframe', '[contenteditable]:not([contenteditable="false"])', '[tabindex]',
].join(', ');

type TabEvent = Pick<KeyboardEvent, 'key' | 'shiftKey' | 'defaultPrevented' | 'preventDefault'>;

export function trapDialogTab(event: TabEvent, dialog: HTMLElement): boolean {
  if (event.key !== 'Tab' || event.defaultPrevented) return false;
  const doc = dialog.ownerDocument;
  const tabbable = Array.from(dialog.querySelectorAll<HTMLElement>(TABBABLE_SELECTOR))
    .filter((element) =>
      element.tabIndex >= 0 &&
      !element.matches(':disabled') &&
      !element.closest('[hidden], [inert], [aria-hidden="true"]') &&
      element.getClientRects().length > 0 &&
      doc.defaultView?.getComputedStyle(element).visibility === 'visible',
    )
    .sort((a, b) => (a.tabIndex || Number.MAX_SAFE_INTEGER) - (b.tabIndex || Number.MAX_SAFE_INTEGER));
  const first = tabbable[0];
  const last = tabbable.at(-1);
  const current = doc.activeElement;
  if (!first || !last || !tabbable.includes(current as HTMLElement) ||
      (event.shiftKey ? current === first : current === last)) {
    event.preventDefault();
    (event.shiftKey ? last ?? dialog : first ?? dialog).focus();
    return true;
  }
  return false;
}

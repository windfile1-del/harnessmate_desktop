export const MIN_PINNED_SIDEBAR_WIDTH = 210;
export const MAX_PINNED_SIDEBAR_WIDTH = 440;
export const MIN_INSPECTOR_PANE_WIDTH = 280;
const MINI_DOCK_WIDTH = 58;
const ROW_PADDING = 24;
const PANE_GAP = 12;
// Handles span 14px with two -5px margins. The pinned sidebar card adds borders.
const RESIZE_TRACK = 4;
const SIDEBAR_BORDERS = 2;

/** A plugin workpage / dashboard owns the whole stage. Suspending the chat
 * inspector here preserves its tab and open preference when the user returns. */
export function showSessionInspector(open: boolean, hasSession: boolean, mode: string, pluginPage: string | null): boolean {
  return open && !pluginPage && (mode === 'workbench' || (mode === 'focus' && hasSession));
}

export function computeDesktopPaneLayout(
  viewportWidth: number,
  sidebarPinned: boolean,
  splitOpen: boolean,
  inspectorOpen: boolean,
) {
  const stageMinimum = splitOpen ? 560 : 360;
  // Before the inspector, the pinned sidebar adds a separate resize track and gap.
  const baseSpace = ROW_PADDING + PANE_GAP * (1 + Number(sidebarPinned) + Number(splitOpen))
    + (sidebarPinned ? RESIZE_TRACK + SIDEBAR_BORDERS : MINI_DOCK_WIDTH);
  const inspectorSpace = baseSpace + PANE_GAP + RESIZE_TRACK;
  const inspectorBudget = viewportWidth - stageMinimum - inspectorSpace;
  // A merely non-zero composer is not a usable composer: leave compact windows
  // a full conversation column and show the inspector as a dismissible overlay.
  const inspectorOverlay = inspectorOpen && (viewportWidth <= 1024 || inspectorBudget <
    MIN_INSPECTOR_PANE_WIDTH + (sidebarPinned ? MIN_PINNED_SIDEBAR_WIDTH : 0));
  const needDockedInspectorRoom = inspectorOpen && !inspectorOverlay;
  const sidebarBudget = needDockedInspectorRoom
    ? inspectorBudget - MIN_INSPECTOR_PANE_WIDTH
    : viewportWidth - stageMinimum - baseSpace;

  return {
    inspectorOverlay,
    inspectorBudget: inspectorOverlay ? Math.min(480, Math.max(0, viewportWidth - ROW_PADDING - RESIZE_TRACK)) : inspectorBudget,
    sidebarMaxWidth: Math.max(MIN_PINNED_SIDEBAR_WIDTH, Math.min(MAX_PINNED_SIDEBAR_WIDTH, sidebarBudget)),
  };
}

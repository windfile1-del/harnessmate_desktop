import { describe, expect, it } from 'vitest';
import { computeDesktopPaneLayout } from '../src/lib/desktop-pane-layout';
import { trapDialogTab } from '../src/lib/dialog-focus';
import { isNearTimelineTail, syncTimelineTail } from '../src/lib/timeline-follow';

describe('desktop pane budget', () => {
  it('reserves a conversation column with a pinned sidebar and inspector above the compact-window breakpoint', () => {
    const layout = computeDesktopPaneLayout(1080, true, false, true);
    expect(layout.inspectorOverlay).toBe(false);
    expect(layout.sidebarMaxWidth).toBeLessThan(440);
    expect(layout.inspectorBudget - layout.sidebarMaxWidth).toBeGreaterThanOrEqual(280);
  });

  it('overlays the inspector if docking would starve two conversations', () => {
    expect(computeDesktopPaneLayout(944, true, true, true)).toMatchObject({
      inspectorOverlay: true,
      inspectorBudget: 480,
    });
    expect(computeDesktopPaneLayout(1440, true, true, true)).toMatchObject({
      inspectorOverlay: false,
      sidebarMaxWidth: 440,
    });
  });

  it('does not cap a standard pinned sidebar just because the window is narrow if no inspector is shown', () => {
    expect(computeDesktopPaneLayout(944, true, false, false).sidebarMaxWidth).toBe(440);
  });
});

describe('split timeline following', () => {
  it('does not jump to the newest turn when reading earlier messages', () => {
    const viewport = { scrollTop: 180, scrollHeight: 850, clientHeight: 250 };
    const following = isNearTimelineTail(viewport);
    viewport.scrollHeight = 960;
    syncTimelineTail(viewport, following);
    expect(viewport.scrollTop).toBe(180);
  });

  it('continues following growing output once back near the bottom', () => {
    const viewport = { scrollTop: 555, scrollHeight: 850, clientHeight: 250 };
    const following = isNearTimelineTail(viewport);
    viewport.scrollHeight = 960;
    syncTimelineTail(viewport, following);
    expect(viewport.scrollTop).toBe(960);
  });
});

function dialogFixture() {
  let active: unknown;
  const nodes = [
    { tabIndex: 0, enabled: true, visible: true },
    { tabIndex: 0, enabled: false, visible: true },
    { tabIndex: 0, enabled: true, visible: false },
    { tabIndex: -1, enabled: true, visible: true },
    { tabIndex: 0, enabled: true, visible: true },
  ].map(({ tabIndex, enabled, visible }) => {
    const node = {
      tabIndex,
      matches: () => !enabled,
      closest: () => null,
      getClientRects: () => visible ? [1] : [],
      focus: () => { active = node; },
    };
    return node;
  });
  const container = {
    querySelectorAll: () => nodes,
    ownerDocument: {
      get activeElement() { return active; },
      defaultView: { getComputedStyle: () => ({ visibility: 'visible' }) },
    },
    contains: (item: unknown) => item === container || nodes.some((candidate) => candidate === item),
    focus: () => { active = container; },
  };

  function tab(from: unknown, shiftKey = false) {
    let prevented = false;
    active = from;
    trapDialogTab({
      key: 'Tab', shiftKey, defaultPrevented: false, preventDefault: () => { prevented = true; },
    }, container as unknown as HTMLElement);
    return { prevented, active };
  }
  return { tab, container, first: nodes[0], last: nodes[4], nodes };
}

describe('desktop dialog tab containment', () => {
  it('wraps both ways while skipping unavailable controls', () => {
    const { tab, first, last } = dialogFixture();
    expect(tab(last)).toEqual({ prevented: true, active: first });
    expect(tab(first, true)).toEqual({ prevented: true, active: last });
    expect(tab(first)).toEqual({ prevented: false, active: first });
  });

  it('starts navigation inside when the dialog itself has initial focus', () => {
    const { tab, container, last } = dialogFixture();
    expect(tab(container, true)).toEqual({ prevented: true, active: last });
  });

  it('keeps focus on the dialog when no controls are tabbable', () => {
    const { tab, container, nodes } = dialogFixture();
    nodes.splice(0);
    expect(tab(container)).toEqual({ prevented: true, active: container });
  });
});

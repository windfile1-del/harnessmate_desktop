import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { MiniDockRail } from '../src/components/spatial/MiniDockRail';
import { computeDesktopPaneLayout, showSessionInspector } from '../src/lib/desktop-pane-layout';
import { getSavedParticleLevel } from '../src/lib/atmosphere';
import { RequestViewSurface } from '../src/plugins/requests-view-default/main';
import { requestCall, setRequestViewBridge, type RequestViewBridge } from '../src/plugins/requests-view-default/store';

function bridge(slotId: string, marker: string) {
  return { slotId, session: null, call: vi.fn(), onContext: () => () => {},
    services: { call: vi.fn(async () => ({ value: { ok: true, value: marker } })),
      subscribe: async () => () => {} } } satisfies RequestViewBridge;
}

describe('workbench UI regressions', () => {
  it('uses an inspector overlay in compact windows whether or not split or a pinned sidebar is active', () => {
    for (const width of [640, 768, 944, 1024]) for (const pinned of [false, true]) for (const split of [false, true]) {
      const layout = computeDesktopPaneLayout(width, pinned, split, true);
      expect(layout.inspectorOverlay).toBe(true);
      expect(layout.inspectorBudget).toBeLessThan(width);
    }
    expect(computeDesktopPaneLayout(1080, false, false, true).inspectorOverlay).toBe(false);
    expect(computeDesktopPaneLayout(1440, true, true, true).inspectorOverlay).toBe(false);
  });
  it('keeps workspace pages clear and restores the preferred inspector only within the conversation or workbench', () => {
    expect(showSessionInspector(true, true, 'focus', 'codex:workbench')).toBe(false);
    expect(showSessionInspector(true, true, 'workbench', 'agy:workbench')).toBe(false);
    expect(showSessionInspector(true, true, 'mission', null)).toBe(false);
    expect(showSessionInspector(true, true, 'focus', null)).toBe(true);
    expect(showSessionInspector(true, false, 'workbench', null)).toBe(true);
    expect(showSessionInspector(false, true, 'focus', null)).toBe(false);
  });
  it('gives the drawer toggle an accessible name and expanded relationship only while its target exists', () => {
    const noop = () => {};
    const props = { attentionCount: 0, openWidgets: { note: false, pomo: false, git: false, telemetry: false },
      onToggleDrawer: noop, onPinSidebar: noop, onNewSession: noop, onOpenPalette: noop,
      onJumpAttention: noop, onToggleWidget: noop, onOpenPluginStudio: noop, onOpenPlugins: noop, onOpenUsage: noop, onOpenMobile: noop };
    for (const open of [true, false]) {
      const html = renderToStaticMarkup(<MiniDockRail {...props} drawerOpen={open} />);
      expect(html).toContain('aria-label="悬浮会话抽屉"');
      expect(html).toContain(`aria-expanded="${open}"`);
      expect(html.includes('aria-controls="hm-floating-sessions"')).toBe(open);
    }
  });
  it('renders the actual rules editor for the dedicated surface and the queue for the regular slot', () => {
    const rules = renderToStaticMarkup(<RequestViewSurface bridge={bridge('requests-rules', 'rules')} />);
    expect(rules).toContain('审批高危命令风险规则编辑器');
    expect(rules).not.toContain('data-testid="request-plugin-queue"');
    expect(renderToStaticMarkup(<RequestViewSurface bridge={bridge('requests-queue', 'queue')} />)).toContain('data-testid="request-plugin-queue"');
  });
  it('the independent rules surface never borrows the bridge of a different open queue', async () => {
    const queue = bridge('requests-queue', 'chat-owner');
    const global = bridge('requests-rules', 'dialog-owner');
    setRequestViewBridge(queue);
    try {
      await expect(requestCall('listRules', {}, global)).resolves.toBe('dialog-owner');
      expect(queue.services.call).not.toHaveBeenCalled();
      await expect(requestCall('listRules', {})).resolves.toBe('chat-owner');
    } finally { setRequestViewBridge(undefined); }
  });
  it('uses gentle particles on first launch without overwriting an explicit rich/off choice', () => {
    for (const value of [null, 'rich', 'off']) {
      vi.stubGlobal('localStorage', { getItem: () => value });
      try { expect(getSavedParticleLevel()).toBe(value ?? 'soft'); }
      finally { vi.unstubAllGlobals(); }
    }
  });
});
